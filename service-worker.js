// La PWA requiere red. Retirar sólo las cachés creadas por esta aplicación.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  const names = await caches.keys();
  await Promise.all(names.filter(name => /^n134-biometricos-v\d+$/.test(name))
    .map(name => caches.delete(name)));
  await self.clients.claim();
})()));
