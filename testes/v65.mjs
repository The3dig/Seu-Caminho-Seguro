// Testes da v65 — tudo de uma vez, dados simulados.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPlan, melhorHoraSaida } from '../js/planner.js';
import { valeEsperar } from '../js/share.js';
import { escolheCidade } from '../js/search.js';
import { tituloConfere } from '../js/guide.js';
import { Nav } from '../js/nav.js';

test('roteiro usa a velocidade de cada perna, não a média única', () => {
  // Perna 1: 100 km em 1 h (rodovia). Perna 2: 100 km em 4 h (serra/cidade).
  const t = { distance: 200000, duration: 18000,
    legs: [{ distance: 100000, duration: 3600 }, { distance: 100000, duration: 14400 }], pois: [] };
  const plano = buildPlan(t, [{ label: 'Meio', overnight: false, minutes: 30 }], { breakEveryMin: 600 },
    new Date('2026-12-25T08:00:00'));
  const parada = plano.days[0].items.find((i) => i.type === 'city');
  assert.ok(parada, 'parada no roteiro');
  const hora = new Date(parada.time).getHours();
  assert.equal(hora, 9, `chega na parada às 9h (perna rápida), não pela média: ${parada.time}`);
});

test('parada com tempo próprio (vários lugares no mesmo dia)', () => {
  const t = { distance: 300000, duration: 10800,
    legs: [{ distance: 100000, duration: 3600 }, { distance: 100000, duration: 3600 }, { distance: 100000, duration: 3600 }], pois: [] };
  const plano = buildPlan(t, [
    { label: 'Lugar A', overnight: false, minutes: 120 },
    { label: 'Lugar B', overnight: false, minutes: 45 },
  ], { breakEveryMin: 600 }, new Date('2026-12-25T08:00:00'));
  const fim = new Date(plano.days[0].end.time);
  // 3 h dirigindo + 2 h + 45 min = chega 13:45
  assert.equal(fim.getHours(), 13);
  assert.equal(fim.getMinutes(), 45);
});

test('melhor hora para sair chegando até o horário querido', () => {
  const r = melhorHoraSaida({ durationSec: 4 * 3600, chegarAte: new Date('2026-12-26T12:00:00') });
  assert.ok(r.sair < new Date('2026-12-26T12:00:00'));
  assert.ok(r.sair >= new Date('2026-12-26T06:30:00'), `sair=${r.sair}`);
  const longa = melhorHoraSaida({ durationSec: 20 * 3600, chegarAte: new Date('2026-12-28T18:00:00'), maxDriveH: 8 });
  assert.ok(longa.dias >= 3, `dias=${longa.dias}`);
});

test('vale esperar o amigo?', () => {
  assert.match(valeEsperar(3600, 3900), /vale esperar/i);
  assert.match(valeEsperar(3600, 7200), /não vale|segue/i);
  assert.match(valeEsperar(7200, 3600), /atrás|espera você/i);
});

test('cidade homônima: escolhe a perto de você', () => {
  const cands = [
    { lat: -22.85, lon: -45.23, name: 'Aparecida', uf: 'SP' },
    { lat: -16.82, lon: -49.25, name: 'Aparecida de Goiânia', uf: 'GO' },
  ];
  const perto = escolheCidade(cands, { lat: -16.68, lon: -49.25 });
  assert.equal(perto.uf, 'GO');
});

test('comida típica não pega cidade homônima', () => {
  assert.equal(tituloConfere('Aparecida de Goiânia', 'Aparecida'), false);
  assert.equal(tituloConfere('Aparecida', 'Aparecida'), true);
  assert.equal(tituloConfere('Caraguatatuba', 'Caraguatatuba'), true);
});

test('congestionamento não conta como descanso', () => {
  const ui = { render() {}, askConfirm() {}, toast() {} };
  const settings = { alertDist: [1000, 500, 200], fatigueMin: 120, fuelGapKm: 60, insistent: true };
  const nav = new Nav({ trip: null, radars: [], settings, ui });
  nav.movingSec = 3600;
  nav.drove = true;
  for (let i = 0; i < 70; i++) nav.trackFatigue(5, 10); // ~12 min a 5 km/h
  assert.equal(nav.movingSec, 3600, 'trânsito lento não zera o cansaço');
});
