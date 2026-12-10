const express = require('express');
const XLSX = require('../xlsxLazy'); // lazy: lihat xlsxLazy.js
const supabase = require('../supabase');
const { requireAuth, requireRole } = require('../auth');
const { trackResi, buildTrackingLink } = require('../courierTracking');
const { autoDeductStockForOrder, parseSkuLines } = require('../inventoryHelpers');
const { computeLate, ageWindow, countLate, thresholds, LATE_AFTER_HOURS } = require('../lateHelpers');
const { cleanResi } = require('../skuHelpers');
const { runResiSync } = require('../resiSync');

const router = express.Router();

// ---------- Filter tanggal (WIB) buat "Sudah Dikirim" ----------
// Tim CS/admin kerja di jam WIB (UTC+7), jadi "hari ini"/"kemarin" buat mereka harus
// ngikutin kalender WIB, bukan kalender UTC server. Pesanan yang ditandai dikirim jam
// 00:30 WIB (= 17:30 UTC hari SEBELUMNYA) tetap harus kehitung masuk hari WIB yang benar.
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

// dateStr formatnya YYYY-MM-DD -- ini tanggal KALENDER WIB yang diminta (bukan UTC).
// Balikin rentang waktu UTC [fromISO, toISO) yang pas buat query .gte()/.lt() ke kolom
// timestamptz (dikirim_at), biar hasilnya benar-benar 1 hari penuh WIB (00:00 - 23:59:59 WIB).
function wibDayBoundsUTC(dateStr) {
  const startUTCms = new Date(`${dateStr}T00:00:00.000Z`).getTime() - WIB_OFFSET_MS;
  return { fromISO: new Date(startUTCms).toISOString(), toISO: new Date(startUTCms + 24 * 60 * 60 * 1000).toISOString() };
}

// Helper: tempel field "packed_by_name" DAN "imported_by_name" ke tiap order (dulu pakai
// SQL JOIN, sekarang query users terpisah lalu digabung di JS biar gak tergantung nama
// foreign key constraint di Supabase). imported_by_name dipakai buat log "siapa yang
// import & jam berapa" di kolom khusus admin pada tabel Belum Packing.
async function attachPackedByNames(orders) {
  const packedIds = orders.filter((o) => o.packed_by).map((o) => o.packed_by);
  const importedIds = orders.filter((o) => o.imported_by).map((o) => o.imported_by);
  const ids = [...new Set([...packedIds, ...importedIds])];
  if (ids.length === 0) return orders.map((o) => ({ ...o, packed_by_name: null, imported_by_name: null }));
  const { data: users } = await supabase.from('users').select('id, full_name').in('id', ids);
  const nameById = Object.fromEntries((users || []).map((u) => [u.id, u.full_name]));
  return orders.map((o) => ({
    ...o,
    packed_by_name: o.packed_by ? nameById[o.packed_by] || null : null,
    imported_by_name: o.imported_by ? nameById[o.imported_by] || null : null,
  }));
}

// Helper: tempel link tracking langsung ke web kurir (dipakai frontend buat tombol
// "Lacak di [Kurir]" begitu status_resi udah "dikirim"/"diterima" -- biar CS/pembeli gak
// perlu nunggu sistem ini cek API BinderByte lagi buat sisa perjalanan paket).
// Sekalian tempel info telat kirim (`late`) ke tiap order -- lihat api/_lib/lateHelpers.js.
function attachTrackingLinks(orders) {
  const nowMs = Date.now();
  return orders.map((o) => ({
    ...o,
    trackingLink: buildTrackingLink(o.opsi_pengiriman, o.no_resi),
    late: computeLate(o, nowMs),
  }));
}

// Cari order by No. Pesanan / No. Resi (CS & admin & packing bisa lihat)
router.get('/search', requireAuth, async (req, res) => {
  const q = cleanResi(req.query.q).replace(/,/g, '');
  if (!q) return res.json({ orders: [] });

  const { data: orders, error } = await supabase
    .from('orders')
    .select('*')
    .or(`no_pesanan.ilike.%${q}%,no_resi.ilike.%${q}%`)
    .order('imported_at', { ascending: false })
    .limit(50);

  if (error) return res.status(500).json({ error: 'Gagal mencari pesanan' });
  res.json({ orders: attachTrackingLinks(await attachPackedByNames(orders)) });
});

// List semua order dengan filter status (buat dashboard).
// Bisa juga difilter per jasa kirim (opsi_pengiriman), dicari No. Pesanan / No. Resi (q),
// dan diurutkan (sort):
// - default: pesanan terlama duluan (waktu_pesanan_at asc) buat "belum packing" -- dulu
//   pakai batas_kirim, tapi kolom itu udah gak ada lagi di format XLSX yang sekarang dipakai.
// - packed_at_desc: waktu packing terbaru duluan, cocok buat lihat "sudah packing"
// - opsi_pengiriman: urut nama jasa kirim A-Z (lanjut pesanan terlama sebagai tie-breaker)
// - platform: urut nama platform A-Z (lanjut pesanan terlama sebagai tie-breaker)
router.get('/', requireAuth, async (req, res) => {
  const { status_packing, status_resi, opsi_pengiriman, platform, sort, q, page = 1, limit = 50, dikirim_date } = req.query;
  const p = Math.max(1, Number(page) || 1);
  const l = Math.max(1, Number(limit) || 50);
  const from = (p - 1) * l;
  const to = from + l - 1;

  let query = supabase.from('orders').select('*', { count: 'exact' });
  // late=1 -> cuma paket TELAT KIRIM (belum dikirim & umur pesanan >= batas, default 24 jam).
  // Dipakai kartu "Telat Kirim" di Dashboard. Sengaja gak digabung dengan status_packing:
  // paket telat bisa yang belum packing MAUPUN yang sudah packing tapi belum dikirim.
  if (req.query.late === '1') query = ageWindow(query, LATE_AFTER_HOURS);
  if (status_packing) {
    query = query.eq('status_packing', status_packing);
    // "Sudah Packing" itu maksudnya UDAH di-packing TAPI BELUM dikirim -- begitu ditandai
    // dikirim, order-nya pindah ke bucket "Sudah Dikirim", bukan nangkring dobel di dua
    // tempat (status_packing tetep 'sudah_packing' di database, cuma gak ditampilin lagi
    // di sini). Kalau caller eksplisit minta status_resi tertentu, hormati itu aja.
    // 'diterima' ikut dikecualikan juga di sini -- itu status yang LEBIH MAJU dari 'dikirim'
    // (paketnya malah udah beneran nyampe ke pembeli), jadi kalau dibiarkan cuma exact-match
    // 'dikirim', pesanan yang udah "diterima" malah nyangkut keliatan "Sudah Packing" doang.
    if (status_packing === 'sudah_packing' && !status_resi) {
      query = query.not('status_resi', 'in', '(dikirim,diterima)');
    }
  }
  if (status_resi === 'dikirim') {
    // "Sudah Dikirim" mencakup status_resi 'diterima' juga, dengan alasan yang sama seperti
    // komentar di atas -- 'diterima' otomatis dianggap "sudah dikirim" juga.
    query = query.in('status_resi', ['dikirim', 'diterima']);
  } else if (status_resi) {
    query = query.eq('status_resi', status_resi);
  }
  // Tabel "Sudah Dikirim" di Dashboard defaultnya nampilin data PER HARI (WIB), bukan
  // numpuk semua histori dikirim dari awal -- biar CS/admin gampang mantau pengiriman
  // hari ini tanpa keburu-buru sama pesanan lama. `dikirim_date` (YYYY-MM-DD, kalender
  // WIB) cuma dipakai kalau lagi liat status_resi=dikirim; hari lain tetap bisa dilihat
  // lewat filter tanggal di frontend (misal "Kemarin"), gak ilang cuma dibatasi per hari.
  if (status_resi === 'dikirim' && dikirim_date) {
    const { fromISO, toISO } = wibDayBoundsUTC(String(dikirim_date));
    query = query.gte('dikirim_at', fromISO).lt('dikirim_at', toISO);
  }
  // "Tidak Diketahui" itu cuma LABEL TAMPILAN yang dibikin di get_shipping_summary/
  // get_platform_summary (coalesce ... 'Tidak Diketahui') buat baris yang kolomnya
  // NULL/kosong di database -- gak ada baris yang isinya beneran teks "Tidak Diketahui".
  // Jadi kalau filternya persis teks itu, harus dicari yang NULL-atau-kosong, bukan `.eq`
  // literal (kalau `.eq` literal, hasilnya selalu nihil walau chip-nya nunjuk angka > 0).
  const isUnknownLabel = (v) => v === 'Tidak Diketahui';
  if (opsi_pengiriman) {
    query = isUnknownLabel(opsi_pengiriman)
      ? query.or('opsi_pengiriman.is.null,opsi_pengiriman.eq.""')
      : query.eq('opsi_pengiriman', opsi_pengiriman);
  }
  if (platform) {
    query = isUnknownLabel(platform)
      ? query.or('platform.is.null,platform.eq.""')
      : query.eq('platform', platform);
  }
  const qTrim = cleanResi(q).replace(/,/g, '');
  if (qTrim) query = query.or(`no_pesanan.ilike.%${qTrim}%,no_resi.ilike.%${qTrim}%`);

  if (sort === 'opsi_pengiriman') {
    query = query.order('opsi_pengiriman', { ascending: true, nullsFirst: false }).order('waktu_pesanan_at', { ascending: true, nullsFirst: false });
  } else if (sort === 'platform') {
    query = query.order('platform', { ascending: true, nullsFirst: false }).order('waktu_pesanan_at', { ascending: true, nullsFirst: false });
  } else if (sort === 'packed_at_desc') {
    query = query.order('packed_at', { ascending: false, nullsFirst: false });
  } else if (sort === 'dikirim_desc') {
    query = query.order('dikirim_at', { ascending: false, nullsFirst: false });
  } else if (sort === 'packed_by') {
    // Kelompokkan berdasarkan siapa yang packing -- yang N/A (belum ada packed_by) ditaruh
    // paling depan biar langsung keliatan mana yang belum jelas siapa yang packing.
    query = query.order('packed_by', { ascending: true, nullsFirst: true }).order('waktu_pesanan_at', { ascending: true, nullsFirst: false });
  } else {
    query = query.order('waktu_pesanan_at', { ascending: true, nullsFirst: false });
  }
  query = query.range(from, to);

  const { data: orders, count, error } = await query;
  if (error) return res.status(500).json({ error: 'Gagal mengambil daftar pesanan' });
  res.json({ orders: attachTrackingLinks(await attachPackedByNames(orders)), total: count });
});

// Ringkasan buat dashboard (dipakai buat isi angka di stat card & label di atas tabel).
// `dikirim_date` (opsional, YYYY-MM-DD kalender WIB) bikin angka "Sudah Dikirim" ngikutin
// tanggal yang lagi dipilih di filter Dashboard (defaultnya hari ini) -- kalau parameter ini
// gak dikirim, tetap balik ke hitungan kumulatif semua waktu seperti sebelumnya (dipakai
// kalau ada caller lain yang belum di-update buat kirim tanggal).
router.get('/summary', requireAuth, async (req, res) => {
  const { dikirim_date } = req.query;
  // 'diterima' dihitung sebagai "sudah dikirim" juga -- lihat komentar serupa di endpoint
  // list order di atas kenapa 'diterima' gak boleh dianggap beda sendiri dari 'dikirim'.
  let dikirimQuery = supabase.from('orders').select('*', { count: 'exact', head: true }).in('status_resi', ['dikirim', 'diterima']);
  if (dikirim_date) {
    const { fromISO, toISO } = wibDayBoundsUTC(String(dikirim_date));
    dikirimQuery = dikirimQuery.gte('dikirim_at', fromISO).lt('dikirim_at', toISO);
  }
  const [belum, sudah, dikirim] = await Promise.all([
    supabase.from('orders').select('*', { count: 'exact', head: true }).eq('status_packing', 'belum_packing'),
    // "Sudah Packing" = udah di-packing TAPI belum dikirim. Yang udah dikirim gak dihitung
    // di sini lagi (udah masuk hitungan "Sudah Dikirim" di bawah), biar gak keliatan dobel.
    supabase.from('orders').select('*', { count: 'exact', head: true }).eq('status_packing', 'sudah_packing').not('status_resi', 'in', '(dikirim,diterima)'),
    dikirimQuery,
  ]);
  if (belum.error || sudah.error || dikirim.error) return res.status(500).json({ error: 'Gagal mengambil ringkasan' });
  // Hitungan telat gagal jangan sampai bikin seluruh ringkasan dashboard ikut gagal.
  let late = { late_count: 0, critical_count: 0, soon_count: 0 };
  try { late = await countLate(); } catch (e) { console.error('Gagal hitung paket telat:', e.message); }
  res.json({ belum_packing: belum.count, sudah_packing: sudah.count, dikirim: dikirim.count, ...late, thresholds: thresholds() });
});

// Ringkasan jumlah pesanan per jasa kirim (Opsi Pengiriman), dipecah belum/sudah packing.
// Dipakai buat isi dropdown filter jasa kirim & chip breakdown di Dashboard.
//
// Dulu narik SEMUA baris orders ke Vercel (dipaginasi 1000/request) lalu dihitung di JS —
// lemot banget begitu jumlah pesanan udah ribuan, dan endpoint ini dipanggil di HAMPIR SETIAP
// interaksi Dashboard. Sekarang perhitungannya didelegasikan ke Postgres lewat RPC
// get_shipping_summary() (lihat migration-performance.sql) — cuma hasil ringkasannya aja
// yang dikirim balik, jauh lebih ringan & cepat.
router.get('/shipping-summary', requireAuth, async (req, res) => {
  const { data, error } = await supabase.rpc('get_shipping_summary');
  if (error) return res.status(500).json({ error: 'Gagal mengambil ringkasan jasa kirim: ' + error.message });

  const couriers = (data || []).map((row) => ({
    courier: row.courier,
    total: Number(row.total),
    belum_packing: Number(row.belum_packing),
    sudah_packing: Number(row.sudah_packing),
    dikirim: Number(row.dikirim),
  }));
  res.json({ couriers });
});

// Ringkasan per Platform (shopee, tiktok, dst) -- dipakai isi dropdown filter Platform di Dashboard.
router.get('/platform-summary', requireAuth, async (req, res) => {
  const { data, error } = await supabase.rpc('get_platform_summary');
  if (error) return res.status(500).json({ error: 'Gagal mengambil ringkasan platform: ' + error.message });

  const platforms = (data || []).map((row) => ({
    platform: row.platform,
    total: Number(row.total),
    belum_packing: Number(row.belum_packing),
    sudah_packing: Number(row.sudah_packing),
    dikirim: Number(row.dikirim),
  }));
  res.json({ platforms });
});

// Export pesanan ke Excel, difilter berdasarkan rentang tanggal import (maksimal 1 bulan / 31 hari).
// Dipakai kolom "imported_at" (timestamp asli, bukan teks bebas dari file marketplace) biar filternya akurat.
const EXPORT_MAX_RANGE_DAYS = 31;

router.get('/export', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) {
    return res.status(400).json({ error: 'Tanggal awal dan tanggal akhir wajib diisi' });
  }

  const fromDate = new Date(`${from}T00:00:00.000Z`);
  const toDate = new Date(`${to}T23:59:59.999Z`);
  if (isNaN(fromDate.getTime()) || isNaN(toDate.getTime())) {
    return res.status(400).json({ error: 'Format tanggal tidak valid' });
  }
  if (toDate < fromDate) {
    return res.status(400).json({ error: 'Tanggal akhir harus setelah atau sama dengan tanggal awal' });
  }
  const rangeDays = Math.ceil((toDate - fromDate) / (1000 * 60 * 60 * 24));
  if (rangeDays > EXPORT_MAX_RANGE_DAYS) {
    return res.status(400).json({ error: `Rentang tanggal maksimal ${EXPORT_MAX_RANGE_DAYS} hari (1 bulan)` });
  }

  const { data: orders, error } = await supabase
    .from('orders')
    .select('*')
    .gte('imported_at', fromDate.toISOString())
    .lte('imported_at', toDate.toISOString())
    .order('imported_at', { ascending: true });

  if (error) return res.status(500).json({ error: 'Gagal mengambil data pesanan untuk export' });

  const withNames = await attachPackedByNames(orders || []);

  const rows = withNames.map((o) => ({
    'No. Pesanan': o.no_pesanan,
    'Toko': o.toko || '',
    'Platform': o.platform || '',
    'Nama Logistik': o.opsi_pengiriman || '',
    'No. Resi': o.no_resi || '',
    'Nama': o.nama_pembeli || '',
    'SKU': o.sku || '',
    'Jumlah': o.jumlah || '',
    'Total Jumlah Pesanan': o.subtotal_pesanan || '',
    'No. CP 1': o.no_hp || '',
    'Negara/Wilayah': o.negara || '',
    'Provinsi': o.provinsi || '',
    'Kota': o.kota || '',
    'Kode Pos': o.kode_pos || '',
    'Alamat Lengkap 1': o.alamat || '',
    'Nama Panggilan Pembeli': o.nama_penerima || '',
    'Waktu Pemesanan': o.waktu_pesanan_dibuat || '',
    'Status Packing': o.status_packing === 'sudah_packing' ? 'Sudah Packing' : 'Belum Packing',
    'Di-packing Oleh': o.packed_by_name || '',
    'Waktu Packing': o.packed_at || '',
    'Status Resi': o.status_resi || '',
    'Tanggal Import ke Sistem': o.imported_at || '',
    'Pesanan Affiliate': o.is_affiliate ? 'Ya' : 'Tidak',
    'Nama Affiliate': o.affiliate_name || '',
    'Ongkir Affiliate': o.affiliate_ongkir ?? '',
    'Motif Produk Affiliate': o.affiliate_motif || '',
  }));

  const sheetData = rows.length ? rows : [{ 'Tidak ada data': 'Tidak ada pesanan pada rentang tanggal ini' }];
  const worksheet = XLSX.utils.json_to_sheet(sheetData);
  worksheet['!cols'] = [
    { wch: 20 }, { wch: 18 }, { wch: 12 }, { wch: 16 }, { wch: 20 }, { wch: 10 },
    { wch: 24 }, { wch: 10 }, { wch: 18 }, { wch: 16 }, { wch: 14 }, { wch: 16 },
    { wch: 20 }, { wch: 10 }, { wch: 40 }, { wch: 22 }, { wch: 20 },
    { wch: 16 }, { wch: 16 }, { wch: 20 }, { wch: 14 }, { wch: 20 },
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Pesanan');
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

  const filename = `flowmua-pesanan-${from}_sd_${to}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', buffer.length);
  res.send(buffer);
});

// Info potong stok inventory untuk satu pesanan -- KHUSUS admin & CS. Dulu hasil potong stok
// ditampilkan di layar scan packing; sekarang dipindah ke sini supaya tim packing gak
// kebanjiran info yang bukan urusan mereka. Data diambil dari stock_log (sumber auto_packing),
// lalu dibandingkan dengan SKU di pesanan buat nemuin SKU yang TIDAK terpotong.
router.get('/:id/stock', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'ID pesanan tidak valid' });

  const { data: order, error } = await supabase
    .from('orders').select('id, sku, jumlah, status_packing').eq('id', id).maybeSingle();
  if (error) return res.status(500).json({ error: 'Gagal mengambil pesanan' });
  if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });

  const lines = parseSkuLines(order);
  const { data: logs, error: logErr } = await supabase
    .from('stock_log')
    .select('product_id, change_qty, resulting_stock, created_at')
    .eq('order_id', id)
    .eq('source', 'auto_packing')
    .order('created_at', { ascending: true });
  if (logErr) return res.status(500).json({ error: 'Gagal mengambil riwayat stok: ' + logErr.message });

  const productIds = [...new Set((logs || []).map((l) => l.product_id))];
  let productById = {};
  if (productIds.length) {
    const { data: prods } = await supabase.from('products').select('id, sku, name').in('id', productIds);
    productById = Object.fromEntries((prods || []).map((p) => [p.id, p]));
  }

  const deducted = (logs || []).map((l) => ({
    sku: productById[l.product_id]?.sku || '-',
    name: productById[l.product_id]?.name || '',
    qty: Math.abs(l.change_qty),
    resulting_stock: l.resulting_stock,
    at: l.created_at,
  }));
  const deductedSkus = new Set(deducted.map((d) => String(d.sku).trim().toUpperCase()));
  const notDeducted = order.status_packing === 'sudah_packing'
    ? [...new Set(lines.map((l) => l.sku))].filter((sku) => !deductedSkus.has(String(sku).trim().toUpperCase()))
    : [];

  res.json({
    packed: order.status_packing === 'sudah_packing',
    no_sku: lines.length === 0,
    deducted,
    not_deducted: notDeducted,
  });
});

// Live sync: dipanggil otomatis oleh dashboard yang sedang terbuka (tiap ~2 menit, cuma kalau
// tab-nya kelihatan). Ngecek batch kecil resi yang paling lama belum dicek ke web kurir,
// lalu balikin daftar pesanan yang statusnya berubah (buat notifikasi "LIVE" di dashboard).
// Pesanan yang baru dicek < 15 menit lalu dilewati, jadi aman meski banyak dashboard kebuka.
router.post('/live-sync', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  try {
    const results = await runResiSync({
      maxPickup: Number(process.env.LIVE_SYNC_PICKUP || 12),
      maxTransit: Number(process.env.LIVE_SYNC_TRANSIT || 6),
      timeBudgetMs: 6500,
      concurrency: 6,
      requestTimeoutMs: 4500,
      minRecheckMinutes: Number(process.env.LIVE_SYNC_RECHECK_MINUTES || 15),
      actorId: req.user.id,
    });
    res.json({ ok: true, ...results, synced_at: new Date().toISOString() });
  } catch (e) {
    console.error('[live-sync] gagal:', e.message);
    res.status(500).json({ error: 'Gagal sinkronisasi resi: ' + e.message });
  }
});

// Cek status resi real-time ke ekspedisi terkait (on-demand, dipanggil pas CS klik tombol).
router.post('/:id/refresh-status', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const { data: order, error: fetchError } = await supabase
    .from('orders')
    .select('id, no_pesanan, sku, jumlah, status_packing, no_resi, opsi_pengiriman, status_resi')
    .eq('id', req.params.id)
    .maybeSingle();

  if (fetchError) return res.status(500).json({ error: 'Gagal mengambil data pesanan' });
  if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
  if (!order.no_resi) return res.status(400).json({ error: 'Pesanan ini belum memiliki No. Resi' });

  let tracked;
  try {
    tracked = await trackResi({ noResi: order.no_resi, opsiPengiriman: order.opsi_pengiriman });
  } catch (e) {
    return res.status(502).json({ error: e.userMessage || 'Gagal cek status resi' });
  }

  const now = new Date().toISOString();
  const updatePayload = {
    resi_courier_status: tracked.statusText,
    resi_last_checked_at: now,
    resi_history: tracked.history,
  };
  // Cuma timpa status_resi kalau hasil dari kurir bisa dipetakan, dan gak pernah "mundur"
  // dari diterima ke status lain (jaga-jaga kalau API kurirnya kasih data aneh).
  if (tracked.internalStatus && order.status_resi !== 'diterima') {
    updatePayload.status_resi = tracked.internalStatus;
    // Begitu ketauan statusnya 'dikirim' ATAU LANGSUNG 'diterima' (kejadian kalau baru
    // pertama kali dicek pas paketnya udah lama jalan/nyampe) dari kondisi awal
    // 'belum_dikirim', pasti udah dipickup kurir -- catat dikirim_at & pastikan
    // status_packing ikut kebawa maju, biar gak nyangkut keliatan "Sudah Packing" doang
    // padahal barangnya udah beneran dikirim/nyampe. Dicek cuma sekali (order.status_resi
    // === 'belum_dikirim') biar dikirim_at gak ketimpa jadi "sekarang" tiap kali di-refresh
    // ulang setelah pertama kali kedeteksi dikirim.
    if (
      (tracked.internalStatus === 'dikirim' || tracked.internalStatus === 'diterima') &&
      order.status_resi === 'belum_dikirim'
    ) {
      updatePayload.dikirim_at = now;
      updatePayload.status_packing = 'sudah_packing'; // sudah dikirim = pasti sudah kelar packing, meski belum pernah discan
    }
  }

  const { data: updated, error: updateError } = await supabase
    .from('orders')
    .update(updatePayload)
    .eq('id', req.params.id)
    .select('*')
    .maybeSingle();

  if (updateError) {
    console.error('Gagal update hasil cek status resi:', updateError);
    return res.status(500).json({ error: 'Gagal menyimpan hasil cek status: ' + updateError.message });
  }

  // Pesanan yang baru 'naik' ke sudah_packing lewat jalur ini (bukan scan) tetap harus motong stok.
  if (updatePayload.status_packing === 'sudah_packing' && order.status_packing !== 'sudah_packing') {
    try { await autoDeductStockForOrder(order, req.user.id); } catch (e) { console.error('Auto-deduct stok gagal:', e.message); }
  }

  const [withNames] = attachTrackingLinks(await attachPackedByNames([updated]));
  res.json({ ok: true, order: withNames, courier_code: tracked.courierCode });
});

// Admin/CS bisa update status resi manual (misal: "dikirim", "diterima")
router.patch('/:id/status-resi', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const { status_resi } = req.body;
  if (!['belum_dikirim', 'dikirim', 'diterima'].includes(status_resi)) {
    return res.status(400).json({ error: 'Status resi tidak valid' });
  }
  const payload = { status_resi };
  let prevOrder = null;
  if (status_resi === 'dikirim' || status_resi === 'diterima') {
    payload.status_packing = 'sudah_packing'; // sudah dikirim/diterima = pasti sudah kelar packing, meski belum pernah discan
    // dikirim_at cuma disetel kalau BELUM ada -- kalau pesanan ini sebelumnya udah ditandai
    // 'dikirim' terus sekarang dimajuin ke 'diterima', dikirim_at tetap nunjuk waktu PERTAMA
    // kali ketauan dikirim, bukan ketimpa jadi waktu sekarang tiap kali statusnya dimajuin.
    const { data: existingOrder, error: fetchError } = await supabase
      .from('orders').select('id, no_pesanan, sku, jumlah, status_packing, dikirim_at').eq('id', req.params.id).maybeSingle();
    if (fetchError) return res.status(500).json({ error: 'Gagal mengecek pesanan: ' + fetchError.message });
    if (!existingOrder?.dikirim_at) payload.dikirim_at = new Date().toISOString();
    prevOrder = existingOrder;
  }
  const { error } = await supabase.from('orders').update(payload).eq('id', req.params.id);
  if (error) return res.status(500).json({ error: 'Gagal memperbarui status resi' });
  if (prevOrder && prevOrder.status_packing !== 'sudah_packing') {
    try { await autoDeductStockForOrder(prevOrder, req.user.id); } catch (e) { console.error('Auto-deduct stok gagal:', e.message); }
  }
  res.json({ ok: true });
});

// Admin: tandai BANYAK pesanan sekaligus jadi "Sudah Packing" + "Sudah Dikirim" (versi massal
// dari tombol "Kirim (Bypass)" di modal detail). Dipakai dari checkbox di tabel Dashboard.
// Aturannya sama persis kayak PATCH /:id/status-resi dengan status_resi='dikirim':
//   - status_packing jadi 'sudah_packing'
//   - dikirim_at cuma disetel kalau belum ada
//   - stok auto-dipotong untuk pesanan yang sebelumnya BELUM sudah_packing
// Pesanan yang sudah 'dikirim'/'diterima' dilewati (gak ditimpa) dan dihitung di `skipped`.
const BULK_KIRIM_MAX = 200;
router.post('/bulk-kirim', requireAuth, requireRole('admin'), async (req, res) => {
  const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const ids = [...new Set(rawIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return res.status(400).json({ error: 'Pilih minimal 1 pesanan' });
  if (ids.length > BULK_KIRIM_MAX) {
    return res.status(400).json({ error: `Maksimal ${BULK_KIRIM_MAX} pesanan sekali kirim` });
  }

  const { data: found, error: fetchError } = await supabase
    .from('orders')
    .select('id, no_pesanan, sku, jumlah, status_packing, status_resi, dikirim_at')
    .in('id', ids);
  if (fetchError) return res.status(500).json({ error: 'Gagal mengecek pesanan: ' + fetchError.message });

  const targets = (found || []).filter((o) => !o.status_resi || o.status_resi === 'belum_dikirim');
  const skipped = ids.length - targets.length;
  if (!targets.length) return res.json({ ok: true, updated: 0, skipped, stock_errors: 0 });

  const nowIso = new Date().toISOString();
  const withoutTs = targets.filter((o) => !o.dikirim_at).map((o) => o.id);
  const withTs = targets.filter((o) => o.dikirim_at).map((o) => o.id);
  const base = { status_resi: 'dikirim', status_packing: 'sudah_packing' };

  if (withoutTs.length) {
    const { error } = await supabase.from('orders').update({ ...base, dikirim_at: nowIso }).in('id', withoutTs);
    if (error) return res.status(500).json({ error: 'Gagal memperbarui status resi: ' + error.message });
  }
  if (withTs.length) {
    const { error } = await supabase.from('orders').update(base).in('id', withTs);
    if (error) return res.status(500).json({ error: 'Gagal memperbarui status resi: ' + error.message });
  }

  let stockErrors = 0;
  for (const prev of targets) {
    if (prev.status_packing === 'sudah_packing') continue;
    try { await autoDeductStockForOrder(prev, req.user.id); } catch (e) {
      stockErrors += 1;
      console.error('Auto-deduct stok gagal (bulk kirim):', prev.no_pesanan, e.message);
    }
  }
  res.json({ ok: true, updated: targets.length, skipped, stock_errors: stockErrors });
});

// Hapus pesanan MASSAL (hard delete). KHUSUS ADMIN. Versi banyak-sekaligus dari DELETE /:id:
// riwayat scan ikut dihapus, riwayat stok TETAP disimpan (cuma dilepas dari pesanan).
// Dipakai dari checkbox di tabel Dashboard (tombol "Hapus yang dipilih").
const BULK_DELETE_MAX = 200;
router.post('/bulk-delete', requireAuth, requireRole('admin'), async (req, res) => {
  const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const ids = [...new Set(rawIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return res.status(400).json({ error: 'Pilih minimal 1 pesanan' });
  if (ids.length > BULK_DELETE_MAX) {
    return res.status(400).json({ error: `Maksimal ${BULK_DELETE_MAX} pesanan sekali hapus` });
  }

  const { data: found, error: findErr } = await supabase.from('orders').select('id, no_pesanan').in('id', ids);
  if (findErr) return res.status(500).json({ error: 'Gagal mengecek pesanan: ' + findErr.message });
  const foundIds = (found || []).map((o) => o.id);
  const notFound = ids.length - foundIds.length;
  if (!foundIds.length) return res.json({ ok: true, deleted: 0, not_found: notFound });

  const { error: scanLogErr } = await supabase.from('scan_log').delete().in('order_id', foundIds);
  if (scanLogErr) return res.status(500).json({ error: 'Gagal menghapus riwayat scan terkait: ' + scanLogErr.message });

  const { error: stockLogErr } = await supabase.from('stock_log').update({ order_id: null }).in('order_id', foundIds);
  if (stockLogErr) return res.status(500).json({ error: 'Gagal melepas riwayat stok dari pesanan: ' + stockLogErr.message });

  const { error: delErr } = await supabase.from('orders').delete().in('id', foundIds);
  if (delErr) {
    console.error('Gagal hapus massal pesanan', delErr);
    return res.status(500).json({ error: 'Gagal menghapus pesanan: ' + delErr.message });
  }
  res.json({ ok: true, deleted: foundIds.length, not_found: notFound });
});

// Set/ubah manual siapa yang packing pesanan ini (dipakai di Tracking). Ini buat nutupin
// kasus "Di-packing Oleh: N/A" -- pesanan yang ditandai sudah packing secara OTOMATIS (lewat
// import "Kirim Pesanan" atau cek resi kurir), bukan lewat scan asli di menu Scan Packing,
// jadi kolom packed_by-nya kosong. Bisa juga dipakai admin/CS buat koreksi kalau salah orang.
// Sengaja juga dipakai buat "ngasih kredit" performa packing ke packer yang dipilih manual di
// sini walau pesanannya gak pernah discan asli -- lihat sinkronisasi scan_log di bawah.
router.patch('/:id/packed-by', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const raw = req.body?.packed_by;
  const packerId = raw === '' || raw === null || raw === undefined ? null : Number(raw);
  if (packerId !== null && !Number.isInteger(packerId)) {
    return res.status(400).json({ error: 'Packer tidak valid' });
  }
  if (packerId !== null) {
    const { data: packer, error: packerErr } = await supabase.from('users').select('id').eq('id', packerId).maybeSingle();
    if (packerErr) return res.status(500).json({ error: 'Gagal memvalidasi packer' });
    if (!packer) return res.status(400).json({ error: 'User packer tidak ditemukan' });
  }

  const { data: order, error: findErr } = await supabase
    .from('orders')
    .select('id, packed_at, status_packing, no_resi, no_pesanan, sku, jumlah')
    .eq('id', req.params.id)
    .maybeSingle();
  if (findErr) return res.status(500).json({ error: 'Gagal mencari pesanan' });
  if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });

  const payload = { packed_by: packerId };
  if (packerId !== null) {
    // Kalau belum pernah ada waktu packing (misal pesanan ini ditandai lewat import "Kirim
    // Pesanan"), catat sekarang sebagai waktu packing-nya. Kalau SUDAH ada packed_at
    // (misal dari scan asli sebelumnya), jangan ditimpa -- cuma nama packernya yang dikoreksi.
    if (!order.packed_at) payload.packed_at = new Date().toISOString();
    if (order.status_packing !== 'sudah_packing') payload.status_packing = 'sudah_packing';
  }

  const { data: updated, error: updErr } = await supabase
    .from('orders')
    .update(payload)
    .eq('id', order.id)
    .select('*')
    .maybeSingle();
  if (updErr) return res.status(500).json({ error: 'Gagal memperbarui data packer: ' + updErr.message });

  if (packerId !== null && order.status_packing !== 'sudah_packing') {
    try { await autoDeductStockForOrder(order, req.user.id); } catch (e) { console.error('Auto-deduct stok gagal:', e.message); }
  }

  // Ikut sinkronin scan_log biar rekap "Performa Packing" (dihitung dari scan_log, BUKAN dari
  // orders.packed_by -- lihat get_packing_performance() di migration-performance.sql) ikut
  // kekoreksi juga, gak cuma tampilan "Di-packing Oleh" doang.
  if (packerId !== null) {
    // Coba update dulu baris scan_log 'ok' yang udah ada buat pesanan ini (kasus koreksi salah
    // orang dari scan asli). scan_log cuma nyimpen 1 baris result='ok' per pesanan (lihat
    // komentar di packing.js), jadi aman dicari via order_id+result tanpa ambigu.
    const { data: syncedRows, error: scanSyncErr } = await supabase
      .from('scan_log')
      .update({ user_id: packerId })
      .eq('order_id', order.id)
      .eq('result', 'ok')
      .select('id');
    if (scanSyncErr) {
      console.error('Gagal sinkron scan_log setelah koreksi packed_by:', scanSyncErr.message);
    } else if (!syncedRows || syncedRows.length === 0) {
      // Gak ada baris buat di-update -- pesanan ini emang belum pernah discan asli (auto-marked
      // lewat import/cek resi). Tetap dibikinin baris scan_log baru, biar packer yang dipilih
      // admin/CS di sini ikut kehitung di Performa Packing juga (permintaan: "meski gak discan,
      // kalau diubah sama admin ikut ke ubah performanya"). Waktunya dipakein packed_at (bukan
      // waktu sekarang), biar jatuh di tanggal yang sama kayak "Waktu Packing" yang ditampilkan.
      const { error: scanInsertErr } = await supabase.from('scan_log').insert({
        order_id: order.id,
        user_id: packerId,
        scanned_value: updated.no_resi || updated.no_pesanan || String(order.id),
        result: 'ok',
        created_at: updated.packed_at || new Date().toISOString(),
      });
      if (scanInsertErr) console.error('Gagal bikin scan_log baru setelah set packed_by manual:', scanInsertErr.message);
    }
  }

  const [withNames] = attachTrackingLinks(await attachPackedByNames([updated]));
  res.json({ ok: true, order: withNames });
});

// Hapus pesanan secara manual. KHUSUS ADMIN -- dipakai buat bersihin baris hasil salah
// import (misal file yang diimport kosong/rusak sebagian kolomnya) tanpa perlu buka
// Supabase langsung. Ini hard delete (bukan soft delete/arsip), jadi sengaja dibatasi
// admin doang dan frontend-nya wajib nampilin konfirmasi yang jelas sebelum manggil ini.
router.delete('/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { data: order, error: findErr } = await supabase
    .from('orders')
    .select('id, no_pesanan, status_packing')
    .eq('id', req.params.id)
    .maybeSingle();
  if (findErr) return res.status(500).json({ error: 'Gagal mencari pesanan' });
  if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan. Kemungkinan sudah dihapus.' });

  // Bersihin scan_log yang nunjuk ke order ini juga, biar gak ada baris log "nyantol" ke
  // order_id yang udah gak ada (bisa bikin rekap Performa Packing salah hitung/nyangkut).
  const { error: scanLogErr } = await supabase.from('scan_log').delete().eq('order_id', order.id);
  if (scanLogErr) return res.status(500).json({ error: 'Gagal menghapus riwayat scan terkait pesanan ini' });

  // Pesanan yang sudah di-packing punya baris stock_log (auto_packing) yang FK-nya nunjuk ke
  // order ini -- itu penyebab hapus gagal. Riwayat stok TETAP disimpan, cuma dilepas dari order.
  const { error: stockLogErr } = await supabase.from('stock_log').update({ order_id: null }).eq('order_id', order.id);
  if (stockLogErr) return res.status(500).json({ error: 'Gagal melepas riwayat stok dari pesanan: ' + stockLogErr.message });

  const { error: delErr } = await supabase.from('orders').delete().eq('id', order.id);
  if (delErr) {
    console.error('Gagal hapus pesanan', order.id, delErr);
    return res.status(500).json({ error: delErr.message });
  }

  res.json({ ok: true, no_pesanan: order.no_pesanan });
});

module.exports = router;
