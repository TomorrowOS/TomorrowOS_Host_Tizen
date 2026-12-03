const CACHE_NAME = "tomorrowos-external-app-v1";

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Browser test harness only. The Tizen player stores packages with
// tizen.filesystem and does not register this worker.
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || !url.pathname.includes("/__external_app__/")) return;
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const hit = await cache.match(event.request, { ignoreSearch: true });
      if (hit) return hit;
      return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
    })
  );
});
