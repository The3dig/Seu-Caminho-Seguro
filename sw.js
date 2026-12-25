// Service worker: deixa o app funcionando sem internet.
const VERSION = 'v64';
const APP = 'app-' + VERSION;
const TILES = 'tiles';
const MAX_TILES = 20000; // inclui o mapa baixado ao longo das rotas

const SHELL = [
  './', 'index.html', 'css/style.css', 'manifest.webmanifest',
  'js/app.js', 'js/geo.js', 'js/store.js', 'js/routing.js', 'js/pois.js',
  'js/radars.js', 'js/nav.js', 'js/voice.js', 'js/music.js', 'js/spotify.js', 'js/places.js', 'js/planner.js', 'js/config.js', 'js/cities.js', 'js/search.js', 'js/mascot.js', 'js/companion.js', 'js/share.js', 'js/guide.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  ...['k_portrait', 'k_down_0', 'k_down_1', 'k_up_0', 'k_up_1', 'k_left_0', 'k_left_1', 'k_right_0', 'k_right_1',
    'k_left_w0', 'k_left_w1', 'k_left_w2', 'k_left_w3', 'k_right_w0', 'k_right_w1', 'k_right_w2', 'k_right_w3'].map((n) => `icons/kravenox/${n}.png`),
  'lib/leaflet/leaflet.css', 'lib/leaflet/leaflet.js',
];

// Sem estes o app não abre offline: TODOS os códigos e estilos (o app.js
// importa os outros módulos — faltar um é não abrir). Ícones e imagens do
// Kravenox podem faltar sem derrubar o "pronto para usar sem internet".
const ESSENCIAL = new Set(SHELL.filter((a) => /\.(html|css|js|webmanifest)$/.test(a) || a === './'));

self.addEventListener('install', (e) => {
  // Guarda o app arquivo por arquivo: um arquivo falhar (sinal fraco, um
  // ícone que sumiu) não pode derrubar a instalação offline inteira.
  // Deixa uma marca "pronto" (o app mostra "✓ pronto para usar sem
  // internet" quando ela existe) só se o essencial guardou.
  e.waitUntil(caches.open(APP).then(async (c) => {
    const resultados = await Promise.allSettled(SHELL.map((a) => c.add(a)));
    const essencialOk = SHELL.every((a, i) => !ESSENCIAL.has(a) || resultados[i].status === 'fulfilled');
    if (essencialOk) await c.put('__pronto__', new Response(VERSION));
  }).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    // Só apaga caches DESTE app (versões antigas): o domínio é dividido com
    // outros projetos do Rone, e o mapa preparado (tiles) fica.
    for (const k of await caches.keys()) {
      if (k !== APP && /^app-v\d+$/.test(k)) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

let trimAt = 0;
async function trimTiles() {
  if (Date.now() - trimAt < 30000) return; // no máximo a cada 30 s (download do caminho guarda milhares)
  trimAt = Date.now();
  const c = await caches.open(TILES);
  const keys = await c.keys();
  for (let i = 0; i < keys.length - MAX_TILES; i++) await c.delete(keys[i]);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;

  // Imagens do mapa: usa a cópia salva; se não tiver, baixa e guarda.
  if (url.hostname.endsWith('tile.openstreetmap.org') || (url.hostname === 'api.tomtom.com' && url.pathname.startsWith('/map/'))) {
    e.respondWith((async () => {
      const c = await caches.open(TILES);
      const hit = await c.match(e.request);
      if (hit) {
        // Renova a posição do tile usado: a limpeza apaga os mais antigos, e
        // o mapa da rota preparada não pode ser o primeiro a sumir.
        e.waitUntil(c.put(e.request, hit.clone()).catch(() => {}));
        return hit;
      }
      try {
        const res = await fetch(e.request);
        // "opaque" = imagem pedida sem CORS: também serve para mostrar offline.
        // waitUntil: o navegador não encerra o service worker antes de gravar.
        if (res.ok || res.type === 'opaque') {
          e.waitUntil(c.put(e.request, res.clone()).then(trimTiles).catch(() => {}));
        }
        return res;
      } catch {
        return new Response('', { status: 504 });
      }
    })());
    return;
  }

  // APIs de rota/busca: sempre online (dados ficam salvos no IndexedDB).
  if (/nominatim|router\.project-osrm|routing\.openstreetmap|overpass|spotify|photon|tomtom|ntfy|wikipedia/.test(url.hostname)) return;

  // App: com internet pega sempre a versão mais nova (espera até 3 s);
  // sem internet ou sinal fraco, abre na hora pela cópia salva.
  e.respondWith((async () => {
    const cache = await caches.open(APP);
    // no-cache: confere com o servidor em vez de usar a cópia de até 10 min do
    // navegador (senão a versão nova demorava a chegar).
    const req = url.origin === location.origin ? fetch(url.href, { cache: 'no-cache', credentials: 'same-origin' }) : fetch(e.request);
    const net = req.then((res) => {
      if (res.ok && (url.origin === location.origin)) {
        e.waitUntil(cache.put(e.request, res.clone()).catch(() => {}));
      }
      return res;
    });
    const timeout = new Promise((r) => setTimeout(r, 3000, null));
    try {
      const res = await Promise.race([net, timeout]);
      if (res) return res;
    } catch { /* offline */ }
    const hit = await cache.match(e.request, { ignoreSearch: true });
    if (hit) { net.catch(() => {}); return hit; }
    try {
      return await net;
    } catch {
      if (e.request.mode === 'navigate') return cache.match('index.html');
      return new Response('', { status: 504 });
    }
  })());
});
