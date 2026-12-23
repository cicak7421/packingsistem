const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');
const supabase = require('../supabase');
const { requireAuth } = require('../auth');
const reminders = require('../reminders');

// ---------- To-Do List admin ----------
// Jadwal kerja tim (umum, tidak terkait pesanan / resi). KHUSUS ADMIN, dengan dua tingkat:
//   - izin todo_all (users.permissions, diatur di Akun Tim): melihat dan mengatur semua tugas.
//   - admin lain: hanya tugas yang orang_id-nya akun dia sendiri. Tugas orang lain dijawab 404.
// Role dicek ulang ke database di setiap request (bukan dari isi token), jadi akun yang
// dicabut role adminnya atau dinonaktifkan langsung kehilangan akses.
// Tabel: migration-jadwal-admin.sql, -progress.sql, -akses.sql, -deadline.sql.

const router = express.Router();
const TABLE = 'admin_tasks';
const KATEGORI = ['Upload Produk', 'Iklan', 'Promo & Diskon', 'Live', 'Foto & Desain', 'Konten Video', 'Chat Pembeli', 'Stok', 'Laporan', 'Lainnya'];
const STATUS = ['belum', 'proses', 'cek', 'selesai']; // Penugasan, Pengerjaan, Pengecekan, Selesai (migration-jadwal-progress.sql)
const PRIORITAS = ['rendah', 'normal', 'penting'];
const ULANG = ['tidak', 'harian', 'mingguan', 'bulanan'];
const MAX_FILES = 10;
const MAX_FILE_MB = 25;
const PAGE = 1000;

// Lampiran disimpan di disk hosting, di folder home akun: di LUAR folder aplikasi (tidak ikut
// terhapus saat deploy dari GitHub) dan di luar folder web (tidak punya alamat publik).
// Satu-satunya jalan membukanya adalah GET /api/jadwal/files/:id di bawah, yang mengecek admin.
const FILES_DIR = process.env.TASK_FILES_DIR || path.join(os.homedir(), 'packingsistem-files', 'todo');
const filePath = (id, thumb) => path.join(FILES_DIR, id + (thumb ? '.thumb' : ''));
const isFileId = (id) => /^[0-9a-f]{32}$/.test(String(id || ''));

const MISSING_MSG = 'Tabel to-do list belum ada di database. Jalankan migration-jadwal-admin.sql di Supabase SQL Editor.';
const isMissing = (err) => /admin_tasks/i.test(String((err && err.message) || '')) && /(does not exist|schema cache|could not find)/i.test(String(err.message));

async function requireAdmin(req, res, next) {
  const { data: u, error } = await supabase.from('users').select('id, full_name, role, active, permissions').eq('id', req.user.id).maybeSingle();
  if (error) return res.status(500).json({ error: 'Gagal memeriksa akses. Coba lagi.' });
  if (!u || u.active === false || u.role !== 'admin') return res.status(403).json({ error: 'Menu ini khusus admin.' });
  req.me = { id: u.id, name: String(u.full_name || '').trim(), all: !!(u.permissions && u.permissions.todo_all === true) };
  next();
}
router.use(requireAuth, requireAdmin);
router.use((req, res, next) => { res.setHeader('Cache-Control', 'private, no-store'); next(); });

// ---------- Tanggal (kalender WIB, "YYYY-MM-DD") ----------
const todayWIB = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
function isDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const addDays = (s, n) => new Date(new Date(s + 'T00:00:00Z').getTime() + n * 86400e3).toISOString().slice(0, 10);
function addMonth(s, anchor) {
  const [y, m] = s.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(anchor, last))).toISOString().slice(0, 10);
}
// Jadwal berikutnya: setelah tanggal tugas ini, dan tidak di masa lalu.
function nextDate(tanggal, ulang, anchor, today = todayWIB()) {
  const step = ulang === 'harian' ? (d) => addDays(d, 1) : ulang === 'mingguan' ? (d) => addDays(d, 7) : (d) => addMonth(d, anchor || Number(tanggal.slice(8)));
  let d = step(tanggal);
  while (d < today) d = step(d);
  return d;
}

// ---------- Validasi isian ----------
class BadInput extends Error {}
const text = (v, max) => String(v ?? '').trim().slice(0, max);

function cleanLinks(v) {
  if (!Array.isArray(v)) throw new BadInput('Link tidak valid');
  return v.slice(0, 20).map((l) => {
    let url = text(l && l.url, 2000);
    if (!url) return null;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url) || /^[^/:]+:\d+(\/|$)/.test(url)) url = 'https://' + url;
    let u;
    try { u = new URL(url); } catch (e) { throw new BadInput('Link tidak valid: ' + url.slice(0, 80)); }
    if (!['http:', 'https:'].includes(u.protocol)) throw new BadInput('Link harus diawali http:// atau https://');
    return { label: text(l.label, 80), url: u.href };
  }).filter(Boolean);
}
function cleanChecklist(v) {
  if (!Array.isArray(v)) throw new BadInput('Checklist tidak valid');
  return v.slice(0, 50).map((c) => ({ text: text(c && c.text, 200), done: !!(c && c.done) })).filter((c) => c.text);
}
function pick(v, list, msg) {
  if (!list.includes(v)) throw new BadInput(msg);
  return v;
}
// Ambil hanya kolom yang dikirim; kolom lain tidak disentuh.
function readBody(b) {
  const out = {};
  if ('judul' in b) { out.judul = text(b.judul, 200); if (!out.judul) throw new BadInput('Judul tugas wajib diisi'); }
  if ('deskripsi' in b) out.deskripsi = text(b.deskripsi, 5000);
  if ('orang' in b) out.orang = text(b.orang, 60).replace(/\s+/g, ' ');
  if ('tanggal' in b) { if (!isDate(b.tanggal)) throw new BadInput('Tanggal wajib diisi'); out.tanggal = b.tanggal; }
  if ('jam' in b) {
    if (b.jam && !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.jam)) throw new BadInput('Jam tidak valid');
    out.jam = b.jam || null;
  }
  if ('deadline' in b) { // "YYYY-MM-DDTHH:MM" jam WIB
    if (!b.deadline) out.deadline = null;
    else {
      const m = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(String(b.deadline));
      if (!m || !isDate(m[1])) throw new BadInput('Deadline tidak valid');
      out.deadline = new Date(b.deadline + ':00+07:00').toISOString();
    }
  }
  if ('kategori' in b) out.kategori = pick(b.kategori, KATEGORI, 'Kategori tidak valid');
  if ('prioritas' in b) out.prioritas = pick(b.prioritas, PRIORITAS, 'Prioritas tidak valid');
  if ('status' in b) out.status = pick(b.status, STATUS, 'Status tidak valid');
  if ('ulang' in b) out.ulang = pick(b.ulang, ULANG, 'Pengulangan tidak valid');
  if ('links' in b) out.links = cleanLinks(b.links);
  if ('checklist' in b) out.checklist = cleanChecklist(b.checklist);
  return out;
}
async function loadPeople(me) {
  if (!me.all) return [me.name];
  const [{ data: users }, { data: rows }] = await Promise.all([
    supabase.from('users').select('full_name, active').order('full_name'),
    supabase.from(TABLE).select('orang').neq('orang', '').order('id', { ascending: false }).limit(PAGE),
  ]);
  const seen = new Map();
  [...(rows || []).map((r) => r.orang), ...(users || []).filter((u) => u.active !== false).map((u) => String(u.full_name || '').trim())]
    .forEach((n) => { if (n && !seen.has(n.toLowerCase())) seen.set(n.toLowerCase(), n); });
  return [...seen.values()].sort((a, b) => a.localeCompare(b, 'id'));
}
// Nama yang diketik disambungkan ke akun aktif (cocok username atau nama lengkap), supaya orangnya bisa
// melihat tugasnya sendiri. Nama tanpa akun tetap boleh; penulisannya disamakan dengan yang sudah ada.
async function resolvePerson(name, me) {
  if (!me.all) return { orang: me.name, orang_id: me.id };
  if (!name) return { orang: '', orang_id: null };
  const same = (v) => String(v || '').trim().toLowerCase() === name.toLowerCase();
  const { data: users, error } = await supabase.from('users').select('id, username, full_name').eq('active', true);
  if (error) throw error;
  const byUsername = users.filter((u) => same(u.username));
  const found = byUsername.length ? byUsername : users.filter((u) => same(u.full_name));
  if (found.length > 1) throw new BadInput(`Ada ${found.length} akun bernama "${name}". Ketik username-nya supaya tidak tertukar.`);
  if (found.length) return { orang: String(found[0].full_name).trim(), orang_id: found[0].id };
  return { orang: (await loadPeople(me)).find(same) || name, orang_id: null };
}
const wibDay = (iso) => new Date(Date.parse(iso) + 7 * 3600e3).toISOString().slice(0, 10);
function checkDeadline(deadline, tanggal) {
  if (deadline && wibDay(deadline) < tanggal) throw new BadInput('Deadline tidak boleh sebelum tanggal mulai');
}
const canSee = (t, me) => me.all || t.orang_id === me.id;
// Tugas pemberian orang lain tidak bisa diedit / dihapus oleh yang mengerjakan: cuma tahap, centang checklist, dan tambah lampiran.
const canEdit = (t, me) => me.all || (t.orang_id === me.id && t.created_by === me.id);

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof BadInput) return res.status(400).json({ error: e.message });
    if (isMissing(e)) return res.status(503).json({ error: MISSING_MSG });
    console.error('[jadwal]', e && e.message);
    res.status(500).json({ error: 'Gagal memproses to-do list. Coba lagi.' });
  }
};
async function getTask(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new BadInput('ID tugas tidak valid');
  const { data, error } = await supabase.from(TABLE).select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data || !canSee(data, req.me)) { res.status(404).json({ error: 'Tugas tidak ditemukan. Mungkin sudah dihapus.' }); return null; }
  return data;
}

// ---------- Lampiran ----------
const drop = (p) => fs.promises.unlink(p).catch((e) => { if (e.code !== 'ENOENT') console.error('[jadwal] gagal menghapus file:', e.message); });
const findByFile = (id, me) => {
  const q = supabase.from(TABLE).select('files').contains('files', JSON.stringify([{ id }]));
  return (me && !me.all ? q.eq('orang_id', me.id) : q).limit(1);
};
// Tugas berulang memakai file yang sama, jadi file baru dihapus kalau tidak dipakai tugas lain.
async function removeUnused(files) {
  for (const f of files) {
    const { data, error } = await findByFile(f.id);
    if (!error && data && !data.length && isFileId(f.id)) { await drop(filePath(f.id)); await drop(filePath(f.id, true)); }
  }
}
const uploader = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => fs.mkdir(FILES_DIR, { recursive: true, mode: 0o700 }, (e) => cb(e, FILES_DIR)),
    // Nama di disk selalu acak tanpa ekstensi; nama aslinya cuma dicatat di database.
    filename: (req, file, cb) => {
      req.fileId = req.fileId || crypto.randomBytes(16).toString('hex');
      cb(null, req.fileId + (file.fieldname === 'thumb' ? '.thumb' : ''));
    },
  }),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 2 },
}).fields([{ name: 'file', maxCount: 1 }, { name: 'thumb', maxCount: 1 }]);

function receive(req, res, next) {
  uploader(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: `File terlalu besar, maksimal ${MAX_FILE_MB} MB` });
    if (err instanceof multer.MulterError) return res.status(400).json({ error: 'File tidak valid' });
    console.error('[jadwal] gagal menyimpan file:', err.message);
    res.status(500).json({ error: 'Gagal menyimpan file di server. Coba lagi.' });
  });
}
const cleanName = (raw) => {
  const name = Buffer.from(String(raw || ''), 'latin1').toString('utf8'); // multer membaca nama file sebagai latin1
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\x00-\x1f\x7f/\\]/g, '_').trim().slice(-150) || 'file';
};

// ---------- Route ----------
// Semua tugas yang belum selesai + tugas selesai dengan tanggal di rentang done_from..done_to.
router.get('/', wrap(async (req, res) => {
  const today = todayWIB();
  const from = isDate(req.query.done_from) ? req.query.done_from : addDays(today, -60);
  const to = isDate(req.query.done_to) ? req.query.done_to : addDays(today, 60);
  const { me } = req;
  const visible = () => { const q = supabase.from(TABLE).select('*'); return me.all ? q : q.eq('orang_id', me.id); };
  const [open, done, people] = await Promise.all([
    visible().neq('status', 'selesai').order('tanggal').order('id').limit(PAGE),
    visible().eq('status', 'selesai').gte('tanggal', from).lte('tanggal', to).order('tanggal', { ascending: false }).limit(PAGE),
    loadPeople(me),
  ]);
  const err = open.error || done.error;
  if (err) {
    if (isMissing(err)) return res.json({ ready: false, message: MISSING_MSG, tasks: [], people: [], kategori: KATEGORI, today });
    throw err;
  }
  const tasks = [...open.data, ...done.data].map((t) => ({
    id: t.id, judul: t.judul, deskripsi: t.deskripsi, orang: t.orang, tanggal: t.tanggal, jam: t.jam, kategori: t.kategori,
    prioritas: t.prioritas, status: t.status, ulang: t.ulang, links: t.links || [], checklist: t.checklist || [], files: t.files || [], done_at: t.done_at, created_at: t.created_at, deadline: t.deadline || null, riwayat: t.riwayat || [],
    can_edit: canEdit(t, me),
  }));
  res.json({ ready: true, tasks, people, kategori: KATEGORI, today, all: me.all, me: me.name });
}));

// Export Excel, khusus akun todo_all. Query: from, to, orang (kosong = semua, "-" = belum ditentukan).
// Isinya tugas yang dijadwalkan ATAU diselesaikan di rentang itu, supaya kerjaan lama yang baru beres ikut tercatat.
router.get('/export', wrap(async (req, res) => {
  if (!req.me.all) return res.status(403).json({ error: 'Akun kamu tidak bisa export to-do list.' });
  const { from, to } = req.query;
  if (!isDate(from) || !isDate(to)) throw new BadInput('Pilih rentang tanggalnya dulu');
  if (from > to) throw new BadInput('Tanggal awal tidak boleh setelah tanggal akhir');
  const orang = req.query.orang ? (req.query.orang === '-' ? '' : text(req.query.orang, 60)) : null;
  const startUTC = (d) => new Date(new Date(d + 'T00:00:00Z').getTime() - 7 * 3600e3).toISOString();
  const fetchAll = async (scope) => {
    const all = [];
    for (let off = 0; ; off += PAGE) {
      let q = scope(supabase.from(TABLE).select('*'));
      if (orang !== null) q = q.eq('orang', orang);
      const { data, error } = await q.order('id').range(off, off + PAGE - 1);
      if (error) throw error;
      all.push(...data);
      if (data.length < PAGE) return all;
    }
  };
  const [scheduled, finished] = await Promise.all([
    fetchAll((q) => q.gte('tanggal', from).lte('tanggal', to)),
    fetchAll((q) => q.gte('done_at', startUTC(from)).lt('done_at', startUTC(addDays(to, 1)))),
  ]);
  const rows = [...new Map([...scheduled, ...finished].map((t) => [t.id, t])).values()];
  const buffer = await require('../jadwalExport').buildExport(rows, { from, to, orang, today: todayWIB() });
  const who = orang === null ? 'Semua' : (orang || 'Belum_ditentukan').replace(/[^a-z0-9]+/gi, '_');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Todo_${who}_${from}_sd_${to}.xlsx"`);
  res.send(buffer);
}));

// Pengingat deadline untuk akun yang sedang masuk. ?key=1 = sekalian kunci untuk menyalakan notifikasi browser.
router.get('/reminders', wrap(async (req, res) => {
  res.json({ items: await reminders.dueFor(req.me.id), ...(req.query.key ? { push_key: (await reminders.vapidKeys()).public_key } : {}) });
}));
router.post('/push', wrap(async (req, res) => {
  const { subscription: s, test } = req.body || {};
  if (!reminders.validSub(s)) throw new BadInput('Browser ini belum didukung untuk notifikasi');
  const row = { endpoint: s.endpoint, user_id: req.me.id, p256dh: s.keys.p256dh, auth: s.keys.auth };
  const { error } = await supabase.from('push_subs').upsert(row, { onConflict: 'endpoint' });
  if (error) throw error;
  const sent = test ? await reminders.sendTo([row], { title: 'Notifikasi deadline aktif', body: 'Tugas yang mendekati deadline akan diingatkan tiap 2 jam di perangkat ini.' }) : null;
  res.json({ ok: true, sent });
}));
router.delete('/push', wrap(async (req, res) => {
  const { error } = await supabase.from('push_subs').delete().eq('endpoint', String((req.body || {}).endpoint || '')).eq('user_id', req.me.id);
  if (error) throw error;
  res.json({ ok: true });
}));

// Isi lampiran. ?thumb=1 = gambar kecil untuk daftar.
router.get('/files/:id', wrap(async (req, res) => {
  const { id } = req.params;
  const { data, error } = isFileId(id) ? await findByFile(id, req.me) : { data: [] };
  if (error) throw error;
  if (!data.length) return res.status(404).json({ error: 'File tidak ditemukan' });
  const file = filePath(id, req.query.thumb === '1');
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'File tidak ada di server' });
  // Selalu dikirim sebagai data mentah untuk diunduh, tidak pernah ditampilkan / dijalankan browser langsung.
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  await new Promise((resolve, reject) => {
    fs.createReadStream(file).on('error', reject).pipe(res).on('finish', resolve).on('close', resolve);
  });
}));

router.post('/', wrap(async (req, res) => {
  const row = readBody({ judul: '', tanggal: '', ...(req.body || {}) });
  Object.assign(row, await resolvePerson(row.orang, req.me));
  checkDeadline(row.deadline, row.tanggal);
  row.ulang_tgl = Number(row.tanggal.slice(8));
  row.created_by = req.user.id;
  if (row.status === 'selesai') { row.done_at = new Date().toISOString(); row.done_by = req.user.id; }
  const { data, error } = await supabase.from(TABLE).insert(row).select('id').single();
  if (error) throw error;
  res.json({ ok: true, id: data.id });
}));

router.patch('/:id', wrap(async (req, res) => {
  const b = req.body || {};
  const cur = await getTask(req, res);
  if (!cur) return;
  const patch = readBody(b);
  if (!canEdit(cur, req.me)) {
    if (Object.keys(b).some((k) => !['status', 'checklist'].includes(k))) return res.status(403).json({ error: 'Kamu hanya bisa mengubah tahap dan checklist tugas ini.' });
    // Isi checklist tetap milik pemberi tugas; yang diambil cuma centangnya.
    if (patch.checklist) patch.checklist = (cur.checklist || []).map((c, i) => ({ text: c.text, done: !!(patch.checklist[i] && patch.checklist[i].done) }));
  }
  // Tahap hanya boleh maju. Dikunci di sini juga, bukan cuma di tampilan.
  const moving = !!patch.status && patch.status !== cur.status;
  if (moving && STATUS.indexOf(patch.status) < STATUS.indexOf(cur.status)) {
    return res.status(409).json({ error: 'Tahap yang sudah lewat tidak bisa dikembalikan.' });
  }
  if ('orang' in patch) {
    if (patch.orang === cur.orang) delete patch.orang;
    else Object.assign(patch, await resolvePerson(patch.orang, req.me));
  }
  if (patch.tanggal && patch.tanggal !== cur.tanggal) patch.ulang_tgl = Number(patch.tanggal.slice(8));
  if ('deadline' in patch || patch.tanggal) checkDeadline('deadline' in patch ? patch.deadline : cur.deadline, patch.tanggal || cur.tanggal);
  // Deadline diganti = hitungan pengingatnya mulai dari awal lagi.
  if ('deadline' in patch && Date.parse(patch.deadline) !== Date.parse(cur.deadline)) patch.reminded_at = null;
  let removed = [];
  if (Array.isArray(b.keep_files)) { // lampiran lama yang dipertahankan; sisanya dihapus
    patch.files = (cur.files || []).filter((f) => b.keep_files.includes(f.id));
    removed = (cur.files || []).filter((f) => !b.keep_files.includes(f.id));
  }
  patch.updated_at = new Date().toISOString();
  // Jam tiap perpindahan tahap dicatat, supaya kelihatan kapan mulai dikerjakan / dicek / selesai.
  if (moving) {
    patch.riwayat = [...(cur.riwayat || []), { status: patch.status, at: patch.updated_at, by: req.user.full_name || '' }].slice(-50);
  }
  const finishing = moving && patch.status === 'selesai';
  if (finishing) { patch.done_at = patch.updated_at; patch.done_by = req.user.id; }

  let q = supabase.from(TABLE).update(patch).eq('id', cur.id);
  if (moving) q = q.eq('status', cur.status); // klik dobel / dua admin bersamaan: hanya satu yang berlaku
  const { data: updated, error } = await q.select('*');
  if (error) throw error;
  if (moving && !updated.length) return res.status(409).json({ error: 'Tahap tugas ini baru saja diubah. Muat ulang lalu coba lagi.' });
  if (removed.length) await removeUnused(removed);

  let next = null;
  const t = updated && updated[0];
  if (finishing && t && t.ulang !== 'tidak' && !t.next_id) {
    const tanggal = nextDate(t.tanggal, t.ulang, t.ulang_tgl);
    const shift = Date.parse(tanggal) - Date.parse(t.tanggal); // deadline ikut mundur sejauh tanggalnya
    const row = {
      judul: t.judul, deskripsi: t.deskripsi, orang: t.orang, orang_id: t.orang_id, jam: t.jam, kategori: t.kategori, prioritas: t.prioritas,
      ulang: t.ulang, ulang_tgl: t.ulang_tgl, links: t.links, files: t.files,
      checklist: (t.checklist || []).map((c) => ({ ...c, done: false })),
      tanggal, deadline: t.deadline ? new Date(Date.parse(t.deadline) + shift).toISOString() : null, created_by: t.created_by,
    };
    const { data: n, error: nErr } = await supabase.from(TABLE).insert(row).select('id, tanggal').single();
    if (nErr) throw nErr;
    next = n;
    await supabase.from(TABLE).update({ next_id: n.id }).eq('id', t.id);
  }
  res.json({ ok: true, next });
}));

router.delete('/:id', wrap(async (req, res) => {
  const cur = await getTask(req, res);
  if (!cur) return;
  if (!canEdit(cur, req.me)) return res.status(403).json({ error: 'Tugas ini hanya bisa dihapus oleh pemberi tugas.' });
  const { error } = await supabase.from(TABLE).delete().eq('id', cur.id);
  if (error) throw error;
  await removeUnused(cur.files || []);
  res.json({ ok: true });
}));

// Upload satu lampiran (jenis file apa saja). FormData: file, thumb (opsional, gambar kecil JPEG).
router.post('/:id/files', receive, wrap(async (req, res) => {
  const main = req.files && req.files.file && req.files.file[0];
  const thumb = req.files && req.files.thumb && req.files.thumb[0];
  let saved = false;
  try {
    if (!main) throw new BadInput('File belum dipilih');
    const cur = await getTask(req, res);
    if (!cur) return;
    const files = cur.files || [];
    if (files.length >= MAX_FILES) throw new BadInput(`Maksimal ${MAX_FILES} lampiran per tugas`);
    const file = { id: req.fileId, name: cleanName(main.originalname), size: main.size, image: !!thumb };
    const { error } = await supabase.from(TABLE).update({ files: [...files, file], updated_at: new Date().toISOString() }).eq('id', cur.id);
    if (error) throw error;
    saved = true;
    res.json({ ok: true, file });
  } finally {
    if (!saved) { if (main) await drop(main.path); if (thumb) await drop(thumb.path); }
  }
}));

module.exports = router;
module.exports.nextDate = nextDate;
module.exports.cleanLinks = cleanLinks;
