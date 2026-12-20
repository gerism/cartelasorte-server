// Service worker simples: permite instalar a página como app. Não guarda cache (sempre busca do servidor).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
