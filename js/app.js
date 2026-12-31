import { getSettings, saveSettings, listTrips, saveTrip, loadTrip, deleteTrip, uid, kv } from './store.js';
import { geocode, route, cityAt, addressAt, roadDistances } from './routing.js';
import { fetchAlongRoute, fuelGaps, CATEGORIES, lodgingNear, radarsNear, fetchSpeedLimits, tollPlazas } from './pois.js';
import { buildPlan, DEFAULT_PREFS, money, FUEL, fuelCost, melhorHoraSaida } from './planner.js';
import { makeLine, locate, pointAt, fmtDist, fmtDur, fmtClock } from './geo.js';
import * as Radars from './radars.js';
import * as Music from './music.js';
import * as Voice from './voice.js';
import * as Spotify from './spotify.js';
import { Nav } from './nav.js';
import * as Places from './places.js';
import { CONFIG } from './config.js';
import { searchPlaces, suggestPlaces, setSearchKey } from './search.js';
import * as Cities from './cities.js';
import { Mascot, PORTRAIT } from './mascot.js';
import { Companion } from './companion.js';
import { Share, newCode, cleanCode, valeEsperar } from './share.js';
import { sightsNear, typeInfo, hoursPt, closedOn, typicalFood, foodNear } from './guide.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Link vindo do mapa/backup só abre se for http(s) — "javascript:..." nunca.
const urlSegura = (u) => (/^https?:\/\//i.test(String(u || '').trim()) ? esc(String(u).trim()) : '');

const S = {
  settings: null,
  alts: [],
  altIdx: 0,
  points: [],
  trip: null,
  nav: null,
  watchId: null,
  sim: null,
  wakeLock: null,
  follow: true,
  lastFix: null,
  confirmQueue: [],
  confirmTimer: null,
  lastMarked: null,
  presets: new Map(), // texto do campo → lugar já conhecido (favorito, recente)
  pick: null, // escolha de ponto no mapa
  rec: null, // gravador do histórico
};

// ================= Mapa =================
const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([-15.8, -47.9], 4);
// Mapa: com a chave da TomTom usa o mapa dela (pode ser baixado ao longo da
// rota para funcionar sem sinal); sem chave, ou se a TomTom falhar, o OpenStreetMap.
const OSM_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ttTileUrl = (key) => `https://api.tomtom.com/map/1/tile/basic/main/{z}/{x}/{y}.png?key=${encodeURIComponent(key)}&tileSize=256`;
let tileKey = CONFIG.tomtomKey || '';
const baseLayer = L.tileLayer(tileKey ? ttTileUrl(tileKey) : OSM_URL, {
  maxZoom: 19,
  crossOrigin: 'anonymous', // assim o service worker consegue guardar as imagens do mapa
  attribution: tileKey ? '© TomTom · © OpenStreetMap' : '© OpenStreetMap',
}).addTo(map);
let tileErrors = 0;
baseLayer.on('tileerror', () => {
  // Muitos erros com internet (chave recusada, cota do dia): volta para o OSM.
  if (tileKey && navigator.onLine && ++tileErrors > 12) {
    tileKey = '';
    baseLayer.setUrl(OSM_URL);
    map.attributionControl.removeAttribution('© TomTom · © OpenStreetMap').addAttribution('© OpenStreetMap');
  }
});
baseLayer.on('tileload', () => { tileErrors = Math.max(0, tileErrors - 1); });
function useTileKey(key) {
  if (!key || key === tileKey) return;
  tileKey = key;
  baseLayer.setUrl(ttTileUrl(key));
}

// ---------- Mapa do caminho para usar sem sinal ----------
// Baixa os pedaços do mapa numa faixa dos dois lados da rota (zoom 12 a 16;
// viagens longas sem o 16). Ficam guardados pelo service worker.
function lon2x(lon, z) { return Math.floor(((lon + 180) / 360) * 2 ** z); }
function lat2y(lat, z) { const r = (lat * Math.PI) / 180; return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z); }
function routeTiles(pts, maxTiles = 6000) {
  const P = pts.map(([lat, lon]) => ({ lat, lon }));
  const build = (zooms) => {
    const set = new Set();
    for (const z of zooms) {
      const step = (40075016 * Math.cos((P[0].lat * Math.PI) / 180)) / 2 ** z / 2; // meio pedaço
      let acc = 0;
      for (let i = 0; i < P.length; i++) {
        if (i > 0) {
          const a = P[i - 1], b = P[i];
          const d = Math.hypot((b.lat - a.lat) * 111320, (b.lon - a.lon) * 111320 * Math.cos((a.lat * Math.PI) / 180));
          const n = Math.ceil(d / step);
          for (let k = 1; k <= n; k++) {
            const t = k / n, lat = a.lat + (b.lat - a.lat) * t, lon = a.lon + (b.lon - a.lon) * t;
            const x = lon2x(lon, z), y = lat2y(lat, z);
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) set.add(`${z}/${x + dx}/${y + dy}`);
          }
          acc += d;
        } else {
          const x = lon2x(P[0].lon, z), y = lat2y(P[0].lat, z);
          for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) set.add(`${z}/${x + dx}/${y + dy}`);
        }
      }
    }
    return [...set];
  };
  let tiles = build([12, 13, 14, 15, 16]);
  if (tiles.length > maxTiles) tiles = build([11, 12, 13, 14, 15]);
  if (tiles.length > maxTiles) tiles = build([10, 11, 12, 13, 14]);
  return tiles.slice(0, maxTiles * 1.5);
}
let mapPrefetch = null;
async function prefetchRouteMap(trip, { quiet = false } = {}) {
  if (!tileKey || !navigator.onLine || !trip?.pts?.length) return;
  if (mapPrefetch === trip.id) return;
  mapPrefetch = trip.id;
  const tiles = routeTiles(trip.pts);
  const url = (t) => ttTileUrl(tileKey).replace('{z}/{x}/{y}', t);
  let done = 0, fail = 0, i = 0;
  if (!quiet) toast(`🗺️ Baixando o mapa do caminho para usar sem sinal… (0%)`, 4000);
  const worker = async () => {
    while (i < tiles.length) {
      const t = tiles[i++];
      try { const r = await fetch(url(t)); if (!r.ok) fail++; } catch { fail++; }
      done++;
      if (!quiet && done % 150 === 0) toast(`🗺️ Baixando o mapa do caminho… (${Math.round((done / tiles.length) * 100)}%)`, 3000);
      if (fail > 40) return; // sem internet ou cota acabou: para
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  trip.mapSaved = fail <= 40 ? Date.now() : 0;
  if (!quiet) toast(fail > 40 ? '⚠ Não deu para baixar o mapa inteiro do caminho (sinal fraco?). O que baixou fica guardado.' : `🗺️ Mapa do caminho salvo: funciona sem sinal (${tiles.length.toLocaleString('pt-BR')} pedaços).`, 5000);
  if (fail > 40) mapPrefetch = null;
}
const layers = {
  alts: L.layerGroup().addTo(map),
  route: L.layerGroup().addTo(map),
  pois: L.layerGroup().addTo(map),
  radars: L.layerGroup().addTo(map),
  places: L.layerGroup().addTo(map),
  track: L.layerGroup().addTo(map),
  rejoin: L.layerGroup().addTo(map),
  me: L.layerGroup().addTo(map),
};
map.on('dragstart', () => { if (S.nav) { S.follow = false; setMapRotation(false); } });

// Tocar e segurar no mapa (fora da navegação): ir para cá, salvar lugar ou marcar radar.
let menuPoint = null;
map.on('contextmenu', (e) => {
  if (S.nav) return;
  menuPoint = { lat: e.latlng.lat, lon: e.latlng.lng };
  $('#mmWhere').textContent = `📍 ${menuPoint.lat.toFixed(5)}, ${menuPoint.lon.toFixed(5)}`;
  $('#mapMenu').hidden = false;
});
let pickMarker = null;
let pickPt = null;
map.on('click', (e) => {
  if (!S.pick) return;
  pickPt = { lat: e.latlng.lat, lon: e.latlng.lng };
  if (!pickMarker) pickMarker = L.marker(e.latlng, { draggable: true, zIndexOffset: 2000 }).on('dragend', () => { const ll = pickMarker.getLatLng(); pickPt = { lat: ll.lat, lon: ll.lng }; });
  pickMarker.setLatLng(e.latlng).addTo(map);
  $('#pickOk').disabled = false;
});
function endPick(pt) {
  const fn = S.pick;
  S.pick = null;
  document.body.classList.remove('picking');
  $('#pickBanner').hidden = true;
  if (pickMarker) pickMarker.remove();
  setTimeout(() => map.invalidateSize(), 50);
  fn?.(pt);
}
// Escolha de ponto em tela cheia, já com zoom de rua, para achar a porta de casa.
function pickOnMap({ center, text = 'Toque no mapa no ponto exato (dá pra arrastar o alfinete)' } = {}) {
  return new Promise((resolve) => {
    S.pick = resolve;
    pickPt = null;
    $('#pickText').textContent = text;
    $('#pickOk').disabled = true;
    $('#toast').hidden = true;
    document.body.classList.add('picking');
    $('#pickBanner').hidden = false;
    setTimeout(() => {
      map.invalidateSize();
      if (center) {
        map.setView([center.lat, center.lon], 18);
        pickPt = { lat: center.lat, lon: center.lon };
        if (!pickMarker) pickMarker = L.marker([center.lat, center.lon], { draggable: true, zIndexOffset: 2000 }).on('dragend', () => { const ll = pickMarker.getLatLng(); pickPt = { lat: ll.lat, lon: ll.lng }; });
        pickMarker.setLatLng([center.lat, center.lon]).addTo(map);
        $('#pickOk').disabled = false;
      }
    }, 80);
  });
}
$('#pickCancel').onclick = () => endPick(null);
$('#pickOk').onclick = () => endPick(pickPt);
$('#mmCancel').onclick = () => { $('#mapMenu').hidden = true; };
$('#mapMenu').onclick = (e) => { if (e.target.id === 'mapMenu') $('#mapMenu').hidden = true; };
$('#mmGo').onclick = () => {
  $('#mapMenu').hidden = true;
  goTo({ ...menuPoint, label: `Ponto no mapa (${menuPoint.lat.toFixed(4)}, ${menuPoint.lon.toFixed(4)})` });
};
$('#mmSave').onclick = () => {
  $('#mapMenu').hidden = true;
  openPlaceEditor({ kind: 'fav', lat: menuPoint.lat, lon: menuPoint.lon });
};
$('#mmRadar').onclick = async () => {
  $('#mapMenu').hidden = true;
  const v = prompt('Limite de velocidade do radar (km/h) — deixe vazio se não souber:', '');
  if (v === null) return;
  await Radars.add({ lat: menuPoint.lat, lon: menuPoint.lon, limit: parseInt(v, 10) || null, source: 'meu', note: 'colocado no mapa' });
  await drawRadars();
  toast('📷 Radar adicionado.', 2500);
  if (S.trip && $('#tripSummary').innerHTML.trim()) renderSummary(S.trip);
};

// Enquadra no pedaço do mapa que não está coberto pelo painel de baixo.
function fitVisible(bounds) {
  const mapR = $('#map').getBoundingClientRect();
  const plan = $('#v-plan');
  let bottom = 30;
  if (!plan.hidden) bottom = Math.max(30, mapR.bottom - plan.getBoundingClientRect().top + 20);
  map.fitBounds(bounds, { paddingTopLeft: [30, 30], paddingBottomRight: [30, bottom], maxZoom: 17, animate: false });
}

function setPlanCollapsed(on) {
  const plan = $('#v-plan');
  if (on) {
    plan.scrollTop = 0;
    // Altura do painel abaixado = até os atalhos (Casa, Trabalho, 🔍), que continuam visíveis.
    const q = $('#quickPlaces');
    const h = Math.min(q.offsetTop + q.offsetHeight + 14, window.innerHeight * 0.45);
    plan.style.top = `calc(100% - var(--tabs-h) - var(--safe-b) - ${Math.round(h)}px)`;
  } else {
    plan.style.top = '';
  }
  plan.classList.toggle('collapsed', on);
  $('#planHandleText').textContent = on ? 'toque para voltar às opções' : 'toque para ver o mapa';
  setTimeout(() => {
    map.invalidateSize();
    const l = layers.route.getLayers()[0];
    if (l?.getBounds) fitVisible(l.getBounds());
  }, 280);
}
$('#planHandle').onclick = () => setPlanCollapsed(!$('#v-plan').classList.contains('collapsed'));

function icon(html, cls = 'mk', size = 24) {
  return L.divIcon({ html: `<div class="${cls}">${html}</div>`, className: '', iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
}

// Com muitos radares (base importada), desenha só os da área visível.
const RADAR_DRAW_ALL = 400;
let radarDrawnBox = null;
async function drawRadars() {
  layers.radars.clearLayers();
  let list = await Radars.all();
  radarDrawnBox = null;
  if (list.length > RADAR_DRAW_ALL) {
    if (map.getZoom() < 11) return; // de longe não dá pra ver mesmo
    radarDrawnBox = map.getBounds().pad(0.6);
    list = list.filter((r) => radarDrawnBox.contains([r.lat, r.lon])).slice(0, 700);
  }
  for (const r of list) {
    const active = Radars.isActive(r);
    const h = Radars.HAZARDS[r.kind];
    if (h) {
      if (!active) continue;
      L.marker([r.lat, r.lon], { icon: icon(h.icon, 'mk hazard', 26) })
        .bindPopup(`<b>${h.icon} ${h.word}</b><br>marcado por você<br>✅ ${r.confirmations} · ❌ ${r.denials}`)
        .addTo(layers.radars);
      continue;
    }
    const cls = `mk radar${active ? '' : ' off'}${r.confirmations ? '' : ' pending'}`;
    L.marker([r.lat, r.lon], { icon: icon(r.limit || '📷', cls, 28) })
      .bindPopup(`<b>Radar ${r.limit ? r.limit + ' km/h' : ''}</b><br>${Radars.status(r)}<br>✅ ${r.confirmations} · ❌ ${r.denials}`)
      .addTo(layers.radars);
  }
}

map.on('moveend zoomend', () => {
  // Só redesenha quando saiu da área já desenhada (não a cada passo do GPS).
  if (Radars.count() <= RADAR_DRAW_ALL) return;
  const v = map.getBounds();
  if (!radarDrawnBox ? map.getZoom() >= 11 : !radarDrawnBox.contains(v) || map.getZoom() < 11) drawRadars();
});

function drawTrip(trip, fit = true) {
  layers.route.clearLayers();
  layers.pois.clearLayers();
  if (!trip) return;
  const line = L.polyline(trip.pts, { color: '#33c3ff', weight: 7, opacity: .9 }).addTo(layers.route);
  const casing = L.polyline(trip.pts, { color: '#003b52', weight: 11, opacity: .5 }).addTo(layers.route).bringToBack();
  S.routeDraw = { pts: trip.pts, lines: [line, casing], at: -1 }; // para ir apagando o trecho já feito
  const s = trip.pts[0], e = trip.pts[trip.pts.length - 1];
  L.marker(s, { icon: icon('🟢') }).addTo(layers.route);
  L.marker(e, { icon: icon('🏁') }).addTo(layers.route);
  for (const p of trip.pois || []) {
    const c = CATEGORIES[p.cat];
    L.marker([p.lat, p.lon], { icon: icon(c.icon) })
      .bindPopup(`<b>${esc(p.name)}</b><br>${c.label}${p.h24 ? ' · 24h' : ''}<br>km ${(p.along / 1000).toFixed(0)} da rota${p.hours && !p.h24 ? '<br>' + esc(p.hours) : ''}`)
      .addTo(layers.pois);
  }
  if (fit) fitVisible(line.getBounds());
}

// ================= Navegação entre telas =================
const views = ['v-intro', 'v-plan', 'v-trip', 'v-places', 'v-cities', 'v-drive', 'v-radars', 'v-music', 'v-settings'];
function show(id) {
  for (const v of views) $('#' + v).hidden = v !== id;
  document.body.classList.toggle('intro', id === 'v-intro');
  document.body.classList.toggle('driving', id === 'v-drive');
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('active', b.dataset.view === id);
  if (id === 'v-radars') renderRadarList();
  if (id === 'v-music') renderMusic();
  if (id === 'v-settings') renderSettings();
  if (id === 'v-plan') {
    $('#v-plan').classList.remove('collapsed');
    $('#walkWarn').hidden = !S.settings.walkTest;
    renderQuick();
    if (!$('#from').value && (!S.here || Date.now() - S.here.t > 60000)) locateMe({ center: !S.trip });
  }
  if (id === 'v-places') renderPlaces();
  if (id === 'v-cities') renderCityReport();
  if (id === 'v-trip') { initTripForm(); renderTpChips(); }
  // Viagem em andamento e você foi às abas: a pílula "Voltar para a viagem".
  $('#backTrip').hidden = !S.nav || id === 'v-drive' || id === 'v-intro';
  if (id === 'v-plan') renderModeSeg();
  if (id !== 'v-places' && id !== 'v-cities') layers.track.clearLayers();
  if (id === 'v-cities') $('#tabs button[data-view="v-places"]').classList.add('active');
  setTimeout(() => map.invalidateSize(), 50);
}
for (const b of document.querySelectorAll('#tabs button')) b.onclick = () => show(b.dataset.view);
// Sair da tela da viagem sem encerrar: os avisos (voz, radares) continuam.
function toMenu() {
  $('#stepsPanel').hidden = true;
  $('#iconMenu').hidden = true;
  setMapRotation(false);
  S.follow = false;
  show('v-plan');
  toast('🚗 A viagem continua (avisos de voz ligados). Toque em “Voltar” embaixo para retornar.', 4500);
}
$('#stepsMenu').onclick = toMenu;
$('#qmMenu').onclick = toMenu;
$('#backTrip').onclick = () => { show('v-drive'); S.follow = true; requestAnimationFrame(placeSideButtons); };

// Carro / A pé direto na tela da rota (o modo a pé usa rota de pedestre).
function renderModeSeg() {
  const walk = !!S.settings.walkTest;
  for (const b of $('#modeSeg').querySelectorAll('button')) b.classList.toggle('active', (b.dataset.m === 'walk') === walk);
}
for (const b of $('#modeSeg').querySelectorAll('button')) {
  b.onclick = async () => {
    S.settings.walkTest = b.dataset.m === 'walk';
    S.settings.walkSince = Date.now();
    await saveSettings(S.settings);
    renderModeSeg();
    $('#walkWarn').hidden = !S.settings.walkTest;
    clearAlts(); showRouteBar(null);
    toast(S.settings.walkTest ? '🚶 Modo a pé: rota para pedestre e avisos em distâncias curtas. Trace a rota de novo.' : '🚗 Modo carro.', 3500);
  };
}

// Planejar: lugares salvos (Casa, Trabalho…) como atalhos na saída e no destino.
async function renderTpChips() {
  const favs = await Places.favorites();
  const mk = (sel, input, here) => {
    const box = $(sel);
    box.innerHTML = (here ? '<button class="btn" data-i="here">📍 Onde estou</button>' : '') +
      favs.map((p, i) => `<button class="btn" data-i="${i}">${p.icon || '⭐'} <span>${esc(p.name)}</span></button>`).join('');
    for (const b of box.querySelectorAll('button')) {
      b.onclick = () => {
        if (b.dataset.i === 'here') { $(input).value = ''; return; }
        const p = favs[+b.dataset.i];
        const text = `${p.icon || '⭐'} ${p.name}`;
        S.presets.set(text, { lat: p.lat, lon: p.lon, label: text });
        $(input).value = text;
      };
    }
  };
  mk('#tpFromChips', '#tpFrom', true);
  mk('#tpToChips', '#tpTo', false);
}


let toastTimer;
function toast(msg, ms = 5000) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
$('#toast').onclick = () => { $('#toast').hidden = true; };

function applyName() {
  for (const el of document.querySelectorAll('[data-appname]')) el.textContent = S.settings.appName;
  document.title = S.settings.appName;
}

// ================= Abertura =================
function greet() {
  const h = new Date().getHours();
  $('#introHello').textContent = h < 5 ? 'Boa viagem, com calma nesta madrugada' : h < 12 ? 'Bom dia, boa viagem' : h < 18 ? 'Boa tarde, boa viagem' : 'Boa noite, boa viagem';
}

$('#btnIntroMusic').onclick = () => trilhaToggle();
$('#btnIntroGo').onclick = () => { Voice.unlock(); show('v-plan'); };

function introHint(text) {
  const el = $('#introNoMusic');
  el.textContent = text || '';
  el.hidden = !text;
}

Music.onChange((st) => {
  const label = st.track ? `${st.playing ? '♪ ' : '⏸ '}${st.track.name}` : '';
  $('#mNow').textContent = st.track ? label : '—';
  $('#mPlay').textContent = st.playing ? '⏸' : '▶';
  for (const li of document.querySelectorAll('#trackList li')) li.classList.toggle('playing', li.dataset.id === st.track?.id && st.playing);
  if (useSpotify()) return;
  $('#introPlaying').textContent = label;
  $('#btnIntroMusic').textContent = st.playing ? '⏸ Pausar a trilha' : '🎷 Tocar a trilha da viagem';
});
Voice.setDucking({ duck: Music.duck, unduck: Music.unduck });

// ================= Trilha: Spotify ou arquivos do celular =================
const useSpotify = () => S.settings.musicSource === 'spotify' && Spotify.connected();
S.sp = { playing: false };

function setSpPlaying(v) {
  S.sp.playing = v;
  $('#spPlay').textContent = v ? '⏸' : '▶';
  if (!useSpotify()) return;
  const name = S.settings.spotifyItem?.name || 'Spotify';
  $('#introPlaying').textContent = `${v ? '♪ ' : '⏸ '}${name} · Spotify`;
  $('#btnIntroMusic').textContent = v ? '⏸ Pausar a trilha' : '🎷 Tocar a trilha da viagem';
}

// Trilha: a escolhida em Músicas; senão a "trilha preferida" (texto) buscada no Spotify.
async function spItem() {
  if (S.settings.spotifyItem) return S.settings.spotifyItem;
  const q = (S.settings.trackQuery || '').trim();
  if (!q) {
    const e = new Error('Escolha a sua trilha na aba 🎵 Músicas.');
    e.noItem = true;
    throw e;
  }
  const { artists, playlists } = await Spotify.search(q);
  const a = artists.find((x) => x.name.toLowerCase() === q.toLowerCase()) || artists[0] || playlists[0];
  if (a) {
    S.settings.spotifyItem = a;
    await saveSettings(S.settings);
    renderSpChoice();
  }
  return a;
}

function spFail(e) {
  if (e.noItem) { toast('🎵 ' + e.message, 5000); return; }
  const needApp = e.reason === 'NO_ACTIVE_DEVICE' || e.status === 404 || e.status === 403;
  toast('🟢 ' + e.message + (needApp ? ' Abrindo o Spotify…' : ''), 7000);
  if (needApp) window.open(Spotify.openLink(S.settings.spotifyItem), '_blank');
}

async function spStart({ quiet = false } = {}) {
  try {
    await Spotify.play(await spItem());
    setSpPlaying(true);
    setTimeout(spRefresh, 1500);
    return true;
  } catch (e) {
    if (quiet) introHint(`Spotify: ${e.message} Depois toque em “Tocar a trilha”.`);
    else spFail(e);
    return false;
  }
}

async function trilhaToggle() {
  Voice.unlock();
  if (useSpotify()) {
    try {
      if (S.sp.playing) {
        await Spotify.pause();
        setSpPlaying(false);
        return;
      }
      const item = await spItem();
      const pb = await Spotify.playback().catch(() => null);
      if (pb?.context?.uri && pb.context.uri === item?.uri) await Spotify.resume();
      else await Spotify.play(item);
      setSpPlaying(true);
      setTimeout(spRefresh, 1500);
    } catch (e) {
      spFail(e);
    }
    return;
  }
  if (!Music.tracks().length) {
    // Sem nada configurado: abre a trilha preferida (ou o Spotify) no app do Spotify.
    toast('🟢 Abrindo o Spotify… dê play lá e volte para cá.', 6000);
    window.open(spEasyLink(), '_blank');
    return;
  }
  Music.toggle();
}

async function spRefresh() {
  if (!Spotify.connected()) return;
  try {
    const pb = await Spotify.playback();
    setSpPlaying(!!pb?.is_playing);
    $('#spNow').textContent = pb?.item ? `♪ ${pb.item.name} — ${(pb.item.artists || []).map((a) => a.name).join(', ')}` : '';
  } catch { /* sem internet: ignora */ }
}

function spEasyLink() {
  const q = (S.settings.trackQuery || '').trim();
  return q ? `https://open.spotify.com/search/${encodeURIComponent(q)}` : 'https://open.spotify.com/';
}
function renderSpEasy() {
  const q = (S.settings.trackQuery || '').trim();
  $('#trackQuery').value = q;
  $('#spEasyOpen').href = spEasyLink();
  $('#spEasyOpen').textContent = q ? `🟢 Abrir ${q} no Spotify` : '🟢 Abrir o Spotify';
  if (!$('#spSearch').value) $('#spSearch').value = q;
}
$('#trackQuery').onchange = async () => {
  S.settings.trackQuery = $('#trackQuery').value.trim();
  S.settings.spotifyItem = null; // a próxima vez busca a trilha nova
  await saveSettings(S.settings);
  renderSpEasy();
  renderSpChoice();
  toast(S.settings.trackQuery ? `🎵 Trilha da viagem: ${S.settings.trackQuery}` : '🎵 Sem trilha preferida.', 2500);
};

function renderSpChoice() {
  const it = S.settings.spotifyItem;
  const q = (S.settings.trackQuery || '').trim();
  $('#spChoice').textContent = it ? `${it.kind === 'artista' ? '🎤' : '📃'} ${it.name}${it.owner ? ' · ' + it.owner : ''}` : q ? `🎤 ${q}` : 'Nenhuma ainda — busque abaixo';
  renderSpEasy();
  $('#spOpen').href = Spotify.openLink(it);
}

async function renderMusic() {
  const src = S.settings.musicSource;
  for (const b of document.querySelectorAll('#srcSeg button')) b.classList.toggle('active', b.dataset.src === src);
  $('#srcSpotify').hidden = src !== 'spotify';
  $('#srcLocal').hidden = src !== 'local';
  renderTracks();
  const ok = Spotify.connected();
  const fixedId = !!CONFIG.spotifyClientId;
  $('#spEasy').hidden = ok;
  $('#spAdvanced').hidden = ok;
  $('#spConnected').hidden = !ok;
  // Com o Client ID já embutido no app, basta um toque em "Conectar".
  $('#spSteps').hidden = fixedId;
  $('#spClientId').hidden = fixedId;
  $('#btnSpConnect').textContent = fixedId ? '🟢 Conectar Spotify' : '🟢 Autorizar Spotify';
  $('#spRedirect').textContent = Spotify.redirectUri();
  $('#spClientId').value = S.settings.spotifyClientId || '';
  renderSpEasy();
  if (!ok) return;
  renderSpChoice();
  spRefresh();
  if (!S.sp.user) {
    try {
      S.sp.user = (await Spotify.me()).display_name || 'você';
    } catch (e) {
      S.sp.user = '';
      if (e.status === 403) toast('🟢 ' + e.message, 7000);
    }
  }
  $('#spUser').textContent = S.sp.user || 'você';
}

for (const b of document.querySelectorAll('#srcSeg button')) {
  b.onclick = async () => {
    if (b.dataset.src === S.settings.musicSource) return;
    if (b.dataset.src === 'spotify') Music.pause();
    else if (S.sp.playing) Spotify.pause().then(() => setSpPlaying(false)).catch(() => {});
    S.settings.musicSource = b.dataset.src;
    await saveSettings(S.settings);
    $('#introPlaying').textContent = '';
    $('#btnIntroMusic').textContent = '🎷 Tocar a trilha da viagem';
    renderMusic();
  };
}

$('#btnCopyRedirect').onclick = async () => {
  try {
    await navigator.clipboard.writeText(Spotify.redirectUri());
    toast('Endereço copiado.', 2000);
  } catch {
    toast('Copie manualmente: ' + Spotify.redirectUri());
  }
};

$('#btnSpConnect').onclick = async () => {
  const id = CONFIG.spotifyClientId || $('#spClientId').value.trim();
  if (!/^[0-9a-f]{32}$/i.test(id)) return toast('O Client ID tem 32 letras/números. Confira se copiou certo.');
  if (!CONFIG.spotifyClientId) S.settings.spotifyClientId = id;
  S.settings.musicSource = 'spotify';
  await saveSettings(S.settings);
  Spotify.setClientId(id);
  try {
    await Spotify.login(); // vai para o Spotify e volta para o app
  } catch (e) {
    toast('⚠ ' + e.message);
  }
};

$('#btnSpLogout').onclick = async () => {
  if (!confirm('Desconectar o Spotify deste app?')) return;
  await Spotify.logout();
  S.sp = { playing: false };
  renderMusic();
};

function renderSpResults(items) {
  const ul = $('#spResults');
  ul.innerHTML = items.map((it, i) => `
    <li data-i="${i}">
      ${it.image ? `<img src="${esc(it.image)}" alt="">` : '<span>🎵</span>'}
      <div class="grow"><div class="title">${esc(it.name)}</div><div class="sub">${it.kind === 'artista' ? 'artista' : 'playlist' + (it.owner ? ' de ' + esc(it.owner) : '')}</div></div>
      <button class="btn">Usar</button>
    </li>`).join('') || '<p class="hint">Nada encontrado.</p>';
  for (const li of ul.querySelectorAll('li')) {
    li.querySelector('button').onclick = async () => {
      S.settings.spotifyItem = items[+li.dataset.i];
      await saveSettings(S.settings);
      renderSpChoice();
      ul.innerHTML = '';
      toast(`🎷 Trilha da viagem: ${S.settings.spotifyItem.name}`, 3000);
      spStart();
    };
  }
}

$('#btnSpSearch').onclick = async () => {
  const q = $('#spSearch').value.trim();
  if (!q) return;
  try {
    const { artists, playlists } = await Spotify.search(q);
    renderSpResults([...artists.slice(0, 3), ...playlists]);
  } catch (e) {
    toast('⚠ ' + e.message);
  }
};
$('#spSearch').onkeydown = (e) => { if (e.key === 'Enter') $('#btnSpSearch').click(); };
$('#btnSpMine').onclick = async () => {
  try {
    renderSpResults(await Spotify.myPlaylists());
  } catch (e) {
    toast('⚠ ' + e.message);
  }
};
$('#spPlay').onclick = () => trilhaToggle();
$('#spNext').onclick = () => Spotify.next().then(() => setTimeout(spRefresh, 700)).catch(spFail);
$('#spPrev').onclick = () => Spotify.prev().then(() => setTimeout(spRefresh, 700)).catch(spFail);

// ================= Planejamento =================
function getPosition(opts = {}) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('GPS indisponível neste aparelho.'));
    // Alguns celulares nunca respondem se a permissão ficar "pendurada": trava extra.
    const guard = setTimeout(() => reject(new Error('não consegui sua localização. Confira se a localização está permitida para o app/Safari.')), 20000);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        clearTimeout(guard);
        S.here = { ...(S.here || {}), lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, t: Date.now() };
        resolve({ lat: p.coords.latitude, lon: p.coords.longitude });
      },
      (e) => {
        clearTimeout(guard);
        const why = e.code === 1 ? 'a localização está bloqueada. Permita em Ajustes › Privacidade › Serviços de Localização › Safari (ou o app).' : 'não consegui sua localização agora (' + e.message + ').';
        reject(new Error(why));
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000, ...opts },
    );
  });
}

// ---------- Saída = onde você está ----------
// Mesma versão do sw.js: aparece em Ajustes para saber se o celular já pegou a nova.
const APP_VERSION = 'v65';
let hereMarker = null;
let mascot = null; // Kravenox (um só, usado no planejamento e na viagem)
let lastAddrAt = null;
async function locateMe({ center = false } = {}) {
  const box = $('#fromHere');
  try {
    const p = await getPosition({ maximumAge: 15000 });
    box.classList.remove('err');
    if (!S.nav) {
      // Kravenox já aparece aqui (e brinca enquanto você planeja); senão, o ponto azul.
      const krav = (S.settings.carIcon || 'arrow') === 'kravenox';
      if (krav && !mascot) mascot = new Mascot();
      const icon = krav ? mascot.icon : L.divIcon({ html: '<div class="me"></div>', className: '', iconSize: [22, 22], iconAnchor: [11, 11] });
      if (!hereMarker) hereMarker = L.marker([p.lat, p.lon], { icon, zIndexOffset: 900 });
      else if (hereMarker.options.icon !== icon && (krav || hereMarker.options.icon === mascot?.icon)) hereMarker.setIcon(icon);
      hereMarker.setLatLng([p.lat, p.lon]);
      if (!layers.me.hasLayer(hereMarker)) layers.me.addLayer(hereMarker);
      if (krav) mascot.update({ kmh: 0, mode: S.settings.mascotFun || 'always' });
      if (center) map.setView([p.lat, p.lon], 15);
    }
    // Endereço só se mudou de lugar (economiza consultas).
    if (!lastAddrAt || Math.hypot((p.lat - lastAddrAt.lat) * 111000, (p.lon - lastAddrAt.lon) * 111000) > 80) {
      lastAddrAt = p;
      $('#fromHereText').textContent = `📍 ${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;
      try {
        const addr = await addressAt(p.lat, p.lon);
        if (addr) { S.here.label = addr; $('#fromHereText').textContent = addr; }
      } catch { /* sem internet: fica a coordenada */ }
    } else if (S.here?.label) {
      $('#fromHereText').textContent = S.here.label;
    }
    return S.here;
  } catch (e) {
    box.classList.add('err');
    $('#fromHereText').textContent = '⚠ ' + e.message.charAt(0).toUpperCase() + e.message.slice(1);
    return null;
  }
}

// Texto na saída: vazio = onde você está (mostra o cartão), senão o campo.
function setFrom(text) {
  $('#from').value = text || '';
  $('#fromHere').hidden = !!text;
  $('#fromRow').hidden = !text;
}
$('#btnFromOther').onclick = () => {
  $('#fromHere').hidden = true;
  $('#fromRow').hidden = false;
  $('#from').focus();
};
$('#fromHere').onclick = (e) => { if (e.target.id !== 'btnFromOther' && $('#fromHere').classList.contains('err')) locateMe({ center: true }); };

$('#btnMyLoc').onclick = () => { setFrom(''); locateMe({ center: true }); };

$('#btnAddVia').onclick = () => {
  const wrap = document.createElement('div');
  wrap.className = 'row';
  wrap.innerHTML = '<input class="via" placeholder="Passar por (cidade, rodovia, coordenadas…)"><button class="btn icon">✕</button>';
  wrap.querySelector('button').onclick = () => wrap.remove();
  $('#vias').append(wrap);
  wrap.querySelector('input').focus();
};

async function resolvePlace(text, what, boxSel = '#geoResults') {
  const preset = S.presets.get(text);
  if (preset) return preset;
  const fav = await Places.matchFavorite(text);
  if (fav) return { lat: fav.lat, lon: fav.lon, label: `${fav.icon} ${fav.name}` };
  const res = await searchPlaces(text, S.here);
  if (!res.length) throw new Error(`Não encontrei "${text}" (${what}). Tente só o tipo de lugar (ex.: “UPA”, “posto”) para ver os mais perto, inclua o bairro, ou toque e segure no mapa no ponto.`);
  if (res.length === 1) return res[0];
  return chooseResult(res, what, boxSel);
}

// Vários resultados: mostra a lista para o usuário escolher o certo.
function chooseResult(results, what, boxSel = '#geoResults') {
  return new Promise((resolve0, reject0) => {
    const box = $(boxSel);
    const done = (fn, v) => { S.pendingChoose = null; box.innerHTML = ''; fn(v); };
    const resolve = (v) => done(resolve0, v);
    const reject = (e) => done(reject0, e);
    S.pendingChoose = () => reject(new Error('Busca cancelada.'));
    S.onChoosing?.(what);
    box.innerHTML = `<div class="choose-head"><span>Qual ${what}?</span><button class="btn" data-none>✕ Nenhum destes, vou corrigir</button></div>
      <ul class="list geo-pick">${results.map((r, i) =>
      `<li data-i="${i}"><div class="grow"><div class="title">${esc(r.label.split(',')[0])}</div><div class="sub">${esc(r.label.split(',').slice(1).join(',').trim())}</div></div>${r.km != null ? `<span class="tag">${r.km < 10 ? r.km.toFixed(1).replace('.', ',') : Math.round(r.km)} km</span>` : ''}</li>`).join('')}
      <li data-i="-1"><div class="grow sub">✕ Nenhum destes — vou digitar de outro jeito</div></li></ul>`;
    const none = () => {
      reject(new Error('Busca cancelada.'));
      // Volta para o campo com o texto selecionado, pronto para corrigir.
      const plan = boxSel === '#geoResults';
      const field = what === 'saída' ? (plan ? '#from' : '#tpFrom') : what === 'destino' ? (plan ? '#to' : '#tpTo') : null;
      if (field) { $(field).focus(); $(field).select(); }
      toast('Corrija o texto (dica: inclua a cidade) e toque em buscar de novo.', 4000);
    };
    box.querySelector('[data-none]').onclick = none;
    for (const li of box.querySelectorAll('li')) {
      li.onclick = () => {
        const i = +li.dataset.i;
        if (i < 0) none();
        else resolve(results[i]);
      };
    }
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
}

// Começou a corrigir o texto enquanto a lista estava aberta? Some com a lista.
document.addEventListener('input', (e) => {
  if (S.pendingChoose && e.target.matches('#to, #from, .via, #tpTo, #tpFrom, .tp-stop')) S.pendingChoose();
});

// Preenche o destino com um lugar conhecido e já traça a rota a partir de onde você está.
function goTo(place) {
  const text = place.name ? `${place.icon || '📍'} ${place.name}` : place.label;
  S.presets.set(text, { lat: place.lat, lon: place.lon, label: text });
  $('#to').value = text;
  setFrom('');
  $('#vias').innerHTML = '';
  show('v-plan');
  $('#btnRoute').click();
}

$('#btnSwap').onclick = () => {
  const a = $('#from').value || (S.here?.label ? '' : ''), b = $('#to').value;
  setFrom(b);
  $('#to').value = a;
  if (!a) toast('Saída = destino anterior. Agora escolha o novo destino (ou toque em 🏠).', 4000);
};

let routeGen = 0;
function routeBtn(text, busy = true) {
  const btn = $('#btnRoute');
  btn.textContent = text;
  btn.classList.toggle('busy', busy);
}

// Posição atual: usa a que já temos (até 2 min) para não esperar o GPS de novo.
async function hereNow() {
  if (S.here && Date.now() - S.here.t < 120000) return { lat: S.here.lat, lon: S.here.lon, label: 'Minha localização' };
  return { ...(await getPosition()), label: 'Minha localização' };
}

$('#btnRoute').onclick = async () => {
  // Já está buscando? O botão vira "cancelar".
  if (S.routeBusy) {
    routeGen++;
    S.pendingChoose?.();
    S.routeBusy = false;
    routeBtn('Traçar rota', false);
    $('#geoResults').innerHTML = '';
    return;
  }
  const to = $('#to').value.trim();
  if (!to) return toast('Informe o destino.');
  const gen = ++routeGen;
  const alive = () => gen === routeGen;
  S.routeBusy = true;
  S.onChoosing = (what) => routeBtn(`↓ Escolha o ${what} na lista (ou toque para cancelar)`);
  $('#routeAlts').innerHTML = '';
  $('#prepareBox').hidden = true;
  $('#tripSummary').innerHTML = '';
  showRouteBar(null);
  try {
    const fromTxt = $('#from').value.trim();
    routeBtn(fromTxt ? '🔎 Procurando a saída… (toque para cancelar)' : '📍 Pegando sua localização… (toque para cancelar)');
    const from = fromTxt ? await resolvePlace(fromTxt, 'saída') : await hereNow();
    if (!alive()) return;
    const vias = [];
    for (const inp of document.querySelectorAll('#vias .via')) {
      if (!inp.value.trim()) continue;
      routeBtn('🔎 Procurando as paradas… (toque para cancelar)');
      vias.push(await resolvePlace(inp.value.trim(), 'parada'));
      if (!alive()) return;
    }
    routeBtn('🔎 Procurando o destino… (toque para cancelar)');
    const dest = await resolvePlace(to, 'destino');
    if (!alive()) return;
    // Já está no destino (ex.: tocou em Casa estando em casa)?
    const meters = Math.hypot((dest.lat - from.lat) * 111000, (dest.lon - from.lon) * 111000 * Math.cos(from.lat * Math.PI / 180));
    if (!vias.length && meters < 150) {
      const nm = dest.label?.split(',')[0] || 'no destino';
      toast(`📍 Você já está em ${nm} (a ${Math.round(meters)} metros). Não precisa de rota.`, 5000);
      Voice.speak(`Você já está em ${nm.replace(/^[^\p{L}\d]+/u, '')}.`);
      return;
    }
    routeBtn('🛣️ Calculando a rota… (toque para cancelar)');
    const alts = await route([from, ...vias, dest], { foot: S.settings.walkTest });
    if (!alive()) return;
    if (alts[0]?.footFallback) toast('⚠ O servidor de rota a pé não respondeu: esta rota é de CARRO, pode passar por rodovia.', 9000);
    // Seu caminho de sempre (de dia / de noite) entra como primeira opção.
    if (!vias.length && !S.settings.walkTest) {
      const pref = await Places.findRoutePref(from, dest).catch(() => null);
      if (pref) {
        try {
          const [pr] = await route([from, ...pref.via.map(([lat, lon]) => ({ lat, lon })), dest], { silentVias: true });
          const same = alts.findIndex((a) => Math.abs(a.distance - pr.distance) / pr.distance < 0.03);
          if (same >= 0) { const [a] = alts.splice(same, 1); a.pref = pref.part; alts.unshift(a); } else { pr.pref = pref.part; alts.unshift(pr); }
        } catch { /* sem internet ou rota estranha: segue com as opções normais */ }
      }
    }
    if (!alive()) return;
    S.points = [from, ...vias, dest];
    S.alts = alts;
    Places.addRecent(dest).then(renderSuggestions);
    S.altIdx = 0;
    renderAlts();
    if (alts.length > 1) toast(alts[0].pref ? `⭐ Seu caminho de ${alts[0].pref} vem primeiro. Há ${alts.length - 1} outra${alts.length > 2 ? 's' : ''} opç${alts.length > 2 ? 'ões' : 'ão'} em cinza no mapa.` : `🛣️ ${alts.length} opções: toque na linha cinza para trocar.`, 5000);
  } catch (e) {
    if (alive() && e.message !== 'Busca cancelada.') toast('⚠ ' + e.message.charAt(0).toUpperCase() + e.message.slice(1), 9000);
  } finally {
    if (alive()) {
      S.routeBusy = false;
      S.onChoosing = null;
      routeBtn('Traçar rota', false);
    }
  }
};

function shortLabel(p) {
  return (p.label || '').split(',')[0];
}

function renderAlts() {
  const box = $('#routeAlts');
  const pts = S.points.map((p, i) => `<div class="sub">${i === 0 ? '🟢' : i === S.points.length - 1 ? '🏁' : '📍'} ${esc(p.label)}</div>`).join('');
  box.innerHTML = `<div class="geo-pick">${pts}</div>` + S.alts.map((a, i) => `
    <div class="alt ${i === S.altIdx ? 'sel' : ''}" data-i="${i}">
      <b>${fmtDist(a.distance)} · ${fmtDur(a.duration)}</b>${a.pref ? ` <span class="tag">⭐ seu caminho de ${a.pref}</span>` : i === (S.alts[0]?.pref ? 1 : 0) ? ' <span class="tag">mais rápida</span>' : ''}
      <div class="hint">via ${esc(a.summary || '—')}</div>
    </div>`).join('') +
    (S.alts.length > 1 ? '<p class="hint">Toque para escolher. Quer outro caminho? Use “passar obrigatoriamente por”.</p>' : '');
  // Tocar numa opção: escolhe e abaixa o painel para mostrar a rota no mapa.
  for (const el of box.querySelectorAll('.alt')) el.onclick = () => { S.altIdx = +el.dataset.i; renderAlts(); setPlanCollapsed(true); };
  layers.alts.clearLayers();
  S.alts.forEach((a, i) => {
    if (i === S.altIdx) return;
    L.polyline(a.pts, { color: '#8899aa', weight: 5, opacity: .7 }).on('click', () => { S.altIdx = i; renderAlts(); }).addTo(layers.alts);
  });
  const sel = S.alts[S.altIdx];
  drawTrip({ pts: sel.pts, pois: [] });
  $('#prepareBox').hidden = false;
  $('#tripName').value = `${shortLabel(S.points[0])} → ${shortLabel(S.points[S.points.length - 1])}`;
  showRouteBar({ distance: sel.distance, duration: sel.duration, dest: shortLabel(S.points[S.points.length - 1]) });
}

function tripFromAlt(sel) {
  return {
    id: uid(),
    name: $('#tripName').value.trim() || `${shortLabel(S.points[0])} → ${shortLabel(S.points[S.points.length - 1])}`,
    created: Date.now(),
    pts: sel.pts,
    distance: sel.distance,
    duration: sel.duration,
    summary: sel.summary,
    steps: sel.steps,
    legs: sel.legs,
    places: S.points.map((p) => ({ lat: p.lat, lon: p.lon, label: p.label })),
    pois: [],
  };
}

// Baixa postos, radares e limites do caminho. onProgress(0..1).
// Radares e pedágios chegam primeiro e já entram na viagem em andamento.
async function downloadRouteData(trip, onProgress = () => {}) {
  const line = makeLine(trip.pts.map(([lat, lon]) => ({ lat, lon })));
  let partialAt = 0, added = 0;
  const onPartial = async ({ radars, pois }) => {
    added += await Radars.mergeOSM(radars);
    trip.pois = [...(trip.pois || []).filter((p) => p.cat !== 'toll'), ...pois].sort((a, b) => a.along - b.along);
    if (S.nav?.trip === trip && Date.now() - partialAt > 1500) {
      partialAt = Date.now();
      S.nav.pois = trip.pois;
      S.nav.allRadars = await Radars.all();
      S.nav.routeRadars = S.nav.projectRadars(S.nav.allRadars);
      drawRadars();
    }
  };
  const { pois, radars, complete } = await fetchAlongRoute(line, S.settings.poiRadius, (f) => onProgress(f * 0.7), onPartial);
  trip.pois = pois;
  trip.poisOk = true;
  trip.poisPartial = !complete;
  await loadLimits(trip, line, (f) => onProgress(0.7 + f * 0.3));
  added += await Radars.mergeOSM(radars);
  await saveTrip(trip);
  if (!complete) toast('⚠ Parte dos postos do caminho não veio (servidor do mapa lento). Radares e pedágios que chegaram já estão ativos; dá para tocar em “Atualizar dados” depois.', 8000);
  return added;
}

function clearAlts() {
  layers.alts.clearLayers();
  S.alts = [];
  $('#routeAlts').innerHTML = '';
  $('#prepareBox').hidden = true;
}

// Barra fixa "6,6 km · 10 min  ▶ Iniciar" (visível até com o painel abaixado).
function showRouteBar(info) {
  const bar = $('#routeBar');
  bar.hidden = !info;
  if ($('#v-plan').classList.contains('collapsed')) setTimeout(() => setPlanCollapsed(true), 0);
  if (!info) return;
  $('#rbMain').textContent = `${S.settings.walkTest ? '🚶 A pé · ' : ''}${info.distance < 1000 ? `${Math.round(info.distance)} metros` : fmtDist(info.distance)} · ${fmtDur(info.duration)}`;
  const fc = fuelCost(info.distance, carPrefs());
  $('#rbSub').textContent = `até ${info.dest} · chegada ${fmtClock(new Date(Date.now() + info.duration * 1000))} · ⛽ ~${moneyBR(fc.cost)}`;
}

// ▶ Iniciar: começa na hora; radares/postos/limites chegam em segundo plano.
$('#btnRouteCancel').onclick = () => {
  clearAlts();
  showRouteBar(null);
  S.trip = null;
  drawTrip(null);
  $('#tripSummary').innerHTML = '';
  $('#to').value = '';
  setPlanCollapsed(false);
  if (S.here) map.setView([S.here.lat, S.here.lon], 15);
};

$('#btnGo').onclick = async () => {
  Voice.unlock(); // toque do usuário: garante a voz da saída (iPhone)
  let trip;
  if (S.alts.length) {
    trip = tripFromAlt(S.alts[S.altIdx]);
    // Escolheu uma opção que não é a primeira? Vira o seu caminho deste horário.
    if (S.altIdx > 0 && S.points.length === 2) Places.saveRoutePref(S.points[0], S.points[1], trip.pts);
    await saveTrip(trip);
    clearAlts();
    S.trip = trip;
    renderSavedTrips();
  } else if (S.trip) {
    trip = S.trip;
  } else return;
  showRouteBar(null);
  await startDrive(trip, false);
  // Primeiro radares/postos (mais importantes); depois o mapa do caminho.
  (trip.poisOk ? Promise.resolve() : fetchRouteDataLive(trip)).finally(() => prefetchRouteMap(trip));
};

// Baixa radares/postos/limites da rota com a viagem já andando. Se o servidor
// do mapa demorar ou falhar, tenta de novo sozinho (1, 2 e 4 min depois).
async function fetchRouteDataLive(trip, attempt = 0) {
  if (S.nav?.trip !== trip) return;
  trip.poisLoading = true;
  try {
    const added = await downloadRouteData(trip);
    trip.poisLoading = false;
    if (S.nav?.trip !== trip) return;
    // Atualiza a navegação em andamento com o que chegou.
    S.nav.pois = trip.pois;
    S.nav.limits = trip.speedLimits || [];
    S.nav.allRadars = await Radars.all();
    S.nav.routeRadars = S.nav.projectRadars(S.nav.allRadars);
    drawTrip(trip, false);
    const n = S.nav.routeRadars.length;
    if (n) toast(`📷 ${n === 1 ? '1 radar' : n + ' radares'} no caminho${added ? ` (${added} novo${added > 1 ? 's' : ''} do mapa)` : ''}. Alertas ativos.`, 5000);
    // Pedágios do caminho: quantos e quanto, de uma vez (sem precisar somar).
    const ta = tollsAhead({ progress: S.nav.progress });
    const fc = fuelCost(S.nav.line ? S.nav.line.length : trip.distance, carPrefs());
    if (ta) {
      Voice.speak(`${ta.n === 1 ? 'Um pedágio' : `${ta.n} pedágios`} no caminho, ${ta.guess ? 'cerca de ' : ''}${Math.round(ta.total)} reais. Com o combustível, a viagem sai por volta de ${Math.round(ta.total + fc.cost)} reais.`);
      toast(`💰 ${ta.n} pedágio${ta.n > 1 ? 's' : ''} ${ta.guess ? '~' : ''}${moneyBR(ta.total)} + ⛽ ~${moneyBR(fc.cost)} = ~${moneyBR(ta.total + fc.cost)}. Toque no banner verde (☰) para ver a lista e informar valores.`, 8000);
    } else if (trip.distance > 30000) {
      toast(`⛽ Gasto provável com ${fc.label}: ~${moneyBR(fc.cost)} (sem pedágios no caminho).`, 5000);
    }
    // Só fala se mudou o que já foi dito na saída (sem repetir).
    const nR = S.nav.routeRadars.filter((x) => !Radars.isHazard(x.r)).length;
    if (nR !== S.departRadars) Voice.speak(nR ? `Agora são ${nR === 1 ? 'um radar' : `${nR} radares`} no caminho.` : 'Nenhum radar conhecido no caminho.', { force: true });
  } catch {
    trip.poisOk = false;
    trip.poisLoading = attempt < 3; // ainda vai tentar de novo?
    if (S.nav?.trip !== trip) return;
    const mine = S.nav.routeRadars?.length || 0;
    const base = mine ? `Seus ${mine === 1 ? '1 radar salvo está ativo' : `${mine} radares salvos estão ativos`}.` : 'Os radares que você marcar já funcionam.';
    if (attempt < 3) {
      const min = 2 ** attempt;
      // 1ª falha: tenta de novo em silêncio (não cobre o lembrete do cinto).
      if (attempt > 0) toast(`⏳ ${navigator.onLine ? 'O servidor do mapa está demorando' : 'Sem internet agora'} para mandar os radares da rota — tento de novo em ${min} min. ${base}`, 7000);
      setTimeout(() => fetchRouteDataLive(trip, attempt + 1), min * 60000);
    } else {
      toast(`⚠ Não consegui baixar os radares do mapa desta rota. ${base}`, 7000);
    }
  }
}

$('#btnPrepare').onclick = async () => {
  const sel = S.alts[S.altIdx];
  if (!sel) return;
  const btn = $('#btnPrepare');
  const bar = $('#prepProgress');
  btn.disabled = true;
  btn.textContent = 'Baixando dados da estrada…';
  bar.hidden = false;
  bar.firstElementChild.style.width = '3%';
  const trip = tripFromAlt(sel);
  try {
    const added = await downloadRouteData(trip, (f) => { bar.firstElementChild.style.width = `${Math.round(f * 100)}%`; });
    if (added) toast(`📷 ${added === 1 ? '1 radar do mapa adicionado' : added + ' radares do mapa adicionados'} à sua base (como “não confirmado”).`, 7000);
  } catch (e) {
    trip.poisOk = false;
    toast('⚠ Não consegui baixar postos/radares agora (' + e.message + '). A rota foi salva; tente “Atualizar dados” depois.', 10000);
  }
  await saveTrip(trip);
  prefetchRouteMap(trip); // mapa do caminho para usar sem sinal
  S.trip = trip;
  clearAlts();
  bar.hidden = true;
  btn.disabled = false;
  btn.textContent = '⬇ Salvar e preparar para usar sem internet';
  drawTrip(trip);
  drawRadars();
  await renderSummary(trip);
  renderSavedTrips();
};

async function routeRadarCount(trip) {
  const line = makeLine(trip.pts.map(([lat, lon]) => ({ lat, lon })));
  let n = 0;
  for (const r of await Radars.all()) {
    if (Radars.isActive(r) && locate(line, r, 0, line.pts.length - 1, 45)) n++;
  }
  return n;
}

async function renderSummary(trip) {
  showRouteBar({ distance: trip.distance, duration: trip.duration, dest: (trip.name.split('→')[1] || trip.name).trim() });
  const pois = trip.pois || [];
  const count = (c) => pois.filter((p) => p.cat === c).length;
  const gaps = fuelGaps(pois, trip.distance);
  const big = gaps.filter((g) => g.len > S.settings.fuelGapKm * 1000);
  const nRadar = await routeRadarCount(trip);
  const fuels = pois.filter((p) => p.cat === 'fuel');
  const night = pois.filter((p) => (p.cat === 'fuel' || p.cat === 'food') && p.h24);
  const listItems = (arr) => arr.map((p) => `<li data-pi="${pois.indexOf(p)}"><span>${CATEGORIES[p.cat].icon}</span><div class="grow"><div class="title">${esc(p.name)}${p.h24 ? '<span class="tag h24">24h</span>' : ''}</div><div class="sub">km ${(p.along / 1000).toFixed(0)} · ${p.offset} m da pista</div></div></li>`).join('');
  $('#tripSummary').innerHTML = `
    <div class="summary">
      <h3 style="margin-top:0">${esc(trip.name)}</h3>
      <div class="grid">
        <div><b>${fmtDist(trip.distance)}</b><small>distância</small></div>
        <div><b>${fmtDur(trip.duration)}</b><small>${S.settings.walkTest ? '🚶 a pé' : 'tempo previsto'}</small></div>
        <div><b>${nRadar}</b><small>radares</small></div>
        <div><b>${count('fuel')}</b><small>⛽ postos</small></div>
        <div><b>${count('food')}</b><small>🍽️ restaurantes</small></div>
        <div><b>${count('rest') + count('lodging')}</b><small>🅿️🛏️ paradas</small></div>
      </div>
      ${trip.poisOk === false ? '<div class="warn">Postos e radares do mapa ainda não foram baixados para esta viagem.</div>' : ''}
      ${big.map((g) => `<div class="warn">⛽ Trecho de <b>${fmtDist(g.len)}</b> sem posto: do km ${(g.from / 1000).toFixed(0)} ao km ${(g.to / 1000).toFixed(0)}. Abasteça antes!</div>`).join('')}
      ${!big.length && fuels.length ? `<div class="hint">Maior trecho sem posto: ${fmtDist(gaps[0].len)}.</div>` : ''}
      <button class="btn primary wide" id="btnStart">▶ Iniciar viagem</button>
      <div class="row wrap" style="margin-top:8px">
        <button class="btn" id="btnSim">🧪 Simular</button>
        <button class="btn" id="btnRefresh">🔄 Atualizar</button>
        ${trip.plan ? '<button class="btn" id="btnSeePlan">🧭 Roteiro</button>' : ''}
      </div>
      <details style="margin-top:10px"><summary>⛽ Postos na rota (${fuels.length})</summary><ul class="list">${listItems(fuels)}</ul></details>
      <details><summary>🌙 Abertos 24h (${night.length})</summary><ul class="list">${listItems(night)}</ul></details>
      <details><summary>🍽️ Restaurantes (${count('food')})</summary><ul class="list">${listItems(pois.filter((p) => p.cat === 'food'))}</ul></details>
      ${(() => {
        const tl = tollPlazas(applyTollPrices(pois));
        if (!tl.length) return '';
        const tot = tl.reduce((a, t) => a + (t.price ?? tollAvg()), 0);
        return `<details><summary>💰 Pedágios (${tl.length}) · ${tl.some((t) => t.price == null) ? '~' : ''}${moneyBR(tot)}</summary><ul class="list">${tl.map((t, i) => `<li data-tl="${i}"><span>💰</span><div class="grow"><div class="title">${esc(t.name)}${t.freeFlow ? ' (free-flow)' : ''}</div><div class="sub">km ${(t.along / 1000).toFixed(0)} · ${t.price != null ? moneyBR(t.price) : `~${moneyBR(tollAvg())} estimativa — toque para informar`}</div></div></li>`).join('')}</ul></details>`;
      })()}
      <details><summary>🛏️ Paradas e hotéis (${count('rest') + count('lodging')})</summary><ul class="list">${listItems(pois.filter((p) => p.cat === 'rest' || p.cat === 'lodging'))}</ul></details>
    </div>
    <div class="summary guide-slot" data-trip="${trip.id}"></div>`;
  renderGuide(trip);
  for (const li of $('#tripSummary').querySelectorAll('li[data-pi]')) li.onclick = () => openPoi(pois[+li.dataset.pi], trip);
  const tlList = tollPlazas(pois);
  for (const li of $('#tripSummary').querySelectorAll('li[data-tl]')) li.onclick = async () => { if (await askTollPrice(tlList[+li.dataset.tl])) renderSummary(trip); };
  $('#btnStart').onclick = () => startDrive(trip, false);
  $('#btnSim').onclick = () => startDrive(trip, true);
  $('#btnRefresh').onclick = () => refreshTrip(trip);
  if (trip.plan) $('#btnSeePlan').onclick = () => { show('v-trip'); renderPlan(trip); };
}

// Limites de velocidade da via: se falhar, a viagem segue sem eles.
async function loadLimits(trip, line, onProgress) {
  try {
    trip.speedLimits = await fetchSpeedLimits(line, onProgress);
  } catch {
    trip.speedLimits = trip.speedLimits || [];
  }
}

async function refreshTrip(trip) {
  toast('Atualizando postos, pedágios e radares…', 60000);
  try {
    const added = await downloadRouteData(trip);
    const plazas = tollPlazas(trip.pois).length;
    toast(`Atualizado: ${trip.pois.length} pontos na rota, ${plazas} pedágio${plazas === 1 ? '' : 's'}, ${added} radares novos.`, 6000);
    drawTrip(trip, false);
    drawRadars();
    renderSummary(trip);
  } catch (e) {
    toast('⚠ Falhou: ' + e.message);
  }
}

async function renderSavedTrips() {
  const list = await listTrips();
  const ul = $('#savedTrips');
  ul.innerHTML = list.length ? list.map((t) => `
    <li data-id="${esc(t.id)}">
      <div class="grow"><div class="title">${esc(t.name)}</div><div class="sub">${fmtDist(t.distance)} · ${fmtDur(t.duration)} · ${new Date(t.created).toLocaleDateString('pt-BR')}</div></div>
      <button class="btn" data-a="open">Abrir</button><button class="btn" data-a="back" title="Rota de volta">↩</button><button class="btn" data-a="del">🗑</button>
    </li>`).join('') : '<p class="hint">Nenhuma viagem salva ainda.</p>';
  for (const li of ul.querySelectorAll('li')) {
    li.querySelector('[data-a=open]').onclick = async () => {
      const trip = await loadTrip(li.dataset.id);
      S.trip = trip;
      layers.alts.clearLayers();
      drawTrip(trip);
      await renderSummary(trip);
      $('#tripSummary').scrollIntoView({ behavior: 'smooth' });
    };
    li.querySelector('[data-a=back]').onclick = async () => {
      const trip = await loadTrip(li.dataset.id);
      const pl = trip.places || [];
      if (pl.length < 2) return toast('Esta viagem não tem os pontos salvos.');
      const a = pl[pl.length - 1], b = pl[0];
      const ta = a.label.split(',')[0], tb = b.label === 'Minha localização' ? 'Ponto de saída da ida' : b.label.split(',')[0];
      S.presets.set(ta, a);
      S.presets.set(tb, b);
      setFrom(ta);
      $('#to').value = tb;
      $('#vias').innerHTML = '';
      $('#btnRoute').click();
    };
    li.querySelector('[data-a=del]').onclick = async () => {
      if (!confirm('Apagar esta viagem? (os radares continuam salvos)')) return;
      await deleteTrip(li.dataset.id);
      if (S.trip?.id === li.dataset.id) { S.trip = null; drawTrip(null); $('#tripSummary').innerHTML = ''; }
      renderSavedTrips();
    };
  }
}

$('#btnFree').onclick = () => startDrive(null, false);

// ================= Dirigindo =================
async function startDrive(trip, simulate, resume = null) {
  Voice.unlock();
  if (S.nav) stopDrive(); // começou outra viagem pelo menu: encerra a anterior (fica salva no histórico)
  layers.me.clearLayers(); // tira o ponto de "onde você está" do planejamento
  S.rec = null;
  if (!simulate && S.settings.recordDrives) {
    const existing = resume?.driveId ? await Places.loadDrive(resume.driveId) : null;
    S.rec = new Places.DriveRecorder({ tripId: trip?.id || null, name: trip ? trip.name : 'Só radar', existing });
    if (!existing) S.rec.d.walk = !!S.settings.walkTest; // a pé ou de carro (para o relatório da semana)
    Places.active.set({ tripId: trip?.id || null, driveId: S.rec.id, name: trip ? trip.name : 'Só radar' });
  }
  S.follow = true;
  S.simulating = !!simulate;
  Cities.resetTrack();
  S.nav = new Nav({ trip, radars: await Radars.all(), settings: S.settings, ui: { render, askConfirm, toast, onStop, onStopEnd } });
  drawTrip(trip, false);
  layers.alts.clearLayers();
  show('v-drive');
  $('#turn').hidden = !trip;
  $('#walkBadge').hidden = !S.settings.walkTest;
  $('#poiStrip').hidden = !trip;
  $('#etaClock').textContent = trip ? '--:--' : 'Só radar';
  $('#etaRem').textContent = trip ? '' : `${(await Radars.all()).filter(Radars.isActive).length} radares na base`;
  requestWakeLock();
  if (simulate && trip) startSim(trip);
  else startGps();
  const nR = S.nav.routeRadars.filter((x) => !Radars.isHazard(x.r)).length;
  S.departRadars = nR;
  if (resume) return Voice.speak('Viagem retomada. A rota continua a mesma.');
  Voice.speak(trip ? departureSpeech(trip, nR) : `Modo alerta de radar ativado. ${safetyReminder()} Boa viagem!`, { force: true });
  const night = new Date().getHours() >= 18 || new Date().getHours() < 6;
  toast(S.settings.walkTest ? '🚶 Boa caminhada! Atenção ao atravessar.' : `🔒 Coloque o cinto  ·  💡 ${night ? 'Acenda os faróis' : 'Farol baixo na estrada'}`, 6000);
  requestAnimationFrame(placeSideButtons);
  if (!S.settings.sideHintSeen) {
    S.settings.sideHintSeen = true;
    saveSettings(S.settings);
    setTimeout(() => S.nav && toast('💡 Dica: segure um botão da lateral e arraste para onde quiser.', 6000), 14000);
  }
}

// "Saindo agora para Casa. São 6 quilômetros, chegada prevista às 18 e 45…"
function departureSpeech(trip, nR) {
  const dest = trip.places?.length ? trip.places[trip.places.length - 1].label : (trip.name.split('→')[1] || trip.name);
  const name = dest.replace(/^[^\p{L}\d]+/u, '').split(',')[0].trim(); // tira emoji (🏠) e o resto do endereço
  const km = trip.distance / 1000;
  const dist = km < 1 ? `${Math.round(trip.distance / 50) * 50} metros` : `${Math.round(km) || 1} quilômetro${Math.round(km) === 1 ? '' : 's'}`;
  const eta = new Date(Date.now() + trip.duration * 1000);
  const h = eta.getHours(), m = eta.getMinutes();
  const when = m === 0 ? `às ${h}` : `às ${h} e ${m}`;
  // Curto: destino, distância, chegada, radares, cinto/faróis.
  const radars = nR ? ` ${nR === 1 ? 'Um radar' : `${nR} radares`} no caminho.` : '';
  const days = trip.plan?.days?.length > 1 ? ` ${trip.plan.days.length} dias de viagem.` : '';
  return `Saindo para ${name}. ${dist}, chegada ${when}.${radars}${days} ${safetyReminder()} ${S.settings.walkTest ? 'Boa caminhada!' : 'Boa viagem!'}`;
}

// Lembrete de segurança na saída: cinto sempre; faróis (lei do farol baixo em
// rodovia) — à noite, "acenda os faróis"; de dia, "farol baixo na estrada".
function safetyReminder(now = new Date()) {
  if (S.settings.walkTest) return 'Cuidado ao atravessar.';
  const h = now.getHours();
  const night = h >= 18 || h < 6;
  return night ? 'Cinto e faróis.' : 'Cinto, e farol baixo na estrada.';
}

// Sem GPS = sem alerta. Nunca falhar em silêncio: avisa quando o sinal some.
function gpsWatchdog() {
  clearInterval(S.gpsTimer);
  S.lastFixAt = Date.now();
  S.gpsLost = false;
  S.gpsTimer = setInterval(() => {
    if (!S.nav || S.sim) return;
    if (!S.gpsLost && Date.now() - S.lastFixAt > 20000) {
      S.gpsLost = true;
      Voice.beep({ times: 3, freq: 500, force: true });
      Voice.speak('Atenção: sem sinal de GPS. Os alertas de radar estão parados até o sinal voltar.', { force: true });
      toast('📡 Sem sinal de GPS — alertas parados até o sinal voltar. Confira se o app está aberto e a localização permitida.', 15000);
    }
  }, 5000);
}

function gpsOk() {
  S.lastFixAt = Date.now();
  if (S.gpsLost) {
    S.gpsLost = false;
    Voice.speak('Sinal de GPS de volta. Alertas ativos.', { force: true });
    toast('📡 GPS de volta — alertas ativos.', 3000);
  }
}

function startGps() {
  if (!navigator.geolocation) return toast('GPS indisponível neste aparelho.');
  gpsWatchdog();
  S.watchId = navigator.geolocation.watchPosition(
    (p) => gpsOk() || S.nav?.update({
      lat: p.coords.latitude, lon: p.coords.longitude,
      speed: p.coords.speed, heading: p.coords.heading, accuracy: p.coords.accuracy, time: p.timestamp,
    }),
    (e) => toast('GPS: ' + e.message),
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
  );
}

function startSim(trip) {
  const line = makeLine(trip.pts.map(([lat, lon]) => ({ lat, lon })));
  let along = 0;
  const speed = 27; // ~97 km/h
  const factor = 4; // 4x mais rápido que o real
  toast('🧪 Simulação: o carro anda sozinho pela rota (4x).', 4000);
  S.sim = setInterval(() => {
    along += speed * factor;
    if (along > line.length) { clearInterval(S.sim); S.sim = null; along = line.length; }
    const p = pointAt(line, along);
    S.nav?.update({ lat: p.lat, lon: p.lon, speed, heading: p.heading, time: Date.now() * factor });
  }, 1000);
}

async function requestWakeLock() {
  try {
    S.wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    // Sem como travar a tela ligada: pede para o usuário ajustar o celular.
    if (!S.warnedScreen) {
      S.warnedScreen = true;
      // Depois do lembrete do cinto/faróis (6 s), para um não cobrir o outro.
      setTimeout(() => S.nav && toast('⚠ Deixe a tela sempre ligada durante a viagem (iPhone: Ajustes › Tela e Brilho › Bloqueio Automático › Nunca). Com a tela apagada os alertas param.', 15000), 6500);
    }
  }
}
document.addEventListener('visibilitychange', () => {
  if (!S.nav) return;
  if (document.visibilityState === 'visible') {
    requestWakeLock();
    if (S.hiddenAt && Date.now() - S.hiddenAt > 10000) toast('⚠ Enquanto o app ficou fechado/tela apagada, os alertas ficaram parados. Mantenha o app aberto na tela.', 8000);
  } else {
    S.hiddenAt = Date.now();
  }
});

function stopDrive() {
  S.companion = null;
  setTimeout(ensureShareWatch, 500); // continua mandando a posição ao amigo
  document.body.classList.remove('near-turn');
  S.rejoinTried = false;
  $('#backTrip').hidden = true;
  setMapRotation(false);
  // Chegou: o caminho que você DIRIGIU (ex.: pela avenida da praia) fica
  // guardado como o seu de dia/noite para esta origem e destino.
  const tp = S.nav?.trip?.places;
  if (S.nav?.arrived && tp?.length === 2 && S.rec?.d.track.length > 8 && !S.simulating) {
    Places.saveRoutePref(tp[0], tp[1], S.rec.d.track);
  }
  if (S.rec) {
    // Pedágios pelos quais passou e combustível estimado (carro), para o resumo.
    const d = S.rec.d;
    if (S.nav?.pois && !d.walk) {
      const passed = tollPlazas(applyTollPrices(S.nav.pois)).filter((t) => t.along <= S.nav.progress + 50);
      d.tollPaid = passed.reduce((a, t) => a + (t.price ?? tollAvg()), 0);
    }
    if (!d.walk) d.fuelCost = fuelCost(d.distance, carPrefs()).cost;
    S.rec.finish().then((kept) => { if (kept) showTripReport(d); });
    S.rec = null;
  }
  Places.active.clear();
  $('#resumeBox').hidden = true;
  if (S.watchId != null) navigator.geolocation.clearWatch(S.watchId);
  if (S.sim) clearInterval(S.sim);
  S.watchId = S.sim = null;
  clearInterval(S.gpsTimer);
  S.nav = null;
  S.wakeLock?.release?.();
  S.wakeLock = null;
  layers.me.clearLayers();
  $('#confirmBox').hidden = $('#markBox').hidden = $('#stopBox').hidden = true;
  $('#stepsPanel').hidden = true;
  $('#arriveCard').hidden = true;
  arriveKeep = false;
  arriveStopSince = 0;
  S.rejoin = null;
  layers.rejoin.clearLayers();
  curStop = null;
  S.confirmQueue = [];
  show('v-plan');
  drawRadars();
  if (S.trip) { drawTrip(S.trip); renderSummary(S.trip); }
}

// Botões do lado ficam sempre logo acima do painel de baixo (que muda de altura).
new ResizeObserver(([e]) => {
  $('#v-drive').style.setProperty('--db-h', `${Math.round(e.target.offsetHeight)}px`);
}).observe($('#v-drive .drive-bottom'));
// ---------- Botões da lateral móveis ----------
// Segure um botão (meio segundo) e arraste para onde quiser; o lugar fica
// guardado (em proporção da tela, para valer em pé e deitado). Toque normal
// continua funcionando.
const SIDE_IDS = ['btnRecenter', 'btnDriveMusic', 'btnPause', 'btnStop'];
let sideDragged = false; // engole o "clique" que vem logo depois de arrastar
function placeSideButtons() {
  const pos = S.settings.sidePos || {};
  for (const id of SIDE_IDS) {
    const b = $('#' + id);
    const p = pos[id];
    if (!p) { b.classList.remove('moved'); b.style.left = b.style.top = ''; continue; }
    b.classList.add('moved');
    const w = b.offsetWidth || 56, h = b.offsetHeight || 56;
    b.style.left = `${Math.min(innerWidth - w - 4, Math.max(4, p.x * innerWidth - w / 2))}px`;
    b.style.top = `${Math.min(innerHeight - h - 4, Math.max(4, p.y * innerHeight - h / 2))}px`;
  }
}
for (const id of SIDE_IDS) {
  const b = $('#' + id);
  let timer = null, dragging = false, sx = 0, sy = 0;
  b.addEventListener('pointerdown', (e) => {
    sx = e.clientX; sy = e.clientY; dragging = false;
    clearTimeout(timer);
    timer = setTimeout(() => {
      dragging = true;
      b.classList.add('dragging');
      navigator.vibrate?.(25);
      try { b.setPointerCapture(e.pointerId); } catch { /* ok */ }
    }, 450);
  });
  b.addEventListener('pointermove', (e) => {
    if (!dragging) {
      if (Math.hypot(e.clientX - sx, e.clientY - sy) > 12) clearTimeout(timer); // é rolagem/toque, não arrasto
      return;
    }
    e.preventDefault();
    b.classList.add('moved');
    b.style.left = `${Math.min(innerWidth - b.offsetWidth - 4, Math.max(4, e.clientX - b.offsetWidth / 2))}px`;
    b.style.top = `${Math.min(innerHeight - b.offsetHeight - 4, Math.max(4, e.clientY - b.offsetHeight / 2))}px`;
  });
  const end = async (e) => {
    clearTimeout(timer);
    if (!dragging) return;
    dragging = false;
    sideDragged = true;
    setTimeout(() => { sideDragged = false; }, 400);
    b.classList.remove('dragging');
    const r = b.getBoundingClientRect();
    S.settings.sidePos = { ...(S.settings.sidePos || {}), [id]: { x: (r.left + r.width / 2) / innerWidth, y: (r.top + r.height / 2) / innerHeight } };
    await saveSettings(S.settings);
  };
  b.addEventListener('pointerup', end);
  b.addEventListener('pointercancel', end);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  // Depois de arrastar, não dispara a ação do botão.
  b.addEventListener('click', (e) => { if (sideDragged) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
}
addEventListener('resize', placeSideButtons);
$('#btnResetSide').onclick = async () => {
  S.settings.sidePos = {};
  await saveSettings(S.settings);
  placeSideButtons();
  toast('↺ Botões da viagem voltaram ao lugar padrão.', 2500);
};

// Encerrar: toque uma vez (o botão pede confirmação) e toque de novo.
// Sem a janelinha do navegador, que no iPhone às vezes não aparece.
let stopArmed = 0;
$('#btnStop').onclick = () => {
  const b = $('#btnStop');
  if (Date.now() - stopArmed < 8000) {
    stopArmed = 0;
    b.classList.remove('armed');
    b.textContent = '⏹ Encerrar';
    stopDrive();
    return;
  }
  stopArmed = Date.now();
  b.classList.add('armed');
  b.textContent = '⏹ Toque de novo p/ encerrar';
  navigator.vibrate?.(30);
  setTimeout(() => {
    if (Date.now() - stopArmed >= 8000) { b.classList.remove('armed'); b.textContent = '⏹ Encerrar'; }
  }, 8100);
};
$('#btnRecenter').onclick = () => {
  S.follow = true;
  if (S.lastFix) { map.setView([S.lastFix.lat, S.lastFix.lon], 16); setMapRotation(!!S.nav, S.lastHeading); }
  toast(S.settings.mapRotate !== false ? '🧭 Seguindo você, com a direção sempre para cima.' : '🎯 Seguindo você (norte para cima).', 2000);
};
$('#btnDriveMusic').onclick = () => trilhaToggle();

// ---------- Linha da rota vai sumindo atrás de você ----------
function trimRoute(st) {
  const rd = S.routeDraw, nav = S.nav;
  if (!rd || !nav?.line || !nav.trip || rd.pts !== nav.trip.pts) return;
  const p = st.progress ?? nav.progress;
  if (Math.abs(p - rd.at) < 25) return; // só redesenha a cada ~25 m
  rd.at = p;
  const cum = nav.line.cum;
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= p) lo = mid; else hi = mid; }
  const here = pointAt(nav.line, p);
  const rest = [[here.lat, here.lon], ...rd.pts.slice(lo + 1)];
  for (const l of rd.lines) l.setLatLngs(rest);
}

// ---------- Mapa girando com você (direção da viagem sempre para cima) ----------
// O #map fica maior que a tela (diagonal) e gira; os ícones "upright" giram de
// volta para ficar de pé. Arrastar o mapa volta para o norte para cima; 🎯 retoma.
let rotOn = false, rotAngle = 0;
const rootStyle = document.documentElement.style;
function setMapRotation(want, heading) {
  want = want && S.settings.mapRotate !== false;
  if (want !== rotOn) {
    rotOn = want;
    rootStyle.setProperty('--rd', `${Math.ceil(Math.hypot(innerWidth, innerHeight)) + 4}px`);
    document.body.classList.toggle('rot', want);
    if (!want) { rotAngle = 0; rootStyle.setProperty('--rot', '0deg'); rootStyle.setProperty('--hd', '0deg'); }
    map.invalidateSize({ animate: false });
  }
  if (want && heading != null) {
    const delta = ((-heading - rotAngle) % 360 + 540) % 360 - 180; // menor giro (359° → 1°)
    if (Math.abs(delta) < 2) return;
    rotAngle += delta;
    rootStyle.setProperty('--rot', `${rotAngle}deg`);
    rootStyle.setProperty('--hd', `${-rotAngle}deg`);
  }
}
addEventListener('resize', () => { if (rotOn) { rootStyle.setProperty('--rd', `${Math.ceil(Math.hypot(innerWidth, innerHeight)) + 4}px`); map.invalidateSize({ animate: false }); } });

let meMarker = null;
// Ícone do carro: seta grande (padrão), emoji ou uma imagem sua.
const CAR_ICONS = ['arrow', 'kravenox', '🚗', '🚙', '🛻', '🏍️', '🚚', '🦖', '🐉', '🦍'];
let carImage = null;
kv.get('carImage').then((v) => { carImage = v || null; });
function carIcon(heading) {
  const choice = S.settings.carIcon || 'arrow';
  if (choice === 'custom' && carImage) {
    return L.divIcon({ html: `<div class="car-ico upright"><img src="${carImage}" alt=""></div>`, className: '', iconSize: [62, 62], iconAnchor: [31, 31] });
  }
  if (choice !== 'arrow' && choice !== 'custom') {
    return L.divIcon({ html: `<div class="car-ico emoji upright">${choice}</div>`, className: '', iconSize: [44, 44], iconAnchor: [22, 22] });
  }
  const html = heading != null ? `<div class="me-arrow big" style="transform:rotate(${heading}deg)"></div>` : '<div class="me" style="width:30px;height:30px"></div>';
  return L.divIcon({ html, className: '', iconSize: [32, 40], iconAnchor: [16, 20] });
}
// Companheiro: ligado por padrão para quem usa o Kravenox.
const companionOn = () => S.settings.companion ?? ((S.settings.carIcon || 'arrow') === 'kravenox');

function renderCarIcons(sel = '#carIcons') {
  const cur = S.settings.carIcon || 'arrow';
  const face = (c) => c === 'arrow' ? '➤' : c === 'kravenox' ? `<img src="${PORTRAIT}" alt="Kravenox" class="pix" style="width:34px;height:34px">` : c;
  $(sel).innerHTML = CAR_ICONS.map((c) => `<button data-c="${c}" class="${c === cur ? 'sel' : ''}">${face(c)}</button>`).join('') +
    (carImage ? `<button data-c="custom" class="${cur === 'custom' ? 'sel' : ''}"><img src="${carImage}" alt="" style="width:30px;height:30px;border-radius:50%;object-fit:cover"></button>` : '');
  for (const b of $(sel).querySelectorAll('button')) {
    b.onclick = async () => {
      S.settings.carIcon = b.dataset.c;
      await saveSettings(S.settings);
      renderCarIcons(sel);
      refreshMeIcon();
      toast('Ícone trocado.', 1500);
    };
  }
}
// Troca o ícone na hora (sem esperar o próximo ponto do GPS).
function refreshMeIcon() {
  if (!meMarker) return;
  const krav = (S.settings.carIcon || 'arrow') === 'kravenox';
  if (krav && !mascot) mascot = new Mascot();
  meMarker.setIcon(krav ? mascot.icon : carIcon(null));
}
function paintQmSize() { for (const b of $('#qmSize').querySelectorAll('button')) b.classList.toggle('active', b.dataset.s === (S.settings.iconSize || 'm')); }
for (const b of $('#qmSize').querySelectorAll('button')) {
  b.onclick = async () => {
    S.settings.iconSize = b.dataset.s;
    await saveSettings(S.settings);
    paintQmSize();
    document.body.classList.toggle('icon-s', b.dataset.s === 's');
    document.body.classList.toggle('icon-l', b.dataset.s === 'l');
  };
}
function openIconMenu() {
  paintQmSize();
  renderCarIcons('#qmIcons');
  $('#qmFun').value = S.settings.mascotFun || 'always';
  $('#qmComp').checked = companionOn();
  $('#iconMenu').hidden = false;
}
$('#qmFun').onchange = async () => { S.settings.mascotFun = $('#qmFun').value; await saveSettings(S.settings); };
$('#qmComp').onchange = async () => { S.settings.companion = $('#qmComp').checked; await saveSettings(S.settings); };
$('#qmClose').onclick = () => { $('#iconMenu').hidden = true; };
$('#iconMenu').onclick = (e) => { if (e.target.id === 'iconMenu') $('#iconMenu').hidden = true; };
$('#carImage').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  // Reduz a imagem para 128 px (leve e nítida no mapa).
  const img = new Image();
  img.src = URL.createObjectURL(file);
  await img.decode().catch(() => {});
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const side = Math.min(img.naturalWidth, img.naturalHeight) || 128;
  c.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128);
  carImage = c.toDataURL('image/png');
  await kv.set('carImage', carImage);
  S.settings.carIcon = 'custom';
  await saveSettings(S.settings);
  renderCarIcons();
  toast('🦖 Pronto! Seu ícone vai andar pelo mapa.', 3000);
};
let lastActiveSave = 0;
function render(st) {
  const f = st.fix;
  S.lastFix = f;
  if (S.settings.logCities && !S.simulating) Cities.track(f);
  if (share) { share.send(f, { walk: !!S.settings.walkTest }); if (friendInfo.size) updateFriendInfo(); }
  if (S.rec) {
    S.rec.add(f, st.kmh);
    if (Date.now() - lastActiveSave > 60000) {
      lastActiveSave = Date.now();
      Places.active.set({ tripId: S.nav?.trip?.id || null, driveId: S.rec.id, name: S.rec.d.name });
    }
  }
  // velocidade
  $('#spd').textContent = Math.round(st.kmh);
  $('#speedBox').classList.toggle('over', !!(st.radar?.over || st.overRoad));
  $('#limitSign').hidden = !st.roadLimit;
  if (st.roadLimit) $('#limitVal').textContent = st.roadLimit;
  $('#limitNext').hidden = !st.limitDrop;
  if (st.limitDrop) $('#limitNext').textContent = `↓${st.limitDrop.limit} · ${fmtDist(st.limitDrop.d)}`;
  // posição
  const rot = f.heading != null && st.kmh > 3;
  const krav = (S.settings.carIcon || 'arrow') === 'kravenox';
  if (krav && !mascot) mascot = new Mascot();
  const ico = krav ? mascot.icon : carIcon(rot ? f.heading : null);
  if (!meMarker) meMarker = L.marker([f.lat, f.lon], { icon: ico, zIndexOffset: 1000 }).on('click', openIconMenu);
  else if (!krav || meMarker.options.icon !== ico) meMarker.setIcon(ico);
  meMarker.setLatLng([f.lat, f.lon]);
  if (!layers.me.hasLayer(meMarker)) layers.me.addLayer(meMarker);
  // Kravenox companheiro: fala de vez em quando (só voz), nunca por cima de avisos.
  if (companionOn() && !S.simulating) {
    if (!S.companion) S.companion = new Companion();
    const h = new Date().getHours();
    S.companion.tick(st, { movingSec: S.nav?.movingSec || 0, night: h >= 22 || h < 5, fuelKm: st.next?.fuel?.[0] ? st.next.fuel[0].d / 1000 : null, walk: !!S.settings.walkTest });
  }
  if (krav) {
    // Brincadeiras nunca por cima de avisos: radar, limite, fora da rota ou manobra perto.
    const quiet = !!(st.radar || st.overRoad || st.limitDrop || st.off || (st.stepDist != null && st.stepDist < 400 && st.kmh > 3));
    mascot.update({ kmh: st.kmh, heading: rotOn ? 0 : f.heading, arrived: !!st.arrived, quiet, mode: S.settings.mascotFun || 'always' });
  }
  if (f.heading != null && st.kmh > 3) S.lastHeading = f.heading;
  const inDrive = !$('#v-drive').hidden;
  setMapRotation(!!S.nav && S.follow && inDrive, S.lastHeading);
  // Perto de uma entrada/curva (na cidade): ícone menor e mapa mais perto.
  const nearTurn = st.stepDist != null && st.stepDist < 500 && !st.arrived;
  document.body.classList.toggle('near-turn', nearTurn);
  document.body.classList.toggle('icon-s', S.settings.iconSize === 's');
  document.body.classList.toggle('icon-l', S.settings.iconSize === 'l');
  if (S.follow && inDrive) {
    let z = S.nav?.walk ? 17 : st.kmh > 80 ? 15 : 16;
    if (nearTurn && st.kmh < 75 && !S.nav?.walk) z = st.stepDist < 250 ? 18 : 17;
    let c = [f.lat, f.lon];
    // Mapa girando: o carro fica mais embaixo, para ver mais da estrada à frente.
    if (rotOn && S.lastHeading != null) {
      const m = innerHeight * 0.22 * (156543.03 * Math.cos((f.lat * Math.PI) / 180)) / 2 ** z;
      const h = (S.lastHeading * Math.PI) / 180;
      c = [f.lat + (m * Math.cos(h)) / 111320, f.lon + (m * Math.sin(h)) / (111320 * Math.cos((f.lat * Math.PI) / 180))];
    }
    map.setView(c, z, { animate: false });
  }
  trimRoute(st);

  // radar
  const ra = $('#radarAlert');
  if (st.radar) {
    ra.hidden = false;
    ra.classList.toggle('over', !!st.radar.over);
    ra.classList.toggle('hazard', !!st.radar.hazard);
    $('#raTitle').textContent = st.radar.hazard ? st.radar.hazard.word.toUpperCase() : 'RADAR';
    $('#raDist').textContent = fmtDist(st.radar.d);
    $('#raLimit').textContent = st.radar.hazard ? st.radar.hazard.icon : st.radar.limit || '!';
  } else ra.hidden = true;

  if (!S.nav?.trip) return;
  // fora da rota
  $('#offRoute').hidden = !st.off;
  if (st.off) {
    $('#offDist').textContent = `(${fmtDist(st.offDist)})`;
    // Seta apontando para o trajeto, relativa para onde o carro está indo.
    const rel = st.backBearing != null ? st.backBearing - (f.heading ?? 0) : 0;
    $('#backArrow').style.transform = `rotate(${rel}deg)`;
  }
  // Saiu da rota com internet: traça sozinho o caminho de volta (sem precisar tocar).
  // (a pé, perto da rota — até 150 m — basta a voz dizendo para que lado ir)
  if (st.off && !S.rejoin && !S.rejoinTried && navigator.onLine && S.settings.autoRejoin !== false && !(S.settings.walkTest && (st.offDist ?? 0) < 150)) {
    S.rejoinTried = true;
    setTimeout(() => { if (S.nav && S.nav.offRoute && !S.rejoin) rejoinRoute(); }, 2500);
  }
  if (!st.off) S.rejoinTried = false;
  updateRejoin(st, f);
  // manobra
  if (!$('#stepsPanel').hidden) renderSteps(st);
  if (S.rejoin && st.off) {
    // banner mostra o caminho de volta (updateRejoin)
  } else if (st.step) {
    $('#turnArrow').textContent = st.step.arrow;
    $('#turnDist').textContent = fmtDist(st.stepDist);
    $('#turnText').textContent = st.step.type === 'arrive' ? 'até o destino — siga a rota' : st.step.text;
  }
  if (st.arrived) onArrived(st);
  if (!S.nav) return; // encerrou sozinha na chegada
  if (st.arrived) {
    $('#turnArrow').textContent = '🏁';
    $('#turnDist').textContent = 'Chegou!';
    $('#turnText').textContent = 'Você chegou ao destino';
  }
  // chegada
  // A pé: o horário de chegada segue o SEU ritmo (depois de uns minutos andando).
  if (S.settings.walkTest && S.rec?.d.movingSec > 180 && S.rec.d.distance > 250) {
    st.remainingSec = st.remaining / Math.max(0.4, S.rec.d.distance / S.rec.d.movingSec);
  }
  S.navState = st; // p/ o "vale esperar o amigo"
  $('#etaClock').textContent = fmtClock(new Date(Date.now() + st.remainingSec * 1000));
  const ta = tollsAhead(st);
  $('#etaRem').textContent = `${fmtDist(st.remaining)} · ${fmtDur(st.remainingSec)}${ta ? ` · 💰 ${ta.guess ? '~' : ''}${moneyBR(ta.total)}` : ''}`;
  // postos e paradas
  const cards = [];
  S.cardPois = [];
  if (st.planned) {
    const pl = st.planned;
    const ic = pl.kind === 'pernoite' ? '🛏️' : pl.kind === 'almoço' || pl.kind === 'jantar' ? '🍽️' : '☕';
    const opt = pl.optional ? `<div class="n" style="color:var(--gold)">opcional · você parou ${pl.agoMin ? `há ${pl.agoMin} min` : 'há pouco'}</div>` : '';
    cards.push(`<div class="poi ${pl.optional ? 'optional' : 'far'}"><div class="k">${ic} Parada planejada</div><div class="v">${fmtDist(pl.d)}</div><div class="n">${esc(pl.name)} · ${fmtDur(pl.sec)}</div>${opt}</div>`);
  }
  // Amigo no mapa: card com distância e tempo até ele.
  for (const i of friendInfo.values()) cards.push(`<div class="poi"><div class="k">👥 ${esc(i.p.name)}</div><div class="v">${i.road ? (i.road.km < 1 ? Math.round(i.road.km * 1000) + ' m' : i.road.km.toFixed(1).replace('.', ',') + ' km') : i.km != null ? (i.km < 1 ? Math.round(i.km * 1000) + ' m' : i.km.toFixed(1).replace('.', ',') + ' km') : '?'}</div><div class="n">${i.road ? '~' + fmtDur(i.road.sec) + (i.road.walk ? ' a pé' : ' de carro') : 'em linha reta'}</div></div>`);
  const nf = st.next.fuel;
  if (nf[0]) {
    const gap = (nf[1]?.along ?? st.total) - nf[0].along;
    const far = gap > S.settings.fuelGapKm * 1000;
    cards.push(card('⛽ Próximo posto', nf[0], far ? `depois: só em ${fmtDist(gap)}` : (nf[1] ? `seguinte: +${fmtDist(nf[1].d)}` : ''), far));
  } else if (S.nav?.trip && !S.nav.trip.poisOk && S.nav.trip.poisLoading) cards.push('<div class="poi far"><div class="k">⛽ Próximo posto</div><div class="v">buscando…</div><div class="n">baixando postos do caminho</div></div>');
  else if (S.nav?.trip && !S.nav.trip.poisOk) cards.push('<div class="poi far"><div class="k">⛽ Próximo posto</div><div class="v">sem dados</div><div class="n">o servidor do mapa não respondeu</div></div>');
  else cards.push(`<div class="poi far"><div class="k">⛽ Próximo posto</div><div class="v">nenhum</div><div class="n">${S.nav?.trip?.poisPartial ? 'sem dados neste trecho' : 'até o destino'}</div></div>`);
  if (st.next.food[0]) cards.push(card('🍽️ Comer', st.next.food[0]));
  const rest = [...st.next.rest, ...st.next.lodging].sort((a, b) => a.d - b.d)[0];
  if (rest) cards.push(card(rest.cat === 'lodging' ? '🛏️ Dormir' : '🅿️ Parada', rest));
  $('#poiStrip').innerHTML = cards.join('');
}

function card(k, p, extra = '', far = false) {
  S.cardPois.push(p);
  return `<div class="poi ${far ? 'far' : ''}" data-i="${S.cardPois.length - 1}"><div class="k">${k}</div><div class="v">${fmtDist(p.d)}</div>
    <div class="n">${esc(p.name)}${p.h24 ? ' · 24h' : ''} · ${fmtDur(p.sec)}</div>${extra ? `<div class="n" style="color:var(--gold)">${extra}</div>` : ''}</div>`;
}

// ---------- chegada: cartão "Encerrar" e fim automático ----------
let arriveKeep = false;
let arriveStopSince = 0;
function onArrived(st) {
  if (arriveKeep) return;
  if ($('#arriveCard').hidden) $('#toast').hidden = true; // nada por cima do cartão
  $('#arriveCard').hidden = false;
  if (st.kmh < 5) {
    if (!arriveStopSince) arriveStopSince = Date.now();
    const left = 120 - Math.round((Date.now() - arriveStopSince) / 1000);
    $('#arriveAuto').textContent = left > 0 ? `Encerra sozinho em ${left} s parado.` : 'Encerrando…';
    if (left <= 0) { toast('🏁 Viagem encerrada e salva no histórico.', 4000); stopDrive(); }
  } else {
    arriveStopSince = 0;
    $('#arriveAuto').textContent = 'Encerra sozinho depois de 2 min parado.';
  }
}
$('#btnArriveEnd').onclick = () => stopDrive();
$('#btnArriveKeep').onclick = () => { arriveKeep = true; $('#arriveCard').hidden = true; };

// ---------- caminho de volta para a rota (a rota principal não muda) ----------
async function rejoinRoute() {
  const nav = S.nav, f = S.lastFix;
  if (!nav?.line || !f) return;
  const btn = $('#btnRejoin');
  btn.disabled = true;
  btn.textContent = '🧭 Calculando o caminho de volta…';
  try {
    // Volta num ponto um pouco à frente, para não mandar fazer retorno.
    // A pé: volta para o ponto mais perto da rota, por caminho de pedestre.
    const walk = !!S.settings.walkTest;
    const loc = locate(nav.line, f);
    const target = pointAt(nav.line, Math.min(nav.line.length, Math.max(loc?.along ?? 0, nav.progress) + (walk ? 30 : 250)));
    const [r] = await route([{ lat: f.lat, lon: f.lon }, { lat: target.lat, lon: target.lon }], { foot: walk });
    const line = makeLine(r.pts.map(([lat, lon]) => ({ lat, lon })));
    S.rejoin = { line, steps: r.steps.filter((x) => x.type !== 'depart' && x.type !== 'arrive'), spoken: new Map() };
    nav.rejoining = true; // a linha laranja guia; a voz de "a rota fica a X" se cala
    layers.rejoin.clearLayers();
    L.polyline(r.pts, { color: '#ff9f1c', weight: 7, dashArray: '10 8' }).addTo(layers.rejoin);
    const first = S.rejoin.steps[0];
    Voice.speak(first ? `Para voltar à rota: ${first.text}.` : 'Siga em frente para voltar à rota.', { force: true });
    toast(`🧭 Caminho de volta: ${fmtDist(r.distance)} (linha laranja).`, 5000);
  } catch (e) {
    toast(navigator.onLine ? '⚠ Não consegui calcular o caminho de volta (' + e.message + '). Siga a seta.' : '📵 Sem internet para calcular o caminho de volta. Siga a seta: a voz vai dizendo para que lado e a que distância fica a rota.', 7000);
  } finally {
    btn.disabled = false;
    btn.textContent = '🧭 Me leve de volta à rota';
  }
}
$('#btnRejoin').onclick = rejoinRoute;

function updateRejoin(st, f) {
  const rj = S.rejoin;
  if (!rj) return;
  if (!st.off) {
    // Voltou para a rota: some a linha laranja.
    S.rejoin = null;
    if (S.nav) S.nav.rejoining = false;
    layers.rejoin.clearLayers();
    return;
  }
  const loc = locate(rj.line, f);
  if (!loc) return;
  const next = rj.steps.find((x) => x.along > loc.along + 10);
  if (!next) return;
  const d = next.along - loc.along;
  $('#turnArrow').textContent = next.arrow;
  $('#turnDist').textContent = fmtDist(d);
  $('#turnText').textContent = `Volta à rota: ${next.text}`;
  const lvl = d < 40 ? 2 : d < 200 ? 1 : 0;
  if (lvl > (rj.spoken.get(next.along) || 0)) {
    rj.spoken.set(next.along, lvl);
    Voice.speak(lvl === 2 ? next.text : `Em ${Math.round(d / 10) * 10} metros, ${next.text.charAt(0).toLowerCase()}${next.text.slice(1)}`, { force: true });
  }
}

// ---------- valores de pedágio que você informou (ficam para as próximas viagens) ----------
let tollPrices = {};
kv.get('tollPrices').then((v) => { tollPrices = v || {}; });
const tollKey = (p) => `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
const tollAvg = () => S.settings.tripPrefs?.tollAvg ?? 12;
const moneyBR = (v) => `R$ ${v.toFixed(2).replace('.', ',')}`;
// Aplica nos pedágios da viagem os valores que você já informou.
let tollPay = {};
kv.get('tollPay').then((v) => { tollPay = v || {}; });
function applyTollPrices(pois) {
  for (const p of pois || []) {
    if (p.cat !== 'toll') continue;
    if (tollPrices[tollKey(p)] != null) p.price = tollPrices[tollKey(p)];
    if (tollPay[tollKey(p)]) p.pay = tollPay[tollKey(p)];
  }
  return pois;
}
const payText = (pay) => {
  if (!pay) return '';
  const ok = [pay.cash && '💵', pay.card && '💳', pay.pix && '📱Pix', pay.tag && '🏷️'].filter(Boolean).join(' ');
  return ` · ${ok}${pay.pix === false ? ' (sem Pix)' : ''}`;
};
// Valor e formas de pagamento de um pedágio (vale para todas as cabines da praça).
function askTollPrice(plaza) {
  return new Promise((resolve) => {
    const cur = tollPrices[tollKey(plaza)] ?? plaza.price;
    const pay = { ...(tollPay[tollKey(plaza)] || plaza.pay || {}) };
    $('#tmName').textContent = plaza.name && plaza.name !== 'Pedágio' ? plaza.name : 'Pedágio';
    $('#tmPrice').value = cur != null ? String(cur.toFixed ? cur.toFixed(2) : cur).replace('.', ',') : '';
    const paint = () => { for (const b of $('#tmPay').querySelectorAll('button')) b.classList.toggle('sel', !!pay[b.dataset.k]); };
    for (const b of $('#tmPay').querySelectorAll('button')) b.onclick = () => { pay[b.dataset.k] = !pay[b.dataset.k]; paint(); };
    paint();
    $('#tollModal').hidden = false;
    const close = (v) => { $('#tollModal').hidden = true; resolve(v); };
    $('#tmCancel').onclick = () => close(false);
    $('#tmSave').onclick = async () => {
      const n = parseFloat($('#tmPrice').value.replace(',', '.'));
      const marked = Object.values(pay).some(Boolean);
      // Marcou alguma forma: as não marcadas viram "não aceita".
      const payFull = marked ? { cash: !!pay.cash, card: !!pay.card, pix: !!pay.pix, tag: !!pay.tag } : null;
      const same = (S.nav?.trip?.pois || S.trip?.pois || []).filter((x) => x.cat === 'toll' && Math.abs(x.along - plaza.along) < 1000);
      for (const p of [...same, plaza]) {
        if (n >= 0) tollPrices[tollKey(p)] = n;
        if (payFull) tollPay[tollKey(p)] = payFull;
      }
      await kv.set('tollPrices', tollPrices);
      await kv.set('tollPay', tollPay);
      applyTollPrices(S.nav?.trip?.pois || S.trip?.pois);
      toast(`💰 Pedágio salvo${n >= 0 ? ': ' + moneyBR(n) : ''}${payText(payFull)}. Vale para as próximas viagens.`, 3500);
      close(true);
    };
  });
}

// Pedágios que ainda faltam na viagem e a soma (o que você ainda vai pagar).
function tollsAhead(st) {
  const pois = S.nav?.pois;
  if (!pois?.length) return null;
  const plazas = tollPlazas(applyTollPrices(pois)).filter((t) => t.along > (st?.progress ?? 0) - 10);
  if (!plazas.length) return null;
  const total = plazas.reduce((a, t) => a + (t.price ?? tollAvg()), 0);
  return { n: plazas.length, total, guess: plazas.some((t) => t.price == null) };
}

// ---------- lista de manobras (tocar no banner verde) ----------
let stepsDrawnAt = -1e9;
function renderSteps(st) {
  const nav = S.nav;
  if (!nav?.line) return;
  const p = st?.progress ?? nav.progress;
  if (st && Math.abs(p - stepsDrawnAt) < 30) return; // não redesenha a cada metro
  stepsDrawnAt = p;
  const avg = nav.trip.distance / nav.trip.duration;
  const tolls = tollPlazas(applyTollPrices(nav.pois)).filter((t) => t.along > p - 10);
  const items = [
    ...nav.steps.filter((s) => s.along > p - 10).map((s) => ({ along: s.along, arrow: s.arrow, text: s.type === 'arrive' ? 'Chegada ao destino' : s.text })),
    ...nav.routeRadars.filter((x) => x.along > p - 10).map((x) => ({ along: x.along, arrow: '📷', radar: true, text: `Radar${(x.r.limit || '') && ` · ${x.r.limit} km/h`}` })),
    ...tolls.map((t) => ({ along: t.along, arrow: '💰', toll: t, text: `Pedágio${t.name && t.name !== 'Pedágio' ? ' ' + t.name : ''}${t.freeFlow ? ' (free-flow, sem cabine)' : ''} · ${t.price != null ? moneyBR(t.price) : `~${moneyBR(tollAvg())} (estimativa — toque para informar)`}${payText(t.pay)}` })),
  ].sort((a, b) => a.along - b.along);
  const total = tolls.reduce((a, t) => a + (t.price ?? tollAvg()), 0);
  const guess = tolls.some((t) => t.price == null);
  const fcLeft = fuelCost(st?.remaining ?? Math.max(0, nav.line.length - p), carPrefs()).cost;
  const remLeft = st?.remaining ?? Math.max(0, nav.line.length - p);
  $('#stepsTolls').textContent = tolls.length ? `💰 ${tolls.length} pedágio${tolls.length > 1 ? 's' : ''} pela frente · ${guess ? '~' : ''}${moneyBR(total)} · com ⛽ ~${moneyBR(total + fcLeft)}` : (remLeft > 30000 ? `⛽ combustível até o destino ~${moneyBR(fcLeft)}` : '');
  $('#stepsList').innerHTML = items.length ? items.map((it, i) => `
    <li class="${it.radar ? 'radar' : ''}${it.toll ? 'toll' : ''} ${i === 0 ? 'next' : ''}" ${it.toll ? `data-toll="${i}"` : ''}>
      <span class="st-arrow">${it.arrow}</span>
      <div class="grow"><div class="title">${esc(it.text)}</div><div class="sub">~${fmtDur((it.along - p) / avg)}</div></div>
      <span class="st-d">${fmtDist(Math.max(0, it.along - p))}</span>
    </li>`).join('') : '<p class="hint">Nenhuma manobra pela frente — siga em frente até o destino.</p>';
  for (const li of $('#stepsList').querySelectorAll('[data-toll]')) {
    li.onclick = async () => { if (await askTollPrice(items[+li.dataset.toll].toll)) { stepsDrawnAt = -1e9; renderSteps(); } };
  }
}
$('#turn').onclick = () => {
  const panel = $('#stepsPanel');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) { stepsDrawnAt = -1e9; renderSteps(); }
};
$('#stepsClose').onclick = () => { $('#stepsPanel').hidden = true; };

// ---------- confirmar radar após passar ----------
function askConfirm(r) {
  if (!Radars.isHazard(r)) S.rec?.radarPassed();
  S.confirmQueue.push(r);
  if (S.confirmQueue.length === 1) nextConfirm();
}

function nextConfirm() {
  const r = S.confirmQueue[0];
  const box = $('#confirmBox');
  if (!r) { box.hidden = true; return; }
  const h = Radars.HAZARDS[r.kind];
  $('#btnOtherLimit').hidden = !!h;
  $('#confirmLimits').hidden = true;
  $('#confirmText').textContent = h ? `Passou pelo ${h.name}. Ainda está lá?` : `Passou pelo radar${r.limit ? ' de ' + r.limit + ' km/h' : ''}. Ele estava lá?`;
  box.hidden = false;
  const bar = box.querySelector('.confirm-timer div');
  bar.style.transition = 'none';
  bar.style.width = '100%';
  requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.transition = 'width 15s linear'; bar.style.width = '0%'; }));
  clearTimeout(S.confirmTimer);
  S.confirmTimer = setTimeout(() => answer(null), 15000);
}

async function answer(yes) {
  clearTimeout(S.confirmTimer);
  const r = S.confirmQueue.shift();
  if (r && yes === true) {
    await Radars.confirm(r.id);
    toast('✅ Radar confirmado. Obrigado!', 2500);
  } else if (r && yes === false) {
    await Radars.deny(r.id);
    if (!Radars.isActive(r)) {
      S.nav?.removeRadar(r.id);
      toast('Radar desativado (negado várias vezes).', 3000);
    } else toast('Anotado: não tinha radar.', 2500);
  }
  nextConfirm();
}
// "Tinha, mas o limite é outro": confirma e corrige o limite com um toque.
$('#btnOtherLimit').onclick = () => {
  clearTimeout(S.confirmTimer);
  S.confirmTimer = setTimeout(() => answer(null), 15000);
  const box = $('#confirmLimits');
  box.innerHTML = [30, 40, 50, 60, 70, 80, 90, 100, 110, 120].map((v) => `<button class="btn" data-v="${v}">${v}</button>`).join('');
  box.hidden = false;
  for (const b of box.querySelectorAll('button')) {
    b.onclick = async () => {
      const r = S.confirmQueue[0];
      if (r) {
        await Radars.update(r.id, { limit: +b.dataset.v });
        Voice.speak(`Limite corrigido para ${b.dataset.v}.`);
      }
      answer(true);
    };
  }
};
$('#btnYes').onclick = () => answer(true);
$('#btnNo').onclick = () => answer(false);

// ---------- marcar radar novo ----------
let markTimer;
// Segurar o + RADAR (meio segundo) marca direto a lombada (ou o que você
// escolher em Ajustes), com um toque só: bom para quem está sozinho no carro.
// A posição é a do momento em que o dedo encostou.
let markHold = null, markHeld = false, markDownFix = null;
$('#btnMark').addEventListener('pointerdown', () => {
  markHeld = false;
  markDownFix = S.lastFix;
  clearTimeout(markHold);
  markHold = setTimeout(async () => {
    markHeld = true;
    const f = markDownFix || S.lastFix;
    if (!f) return toast('Aguardando sinal de GPS…');
    const kind = S.settings.holdMark || 'lombada';
    const h = Radars.HAZARDS[kind];
    navigator.vibrate?.([40, 60, 40]);
    const hz = await Radars.add({ lat: f.lat, lon: f.lon, heading: f.speed > 2 ? f.heading : null, source: 'meu', kind });
    S.lastMarked = hz;
    S.nav?.addRadar(hz);
    drawRadars();
    Voice.beep({ times: 2, freq: 520 });
    Voice.speak(`${h.word} marcado.`);
    toast(`${h.icon} ${h.word} marcado. Tocar e soltar = radar; segurar = ${h.name}.`, 3500);
  }, 550);
});
for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) $('#btnMark').addEventListener(ev, () => clearTimeout(markHold));
$('#btnMark').addEventListener('contextmenu', (e) => e.preventDefault());

$('#btnMark').onclick = async () => {
  if (markHeld) { markHeld = false; return; } // foi o "segurar" (já marcou a lombada)
  const f = markDownFix || S.lastFix;
  if (!f) return toast('Aguardando sinal de GPS…');
  const r = await Radars.add({ lat: f.lat, lon: f.lon, heading: f.speed > 2 ? f.heading : null, source: 'meu' });
  S.lastMarked = r;
  S.nav?.addRadar(r);
  drawRadars();
  Voice.beep({ times: 1, freq: 660 });
  Voice.speak('Radar marcado.');
  const chips = $('#limitChips');
  chips.innerHTML = [30, 40, 50, 60, 70, 80, 90, 100, 110, 120].map((v) => `<button class="btn" data-v="${v}">${v}</button>`).join('') + '<button class="btn" data-v="">não sei</button>';
  for (const b of chips.querySelectorAll('button')) {
    b.onclick = async () => {
      if (b.dataset.v) await Radars.update(r.id, { limit: +b.dataset.v });
      $('#markBox').hidden = true;
    };
  }
  // Não era radar: troca a marcação por buraco/lombada/perigo.
  for (const b of $('#hazChips').querySelectorAll('button')) {
    b.onclick = async () => {
      $('#markBox').hidden = true;
      await undoMark(r);
      const hz = await Radars.add({ lat: r.lat, lon: r.lon, heading: r.heading, source: 'meu', kind: b.dataset.k });
      S.lastMarked = hz;
      S.nav?.addRadar(hz);
      drawRadars();
      const h = Radars.HAZARDS[b.dataset.k];
      Voice.speak(`${h.word} marcado.`);
      toast(`${h.icon} ${h.word} marcado — vai avisar aqui nas próximas viagens.`, 3500);
    };
  }
  $('#markBox').hidden = false;
  clearTimeout(markTimer);
  markTimer = setTimeout(() => { $('#markBox').hidden = true; }, 12000);
};
// Desfaz a última marcação (se era um radar que já existia, só tira a confirmação).
async function undoMark(r) {
  if (r.confirmations > 1) await Radars.update(r.id, { confirmations: r.confirmations - 1 });
  else {
    await Radars.remove(r.id);
    S.nav?.removeRadar(r.id);
  }
}
$('#btnUndoMark').onclick = async () => {
  if (S.lastMarked) {
    await undoMark(S.lastMarked);
    S.lastMarked = null;
    drawRadars();
  }
  $('#markBox').hidden = true;
  toast('Marcação desfeita.', 2000);
};

// ================= Radares =================
async function renderRadarList() {
  const list = await Radars.all();
  const filter = $('#radarFilter').value;
  const conf = list.filter((r) => Radars.status(r) === 'confirmado').length;
  const mine = list.filter((r) => r.source === 'meu').length;
  $('#radarStats').innerHTML = `<div><b>${list.length}</b><small>total</small></div><div><b>${conf}</b><small>confirmados</small></div><div><b>${mine}</b><small>marcados por você</small></div>`;
  let items = list;
  if (filter === 'confirmado' || filter === 'inativo') items = list.filter((r) => Radars.status(r) === filter);
  else if (filter === 'meu' || filter === 'osm' || filter === 'importado') items = list.filter((r) => r.source === filter);
  items = [...items].sort((a, b) => (b.lastSeen || b.created) - (a.lastSeen || a.created)).slice(0, 300);
  const ul = $('#radarList');
  ul.innerHTML = items.map((r) => `
    <li data-id="${esc(r.id)}">
      <div class="mk ${Radars.HAZARDS[r.kind] ? 'hazard' : 'radar'} ${Radars.isActive(r) ? '' : 'off'}">${Radars.HAZARDS[r.kind]?.icon || r.limit || '?'}</div>
      <div class="grow">
        <div class="title">${Radars.HAZARDS[r.kind] ? Radars.HAZARDS[r.kind].word : r.limit ? r.limit + ' km/h' : 'Limite não informado'} <span class="tag">${Radars.status(r)}</span></div>
        <div class="sub">✅ ${r.confirmations} · ❌ ${r.denials} · ${(+r.lat).toFixed(5)}, ${(+r.lon).toFixed(5)}${r.note ? ' · ' + esc(r.note) : ''}</div>
      </div>
      <button class="btn" data-a="map">🗺</button><button class="btn" data-a="edit">✏️</button><button class="btn" data-a="del">🗑</button>
    </li>`).join('') || '<p class="hint">Nenhum radar ainda. Marque com o botão vermelho “+ RADAR” enquanto dirige, ou prepare uma viagem para baixar os do mapa.</p>';
  for (const li of ul.querySelectorAll('li')) {
    const id = li.dataset.id;
    const r = list.find((x) => x.id === id);
    li.querySelector('[data-a=map]').onclick = () => { show('v-plan'); map.setView([r.lat, r.lon], 17); };
    li.querySelector('[data-a=edit]').onclick = async () => {
      const v = prompt('Limite de velocidade (km/h). Deixe vazio se não souber.', r.limit ?? '');
      if (v === null) return;
      const patch = { limit: parseInt(v, 10) || null };
      if (!Radars.isActive(r) && confirm('Reativar este radar?')) { patch.denials = 0; patch.confirmations = Math.max(1, r.confirmations); }
      await Radars.update(id, patch);
      renderRadarList();
      drawRadars();
    };
    li.querySelector('[data-a=del]').onclick = async () => {
      if (!confirm('Apagar este radar?')) return;
      await Radars.remove(id);
      renderRadarList();
      drawRadars();
    };
  }
}
$('#radarFilter').onchange = renderRadarList;
$('#btnRadarRegion').onclick = async () => {
  const btn = $('#btnRadarRegion');
  btn.disabled = true;
  btn.textContent = 'Baixando…';
  try {
    const pos = await getPosition();
    const list = await radarsNear(pos, 40000);
    const added = await Radars.mergeOSM(list);
    toast(list.length ? `📷 ${list.length === 1 ? '1 radar' : list.length + ' radares'} no mapa da região, ${added} novo${added === 1 ? '' : 's'} na sua base.` : 'O mapa não tem radares cadastrados perto de você. Marque os que encontrar com o botão vermelho!', 7000);
    renderRadarList();
    drawRadars();
  } catch (e) {
    toast('⚠ ' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '⬇ Baixar radares da minha região (40 km)';
  }
};
$('#btnRadarMap').onclick = async () => {
  show('v-plan');
  await drawRadars();
  const ls = layers.radars.getLayers();
  if (ls.length) map.fitBounds(L.featureGroup(ls).getBounds(), { padding: [30, 30] });
};

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const stamp = () => new Date().toISOString().slice(0, 10);
// Passa a sua base (radares, buracos, lombadas — inclusive os que você marcou
// e confirmou) para outra pessoa: abre o compartilhar do celular (WhatsApp…).
// Ela importa em "📥 Importar arquivo de radares".
$('#btnShareRadars').onclick = async () => {
  const list = await Radars.all();
  if (!list.length) return toast('Você ainda não tem radares para enviar.', 3000);
  const name = `radares-seu-caminho-seguro-${stamp()}.json`;
  const file = new File([Radars.exportJSON(list)], name, { type: 'application/json' });
  const text = `${list.length.toLocaleString('pt-BR')} radares do Seu Caminho Seguro. No app: aba Radares › 📥 Importar arquivo de radares.`;
  try {
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: 'Meus radares', text }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  download(name, Radars.exportJSON(list), 'application/json');
  toast('📄 Arquivo salvo. Mande ele pelo WhatsApp; a pessoa importa em Radares › 📥 Importar.', 7000);
};
$('#btnExportJson').onclick = async () => download(`radares-${stamp()}.json`, Radars.exportJSON(await Radars.all()), 'application/json');
$('#btnExportCsv').onclick = async () => download(`radares-${stamp()}.csv`, Radars.exportCSV(await Radars.all()), 'text/csv');
$('#radarImport').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  toast('📥 Lendo o arquivo…', 30000);
  try {
    const items = await Radars.parseFile(file);
    if (!items.length) throw new Error('nenhum radar encontrado nele');
    const n = await Radars.importList(items);
    toast(`📥 ${n.toLocaleString('pt-BR')} radares importados${items.length - n ? ` (${(items.length - n).toLocaleString('pt-BR')} já existiam)` : ''}. Eles avisam mesmo sem internet.`, 8000);
    renderRadarList();
    drawRadars();
  } catch (err) {
    toast('⚠ Arquivo não reconhecido: ' + err.message + '. Me mande o arquivo para eu ajustar.', 9000);
  }
};

// ================= Músicas =================
function renderTracks() {
  const ul = $('#trackList');
  const st = Music.state();
  ul.innerHTML = Music.tracks().map((t, i) => `
    <li data-id="${esc(t.id)}" class="${st.track?.id === t.id && st.playing ? 'playing' : ''}">
      <div class="grow" data-a="play"><div class="title">🎵 ${esc(t.name)}</div></div>
      <button class="btn" data-a="del">🗑</button>
    </li>`).join('') || '<p class="hint">Nenhuma música adicionada.</p>';
  Music.tracks().forEach((t, i) => {
    const li = ul.children[i];
    li.querySelector('[data-a=play]').onclick = () => { Voice.unlock(); Music.play(i); };
    li.querySelector('[data-a=del]').onclick = async () => { await Music.removeTrack(t.id); renderTracks(); };
  });
}
$('#musicFiles').onchange = async (e) => {
  const imp = await Music.addFiles([...e.target.files]).catch(() => ({ added: 0, failed: 1 }));
  if (imp.failed) toast(`⚠ ${imp.failed} música(s) não couberam/não entraram.`, 6000);
  e.target.value = '';
  renderTracks();
  toast(`🎵 ${Music.tracks().length} músicas na trilha.`);
};
$('#mPlay').onclick = () => { Voice.unlock(); Music.toggle(); };
$('#mNext').onclick = () => Music.next();
$('#mPrev').onclick = () => Music.prev();
$('#mShuffle').onclick = () => { Music.shuffle(); renderTracks(); toast('🔀 Ordem embaralhada'); };

// ================= Ajustes =================
function renderSettings() {
  const s = S.settings;
  $('#sName').value = s.appName;
  $('#sTomtom').value = CONFIG.tomtomKey ? '' : (s.tomtomKey || '');
  $('#sTomtom').placeholder = CONFIG.tomtomKey ? '✅ chave já embutida no app' : 'cole aqui a chave da TomTom';
  $('#sVoice').checked = s.voice;
  $('#sBeep').checked = s.beep;
  $('#sIntroMusic').checked = s.introMusic;
  $('#sWalk').checked = s.walkTest;
  $('#sNight').value = s.nightMap;
  $('#sMapRotate').checked = s.mapRotate !== false;
  $('#sHoldMark').value = s.holdMark || 'lombada';
  $('#sIconSize').value = s.iconSize || 'm';
  $('#sAutoRejoin').checked = s.autoRejoin !== false;
  $('#sMascotFun').value = s.mascotFun || 'always';
  $('#sCompanion').checked = companionOn();
  $('#sRecord').checked = s.recordDrives;
  $('#sCities').checked = s.logCities;
  $('#sSpeedWarn').checked = s.speedWarn !== false;
  $('#sInsist').checked = s.insistent !== false;
  renderVoices();
  renderCarIcons();
  $('#sVoiceRate').value = s.voiceRate || 1.05;
  $('#sRateVal').textContent = `${Number($('#sVoiceRate').value).toFixed(2).replace('.', ',')}×`;
  $('#sAskStop').checked = s.askStopReason;
  $('#sAlert').value = (Array.isArray(s.alertDist) && s.alertDist.length ? s.alertDist : [1000, 500, 200]).join(', ');
  $('#sFatigue').value = s.fatigueMin;
  $('#sFuelGap').value = s.fuelGapKm;
  $('#sPoiRadius').value = s.poiRadius;
  navigator.storage?.estimate?.().then((e) => {
    $('#storageInfo').textContent = `Espaço usado pelo app: ${(e.usage / 1048576).toFixed(1)} MB · versão ${APP_VERSION}`;
  });
}
// Testa a chave da TomTom procurando um lugar conhecido.
$('#btnTestTomtom').onclick = async () => {
  const key = $('#sTomtom').value.trim() || CONFIG.tomtomKey;
  if (!key) return toast('Cole a chave da TomTom primeiro.', 3000);
  const info = $('#tomtomInfo');
  info.textContent = '🔎 Testando…';
  try {
    const { tomtom } = await import('./routing.js');
    const r = await tomtom("McDonald's", S.here, key, { limit: 3 });
    info.textContent = r.length ? `✅ Funcionou! Ex.: ${r[0].label}. Toque em Salvar.` : '✅ A chave funciona (não achou o exemplo aqui perto). Toque em Salvar.';
  } catch (e) {
    info.textContent = /40[13]/.test(e.message) ? '❌ A TomTom recusou a chave. Confira se copiou inteira (sem espaços).' : '⚠ Não consegui falar com a TomTom agora (internet?). Tente de novo.';
  }
};
$('#btnUpdateApp').onclick = async () => {
  if (S.nav) return toast('🚗 Em viagem não atualizo. Encerre a navegação primeiro.', 5000);
  if (!('serviceWorker' in navigator)) return toast('Este navegador não guarda o app offline.', 4000);
  toast('🔎 Procurando versão nova…', 3000);
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    await reg?.update();
    setTimeout(() => toast('Se havia versão nova, ela já baixou: feche e abra o app. Se não, você já está na mais nova (' + APP_VERSION + ').', 7000), 2500);
  } catch { toast('⚠ Não consegui verificar agora (internet?).', 5000); }
};
// Ajuste mudou, já salva sozinho (trocar de aba não perde mais nada).
document.querySelectorAll('#v-settings input[type=checkbox], #v-settings select').forEach((el) => {
  el.addEventListener('change', () => $('#btnSaveSettings').click());
});
$('#btnSaveSettings').onclick = async () => {
  const s = S.settings;
  s.appName = $('#sName').value.trim() || 'Seu Caminho Seguro';
  s.voice = $('#sVoice').checked;
  s.beep = $('#sBeep').checked;
  s.introMusic = $('#sIntroMusic').checked;
  if (s.walkTest !== $('#sWalk').checked) s.walkSince = Date.now();
  s.walkTest = $('#sWalk').checked;
  s.nightMap = $('#sNight').value;
  s.mapRotate = $('#sMapRotate').checked;
  s.holdMark = $('#sHoldMark').value;
  s.iconSize = $('#sIconSize').value;
  s.autoRejoin = $('#sAutoRejoin').checked;
  s.mascotFun = $('#sMascotFun').value;
  s.companion = $('#sCompanion').checked;
  s.recordDrives = $('#sRecord').checked;
  s.logCities = $('#sCities').checked;
  s.speedWarn = $('#sSpeedWarn').checked;
  s.insistent = $('#sInsist').checked;
  s.voiceName = $('#sVoiceName').value;
  s.voiceRate = parseFloat($('#sVoiceRate').value) || 1.05;
  s.tomtomKey = $('#sTomtom').value.trim();
  setSearchKey(s.tomtomKey || CONFIG.tomtomKey);
  s.askStopReason = $('#sAskStop').checked;
  applyNight();
  const ad = $('#sAlert').value.split(/[,; ]+/).map((x) => parseInt(x, 10)).filter((x) => x >= 50 && x <= 3000);
  if (ad.length) s.alertDist = ad.sort((a, b) => b - a);
  s.fatigueMin = Math.max(30, +$('#sFatigue').value || 120);
  s.fuelGapKm = Math.max(10, +$('#sFuelGap').value || 60);
  s.poiRadius = Math.max(100, +$('#sPoiRadius').value || 400);
  await saveSettings(s);
  Voice.configure(s);
  applyName();
  toast('Ajustes salvos.');
};

// ================= Planejar viagem (roteiro) =================
let tpInit = false;
function initTripForm() {
  const atual = $('#tpDepart').value ? new Date($('#tpDepart').value) : null;
  if (tpInit && atual && atual > new Date()) return; // saída ainda no futuro: mantém
  const primeira = !tpInit;
  tpInit = true;
  const d = new Date(Date.now() + 30 * 60000);
  d.setMinutes(Math.ceil(d.getMinutes() / 15) * 15, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  $('#tpDepart').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (!primeira) return;
  const pr = { ...DEFAULT_PREFS, ...(S.settings.tripPrefs || {}) };
  $('#tpMaxH').value = pr.maxDriveH;
  $('#tpFuelType').value = pr.fuelType || 'gasolina';
  $('#tpKmL').value = pr.kmPerL;
  $('#tpFuel').value = pr.fuelPrice;
  $('#tpToll').value = pr.tollAvg;
  $('#tpNextHour').value = pr.nextDayHour;
}

$('#tpAddStop').onclick = () => {
  const row = document.createElement('div');
  row.className = 'stop-row';
  row.innerHTML = '<input class="tp-stop" placeholder="Cidade (ex.: Registro SP)"><input class="tp-min" type="number" min="5" max="720" step="5" placeholder="min" title="Tempo parado aqui (minutos)" style="width:64px"><label class="night-toggle"><input type="checkbox" class="tp-night"> 🛏️ dormir</label><button class="btn icon">✕</button>';
  row.querySelector('button').onclick = () => row.remove();
  $('#tpStops').append(row);
  row.querySelector('input').focus();
};

// Trocou o combustível: sugere o preço dele. Qualquer mudança no carro já
// vale para a aba Rota (gasto provável de cada viagem).
$('#tpFuelType').onchange = () => { $('#tpFuel').value = FUEL[$('#tpFuelType').value].price.toFixed(2); saveCarPrefs(); };
for (const sel of ['#tpKmL', '#tpFuel', '#tpToll', '#tpMaxH', '#tpNextHour']) $(sel).addEventListener('change', () => saveCarPrefs());
function saveCarPrefs() {
  S.settings.tripPrefs = { ...(S.settings.tripPrefs || {}), ...tpPrefs() };
  saveSettings(S.settings);
}
const carPrefs = () => ({ ...DEFAULT_PREFS, ...(S.settings.tripPrefs || {}) });

function tpPrefs() {
  const num = (sel, def) => { const v = parseFloat($(sel).value.replace(',', '.')); return isFinite(v) && v > 0 ? v : def; };
  return {
    maxDriveH: num('#tpMaxH', 8),
    breakEveryMin: S.settings.fatigueMin,
    fuelType: $('#tpFuelType').value,
    kmPerL: num('#tpKmL', 11),
    fuelPrice: num('#tpFuel', 6.29),
    tollAvg: parseFloat($('#tpToll').value.replace(',', '.')) >= 0 ? parseFloat($('#tpToll').value.replace(',', '.')) : 12,
    nextDayHour: num('#tpNextHour', 8),
  };
}

$('#tpBuild').onclick = async () => {
  const btn = $('#tpBuild');
  const status = (t) => { $('#tpStatus').textContent = t; };
  const toTxt = $('#tpTo').value.trim();
  if (!toTxt) return toast('Informe o destino.');
  btn.disabled = true;
  $('#tpResult').innerHTML = '';
  try {
    status('🔎 Encontrando os lugares…');
    const fromTxt = $('#tpFrom').value.trim();
    S.onChoosing = (what) => status(`↓ Escolha o ${what} na lista abaixo.`);
    const from = fromTxt ? await resolvePlace(fromTxt, 'saída', '#tpGeo') : await hereNow();
    const stops = [];
    for (const row of document.querySelectorAll('#tpStops .stop-row')) {
      const t = row.querySelector('.tp-stop').value.trim();
      if (!t) continue;
      const p = await resolvePlace(t, `parada (${t})`, '#tpGeo');
      stops.push({ ...p, overnight: row.querySelector('.tp-night').checked, minutes: Math.max(5, +row.querySelector('.tp-min').value || 0) || undefined });
    }
    const dest = await resolvePlace(toTxt, 'destino', '#tpGeo');
    status('🛣️ Calculando a rota…');
    const points = [from, ...stops, dest];
    // O roteiro é sempre de carro (dias ao volante, combustível, pedágios), mesmo com o modo a pé ligado.
    const sel = (await route(points))[0];
    Places.addRecent(dest);
    const trip = {
      id: uid(),
      name: `${shortLabel(from)} → ${shortLabel(dest)}`,
      created: Date.now(),
      pts: sel.pts, distance: sel.distance, duration: sel.duration, summary: sel.summary,
      steps: sel.steps, legs: sel.legs,
      places: points.map((p) => ({ lat: p.lat, lon: p.lon, label: p.label })),
      stops: stops.map((p) => ({ label: shortLabel(p), overnight: p.overnight, minutes: p.minutes, lat: p.lat, lon: p.lon })),
      pois: [],
    };
    status('⛽ Baixando postos, restaurantes, hotéis, pedágios e radares do caminho…');
    try {
      const line = makeLine(sel.pts.map(([lat, lon]) => ({ lat, lon })));
      const { pois, radars, complete } = await fetchAlongRoute(line, S.settings.poiRadius, (f) => status(`⛽ Baixando dados da estrada… ${Math.round(f * 100)}%`));
      trip.pois = pois;
      trip.poisOk = true;
      trip.poisPartial = !complete;
      await Radars.mergeOSM(radars);
      status('🚦 Baixando limites de velocidade das vias…');
      await loadLimits(trip, line, (f) => status(`🚦 Baixando limites de velocidade… ${Math.round(f * 100)}%`));
    } catch (e) {
      trip.poisOk = false;
      toast('⚠ Não consegui baixar os postos agora. O roteiro sai sem sugestões de parada.', 8000);
    }
    const prefs = tpPrefs();
    S.settings.tripPrefs = prefs;
    saveSettings(S.settings);
    applyTollPrices(trip.pois);
    // "Quero chegar até": calcula a melhor hora de sair e monta por ela.
    if ($('#tpArriveBy').value) {
      const r = melhorHoraSaida({ durationSec: sel.duration, chegarAte: new Date($('#tpArriveBy').value),
        maxDriveH: prefs.maxDriveH, nextDayHour: prefs.nextDayHour, breakEveryMin: prefs.breakEveryMin, breakMin: prefs.breakMin });
      const pad = (n) => String(n).padStart(2, '0');
      $('#tpDepart').value = `${r.sair.getFullYear()}-${pad(r.sair.getMonth() + 1)}-${pad(r.sair.getDate())}T${pad(r.sair.getHours())}:${pad(r.sair.getMinutes())}`;
      toast(`🕐 Melhor hora de sair: ${r.sair.toLocaleString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}. ${r.aviso}`, 9000);
    }
    trip.plan = buildPlan(trip, trip.stops, prefs, new Date($('#tpDepart').value || Date.now()));
    await saveTrip(trip);
    S.trip = trip;
    drawTrip(trip);
    drawRadars();
    renderSavedTrips();
    status('');
    renderPlan(trip);
    loadGuide(trip); // "O que fazer no destino" (fica salvo para usar sem internet)
  } catch (e) {
    status('');
    if (e.message !== 'Busca cancelada.') toast('⚠ ' + e.message, 8000);
  } finally {
    btn.disabled = false;
  }
};

const fmtDay = (d) => new Date(d).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' });
const hm = (d) => fmtClock(new Date(d));
const mapsLink = (lat, lon) => `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`;
const kmOf = (a) => `km ${Math.round(a / 1000)}`;

function renderPlan(trip) {
  const plan = trip.plan;
  const t = plan.totals;
  const gaps = fuelGaps(trip.pois || [], trip.distance).filter((g) => g.len > S.settings.fuelGapKm * 1000);
  const warns = [];
  for (const d of plan.days) {
    if (!d.night) continue;
    const h = new Date(d.start.time).getHours();
    if ((h >= 22 || h < 5) && !d.nightLate) warns.push(`🌙 Dia ${d.n}: saída às ${hm(d.start.time)}, ainda de madrugada. Durma bem antes, farol baixo e calma até clarear.`);
    else warns.push(`🌙 Dia ${d.n}: parte do trajeto cai de madrugada (22h–5h). Considere sair mais cedo ou parar para dormir.`);
  }
  if (trip.poisPartial) warns.push('⚠ Parte dos postos e pedágios do caminho não baixou (servidor do mapa lento). Trechos “sem posto”, pausas e pedágios podem estar incompletos: toque em Montar roteiro de novo, de preferência no Wi-Fi.');
  else for (const g of gaps) warns.push(`⛽ Trecho de ${fmtDist(g.len)} sem posto (${kmOf(g.from)} → ${kmOf(g.to)}). Abasteça antes.`);
  if (trip.poisOk === false) warns.push('Postos e restaurantes não foram baixados — as pausas ficaram sem sugestão de lugar.');

  const breakLi = (it) => {
    const title = it.meal ? `${it.meal === 'almoço' || it.meal === 'jantar' ? '🍽️' : '☕'} Pausa para ${it.meal}` : '☕ Pausa';
    if (!it.poi) return `<li class="warnli"><span class="t">${hm(it.time)}</span>${title} <span class="sub">${kmOf(it.along)} · sem posto bom por perto — leve água e lanche</span></li>`;
    const p = it.poi;
    return `<li><span class="t">${hm(it.time)}</span>${title}: <b>${esc(p.name)}</b>${p.h24 ? ' <span class="tag h24">24h</span>' : ''}
      <span class="sub">${CATEGORIES[p.cat].icon} ${CATEGORIES[p.cat].label} · ${kmOf(p.along)}${it.food ? ` · 🍽️ ${esc(it.food.name)} ao lado` : ''} · <a href="${mapsLink(p.lat, p.lon)}" target="_blank" rel="noopener">ver</a></span></li>`;
  };

  const days = plan.days.map((d, di) => {
    const items = d.items.map((it) => it.type === 'city'
      ? `<li><span class="t">${hm(it.time)}</span>📍 Passa por <b>${esc(it.label)}</b> <span class="sub">${kmOf(it.along)} · pausa curta</span></li>`
      : breakLi(it)).join('');
    const tolls = d.tolls.length ? `<li><span class="t">💰</span>${d.tolls.length} pedágio${d.tolls.length > 1 ? 's' : ''} no dia · ~${money(d.tollCost)}</li>` : '';
    let end;
    if (d.end.arrival) end = `<li class="sleep"><span class="t">${hm(d.end.time)}</span>🏁 <b>Chegada ao destino</b></li>`;
    else {
      const name = d.end.label || (d.end.poi ? `perto de ${d.end.poi.name}` : 'cidade a definir');
      end = `<li class="sleep"><span class="t">${hm(d.end.time)}</span>🛏️ <b>Pernoite${d.end.suggested ? ' sugerido' : ''}: <span class="city" data-day="${di}">${esc(name)}</span></b>
        <span class="sub">${kmOf(d.end.along)}${d.end.suggested ? ' · limite de horas ao volante do dia' : ''}</span>
        <div class="hotels" id="hotels-${di}"><button class="btn" data-hotels="${di}">🛏️ Ver hospedagens</button></div></li>`;
    }
    return `<div class="day"><h4>Dia ${d.n} · ${fmtDay(d.start.time)}</h4>
      <div class="sub">${fmtDist(d.distance)} · ${fmtDur(d.driveSec)} dirigindo</div>
      <ul class="tl"><li><span class="t">${hm(d.start.time)}</span>🚗 Saída ${di === 0 ? '' : '(dia seguinte)'}</li>${items}${tolls}${end}</ul></div>`;
  }).join('');

  $('#tpResult').innerHTML = `
    <div class="summary">
      <h3 style="margin-top:0">${esc(trip.name)}</h3>
      <div class="costs">
        <div><b>${fmtDist(t.distance)}</b><small>distância</small></div>
        <div><b>${fmtDur(t.driveSec)}</b><small>dirigindo</small></div>
        <div><b>${plan.days.length}</b><small>${plan.days.length > 1 ? `dias · ${t.nights} noite${t.nights > 1 ? 's' : ''}` : 'dia'}</small></div>
        <div><b>${money(t.fuelCost)}</b><small>⛽ ${Math.round(t.liters)} ${t.fuelLabel === 'GNV' ? 'm³' : 'litros'}${t.fuelLabel ? ' de ' + t.fuelLabel : ''}</small></div>
        <div><b>${money(t.tollCost)}</b><small>💰 ${t.plazas} pedágio${t.plazas === 1 ? '' : 's'}*</small></div>
        <div><b>${money(t.fuelCost + t.tollCost)}</b><small>total estrada</small></div>
      </div>
      <p class="hint">* Estimativa: ${t.tollKnown ? `${t.tollKnown} praça(s) com preço do mapa, o resto` : 'cada praça'} pela tarifa média de ${money(plan.prefs.tollAvg)} (ajuste em “Carro e custos”). Pórticos free-flow contam como praça.</p>
      ${warns.map((w) => `<div class="warn">${w}</div>`).join('')}
      <button class="btn primary wide" id="tpStart">▶ Iniciar viagem</button>
      <div class="row wrap" style="margin-top:8px">
        <button class="btn" id="tpMap">🗺 Ver no mapa</button>
        <button class="btn" id="tpRecalc">🔄 Recalcular horários</button>
      </div>
    </div>
    ${days}
    <div class="day guide guide-slot" data-trip="${trip.id}"></div>`;
  renderGuide(trip);

  $('#tpStart').onclick = async () => {
    if (S.settings.walkTest) { // roteiro é de carro: sai do modo a pé
      S.settings.walkTest = false;
      await saveSettings(S.settings);
      renderModeSeg();
      toast('🚗 Roteiro de carro: o app voltou para o modo carro.', 4000);
    }
    startDrive(trip, false);
  };
  $('#tpMap').onclick = () => { S.trip = trip; show('v-plan'); drawTrip(trip); renderSummary(trip); };
  $('#tpRecalc').onclick = async () => {
    const prefs = tpPrefs();
    trip.plan = buildPlan(trip, trip.stops || [], prefs, new Date($('#tpDepart').value || Date.now()));
    await saveTrip(trip);
    renderPlan(trip);
    toast('Horários e custos recalculados (a rota é a mesma).', 3000);
  };
  for (const b of $('#tpResult').querySelectorAll('[data-hotels]')) b.onclick = () => showHotels(trip, +b.dataset.hotels);
  nameSuggestedCities(trip);
  $('#tpResult').scrollIntoView({ behavior: 'smooth' });
}

// ---------- O que fazer no destino ----------
function renderGuide(trip) {
  for (const box of document.querySelectorAll('.guide-slot')) if (box.dataset.trip === trip.id) renderGuideIn(trip, box);
}
function renderGuideIn(trip, box) {
  const g = trip.guide;
  const city = g?.city ? ` em ${esc(g.city)}` : ' no destino';
  if (!g || g.loading) {
    box.innerHTML = `<h4>🏛️ O que fazer${city}</h4>${g?.loading ? '<p class="hint">Procurando os pontos turísticos perto do destino…</p>' : '<button class="btn wide" id="guideLoad">🏛️ Ver o que fazer no destino</button>'}`;
    const b = box.querySelector('#guideLoad');
    if (b) b.onclick = () => loadGuide(trip);
    return;
  }
  if (g.error) {
    box.innerHTML = `<h4>🏛️ O que fazer${city}</h4><p class="hint">${g.error}</p><button class="btn" id="guideLoad">🔄 Tentar de novo</button>`;
    box.querySelector('#guideLoad').onclick = () => loadGuide(trip);
    return;
  }
  if (!g.items.length) { box.innerHTML = `<h4>🏛️ O que fazer${city}</h4><p class="hint">O mapa não tem pontos turísticos cadastrados perto do destino.</p>`; return; }
  const total = Math.round((g.end - g.items[0].at) / 60000);
  box.innerHTML = `<h4>🏛️ O que fazer${city}</h4>
    <div class="sub">Roteiro a pé, na ordem do caminho · ~${fmtDur(total * 60)} visitando tudo</div>
    <ul class="tl">${g.items.map((it, i) => {
      const T = typeInfo(it.type);
      const walk = it.walk < 60 ? (i ? 'ao lado' : 'é o destino') : `🚶 ${fmtDist(it.walk)} (~${Math.max(1, Math.round(it.walk / 75))} min)`;
      return `<li><span class="t">${hm(it.at)}</span>${T.icon} <b>${esc(it.name)}</b>
        <span class="sub">${T.label} · ~${it.min} min · ${walk}</span>
        ${it.about ? `<span class="sub about">${esc(it.about)}</span>` : ''}
        ${it.hours ? `<span class="sub">⏰ ${esc(hoursPt(it.hours))}${closedOn(it.hours, it.at) ? ' · <b class="closed">⚠ fechado neste dia</b>' : ''}</span>` : ''}
        <span class="sub"><a href="${urlSegura(it.site) || mapsLink(it.lat, it.lon)}" target="_blank" rel="noopener">ver</a> · <a href="#" data-gsave="${i}">⭐ salvar em Lugares</a></span></li>`;
    }).join('')}</ul>
    ${g.more?.length ? `<p class="sub"><b>Também vale</b> (outro dia ou se sobrar tempo): ${g.more.map((it) => `<a href="${mapsLink(it.lat, it.lon)}" target="_blank" rel="noopener">${esc(it.name)}</a>${it.closed ? ' <span class="closed">(fechado neste dia)</span>' : ''}`).join(' · ')}</p>` : ''}
    <p class="hint">Horários de funcionamento mudam: confira antes de ir. Muitos museus fecham às segundas.</p>
    <div class="food-slot"></div>`;
  renderFoodIn(trip, box.querySelector('.food-slot'));
  for (const a of box.querySelectorAll('[data-gsave]')) a.onclick = async (e) => {
    e.preventDefault();
    const it = g.items[+a.dataset.gsave];
    await Places.saveFavorite({ name: it.name, icon: typeInfo(it.type).icon, lat: it.lat, lon: it.lon, label: g.city || '' });
    drawPlaces();
    a.textContent = '✓ salvo';
  };
}

// Onde comer: opcional. Só busca se a pessoa pedir (ou se já pediu antes).
function renderFood(trip) {
  for (const box of document.querySelectorAll('.guide-slot')) if (box.dataset.trip === trip.id) renderFoodIn(trip, box.querySelector('.food-slot'));
}
function renderFoodIn(trip, box) {
  if (!box) return;
  const f = trip.food, city = trip.guide?.city || '';
  const cityName = city.split('/')[0];
  if (!f || f.loading) {
    box.innerHTML = `<h4>🍽️ Onde comer${cityName ? ' em ' + esc(cityName) : ''}</h4>${f?.loading ? '<p class="hint">Procurando a comida típica e os restaurantes…</p>' : '<button class="btn wide" id="foodLoad">🍽️ Ver comida típica e restaurantes</button>'}`;
    const b = box.querySelector('#foodLoad');
    if (b) b.onclick = () => { S.settings.foodGuide = true; saveSettings(S.settings); loadFood(trip); };
    return;
  }
  const google = (q) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
  const typical = f.typical?.length
    ? `<div class="typical">🥘 <b>Comida típica:</b> ${f.typical.map(esc).join(' ')} <small>(Wikipédia)</small></div>`
    : `<p class="hint">Não achei o prato típico de ${esc(cityName || 'lá')}. <a href="https://www.google.com/search?q=${encodeURIComponent('comida típica ' + cityName)}" target="_blank" rel="noopener">Pesquisar</a></p>`;
  const list = f.error ? `<p class="hint">${f.error}</p>` : f.places.length ? `<ul class="tl">${f.places.map((r, i) => `
      <li><b>${esc(r.name)}</b>
        <span class="sub">${r.kind}${r.cuisine ? ' · ' + r.cuisine : ''} · ${fmtDist(r.d)} do destino</span>
        ${r.hours ? `<span class="sub">⏰ ${esc(hoursPt(r.hours))}</span>` : ''}
        <span class="sub"><a href="${google(r.name + ' ' + cityName)}" target="_blank" rel="noopener">ver avaliações</a>${urlSegura(r.site) ? ` · <a href="${urlSegura(r.site)}" target="_blank" rel="noopener">site</a>` : ''} · <a href="#" data-fsave="${i}">⭐ salvar</a></span></li>`).join('')}</ul>`
    : '<p class="hint">O mapa não tem restaurantes cadastrados perto do destino.</p>';
  box.innerHTML = `<h4>🍽️ Onde comer${cityName ? ' em ' + esc(cityName) : ''}</h4>${typical}${list}
    <p class="hint">Até 10 lugares, os mais conhecidos no mapa primeiro (redes de fast food ficam de fora). Veja as avaliações antes de ir. · <a href="#" id="foodOff">${S.settings.foodGuide ? 'não buscar mais sozinho' : ''}</a></p>`;
  for (const a of box.querySelectorAll('[data-fsave]')) a.onclick = async (e) => {
    e.preventDefault();
    const r = f.places[+a.dataset.fsave];
    await Places.saveFavorite({ name: r.name, icon: '🍽️', lat: r.lat, lon: r.lon, label: city });
    drawPlaces();
    a.textContent = '✓ salvo';
  };
  const off = box.querySelector('#foodOff');
  if (off) off.onclick = (e) => { e.preventDefault(); S.settings.foodGuide = false; saveSettings(S.settings); off.textContent = ''; toast('Ok: a comida só aparece quando você tocar no botão.', 3500); };
}

async function loadFood(trip) {
  const dest = trip.places?.[trip.places.length - 1];
  if (!dest) return;
  trip.food = { loading: true };
  renderFood(trip);
  const city = trip.guide?.city || (await cityAt(dest.lat, dest.lon).catch(() => '')) || '';
  const [typical, places] = await Promise.all([typicalFood(city), foodNear(dest).catch(() => null)]);
  trip.food = places ? { typical, places } : { typical, places: [], error: 'Não consegui buscar os restaurantes agora (sem internet ou servidor do mapa ocupado).' };
  renderFood(trip);
  if (places) saveTrip(trip);
}

async function loadGuide(trip) {
  const dest = trip.places?.[trip.places.length - 1];
  if (!dest) return;
  const arrive = trip.plan?.days?.at(-1)?.end?.time || Date.now() + (trip.duration || 0) * 1000;
  trip.guide = { loading: true, city: trip.guide?.city || '' };
  renderGuide(trip);
  try {
    const [g, city] = await Promise.all([sightsNear(dest, new Date(arrive)), cityAt(dest.lat, dest.lon).catch(() => '')]);
    trip.guide = { ...g, city: city || '' };
  } catch {
    trip.guide = { error: 'Não consegui buscar agora (sem internet ou servidor do mapa ocupado).', city: '' };
  }
  renderGuide(trip);
  if (!trip.guide.error) saveTrip(trip);
  if (S.settings.foodGuide && !trip.food) loadFood(trip);
}

// Descobre o nome da cidade dos pernoites sugeridos (uma consulta por vez).
async function nameSuggestedCities(trip) {
  let changed = false;
  for (const [di, d] of trip.plan.days.entries()) {
    if (d.end.arrival || d.end.label) continue;
    const line = makeLine(trip.pts.map(([lat, lon]) => ({ lat, lon })));
    const pt = pointAt(line, d.end.along);
    d.end.pt = { lat: pt.lat, lon: pt.lon };
    const city = await cityAt(pt.lat, pt.lon);
    if (city) {
      d.end.label = city;
      changed = true;
      const el = document.querySelector(`.city[data-day="${di}"]`);
      if (el) el.textContent = city;
    }
    await new Promise((r) => setTimeout(r, 1100)); // respeita o limite do serviço
  }
  if (changed) saveTrip(trip);
}

async function showHotels(trip, di) {
  const d = trip.plan.days[di];
  const box = $(`#hotels-${di}`);
  let pt = d.end.pt;
  if (!pt) {
    const stop = (trip.stops || []).find((s) => s.overnight && s.label === d.end.label);
    if (stop) pt = { lat: stop.lat, lon: stop.lon };
    else {
      const p = pointAt(makeLine(trip.pts.map(([lat, lon]) => ({ lat, lon }))), d.end.along);
      pt = { lat: p.lat, lon: p.lon };
    }
  }
  box.innerHTML = '<p class="hint">Procurando hospedagens…</p>';
  const city = d.end.label || '';
  const checkin = new Date(d.end.time);
  const checkout = new Date(checkin.getTime() + 86400000);
  const iso = (x) => x.toISOString().slice(0, 10);
  const links = `<div class="links">
    <a class="btn" target="_blank" rel="noopener" href="https://www.booking.com/searchresults.pt-br.html?ss=${encodeURIComponent(city || `${pt.lat},${pt.lon}`)}&checkin=${iso(checkin)}&checkout=${iso(checkout)}&group_adults=2">Booking</a>
    <a class="btn" target="_blank" rel="noopener" href="https://www.google.com/maps/search/hot%C3%A9is/@${pt.lat},${pt.lon},13z">Google Maps</a>
    <a class="btn" target="_blank" rel="noopener" href="https://www.google.com/search?q=${encodeURIComponent('hotel ' + (city || ''))}">Pesquisar</a></div>`;
  try {
    const list = await lodgingNear(pt, 6000);
    box.innerHTML = (list.length ? `<ul class="list">${list.map((h) => `
      <li><div class="grow"><div class="title">${esc(h.name)}${h.stars ? ' ' + '★'.repeat(Math.min(5, h.stars)) : ''}</div>
      <div class="sub">${h.kind} · ${fmtDist(h.d)}${h.phone ? ` · <a href="tel:${esc(h.phone)}">${esc(h.phone)}</a>` : ''}</div></div>
      <a class="btn" target="_blank" rel="noopener" href="${urlSegura(h.site) || mapsLink(h.lat, h.lon)}">ver</a></li>`).join('')}</ul>`
      : '<p class="hint">O mapa não tem hospedagens cadastradas aqui. Veja nos sites:</p>') + links;
  } catch {
    box.innerHTML = '<p class="hint">Sem internet para buscar agora. Veja nos sites:</p>' + links;
  }
}

// ================= Lugares, recentes e histórico =================
async function drawPlaces() {
  layers.places.clearLayers();
  for (const p of await Places.favorites()) {
    L.marker([p.lat, p.lon], { icon: icon(p.icon, 'mk place', 28), zIndexOffset: 500 })
      .bindPopup(`<b>${esc(p.name)}</b><br>${esc(p.label)}`)
      .addTo(layers.places);
  }
}

async function renderQuick() {
  const favs = await Places.favorites();
  const home = favs.find((p) => p.kind === 'home');
  const work = favs.find((p) => p.kind === 'work');
  const items = [
    home ? { ...home } : { kind: 'home', icon: '🏠', name: 'Casa', unset: true },
    work ? { ...work } : { kind: 'work', icon: '💼', name: 'Trabalho', unset: true },
    ...favs.filter((p) => p.kind === 'fav'),
  ];
  const box = $('#quickPlaces');
  box.innerHTML = '<button class="btn search" data-i="search">🔍 Para onde?</button>' +
    items.map((p, i) => `<button class="btn ${p.unset ? 'unset' : ''}" data-i="${i}">${esc(p.icon)} ${esc(p.name)}${p.unset ? ' +' : ''}</button>`).join('') +
    '<button class="btn unset" data-i="new">＋ Novo</button><button class="btn unset" data-i="edit">✏️ Editar</button>';
  for (const b of box.querySelectorAll('button')) {
    // Tocar e segurar num atalho abre a edição (trocar endereço, apagar).
    let timer = null, long = false;
    b.onpointerdown = () => { long = false; timer = setTimeout(() => { long = true; const p = items[+b.dataset.i]; if (p) openPlaceEditor(p.unset ? { kind: p.kind } : p); }, 600); };
    b.onpointerup = b.onpointerleave = b.onpointercancel = () => clearTimeout(timer);
    b.oncontextmenu = (e) => e.preventDefault();
    b.onclick = () => {
      if (long) return;
      if (b.dataset.i === 'new') return openPlaceEditor({ kind: 'fav' });
      if (b.dataset.i === 'edit') return show('v-places');
      if (b.dataset.i === 'search') { setPlanCollapsed(false); setTimeout(() => $('#to').focus(), 300); return; }
      const p = items[+b.dataset.i];
      if (p.unset) openPlaceEditor({ kind: p.kind });
      else goTo(p);
    };
  }
  renderSuggestions();
}

// Recentes: um toque já traça a rota; tocar e segurar tira da lista.
// Mostra a distância para não confundir dois lugares com o mesmo nome.
async function renderSuggestions() {
  const list = await Places.suggestions(5);
  const box = $('#suggestions');
  const kmTo = (r) => {
    if (!S.here) return '';
    const d = Math.hypot((r.lat - S.here.lat) * 111, (r.lon - S.here.lon) * 111 * Math.cos(r.lat * Math.PI / 180));
    return ` · ${d < 10 ? d.toFixed(1).replace('.', ',') : Math.round(d)} km`;
  };
  box.innerHTML = list.map((r, i) => `<button class="btn" data-i="${i}">🕘 <span>${esc(r.label.split(',')[0])}<small>${kmTo(r)}</small></span></button>`).join('');
  for (const b of box.querySelectorAll('button')) {
    const r = list[+b.dataset.i];
    let timer = null, long = false;
    b.onpointerdown = () => {
      long = false;
      timer = setTimeout(async () => {
        long = true;
        if (confirm(`Tirar “${r.label.split(',')[0]}” dos recentes?`)) { await Places.removeRecent(r.id); renderSuggestions(); }
      }, 600);
    };
    b.onpointerup = b.onpointerleave = b.onpointercancel = () => clearTimeout(timer);
    b.oncontextmenu = (e) => e.preventDefault();
    b.onclick = () => {
      if (long) return;
      const text = r.label.split(',')[0];
      S.presets.set(text, { lat: r.lat, lon: r.lon, label: r.label });
      $('#to').value = text;
      setFrom('');
      $('#btnRoute').click();
    };
  }
  updateRecentChips();
}
// Enquanto você digita, os recentes saem da frente das sugestões.
function updateRecentChips() {
  const to = $('#to');
  $('#suggestions').hidden = document.activeElement === to && to.value.trim() !== '';
}
$('#to').addEventListener('input', updateRecentChips);
$('#to').addEventListener('focus', updateRecentChips);
$('#to').addEventListener('blur', () => setTimeout(updateRecentChips, 350));

// ---------- Amigo no mapa (posição em tempo real) ----------
let share = null, shareWatch = null;
const friendMarkers = new Map();
const friendInfo = new Map(); // id -> { p, road: {km, sec}, roadAt, near }
function myFix() { return S.lastFix || S.shareFix || null; }
async function startShare(code) {
  const name = $('#shName').value.trim() || 'Amigo';
  const cfg = { code, name, id: S.settings.share?.id || uid() };
  S.settings.share = cfg;
  await saveSettings(S.settings);
  share?.stop();
  share = new Share(code, { id: cfg.id, name }, onFriend, (st) => { $('#shCode').title = st; });
  await share.start();
  ensureShareWatch();
  const f = myFix();
  if (f) share.send(f, { walk: !!S.settings.walkTest, force: true });
  renderShare();
}
// Sem viagem aberta: usa o GPS só para mandar a sua posição (na viagem, vai junto com a navegação).
function ensureShareWatch() {
  if (!share || S.nav || !navigator.geolocation || shareWatch != null) return;
  shareWatch = navigator.geolocation.watchPosition((p) => {
    S.shareFix = { lat: p.coords.latitude, lon: p.coords.longitude, speed: p.coords.speed, heading: p.coords.heading };
    share?.send(S.shareFix, { walk: !!S.settings.walkTest });
    updateFriendInfo();
  }, () => {}, { enableHighAccuracy: true, maximumAge: 5000 });
}
async function stopShare() {
  share?.stop(); share = null;
  if (shareWatch != null) { navigator.geolocation.clearWatch(shareWatch); shareWatch = null; }
  for (const m of friendMarkers.values()) m.remove();
  friendMarkers.clear(); friendInfo.clear();
  S.settings.share = { ...(S.settings.share || {}), code: null };
  await saveSettings(S.settings);
  renderShare();
}
function onFriend(p) {
  if (p.gone) { // fechou o app: some do mapa
    friendMarkers.get(p.id)?.remove();
    friendMarkers.delete(p.id);
    friendInfo.delete(p.id);
    renderShare();
    return;
  }
  const first = !friendInfo.has(p.id);
  const info = friendInfo.get(p.id) || {};
  info.p = p;
  friendInfo.set(p.id, info);
  let m = friendMarkers.get(p.id);
  const html = `<div class="friend-mk upright${p.stale ? ' stale' : ''}"><span>${p.walk ? '🚶' : '🚗'}</span><b>${esc(p.name)}</b></div>`;
  if (!m) { m = L.marker([p.lat, p.lon], { icon: L.divIcon({ html, className: '', iconSize: [90, 30], iconAnchor: [14, 15] }), zIndexOffset: 900 }).addTo(map); friendMarkers.set(p.id, m); }
  else { m.setLatLng([p.lat, p.lon]); m.setIcon(L.divIcon({ html, className: '', iconSize: [90, 30], iconAnchor: [14, 15] })); }
  if (first && !p.stale) toast(`👥 ${p.name} apareceu no mapa.`, 4000);
  updateFriendInfo();
}
// Distância em linha reta (na hora) e pelo caminho, a pé ou de carro (a cada ~45 s).
async function updateFriendInfo() {
  const me = myFix();
  for (const [id, info] of friendInfo) {
    const p = info.p;
    if (me) {
      info.km = Math.hypot((p.lat - me.lat) * 111.32, (p.lon - me.lon) * 111.32 * Math.cos((me.lat * Math.PI) / 180));
      // Chegando perto: avisa uma vez.
      if (info.km < 0.15 && !info.near && !p.stale) { info.near = true; Voice.speak(`${p.name} está bem perto, a menos de 150 metros.`); }
      if (info.km > 0.4) info.near = false;
      if (navigator.onLine && (!info.roadAt || Date.now() - info.roadAt > 45000) && info.km > 0.05) {
        info.roadAt = Date.now();
        const walk = !!S.settings.walkTest;
        route([{ lat: me.lat, lon: me.lon }, { lat: p.lat, lon: p.lon }], { foot: walk })
          .then(([r]) => { info.road = { km: r.distance / 1000, sec: walk ? (r.distance / 1.3) : r.duration, walk }; renderShare(); })
          .catch(() => {});
        // Vale esperar? Tempo dele até o destino da viagem atual.
        const dest = S.trip?.pts?.length ? { lat: S.trip.pts[S.trip.pts.length - 1][0], lon: S.trip.pts[S.trip.pts.length - 1][1] } : null;
        if (dest && S.nav) {
          route([{ lat: p.lat, lon: p.lon }, dest], { foot: walk })
            .then(([r]) => { info.destSec = walk ? r.distance / 1.3 : r.duration; renderShare(); })
            .catch(() => {});
        }
      }
    }
  }
  renderShare();
}
function friendLine(info) {
  const ago = Math.round((Date.now() - info.p.t) / 60000);
  const dist = info.road ? info.road.km : info.km;
  const fmt = (k) => (k == null ? '?' : k < 1 ? `${Math.round(k * 1000)} m` : `${k.toFixed(1).replace('.', ',')} km`);
  const time = info.road ? ` · ~${fmtDur(info.road.sec)} ${info.road.walk ? 'a pé' : 'de carro'}` : '';
  const espera = info.destSec != null && S.navState?.remainingSec != null
    ? ` · ${valeEsperar(S.navState.remainingSec, info.destSec)}` : '';
  return `${fmt(dist)}${time}${ago >= 1 ? ` · visto há ${ago} min` : ''}${espera}`;
}
function renderShare() {
  const cfg = S.settings.share || {};
  const on = !!(share && cfg.code);
  $('#shOff').hidden = on;
  $('#shOn').hidden = !on;
  if (!$('#shName').value) $('#shName').value = cfg.name || '';
  if (on) {
    $('#shCode').textContent = cfg.code;
    $('#shFriends').innerHTML = friendInfo.size ? [...friendInfo.values()].map((i) => `<li><div class="grow"><div class="title">${i.p.walk ? '🚶' : '🚗'} ${esc(i.p.name)}</div><div class="sub">${friendLine(i)}</div></div><button class="btn" data-id="${esc(i.p.id)}">🗺</button></li>`).join('') : '<p class="hint">Esperando o amigo entrar com o código…</p>';
    for (const b of $('#shFriends').querySelectorAll('button')) b.onclick = () => { const i = friendInfo.get(b.dataset.id); show('v-plan'); map.setView([i.p.lat, i.p.lon], 16); };
  }
}
$('#shCreate').onclick = async () => {
  const code = newCode();
  await startShare(code);
  inviteShare();
};
$('#shJoin').onclick = async () => {
  const c = cleanCode($('#shJoinCode').value);
  if (c.length !== 8 && c.length !== 12) return toast('Digite o código completo (ex.: KRAV-7G2Q-9XPL).', 3500);
  await startShare(c.length === 12 ? `KRAV-${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}` : `KRAV-${c.slice(0, 4)}-${c.slice(4)}`);
  toast('👥 Entrou no grupo. Assim que o amigo mandar a posição, ele aparece no mapa.', 4500);
};
function inviteShare() {
  const code = S.settings.share?.code;
  // O link já leva o código: o amigo só abre no navegador (não precisa instalar), põe o nome e toca Entrar.
  const text = `Vamos nos ver no mapa? Abra o link (não precisa instalar nada), coloque seu nome e toque em Entrar:\nhttps://the3dig.github.io/Seu-Caminho-Seguro/#amigo=${code}\n(código ${code})`;
  (navigator.share ? navigator.share({ text }) : navigator.clipboard.writeText(text).then(() => toast('Convite copiado.', 2500))).catch(() => {});
}
$('#shInvite').onclick = inviteShare;
$('#shStop').onclick = stopShare;
$('#shJoinCode').onkeydown = (e) => { if (e.key === 'Enter') $('#shJoin').click(); };
// Ao abrir o app, retoma o grupo (se estava compartilhando).
function resumeShare() { const c = S.settings.share?.code; if (c && !share) { $('#shName').value = S.settings.share.name || ''; startShare(c); } }
// Abriu pelo link do convite (#amigo=KRAV-…): já deixa o código pronto.
async function joinFromLink() {
  const m = location.hash.match(/amigo=([A-Za-z0-9-]+)/);
  if (!m) return false;
  history.replaceState(null, '', location.pathname + location.search);
  const c = cleanCode(m[1]);
  if (c.length !== 8 || cleanCode(S.settings.share?.code) === c) return false;
  if (share) await stopShare(); // estava em outro grupo: troca para o do convite
  $('#shJoinCode').value = `KRAV-${c.slice(0, 4)}-${c.slice(4)}`;
  show('v-places');
  $('#friendCard').scrollIntoView({ block: 'center' });
  $('#shName').focus();
  toast('👥 Convite recebido. Coloque seu nome e toque em Entrar.', 6000);
  return true;
}

// ---------- Relatório da semana (a pé e de carro) ----------
function weekStart(offsetWeeks = 0) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - offsetWeeks * 7); // segunda-feira
  return d.getTime();
}
function sumWeek(ds, from, to) {
  const w = ds.filter((d) => d.start >= from && d.start < to);
  const part = (list) => ({ n: list.length, km: list.reduce((a, d) => a + d.distance, 0) / 1000, sec: list.reduce((a, d) => a + d.movingSec, 0) });
  return { car: part(w.filter((d) => !d.walk)), walk: part(w.filter((d) => d.walk)), toll: w.reduce((a, d) => a + (d.tollPaid || 0), 0), fuel: w.reduce((a, d) => a + (d.fuelCost || 0), 0) };
}
function renderWeek(ds) {
  const now = sumWeek(ds, weekStart(0), Infinity);
  const last = sumWeek(ds, weekStart(1), weekStart(0));
  const km = (v) => (v < 10 ? v.toFixed(1).replace('.', ',') : Math.round(v).toLocaleString('pt-BR'));
  const cmp = (a, b) => (b > 0 ? ` <small>(${a >= b ? '▲' : '▼'} sem. passada ${km(b)})</small>` : '');
  const box = $('#weekReport');
  if (!now.car.n && !now.walk.n) { box.innerHTML = '<p class="hint">Nesta semana ainda não tem viagens. O relatório aparece aqui.</p>'; return; }
  box.innerHTML = `
    ${now.car.n ? '' : '<!--'}<div class="week-row">🚗 <b>${km(now.car.km)} km</b> de carro · ${now.car.n} viage${now.car.n === 1 ? 'm' : 'ns'} · ${fmtDur(now.car.sec)}${cmp(now.car.km, last.car.km)}</div>${now.car.n ? '' : '-->'}
    ${now.walk.n ? '' : '<!--'}<div class="week-row">🚶 <b>${km(now.walk.km)} km</b> a pé · ~${Math.round((now.walk.km * 1000) / 0.75).toLocaleString('pt-BR')} passos · ${fmtDur(now.walk.sec)}${cmp(now.walk.km, last.walk.km)}</div>${now.walk.n ? '' : '-->'}
    ${now.toll || now.fuel ? `<div class="week-row">💰 pedágios ~${moneyBR(now.toll)} · ⛽ combustível ~${moneyBR(now.fuel)} · total ~${moneyBR(now.toll + now.fuel)}</div>` : ''}`;
}

// ---------- Resumo no fim da viagem ----------
function showTripReport(d) {
  const km = d.distance / 1000;
  const avg = d.movingSec > 60 ? (d.distance / d.movingSec) * 3.6 : 0;
  const rows = [
    ['📏', `${km < 10 ? km.toFixed(1).replace('.', ',') : Math.round(km)} km`, d.walk ? 'caminhados' : 'rodados'],
    ['⏱️', fmtDur(d.movingSec), 'em movimento'],
    ['🚀', `${Math.round(avg)} km/h`, `média · máx ${Math.round(d.maxKmh)}`],
  ];
  if (d.walk) {
    rows.push(['👣', `~${Math.round(d.distance / 0.75).toLocaleString('pt-BR')}`, 'passos']);
    rows.push(['🔥', `~${Math.round(km * 60)} kcal`, 'gastas (aprox.)']);
  } else {
    if (d.tollPaid) rows.push(['💰', `~${moneyBR(d.tollPaid)}`, 'pedágios']);
    if (d.fuelCost) rows.push(['⛽', `~${moneyBR(d.fuelCost)}`, 'combustível']);
  }
  if (d.radars) rows.push(['📷', String(d.radars), `radar${d.radars > 1 ? 'es' : ''} no caminho`]);
  if (d.stops?.length) rows.push(['☕', String(d.stops.length), `parada${d.stops.length > 1 ? 's' : ''}`]);
  $('#rpTitle').textContent = `${d.walk ? '🚶' : '🏁'} ${d.name}`;
  $('#rpGrid').innerHTML = rows.map(([i, v, l]) => `<div><span>${i}</span><b>${v}</b><small>${l}</small></div>`).join('');
  $('#rpKrav').textContent = (S.settings.carIcon || 'arrow') === 'kravenox'
    ? (d.walk ? `🦖 Kravenox: ${km >= 5 ? 'Atravessou o Reino a pé, como eu. Respeito.' : 'Boa caminhada. A Essência agradece.'}` : '🦖 Kravenox: Chegamos. Tudo que foi tomado… inclusive a estrada.')
    : '';
  $('#reportModal').hidden = false;
  $('#rpShare').onclick = async () => {
    const text = `${$('#rpTitle').textContent}\n` + rows.map(([i, v, l]) => `${i} ${v} ${l}`).join('\n') + '\n— Seu Caminho Seguro';
    try { if (navigator.share) await navigator.share({ text }); else { await navigator.clipboard.writeText(text); toast('Resumo copiado.', 2500); } } catch { /* cancelou */ }
  };
}
$('#rpClose').onclick = () => { $('#reportModal').hidden = true; };
$('#reportModal').onclick = (e) => { if (e.target.id === 'reportModal') $('#reportModal').hidden = true; };

async function renderPlaces() {
  renderShare();
  const favs = await Places.favorites();
  const fl = $('#favList');
  const hasHome = favs.some((p) => p.kind === 'home'), hasWork = favs.some((p) => p.kind === 'work');
  const rows = [
    ...(hasHome ? [] : [{ kind: 'home', icon: '🏠', name: 'Casa', unset: true }]),
    ...(hasWork ? [] : [{ kind: 'work', icon: '💼', name: 'Trabalho', unset: true }]),
    ...favs,
  ].sort((a, b) => ({ home: 0, work: 1 }[a.kind] ?? 2) - ({ home: 0, work: 1 }[b.kind] ?? 2));
  fl.innerHTML = rows.map((p, i) => `
    <li data-i="${i}">
      <div class="place-icon">${esc(p.icon)}</div>
      <div class="grow"><div class="title">${esc(p.name)}</div><div class="sub">${p.unset ? 'Toque em ✏️ para definir' : esc(p.label || `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`)}</div></div>
      ${p.unset ? '' : '<button class="btn" data-a="go">🏁</button>'}<button class="btn" data-a="edit">✏️</button>
    </li>`).join('');
  for (const li of fl.querySelectorAll('li')) {
    const p = rows[+li.dataset.i];
    li.querySelector('[data-a=go]')?.addEventListener('click', () => goTo(p));
    li.querySelector('[data-a=edit]').onclick = () => openPlaceEditor(p.unset ? { kind: p.kind } : p);
  }

  const rec = (await Places.recents()).sort((a, b) => Places.score(b) - Places.score(a));
  const rl = $('#recentList');
  rl.innerHTML = rec.length ? rec.slice(0, 20).map((r, i) => `
    <li data-i="${i}">
      <div class="place-icon">🕘</div>
      <div class="grow"><div class="title">${esc(r.label.split(',')[0])}</div><div class="sub">${r.count}× · última: ${new Date(r.last).toLocaleDateString('pt-BR')}</div></div>
      <button class="btn" data-a="go">🏁</button><button class="btn" data-a="fav" title="Salvar como lugar">⭐</button><button class="btn" data-a="del">🗑</button>
    </li>`).join('') : '<p class="hint">Os destinos que você usar aparecem aqui.</p>';
  for (const li of rl.querySelectorAll('li')) {
    const r = rec[+li.dataset.i];
    li.querySelector('[data-a=go]').onclick = () => goTo({ lat: r.lat, lon: r.lon, label: r.label.split(',')[0] });
    li.querySelector('[data-a=fav]').onclick = () => openPlaceEditor({ kind: 'fav', lat: r.lat, lon: r.lon, label: r.label, name: r.label.split(',')[0] });
    li.querySelector('[data-a=del]').onclick = async () => { await Places.removeRecent(r.id); renderPlaces(); };
  }

  renderCityCard();
  const ds = await Places.drives();
  const km = ds.reduce((a, d) => a + d.distance, 0) / 1000;
  const hrs = ds.reduce((a, d) => a + d.movingSec, 0);
  $('#driveStats').innerHTML = `<div><b>${ds.length}</b><small>viagens</small></div><div><b>${Math.round(km).toLocaleString('pt-BR')}</b><small>km rodados</small></div><div><b>${fmtDur(hrs)}</b><small>ao volante</small></div>`;
  renderWeek(ds);
  const dl = $('#driveList');
  dl.innerHTML = ds.length ? ds.map((d, i) => {
    const dt = new Date(d.start);
    return `<li data-i="${i}">
      <div class="grow"><div class="title">${esc(d.name)}</div>
      <div class="sub">${dt.toLocaleDateString('pt-BR')} ${fmtClock(dt)} · ${fmtDist(d.distance)} · ${fmtDur(d.movingSec)} · máx ${Math.round(d.maxKmh)} km/h${d.radars ? ` · ${d.radars} radar${d.radars > 1 ? 'es' : ''}` : ''}${d.stops ? ` · ${d.stops} parada${d.stops > 1 ? 's' : ''}` : ''}</div></div>
      <button class="btn" data-a="map">🗺</button><button class="btn" data-a="gpx" title="Exportar trajeto (GPX)">📤</button><button class="btn" data-a="del">🗑</button>
    </li>`;
  }).join('') : '<p class="hint">Suas viagens aparecem aqui com o trajeto percorrido (dá pra desligar em Ajustes).</p>';
  for (const li of dl.querySelectorAll('li')) {
    const d = ds[+li.dataset.i];
    li.querySelector('[data-a=map]').onclick = async () => {
      const full = await Places.loadDrive(d.id);
      if (!full?.track?.length) return toast('Trajeto não disponível.');
      layers.track.clearLayers();
      const line = L.polyline(full.track, { color: '#e9b44c', weight: 6, opacity: .9 }).addTo(layers.track);
      L.marker(full.track[0], { icon: icon('🟢') }).addTo(layers.track);
      L.marker(full.track[full.track.length - 1], { icon: icon('🔴') }).addTo(layers.track);
      for (const st of full.stops || []) {
        const r = REASON[st.reason] || { ic: '⏸', t: 'Parada' };
        L.marker([st.lat, st.lon], { icon: icon(r.ic, 'mk', 26) })
          .bindPopup(`<b>${r.t}</b><br>${fmtClock(new Date(st.start))}${st.dur ? ' · ' + fmtDur(st.dur) : ''}${st.place ? '<br>' + esc(st.place) : ''}`)
          .addTo(layers.track);
      }
      // Mostra o mapa por cima da lista por alguns segundos.
      $('#v-places').hidden = true;
      map.invalidateSize();
      map.fitBounds(line.getBounds(), { padding: [30, 30] });
      toast(`${d.name} · ${fmtDist(d.distance)} — toque aqui para voltar à lista`, 30000);
      $('#toast').onclick = () => { $('#toast').hidden = true; $('#toast').onclick = () => { $('#toast').hidden = true; }; show('v-places'); };
    };
    li.querySelector('[data-a=gpx]').onclick = () => exportDriveGpx(d.id);
    li.querySelector('[data-a=del]').onclick = async () => {
      if (!confirm('Apagar esta viagem do histórico?')) return;
      await Places.removeDrive(d.id);
      renderPlaces();
    };
  }
}
$('#btnAddPlace').onclick = () => openPlaceEditor({ kind: 'fav' });
$('#btnClearRecents').onclick = async () => { if (confirm('Limpar destinos recentes?')) { await Places.clearRecents(); renderPlaces(); } };
$('#btnClearDrives').onclick = async () => { if (confirm('Apagar TODO o histórico de viagens?')) { await Places.clearDrives(); renderPlaces(); } };

// ---------- editor de lugar ----------
let pm = null;
function openPlaceEditor(p) {
  const defaults = { home: { name: 'Casa', icon: '🏠' }, work: { name: 'Trabalho', icon: '💼' }, fav: { name: '', icon: '⭐' } }[p.kind || 'fav'];
  pm = { ...defaults, ...p, name: p.name || defaults.name, icon: p.icon || defaults.icon };
  $('#pmTitle').textContent = p.id ? `Editar “${pm.name}”` : p.kind === 'home' ? 'Definir Casa' : p.kind === 'work' ? 'Definir Trabalho' : 'Novo lugar';
  $('#pmName').value = pm.name;
  pm.kind = pm.kind || 'fav';
  for (const b of $('#pmKind').querySelectorAll('button')) {
    b.classList.toggle('active', b.dataset.k === pm.kind);
    b.onclick = () => {
      pm.kind = b.dataset.k;
      // Ícone acompanha o tipo, se ainda for o padrão.
      if (['⭐', '🏠', '💼'].includes(pm.icon)) {
        pm.icon = { home: '🏠', work: '💼', fav: '⭐' }[pm.kind];
        for (const x of $('#pmIcons').querySelectorAll('button')) x.classList.toggle('sel', x.dataset.ic === pm.icon);
      }
      for (const x of $('#pmKind').querySelectorAll('button')) x.classList.toggle('active', x === b);
    };
  }
  $('#pmCurrent').hidden = !p.id;
  if (p.id) $('#pmCurrent').innerHTML = `📍 Endereço atual: <b>${esc(pm.label || `${pm.lat.toFixed(5)}, ${pm.lon.toFixed(5)}`)}</b><br>Para trocar, busque o novo endereço abaixo ou use “Onde estou agora”.`;
  $('#pmAddrLabel').textContent = p.id ? 'Novo endereço (só se quiser trocar)' : 'Endereço';
  $('#pmAddr').value = '';
  $('#pmNum').value = pm.num || '';
  $('#pmNotExact').hidden = true;
  $('#pmResults').innerHTML = '';
  $('#pmDelete').hidden = !p.id;
  $('#pmIcons').innerHTML = Places.ICONS.map((ic) => `<button data-ic="${ic}" class="${ic === pm.icon ? 'sel' : ''}">${ic}</button>`).join('');
  for (const b of $('#pmIcons').querySelectorAll('button')) {
    b.onclick = () => {
      pm.icon = b.dataset.ic;
      for (const x of $('#pmIcons').querySelectorAll('button')) x.classList.toggle('sel', x === b);
    };
  }
  pmChosen();
  $('#placeModal').hidden = false;
}

function pmChosen() {
  $('#pmChosen').textContent = pm.lat != null ? `✅ ${pm.label || `${pm.lat.toFixed(5)}, ${pm.lon.toFixed(5)}`}` : 'Nenhum ponto escolhido.';
  $('#pmAdjust').hidden = pm.lat == null;
}

async function pmPick(center) {
  pm.name = $('#pmName').value;
  $('#placeModal').hidden = true;
  const pt = await pickOnMap({ center, text: `Toque no ponto exato de “${pm.name || 'seu lugar'}” (ou arraste o alfinete) e confirme` });
  $('#placeModal').hidden = false;
  if (!pt) return;
  Object.assign(pm, pt, { label: 'Ponto marcado no mapa' });
  pmChosen();
  try {
    const addr = await addressAt(pt.lat, pt.lon);
    if (addr) { pm.label = `${addr} (marcado no mapa)`; pmChosen(); }
  } catch { /* sem internet: fica sem o nome da rua */ }
}

async function pmSearch() {
  const q = $('#pmAddr').value.trim();
  if (!q) return;
  try {
    const res = await searchPlaces(q, S.here);
    $('#pmNotExact').hidden = !res.length || res.some((r) => r.full);
    $('#pmNotExact').textContent = '⚠ Não achei exatamente esse endereço — o mapa gratuito não tem todas as ruas e quase nunca tem o número das casas. Escolha a opção mais perto e depois toque em “🎯 Ajustar o ponto exato no mapa”.';
    $('#pmResults').innerHTML = res.length ? res.map((r, i) => `<li data-i="${i}"><div class="grow"><div class="title">${esc(r.label.split(',')[0])}</div><div class="sub">${esc(r.label)}</div></div>${r.km != null ? `<span class="tag">${r.km < 10 ? r.km.toFixed(1).replace('.', ',') : Math.round(r.km)} km</span>` : ''}</li>`).join('') : '<p class="hint">Nada encontrado. Inclua a cidade, ou use “Onde estou agora” / “Escolher no mapa”.</p>';
    for (const li of $('#pmResults').querySelectorAll('li')) {
      li.onclick = () => {
        const r = res[+li.dataset.i];
        Object.assign(pm, { lat: r.lat, lon: r.lon, label: r.label });
        $('#pmResults').innerHTML = '';
        $('#pmNotExact').hidden = true;
        pmChosen();
        toast('Dica: toque em “🎯 Ajustar o ponto exato” para marcar a porta certinha.', 4000);
      };
    }
  } catch (e) {
    toast('⚠ ' + e.message);
  }
}
$('#pmSearch').onclick = pmSearch;
$('#pmAddr').onkeydown = (e) => { if (e.key === 'Enter') pmSearch(); };
$('#pmHere').onclick = async () => {
  try {
    const p = await getPosition({ maximumAge: 5000 });
    Object.assign(pm, p, { label: 'Onde você está agora' });
    pmChosen();
    try {
      const addr = await addressAt(p.lat, p.lon);
      if (addr) { pm.label = addr; pmChosen(); }
    } catch { /* sem internet: fica sem o nome da rua */ }
  } catch (e) {
    toast('⚠ ' + e.message);
  }
};
$('#pmMap').onclick = () => pmPick(pm.lat != null ? pm : S.here || null);
$('#pmAdjust').onclick = () => pmPick(pm);
$('#pmCancel').onclick = () => { $('#placeModal').hidden = true; };
$('#pmSave').onclick = async () => {
  pm.name = $('#pmName').value.trim();
  pm.num = $('#pmNum').value.trim();
  if (pm.num && pm.label && !pm.label.includes(`nº ${pm.num}`)) pm.label = `${pm.label.replace(/ · nº .*$/, '')} · nº ${pm.num}`;
  if (!pm.name) return toast('Dê um nome ao lugar.');
  if (pm.lat == null) return toast('Escolha o endereço, sua localização ou um ponto no mapa.');
  await Places.saveFavorite(pm);
  $('#placeModal').hidden = true;
  toast(`${pm.icon} ${pm.name} salvo.`, 2500);
  drawPlaces();
  renderQuick();
  if (!$('#v-places').hidden) renderPlaces();
};
$('#pmDelete').onclick = async () => {
  if (!confirm(`Apagar “${pm.name}” dos seus lugares?`)) return;
  await Places.removeFavorite(pm.id);
  $('#placeModal').hidden = true;
  drawPlaces();
  renderQuick();
  if (!$('#v-places').hidden) renderPlaces();
};

// ================= Paradas fora do roteiro =================
const REASONS = [
  { k: 'sono', ic: '😴', t: 'Sono / lavar o rosto', cls: 'sono' },
  { k: 'banheiro', ic: '🚻', t: 'Banheiro' },
  { k: 'cafe', ic: '☕', t: 'Café / lanche' },
  { k: 'refeicao', ic: '🍽️', t: 'Refeição' },
  { k: 'abastecer', ic: '⛽', t: 'Abastecer' },
  { k: 'passeio', ic: '📸', t: 'Passeio / foto' },
  { k: 'outro', ic: '📍', t: 'Outro' },
];
const REASON = Object.fromEntries(REASONS.map((r) => [r.k, r]));
REASON[''] = { ic: '🅿️', t: 'Parada' };
REASON['check-in'] = { ic: '📍', t: 'Check-in' };
let curStop = null;

$('#stopReasons').innerHTML = REASONS.map((r) => `<button class="btn ${r.cls || ''}" data-k="${r.k}">${r.ic} ${r.t}</button>`).join('');
for (const b of $('#stopReasons').querySelectorAll('button')) b.onclick = () => registerStop(curStop, b.dataset.k);

function onStop(st) {
  if (!S.settings.askStopReason) return registerStop(st, '', { quiet: true });
  openStopBox(st);
}

function openStopBox(st) {
  curStop = st;
  $('#stopText').textContent = st.auto ? '🅿️ Parou? Qual o motivo?' : '☕ Registrar parada — qual o motivo?';
  $('#stopBox').hidden = false;
  Voice.beep({ times: 1, freq: 520 });
}

// Nome do lugar: o posto/restaurante da rota mais perto (até 300 m).
function placeName(pt) {
  let best = null, bd = 300;
  for (const p of S.nav?.trip?.pois || []) {
    const d = Math.hypot((p.lat - pt.lat) * 111000, (p.lon - pt.lon) * 111000 * Math.cos(pt.lat * Math.PI / 180));
    if (d < bd) { bd = d; best = p; }
  }
  return best ? best.name : '';
}

function registerStop(st, reason, { quiet = false } = {}) {
  if (!st) return;
  $('#stopBox').hidden = true;
  curStop = null;
  st.reason = reason;
  if (st.recId) S.rec?.updateStop(st.recId, { reason });
  else if (S.rec) st.recId = S.rec.addStop({ ...st, reason, place: placeName(st) }).id;
  if (S.settings.logCities && !S.simulating && !st.cityLogged) {
    st.cityLogged = true;
    Cities.markStop(st, reason);
  }
  if (reason === 'sono') {
    S.nav?.rested();
    Voice.speak('Descanso registrado. Lave o rosto, tome uma água e só volte quando estiver bem.');
    toast('😴 Descanso registrado — contador de cansaço zerado.', 5000);
  } else if (!quiet) {
    toast(`${REASON[reason]?.ic || '⏸'} Parada registrada.`, 2500);
  }
}

function onStopEnd(st, dur) {
  if (curStop === st) {
    // Não respondeu: registra só se foi uma parada de verdade (5 min+).
    $('#stopBox').hidden = true;
    curStop = null;
    if (dur >= 300) registerStop(st, '', { quiet: true });
  }
  if (st.recId) S.rec?.updateStop(st.recId, { dur });
}

$('#btnStopTraffic').onclick = () => { $('#stopBox').hidden = true; curStop = null; };
// Fechar sem registrar (✕ ou tocando fora da caixinha). Se foi o ☕, desfaz a parada aberta.
function closeStopBox() {
  if ($('#stopBox').hidden) return;
  $('#stopBox').hidden = true;
  if (curStop && !curStop.auto && S.nav?.inStop === curStop) S.nav.inStop = null;
  curStop = null;
}
$('#btnStopClose').onclick = closeStopBox;
document.addEventListener('pointerdown', (e) => {
  if ($('#stopBox').hidden || e.target.closest('#stopBox') || e.target.closest('#btnPause')) return;
  closeStopBox();
}, true);
$('#btnPause').onclick = () => {
  const st = S.nav?.manualStop();
  if (!st) return toast('Aguardando sinal de GPS…');
  openStopBox(st);
};

// ================= Diário de cidades =================
async function renderCityCard() {
  const list = await Cities.all();
  const st = Cities.stats(list);
  $('#cityStats').innerHTML = `<div><b>${st.cities}</b><small>cidades</small></div><div><b>${st.states}</b><small>estados</small></div><div><b>${st.stopped}</b><small>onde parou</small></div>`;
  const pend = await Cities.pending();
  $('#cityPending').textContent = pend ? `⏳ ${pend} ponto(s) aguardando internet para descobrir a cidade.` : (list.length ? '' : 'As cidades aparecem aqui conforme você viaja com o app aberto.');
}

const UF_NAMES = { AC: 'Acre', AL: 'Alagoas', AP: 'Amapá', AM: 'Amazonas', BA: 'Bahia', CE: 'Ceará', DF: 'Distrito Federal', ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MT: 'Mato Grosso', MS: 'Mato Grosso do Sul', MG: 'Minas Gerais', PA: 'Pará', PB: 'Paraíba', PR: 'Paraná', PE: 'Pernambuco', PI: 'Piauí', RJ: 'Rio de Janeiro', RN: 'Rio Grande do Norte', RS: 'Rio Grande do Sul', RO: 'Rondônia', RR: 'Roraima', SC: 'Santa Catarina', SP: 'São Paulo', SE: 'Sergipe', TO: 'Tocantins' };
const fmtDate = (t) => new Date(t).toLocaleDateString('pt-BR');

function cityRow(c) {
  const reasons = Object.keys(c.reasons || {}).map((k) => REASON[k]?.ic).filter(Boolean).join('');
  return `<li class="city-row" data-key="${esc(c.key)}">
    <div class="grow"><div class="title">${esc(c.city)} <span class="badges">${c.stopped ? '🛑' : '🚗'}${reasons}</span></div>
    <div class="sub">${c.stopped ? `parou ${c.stops}×` : 'passou'} · ${c.days.length} dia${c.days.length > 1 ? 's' : ''} · ${c.first === c.last || fmtDate(c.first) === fmtDate(c.last) ? fmtDate(c.first) : `${fmtDate(c.first)} → ${fmtDate(c.last)}`}</div></div>
    <button class="btn" data-a="del">🗑</button></li>`;
}

async function renderCityReport() {
  const list = await Cities.all();
  const st = Cities.stats(list);
  $('#crStats').innerHTML = `<div><b>${st.cities}</b><small>cidades</small></div><div><b>${st.states}</b><small>estados</small></div><div><b>${st.stopped}</b><small>onde parou</small></div>`;
  const sort = $('#crSort').value;
  let html = '';
  if (!list.length) html = '<p class="hint">Nenhuma cidade ainda. Elas são registradas sozinhas enquanto você dirige com o app aberto — ou toque em “📍 Estou aqui”.</p>';
  else if (sort === 'state') {
    const groups = {};
    for (const c of list) (groups[c.uf || c.state || c.country] ||= []).push(c);
    html = Object.entries(groups).sort((a, b) => b[1].length - a[1].length).map(([uf, cs]) =>
      `<div class="state-group"><h4><span class="uf">${esc(uf)}</span>${esc(UF_NAMES[uf] || cs[0].state || '')} <small class="sub">· ${cs.length} cidade${cs.length > 1 ? 's' : ''}</small></h4>
       <ul class="list">${cs.sort((a, b) => a.city.localeCompare(b.city, 'pt-BR')).map(cityRow).join('')}</ul></div>`).join('');
  } else {
    const arr = [...list].sort(sort === 'recent' ? (a, b) => b.last - a.last : (a, b) => b.days.length + b.stops - (a.days.length + a.stops));
    html = `<ul class="list">${arr.map((c) => cityRow({ ...c, city: `${c.city} (${c.uf || c.state})` })).join('')}</ul>`;
  }
  $('#crList').innerHTML = html;
  for (const li of $('#crList').querySelectorAll('li')) {
    li.querySelector('[data-a=del]').onclick = async () => {
      if (!confirm('Remover esta cidade do diário?')) return;
      await Cities.remove(li.dataset.key);
      renderCityReport();
    };
  }
}

$('#crSort').onchange = renderCityReport;
$('#btnCityReport').onclick = () => show('v-cities');
$('#btnCitiesBack').onclick = () => show('v-places');
$('#btnCheckIn').onclick = async () => {
  try {
    const p = await getPosition({ maximumAge: 10000 });
    Cities.checkIn(p);
    toast('📍 Anotado! A cidade aparece no diário em instantes (ou quando houver internet).', 4000);
  } catch (e) {
    toast('⚠ ' + e.message);
  }
};
$('#btnCitiesMap').onclick = async () => {
  const list = await Cities.all();
  if (!list.length) return toast('Nenhuma cidade ainda.');
  layers.track.clearLayers();
  for (const c of list) {
    L.marker([c.lat, c.lon], { icon: icon('', `mk city${c.stopped ? '' : ' passed'}`, 14) })
      .bindPopup(`<b>${esc(c.city)}/${esc(c.uf || c.state)}</b><br>${c.stopped ? `parou ${c.stops}×` : 'passou'} · ${c.days.length} dia(s)`)
      .addTo(layers.track);
  }
  $('#v-cities').hidden = true;
  map.invalidateSize();
  map.fitBounds(L.featureGroup(layers.track.getLayers()).getBounds(), { padding: [40, 40], maxZoom: 11 });
  toast(`🏙️ ${list.length} cidades — toque aqui para voltar ao relatório`, 30000);
  $('#toast').onclick = () => { $('#toast').hidden = true; $('#toast').onclick = () => { $('#toast').hidden = true; }; show('v-cities'); };
};
$('#btnCitiesShare').onclick = async () => {
  const list = await Cities.all();
  const st = Cities.stats(list);
  const groups = {};
  for (const c of list) (groups[c.uf || c.state] ||= []).push(c.city);
  const text = `🏙️ Já conheci ${st.cities} cidades em ${st.states} estado${st.states > 1 ? 's' : ''}!\n\n` +
    Object.entries(groups).map(([uf, cs]) => `${uf}: ${cs.sort((a, b) => a.localeCompare(b, 'pt-BR')).join(', ')}`).join('\n') + `\n\n— ${S.settings.appName}`;
  try {
    if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); toast('Texto copiado!'); }
  } catch { /* cancelado */ }
};
$('#btnCitiesImport').onclick = async () => {
  const metas = await Places.drives();
  const full = [];
  for (const m of metas) full.push(await Places.loadDrive(m.id));
  const n = await Cities.importTracks(full);
  toast(n ? `🔎 ${n} pontos das viagens antigas na fila. As cidades vão aparecendo (1 por segundo, precisa de internet).` : 'Nenhuma viagem gravada no histórico ainda.', 7000);
  renderCityReport();
};
$('#btnCitiesClear').onclick = async () => {
  if (!confirm('Apagar todo o diário de cidades?')) return;
  await Cities.clear();
  renderCityReport();
};
Cities.onChange(() => {
  if (!$('#v-places').hidden) renderCityCard();
  if (!$('#v-cities').hidden) renderCityReport();
});

// ================= Detalhes de posto / restaurante / parada =================
let pdPoi = null;
function openPoi(p, trip = S.nav?.trip) {
  if (!p) return;
  pdPoi = p;
  const c = CATEGORIES[p.cat] || { icon: '📍', label: '' };
  $('#pdTitle').textContent = `${c.icon} ${p.name}`;
  const lines = [`<div class="pd-line">${c.label}${p.brand && p.brand !== p.name ? ' · ' + esc(p.brand) : ''}</div>`];
  if (p.d != null) lines.push(`<div class="pd-line">📏 ${fmtDist(p.d)} à frente · ~${fmtDur(p.sec)}</div>`);
  else if (p.along != null) lines.push(`<div class="pd-line">📏 km ${Math.round(p.along / 1000)} da rota${trip ? ` (de ${Math.round(trip.distance / 1000)} km)` : ''}</div>`);
  if (p.offset != null) lines.push(`<div class="pd-line">↔ ${p.offset} m da pista</div>`);
  lines.push(`<div class="pd-line">🕘 ${p.h24 ? '<span class="tag h24">Aberto 24h</span>' : p.hours ? esc(p.hours) : 'Horário não informado no mapa'}</div>`);
  if (p.phone) lines.push(`<div class="pd-line">📞 ${esc(p.phone)}</div>`);
  if (p.cat === 'toll') lines.push(`<div class="pd-line">💰 ${p.price ? 'R$ ' + p.price.toFixed(2).replace('.', ',') : 'preço não informado no mapa'}${p.freeFlow ? ' · free-flow (sem cabine)' : ''}</div>`);
  $('#pdBody').innerHTML = lines.join('');
  $('#pdGmaps').href = `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lon}`;
  $('#pdCall').hidden = !p.phone;
  if (p.phone) $('#pdCall').href = 'tel:' + p.phone.replace(/[^\d+]/g, '');
  $('#poiModal').hidden = false;
}
$('#pdClose').onclick = () => { $('#poiModal').hidden = true; };
$('#poiModal').onclick = (e) => { if (e.target.id === 'poiModal') $('#poiModal').hidden = true; };
$('#pdMap').onclick = () => {
  $('#poiModal').hidden = true;
  if (!S.nav) {
    show('v-plan');
    $('#v-plan').scrollTop = 0;
  } else {
    S.follow = false;
    toast('Toque 🎯 para voltar a seguir o carro.', 4000);
  }
  map.setView([pdPoi.lat, pdPoi.lon], 16);
  L.popup().setLatLng([pdPoi.lat, pdPoi.lon]).setContent(`<b>${esc(pdPoi.name)}</b>`).openOn(map);
};
$('#poiStrip').onclick = (e) => {
  const el = e.target.closest('.poi[data-i]');
  if (el) openPoi(S.cardPois?.[+el.dataset.i]);
};

// ================= Exportar histórico e backup completo =================
function csvCell(v) {
  const t = String(v ?? '');
  return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

$('#btnExportDrives').onclick = async () => {
  const metas = await Places.drives();
  if (!metas.length) return toast('Nenhuma viagem no histórico ainda.');
  const rows = [['data', 'saida', 'chegada', 'viagem', 'km', 'tempo_ao_volante_min', 'vel_max_kmh', 'radares', 'paradas', 'motivos_das_paradas'].join(';')];
  for (const m of metas) {
    const d = await Places.loadDrive(m.id);
    const reasons = (d?.stops || []).map((x) => (REASON[x.reason] || REASON['']).t).join(', ');
    rows.push([
      new Date(m.start).toLocaleDateString('pt-BR'), fmtClock(new Date(m.start)), fmtClock(new Date(m.end)), m.name,
      (m.distance / 1000).toFixed(1).replace('.', ','), Math.round(m.movingSec / 60), Math.round(m.maxKmh), m.radars || 0, m.stops || 0, reasons,
    ].map(csvCell).join(';'));
  }
  // BOM para o Excel abrir os acentos certinho.
  download(`historico-viagens-${stamp()}.csv`, '﻿' + rows.join('\n'), 'text/csv');
};

// GPX de uma viagem (abre no Google Earth, Strava, etc.)
async function exportDriveGpx(id) {
  const d = await Places.loadDrive(id);
  if (!d?.track?.length) return toast('Trajeto não disponível.');
  const x = (t) => String(t).replace(/[<&>]/g, (c) => ({ '<': '&lt;', '&': '&amp;', '>': '&gt;' }[c]));
  const wpts = (d.stops || []).map((st) => `<wpt lat="${st.lat}" lon="${st.lon}"><time>${new Date(st.start).toISOString()}</time><name>${x((REASON[st.reason] || REASON['']).t)}</name></wpt>`).join('\n');
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="${x(S.settings.appName)}" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${x(d.name)}</name><time>${new Date(d.start).toISOString()}</time></metadata>
${wpts}
<trk><name>${x(d.name)}</name><trkseg>
${d.track.map(([lat, lon]) => `<trkpt lat="${lat}" lon="${lon}"/>`).join('\n')}
</trkseg></trk>
</gpx>`;
  download(`viagem-${new Date(d.start).toISOString().slice(0, 10)}.gpx`, gpx, 'application/gpx+xml');
}

const BACKUP_KEYS = ['settings', 'radars', 'places', 'recents', 'drives', 'cities', 'cityQueue', 'trips', 'routePrefs', 'tollPrices', 'tollPay', 'carImage'];
async function collectBackup() {
  const data = {};
  for (const k of BACKUP_KEYS) data[k] = await kv.get(k);
  for (const t of data.trips || []) data['trip:' + t.id] = await kv.get('trip:' + t.id);
  for (const d of data.drives || []) data['drive:' + d.id] = await kv.get('drive:' + d.id);
  return { app: 'seu-caminho-seguro', kind: 'backup', version: 1, created: new Date().toISOString(), data };
}
async function restoreBackup(b) {
  if (b.kind !== 'backup' || !b.data || typeof b.data !== 'object') throw new Error('não é um backup deste app');
  // Só chaves conhecidas, com formato conferido ANTES de gravar qualquer
  // coisa: arquivo quebrado não deixa o app meio restaurado.
  const LISTAS = ['radars', 'places', 'recents', 'drives', 'cities', 'cityQueue', 'trips', 'routePrefs'];
  const entradas = Object.entries(b.data).filter(([k]) =>
    BACKUP_KEYS.includes(k) || /^trip:.+/.test(k) || /^drive:.+/.test(k));
  for (const [k, v] of entradas) {
    if (v == null) continue;
    if (LISTAS.includes(k) && !Array.isArray(v)) throw new Error(`backup com "${k}" em formato errado`);
    if (k === 'settings' && (typeof v !== 'object' || Array.isArray(v))) throw new Error('backup com ajustes em formato errado');
  }
  if (!confirm(`Trazer os dados de ${new Date(b.created).toLocaleString('pt-BR')}? Os dados atuais deste aparelho serão substituídos.`)) return false;
  // Substitui de verdade: o que não veio no backup some (como o aviso promete).
  for (const k of BACKUP_KEYS) {
    if (b.data[k] != null) await kv.set(k, b.data[k]);
    else await kv.del(k);
  }
  for (const [k, v] of entradas) {
    if ((k.startsWith('trip:') || k.startsWith('drive:')) && v != null) await kv.set(k, v);
  }
  toast('✅ Dados restaurados. Reabrindo…', 2500);
  setTimeout(() => location.reload(), 1500);
  return true;
}
$('#btnBackup').onclick = async () => {
  download(`backup-caminho-seguro-${stamp()}.json`, JSON.stringify(await collectBackup()), 'application/json');
  toast('💾 Backup salvo. Guarde o arquivo (ex.: no iCloud Drive / Google Drive).', 6000);
};
$('#restoreFile').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    await restoreBackup(JSON.parse(await file.text()));
  } catch (err) {
    toast('⚠ Arquivo inválido: ' + err.message);
  }
};

// ---------- Passar meus dados (Safari → ícone da Tela de Início, ou outro celular) ----------
// Um código de texto (compactado) para copiar e colar, como no jogo do Kravenox.
const CODE_PREFIX = 'CAMINHO1:';
async function toCode(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let out = bytes, tag = 'J';
  if (typeof CompressionStream !== 'undefined') {
    out = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    tag = 'G';
  }
  let bin = '';
  for (let i = 0; i < out.length; i += 0x8000) bin += String.fromCharCode(...out.subarray(i, i + 0x8000));
  return CODE_PREFIX + tag + btoa(bin);
}
async function fromCode(code) {
  const t = code.trim().replace(/\s+/g, '');
  if (!t.startsWith(CODE_PREFIX)) throw new Error('não é um código do Seu Caminho Seguro');
  const tag = t[CODE_PREFIX.length];
  const bin = atob(t.slice(CODE_PREFIX.length + 1));
  let bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  if (tag === 'G') bytes = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  return JSON.parse(new TextDecoder().decode(bytes));
}
$('#btnCopyData').onclick = async () => {
  try {
    const code = await toCode(await collectBackup());
    await navigator.clipboard.writeText(code);
    toast(`📋 Dados copiados (${Math.round(code.length / 1024)} KB). Abra o app pelo ícone (ou no outro celular) › Ajustes › Colar meus dados. Pode mandar pelo WhatsApp também.`, 9000);
  } catch (err) {
    // Sem permissão de copiar: mostra o código para copiar à mão.
    const box = $('#pasteBox');
    box.hidden = false;
    box.value = await toCode(await collectBackup());
    box.select();
    toast('Selecione o código abaixo e copie.', 5000);
  }
};
$('#btnPasteData').onclick = async () => {
  const box = $('#pasteBox');
  let code = box.hidden ? '' : box.value;
  if (!code) {
    try { code = await navigator.clipboard.readText(); } catch { /* sem permissão */ }
  }
  if (!code || !code.includes(CODE_PREFIX)) {
    box.hidden = false;
    box.value = '';
    box.focus();
    toast('Cole o código no campo abaixo e toque em “Colar meus dados” de novo.', 6000);
    return;
  }
  try {
    await restoreBackup(await fromCode(code.slice(code.indexOf(CODE_PREFIX))));
  } catch (err) {
    toast('⚠ Código inválido: ' + err.message, 6000);
  }
};

// ---------- Funciona sem internet? ----------
const standalone = () => window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
async function checkOffline() {
  const el = $('#offlineStatus');
  if (!('serviceWorker' in navigator) || !('caches' in window)) return;
  // Marca só vale se for DESTA versão (a antiga não prova a nova guardada).
  const cacheAtual = await caches.open('app-' + APP_VERSION).catch(() => null);
  const marca = cacheAtual ? await cacheAtual.match('__pronto__').catch(() => null) : null;
  const ready = marca && (await marca.text().catch(() => '')) === APP_VERSION;
  el.hidden = false;
  el.textContent = ready ? '✓ pronto para usar sem internet' : '⏳ guardando o app no celular…';
  el.classList.toggle('ok', !!ready);
  if (!ready) setTimeout(checkOffline, 2000);
}
function showInstallCard() {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  $('#installCard').hidden = !ios || standalone() || !!S.settings.installSeen;
  if (!$('#installCard').hidden) $('#tipCard').hidden = true; // um cartão por vez: instalar primeiro
}
$('#installNo').onclick = async () => { S.settings.installSeen = true; await saveSettings(S.settings); $('#installCard').hidden = true; };

// ================= Sugestões enquanto digita =================
const fmtKm = (k) => (k == null ? '' : k < 10 ? `${k.toFixed(1).replace('.', ',')} km` : `${Math.round(k)} km`);
function attachSuggest(inputSel, onPick) {
  const inp = $(inputSel);
  const box = document.createElement('ul');
  box.className = 'list suggest';
  box.hidden = true;
  (inp.closest('.row') || inp).after(box);
  let timer = null, seq = 0;
  inp.addEventListener('focus', () => {
    // Sobe o campo para o teclado não cobrir as sugestões.
    setTimeout(() => inp.scrollIntoView({ block: 'start', behavior: 'smooth' }), 250);
    if (box.childElementCount && inp.value.trim().length >= 3) box.hidden = false;
  });
  inp.addEventListener('blur', () => setTimeout(() => { box.hidden = true; }, 300));
  inp.addEventListener('input', () => {
    clearTimeout(timer);
    const t = inp.value.trim();
    if (t.length < 3 || /^-?\d+[.,]\d+/.test(t) || /^https?:/i.test(t)) { box.hidden = true; return; }
    timer = setTimeout(async () => {
      const my = ++seq;
      box.hidden = false;
      box.innerHTML = '<li class="sub">🔎 procurando perto de você…</li>';
      let shown = [];
      const render = (list0, done) => {
        if (my !== seq || inp.value.trim() !== t) return;
        // Enquanto ainda procura na sua região, não mostra os muito longe (>80 km),
        // a não ser os famosos (a cidade, o santuário).
        const list = done ? list0 : list0.filter((r) => r.fame || r.km == null || r.km <= 80);
        if (!list.length) {
          box.innerHTML = done ? '<li class="sub">Nenhuma sugestão — continue digitando, ou toque no botão para uma busca completa.</li>' : '<li class="sub">🔎 procurando perto de você…</li>';
          return;
        }
        shown = list;
        // Sobe o campo para o topo: as sugestões ficam acima do teclado.
        inp.scrollIntoView({ block: 'start', behavior: 'smooth' });
        box.innerHTML = list.map((r, i) => {
          const [name, ...rest] = r.label.split(',');
          const pin = r.cls === 'city' ? '🏙️' : r.cls === 'landmark' ? '⭐' : r.cls === 'street' ? '🛣️' : '📍';
          // De carro (quando já calculou) ou "~" = em linha reta, enquanto calcula.
          const km = r.road ? `${fmtKm(r.road.km)}<small>${fmtDur(r.road.sec)}</small>` : r.km != null ? `<span title="em linha reta">~${fmtKm(r.km)}</span>` : '';
          return `<li data-i="${i}"><span class="pin">${pin}</span><div class="grow"><div class="title">${esc(name)}</div><div class="sub">${esc(rest.join(',').trim())}</div></div><span class="km">${km}</span></li>`;
        }).join('') + (done ? '' : '<li class="sub">🔎 procurando mais…</li>');
        for (const li of box.querySelectorAll('li[data-i]')) {
          li.onclick = () => {
            box.hidden = true;
            seq++;
            onPick(shown[+li.dataset.i]);
          };
        }
      };
      let list = [];
      try { list = await suggestPlaces(t, S.here, (l) => render(l, false)); } catch { /* sem internet */ }
      render(list, true);
      // Troca a distância em linha reta pela de carro (e o tempo).
      if (S.here && list.length && !S.settings.walkTest) {
        try {
          const road = await roadDistances(S.here, list);
          list.forEach((r, i) => { if (road[i]) r.road = road[i]; });
          render(list, true);
        } catch { /* sem internet: fica a linha reta (~) */ }
      }
    }, 450);
  });
}

// Enquanto digita no painel da rota, ele sobe para a tela toda.
$('#v-plan').addEventListener('focusin', (e) => { if (e.target.matches('input')) $('#v-plan').classList.add('expanded'); });
$('#v-plan').addEventListener('focusout', () => setTimeout(() => {
  if (!$('#v-plan').contains(document.activeElement) || !document.activeElement.matches('input')) $('#v-plan').classList.remove('expanded');
}, 350));

// Começou a digitar outro destino: a barra da rota anterior sai da frente.
$('#to').addEventListener('input', () => { if (!S.nav) { showRouteBar(null); clearAlts(); } });

// Destino: tocou na sugestão, já traça a rota (como no Waze).
attachSuggest('#to', (r) => {
  const text = r.label.split(',')[0].trim();
  S.presets.set(text, { lat: r.lat, lon: r.lon, label: r.label });
  $('#to').value = text;
  $('#to').blur();
  $('#btnRoute').click();
});
attachSuggest('#from', (r) => {
  const text = r.label.split(',')[0].trim();
  S.presets.set(text, { lat: r.lat, lon: r.lon, label: r.label });
  setFrom(text);
});
attachSuggest('#tpTo', (r) => {
  const text = r.label.split(',')[0].trim();
  S.presets.set(text, { lat: r.lat, lon: r.lon, label: r.label });
  $('#tpTo').value = text;
});
attachSuggest('#pmAddr', (r) => {
  Object.assign(pm, { lat: r.lat, lon: r.lon, label: r.label });
  $('#pmAddr').value = r.label.split(',')[0];
  $('#pmResults').innerHTML = '';
  $('#pmNotExact').hidden = true;
  pmChosen();
  toast('Dica: toque em “🎯 Ajustar o ponto exato” para marcar a porta certinha.', 4000);
});

// ================= Mapa noturno =================
function applyNight() {
  const h = new Date().getHours();
  const mode = S.settings.nightMap;
  document.body.classList.toggle('night', mode === 'on' || (mode === 'auto' && (h >= 18 || h < 6)));
}
setInterval(() => { if (S.settings) applyNight(); }, 5 * 60000);

$('#btnShowIntro').onclick = () => show('v-intro');

// ================= Retomar viagem interrompida =================
async function checkResume() {
  const a = await Places.active.get();
  if (!a || Date.now() - a.updated > 12 * 3600000) {
    if (a) Places.active.clear();
    return;
  }
  $('#resumeText').innerHTML = `<b>Viagem em andamento:</b> ${esc(a.name)}<br><small>O app foi fechado durante a navegação.</small>`;
  $('#resumeBox').hidden = false;
  $('#btnResume').onclick = async () => {
    Voice.unlock();
    $('#resumeBox').hidden = true;
    const trip = a.tripId ? await loadTrip(a.tripId) : null;
    if (a.tripId && !trip) return toast('A viagem salva não existe mais.');
    S.trip = trip;
    startDrive(trip, false, a);
  };
  $('#btnResumeDrop').onclick = async () => {
    $('#resumeBox').hidden = true;
    await Places.active.clear();
  };
}

// ================= Escolha de voz =================
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function renderVoices() {
  const list = Voice.voices();
  const sel = $('#sVoiceName');
  sel.innerHTML = list.length
    ? list.map((v) => `<option value="${esc(v.name)}">${esc(v.name)}${Voice.isBR(v) ? ' (Brasil)' : /pt[-_]pt/i.test(v.lang) ? ' (Portugal)' : ` (${esc(v.lang)})`}</option>`).join('')
    : '<option value="">Voz padrão do aparelho</option>';
  if (S.settings.voiceName && list.some((v) => v.name === S.settings.voiceName)) sel.value = S.settings.voiceName;
  else if (list.find(Voice.isBR)) sel.value = list.find(Voice.isBR).name;
  $('#voiceTip').innerHTML = isIOS
    ? 'Quer uma voz mais nítida? No iPhone: <b>Ajustes › Acessibilidade › Conteúdo Falado › Vozes › Português (Brasil)</b> e baixe uma voz <b>“Aprimorada”</b> ou <b>“Premium”</b>. Depois feche e abra o app e escolha aqui.'
    : 'Mais vozes: Configurações do Android › Acessibilidade (ou Idioma) › Conversão de texto em voz › Mecanismo do Google › Instalar dados de voz › Português (Brasil).';
}
if ('speechSynthesis' in window) speechSynthesis.addEventListener?.('voiceschanged', () => { if (!$('#v-settings').hidden) renderVoices(); });
$('#sVoiceRate').oninput = () => { $('#sRateVal').textContent = `${Number($('#sVoiceRate').value).toFixed(2).replace('.', ',')}×`; };
$('#btnTestVoice').onclick = () => {
  Voice.unlock();
  // Testa com a voz e a velocidade escolhidas, mesmo antes de salvar.
  Voice.configure({ ...S.settings, voiceName: $('#sVoiceName').value, voiceRate: parseFloat($('#sVoiceRate').value) });
  Voice.beep({ times: 2, force: true });
  Voice.speak('Radar em 500 metros, limite 80. Atenção: o limite cai para 60 em 700 metros.', { urgent: true, force: true });
  setTimeout(() => Voice.configure(S.settings), 500);
};

// Dica única para quem é novo: dá pra trocar o ícone do carro e a música.
function showPersonalizeTip() {
  $('#tipCard').hidden = !!S.settings.tipPersonalizeSeen;
}
async function tipDone() {
  S.settings.tipPersonalizeSeen = true;
  await saveSettings(S.settings);
  $('#tipCard').hidden = true;
}
$('#tipGo').onclick = async () => {
  await tipDone();
  $('#tabs button[data-view="v-settings"]').click();
  setTimeout(() => $('#carIcons').scrollIntoView({ behavior: 'smooth', block: 'center' }), 300);
};
$('#tipNo').onclick = tipDone;

// ================= Início =================
async function init() {
  // Service worker primeiro e independente: mesmo se algo falhar na
  // abertura, o offline/atualização continuam registrados.
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').then((reg) => {
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && !S.nav) reg.update().catch(() => {});
      });
    }).catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) toast('✨ Nova versão instalada. Feche e abra o app para usar (fora de uma viagem).', 10000);
    });
  }
  try {
    await initApp();
  } catch (e) {
    console.error(e);
    if (!S.settings) S.settings = { ...{}, alertDist: [1000, 500, 200] };
    toast('⚠ Algo falhou ao abrir (' + (e.message || e) + '). Seus dados continuam guardados; feche e abra o app de novo.', 12000);
  }
}

async function initApp() {
  S.settings = await getSettings();
  // Quem já usava o app antes desta versão (o dono) continua com o Kravenox e
  // o Nat King Cole; quem instala agora começa neutro e personaliza.
  const raw = await kv.get('settings');
  if (raw && !raw.v34) {
    if (raw.carIcon === undefined) S.settings.carIcon = 'kravenox';
    if (raw.trackQuery === undefined) S.settings.trackQuery = 'Nat King Cole';
    S.settings.tipPersonalizeSeen = true;
    S.settings.v34 = true;
    await saveSettings(S.settings);
  }
  // Modo a pé esquecido ligado (ex.: caminhada de ontem): volta para carro.
  if (S.settings.walkTest && Date.now() - (S.settings.walkSince || 0) > 12 * 3600000) {
    S.settings.walkTest = false;
    await saveSettings(S.settings);
    setTimeout(() => toast('🚗 Voltei para o modo carro (o modo a pé estava ligado desde a última caminhada).', 6000), 1500);
  }
  // Rascunho da rota: o que você digitou volta se o app fechar no meio.
  if (S.settings.routeDraft) {
    if (!$('#from').value) $('#from').value = S.settings.routeDraft.from || '';
    if (!$('#to').value) $('#to').value = S.settings.routeDraft.to || '';
  }
  let draftTimer = null;
  for (const sel of ['#from', '#to']) {
    $(sel).addEventListener('input', () => {
      clearTimeout(draftTimer);
      draftTimer = setTimeout(() => {
        S.settings.routeDraft = { from: $('#from').value, to: $('#to').value };
        saveSettings(S.settings).catch(() => {});
      }, 800);
    });
  }
  showPersonalizeTip();
  showInstallCard();
  checkOffline();
  resumeShare();
  // Pede ao celular para não apagar os dados do app (radares, viagens…).
  navigator.storage?.persist?.().catch(() => {});
  setSearchKey(S.settings.tomtomKey || CONFIG.tomtomKey);
  useTileKey(S.settings.tomtomKey || CONFIG.tomtomKey);
  Voice.configure(S.settings);
  applyName();
  greet();
  await Music.load();
  const spAuth = await Spotify.init(S.settings.spotifyClientId || CONFIG.spotifyClientId);
  applyNight();
  drawRadars();
  drawPlaces();
  renderSavedTrips();
  checkResume();
  Cities.process();
  if (spAuth) {
    // Voltou da tela de autorização do Spotify.
    show('v-music');
    toast(spAuth.ok ? '🟢 Spotify conectado! Escolha a trilha ou toque ▶.' : '⚠ Spotify: ' + spAuth.error, 7000);
  } else if (await joinFromLink()) {
    // Abriu pelo convite do amigo: vai direto para o cartão do grupo.
  } else {
    show('v-intro');
    // Tenta tocar a trilha na abertura (alguns navegadores só permitem após um toque).
    if (S.settings.introMusic && useSpotify()) {
      spStart({ quiet: true });
    } else if (S.settings.introMusic && Music.tracks().length) {
      const ok = await Music.play();
      if (!ok) document.addEventListener('pointerdown', (e) => {
        if (e.target.closest('#btnIntroMusic')) return;
        if (!Music.state().playing && !$('#v-intro').hidden) Music.play();
      }, { once: true });
    }
  }
}

init();

// Para testes no console.
window.__app = { S, map, get mascot() { return mascot; } };
