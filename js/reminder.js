// Pengingat deadline To-Do List, dimuat di semua halaman (khusus akun admin).
//  1. Popup di dalam website: muncul tiap 2 jam selama ada tugas yang deadline-nya dekat / lewat.
//  2. Notifikasi browser: dikirim server (api/_lib/reminders.js), tetap masuk walau website tidak dibuka.
(function () {
  'use strict';
  const me = typeof getUser === 'function' ? getUser() : null;
  if (!me) return;
  const EVERY_MS = 2 * 3600e3;
  const CHECK_MS = 5 * 60e3;
  const KEY = 'flowmua_reminded_' + me.id;
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function currentSub() {
    if (!supported) return null;
    const reg = await navigator.serviceWorker.getRegistration('/');
    return reg ? reg.pushManager.getSubscription() : null;
  }
  async function off(tellServer) {
    const sub = await currentSub();
    if (!sub) return;
    if (tellServer) await api('/jadwal/push', { method: 'DELETE', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
    await sub.unsubscribe();
  }
  // Komputer dipakai bergantian: notifikasi milik admin sebelumnya dimatikan begitu akun lain yang masuk.
  if (me.role !== 'admin') { off(false).catch(() => {}); return; }

  const register = (sub, test) => api('/jadwal/push', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON(), test: !!test }) });
  window.todoPush = {
    // 'unsupported' | 'denied' | 'on' | 'off'
    async state() {
      if (!supported) return 'unsupported';
      if (Notification.permission === 'denied') return 'denied';
      return Notification.permission === 'granted' && (await currentSub()) ? 'on' : 'off';
    },
    async enable() {
      if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifikasi belum diizinkan di browser ini.');
      const { push_key: key } = await api('/jadwal/reminders?key=1');
      await navigator.serviceWorker.register('/sw.js');
      const reg = await navigator.serviceWorker.ready;
      const raw = atob((key + '==='.slice((key.length + 3) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
      const old = await reg.pushManager.getSubscription();
      if (old) await old.unsubscribe();
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)) });
      return register(sub, true);
    },
    disable: () => off(true),
  };
  window.__beforeLogout = () => off(true); // dipanggil logout() di js/api.js

  let last = 0;
  try { last = Number(localStorage.getItem(KEY)) || 0; } catch (e) { /* abaikan */ }
  function popup(items) {
    const old = document.getElementById('todoRemind');
    if (old) old.remove();
    const el = document.createElement('div');
    el.id = 'todoRemind';
    el.className = 'todo-remind';
    el.setAttribute('role', 'alertdialog');
    el.setAttribute('aria-label', 'Pengingat deadline');
    el.innerHTML = `<div class="todo-remind-head"><b>${items.length} tugas ${items.some((i) => i.late) ? 'perlu segera diselesaikan' : 'mendekati deadline'}</b><button type="button" class="modal-close" aria-label="Tutup">&times;</button></div>
      <ul>${items.slice(0, 5).map((i) => `<li><span>${esc(i.judul)}${i.orang ? ` <small>${esc(i.orang)}</small>` : ''}</span><em class="${i.late ? 'is-late' : ''}">${esc(i.text)}</em></li>`).join('')}</ul>
      ${items.length > 5 ? `<p class="hint">dan ${items.length - 5} tugas lainnya</p>` : ''}
      <button type="button" class="btn">Buka To-Do List</button>`;
    el.querySelector('.modal-close').onclick = () => el.remove();
    el.querySelector('.btn').onclick = () => { el.remove(); window.flowmuaGo ? window.flowmuaGo('/dashboard.html?tab=jadwal') : (location.href = '/dashboard.html?tab=jadwal'); };
    document.body.appendChild(el);
  }
  async function check() {
    try { last = Math.max(last, Number(localStorage.getItem(KEY)) || 0); } catch (e) { /* abaikan */ } // tab lain mungkin sudah menampilkan
    if (Date.now() - last < EVERY_MS) return;
    try {
      const { items } = await api('/jadwal/reminders');
      if (!items || !items.length) return;
      last = Date.now();
      try { localStorage.setItem(KEY, String(last)); } catch (e) { /* abaikan */ }
      popup(items);
    } catch (e) { /* pengingat tidak boleh mengganggu halaman */ }
  }
  setTimeout(() => {
    check();
    visibleInterval(check, CHECK_MS);
    // Pastikan perangkat ini tercatat atas nama akun yang sedang masuk.
    if (supported && Notification.permission === 'granted') currentSub().then((s) => s && register(s)).catch(() => {});
  }, 1500);
})();
