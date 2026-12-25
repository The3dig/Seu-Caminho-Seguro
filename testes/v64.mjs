// Testes da v64 (auditoria funda) — dados simulados.
// Rodar: node --test testes/v64.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Nav } from '../js/nav.js';
import { parseImport } from '../js/radars.js';
import { buildPlan } from '../js/planner.js';
import { tollEstimate, fetchSpeedLimits } from '../js/pois.js';
import { parseCoords } from '../js/routing.js';
import { makeLine } from '../js/geo.js';

const ui = () => ({ render() {}, askConfirm() {}, toast() {} });
const settings = { alertDist: [1000, 500, 200], fatigueMin: 120, fuelGapKm: 60, insistent: true };
// Reta de ~10 km para leste.
const pts = Array.from({ length: 101 }, (_, i) => [-23.62, -45.4 + i * 0.001]);
const trip = (extra = {}) => ({ pts, distance: 10200, duration: 600, steps: [], pois: [], ...extra });
const radarEm = (id, i, extra = {}) => ({ id, lat: -23.62, lon: -45.4 + i * 0.001, limit: 60, heading: 90, confirmations: 2, denials: 0, source: 'meu', ...extra });
const fixEm = (i, extra = {}) => ({ lat: -23.62, lon: -45.4 + i * 0.001, speed: 16, heading: 90, time: 1000000 + i * 6000, accuracy: 10, ...extra });

test('dois radares seguidos: os dois avisam em todos os limiares', () => {
  const nav = new Nav({ trip: trip(), radars: [radarEm('a', 50), radarEm('b', 53)], settings, ui: ui() });
  // anda de ~1,2 km antes do primeiro até passar os dois
  for (let i = 38; i <= 47; i++) nav.update(fixEm(i));
  // a ~600 m do segundo radar, ele já tem que ter avisado no limiar de 1000
  assert.ok([...nav.spoken.values()].filter((v) => v <= 1000).length >= 2, JSON.stringify([...nav.spoken.entries()]));
  for (let i = 48; i <= 56; i++) nav.update(fixEm(i));
  const falas = [...nav.spoken.entries()];
  assert.equal(falas.length, 2, JSON.stringify(falas));
  for (const [, limiar] of falas) assert.equal(limiar, 200);
});

test('ida e volta pela mesma estrada: radar da volta avisa na volta', () => {
  const ida = pts.slice(0, 51);
  const volta = [...ida].reverse();
  const t = trip({ pts: [...ida, ...volta.slice(1)] });
  const radarVolta = radarEm('v', 25, { heading: 270 }); // sentido oeste
  const nav = new Nav({ trip: t, radars: [radarVolta], settings, ui: ui() });
  assert.ok(nav.routeRadars.length >= 1, 'radar da volta projetado');
  const alongs = nav.routeRadars.map((x) => x.along);
  assert.ok(Math.max(...alongs) > 5100, `projeção na volta, alongs=${alongs}`);
});

test('GPS impreciso não declara fora da rota', () => {
  const nav = new Nav({ trip: trip(), radars: [], settings, ui: ui() });
  for (let i = 10; i < 16; i++) {
    // ~130 m ao norte da linha, precisão de 200 m
    nav.update(fixEm(i, { lat: -23.62 + 0.0012, accuracy: 200 }));
  }
  assert.equal(nav.offRoute, false);
});

test('passar perto do destino no começo não marca chegada', () => {
  const circular = [...pts.slice(0, 51), ...pts.slice(0, 50).reverse()];
  const nav = new Nav({ trip: trip({ pts: circular }), radars: [], settings, ui: ui() });
  nav.update(fixEm(0)); // destino final é o mesmo ponto da saída
  nav.update(fixEm(5));
  assert.equal(nav.arrived, false);
});

test('CSV brasileiro com vírgula decimal importa no lugar certo', () => {
  const csv = 'lat;lon;limite\n-23,62;-45,40;60';
  const volta = parseImport(csv, 'radares.csv');
  assert.equal(volta.length, 1);
  assert.ok(Math.abs(volta[0].lat - -23.62) < 0.001, `lat=${volta[0].lat}`);
  assert.ok(Math.abs(volta[0].lon - -45.4) < 0.001, `lon=${volta[0].lon}`);
});

test('JSON importado: limite em texto vira número e item quebrado é pulado', () => {
  const json = JSON.stringify({ radars: [
    { lat: -23.62, lon: -45.4, limit: '60', heading: '90' },
    null,
    { lat: -23.63, lon: -45.41, limit: 80 },
  ] });
  const volta = parseImport(json, 'backup.json');
  assert.equal(volta.length, 2);
  assert.equal(volta[0].limit, 60);
  assert.equal(volta[0].heading, 90);
});

test('pernoite de madrugada não perde um dia inteiro', () => {
  const t = { distance: 1000000, duration: 36000, legs: [{ distance: 1000000, duration: 36000 }], pois: [] };
  const plano = buildPlan(t, [], { maxDriveH: 8, nextDayHour: 8 }, new Date('2026-12-25T17:00:00'));
  assert.ok(plano.days.length >= 2);
  const dia2 = plano.days[1];
  const saida = new Date(dia2.start.time);
  assert.equal(saida.getDate(), 26, `dia 2 começa ${saida}`);
});

test('pedágio grátis (preço 0) não vira tarifa média; fronteira não conta 2x', () => {
  const pois = [
    { cat: 'toll', along: 1000, price: 0, name: 'Grátis' },
    { cat: 'toll', along: 5000, price: 10, name: 'Dez' },
  ];
  const est = tollEstimate(pois, 12);
  assert.equal(est.total, 10);
  const t = { distance: 200000, duration: 7200, legs: [{ distance: 200000, duration: 7200 }],
    pois: [{ cat: 'toll', along: 100000, price: 10, name: 'Fronteira' }] };
  const plano = buildPlan(t, [{ label: 'Meio', overnight: true }], {}, new Date('2026-12-25T08:00:00'));
  const somaDias = plano.days.reduce((a, d) => a + d.tollCost, 0);
  assert.equal(somaDias, plano.totals.tollCost);
});

test('coordenada sem sinal de menos é corrigida para o Brasil', () => {
  const c = parseCoords('23.62, 45.40');
  assert.ok(c && c.lat < 0 && c.lon < 0, JSON.stringify(c));
});

test('limites de velocidade: um trecho falhar não apaga os outros', async () => {
  const longa = Array.from({ length: 301 }, (_, i) => [-23.62 + (i % 2) * 0.0004, -45.4 + i * 0.001]);
  const linha = makeLine(longa.map(([lat, lon]) => ({ lat, lon })));
  let chamadas = 0;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async () => {
    chamadas++;
    if (chamadas > 1) throw new Error('caiu');
    return { ok: true, json: async () => ({ elements: [{
      id: 1, tags: { maxspeed: '60' },
      geometry: longa.slice(0, 100).map(([lat, lon]) => ({ lat, lon })),
    }] }) };
  };
  try {
    const limites = await fetchSpeedLimits(linha);
    assert.ok(Array.isArray(limites) && limites.length > 0, JSON.stringify(limites));
  } finally { globalThis.fetch = fetchOriginal; }
});
