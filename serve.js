// Entry point buat hosting Node.js biasa (Hostinger): SATU proses Express yang melayani file statis
// (html / css / js / sounds) sekaligus semua route /api/*.
//
// Vercel TIDAK memakai file ini: di sana api/index.js jalan sebagai serverless function dan file
// statis dilayani Vercel sendiri (aturan cache-nya di vercel.json; di sini aturannya disamakan).
//
// Jalan lokal: `npm start` lalu buka http://localhost:3000
const fs = require('fs');
const path = require('path');

// ---------- Tahan banting ----------
// Di server yang hidup terus, satu error yang tidak tertangkap bisa mematikan SELURUH proses dan
// memutus semua orang yang lagi scan / import. Jadi: error dicatat, proses tetap jalan.
process.on('unhandledRejection', (reason) => console.error('[serve] unhandledRejection:', reason && reason.stack ? reason.stack : reason));
process.on('uncaughtException', (err) => console.error('[serve] uncaughtException:', err && err.stack ? err.stack : err));

// Handler async yang melempar error otomatis diteruskan ke penangan error di bawah (jawab 500),
// bukan bikin request menggantung. Harus dimuat SEBELUM route didaftarkan.
require('express-async-errors');
const express = require('express');
const compression = require('compression');

const ROOT = __dirname;
const STARTED_AT = Date.now();
const app = express();
app.disable('x-powered-by');
app.use(compression());

// ---------- API ----------
// Kalau environment variable belum diisi (SUPABASE_URL dkk), API gagal dimuat. Halaman tetap
// bisa dibuka dan /api/* menjawab 503 dengan pesan jelas, bukan bikin seluruh proses mati.
let api = null;
let apiError = null;
try {
  api = require('./api/index.js');
} catch (e) {
  apiError = e;
  console.error('[serve] API gagal dimuat:', e.message);
}

// GET /api/health -> status server + lama 1 query ke database (ms). Dipanggil cron tiap menit supaya
// proses dan koneksi ke database tetap hangat. Hasil disimpan 20 detik biar gak bisa dipakai membanjiri database.
let healthCache = { at: 0, body: null };
app.get('/api/health', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!api) return res.status(503).json({ ok: false, error: 'API belum aktif (environment variable belum lengkap)' });
  if (Date.now() - healthCache.at < 20000 && healthCache.body) return res.json({ ...healthCache.body, cached: true });
  const t0 = Date.now();
  let dbOk = false;
  try {
    const { error } = await require('./api/_lib/supabase').from('estimasi_settings').select('key').limit(1);
    dbOk = !error;
  } catch (e) { /* dbOk tetap false */ }
  const body = { ok: dbOk, db_ms: Date.now() - t0, uptime_s: Math.round((Date.now() - STARTED_AT) / 1000) };
  healthCache = { at: Date.now(), body };
  res.status(dbOk ? 200 : 503).json(body);
});

app.use((req, res, next) => {
  if (req.path !== '/api' && !req.path.startsWith('/api/')) return next();
  if (!api) {
    return res.status(503).json({ error: 'Server belum siap: environment variable (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) belum diisi di hosting.' });
  }
  return api(req, res, (err) => (err ? next(err) : res.status(404).json({ error: 'Alamat API tidak ditemukan' })));
});

// ---------- File statis ----------
// Sengaja pakai daftar putih: cuma file .html di folder utama + folder css/, js/, sounds/.
// File lain di repo (api/, scripts/, *.sql, package.json, README) TIDAK bisa diakses dari luar.
const HTML_FILES = new Set(fs.readdirSync(ROOT).filter((f) => f.endsWith('.html')));
function sendHtml(res, name) {
  res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  res.sendFile(path.join(ROOT, name));
}
app.get('/', (req, res) => sendHtml(res, 'index.html'));
app.get('/sw.js', (req, res) => sendHtml(res, 'sw.js')); // service worker notifikasi: harus di alamat utama dan selalu versi terbaru
app.get('/:file', (req, res, next) => (HTML_FILES.has(req.params.file) ? sendHtml(res, req.params.file) : next()));

// js/ & css/ aman di-cache setahun: alamatnya ikut berubah (?v=hash dari `npm run stamp`) tiap isinya berubah.
const YEAR = { index: false, maxAge: '365d', immutable: true };
app.use('/js', express.static(path.join(ROOT, 'js'), YEAR));
app.use('/css', express.static(path.join(ROOT, 'css'), YEAR));
app.use('/sounds', express.static(path.join(ROOT, 'sounds'), {
  index: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400'),
}));

app.use((req, res) => res.status(404).type('text/plain').send('404: Halaman tidak ditemukan'));

// ---------- Penangan error terakhir ----------
// Semua error dari route (termasuk handler async) berakhir di sini: dicatat lengkap di log server,
// pengguna cuma dapat pesan singkat (tanpa detail teknis).
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err && (err.status || err.statusCode);
  const clientError = status >= 400 && status < 500; // mis. JSON rusak / body terlalu besar
  if (!clientError) console.error(`[serve] ${req.method} ${req.originalUrl} gagal:`, err && err.stack ? err.stack : err);
  if (res.headersSent) return;
  if (req.path.startsWith('/api')) {
    return res.status(clientError ? status : 500).json({ error: clientError ? 'Permintaan tidak valid' : 'Terjadi kesalahan di server. Coba lagi sebentar lagi.' });
  }
  res.status(clientError ? status : 500).type('text/plain').send('Terjadi kesalahan di server.');
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => console.log(`[serve] Flowmua jalan di port ${PORT}${apiError ? ' (API belum aktif: ' + apiError.message + ')' : ''}`));

// Saat hosting mematikan / mengganti proses (deploy baru), selesaikan dulu request yang lagi jalan.
function shutdown(signal) {
  console.log(`[serve] ${signal} diterima, menutup server...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

module.exports = app;
