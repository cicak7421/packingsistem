// Service worker: HANYA untuk notifikasi deadline To-Do List. Tidak menyimpan cache halaman apa pun.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch (err) { /* pakai teks bawaan */ }
  e.waitUntil(self.registration.showNotification(d.title || 'To-Do List', {
    body: d.body || 'Ada tugas yang mendekati deadline.', tag: d.tag || 'todo-deadline', renotify: true, requireInteraction: true, lang: 'id',
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL('/dashboard.html?tab=jadwal', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((c) => c.url === url);
    return open ? open.focus() : self.clients.openWindow(url);
  }));
});
