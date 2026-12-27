const CACHE = "warikan-cloud-v50";
const FILES = ["./", "./index.html", "./manifest.json", "./icon-192.png", "./icon-512.png", "./tokens.css", "./ui.jsx", "./trip_import.jsx", "./app.jsx"];

// キャッシュしてよい外部配信元（ライブラリのみ）
const CDN_HOSTS = ["www.gstatic.com", "cdnjs.cloudflare.com"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)));
  self.skipWaiting();
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener("fetch", e => {
  if(e.request.method !== "GET") return;
  const url = new URL(e.request.url);

  if(url.origin === self.location.origin){
    // 自サイト：まずネットワーク（更新を反映）、ダメならキャッシュ
    e.respondWith(
      fetch(e.request).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      }).catch(() => caches.match(e.request).then(hit => hit || caches.match("./index.html")))
    );
  } else if(CDN_HOSTS.includes(url.hostname)){
    // CDNのライブラリ：キャッシュ優先（URLにバージョンが含まれる）
    e.respondWith(
      caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      }))
    );
  }
  // それ以外（Firebase Auth・Firestoreなど）はキャッシュせず、通常どおり通信する
});
