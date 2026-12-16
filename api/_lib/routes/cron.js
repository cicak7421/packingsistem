const express = require('express');
const { runResiSync } = require('../resiSync');
const { purgeOldOrders } = require('../cleanup');

const router = express.Router();

// Pemanggil lewat URL WAJIB bawa "Authorization: Bearer <CRON_SECRET>". Kalau CRON_SECRET belum
// diisi di environment, endpoint ini TERTUTUP (dulu terbuka buat siapa saja). Di Hostinger, jadwal
// rutin gak lewat sini: cron hPanel langsung menjalankan scripts/cron.js (lihat README).
function cronAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return (req.headers.authorization || '') === `Bearer ${secret}`;
}

// GET /api/cron/refresh-resi
// Logika lengkapnya ada di api/_lib/resiSync.js: tahap PICKUP (belum_dikirim -> dikirim) untuk
// semua kurir yang bisa dicek, plus tahap TRANSIT (dikirim -> diterima) khusus kurir gratis (SPX).
// Env opsional: CRON_RESI_MAX_PER_RUN (150), CRON_RESI_TRANSIT_PER_RUN (60),
// CRON_RESI_TIME_BUDGET_MS (7500), CRON_RESI_CONCURRENCY (8).
router.get('/refresh-resi', async (req, res) => {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const results = await runResiSync({
      maxPickup: Number(process.env.CRON_RESI_MAX_PER_RUN || 150),
      maxTransit: Number(process.env.CRON_RESI_TRANSIT_PER_RUN || 60),
      timeBudgetMs: Number(process.env.CRON_RESI_TIME_BUDGET_MS || 7500),
      concurrency: Number(process.env.CRON_RESI_CONCURRENCY || 8),
      requestTimeoutMs: 5000,
    });
    const { changes, ...summary } = results;
    console.log('[cron/refresh-resi] Selesai:', JSON.stringify(summary));
    res.json({ ok: true, ...summary, changed: (changes || []).length });
  } catch (e) {
    console.error('[cron/refresh-resi] Gagal:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/cron/cleanup-old-orders
// Hapus pesanan yang lebih tua dari RETENTION_DAYS (default 60 hari) + scan_log-nya (api/_lib/cleanup.js).
router.get('/cleanup-old-orders', async (req, res) => {
  if (!cronAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const total = await purgeOldOrders({ timeBudgetMs: 7000 });
    console.log('[cron/cleanup-old-orders] Selesai:', JSON.stringify(total));
    res.json({ ok: true, ...total });
  } catch (e) {
    console.error('[cron/cleanup-old-orders] Gagal:', e.message);
    res.status(500).json({ error: e.message, ...(e.partial || {}) });
  }
});

module.exports = router;
