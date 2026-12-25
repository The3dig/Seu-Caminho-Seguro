// Testes do Seu Caminho Seguro (dados simulados).
// Rodar: node --test testes/testes.mjs
// A prova de verdade continua sendo no iPhone do Rone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { parseImport, exportCSV } from '../js/radars.js';

const raiz = new URL('..', import.meta.url).pathname;

test('versão do app e do service worker sobem juntas', () => {
  const app = readFileSync(raiz + 'js/app.js', 'utf8');
  const sw = readFileSync(raiz + 'sw.js', 'utf8');
  const vApp = app.match(/APP_VERSION = '(v\d+)'/)?.[1];
  const vSw = sw.match(/const VERSION = '(v\d+)'/)?.[1];
  assert.ok(vApp, 'APP_VERSION não encontrada');
  assert.equal(vApp, vSw);
});

test('arquivos guardados para uso offline existem no repositório', () => {
  const sw = readFileSync(raiz + 'sw.js', 'utf8');
  const shell = sw.match(/const SHELL = \[([\s\S]*?)\];/)?.[1] || '';
  const arquivos = [...shell.matchAll(/'([^']+\.(?:html|css|js|webmanifest|svg|png))'/g)].map((m) => m[1]);
  assert.ok(arquivos.length > 20, 'lista offline curta demais');
  for (const a of arquivos) assert.ok(existsSync(raiz + a), `falta ${a}`);
});

test('service worker guarda o offline um por um (um arquivo falhar não derruba tudo)', () => {
  const sw = readFileSync(raiz + 'sw.js', 'utf8');
  assert.ok(!sw.includes('c.addAll(SHELL)'), 'addAll é tudo-ou-nada');
  assert.ok(sw.includes('allSettled'), 'esperava guardar arquivo por arquivo');
});

test('CSV exportado volta igual: tipo (lombada/buraco) e nota não se perdem', () => {
  const lista = [
    { lat: -23.62, lon: -45.4, limit: 60, heading: 90, confirmations: 2, denials: 0, source: 'meu', note: 'perto do posto, saída 12' },
    { lat: -23.63, lon: -45.41, limit: null, heading: null, confirmations: 1, denials: 0, source: 'meu', kind: 'lombada', note: '' },
    { lat: -23.64, lon: -45.42, limit: null, heading: null, confirmations: 1, denials: 1, source: 'meu', kind: 'buraco', note: 'faixa da direita' },
  ];
  const volta = parseImport(exportCSV(lista), 'radares.csv');
  assert.equal(volta.length, 3);
  assert.equal(volta[0].kind ?? null, null);
  assert.equal(volta[0].limit, 60);
  assert.equal(volta[0].note, 'perto do posto, saída 12');
  assert.equal(volta[1].kind, 'lombada');
  assert.equal(volta[2].kind, 'buraco');
});

test('CSV antigo do app (sem tipo/nota) continua importando', () => {
  const antigo = 'lat,lon,limite,sentido,confirmacoes,negacoes,origem\n-23.62,-45.4,60,90,2,0,meu';
  const volta = parseImport(antigo, 'radares.csv');
  assert.equal(volta.length, 1);
  assert.equal(volta[0].limit, 60);
  assert.equal(volta[0].heading, 90);
});

test('iGO (X,Y,TYPE,SPEED,DIRTYPE,DIRECTION) importa com limite e sentido', () => {
  const igo = 'X,Y,TYPE,SPEED,DIRTYPE,DIRECTION\n-45.4,-23.62,1,80,1,180\n-45.5,-23.7,5,60,0,0';
  const volta = parseImport(igo, 'maparadar.txt');
  assert.equal(volta.length, 2);
  assert.equal(volta[0].limit, 80);
  assert.equal(volta[0].heading, 180);
  assert.equal(volta[1].heading ?? null, null); // DIRTYPE 0 = todos os sentidos
});

test('JSON/GPX/KML passam pela mesma conferência de coordenadas do Brasil', () => {
  const json = JSON.stringify({ radars: [
    { lat: -23.62, lon: -45.4, limit: 60 },
    { lat: 48.85, lon: 2.35, limit: 50 }, // Paris: fora
    { lat: 'x', lon: -45.4 },
  ] });
  assert.equal(parseImport(json, 'backup.json').length, 1);

  const gpx = `<?xml version="1.0"?><gpx><wpt lat="-23.62" lon="-45.4"><name>Radar 60 km/h</name></wpt>` +
    `<wpt lat="48.85" lon="2.35"><name>Paris</name></wpt></gpx>`;
  const doGpx = parseImport(gpx, 'radares.gpx');
  assert.equal(doGpx.length, 1);
  assert.equal(doGpx[0].limit, 60);

  const kml = `<?xml version="1.0"?><kml><Placemark><name>Radar 80</name>` +
    `<Point><coordinates>-45.4,-23.62,0</coordinates></Point></Placemark></kml>`;
  const doKml = parseImport(kml, 'radares.kml');
  assert.equal(doKml.length, 1);
  assert.equal(doKml[0].lat, -23.62);
});
