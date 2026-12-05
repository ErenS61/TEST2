// =====================================================================
//  Service worker — Prix Carburants
//
//  Stratégie : RÉSEAU D'ABORD pour les fichiers de l'appli.
//   - En ligne : on récupère toujours la dernière version du site
//     (cache HTTP contourné), donc une mise à jour est visible tout de
//     suite dans la PWA, sans avoir à vider le cache.
//   - Hors ligne : on retombe sur la dernière copie enregistrée.
//
//  Les requêtes vers d'autres domaines (API de l'État, tuiles de la carte,
//  Font Awesome, Leaflet…) ne sont pas interceptées.
//
//  CACHE_VERSION : changer cette valeur n'est pas obligatoire pour que les
//  mises à jour apparaissent. Elle sert surtout à repartir d'un cache
//  propre (les anciens caches "prix-carburants-*" sont supprimés).
// =====================================================================

const CACHE_VERSION = "v2";
const CACHE_PREFIX = "prix-carburants-";
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

// Fichiers mis en cache dès l'installation (pour un premier usage hors ligne)
const PRECACHE_FILES = [
  "./",
  "index.html",
  "styles.css",
  "script.js",
  "stations.js",
  "services.js",
  "manifest.json",
  "chart.umd.min.js" // bibliothèque des graphiques d'historique
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // Un fichier introuvable ne doit pas faire échouer toute l'installation
      await Promise.all(
        PRECACHE_FILES.map(async (file) => {
          try {
            const response = await fetch(new Request(file, { cache: "reload" }));
            if (response.ok) await cache.put(cacheKey(new URL(file, self.registration.scope)), response);
          } catch (e) {
            // ignoré
          }
        })
      );
      // La nouvelle version prend le relais sans attendre la fermeture des onglets
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // Supprime uniquement les anciennes versions de CE service worker
      // (les caches d'autres applications du même domaine ne sont pas touchés)
      const names = await caches.keys();
      await Promise.all(
        names.filter((n) => n.startsWith(CACHE_PREFIX) && n !== CACHE_NAME).map((n) => caches.delete(n))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // API, tuiles, CDN : on laisse le navigateur faire

  event.respondWith(networkFirst(request, url));
});

// Clé de cache sans paramètres (stations.js?v=123 et stations.js = même entrée)
function cacheKey(url) {
  return new Request(url.origin + url.pathname);
}

async function networkFirst(request, url) {
  const cache = await caches.open(CACHE_NAME);
  const key = cacheKey(url);

  try {
    // cache: "no-cache" => le navigateur revalide auprès du serveur (GitHub Pages
    // garde sinon les fichiers 10 minutes dans son cache HTTP)
    const response = await fetch(request, { cache: "no-cache" });
    if (response && response.status === 200) {
      cache.put(key, response.clone());
    }
    return response;
  } catch (error) {
    // Hors ligne
    const cached = await cache.match(key);
    if (cached) return cached;

    if (request.mode === "navigate") {
      const home = await cache.match(cacheKey(new URL("index.html", self.registration.scope)));
      if (home) return home;
    }
    return Response.error();
  }
}