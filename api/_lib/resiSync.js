// Mesin sinkronisasi status resi -- dipakai bersama oleh:
//   - scripts/cron.js resi         (cron Hostinger TIAP MENIT: SPX dicek terus, kurir lain tiap ~10 menit)
//   - GET  /api/cron/refresh-resi  (pemanggil lewat URL, butuh CRON_SECRET)
//   - POST /api/orders/live-sync   (dipanggil dashboard yang lagi dibuka, tiap ~2 menit)
//
// Dua tahap per run:
//   1. PICKUP  : pesanan yang punya resi & masih "belum_dikirim" -> cek ke kurir. Begitu ada
//                aktivitas kurir, naik ke "dikirim" (status_packing ikut "sudah_packing").
//   2. TRANSIT : pesanan "dikirim" (maks N hari terakhir) yang kurirnya GRATIS dicek langsung
//                (SPX lewat spx.co.id) -> dipantau terus sampai "diterima". Kurir berbayar
//                (BinderByte) sengaja gak ikut tahap ini biar gak boros hit.
//
// Semua run dibatasi waktu (timeBudgetMs) supaya gak kena timeout function Vercel. Antrian
// diurutkan dari yang paling lama belum dicek, jadi sisa yang belum sempat otomatis
// dilanjutkan di run berikutnya.
const supabase = require('./supabase');
const { trackResi, isInstantCourier, isFreeDirectCourier, isBinderByteAvailable, FREE_COURIER_ILIKE } = require('./courierTracking');

// Kurir dengan jalur cek GRATIS (SPX, J&T Cargo): filter database-nya dibangun dari satu daftar.
const FREE_OR = FREE_COURIER_ILIKE.map((p) => `opsi_pengiriman.ilike.${p}`).join(',');
const onlyFree = (q) => q.or(FREE_OR);
const exceptFree = (q) => FREE_COURIER_ILIKE.reduce((acc, p) => acc.not('opsi_pengiriman', 'ilike', p), q);
const { autoDeductStockForOrders } = require('./inventoryHelpers');

const COLS = 'id, no_pesanan, sku, jumlah, status_packing, no_resi, opsi_pengiriman, status_resi, resi_last_checked_at, dikirim_at';
const TRANSIT_MAX_DAYS = Number(process.env.RESI_TRANSIT_MAX_DAYS || 14);
const TRANSIT_RECHECK_MIN = Number(process.env.RESI_TRANSIT_RECHECK_MINUTES || 180);
// Kurir BERBAYAR (BinderByte, bayar per cek -- J&T Express, SiCepat, JNE, dll). Supaya saldo awet:
//   - cuma pesanan yang SUDAH di-packing (tinggal nunggu kurir) yang dicek otomatis,
//   - tiap pesanan paling sering sekali per PAID_RECHECK_MIN menit,
//   - paling banyak PAID_MAX_PER_RUN pesanan per run.
// Tombol "cek status" manual di dashboard tidak kena batas ini.
const PAID_RECHECK_MIN = Number(process.env.PAID_RESI_RECHECK_MINUTES || 60);
const PAID_MAX_PER_RUN = Number(process.env.PAID_RESI_MAX_PER_RUN || 25);

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

const minutesAgoIso = (m) => new Date(Date.now() - m * 60000).toISOString();
const checkedBefore = (o, iso) => !o.resi_last_checked_at || o.resi_last_checked_at < iso;

// Kurir instant/sameday gak punya jejak tracking yang bisa dicek (lihat isInstantCourier).
const notInstant = (q) => q
  .not('opsi_pengiriman', 'ilike', '%instant%')
  .not('opsi_pengiriman', 'ilike', '%sameday%')
  .not('opsi_pengiriman', 'ilike', '%same day%');

// unpackedRecheckMinutes: pesanan yang BELUM di-packing gak mungkin baru saja dijemput kurir, jadi
// cukup dicek tiap N menit; yang SUDAH di-packing (tinggal nunggu kurir) dicek tiap run.
async function queryPickup({ limit, minRecheckMinutes, spx, unpackedRecheckMinutes = 0 }) {
  let q = notInstant(supabase
    .from('orders')
    .select(COLS)
    .not('no_resi', 'is', null)
    .neq('no_resi', '')
    .eq('status_resi', 'belum_dikirim'));
  q = spx ? onlyFree(q) : exceptFree(q).eq('status_packing', 'sudah_packing');
  if (!spx) minRecheckMinutes = Math.max(Number(minRecheckMinutes) || 0, PAID_RECHECK_MIN);
  // Ambil lebih banyak dari limit, lalu saring yang baru-baru ini sudah dicek (biar gak dobel
  // ditembak kalau beberapa dashboard kebuka bersamaan).
  const { data, error } = await q
    .order('resi_last_checked_at', { ascending: true, nullsFirst: true })
    .limit(minRecheckMinutes || unpackedRecheckMinutes ? limit * 3 : limit);
  if (error) throw new Error('Gagal ambil kandidat pickup: ' + error.message);
  const iso = minRecheckMinutes ? minutesAgoIso(minRecheckMinutes) : null;
  const isoUnpacked = unpackedRecheckMinutes ? minutesAgoIso(unpackedRecheckMinutes) : null;
  const packed = (o) => o.status_packing === 'sudah_packing';
  const rows = (data || []).filter((o) => (!iso || checkedBefore(o, iso)) && (!isoUnpacked || packed(o) || checkedBefore(o, isoUnpacked)));
  // Yang sudah di-packing didahulukan (urutan "paling lama belum dicek" tetap terjaga di tiap kelompok).
  if (isoUnpacked) rows.sort((a, b) => Number(packed(b)) - Number(packed(a)));
  return rows.slice(0, limit);
}

// Kurir gratis (SPX, J&T Cargo) diambil duluan. Kurir berbayar (BinderByte) punya jatah sendiri yang
// kecil dan hemat (lihat PAID_* di atas) -- itupun cuma kalau BinderByte lagi bisa dipakai (saldo ada).
// Dulu kurir berbayar cuma kebagian "sisa kuota" setelah SPX, jadi praktis tidak pernah dicek.
// spxOnly / skipPaid = true: kurir berbayar dilewati sama sekali.
async function fetchPickupCandidates({ limit, minRecheckMinutes, spxOn, spxOnly, skipPaid, unpackedRecheckMinutes }) {
  const spx = spxOn ? await queryPickup({ limit, minRecheckMinutes, spx: true, unpackedRecheckMinutes }) : [];
  const paidOn = !spxOnly && !skipPaid && isBinderByteAvailable();
  const others = paidOn ? await queryPickup({ limit: Math.min(PAID_MAX_PER_RUN, limit), minRecheckMinutes, spx: false }) : [];
  return [...spx, ...others];
}

async function fetchTransitCandidates({ limit }) {
  const since = new Date(Date.now() - TRANSIT_MAX_DAYS * 86400000).toISOString();
  const { data, error } = await notInstant(supabase
    .from('orders')
    .select(COLS))
    .eq('status_resi', 'dikirim')
    .gte('dikirim_at', since)
    .not('no_resi', 'is', null)
    .neq('no_resi', '')
    .or(FREE_OR)
    .order('resi_last_checked_at', { ascending: true, nullsFirst: true })
    .limit(limit * 3);
  if (error) throw new Error('Gagal ambil kandidat transit: ' + error.message);
  const iso = minutesAgoIso(TRANSIT_RECHECK_MIN);
  return (data || [])
    .filter((o) => isFreeDirectCourier(o.opsi_pengiriman) && !isInstantCourier(o.opsi_pengiriman) && checkedBefore(o, iso))
    .slice(0, limit);
}

/**
 * @param {object} opts
 * @param {number} opts.maxPickup          maks pesanan tahap pickup
 * @param {number} opts.maxTransit         maks pesanan tahap transit (0 = lewati)
 * @param {number} opts.timeBudgetMs       berhenti rapi setelah sekian ms
 * @param {number} opts.concurrency        request kurir bersamaan
 * @param {number} opts.requestTimeoutMs   timeout per request ke kurir
 * @param {number} [opts.minRecheckMinutes] lewati pesanan yang baru dicek < N menit lalu
 * @param {string|null} [opts.actorId]     user yang memicu (buat log potong stok)
 * @param {boolean} [opts.spxOnly]         cuma kurir gratis (SPX langsung); BinderByte gak disentuh sama sekali
 * @param {number} [opts.unpackedRecheckMinutes] pesanan belum di-packing cukup dicek tiap N menit
 * @param {boolean} [opts.skipPaid]        lewati kurir berbayar di run ini (mis. saldo BinderByte habis / malam hari)
 */
async function runResiSync(opts) {
  const {
    maxPickup = 150, maxTransit = 60, timeBudgetMs = 7500, concurrency = 8,
    requestTimeoutMs = 6000, minRecheckMinutes = 0, actorId = null,
    spxOnly = false, unpackedRecheckMinutes = 0, skipPaid = false,
  } = opts || {};
  const startedAt = Date.now();
  const hasBinderByte = !!process.env.BINDERBYTE_API_KEY;
  const spxDirectOn = process.env.SPX_DIRECT_DISABLE !== '1';

  const results = {
    candidates: 0, checked: 0, updated_pickup_confirmed: 0, updated_delivered: 0,
    failed: 0, skipped_no_courier: 0, stopped_early: false, changes: [],
  };
  if (!hasBinderByte && !spxDirectOn) return { ...results, skipped: true, reason: 'Tidak ada sumber tracking aktif' };
  if (spxOnly && !spxDirectOn) return { ...results, skipped: true, reason: 'Cek SPX langsung dimatikan' };

  const pickup = await fetchPickupCandidates({ limit: maxPickup, minRecheckMinutes, spxOn: spxDirectOn, spxOnly, skipPaid, unpackedRecheckMinutes });
  results.paid_candidates = pickup.filter((o) => !isFreeDirectCourier(o.opsi_pengiriman)).length;
  const transit = maxTransit > 0 && spxDirectOn ? await fetchTransitCandidates({ limit: maxTransit }) : [];
  const queue = [...pickup.map((o) => ({ o, phase: 'pickup' })), ...transit.map((o) => ({ o, phase: 'transit' }))];
  results.candidates = queue.length;
  results.pickup_candidates = pickup.length;
  results.transit_candidates = transit.length;

  const newlyPacked = [];
  const now = () => new Date().toISOString();

  for (const batch of chunk(queue, concurrency)) {
    // Sisakan ruang buat request terakhir + simpan hasil, biar function gak kepotong timeout.
    if (Date.now() - startedAt > timeBudgetMs - requestTimeoutMs * 0.5) { results.stopped_early = true; break; }
    await Promise.all(batch.map(async ({ o: order, phase }) => {
      let tracked;
      try {
        tracked = await trackResi({ noResi: order.no_resi, opsiPengiriman: order.opsi_pengiriman, timeoutMs: requestTimeoutMs, freeOnly: spxOnly });
      } catch (e) {
        if (e.message && e.message.startsWith('Kurir tidak dikenali')) results.skipped_no_courier++;
        else results.failed++;
        const key = (e.message || 'unknown').slice(0, 140);
        results.failure_reasons = results.failure_reasons || {};
        results.failure_reasons[key] = (results.failure_reasons[key] || 0) + 1;
        await supabase.from('orders').update({ resi_last_checked_at: now() }).eq('id', order.id);
        return;
      }

      results.checked++;
      const payload = { resi_courier_status: tracked.statusText, resi_last_checked_at: now(), resi_history: tracked.history };
      let change = null;

      if (phase === 'pickup' && tracked.internalStatus) {
        payload.status_resi = tracked.internalStatus;
        payload.dikirim_at = now();
        payload.status_packing = 'sudah_packing';
        change = tracked.internalStatus;
      } else if (phase === 'transit' && tracked.internalStatus === 'diterima') {
        payload.status_resi = 'diterima'; // gak pernah mundur: transit cuma boleh naik ke diterima
        change = 'diterima';
      }

      // Guard status lama di WHERE: kalau status keburu diubah orang lain di tengah jalan, gak ditimpa.
      const { data: upd, error } = await supabase.from('orders').update(payload).eq('id', order.id).eq('status_resi', order.status_resi).select('id');
      if (error) { results.failed++; console.error(`[resiSync] gagal update ${order.id}:`, error.message); return; }

      if (change && upd && upd.length) {
        if (change === 'diterima' && phase === 'transit') results.updated_delivered++;
        else results.updated_pickup_confirmed++;
        results.changes.push({ id: order.id, no_pesanan: order.no_pesanan, no_resi: order.no_resi, kurir: order.opsi_pengiriman, status: change, info: tracked.statusText || '' });
        if (payload.status_packing === 'sudah_packing' && order.status_packing !== 'sudah_packing') newlyPacked.push(order);
      }
    }));
  }

  // Pesanan yang naik ke sudah_packing lewat deteksi kurir (tanpa scan) ikut motong stok.
  if (newlyPacked.length) {
    try { await autoDeductStockForOrders(newlyPacked, actorId); } catch (e) { console.error('[resiSync] auto-deduct stok gagal:', e.message); }
  }
  results.duration_ms = Date.now() - startedAt;
  // true = BinderByte baru saja menolak (saldo / kuota / API key) -> pemanggil sebaiknya jeda dulu.
  results.binderbyte_blocked = hasBinderByte && !isBinderByteAvailable();
  return results;
}

module.exports = { runResiSync };
