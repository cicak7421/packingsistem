// Entry point buat hosting Node.js biasa (Hostinger): SATU proses Express yang melayani file statis
// (html / css / js / sounds) sekaligus semua route /api/*.
//
// Vercel TIDAK memakai file ini: di sana api/index.js jalan sebagai serverless function dan file
// statis dilayani Vercel sendiri (aturan cache-nya di vercel.json; di sini aturannya disamakan).
//
// Jalan lokal: `npm start` lalu buka http://localhost:3000
const fs = require('fs');
const path = require('path');
const express = require('express');
const compression = require('compression');

const ROOT = __dirname;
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
app.use((req, res, next) => {
  if (req.path !== '/api' && !req.path.startsWith('/api/')) return next();
  if (!api) {
    return res.status(503).json({ error: 'Server belum siap: environment variable (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) belum diisi di hosting.' });
  }
  return api(req, res, () => res.status(404).json({ error: 'Alamat API tidak ditemukan' }));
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

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`[serve] Flowmua jalan di port ${PORT}${apiError ? ' (API belum aktif: ' + apiError.message + ')' : ''}`));

module.exports = app;
