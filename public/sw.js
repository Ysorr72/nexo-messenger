self.addEventListener('push', event => {
  let data = {}; try { data = event.data ? event.data.json() : {}; } catch {}
  event.waitUntil(self.registration.showNotification(data.title || 'NEXO', {
    body: data.body || 'Новое событие в NEXO', icon: '/icon.svg', badge: '/icon.svg',
    tag: data.tag || 'nexo-notification', renotify: true, data: { url: data.url || '/' }
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
    for (const client of clients) { if ('focus' in client) { await client.focus(); if ('navigate' in client) await client.navigate(target); return; } }
    await self.clients.openWindow(target);
  })());
});
