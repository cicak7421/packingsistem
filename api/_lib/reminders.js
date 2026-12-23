// Pengingat deadline To-Do List. Dijalankan scripts/cron.js tiap menit (runReminders); popup di dalam
// website memakai daftar yang sama lewat GET /api/jadwal/reminders (dueFor).
//
// Aturan: tugas di tahap Penugasan / Pengerjaan yang deadline-nya kurang dari 24 jam lagi, atau sudah lewat,
// diingatkan tiap 2 jam sampai masuk Pengecekan / Selesai. Notifikasi dikirim jam 07.00-21.00 WIB saja.
const supabase = require('./supabase');

const HOUR = 3600e3;
const NEAR_MS = 24 * HOUR;
const EVERY_MS = 2 * HOUR;
const FROM_HOUR_WIB = 7;
const TO_HOUR_WIB = 21;

function span(ms) {
  const m = Math.max(1, Math.round(Math.abs(ms) / 60000));
  if (m < 60) return `${m} menit`;
  if (m < 48 * 60) return `${Math.floor(m / 60)} jam`;
  return `${Math.floor(m / 1440)} hari`;
}
const dueText = (t, now) => { const d = Date.parse(t.deadline) - now; return d >= 0 ? `${span(d)} lagi` : `lewat ${span(d)}`; };

// Siapa yang diingatkan: yang mengerjakan, kalau akunnya bisa membuka To-Do List (admin aktif). Kalau tidak
// (CS / packing / nama tanpa akun), pengingatnya ke pembuat tugas supaya bisa menagih orangnya.
const isAdmin = (u) => !!(u && u.active !== false && u.role === 'admin');
const seesAll = (u) => isAdmin(u) && !!(u.permissions && u.permissions.todo_all === true);
function recipients(task, users) {
  const byId = (id) => users.find((u) => u.id === id);
  if (isAdmin(byId(task.orang_id))) return [task.orang_id];
  if (seesAll(byId(task.created_by))) return [task.created_by];
  return users.filter(seesAll).map((u) => u.id);
}

async function loadDue(now) {
  const [{ data: tasks, error }, { data: users, error: uErr }] = await Promise.all([
    supabase.from('admin_tasks').select('id, judul, orang, orang_id, created_by, deadline, reminded_at, status')
      .in('status', ['belum', 'proses']).lte('deadline', new Date(now + NEAR_MS).toISOString()).order('deadline').limit(1000),
    supabase.from('users').select('id, role, active, permissions').eq('role', 'admin'),
  ]);
  if (error || uErr) throw error || uErr;
  return { tasks, users };
}

async function dueFor(userId, now = Date.now()) {
  const { tasks, users } = await loadDue(now);
  return tasks.filter((t) => recipients(t, users).includes(userId))
    .map((t) => ({ id: t.id, judul: t.judul, orang: t.orang_id === userId ? '' : t.orang || 'Belum ditentukan', late: Date.parse(t.deadline) < now, text: dueText(t, now) }));
}

// ---------- Notifikasi browser (Web Push) ----------
let keys = null;
async function vapidKeys() {
  if (keys) return keys;
  const read = async () => {
    const { data, error } = await supabase.from('push_config').select('*').eq('id', 1).maybeSingle();
    if (error) throw error;
    return data;
  };
  let row = await read();
  if (!row) {
    const k = require('web-push').generateVAPIDKeys();
    await supabase.from('push_config').insert({ id: 1, public_key: k.publicKey, private_key: k.privateKey }); // kalah cepat dari proses lain = pakai punya dia
    row = await read();
    if (!row) throw new Error('Kunci notifikasi gagal dibuat');
  }
  keys = row;
  return keys;
}

async function sendTo(subs, payload) {
  const webpush = require('web-push'); // lazy: cuma dimuat saat ada yang dikirim
  const k = await vapidKeys();
  let sent = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), {
        TTL: EVERY_MS / 1000, urgency: 'high', timeout: 8000,
        vapidDetails: { subject: 'https://packingsistem.my.id', publicKey: k.public_key, privateKey: k.private_key },
      });
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await supabase.from('push_subs').delete().eq('endpoint', s.endpoint); // izin sudah dicabut
      else console.error('[reminders] gagal mengirim notifikasi:', e.statusCode || e.message);
    }
  }));
  return sent;
}

function message(tasks, userId, now) {
  const line = (t) => `${t.judul}${t.orang_id === userId ? '' : ` (${t.orang || 'belum ditentukan'})`}`;
  if (tasks.length === 1) return { title: `Deadline ${dueText(tasks[0], now)}`, body: line(tasks[0]) };
  const more = tasks.length > 4 ? `\ndan ${tasks.length - 4} lainnya` : '';
  return { title: `${tasks.length} tugas perlu diselesaikan`, body: tasks.slice(0, 4).map((t) => `${line(t)}: ${dueText(t, now)}`).join('\n') + more };
}

async function runReminders(now = Date.now()) {
  const hour = new Date(now + 7 * HOUR).getUTCHours();
  if (hour < FROM_HOUR_WIB || hour >= TO_HOUR_WIB) return { skipped: 'di luar jam pengingat' };
  const { tasks, users } = await loadDue(now);
  const ready = tasks.filter((t) => !t.reminded_at || now - Date.parse(t.reminded_at) >= EVERY_MS - 30000);
  // Kalau satu tugas seseorang waktunya diingatkan, semua tugasnya yang dekat deadline ikut dalam notifikasi yang
  // sama. Jadi jadwalnya menyatu: satu notifikasi per 2 jam, bukan satu per tugas di jam yang berbeda-beda.
  const wake = new Set(ready.flatMap((t) => recipients(t, users)));
  const due = tasks.filter((t) => recipients(t, users).some((id) => wake.has(id)));
  const inbox = new Map(); // user id -> tugas
  let claimed = 0;
  for (const t of due) {
    // Ditandai dulu baru dikirim, dengan syarat belum ditandai proses lain: tidak ada pengingat dobel.
    let q = supabase.from('admin_tasks').update({ reminded_at: new Date(now).toISOString() }).eq('id', t.id);
    q = t.reminded_at ? q.eq('reminded_at', t.reminded_at) : q.is('reminded_at', null);
    const { data, error } = await q.select('id');
    if (error || !data.length) continue;
    claimed++;
    recipients(t, users).forEach((id) => inbox.set(id, [...(inbox.get(id) || []), t]));
  }
  let sent = 0;
  if (inbox.size) {
    const { data: subs, error } = await supabase.from('push_subs').select('*').in('user_id', [...inbox.keys()]);
    if (error) throw error;
    for (const [id, list] of inbox) sent += await sendTo(subs.filter((s) => s.user_id === id), message(list, id, now));
  }
  return { tasks: claimed, sent };
}

// Alamat push selalu milik penyedia browser. Alamat lain ditolak supaya server tidak bisa disuruh menghubungi sembarang situs.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/, /(^|\.)push\.apple\.com$/];
function validSub(s) {
  try {
    const u = new URL(s.endpoint);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((r) => r.test(u.hostname)) && s.endpoint.length < 1000
      && /^[\w-]{80,100}=*$/.test(s.keys.p256dh) && /^[\w-]{20,30}=*$/.test(s.keys.auth);
  } catch (e) { return false; }
}

module.exports = { runReminders, dueFor, vapidKeys, sendTo, validSub, recipients, span };
