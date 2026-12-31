// Motor de navegação: acompanha o GPS na rota FIXA (sem recálculo), avisa
// radares, manobras, postos e cansaço. Também funciona sem rota ("só radar").
import { dist, bearing, angleDiff, locate, makeLine, pointAt, fmtDist, projSeg } from './geo.js';

// 5.7 -> "5 reais e 70"
export function sayMoney(v) {
  const r = Math.floor(v + 1e-9), c = Math.round((v - r) * 100);
  return `${r} rea${r === 1 ? 'l' : 'is'}${c ? ` e ${c}` : ''}`;
}
function payInfo(t) {
  if (t.freeFlow) return 'Sem cabine: a cobrança é pela placa, pague depois pelo site ou aplicativo.';
  const p = t.pay;
  if (!p) return '';
  const ok = [p.cash && 'dinheiro', p.card && 'cartão', p.pix && 'Pix', p.tag && 'tag'].filter(Boolean);
  let out = ok.length ? `Aceita ${ok.length > 1 ? ok.slice(0, -1).join(', ') + ' e ' + ok[ok.length - 1] : ok[0]}.` : '';
  if (p.pix === false) out += ' Não aceita Pix.';
  if (p.card === false) out += ' Não aceita cartão.';
  return out.trim();
}
function tollInfo(t) {
  return `${t.price != null ? sayMoney(t.price) + '. ' : ''}${payInfo(t)}`.trim();
}

function sayDist(m) {
  if (m < 1000) return `${Math.max(50, Math.round(m / 50) * 50)} metros`;
  const km = Math.round(m / 100) / 10;
  if (km < 1.05) return '1 quilômetro';
  return `${String(km).replace('.', ',')} quilômetros`;
}
import { isActive, isHazard, HAZARDS } from './radars.js';
import { speak, beep } from './voice.js';
import { plannedStops } from './planner.js';
import { limitAt } from './pois.js';

const OFF_ROUTE_M = 80;
const RADAR_ON_ROUTE_M = 45;

export class Nav {
  constructor({ trip, radars, settings, ui }) {
    this.trip = trip;
    this.settings = settings;
    this.ui = ui;
    this.walk = !!settings.walkTest;
    // Modo insistente: prefere avisar demais a deixar passar uma multa.
    this.insist = settings.insistent !== false;
    this.radarRadius = this.insist ? 60 : RADAR_ON_ROUTE_M;
    // A pé, os avisos começam bem mais perto para dar pra testar num quarteirão.
    this.thresholds = this.walk ? [300, 150, 50] : [...settings.alertDist].sort((a, b) => b - a);
    // Buraco/lombada/perigo: aviso mais perto (não precisa de 1 km de antecedência).
    this.hazThresholds = this.walk ? [100, 40] : [400, 150];
    this.line = trip ? makeLine(trip.pts.map(([lat, lon]) => ({ lat, lon }))) : null;
    this.allRadars = radars;
    this.routeRadars = this.line ? this.projectRadars(radars) : [];
    this.pois = trip?.pois || [];
    this.steps = trip?.steps || [];
    this.planned = trip?.plan ? plannedStops(trip.plan) : [];
    this.plannedSpoken = new Map();
    this.limits = trip?.speedLimits || [];
    this.overSince = 0;
    this.overWarned = false;
    this.lastOverSpeak = 0;
    this.dropSpoken = new Set(); // reduções de limite já avisadas
    this.tollSpoken = new Map(); // praça de pedágio -> 1 (perto) / 2 (chegou)
    this.lastLimit = null;
    this.dropAt = null;
    this.lastStopEnd = 0; // fim da última parada (para silenciar pausa planejada)
    this.progress = 0;
    this.hint = 0;
    this.offCount = 0;
    this.offRoute = false;
    this.spoken = new Map(); // radarId -> menor limiar já anunciado
    this.asked = new Set(); // radares cuja confirmação já foi pedida
    this.stepSpoken = new Map();
    this.fuelPassed = new Set();
    this.freeNear = new Map(); // modo só radar: id -> menor distância vista
    this.lastFix = null;
    this.movingSec = 0;
    this.stoppedSec = 0;
    this.nextFatigueAt = this.fatigueLimit();
    this.lastOverBeep = 0;
    this.arrived = false;
    this.startedAt = Date.now();
  }

  projectRadars(radars) {
    const out = [];
    // Caixa em volta da rota: com bases grandes (dezenas de milhares de radares
    // importados) só testa os que estão perto do caminho.
    if (!this.box) {
      const m = 0.01;
      const b = { s: Infinity, n: -Infinity, w: Infinity, e: -Infinity };
      for (const p of this.line.pts) {
        if (p.lat < b.s) b.s = p.lat; if (p.lat > b.n) b.n = p.lat;
        if (p.lon < b.w) b.w = p.lon; if (p.lon > b.e) b.e = p.lon;
      }
      this.box = { s: b.s - m, n: b.n + m, w: b.w - m, e: b.e + m };
    }
    const bx = this.box;
    const pts = this.line.pts, cum = this.line.cum;
    for (const r of radars) {
      if (r.lat < bx.s || r.lat > bx.n || r.lon < bx.w || r.lon > bx.e) continue;
      if (!isActive(r) && (!this.insist || isHazard(r))) continue; // buraco consertado: some
      // Todas as passagens da rota perto do radar (ida e volta pela mesma
      // estrada contam como duas): agrupa trechos vizinhos e fica com o
      // ponto mais perto de cada passagem.
      const deg = this.radarRadius / 111000 + 0.002;
      const passagens = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        if ((a.lat - r.lat > deg && b.lat - r.lat > deg) || (r.lat - a.lat > deg && r.lat - b.lat > deg)) continue;
        if ((a.lon - r.lon > deg * 1.5 && b.lon - r.lon > deg * 1.5) || (r.lon - a.lon > deg * 1.5 && r.lon - b.lon > deg * 1.5)) continue;
        const pr = projSeg(r, a, b);
        if (pr.d > this.radarRadius) continue;
        const along = cum[i] + pr.t * (cum[i + 1] - cum[i]);
        const ult = passagens[passagens.length - 1];
        if (ult && along - ult.along < 300) { if (pr.d < ult.d) { ult.along = along; ult.d = pr.d; } }
        else passagens.push({ along, d: pr.d });
      }
      for (const pas of passagens) {
        // Radar com sentido conhecido: ignora a passagem da pista contrária.
        if (r.heading != null && angleDiff(pointAt(this.line, pas.along).heading, r.heading) > 70) continue;
        out.push({ r, along: pas.along, key: `${r.id}@${Math.round(pas.along / 100)}` });
      }
    }
    return out.sort((a, b) => a.along - b.along);
  }

  // Inclui um radar recém-marcado na viagem em andamento.
  addRadar(r) {
    this.allRadars = [...this.allRadars.filter((x) => x.id !== r.id), r];
    if (this.line) {
      const loc = locate(this.line, r, 0, this.line.pts.length - 1, this.radarRadius);
      if (loc && !this.routeRadars.some((x) => x.r.id === r.id)) {
        const key = `${r.id}@${Math.round(loc.along / 100)}`;
        this.routeRadars.push({ r, along: loc.along, key });
        this.routeRadars.sort((a, b) => a.along - b.along);
        this.spoken.set(key, 0);
        this.asked.add(key);
      }
    }
    this.spoken.set(r.id, 0);
    this.asked.add(r.id);
  }

  removeRadar(id) {
    this.routeRadars = this.routeRadars.filter((x) => x.r.id !== id);
    this.allRadars = this.allRadars.filter((x) => x.id !== id);
  }

  update(fix) {
    const prev = this.lastFix;
    const rawDt = prev ? (fix.time - prev.time) / 1000 : 0;
    const dt = Math.max(0, Math.min(10, rawDt));
    let speed = fix.speed;
    // Buraco de GPS grande: não deriva velocidade (sairia errada e gritaria "Reduza!").
    if ((speed == null || isNaN(speed)) && prev && rawDt > 0.5 && rawDt <= 15) speed = dist(prev, fix) / rawDt;
    speed = speed || 0;
    let heading = fix.heading;
    if ((heading == null || isNaN(heading)) && prev && dist(prev, fix) > 3) heading = bearing(prev, fix);
    if (heading == null || isNaN(heading)) heading = prev?.heading ?? null;
    const f = { ...fix, speed, heading };
    this.lastFix = f;
    const kmh = speed * 3.6;

    this.trackFatigue(kmh, dt);

    const state = { kmh, heading, fix: f, radar: null, off: false };
    if (this.line) this.updateRoute(f, kmh, state);
    else this.updateFree(f, kmh, state);
    this.ui.render(state);
  }

  // ---------- Com rota ----------
  updateRoute(f, kmh, state) {
    const n = this.line.pts.length - 1;
    let loc = locate(this.line, f, Math.max(0, this.hint - 30), Math.min(n, this.hint + 250));
    this.fixCount = (this.fixCount || 0) + 1;
    // De tempos em tempos confere a rota inteira: se a janela rápida travou
    // numa pista paralela, a busca completa destrava.
    if (!loc || loc.offset > 150 || this.fixCount % 15 === 0) {
      const full = locate(this.line, f);
      if (full && (!loc || full.offset < loc.offset - 30)) loc = full;
    }
    // GPS impreciso (túnel, prédios) não é "saiu da rota": o limite cresce
    // com a precisão que o aparelho declara.
    const offLimit = Math.max(OFF_ROUTE_M, Math.min(f.accuracy || 0, 300));
    if (loc) {
      if (loc.offset > offLimit) this.offCount++;
      else this.offCount = 0;
      if (loc.offset <= offLimit) {
        this.hint = loc.index;
        this.progress = loc.along;
      }
    }
    const wasOff = this.offRoute;
    // Chegou perto do destino (mesmo fora da linha, ex.: procurando vaga)?
    const destPt = this.line.pts[this.line.pts.length - 1];
    // Só é chegada se já rodou quase a rota toda (destino perto da saída,
    // volta no quarteirão e ida-e-volta não encerram a viagem no começo).
    if (!this.arrived && dist(f, destPt) < 70 &&
        (this.line.length - this.progress < 400 || this.progress > this.line.length * 0.9)) this.arrivedNow = true;
    // Depois de chegar, não reclama de "fora da rota".
    if (this.arrived || this.arrivedNow) this.offCount = 0;
    this.offRoute = this.offCount >= 3;
    if (this.offRoute && !wasOff) {
      speak('Atenção: você saiu da rota planejada. A rota não será alterada. Volte para o trajeto.', { urgent: true });
      beep({ times: 1, freq: 500 });
      this.offSpokenAt = Date.now();
      this.offSpokenD = loc?.offset;
    }
    if (!this.offRoute && wasOff && !this.arrived) speak('Você voltou para a rota planejada.');
    state.off = this.offRoute;
    state.offDist = loc?.offset;
    if (this.offRoute) {
      const near = pointAt(this.line, loc.along);
      state.backBearing = bearing(f, near);
      this.guideBack(loc.offset, state.backBearing, f.heading, kmh);
    }

    const p = this.progress;
    const total = this.line.length;
    state.progress = p;
    state.remaining = Math.max(0, total - p);
    state.remainingSec = total > 0 && this.trip.duration > 0 ? this.trip.duration * (state.remaining / total) : 0;
    state.total = total;

    // Radares
    if (!this.offRoute) {
      // TODOS os radares/perigos dentro do maior limiar avisam (dois radares
      // seguidos não escondem um ao outro); na tela fica o mais perto.
      for (const x of this.routeRadars) {
        const d = x.along - p;
        if (d < -15) continue;
        if (d > this.thresholds[0]) break;
        const lim = isHazard(x.r) ? null : (x.r.limit || limitAt(this.limits, x.along));
        this.alertRadar(x.r, d, kmh, lim, x.key);
        const naTela = isHazard(x.r) ? d <= this.hazThresholds[0] : true;
        if (naTela && (!state.radar || d < state.radar.d)) {
          state.radar = isHazard(x.r)
            ? { r: x.r, d, hazard: HAZARDS[x.r.kind] }
            : { r: x.r, d, limit: lim, over: lim && kmh > lim + 2 };
        }
      }
      for (const x of this.routeRadars) {
        if (x.along > p - 40) break;
        const key = x.key || x.r.id;
        if (this.spoken.has(key) && !this.asked.has(key)) {
          this.asked.add(key);
          this.ui.askConfirm(x.r);
        }
      }
    } else if (this.insist) {
      // Fora da rota (desvio, obra, posto): continua alertando por proximidade.
      this.updateFree(f, kmh, state);
    }

    // Manobras (depois de chegar, silêncio: você pode estar dando a volta atrás de vaga)
    const step = this.arrived || this.offRoute ? null : this.steps.find((s) => s.along > p + 15);
    if (step) {
      const d = step.along - p;
      state.step = step;
      state.stepDist = d;
      this.announceStep(step, d, kmh);
    }
    if (!this.arrived && (state.remaining < 40 || this.arrivedNow)) {
      this.arrived = true;
      this.arrivedAt = Date.now();
      speak('Você chegou ao destino!', { force: true });
    }
    state.arrived = this.arrived;

    // Pedágio à frente: "Pedágio em 1 quilômetro. 5 reais e 70. Aceita dinheiro e cartão. Não aceita Pix."
    if (!this.offRoute && !this.arrived) {
      // Cabines da mesma praça (a menos de 800 m) contam como um pedágio só.
      const nt = this.pois.find((x) => x.cat === 'toll' && x.along > p - 30 && x.along > (this.tollDone ?? -1e9) + 800);
      if (nt) {
        const d = nt.along - p;
        if (this.tollCur == null || Math.abs(nt.along - this.tollCur) >= 800) this.tollCur = nt.along;
        const key = this.tollCur;
        const lvl = this.tollSpoken.get(key) || 0;
        const far = kmh > 70 ? 1500 : 800;
        if (lvl < 1 && d <= far && d > 250) {
          this.tollSpoken.set(key, 1);
          speak(`Pedágio em ${sayDist(d)}. ${tollInfo(nt)}`);
        } else if (lvl < 2 && d <= 150) {
          this.tollSpoken.set(key, 2);
          this.tollDone = key;
          speak(`Chegamos ao pedágio${nt.price != null ? `: ${sayMoney(nt.price)}` : ''}.${lvl < 1 ? ' ' + payInfo(nt) : ''}`.trim());
        }
      }
    }

    // Postos e paradas à frente
    const avg = total > 0 && this.trip.duration > 0 ? total / this.trip.duration : 0; // m/s médio previsto
    const next = {};
    for (const cat of ['fuel', 'food', 'rest', 'lodging']) {
      next[cat] = this.pois.filter((x) => x.cat === cat && x.along > p - 50).slice(0, 4)
        .map((x) => ({ ...x, d: x.along - p, sec: avg ? (x.along - p) / avg : 0 }));
    }
    state.next = next;
    if (!this.offRoute) this.fuelWarnings(p);

    // Limite de velocidade da via (dados do mapa)
    const roadLimit = this.offRoute ? null : limitAt(this.limits, p);
    state.roadLimit = roadLimit;
    const warnOn = this.settings.speedWarn !== false;
    const known = roadLimit || (p - (this.lastLimitAt ?? -1e9) < 2000 ? this.lastLimit : null);
    if (roadLimit) {
      // Acabou de entrar num trecho com limite menor (ex.: 110 → 90)?
      if (this.lastLimit && roadLimit < this.lastLimit) this.dropAt = p;
      this.lastLimit = roadLimit;
      this.lastLimitAt = p;
    }

    // Olha à frente: redução de limite nos próximos ~40 s (mín. 800 m).
    if (known && !this.offRoute) {
      const look = Math.max(800, (kmh / 3.6) * 40);
      const next = this.limits.find(([a]) => a > p);
      if (next && next[0] - p <= look && next[2] < known && next[1] - next[0] >= 300) {
        const d = next[0] - p;
        state.limitDrop = { limit: next[2], d };
        if (warnOn && !this.dropSpoken.has(next[0]) && !this.radarCobre(state)) {
          this.dropSpoken.add(next[0]);
          if (this.insist || kmh > next[2] + 3) {
            beep({ times: 2, freq: 900, dur: 0.12, force: this.insist });
            speak(`Atenção: o limite cai para ${next[2]} em ${sayDist(d)}.`, { force: this.insist });
          }
        }
      }
    }

    if (roadLimit && kmh > roadLimit * 1.1 + 2) {
      state.overRoad = true;
      if (!this.overSince) this.overSince = Date.now();
      // Avisa uma vez por excesso. Logo depois de uma redução, avisa na hora;
      // no resto, só depois de 4 s acima (sem ficar repetindo).
      const justDropped = this.dropAt != null && p - this.dropAt < 400;
      const waited = Date.now() - this.overSince > 4000;
      // No modo insistente, repete a cada 15 s enquanto continuar acima.
      const again = this.insist && this.overWarned && Date.now() - this.lastOverSpeak > 15000;
      if (((!this.overWarned && (justDropped || waited)) || again) && warnOn && !this.radarCobre(state)) {
        this.overWarned = true;
        this.lastOverSpeak = Date.now();
        beep({ times: justDropped ? 2 : 1, freq: 1200, dur: 0.12, force: this.insist });
        speak(justDropped ? `Reduza! Limite ${roadLimit}.` : `Limite ${roadLimit}.`, { urgent: justDropped, force: this.insist });
      }
    } else if (!roadLimit || kmh < roadLimit + 2) {
      this.overSince = 0;
      this.overWarned = false;
    }

    // Paradas do roteiro planejado
    const ps = this.planned.find((x) => x.along > p - 100);
    if (ps) {
      const d = ps.along - p;
      // Parou há pouco (sono, café…)? A pausa planejada vira opcional e fica em silêncio.
      const agoMin = this.lastStopEnd ? Math.round((Date.now() - this.lastStopEnd) / 60000) : null;
      const optional = ps.kind === 'pausa' && (this.inStop || (agoMin != null && agoMin < 45));
      state.planned = { ...ps, d, sec: avg ? d / avg : 0, optional, agoMin };
      const lvl = d <= 1200 ? 2 : d <= 5500 ? 1 : 0;
      if (!optional && !this.offRoute && lvl > (this.plannedSpoken.get(ps.along) || 0)) {
        this.plannedSpoken.set(ps.along, lvl);
        const why = ps.kind === 'pernoite' ? 'Pernoite planejado' : ps.kind === 'pausa' ? 'Pausa planejada' : `Parada para ${ps.kind}`;
        speak(`${why} em ${sayDist(d)}: ${ps.name}.`);
      }
    }
  }

  // Radar perto na tela já cobre o aviso de limite? Só se tiver limite e estiver perto.
  radarCobre(state) {
    return !!(state.radar && !state.radar.hazard && state.radar.limit && state.radar.d <= 500);
  }

  alertRadar(r, d, kmh, limit = r.limit, key = r.id) {
    if (isHazard(r)) return this.alertHazard(r, d, key);
    const last = this.spoken.get(key) ?? Infinity;
    const crossed = this.thresholds.filter((t) => d <= t);
    if (crossed.length) {
      const t = crossed[crossed.length - 1];
      if (t < last) {
        this.spoken.set(key, t);
        const lim = limit ? `, limite ${limit}` : '';
        const isLast = t === this.thresholds[this.thresholds.length - 1];
        // Radar que você já negou continua avisando (pode ter voltado ou ser móvel).
        const word = isActive(r) ? 'Radar' : 'Possível radar';
        const force = this.insist;
        if (isLast) {
          beep({ times: 3, freq: 1000, force });
          speak(`${word}${lim}!`, { urgent: true, force });
        } else {
          beep({ times: 2, force });
          speak(`${word} em ${sayDist(d)}${lim}.`, { urgent: true, force });
        }
      }
    }
    if (limit && kmh > limit + 2 && d < 500) {
      const now = Date.now();
      if (now - this.lastOverBeep > 4000) {
        this.lastOverBeep = now;
        beep({ times: 2, freq: 1400, dur: 0.1, gap: 0.05, force: this.insist });
        if (d > 150) speak('Reduza a velocidade!', { urgent: true, force: this.insist });
      }
    }
  }

  // "Buraco em 400 metros." … "Buraco!" — bipe mais grave que o do radar.
  alertHazard(r, d, key = r.id) {
    const h = HAZARDS[r.kind];
    const last = this.spoken.get(key) ?? Infinity;
    const crossed = this.hazThresholds.filter((t) => d <= t);
    if (!crossed.length) return;
    const t = crossed[crossed.length - 1];
    if (t >= last) return;
    this.spoken.set(key, t);
    const force = this.insist;
    beep({ times: 2, freq: 520, force });
    speak(t === this.hazThresholds[this.hazThresholds.length - 1] ? `${h.word}!` : `${h.word} em ${sayDist(d)}.`, { urgent: true, force });
  }

  // Fora da rota: mesmo sem internet (sem caminho de volta calculado), a voz
  // diz para que lado e a que distância fica a rota, e vai atualizando.
  guideBack(d, back, heading, kmh) {
    if (this.rejoining || this.arrived || d == null || back == null) return;
    const now = Date.now();
    const moved = Math.abs((this.offSpokenD ?? d) - d);
    if (now - (this.offSpokenAt || 0) < 25000 && moved < 150) return;
    this.offSpokenAt = now;
    this.offSpokenD = d;
    let side = '';
    if (heading != null && kmh > 3) {
      const rel = ((back - heading) % 360 + 360) % 360;
      side = rel < 35 || rel > 325 ? 'em frente' : rel < 145 ? 'à sua direita' : rel > 215 ? 'à sua esquerda' : 'para trás';
    }
    speak(`A rota fica a ${sayDist(d)}${side ? ', ' + side : ''}.`);
  }

  announceStep(step, d, kmh) {
    const key = step.along;
    const done = this.stepSpoken.get(key) || 0;
    const far = this.walk ? 250 : kmh > 70 ? 2000 : 800;
    let level = 0;
    if (d <= (this.walk ? 25 : 120)) level = 3;
    else if (d <= (this.walk ? 100 : 500)) level = 2;
    else if (d <= far) level = 1;
    if (level > done) {
      this.stepSpoken.set(key, level);
      if (step.type === 'arrive') {
        if (level < 3) speak(`Destino em ${sayDist(d)}.`);
      } else if (level === 3) speak(step.text);
      else speak(`Em ${sayDist(d)}, ${step.text.charAt(0).toLowerCase()}${step.text.slice(1)}`);
    }
  }

  fuelWarnings(p) {
    const gapM = this.settings.fuelGapKm * 1000;
    const fuels = this.pois.filter((x) => x.cat === 'fuel');
    if (!this.fuelPassed.has('start') && this.lastFix) {
      this.fuelPassed.add('start');
      const first = fuels.find((x) => x.along > p);
      if (!first || first.along - p > gapM) {
        const d = first ? first.along - p : this.line.length - p;
        setTimeout(() => speak(`Atenção: o próximo posto está a ${Math.round(d / 1000)} quilômetros.`), 4000);
      }
    }
    for (let i = 0; i < fuels.length; i++) {
      const fu = fuels[i];
      if (fu.along > p) break;
      if (this.fuelPassed.has(fu.along)) continue;
      this.fuelPassed.add(fu.along);
      if (p - fu.along > 1000) continue; // já ficou bem pra trás (ex.: retomada)
      const nxt = fuels[i + 1];
      const gap = (nxt ? nxt.along : this.line.length) - fu.along;
      if (gap > gapM) {
        const where = nxt ? `o próximo posto só em ${Math.round(gap / 1000)} quilômetros` : 'não há mais postos até o destino';
        speak(`Atenção: este foi o último posto por um tempo, ${where}.`);
        this.ui.toast(`⛽ Próximo posto só em ${fmtDist(gap)}`, 12000);
      }
    }
  }

  // ---------- Sem rota: só radar ----------
  updateFree(f, kmh, state) {
    if (f.heading == null || kmh < (this.walk ? 1.5 : 3)) return;
    const bests = {};
    for (const r of this.allRadars) {
      if (!isActive(r) && (!this.insist || isHazard(r))) continue;
      const d = dist(f, r);
      if (d > 1300) {
        this.freeNear.delete(r.id);
        continue;
      }
      if (r.heading != null && angleDiff(r.heading, f.heading) > (this.insist ? 75 : 60)) continue;
      // Cone "à frente" mais aberto no modo insistente (curvas, GPS impreciso).
      const cone = this.walk ? 50 : this.insist ? (d < 300 ? 70 : 45) : 35;
      const ahead = angleDiff(bearing(f, r), f.heading) < cone || d < 40;
      const prevMin = this.freeNear.get(r.id);
      if (ahead) {
        this.freeNear.set(r.id, Math.min(prevMin ?? d, d));
        const k = isHazard(r) ? 'h' : 'r'; // radar e perigo não escondem um ao outro
        if (!bests[k] || d < bests[k].d) bests[k] = { r, d };
        // Todos dentro do limiar avisam, não só o mais perto.
        if (d <= this.thresholds[0]) this.alertRadar(r, d, kmh);
      } else if (prevMin != null && prevMin < 120 && d > 50 && this.spoken.has(r.id) && !this.asked.has(r.id)) {
        this.asked.add(r.id);
        this.ui.askConfirm(r);
      }
    }
    const best = bests.r, bh = bests.h;
    if (best && best.d <= this.thresholds[0]) {
      state.radar = { ...best, limit: best.r.limit, over: best.r.limit && kmh > best.r.limit + 2 };
    }
    if (bh && bh.d <= this.hazThresholds[0] && (!state.radar || bh.d < state.radar.d)) {
      state.radar = { ...bh, hazard: HAZARDS[bh.r.kind] };
    }
  }

  // ---------- Cansaço ----------
  trackFatigue(kmh, dt) {
    if (kmh > 10) {
      this.movingSec += dt;
      this.drove = true;
      this.stoppedSec = 0;
      // Parada marcada no botão ainda em movimento: espera o carro parar
      // (e desiste se não parar em 5 min).
      if (this.inStop && !this.inStop.auto && !this.inStop.sawStopped) {
        if (Date.now() - this.inStop.start > 300000) this.inStop = null;
      } else if (this.inStop) {
        // Voltou a andar: fecha a parada.
        const st = this.inStop;
        this.inStop = null;
        this.lastStopEnd = Date.now();
        this.ui.onStopEnd?.(st, Math.round((Date.now() - st.start) / 1000));
      }
    } else if (kmh >= 3) {
      // Trânsito lento não é descanso: não conta parada nem zera cansaço.
      this.stoppedSec = 0;
    } else {
      this.stoppedSec += dt;
      if (this.inStop && kmh < 5) this.inStop.sawStopped = true;
      // Parado há 2 min depois de já ter rodado: provável parada (café, sono…).
      if (!this.inStop && this.drove && this.stoppedSec >= 120 && this.lastFix) {
        this.inStop = { start: Date.now() - this.stoppedSec * 1000, lat: this.lastFix.lat, lon: this.lastFix.lon, auto: true };
        this.ui.onStop?.(this.inStop);
      }
      if (this.stoppedSec > 10 * 60 && this.movingSec > 0) {
        this.movingSec = 0; // parada de 10 min conta como descanso
        this.nextFatigueAt = this.fatigueLimit();
        this.ui.toast('☕ Descanso registrado. Contador de cansaço zerado.');
      }
    }
    if (this.movingSec >= this.nextFatigueAt) {
      this.nextFatigueAt = this.movingSec + 30 * 60;
      const h = Math.floor(this.movingSec / 3600);
      const m = Math.round((this.movingSec % 3600) / 60);
      const tempo = h ? `${h} hora${h > 1 ? 's' : ''}${m ? ` e ${m} minutos` : ''}` : `${m} minutos`;
      let msg = `Você está dirigindo há ${tempo} sem parar. Que tal uma pausa?`;
      const nf = this.line ? this.pois.find((x) => x.cat === 'fuel' && x.along > this.progress) : null;
      if (nf) msg += ` Próximo posto, ${nf.name}, em ${Math.round((nf.along - this.progress) / 1000)} quilômetros.`;
      speak(msg);
      this.ui.toast('😴 ' + msg, 15000);
    }
  }

  // Parada de descanso (sono) informada: zera o contador de cansaço.
  rested() {
    this.lastStopEnd = Date.now();
    this.movingSec = 0;
    this.nextFatigueAt = this.fatigueLimit();
  }

  // Parada registrada no botão (sem esperar os 2 minutos).
  manualStop() {
    if (!this.lastFix) return null;
    if (!this.inStop) this.inStop = { start: Date.now(), lat: this.lastFix.lat, lon: this.lastFix.lon, auto: false };
    return this.inStop;
  }

  fatigueLimit() {
    const hour = new Date().getHours();
    const night = hour >= 22 || hour < 5;
    return (night ? Math.min(90, this.settings.fatigueMin) : this.settings.fatigueMin) * 60;
  }
}
