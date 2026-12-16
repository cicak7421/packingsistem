// Hapus pesanan lama (lebih tua dari RETENTION_DAYS, default 60 hari) + scan_log-nya.
// Dihapus per batch lewat function SQL purge_old_orders (lihat migration-auto-cleanup.sql), diulang
// selama masih ada sisa dan waktunya belum habis. Kalau backlog banyak, sisanya dilanjut run berikutnya.
// Dipakai oleh scripts/cron.js (cron Hostinger) dan GET /api/cron/cleanup-old-orders.
const supabase = require('./supabase');

const RETENTION_DAYS = Number(process.env.ORDER_RETENTION_DAYS || 60);
const CLEANUP_BATCH = Number(process.env.CLEANUP_BATCH_SIZE || 5000);
const KEEP_AFFILIATE = process.env.CLEANUP_KEEP_AFFILIATE === 'true';

async function purgeOldOrders({ timeBudgetMs = 7000 } = {}) {
  const startedAt = Date.now();
  const total = { retention_days: RETENTION_DAYS, orders: 0, scan_log: 0, rounds: 0 };
  while (Date.now() - startedAt < timeBudgetMs) {
    const { data, error } = await supabase.rpc('purge_old_orders', {
      p_days: RETENTION_DAYS,
      p_batch: CLEANUP_BATCH,
      p_keep_affiliate: KEEP_AFFILIATE,
    });
    if (error) { const e = new Error(error.message); e.partial = total; throw e; }
    total.rounds++;
    total.orders += Number(data?.orders || 0);
    total.scan_log += Number(data?.scan_log || 0);
    if (!data || Number(data.orders) < CLEANUP_BATCH) break; // sudah habis
  }
  return total;
}

module.exports = { purgeOldOrders, RETENTION_DAYS };
