const user = requireLogin(['admin', 'cs']);
let PANEL_TABS = ['dashboard', 'import', 'cek-status', 'export', 'performance', 'affiliate', 'estimasi', 'konfigurasi', 'retur', 'todo', 'invoice'];
if (user && user.role === 'admin') PANEL_TABS.push('kirim-pesanan', 'users', 'jadwal');

// ---------- Dashboard state (harus dideklarasi sebelum showPanel() dipanggil di bawah) ----------
const DASHBOARD_PAGE_LIMIT = 30;
let dashboardPage = 1;
let dashboardStatus = 'belum_packing'; // belum_packing | sudah_packing -- diganti klik stat card
let dashboardCourierFilter = ''; // opsi_pengiriman yang lagi difilter, kosong = semua
let dashboardPlatformFilter = ''; // platform yang lagi difilter, kosong = semua
let dashboardSort = 'default'; // default | opsi_pengiriman | platform
let dashboardSearchQuery = ''; // No. Resi / No. Pesanan yang lagi dicari di tabel dashboard
let dashboardSearchTimer = null;
// Tanggal (kalender WIB, format YYYY-MM-DD) yang lagi dipilih buat lihat "Sudah Dikirim".
// Defaultnya hari ini -- CS/admin bisa ganti ke tanggal lain (misal "Kemarin") lewat filter
// tanggal yang cuma muncul pas dashboardStatus === 'dikirim'. Dipakai bareng buat query
// /orders/summary (angka di stat card) & /orders (daftar tabel) biar dua-duanya selalu
// nunjuk ke tanggal yang sama.
let dashboardDikirimDate = todayWIBDateStr();

// "Hari ini" versi kalender WIB (UTC+7), BUKAN kalender UTC lokal browser/server -- biar
// konsisten sama gimana tim CS/admin mikirin "hari ini" pas kerja (lihat juga
// wibDayBoundsUTC() di api/_lib/routes/orders.js, backend pakai logika yang sama).
function todayWIBDateStr() {
  return new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
// Label tanggal buat ditampilin ke user (contoh: "9 Agustus 2026"). Sengaja diparse pakai
// jam UTC 00:00 + timeZone:'UTC' biar gak kegeser mundur/maju sehari akibat timezone lokal
// browser -- dateStr di sini murni tanggal kalender (YYYY-MM-DD), bukan timestamp beneran.
function formatWIBDateLabel(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
// "2026-12-10" -> "10 Des 2026". Dipakai di kalender dan keterangan periode.
function formatShortDate(dateStr, withYear = true) {
  const opts = { day: 'numeric', month: 'short', timeZone: 'UTC' };
  if (withYear) opts.year = 'numeric';
  return new Date(`${dateStr}T00:00:00Z`).toLocaleDateString('id-ID', opts);
}
// Rentang tanggal yang enak dibaca: "11 Nov – 10 Des 2026" (tahun pertama ditulis hanya kalau beda).
function formatDateRange(from, to) {
  if (!from || !to) return formatShortDate(from || to);
  if (from === to) return formatShortDate(from);
  return `${formatShortDate(from, from.slice(0, 4) !== to.slice(0, 4))} – ${formatShortDate(to)}`;
}
// Label periode dari server untuk rentang custom masih "2026-12-01 s/d 2026-12-10"; di layar ditulis sebagai tanggal biasa.
function prettyRangeLabel(label) {
  const m = /^(\d{4}-\d{2}-\d{2}) s\/d (\d{4}-\d{2}-\d{2})$/.exec(String(label || ''));
  return m ? formatDateRange(m[1], m[2]) : (label || '');
}
let shippingSummaryLastLoaded = 0; // timestamp ms — biar gak narik ulang di SETIAP interaksi dashboard
const SHIPPING_SUMMARY_TTL_MS = 60000; // cache 60 detik, jasa kirim gak berubah tiap detik
let dashboardShippingSummary = []; // hasil /orders/shipping-summary, dipakai isi dropdown & chip
let courierChipsShowAll = false; // false = sembunyikan kurir yang isinya 0 di balik "+N lainnya"
let platformSummaryLastLoaded = 0; // timestamp ms, sama alasannya kayak shippingSummaryLastLoaded
let dashboardPlatformSummary = []; // hasil /orders/platform-summary, dipakai isi dropdown filter Platform
// Penanda request terbaru. Tiap loadDashboard() naikin angka ini; response dari request
// lama (yang telat nyampe) dibuang biar gak menimpa tampilan yang lebih baru.
// PENTING: harus di sini (atas), bukan di dekat loadDashboard -- showPanel() dipanggil di
// bawah sebelum baris-baris di bawah ke-eksekusi, jadi kalau let-nya di bawah kena TDZ.
let dashboardReqSeq = 0;
let dashboardSummaryCache = null; // { data, dikirimDate } hasil /orders/summary terakhir
let shippingSummaryInflight = null;
let platformSummaryInflight = null;
let dashboardSelectedIds = new Set(); // id pesanan yang dicentang buat Kirim (Bypass) massal (admin)
let dashboardSelectionSig = ''; // penanda filter aktif; kalau berubah, centangan direset
let dashboardOrdersById = {}; // cache order dari halaman yang lagi ditampilin, dipakai buat modal detail pesanan (klik baris) tanpa nembak API lagi

// ---------- Performa Packing state (harus dideklarasi sebelum showPanel() dipanggil di bawah) ----------
const PERF_LIVE_REFRESH_MS = 20000; // auto-refresh tiap 20 detik pas mode "Real Time"
let perfState = { preset: 'realtime', from: null, to: null };
let perfLiveTimer = null;
// Baris packer mana aja yang lagi di-expand (breakdown per kurir). Dipertahankan lintas
// re-render (bukan lokal ke satu render) supaya pas mode Real Time auto-refresh tiap
// beberapa detik, baris yang lagi dibuka gak ke-collapse balik. Dikunci ke user_id
// (bukan index urutan), soalnya urutan ranking bisa berubah antar refresh.
// PENTING: harus dideklarasi di sini (bukan di bawah deket togglePackerDetail), soalnya
// showPanel() bisa langsung manggil initPerformance() di awal (kalau URL-nya
// ?tab=performance) -- kalau perfExpandedUsers dideklarasi pakai const di bawah baru,
// baris itu belum ke-eksekusi pas dipanggil duluan, jadi kena ReferenceError TDZ dan
// bikin seluruh script berhenti jalan (makanya macet di "Memuat data...").
const perfExpandedUsers = new Set();
let calStates = {
  perf: { viewDate: new Date(), rangeStart: null, rangeEnd: null },
  export: { viewDate: new Date(), rangeStart: null, rangeEnd: null },
  affiliate: { viewDate: new Date(), rangeStart: null, rangeEnd: null },
  estimasi: { viewDate: new Date(), rangeStart: null, rangeEnd: null },
  estexport: { viewDate: new Date(), rangeStart: null, rangeEnd: null },
  retur: { viewDate: new Date(), rangeStart: null, rangeEnd: null }, // rentang tanggal Daftar retur (js/retur.js)
};

// ---------- Export Data state (harus dideklarasi sebelum showPanel() dipanggil di bawah) ----------
let exportRange = { from: null, to: null };

// ---------- Affiliate state (harus dideklarasi sebelum showPanel() dipanggil di bawah) ----------
let affiliateState = { preset: 'this_month', from: null, to: null };
const affiliateExpanded = new Set(); // nama affiliate yang lagi di-expand detailnya

// ---------- Estimasi Penghasilan state (harus dideklarasi sebelum showPanel() dipanggil di bawah) ----------
let estimasiState = { preset: 'this_month', from: null, to: null };
let estimasiDay = null; // 'YYYY-MM-DD' kalau lagi fokus ke satu hari dari Rekap Harian
let estimasiExportRange = { from: null, to: null }; // rentang kartu "Export Estimasi ke Excel" (terpisah dari periode tampilan)
let estimasiPage = 1;
let estimasiTotalPages = 1;
let estimasiReqSeq = 0; // buang response ringkasan lama yang telat nyampe
let estimasiOrdersSeq = 0; // sama, buat daftar pesanan

if (user) {
  const tab = getTabFromUrl();
  // Ditunda 1 microtask: biar seluruh script (semua let/const di bawah) selesai ke-eksekusi
  // dulu sebelum showPanel() jalan -- kalau enggak, variabel yang dideklarasi di bawah kena
  // ReferenceError (TDZ) dan dashboard nyangkut di "Memuat..." sampai user klik menu lain.
  Promise.resolve().then(() => showPanel(PANEL_TABS.includes(tab) ? tab : 'dashboard'));
}

function getTabFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const t = params.get('tab');
  return PANEL_TABS.includes(t) ? t : 'dashboard';
}

function showPanel(name) {
  if (['users', 'kirim-pesanan', 'jadwal'].includes(name) && user.role !== 'admin') name = 'dashboard';
  ['dashboard', 'import', 'kirim-pesanan', 'cek-status', 'export', 'performance', 'affiliate', 'estimasi', 'konfigurasi', 'retur', 'todo', 'jadwal', 'invoice', 'users'].forEach((t) => {
    const el = document.getElementById('panel-' + t);
    if (el) el.style.display = t === name ? 'block' : 'none';
  });
  renderAppShell(name);
  if (name === 'dashboard') loadDashboard();
  if (name === 'users') loadUsers();
  if (name === 'export') initExportDefaults();
  if (name === 'performance') initPerformance();
  else stopPerfLiveRefresh();
  if (name === 'affiliate') initAffiliate();
  if (name === 'estimasi') initEstimasi();
  if (name === 'konfigurasi') loadKonfigurasi();
  if (name === 'retur' && typeof initRetur === 'function') initRetur(); // js/retur.js
  if (name === 'todo' && typeof initTodo === 'function') initTodo(); // js/todo.js
  if (name === 'jadwal' && typeof initJadwal === 'function') initJadwal(); // js/jadwal.js
  if (name === 'invoice' && typeof initInvoice === 'function') initInvoice(); // js/invoice.js
  if (name === 'kirim-pesanan') populatePackerSelect('kirimPesananPackerSelect');
}

// ---------- "Packing oleh" (dipakai di Kirim Pesanan & Tracking, biar gak N/A terus) ----------
let packerOptionsCache = null; // { id, full_name, role }[] -- di-cache 1x per sesi halaman

async function getPackerOptions() {
  if (packerOptionsCache) return packerOptionsCache;
  try {
    const data = await api('/users/packers');
    packerOptionsCache = data.users || [];
  } catch (e) {
    packerOptionsCache = [];
  }
  return packerOptionsCache;
}

// Isi ulang <select> dengan daftar packer, sambil pertahankan opsi placeholder di paling atas.
async function populatePackerSelect(selectId, selectedId) {
  const el = document.getElementById(selectId);
  if (!el) return;
  const placeholder = el.options[0] ? el.options[0].outerHTML : '<option value="">-- Pilih --</option>';
  const packers = await getPackerOptions();
  el.innerHTML = placeholder + packers.map((p) =>
    `<option value="${p.id}" ${selectedId && Number(selectedId) === p.id ? 'selected' : ''}>${p.full_name}${p.role === 'admin' ? ' (Admin)' : ''}</option>`
  ).join('');
}

// ---------- Dashboard ----------
// Field "sku" di database formatnya digabung per-baris SKU, contoh: "CB5XL x10, CB1XL x10"
// (lihat buildRowsFromFile di api/_lib/routes/import.js). Kalau pesanannya banyak motif,
// nampilin ini apa adanya (baris demi baris polos) kelihatan berantakan/spam. Function di
// bawah misahin tiap SKU + jumlahnya jadi "chip" kecil yang rapi & wrap otomatis kalau
// motifnya banyak -- dipakai di tabel dashboard & modal detail pesanan.
function parseSkuEntries(skuRaw) {
  const str = String(skuRaw || '').trim();
  if (!str) return [];
  return str.split(',').map((part) => {
    const trimmed = part.trim();
    const m = trimmed.match(/^(.*?)\s+x(\d+)$/i);
    return m ? { kode: m[1].trim(), jumlah: m[2] } : { kode: trimmed, jumlah: null };
  }).filter((e) => e.kode);
}
// Tampilan "chip" (dipakai di tabel & modal) -- tiap SKU + jumlah jadi kotak kecil terpisah,
// wrap otomatis ke baris baru kalau motifnya banyak, jadi gak numpuk kayak daftar teks polos.
function formatSkuChips(skuRaw) {
  const entries = parseSkuEntries(skuRaw);
  if (!entries.length) return '-';
  return `<div class="sku-chip-list">${entries.map((e) =>
    `<span class="sku-chip">${e.kode}${e.jumlah ? ` <span class="sku-chip-qty">&times;${e.jumlah}</span>` : ''}</span>`
  ).join('')}</div>`;
}
// Total jumlah barang dari seluruh motif dalam satu pesanan (buat kolom "Jumlah" ringkas).
function totalSkuJumlah(skuRaw, fallback) {
  const entries = parseSkuEntries(skuRaw);
  if (!entries.length) return fallback || '-';
  const sum = entries.reduce((s, e) => s + (parseInt(e.jumlah, 10) || 0), 0);
  return sum || fallback || '-';
}
// Versi ringkas satu baris (dipakai di card Tracking) -- tetap kompak, gak makan tempat.
function formatSkuInline(skuRaw) {
  const entries = parseSkuEntries(skuRaw);
  if (!entries.length) return '-';
  return entries.map((e) => e.jumlah ? `${e.kode} &times;${e.jumlah}` : e.kode).join(', ');
}
// Format angka jadi "Rp1.234.567" (pemisah ribuan titik, tanpa desimal) -- data mentahnya
// dari file export marketplace sering ada ".00" di belakang (contoh: "572892.00").
function formatRupiah(raw) {
  const str = String(raw || '').trim();
  if (!str || str === '-') return '-'; // "-" = harga memang tidak ada (pesanan Advance Fulfilment)
  const num = Number(str.replace(/,/g, ''));
  if (isNaN(num)) return 'Rp' + str;
  return 'Rp' + Math.round(num).toLocaleString('id-ID');
}

// Kolom tabel beda dikit tergantung status yang lagi dilihat: "belum packing" fokus ke
// deadline (biar gampang kejar target kirim), "sudah packing" fokus ke siapa & kapan dipacking.
// Kolom "Diimpor Oleh" & "Waktu Import" cuma buat log siapa yang input data & jam berapa --
// khusus role admin (CS gak perlu tau ini, jadi kolomnya gak dimasukin sama sekali kalau
// bukan admin, bukan cuma disembunyiin lewat CSS).
const BELUM_PACKING_IMPORT_LOG_COLUMNS = [
  { label: 'Diimport Oleh', render: (o) => o.imported_by_name || 'N/A' },
  { label: 'Waktu Import', render: (o) => (o.imported_at ? new Date(o.imported_at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-') },
];

// Badge kecil "Affiliate" ditempel di sebelah No. Pesanan biar pesanan affiliate (dikirim
// gratis/sample ke affiliate, ongkirnya ditanggung toko -- lihat migration-affiliate.sql)
// keliatan beda sekilas dari pesanan biasa tanpa harus buka detail satu-satu.
function affiliateTag(o) {
  return o.is_affiliate ? '<span class="badge badge-dark tag-inline">Affiliate</span>' : '';
}

const DASHBOARD_COLUMNS = {
  belum_packing: [
    { label: 'No. Pesanan', render: (o) => `${o.no_pesanan} ${affiliateTag(o)} ${lateBadge(o.late, { tag: true })}` },
    { label: 'Toko', render: (o) => o.toko || '-' },
    { label: 'Platform', render: (o) => platformLabel(o.platform) || '-' },
    { label: 'No. Resi', render: (o) => o.no_resi || '-' },
    { label: 'Jasa Kirim', render: (o) => o.opsi_pengiriman || '-' },
    { label: 'Penerima', render: (o) => o.nama_penerima || '-' },
    { label: 'Waktu Pesanan', render: (o) => o.waktu_pesanan_dibuat || '-' },
    { label: 'SKU', render: (o) => formatSkuChips(o.sku) },
    { label: 'Jumlah', render: (o) => totalSkuJumlah(o.sku, o.jumlah) },
    { label: 'Subtotal', render: (o) => formatRupiah(o.subtotal_pesanan) },
    ...(user && user.role === 'admin' ? BELUM_PACKING_IMPORT_LOG_COLUMNS : []),
  ],
  sudah_packing: [
    { label: 'No. Pesanan', render: (o) => `${o.no_pesanan} ${affiliateTag(o)} ${lateBadge(o.late, { tag: true })}` },
    { label: 'Toko', render: (o) => o.toko || '-' },
    { label: 'Platform', render: (o) => platformLabel(o.platform) || '-' },
    { label: 'No. Resi', render: (o) => o.no_resi || '-' },
    { label: 'Jasa Kirim', render: (o) => o.opsi_pengiriman || '-' },
    { label: 'Penerima', render: (o) => o.nama_penerima || '-' },
    { label: 'Dipacking Oleh', render: (o) => o.packed_by_name || 'N/A' },
    { label: 'Waktu Packing', render: (o) => (o.packed_at ? new Date(o.packed_at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-') },
    { label: 'SKU', render: (o) => formatSkuChips(o.sku) },
    { label: 'Jumlah', render: (o) => totalSkuJumlah(o.sku, o.jumlah) },
    { label: 'Subtotal', render: (o) => formatRupiah(o.subtotal_pesanan) },
  ],
  telat: [
    { label: 'Umur', render: (o) => lateBadge(o.late) || '-' },
    { label: 'No. Pesanan', render: (o) => `${o.no_pesanan} ${affiliateTag(o)}` },
    { label: 'Toko', render: (o) => o.toko || '-' },
    { label: 'Platform', render: (o) => platformLabel(o.platform) || '-' },
    { label: 'No. Resi', render: (o) => o.no_resi || '-' },
    { label: 'Jasa Kirim', render: (o) => o.opsi_pengiriman || '-' },
    { label: 'Penerima', render: (o) => o.nama_penerima || '-' },
    { label: 'Waktu Pesanan', render: (o) => o.waktu_pesanan_dibuat || '-' },
    { label: 'Status Packing', render: (o) => packingBadgeSmall(o.status_packing) },
    { label: 'SKU', render: (o) => formatSkuChips(o.sku) },
    { label: 'Jumlah', render: (o) => totalSkuJumlah(o.sku, o.jumlah) },
  ],
  dikirim: [
    { label: 'No. Pesanan', render: (o) => `${o.no_pesanan} ${affiliateTag(o)}` },
    { label: 'Toko', render: (o) => o.toko || '-' },
    { label: 'Platform', render: (o) => platformLabel(o.platform) || '-' },
    { label: 'No. Resi', render: (o) => o.no_resi || '-' },
    { label: 'Jasa Kirim', render: (o) => o.opsi_pengiriman || '-' },
    { label: 'Penerima', render: (o) => o.nama_penerima || '-' },
    { label: 'Kota/Kabupaten', render: (o) => o.kota || '-' },
    { label: 'Dipacking Oleh', render: (o) => o.packed_by_name || 'N/A' },
    { label: 'Waktu Dikirim', render: (o) => (o.dikirim_at ? new Date(o.dikirim_at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-') },
  ],
};

// Diklik dari stat card "Belum Packing" / "Sudah Packing" -> ganti daftar pesanan yang ditampilkan
// tanpa perlu cek satu-satu di menu lain.
function setDashboardStatus(status) {
  if (dashboardStatus === status) { loadDashboard(1); return; }
  dashboardStatus = status;
  dashboardCourierFilter = '';
  dashboardPlatformFilter = '';
  dashboardSort = 'default';
  dashboardSearchQuery = '';
  document.getElementById('courierFilterSelect').value = '';
  document.getElementById('platformFilterSelect').value = '';
  document.getElementById('sortSelect').value = 'default';
  document.getElementById('ordersSearchInput').value = '';
  document.getElementById('statCardBelum').classList.toggle('active', status === 'belum_packing');
  document.getElementById('statCardSudah').classList.toggle('active', status === 'sudah_packing');
  document.getElementById('statCardDikirim').classList.toggle('active', status === 'dikirim');
  document.getElementById('statCardTelat').classList.toggle('active', status === 'telat');
  // Balik ke "hari ini" tiap kali masuk/pindah ke tab Sudah Dikirim, biar gak nyangkut di
  // tanggal lama yang mungkin pernah dipilih sebelumnya (lihat komentar dashboardDikirimDate).
  if (status === 'dikirim') dashboardDikirimDate = todayWIBDateStr();
  document.getElementById('dikirimDateFilter').style.display = status === 'dikirim' ? 'inline-flex' : 'none';
  document.getElementById('dikirimDateInput').value = dashboardDikirimDate;
  loadDashboard(1);
}

// Dipanggil pas CS/admin ganti tanggal manual lewat input date.
function onDikirimDateChange(value) {
  if (!value) return;
  dashboardDikirimDate = value;
  loadDashboard(1);
}

// Tombol pintas "Hari Ini" (daysAgo=0) / "Kemarin" (daysAgo=1), dihitung dari kalender WIB.
function pickDikirimQuickDate(daysAgo) {
  const wibNow = new Date(Date.now() + 7 * 60 * 60 * 1000);
  wibNow.setUTCDate(wibNow.getUTCDate() - daysAgo);
  dashboardDikirimDate = wibNow.toISOString().slice(0, 10);
  document.getElementById('dikirimDateInput').value = dashboardDikirimDate;
  loadDashboard(1);
}

function onCourierFilterChange() {
  dashboardCourierFilter = document.getElementById('courierFilterSelect').value;
  loadDashboard(1);
}

function onPlatformFilterChange() {
  dashboardPlatformFilter = document.getElementById('platformFilterSelect').value;
  loadDashboard(1);
}

function onSortChange() {
  dashboardSort = document.getElementById('sortSelect').value;
  loadDashboard(1);
}

// Cari No. Resi / No. Pesanan di tabel dashboard, langsung jalan pas ngetik (di-debounce
// 400ms biar gak nembak API tiap huruf) atau instan pas tekan Enter.
function onOrdersSearchInput(immediate) {
  clearTimeout(dashboardSearchTimer);
  const value = document.getElementById('ordersSearchInput').value.trim();
  if (immediate) {
    dashboardSearchQuery = value;
    loadDashboard(1);
    return;
  }
  dashboardSearchTimer = setTimeout(() => {
    dashboardSearchQuery = value;
    loadDashboard(1);
  }, 400);
}

// Penanda request terbaru. Tiap loadDashboard() naikin angka ini; response dari request
// lama (yang telat nyampe) dibuang biar gak menimpa tampilan yang lebih baru.

function setOrdersLoading(on) {
  const tb = document.getElementById('pendingTable');
  if (!tb) return;
  // Pertama kali (tabel masih kosong): tampilkan kerangka (skeleton) supaya halaman terasa
  // langsung "hidup" & layout gak loncat. Setelahnya cukup redupkan tabel yang lama.
  if (on && !tb.children.length) {
    const cols = (DASHBOARD_COLUMNS[dashboardStatus] || []).length || 6;
    document.getElementById('ordersThead').innerHTML = '<tr>' + '<th>&nbsp;</th>'.repeat(cols) + '</tr>';
    tb.innerHTML = Array.from({ length: 8 }, () => '<tr class="skel-row">' + '<td><span class="skel"></span></td>'.repeat(cols) + '</tr>').join('');
  }
  tb.classList.toggle('is-loading', !!on);
}

// Cache hasil /orders/summary terakhir + helper buat nampilin angka stat card & banner telat.
function applyDashboardSummary(summary, status) {
  if (!summary) return;
  document.getElementById('countBelum').textContent = summary.belum_packing;
  document.getElementById('countSudah').textContent = summary.sudah_packing;
  document.getElementById('countDikirim').textContent = summary.dikirim;
  document.getElementById('countTelat').textContent = summary.late_count ?? 0;
  const lateHours = summary.thresholds ? summary.thresholds.late_hours : 24;
  document.getElementById('telatStatLabelHint').textContent = `> ${lateHours} jam`;
}

async function loadDashboard(page = 1, opts = {}) {
  const reqId = ++dashboardReqSeq;
  dashboardPage = Math.max(1, page);

  // Snapshot semua state di awal -- jangan baca ulang setelah await, karena user bisa
  // pindah tab/filter saat request masih jalan.
  const status = dashboardStatus;
  const courierFilter = dashboardCourierFilter;
  const platformFilter = dashboardPlatformFilter;
  const searchQuery = dashboardSearchQuery;
  const dikirimDate = dashboardDikirimDate;
  const sortMode = dashboardSort;
  const pageNow = dashboardPage;

  setOrdersLoading(true);
  try {
    const needsShippingSummary = !shippingSummaryLastLoaded || (Date.now() - shippingSummaryLastLoaded) > SHIPPING_SUMMARY_TTL_MS;
    const needsPlatformSummary = !platformSummaryLastLoaded || (Date.now() - platformSummaryLastLoaded) > SHIPPING_SUMMARY_TTL_MS;

    let sortParam = sortMode === 'opsi_pengiriman'
      ? 'opsi_pengiriman'
      : sortMode === 'platform'
        ? 'platform'
        : sortMode === 'packed_by'
          ? 'packed_by'
          : status === 'sudah_packing' ? 'packed_at_desc' : status === 'dikirim' ? 'dikirim_desc' : 'default';
    const params = new URLSearchParams({ sort: sortParam, limit: DASHBOARD_PAGE_LIMIT, page: pageNow });
    if (status === 'dikirim') {
      params.set('status_resi', 'dikirim');
      params.set('dikirim_date', dikirimDate);
    } else if (status === 'telat') params.set('late', '1');
    else params.set('status_packing', status);
    if (courierFilter) params.set('opsi_pengiriman', courierFilter);
    if (platformFilter) params.set('platform', platformFilter);
    if (searchQuery) params.set('q', searchQuery);

    // Semua request jalan PARALEL tapi dirender MASING-MASING begitu datang -- tabel (yang paling
    // penting) gak lagi nunggu summary / ringkasan kurir / ringkasan platform yang lebih lambat.
    // Dulu semuanya di-Promise.all barengan, jadi satu request lambat = seluruh dashboard delay.
    const listPromise = api(`/orders?${params.toString()}`);

    // Angka stat card: ganti halaman (pagination) gak perlu narik ulang kalau tanggalnya sama.
    const reuseSummary = opts.skipSummary && dashboardSummaryCache && dashboardSummaryCache.dikirimDate === dikirimDate;
    if (reuseSummary) {
      applyDashboardSummary(dashboardSummaryCache.data, status);
    } else {
      apiSWR(`/orders/summary?dikirim_date=${dikirimDate}`, (summary, fromCache) => {
        if (!fromCache) dashboardSummaryCache = { data: summary, dikirimDate };
        if (reqId === dashboardReqSeq) applyDashboardSummary(summary, status);
      }).catch((e) => console.error(e)); // summary gagal gak boleh bikin tabel ikut gagal
    }

    // Dropdown/chip kurir & platform: di-refresh di belakang layar, UI langsung update begitu datang.
    if (needsShippingSummary) loadShippingSummary();
    if (needsPlatformSummary) loadPlatformSummary();

    // Label & judul langsung diganti tanpa nunggu data apa pun.
    document.getElementById('dikirimStatLabelDate').textContent =
      dikirimDate === todayWIBDateStr() ? 'Hari ini' : formatWIBDateLabel(dikirimDate);
    renderCourierChips();

    const titleEl = document.getElementById('ordersCardTitle');
    document.getElementById('courierChips').parentElement.style.display = status === 'telat' ? 'none' : '';
    titleEl.innerHTML = status === 'telat'
      ? 'Paket Terlambat Dikirim <span class="hint">Terlama di atas</span>'
      : status === 'sudah_packing'
      ? 'Pesanan Sudah Packing <span class="hint">Terbaru di atas</span>'
      : status === 'dikirim'
        ? `Pesanan Sudah Dikirim <span class="hint">${formatWIBDateLabel(dikirimDate)}, terbaru di atas</span>`
        : 'Pesanan Belum Packing <span class="hint">Terlama di atas</span>';

    const list = await listPromise;
    if (reqId !== dashboardReqSeq) return; // sudah ada request yang lebih baru -> buang

    const columns = DASHBOARD_COLUMNS[status];
    const bulkEnabled = canBulkKirim();
    const selSig = [status, courierFilter, platformFilter, searchQuery].join('|');
    if (selSig !== dashboardSelectionSig) { dashboardSelectedIds.clear(); dashboardSelectionSig = selSig; }
    document.getElementById('ordersThead').innerHTML = `<tr>${bulkEnabled ? '<th style="width:36px;"><input type="checkbox" id="selectAllOrders" title="Pilih semua di halaman ini" onclick="event.stopPropagation(); toggleSelectAllOrders(this.checked)"></th>' : ''}${columns.map((c) => `<th>${c.label}</th>`).join('')}</tr>`;

    dashboardOrdersById = Object.fromEntries(list.orders.map((o) => [o.id, o]));
    document.getElementById('pendingTable').innerHTML = list.orders.map((o) => {
      const cb = bulkEnabled
        ? (isBulkSelectable(o)
          ? `<td onclick="event.stopPropagation()"><input type="checkbox" class="order-select" value="${o.id}" ${dashboardSelectedIds.has(o.id) ? 'checked' : ''} onchange="toggleOrderSelected(${o.id}, this.checked)"></td>`
          : '<td></td>')
        : '';
      return `<tr class="order-row ${lateRowClass(o)}" onclick="openOrderDetail(${o.id})">${cb}${columns.map((c) => `<td>${c.render(o, '')}</td>`).join('')}</tr>`;
    }).join('') || `<tr><td colspan="${columns.length + (bulkEnabled ? 1 : 0)}" class="empty-state">${searchQuery ? 'Tidak ada pesanan yang cocok dengan pencarian.' : (status === 'telat' ? 'Tidak ada paket terlambat.' : status === 'belum_packing' ? 'Semua pesanan sudah dipacking.' : status === 'dikirim' ? `Belum ada pesanan yang ditandai dikirim tanggal ${formatWIBDateLabel(dikirimDate)}.` : 'Belum ada pesanan yang dipacking.')}</td></tr>`;

    setOrdersLoading(false);
    renderDashboardPagination(list.total || 0);
    updateBulkBar();
    syncSelectAllCheckbox();
  } catch (e) {
    console.error(e);
    if (reqId !== dashboardReqSeq) return;
    // Jangan diam-diam: dulu error ditelan & tabel nyangkut di data lama (itu yang bikin
    // \"klik Belum Packing gak muncul\"). Sekarang tampilkan error + tombol coba lagi.
    setOrdersLoading(false);
    const cols = (DASHBOARD_COLUMNS[status] || []).length + (canBulkKirim() ? 1 : 0);
    document.getElementById('pendingTable').innerHTML =
      `<tr><td colspan="${cols || 1}" class="empty-state">Gagal memuat data (${escapeHtmlShell(e.message || 'error')}). <a href="#" onclick="loadDashboard(${pageNow}); return false;">Coba lagi</a></td></tr>`;
  }
}

// ---------- Kirim (Bypass) massal lewat checkbox (KHUSUS ADMIN) ----------
// Versi massal dari tombol "Kirim (Bypass)" di modal detail. Checkbox cuma muncul di tab
// Belum Packing / Sudah Packing / Telat (tab Sudah Dikirim gak relevan). Centangan tetap
// kebawa antar halaman selama filter/tab-nya sama, dan direset kalau filter berubah.
function canBulkKirim() {
  return !!user && user.role === 'admin' && ['belum_packing', 'sudah_packing', 'telat'].includes(dashboardStatus);
}

function isBulkSelectable(o) {
  return !o.status_resi || o.status_resi === 'belum_dikirim';
}

function clearOrderSelection() {
  dashboardSelectedIds.clear();
}

function updateBulkBar() {
  const bar = document.getElementById('bulkActionBar');
  if (!bar) return;
  const n = dashboardSelectedIds.size;
  document.getElementById('bulkSelectedCount').textContent = n;
  bar.style.display = canBulkKirim() && n > 0 ? 'flex' : 'none';
}

function syncSelectAllCheckbox() {
  const all = document.getElementById('selectAllOrders');
  if (!all) return;
  const selectable = Object.values(dashboardOrdersById).filter(isBulkSelectable);
  const selectedHere = selectable.filter((o) => dashboardSelectedIds.has(o.id)).length;
  all.checked = selectable.length > 0 && selectedHere === selectable.length;
  all.indeterminate = selectedHere > 0 && selectedHere < selectable.length;
}

function syncRowCheckboxes() {
  document.querySelectorAll('#pendingTable input.order-select').forEach((el) => {
    el.checked = dashboardSelectedIds.has(Number(el.value));
  });
}

function toggleOrderSelected(id, checked) {
  if (checked) dashboardSelectedIds.add(id); else dashboardSelectedIds.delete(id);
  updateBulkBar();
  syncSelectAllCheckbox();
}

function toggleSelectAllOrders(checked) {
  Object.values(dashboardOrdersById).filter(isBulkSelectable).forEach((o) => {
    if (checked) dashboardSelectedIds.add(o.id); else dashboardSelectedIds.delete(o.id);
  });
  syncRowCheckboxes();
  updateBulkBar();
  syncSelectAllCheckbox();
}

async function bulkKirimSelected() {
  const ids = [...dashboardSelectedIds];
  if (!ids.length) return;
  const confirmed = confirm(
    `Tandai ${ids.length} pesanan sebagai "Sudah Packing" dan "Sudah Dikirim" secara manual?\n\n` +
    `Tindakan ini melewati proses scan barcode. Pakai hanya kalau paket sudah benar-benar dikirim ` +
    `tapi terlewat discan. Jangan pakai kalau belum yakin semua paket sudah keluar.`
  );
  if (!confirmed) return;

  try {
    const r = await api('/orders/bulk-kirim', { method: 'POST', body: JSON.stringify({ ids }) });
    clearOrderSelection();
    let msg = `${r.updated} pesanan berhasil ditandai dikirim.`;
    if (r.skipped) msg += `\n${r.skipped} pesanan dilewati (sudah dikirim atau tidak ditemukan).`;
    if (r.stock_errors) msg += `\nPerhatian: potong stok otomatis gagal untuk ${r.stock_errors} pesanan. Cek menu Inventory.`;
    alert(msg);
    loadDashboard(dashboardPage);
  } catch (e) {
    alert('Gagal menandai pesanan: ' + e.message);
  }
}

// Hapus massal pesanan yang dicentang (KHUSUS ADMIN, hard delete). Konfirmasi dua lapis:
// confirm() lalu ketik HAPUS, biar gak kepencet gak sengaja.
async function bulkDeleteSelected() {
  if (!user || user.role !== 'admin') return;
  const ids = [...dashboardSelectedIds];
  if (!ids.length) return;
  if (!confirm(
    `Hapus permanen ${ids.length} pesanan yang dipilih?\n\n` +
    `Data pesanan dan riwayat scan akan terhapus dari sistem dan tidak bisa dikembalikan.`
  )) return;
  const typed = prompt(`Ketik HAPUS untuk menghapus ${ids.length} pesanan:`);
  if (typed === null || typed.trim().toUpperCase() !== 'HAPUS') {
    if (typed !== null) alert('Penghapusan dibatalkan. Kata konfirmasi tidak cocok.');
    return;
  }
  try {
    const r = await api('/orders/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) });
    clearOrderSelection();
    let msg = `${r.deleted} pesanan berhasil dihapus.`;
    if (r.not_found) msg += `\n${r.not_found} pesanan tidak ditemukan (mungkin sudah terhapus).`;
    alert(msg);
    invalidateShippingSummaryCache();
    loadDashboard(dashboardPage);
  } catch (e) {
    alert('Gagal menghapus pesanan: ' + e.message);
  }
}

// Ambil ringkasan jumlah per jasa kirim, buat isi dropdown filter & chip breakdown.
function loadShippingSummary() {
  if (shippingSummaryInflight) return shippingSummaryInflight; // jangan dobel request kalau yang lama belum kelar
  shippingSummaryInflight = (async () => {
    try {
      await apiSWR('/orders/shipping-summary', (data, fromCache) => {
        dashboardShippingSummary = data.couriers || [];
        if (!fromCache) shippingSummaryLastLoaded = Date.now();
        const select = document.getElementById('courierFilterSelect');
        const currentValue = select.value;
        select.innerHTML = '<option value="">Semua Jasa Kirim</option>' +
          dashboardShippingSummary.map((c) => `<option value="${c.courier}">${c.courier} (${c.total})</option>`).join('');
        select.value = currentValue;
        renderCourierChips(); // chip ikut update begitu datanya nyampe
      });
    } catch (e) { console.error(e); }
    finally { shippingSummaryInflight = null; }
  })();
  return shippingSummaryInflight;
}

// Ambil ringkasan jumlah per platform (shopee, tiktok, dst), buat isi dropdown filter Platform
// dengan pilihan yang sesuai data asli di database (bukan cuma daftar tetap).
function loadPlatformSummary() {
  if (platformSummaryInflight) return platformSummaryInflight;
  platformSummaryInflight = (async () => {
    try {
      await apiSWR('/orders/platform-summary', (data, fromCache) => {
        dashboardPlatformSummary = data.platforms || [];
        if (!fromCache) platformSummaryLastLoaded = Date.now();
        const select = document.getElementById('platformFilterSelect');
        const currentValue = select.value;
        select.innerHTML = '<option value="">Semua Platform</option>' +
          dashboardPlatformSummary.map((p) => `<option value="${p.platform}">${platformLabel(p.platform)} (${p.total})</option>`).join('');
        select.value = currentValue;
      });
    } catch (e) { console.error(e); }
    finally { platformSummaryInflight = null; }
  })();
  return platformSummaryInflight;
}

// Dipanggil setelah aksi yang bisa mengubah ringkasan jasa kirim (import pesanan baru, dll)
// biar chip & dropdown filter langsung update, gak nunggu cache 60 detik habis.
function invalidateShippingSummaryCache() {
  shippingSummaryLastLoaded = 0;
  platformSummaryLastLoaded = 0;
}

function renderCourierChips() {
  const wrap = document.getElementById('courierChips');
  if (!dashboardShippingSummary.length) {
    wrap.innerHTML = `<div class="empty-state">${shippingSummaryLastLoaded ? 'Belum ada data pesanan.' : 'Memuat jasa kirim...'}</div>`;
    return;
  }
  // Urut dari kurir paling banyak paketnya (di status yang lagi aktif) -- kurir yang
  // kosong/jarang dipakai gak perlu langsung keliatan & bikin baris chip kepanjangan.
  const sorted = dashboardShippingSummary
    .map((c) => ({ courier: c.courier, label: c.courier, count: c[dashboardStatus] }))
    .sort((a, b) => b.count - a.count);
  const withData = sorted.filter((c) => c.count > 0);
  const empty = sorted.filter((c) => c.count === 0);
  // Kalau kurir yang lagi difilter kebetulan salah satu yang "kosong" (misal abis ganti
  // status di atas jadi 0), tetap tampilkan dia biar keliatan lagi aktif dan gak "hilang".
  const visibleEmpty = empty.filter((c) => c.courier === dashboardCourierFilter);
  const hiddenCount = empty.length - visibleEmpty.length;

  const chips = [{ courier: '', label: 'Semua', count: null }]
    .concat(withData)
    .concat(courierChipsShowAll ? empty : visibleEmpty);

  let html = chips.map((c) => {
    const active = dashboardCourierFilter === c.courier;
    const countText = c.count === null
      ? dashboardShippingSummary.reduce((sum, x) => sum + x[dashboardStatus], 0)
      : c.count;
    return `<span class="courier-chip ${active ? 'active' : ''}" onclick="pickCourierChip('${c.courier.replace(/'/g, "\\'")}')">
      ${c.label}<span class="courier-chip-count">${countText}</span>
    </span>`;
  }).join('');

  if (!courierChipsShowAll && hiddenCount > 0) {
    html += `<span class="courier-chip" style="border-style:dashed;" onclick="toggleCourierChipsShowAll()">+${hiddenCount} lainnya (0)</span>`;
  } else if (courierChipsShowAll && empty.length > 0) {
    html += `<span class="courier-chip" style="border-style:dashed;" onclick="toggleCourierChipsShowAll()">Sembunyikan yang kosong</span>`;
  }
  wrap.innerHTML = html;
}

function toggleCourierChipsShowAll() {
  courierChipsShowAll = !courierChipsShowAll;
  renderCourierChips();
}

function pickCourierChip(courier) {
  dashboardCourierFilter = courier;
  document.getElementById('courierFilterSelect').value = courier;
  loadDashboard(1);
}

function renderDashboardPagination(total) {
  const totalPages = Math.max(1, Math.ceil(total / DASHBOARD_PAGE_LIMIT));
  if (dashboardPage > totalPages) { dashboardPage = totalPages; }

  const statusLabel = dashboardStatus === 'telat' ? 'terlambat dikirim' : dashboardStatus === 'sudah_packing' ? 'sudah packing' : dashboardStatus === 'dikirim' ? 'sudah dikirim' : 'belum packing';
  document.getElementById('pendingPageInfo').textContent =
    total === 0 ? '' : `Halaman ${dashboardPage} dari ${totalPages} (${total} pesanan ${statusLabel})`;

  const prevBtn = document.getElementById('pendingPrevBtn');
  const nextBtn = document.getElementById('pendingNextBtn');
  prevBtn.disabled = dashboardPage <= 1;
  nextBtn.disabled = dashboardPage >= totalPages;
}

function changeDashboardPage(delta) {
  loadDashboard(dashboardPage + delta, { skipSummary: true });
}

// ---------- Detail Pesanan (modal, buka pas klik baris tabel) ----------
// Semua data diambil dari cache halaman yang lagi ditampilkan (dashboardOrdersById),
// jadi buka detail pesanan gak perlu nembak API lagi -- apalagi API cek resi ke kurir.
function packingBadgeSmall(status) {
  return status === 'sudah_packing'
    ? '<span class="badge badge-ok">Sudah Packing</span>'
    : '<span class="badge badge-warn">Belum Packing</span>';
}
function resiBadgeSmall(status) {
  const map = {
    belum_dikirim: ['badge-muted', 'Belum Dikirim'],
    dikirim: ['badge-ok', 'Dikirim'],
    diterima: ['badge-ok', 'Diterima'],
  };
  const [cls, label] = map[status] || ['badge-muted', status || '-'];
  return `<span class="badge ${cls}">${label}</span>`;
}

// ---------- Info potong stok per pesanan (khusus CS & admin) ----------
// Sebelumnya info ini muncul di layar scan packing. Sekarang cuma tampil di sini: detail
// pesanan (klik baris di tabel) dan kartu hasil Tracking.
function stockInfoHtml(d) {
  if (!d || !d.packed) return '<span class="hint">Belum dipacking, stok belum dipotong.</span>';
  if (d.no_sku) return '<div class="stock-note stock-note-warn">Pesanan ini tidak punya SKU, jadi stok tidak dipotong.</div>';
  const out = [];
  if (d.deducted.length) {
    out.push(`<div class="stock-list">${d.deducted.map((x) => `
      <div class="stock-item">
        <div class="stock-item-main"><span class="stock-sku">${escapeHtmlShell(x.sku)}</span>${x.name ? `<span class="stock-name">${escapeHtmlShell(x.name)}</span>` : ''}</div>
        <div class="stock-item-num"><span class="stock-qty">&minus;${x.qty}</span><span class="stock-left">sisa ${x.resulting_stock}</span></div>
      </div>`).join('')}</div>`);
  }
  if (d.not_deducted.length) {
    out.push(`<div class="stock-note stock-note-warn"><b>Stok tidak terpotong:</b> ${d.not_deducted.map(escapeHtmlShell).join(', ')}<br>SKU belum terdaftar di Inventory atau pemotongan stok gagal. Cek Inventory dan sesuaikan stok secara manual kalau perlu.</div>`);
  }
  if (!out.length) out.push('<span class="hint">Belum ada catatan potong stok untuk pesanan ini.</span>');
  return out.join('');
}

async function loadStockInfo(id, mountId) {
  const el = document.getElementById(mountId);
  if (!el) return;
  try {
    const d = await api(`/orders/${id}/stock`);
    el.innerHTML = stockInfoHtml(d);
  } catch (e) {
    el.innerHTML = `<div class="stock-note stock-note-warn">Gagal memuat info stok: ${escapeHtmlShell(e.message)}</div>`;
  }
}

function openOrderDetail(id) {
  const o = dashboardOrdersById[id];
  if (!o) return;

  const isAdmin = !!(user && user.role === 'admin');
  const fmtDT = (v) => new Date(v).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
  const pesanan = [
    ['Toko', o.toko || '-'],
    ['Platform', platformLabel(o.platform) || '-'],
    ['No. Resi', o.no_resi || '-'],
    ['Jasa Kirim', o.opsi_pengiriman || '-'],
    ['SKU', formatSkuChips(o.sku)],
    ['Jumlah Barang', totalSkuJumlah(o.sku, o.jumlah)],
    ['Subtotal', formatRupiah(o.subtotal_pesanan)],
    ['Waktu Pesanan', o.waktu_pesanan_dibuat || '-'],
  ];
  if (o.late && o.late.level) pesanan.push(['Umur Pesanan', `${o.late.age_label} sejak dibuat`]);
  const penerima = [
    ['Pembeli', o.nama_pembeli || '-'],
    ['Penerima', o.nama_penerima || '-'],
    ['No. HP', o.no_hp || '-'],
    ['Alamat', o.alamat || '-'],
    ['Kota / Provinsi', [o.kota, o.provinsi, o.kode_pos, o.negara].filter(Boolean).join(', ') || '-'],
  ];
  const proses = [];
  if (o.status_packing === 'sudah_packing') {
    // Khusus admin: field ini bisa diedit langsung dari modal (buat koreksi salah orang /
    // nutupin "N/A" pada pesanan yang ditandai sudah packing otomatis). Role lain tetap teks biasa.
    proses.push(['Dipacking Oleh', isAdmin
      ? `<div class="packed-by-edit"><select id="modalPacker-${o.id}"><option value="">N/A</option></select><button class="btn-outline btn-sm" onclick="updatePackedByModal(${o.id})">Simpan</button></div>`
      : (o.packed_by_name || 'N/A')]);
    proses.push(['Waktu Packing', o.packed_at ? fmtDT(o.packed_at) : '-']);
  }
  if ((o.status_resi === 'dikirim' || o.status_resi === 'diterima') && o.dikirim_at) proses.push(['Waktu Dikirim', fmtDT(o.dikirim_at)]);
  const affiliate = o.is_affiliate ? [
    ['Nama Affiliate', o.affiliate_name || '-'],
    ['Ongkos Kirim', formatRupiah(o.affiliate_ongkir)],
    ['Motif Produk', o.affiliate_motif || '-'],
  ] : [];
  const section = (title, list) => (list.length ? `<div class="modal-section">${title}</div>` + list.map(([label, value]) => `
      <div class="modal-row"><span class="modal-label">${label}</span><span class="modal-value">${value}</span></div>`).join('') : '');

  document.getElementById('orderDetailBox').innerHTML = `
    <div class="modal-header">
      <div>
        <div class="modal-title">${o.no_pesanan}</div>
        <div class="modal-subtitle">Detail pesanan</div>
      </div>
      <button class="modal-close" onclick="closeOrderDetail()">&times;</button>
    </div>
    <div class="modal-badges">
      ${packingBadgeSmall(o.status_packing)}
      ${resiBadgeSmall(o.status_resi)}
      ${o.is_affiliate ? '<span class="badge badge-dark">Affiliate</span>' : ''}
      ${lateBadge(o.late)}
      ${o.validated_at ? '<span class="badge badge-ok">Tervalidasi</span>' : ''}
    </div>
    ${section('Pesanan', pesanan)}
    ${section('Penerima', penerima)}
    ${section('Packing dan pengiriman', proses)}
    ${section('Affiliate', affiliate)}
    ${o.status_packing === 'sudah_packing' ? `
      <div class="modal-section">Stok yang dipotong</div>
      <div id="orderStockInfo" class="stock-panel-body"><span class="hint">Memuat...</span></div>` : ''}
    <div class="modal-actions">
      <a class="btn-outline" href="/cek-pesanan.html?q=${encodeURIComponent(o.no_resi || o.no_pesanan)}">Cek &amp; Validasi</a>
      <button class="btn-outline" onclick="goToTrackingFor('${(o.no_resi || o.no_pesanan).replace(/'/g, "\\'")}')">Lacak Paket</button>
      ${bypassKirimButtonHtml(o)}
    </div>
    ${deleteOrderButtonHtml(o)}
  `;
  document.getElementById('orderDetailOverlay').style.display = 'flex';
  if (isAdmin && o.status_packing === 'sudah_packing') populatePackerSelect('modalPacker-' + o.id, o.packed_by);
  if (o.status_packing === 'sudah_packing') loadStockInfo(o.id, 'orderStockInfo');
}

// Update "Dipacking Oleh" langsung dari modal detail pesanan. KHUSUS ADMIN -- select-nya
// cuma dirender kalau isAdmin true (lihat openOrderDetail), tapi endpoint-nya sendiri juga
// udah dibatasi requireRole('admin','cs') di backend sebagai lapisan kedua.
async function updatePackedByModal(id) {
  const packed_by = document.getElementById('modalPacker-' + id).value;
  try {
    const data = await api(`/orders/${id}/packed-by`, { method: 'PATCH', body: JSON.stringify({ packed_by: packed_by || null }) });
    dashboardOrdersById[id] = { ...dashboardOrdersById[id], ...data.order };
    openOrderDetail(id);
    loadDashboard(dashboardPage);
  } catch (e) {
    alert(e.message);
  }
}

// ---------- Hapus pesanan (bypass admin) ----------
// KHUSUS ADMIN. Buat bersihin baris hasil salah import (kolom-kolomnya kosong semua,
// dobel, dll) langsung dari UI tanpa perlu buka Supabase. Sengaja dipisah baris sendiri
// di bawah tombol lain + border pemisah, biar gak kepencet gak sengaja bareng tombol lain.
function deleteOrderButtonHtml(o) {
  if (!user || user.role !== 'admin') return '';
  return `
    <div class="modal-danger-zone">
      <button class="btn-ghost is-danger" onclick="deleteOrder(${o.id})">Hapus pesanan ini</button>
    </div>
  `;
}

async function deleteOrder(id) {
  const o = dashboardOrdersById[id];
  const label = o ? (o.no_pesanan || id) : id;
  // Kalau pesanannya udah sempat dipacking/dikirim, kasih peringatan ekstra tegas --
  // ini beda kasus sama "salah import kolom kosong", jadi lebih rawan kalau kehapus gak sengaja.
  const sudahDiproses = o && (o.status_packing === 'sudah_packing' || (o.status_resi && o.status_resi !== 'belum_dikirim'));
  const warningExtra = sudahDiproses
    ? '\n\nPerhatian: pesanan ini sudah dipacking atau dikirim. Tetap hapus?'
    : '';
  const confirmed = confirm(
    `Hapus permanen pesanan ${label}?\n\n` +
    `Data pesanan ini dan riwayat scan akan terhapus dari sistem dan tidak bisa dikembalikan. ` +
    `Pakai hanya untuk membersihkan data hasil salah import.${warningExtra}`
  );
  if (!confirmed) return;

  try {
    await api(`/orders/${id}`, { method: 'DELETE' });
    closeOrderDetail();
    invalidateShippingSummaryCache();
    loadDashboard(dashboardPage);
  } catch (e) {
    alert('Gagal menghapus pesanan: ' + e.message);
  }
}

// ---------- Tombol "Kirim" (bypass admin) ----------
// KHUSUS ADMIN. Buat antisipasi kalau tim packing lupa/kelewat scan barcode-nya, tapi
// paketnya SECARA FISIK udah beneran dikirim -- admin bisa langsung tandai pesanan
// "Sudah Packing" + "Sudah Dikirim" dari modal detail ini tanpa lewat proses scan.
// Sengaja gak ditampilin buat role lain (termasuk CS) biar bypass ini tetap kekontrol
// di tangan admin aja. Cuma muncul kalau status_resi masih "belum_dikirim" -- kalau
// udah "dikirim"/"diterima" gak relevan lagi buat ditampilin.
function bypassKirimButtonHtml(o) {
  if (!user || user.role !== 'admin') return '';
  if (o.status_resi && o.status_resi !== 'belum_dikirim') return '';
  return `<button class="btn" style="flex:1;" onclick="bypassKirimOrder(${o.id})" title="Tandai sudah packing dan sudah dikirim tanpa scan">Tandai Dikirim Manual</button>`;
}

async function bypassKirimOrder(id) {
  const o = dashboardOrdersById[id];
  const label = o ? (o.no_pesanan || id) : id;
  const confirmed = confirm(
    `Tandai pesanan ${label} sebagai "Sudah Packing" dan "Sudah Dikirim" secara manual?\n\n` +
    `Tindakan ini melewati proses scan barcode. Pakai hanya kalau paket sudah benar-benar dikirim ` +
    `tapi terlewat discan. Jangan pakai kalau belum yakin paket sudah keluar.`
  );
  if (!confirmed) return;

  try {
    await api(`/orders/${id}/status-resi`, { method: 'PATCH', body: JSON.stringify({ status_resi: 'dikirim' }) });
    closeOrderDetail();
    loadDashboard(dashboardPage);
  } catch (e) {
    alert('Gagal menandai pesanan: ' + e.message);
  }
}

function closeOrderDetail() {
  document.getElementById('orderDetailOverlay').style.display = 'none';
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeOrderDetail();
});

// Dipanggil dari tombol "Lacak Pengiriman" di modal detail -> pindah ke tab Tracking
// dan langsung cari nomornya (di situ baru kepake API cek resi ke kurir).
function goToTrackingFor(query) {
  closeOrderDetail();
  showPanel('cek-status');
  const input = document.getElementById('searchInput');
  if (input) {
    input.value = query;
    doSearch();
  }
}

// ---------- Import ----------
// Opsi "Timpa data lama" cuma ditampilkan buat admin (server juga menolak non-admin dengan 403).
(function showTimpaOptionForAdmin() {
  const wrap = document.getElementById('timpaWrap');
  if (wrap && user && user.role === 'admin') wrap.style.display = 'flex';
})();

async function doImport() {
  const fileInput = document.getElementById('fileInput');
  const resultEl = document.getElementById('importResult');
  if (!fileInput.files[0]) {
    resultEl.innerHTML = '<div class="error-msg">Pilih file dulu.</div>';
    return;
  }
  const timpaEl = document.getElementById('timpaCheck');
  const timpa = !!(timpaEl && timpaEl.checked && user && user.role === 'admin');
  if (timpa && !confirm('Timpa data lama?\n\nSemua pesanan di file ini yang sudah ada di sistem (termasuk yang sudah packing/dikirim) akan diganti datanya dengan isi file. Status packing & resi tidak berubah.')) return;
  const formData = new FormData();
  formData.append('file', fileInput.files[0]);
  if (timpa) formData.append('timpa', '1');
  resultEl.innerHTML = '<div class="empty-state">Mengimport...</div>';
  const file = fileInput.files[0];
  const t0 = Date.now();
  try {
    // Import aman diulang (pesanan yang sama hanya diperbarui, tidak dobel), jadi kalau koneksi
    // putus / server sibuk sebentar, dicoba ulang SEKALI otomatis sebelum menampilkan error.
    let data;
    try {
      data = await api('/import', { method: 'POST', body: formData });
    } catch (e1) {
      if (!e1.transient) throw e1;
      reportImportProblem('dicoba-ulang', e1, file, 1, Date.now() - t0);
      resultEl.innerHTML = '<div class="empty-state">Koneksi terputus, mencoba lagi...</div>';
      await new Promise((r) => setTimeout(r, 1500));
      data = await api('/import', { method: 'POST', body: formData });
    }
    const uniqueInfo = data.total_pesanan_unik ? `, ${data.total_pesanan_unik} pesanan unik` : '';
    const diperbaruiCount = data.pesanan_duplikat - (data.ditolak_sudah_diproses || 0);
    const duplikatInfo = data.pesanan_duplikat
      ? ` <span style="color:var(--warn);">(${data.pesanan_duplikat} duplikat${diperbaruiCount > 0 ? `, ${diperbaruiCount} data lama diperbarui` : ''})</span>`
      : '';
    const baruInfo = (data.pesanan_baru != null && data.total_pesanan_unik)
      ? ` &middot; ${data.pesanan_baru} pesanan baru${duplikatInfo}`
      : '';
    // Pesanan yang udah packing/dikirim SENGAJA ditolak (gak ikut ke-upsert/timpa) kalau
    // No. Pesanan-nya nongol lagi di file yang diimport -- lihat isAlreadyProcessed() di
    // api/_lib/routes/import.js. Ditampilin terpisah + daftar No. Pesanan-nya (dibatasi 50
    // pertama) biar admin bisa cek manual kalau memang perlu dikoreksi.
    const ditolakInfo = data.ditolak_sudah_diproses
      ? `<div class="sub" style="color:var(--danger); margin-top:4px;">${data.ditolak_sudah_diproses} pesanan ditolak (sudah packing/dikirim sebelumnya, data lama tidak ditimpa): ${(data.ditolak_sudah_diproses_list || []).join(', ')}${data.ditolak_sudah_diproses > (data.ditolak_sudah_diproses_list || []).length ? ', ...' : ''}</div>`
      : '';
    // Mode timpa: pesanan yang sudah packing/dikirim lalu SKU/jumlahnya berubah -- stok sudah
    // terpotong pakai SKU lama, jadi admin perlu cek manual di modul Inventory.
    const timpaInfo = data.timpa
      ? `<div class="sub" style="margin-top:4px;">Mode timpa: ${Math.max(0, data.pesanan_duplikat || 0)} pesanan lama ditimpa datanya.</div>`
        + (data.ditimpa_sudah_diproses_berubah
          ? `<div class="sub" style="color:var(--warn); margin-top:4px;">${data.ditimpa_sudah_diproses_berubah} pesanan sudah packing/dikirim dan SKU/jumlahnya berubah (stok sudah terpotong berdasarkan data lama, cek Inventory kalau perlu): ${(data.ditimpa_sudah_diproses_berubah_list || []).join(', ')}${data.ditimpa_sudah_diproses_berubah > (data.ditimpa_sudah_diproses_berubah_list || []).length ? ', ...' : ''}</div>`
          : '')
      : '';
    resultEl.innerHTML = `<div class="result-box result-ok">
      <div class="icon">${statusIcon('ok')}</div>
      <div class="msg">Import berhasil</div>
      <div class="sub">${data.inserted} pesanan diimport dari ${data.total_rows} baris${uniqueInfo}${baruInfo}${data.skipped_baris_tanpa_no_pesanan ? ` (${data.skipped_baris_tanpa_no_pesanan} baris tanpa No. Pesanan dilewati)` : ''}</div>
      ${timpaInfo}
      ${ditolakInfo}
    </div>`;
    fileInput.value = '';
    if (timpaEl) timpaEl.checked = false;
    invalidateShippingSummaryCache();
  } catch (e) {
    resultEl.innerHTML = `<div class="result-box result-danger"><div class="icon">${statusIcon('warn')}</div><div class="msg">${e.message}</div></div>`;
    reportImportProblem('gagal', e, file, 2, Date.now() - t0);
  }
}

// Kirim error import yang tampil di layar ke log server (best effort, tidak pernah mengganggu user).
function reportImportProblem(kind, err, file, attempt, ms) {
  try {
    api('/import/client-log', {
      method: 'POST',
      body: JSON.stringify({
        kind, attempt, ms,
        message: String((err && err.message) || err || ''),
        status: err && err.status,
        kb: file ? Math.round(file.size / 1024) : null,
        file: file ? file.name : '',
        online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
      }),
    }).catch(() => {});
  } catch (e) { /* abaikan */ }
}

// ---------- Import Advance Fulfilment (PDF batch resi) ----------
// PDF dibaca di browser (pdf.js + js/afParser.js), bukan di server: Vercel membatasi body
// request ~4,5MB sedangkan satu halaman resi ~55KB, jadi batch besar gak akan muat kalau
// di-upload. Yang dikirim ke server cuma hasil bacaan (JSON kecil) -- lihat route
// POST /import/advance-fulfilment di api/_lib/routes/import.js.
let afParsed = null; // hasil bacaan terakhir (langsung disimpan, tanpa langkah konfirmasi)
let afNotesHtml = ''; // catatan bacaan (halaman gagal / dobel / peringatan) ditampilkan bareng hasil simpan
let afPdfJsPromise = null;

// pdf.js di-host sendiri (js/vendor/pdfjs) dan baru dimuat pas pertama kali dipakai,
// biar halaman Dashboard gak jadi lebih berat buat yang gak pakai fitur ini.
function afLoadPdfJs() {
  if (!afPdfJsPromise) {
    // import() dihitung relatif ke lokasi file JS ini (/js/), BUKAN ke halaman -- jadi pakai
    // URL absolut dari document.baseURI, sama seperti workerSrc di bawah.
    const pdfjsUrl = new URL('js/vendor/pdfjs/pdf.min.mjs', document.baseURI).href;
    afPdfJsPromise = import(pdfjsUrl).then((m) => {
      m.GlobalWorkerOptions.workerSrc = new URL('js/vendor/pdfjs/pdf.worker.min.mjs', document.baseURI).href;
      return m;
    }).catch((e) => {
      afPdfJsPromise = null;
      console.error(e);
      throw new Error('Pembaca PDF gagal dimuat. Muat ulang halaman (Ctrl+F5) lalu coba lagi.');
    });
  }
  return afPdfJsPromise;
}

function afReset() {
  afParsed = null;
  afNotesHtml = '';
  document.getElementById('afResult').innerHTML = '';
  document.getElementById('afFileInput').value = '';
  document.getElementById('afToko').value = '';
}

// Toko yang dipilih di kartu Advance Fulfilment ('' = baca nama pengirim dari resi).
// Kalau dipilih, SEMUA pesanan di PDF itu masuk ke toko tersebut, menimpa nama pengirim di resi.
function afSelectedToko() {
  const el = document.getElementById('afToko');
  return el ? el.value.trim() : '';
}
function afApplyToko(parsed, toko) {
  if (!toko) return parsed;
  return {
    ...parsed,
    orders: parsed.orders.map((o) => ({ ...o, pengirim: toko })),
    peringatan: parsed.peringatan.filter((w) => !/Pengirim tidak terbaca/i.test(w)),
  };
}

function afSkuChips(items) {
  return `<div class="sku-chip-list">${items.map((i) =>
    `<span class="sku-chip">${escapeHtmlShell(i.sku)} <span class="sku-chip-qty">&times;${i.qty}</span></span>`
  ).join('')}</div>`;
}

// Catatan hasil bacaan PDF (halaman gagal, halaman dobel, peringatan) -> HTML.
function afNotes(parsed) {
  let html = '';
  if (parsed.gagal.length) {
    html += `<div class="error-msg" style="margin-top:12px;"><b>${parsed.gagal.length} halaman tidak bisa dibaca (dilewati):</b><br>${parsed.gagal.slice(0, 20).map((g) => `Halaman ${g.page}: ${escapeHtmlShell(g.reason)}`).join('<br>')}${parsed.gagal.length > 20 ? '<br>...' : ''}</div>`;
  }
  const notes = [];
  if (parsed.duplikat_di_file.length) notes.push(`${parsed.duplikat_di_file.length} halaman dobel (No. Pesanan & resi sama). Hanya dipakai sekali.`);
  for (const w of parsed.peringatan.slice(0, 20)) notes.push(escapeHtmlShell(w));
  if (parsed.peringatan.length > 20) notes.push('...');
  if (notes.length) {
    html += `<div class="result-box result-warn" style="padding:12px 16px; text-align:left; margin-top:12px;"><div class="sub" style="color:var(--warn);">${notes.join('<br>')}</div></div>`;
  }
  return html;
}

function afRenderPreview(parsed) {
  const el = document.getElementById('afResult');
  const n = parsed.orders.length;
  const tdStyle = 'font-size:12.5px; vertical-align:top;';
  let html = '';

  if (n === 0) {
    html += `<div class="error-msg" style="margin-top:14px;">Tidak ada resi Advance Fulfilment yang terbaca dari ${parsed.total_halaman} halaman. Pastikan file-nya PDF batch resi dari Shopee (bukan hasil scan/foto).</div>`;
  } else {
    html += `<div class="result-box result-ok" style="padding:16px 18px;"><div class="msg">${n} resi terbaca dari ${parsed.total_halaman} halaman</div><div class="sub">Cek data di bawah, lalu klik Simpan. Harga akan diisi "-".</div></div>`;
  }

  if (parsed.gagal.length) {
    html += `<div class="error-msg" style="margin-top:12px;"><b>${parsed.gagal.length} halaman tidak bisa dibaca (dilewati):</b><br>${parsed.gagal.slice(0, 20).map((g) => `Halaman ${g.page}: ${escapeHtmlShell(g.reason)}`).join('<br>')}${parsed.gagal.length > 20 ? '<br>...' : ''}</div>`;
  }
  const notes = [];
  if (parsed.duplikat_di_file.length) notes.push(`${parsed.duplikat_di_file.length} halaman dobel (No. Pesanan & resi sama). Hanya dipakai sekali.`);
  for (const w of parsed.peringatan.slice(0, 20)) notes.push(escapeHtmlShell(w));
  if (parsed.peringatan.length > 20) notes.push('...');
  if (notes.length) {
    html += `<div class="result-box result-warn" style="padding:12px 16px; text-align:left; margin-top:12px;"><div class="sub" style="color:var(--warn);">${notes.join('<br>')}</div></div>`;
  }

  if (n > 0) {
    const rows = parsed.orders.map((o, i) => `<tr>
      <td style="${tdStyle}">${i + 1}</td>
      <td style="${tdStyle} font-weight:600;">${escapeHtmlShell(o.no_pesanan)}</td>
      <td style="${tdStyle}">${escapeHtmlShell(o.no_resi)}${o.opsi_pengiriman ? `<div class="hint">${escapeHtmlShell(o.opsi_pengiriman)}</div>` : ''}</td>
      <td style="${tdStyle}">${afSkuChips(o.items)}</td>
      <td style="${tdStyle}">${escapeHtmlShell(o.penerima) || '-'}</td>
      <td style="${tdStyle}">${escapeHtmlShell(o.pengirim) || '-'}</td>
      <td style="${tdStyle} min-width:240px;">${escapeHtmlShell(o.alamat) || '-'}</td>
    </tr>`).join('');
    html += `<div class="table-wrap" style="margin-top:14px; max-height:420px; overflow:auto;">
      <table style="min-width:900px;">
        <thead><tr><th>#</th><th>No. Pesanan</th><th>No. Resi</th><th>SKU</th><th>Penerima</th><th>Pengirim</th><th>Alamat</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div style="display:flex; gap:10px; margin-top:14px;">
      <button class="btn" id="afSaveBtn" onclick="afSave()">Simpan ${n} Pesanan</button>
      <button class="btn-outline" style="flex:0 0 auto;" onclick="afReset()">Batal</button>
    </div>`;
  } else {
    html += `<div style="margin-top:12px;"><button class="btn-outline" onclick="afReset()">Tutup</button></div>`;
  }
  el.innerHTML = html;
}

async function afReadPdf() {
  const fileInput = document.getElementById('afFileInput');
  const resultEl = document.getElementById('afResult');
  const btn = document.getElementById('afReadBtn');
  const file = fileInput.files[0];
  if (!file) {
    resultEl.innerHTML = '<div class="error-msg">Pilih file PDF dulu.</div>';
    return;
  }
  afParsed = null;
  btn.disabled = true;
  btn.textContent = 'Membaca...';
  resultEl.innerHTML = '<div class="empty-state">Menyiapkan pembaca PDF...</div>';
  let pdfDoc = null;
  try {
    const pdfjs = await afLoadPdfJs();
    const data = new Uint8Array(await file.arrayBuffer());
    pdfDoc = await pdfjs.getDocument({ data }).promise;
    const parsed = await AdvanceFulfilmentParser.parsePdfDocument(pdfDoc, (p, total) => {
      resultEl.innerHTML = `<div class="empty-state">Membaca halaman ${p} dari ${total}...</div>`;
    });
    const toko = afSelectedToko();
    const tanpaPengirim = parsed.orders.filter((o) => !String(o.pengirim || '').trim()).length;
    if (!toko && tanpaPengirim > 0) {
      resultEl.innerHTML = `<div class="result-box result-danger"><div class="icon">${statusIcon('warn')}</div><div class="msg">Nama toko tidak tercetak di ${tanpaPengirim} dari ${parsed.orders.length} resi</div><div class="sub">Pilih tokonya di kolom Toko, lalu klik Import Sekarang lagi. Belum ada yang disimpan.</div></div>`;
      document.getElementById('afToko').focus();
      return;
    }
    afParsed = afApplyToko(parsed, toko);
    afNotesHtml = afNotes(afParsed);
    if (!parsed.orders.length) {
      afRenderPreview(parsed); // gak ada resi terbaca -> tampilkan pesan + catatan
    } else {
      // Sekali klik: hasil bacaan langsung disimpan (tanpa tombol Simpan terpisah).
      btn.textContent = 'Menyimpan...';
      resultEl.innerHTML = `<div class="empty-state">${parsed.orders.length} resi terbaca dari ${parsed.total_halaman} halaman. Menyimpan...</div>`;
      await afSave();
    }
  } catch (e) {
    let msg = e && e.message ? e.message : 'Gagal membaca file';
    if (e && e.name === 'PasswordException') msg = 'PDF ini dikunci password, jadi tidak bisa dibaca.';
    else if (e && e.name === 'InvalidPDFException') msg = 'File ini bukan PDF yang valid.';
    resultEl.innerHTML = `<div class="result-box result-danger"><div class="icon">${statusIcon('warn')}</div><div class="msg">${escapeHtmlShell(msg)}</div></div>`;
  } finally {
    if (pdfDoc) { try { await pdfDoc.destroy(); } catch (e) { /* abaikan */ } }
    btn.disabled = false;
    btn.textContent = 'Import Sekarang';
  }
}

async function afSave() {
  if (!afParsed || !afParsed.orders.length) return;
  const resultEl = document.getElementById('afResult');
  const saveBtn = document.getElementById('afSaveBtn');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Menyimpan...'; }
  const payload = {
    orders: afParsed.orders.map((o) => ({
      no_pesanan: o.no_pesanan,
      no_resi: o.no_resi,
      pengirim: o.pengirim,
      penerima: o.penerima,
      alamat: o.alamat,
      opsi_pengiriman: o.opsi_pengiriman,
      items: o.items.map((i) => ({ sku: i.sku, qty: i.qty })),
    })),
  };
  try {
    const data = await api('/import/advance-fulfilment', { method: 'POST', body: JSON.stringify(payload) });
    const diperbaruiCount = data.pesanan_duplikat - (data.ditolak_sudah_diproses || 0);
    const duplikatInfo = data.pesanan_duplikat
      ? ` <span style="color:var(--warn);">(${data.pesanan_duplikat} duplikat${diperbaruiCount > 0 ? `, ${diperbaruiCount} data lama diperbarui` : ''})</span>`
      : '';
    const ditolakInfo = data.ditolak_sudah_diproses
      ? `<div class="sub" style="color:var(--danger); margin-top:4px;">${data.ditolak_sudah_diproses} pesanan ditolak (sudah packing/dikirim sebelumnya, data lama tidak ditimpa): ${escapeHtmlShell((data.ditolak_sudah_diproses_list || []).join(', '))}${data.ditolak_sudah_diproses > (data.ditolak_sudah_diproses_list || []).length ? ', ...' : ''}</div>`
      : '';
    const gagalInfo = (data.gagal && data.gagal.length)
      ? `<div class="sub" style="color:var(--danger); margin-top:4px;">${data.gagal.length} pesanan tidak bisa disimpan: ${data.gagal.slice(0, 20).map((g) => `${escapeHtmlShell(g.no_pesanan)} (${escapeHtmlShell(g.alasan)})`).join(', ')}</div>`
      : '';
    resultEl.innerHTML = `<div class="result-box result-ok">
      <div class="icon">${statusIcon('ok')}</div>
      <div class="msg">Import Advance Fulfilment berhasil</div>
      <div class="sub">${data.inserted} pesanan diimport &middot; ${data.pesanan_baru} pesanan baru${duplikatInfo}</div>
      <div class="sub">${afParsed.orders.length} resi terbaca dari ${afParsed.total_halaman} halaman PDF. Harga diisi "-".</div>
      ${ditolakInfo}${gagalInfo}
    </div>${afNotesHtml}`;
    afParsed = null;
    afNotesHtml = '';
    document.getElementById('afFileInput').value = '';
    invalidateShippingSummaryCache();
  } catch (e) {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = `Simpan ${afParsed.orders.length} Pesanan`; }
    // Gagal simpan (mis. koneksi putus): tampilkan hasil bacaan + tombol Simpan buat coba lagi.
    if (!saveBtn) afRenderPreview(afParsed);
    resultEl.querySelectorAll('.af-save-error').forEach((n) => n.remove());
    const box = document.createElement('div');
    box.className = 'error-msg af-save-error';
    box.style.marginTop = '12px';
    box.textContent = e.message || 'Gagal menyimpan pesanan';
    resultEl.appendChild(box);
  }
}

// ---------- Input Manual (popup di panel Import Pesanan) ----------
const MANUAL_ORDER_FIELD_IDS = [
  'moNoPesanan', 'moNoResi', 'moToko', 'moPlatform', 'moOpsiPengiriman', 'moWaktuPesanan',
  'moNamaPembeli', 'moSubtotal', 'moAlamat',
  'moAffiliateName', 'moAffiliateOngkir',
];

// Field-field yang gak relevan buat pesanan affiliate (kiriman gratis/sample, bukan
// jual-beli biasa) -- disembunyikan otomatis begitu checkbox affiliate dicentang, biar
// form gak nampilin field yang bakal dikosongin gitu aja & bikin CS bingung mana yang
// beneran perlu diisi. Value-nya ikut dikosongkan pas disembunyikan, biar gak ada data
// "nyangkut" dari sebelum dicentang yang keikut ke-submit tanpa sengaja.
// SKU SENGAJA gak masuk daftar ini -- buat pesanan affiliate, SKU tetap dipakai (bukan
// dikosongin) karena field ini yang jadi sumber "motif produk yang dikirim" (lihat
// affiliate_motif di submitManualOrder()), gantiin input "Motif Produk" yang terpisah biar
// gak dobel isi hal yang sama.
const AFFILIATE_HIDDEN_FIELD_IDS = ['moNamaPembeli', 'moSubtotal'];

function toggleAffiliateFields() {
  const checked = document.getElementById('moIsAffiliate').checked;
  document.getElementById('moAffiliateFields').style.display = checked ? 'block' : 'none';
  if (checked) populateAffiliateNameOptions();

  document.getElementById('moNamaPembeliSubtotalRow').style.display = checked ? 'none' : 'flex';
  for (const id of AFFILIATE_HIDDEN_FIELD_IDS) {
    if (checked) document.getElementById(id).value = '';
  }
}

// Isi <datalist> nama affiliate biar CS gampang milih nama yang sudah pernah dipakai
// (gak perlu ngetik ulang & typo-typo beda nama buat affiliate yang sama). Di-cache 1x
// per sesi halaman -- daftar ini gak sering berubah dalam satu sesi kerja.
let affiliateNameOptionsCache = null;
async function populateAffiliateNameOptions() {
  if (!affiliateNameOptionsCache) {
    try {
      const data = await api('/affiliate/list');
      affiliateNameOptionsCache = data.affiliates || [];
    } catch (e) {
      affiliateNameOptionsCache = [];
    }
  }
  const dl = document.getElementById('moAffiliateNameOptions');
  dl.innerHTML = affiliateNameOptionsCache.map((n) => `<option value="${n.replace(/"/g, '&quot;')}">`).join('');
}

// ---- Daftar barang per SKU (tiap baris = satu SKU + jumlahnya sendiri) ----
// State-nya dibaca langsung dari DOM pas submit (collectManualItems), jadi ngetik di kolom
// SKU/jumlah gak bikin baris dirender ulang & kehilangan fokus.
function addManualItemRow(sku, qty, focus) {
  const list = document.getElementById('moItemList');
  const row = document.createElement('div');
  row.className = 'item-row';
  row.innerHTML = `
    <input type="text" class="mo-item-sku" list="moSkuOptions" placeholder="Kode SKU, contoh: SP30S" aria-label="Kode SKU" autocomplete="off">
    <div class="qty-stepper">
      <button type="button" class="mo-qty-minus" aria-label="Kurangi jumlah">&minus;</button>
      <input type="text" class="mo-item-qty" inputmode="numeric" aria-label="Jumlah" value="1">
      <button type="button" class="mo-qty-plus" aria-label="Tambah jumlah">+</button>
    </div>
    <button type="button" class="item-remove" aria-label="Hapus baris" title="Hapus baris">&times;</button>`;
  const skuInput = row.querySelector('.mo-item-sku');
  const qtyInput = row.querySelector('.mo-item-qty');
  skuInput.value = sku || '';
  qtyInput.value = String(qty || 1);

  const step = (d) => {
    const cur = parseInt(qtyInput.value, 10) || 0;
    qtyInput.value = String(Math.max(1, cur + d));
    updateManualItemTotal();
  };
  row.querySelector('.mo-qty-minus').onclick = () => step(-1);
  row.querySelector('.mo-qty-plus').onclick = () => step(1);
  row.querySelector('.item-remove').onclick = () => {
    row.remove();
    if (!list.children.length) addManualItemRow('', 1, false);
    updateManualItemTotal();
  };
  skuInput.addEventListener('input', updateManualItemTotal);
  qtyInput.addEventListener('input', () => {
    qtyInput.value = qtyInput.value.replace(/[^0-9]/g, '');
    updateManualItemTotal();
  });
  qtyInput.addEventListener('blur', () => { if (!parseInt(qtyInput.value, 10)) { qtyInput.value = '1'; updateManualItemTotal(); } });
  // Enter = tambah baris SKU berikutnya, biar input banyak SKU cepat tanpa pegang mouse.
  [skuInput, qtyInput].forEach((el) => el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addManualItemRow('', 1, true); }
  }));

  list.appendChild(row);
  updateManualItemTotal();
  if (focus) skuInput.focus();
}

// Baca baris-baris barang dari form. Baris yang SKU-nya kosong dilewatin.
function collectManualItems() {
  return [...document.querySelectorAll('#moItemList .item-row')].map((row) => ({
    sku: row.querySelector('.mo-item-sku').value.trim(),
    qty: parseInt(row.querySelector('.mo-item-qty').value, 10) || 0,
  })).filter((it) => it.sku);
}

function updateManualItemTotal() {
  const items = collectManualItems();
  const total = items.reduce((sum, it) => sum + it.qty, 0);
  const el = document.getElementById('moItemTotal');
  el.innerHTML = items.length ? `Total <b>${total}</b> barang dari <b>${items.length}</b> SKU` : 'Belum ada SKU diisi';
  // Tombol hapus dimatikan kalau cuma tersisa satu baris kosong.
  const rows = document.querySelectorAll('#moItemList .item-row');
  rows.forEach((r) => { r.querySelector('.item-remove').disabled = rows.length === 1 && !items.length; });
}

// Saran SKU dari data inventory (opsional) -- kalau akun gak punya akses lihat stok atau
// request gagal, form tetap jalan dengan input SKU bebas.
let moSkuOptionsLoaded = false;
async function populateSkuOptions() {
  if (moSkuOptionsLoaded) return;
  moSkuOptionsLoaded = true;
  try {
    const data = await api('/inventory/products');
    const esc = (t) => String(t || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    document.getElementById('moSkuOptions').innerHTML = (data.products || [])
      .map((p) => `<option value="${esc(p.sku)}" label="${esc(p.name)}"></option>`).join('');
  } catch (e) { /* abaikan: autocomplete SKU cuma pelengkap */ }
}

function openManualOrderForm() {
  MANUAL_ORDER_FIELD_IDS.forEach((id) => { document.getElementById(id).value = ''; });
  document.getElementById('moItemList').innerHTML = '';
  addManualItemRow('', 1, false);
  populateSkuOptions();
  document.getElementById('moNamaPembeliSubtotalRow').style.display = 'flex';
  document.getElementById('moIsAffiliate').checked = false;
  document.getElementById('moAffiliateFields').style.display = 'none';
  document.getElementById('moErrorMsg').style.display = 'none';
  document.getElementById('moSuccessMsg').style.display = 'none';
  // Default waktu pesanan ke sekarang (biar CS gak perlu isi manual kalau memang baru masuk)
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  document.getElementById('moWaktuPesanan').value =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
  document.getElementById('manualOrderOverlay').style.display = 'flex';
  document.getElementById('moNoPesanan').focus();
}

function closeManualOrderForm() {
  document.getElementById('manualOrderOverlay').style.display = 'none';
}

// Konversi value <input type="datetime-local"> ("YYYY-MM-DDTHH:mm") ke format
// "DD-MM-YYYY HH:mm:ss" yang dipakai konsisten di seluruh sistem (sama kayak hasil import file).
function formatWaktuPesananForBackend(datetimeLocalValue) {
  if (!datetimeLocalValue) return '';
  const m = datetimeLocalValue.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!m) return '';
  const [, yyyy, mm, dd, hh, min] = m;
  return `${dd}-${mm}-${yyyy} ${hh}:${min}:00`;
}

async function submitManualOrder() {
  const errBox = document.getElementById('moErrorMsg');
  const okBox = document.getElementById('moSuccessMsg');
  const btn = document.getElementById('moSubmitBtn');
  errBox.style.display = 'none';
  okBox.style.display = 'none';

  const noPesanan = document.getElementById('moNoPesanan').value.trim();
  if (!noPesanan) {
    errBox.textContent = 'No. Pesanan wajib diisi';
    errBox.style.display = 'block';
    return;
  }

  const items = collectManualItems();
  const badQty = items.find((it) => !Number.isInteger(it.qty) || it.qty < 1);
  if (badQty) {
    errBox.textContent = `Jumlah untuk SKU ${badQty.sku} harus minimal 1`;
    errBox.style.display = 'block';
    return;
  }

  const payload = {
    no_pesanan: noPesanan,
    no_resi: document.getElementById('moNoResi').value.trim(),
    toko: document.getElementById('moToko').value.trim(),
    platform: document.getElementById('moPlatform').value.trim(),
    opsi_pengiriman: document.getElementById('moOpsiPengiriman').value.trim(),
    waktu_pesanan_dibuat: formatWaktuPesananForBackend(document.getElementById('moWaktuPesanan').value),
    nama_pembeli: document.getElementById('moNamaPembeli').value.trim(),
    subtotal_pesanan: document.getElementById('moSubtotal').value.trim(),
    // Barang dikirim per SKU (kode + jumlahnya masing-masing); backend yang nyusun kolom
    // `sku` ("SP30S x2, SP74 x1") dan total `jumlah`.
    items,
    alamat: document.getElementById('moAlamat').value.trim(),
    is_affiliate: document.getElementById('moIsAffiliate').checked,
    affiliate_name: document.getElementById('moAffiliateName').value.trim(),
    affiliate_ongkir: document.getElementById('moAffiliateOngkir').value.trim(),
  };

  btn.disabled = true;
  btn.textContent = 'Menyimpan...';
  try {
    const data = await api('/import/manual', { method: 'POST', body: JSON.stringify(payload) });
    okBox.textContent = data.is_duplicate
      ? `Pesanan ${data.no_pesanan} sudah ada. Data diperbarui.`
      : `Pesanan ${data.no_pesanan} berhasil ditambahkan.`;
    okBox.style.display = 'block';
    invalidateShippingSummaryCache();
    setTimeout(closeManualOrderForm, 1400);
  } catch (e) {
    errBox.textContent = e.message || 'Gagal menyimpan pesanan';
    errBox.style.display = 'block';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Simpan pesanan';
  }
}

// ---------- Kirim Pesanan (khusus admin) ----------
let kirimPesananFailedRows = []; // hasil terakhir, dipakai buat tombol "Unduh Data Gagal"

async function doKirimPesanan() {
  const fileInput = document.getElementById('kirimPesananFileInput');
  const resultEl = document.getElementById('kirimPesananResult');
  const failedCard = document.getElementById('kirimPesananFailedCard');
  if (!fileInput.files[0]) {
    resultEl.innerHTML = '<div class="error-msg">Pilih file dulu.</div>';
    return;
  }
  const packerSelect = document.getElementById('kirimPesananPackerSelect');
  const packerId = packerSelect ? packerSelect.value : '';

  const formData = new FormData();
  formData.append('file', fileInput.files[0]);
  if (packerId) formData.append('packed_by', packerId);
  resultEl.innerHTML = '<div class="empty-state">Memproses...</div>';
  failedCard.style.display = 'none';
  try {
    const data = await api('/kirim-pesanan', { method: 'POST', body: formData });
    kirimPesananFailedRows = data.failed || [];
    resultEl.innerHTML = `<div class="result-box ${kirimPesananFailedRows.length ? 'result-danger' : 'result-ok'}">
      <div class="icon">${statusIcon(kirimPesananFailedRows.length ? 'warn' : 'ok')}</div>
      <div class="msg">${data.updated} pesanan ditandai "Dikirim"</div>
      <div class="sub">${data.total_rows} baris dibaca dari file${data.skipped_duplicate_in_file ? `, ${data.skipped_duplicate_in_file} baris duplikat dilewati` : ''}${data.skipped_already_dikirim ? `, ${data.skipped_already_dikirim} pesanan sudah "Dikirim" sebelumnya (dilewati, tidak ditimpa)` : ''}${kirimPesananFailedRows.length ? `, ${kirimPesananFailedRows.length} pesanan gagal (tidak ditemukan di database)` : ''}${data.packed_by_updated ? `, ${data.packed_by_updated} pesanan ditandai "Packing oleh" sesuai pilihan` : ''}</div>
    </div>`;
    fileInput.value = '';
    invalidateShippingSummaryCache();

    if (kirimPesananFailedRows.length) {
      failedCard.style.display = 'block';
      document.getElementById('kirimPesananFailedTable').innerHTML = kirimPesananFailedRows.map((r) => `
        <tr>
          <td>${r['No. Pesanan']}</td>
          <td>${r['No. Resi'] || '-'}</td>
          <td>${r['SKU'] || '-'}</td>
          <td>${r['Status di File'] || '-'}</td>
          <td>${r['Alasan Gagal']}</td>
        </tr>
      `).join('');
    }
  } catch (e) {
    resultEl.innerHTML = `<div class="result-box result-danger"><div class="icon">${statusIcon('warn')}</div><div class="msg">${e.message}</div></div>`;
  }
}

async function downloadKirimPesananFailed() {
  if (!kirimPesananFailedRows.length) return;
  try {
    const token = getToken();
    const res = await fetch('/api/kirim-pesanan/gagal-export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ rows: kirimPesananFailedRows }),
    });
    if (res.status === 401) { clearSession(); window.location.href = '/login.html'; return; }
    if (!res.ok) throw new Error('Gagal menyiapkan file');
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flowmua-kirim-pesanan-gagal-${todayStrLocal()}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
  } catch (e) {
    alert(e.message || 'Daftar pesanan yang gagal tidak bisa di-download. Coba lagi.');
  }
}

// ---------- Export Data ----------
const EXPORT_MAX_RANGE_DAYS = 31;

function toDateInputValue(d) {
  return d.toISOString().slice(0, 10);
}

function formatDateDisplay(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-');
  return `${d}/${m}/${y}`;
}

function initExportDefaults() {
  if (!exportRange.from || !exportRange.to) {
    const today = new Date();
    const monthAgo = new Date();
    monthAgo.setDate(today.getDate() - 29); // default: 30 hari terakhir (masih dalam batas 31 hari)
    exportRange = { from: toDateInputValue(monthAgo), to: toDateInputValue(today) };
  }
  renderExportRangeText();
}

function renderExportRangeText() {
  const el = document.getElementById('exportRangeText');
  if (!el) return;
  el.textContent = exportRange.from && exportRange.to
    ? `${formatDateDisplay(exportRange.from)} - ${formatDateDisplay(exportRange.to)}`
    : 'Pilih tanggal';
}

async function doExport() {
  const from = exportRange.from;
  const to = exportRange.to;
  const resultEl = document.getElementById('exportResult');

  if (!from || !to) {
    resultEl.innerHTML = '<div class="error-msg">Pilih tanggal awal dan tanggal akhir dulu.</div>';
    return;
  }
  if (new Date(to) < new Date(from)) {
    resultEl.innerHTML = '<div class="error-msg">Tanggal akhir harus setelah atau sama dengan tanggal awal</div>';
    return;
  }
  const rangeDays = Math.ceil((new Date(to) - new Date(from)) / (1000 * 60 * 60 * 24)) + 1;
  if (rangeDays > EXPORT_MAX_RANGE_DAYS) {
    resultEl.innerHTML = `<div class="error-msg">Rentang tanggal maksimal ${EXPORT_MAX_RANGE_DAYS} hari (1 bulan). Sekarang: ${rangeDays} hari.</div>`;
    return;
  }

  resultEl.innerHTML = '<div class="empty-state">Menyiapkan file export...</div>';
  try {
    const token = getToken();
    const res = await fetch(`/api/orders/export?from=${from}&to=${to}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (res.status === 401) {
      clearSession();
      window.location.href = '/login.html';
      return;
    }
    if (!res.ok) {
      let msg = 'Export gagal. Coba lagi.';
      try { const err = await res.json(); msg = err.error || msg; } catch (e) {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `flowmua-pesanan-${from}_sd_${to}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
    resultEl.innerHTML = `<div class="result-box result-ok">
      <div class="icon">${statusIcon('ok')}</div>
      <div class="msg">File sudah di-download</div>
      <div class="sub">Periode ${formatDateRange(from, to)}</div>
    </div>`;
  } catch (e) {
    resultEl.innerHTML = `<div class="result-box result-danger"><div class="icon">${statusIcon('warn')}</div><div class="msg">${e.message}</div></div>`;
  }
}

// ---------- Cek Status ----------
document.getElementById('searchInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doSearch();
});

function packingBadge(status) {
  return status === 'sudah_packing'
    ? '<span class="badge badge-ok">Sudah Packing</span>'
    : '<span class="badge badge-warn">Belum Packing</span>';
}
function resiBadge(status) {
  const map = {
    belum_dikirim: ['badge-muted', 'Belum Dikirim'],
    dikirim: ['badge-ok', 'Dikirim'],
    diterima: ['badge-ok', 'Diterima'],
  };
  const [cls, label] = map[status] || ['badge-muted', status];
  return `<span class="badge ${cls}">${label}</span>`;
}

function trackingLinkHtml(o) {
  // Begitu status_resi udah "dikirim"/"diterima" (artinya udah dikonfirmasi di-pickup
  // kurir), sistem berhenti auto-cek API BinderByte buat sisa perjalanan paket (biar
  // hemat kuota) -- arahkan langsung ke halaman resmi kurirnya.
  if (o.status_resi === 'belum_dikirim' || !o.trackingLink) return '';
  const link = o.trackingLink;
  const copyBtn = `<button type="button" class="btn-outline btn-sm" onclick="navigator.clipboard.writeText('${(o.no_resi || '').replace(/'/g, "\\'")}'); this.textContent='Disalin'; setTimeout(()=>this.textContent='Salin Resi', 1500);">Salin Resi</button>`;
  return `
    <div class="track-links">
      <a href="${link.url}" target="_blank" rel="noopener" class="btn-outline btn-sm">Lacak di ${link.courierName}</a>
      ${link.deepLink ? '' : copyBtn}
      ${link.deepLink ? '' : `<span class="hint">Tempel No. Resi di halaman ${link.courierName}.</span>`}
    </div>
  `;
}

function trackingInfoHtml(o) {
  if (o.trackError) return `<div class="error-msg" style="margin:14px 0 0;">${o.trackError}</div>`;
  const linkHtml = trackingLinkHtml(o);
  if (!o.resi_last_checked_at) return linkHtml;
  const checkedAt = new Date(o.resi_last_checked_at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
  const history = Array.isArray(o.resi_history) ? o.resi_history : [];
  const historyHtml = history.length ? `
    <details class="plain" style="margin-top:8px;">
      <summary>Riwayat perjalanan (${history.length})</summary>
      <div style="margin-top:6px;">
        ${history.map((h) => `
          <div class="track-step">
            <div>${h.desc || '-'}</div>
            <div class="hint">${h.date || ''}${h.location ? ' · ' + h.location : ''}</div>
          </div>
        `).join('')}
      </div>
    </details>
  ` : '';
  return `
    <div class="track-box">
      <div class="lbl">Status terbaru dari kurir</div>
      <div class="track-status">${o.resi_courier_status || '-'}</div>
      <div class="hint">Dicek ${checkedAt}</div>
      ${historyHtml}
    </div>
    ${linkHtml}
  `;
}

function renderOrderCards(orders) {
  document.getElementById('searchResults').innerHTML = orders.map((o) => `
    <div class="card order-card ${o.late && o.late.is_late ? 'cv-late' : ''}">
      <div class="order-top">
        <div>
          <div class="order-id">${o.no_pesanan}</div>
          ${(o.toko || o.platform) ? `<div class="order-resi">${[o.toko, platformLabel(o.platform)].filter(Boolean).join(' · ')}</div>` : ''}
        </div>
        <div class="cv-badges">
          ${packingBadge(o.status_packing)}
          ${resiBadge(o.status_resi)}
          ${o.late && o.late.level ? lateBadge(o.late) : ''}
        </div>
      </div>
      <div class="cv-grid">
        <div><span class="lbl">No. Resi</span>${o.no_resi || '-'}</div>
        <div><span class="lbl">Jasa Kirim</span>${o.opsi_pengiriman || '-'}</div>
        <div><span class="lbl">Waktu Pesanan</span>${o.waktu_pesanan_dibuat || '-'}</div>
        <div><span class="lbl">Penerima</span>${o.nama_penerima || '-'}${o.kota ? ', ' + o.kota : ''}</div>
        <div><span class="lbl">SKU</span>${formatSkuInline(o.sku)}</div>
        <div><span class="lbl">Subtotal</span>${formatRupiah(o.subtotal_pesanan)}</div>
        <div class="wide"><span class="lbl">Alamat</span>${o.alamat || '-'}</div>
        ${o.status_packing === 'sudah_packing' ? `<div class="wide"><span class="lbl">Dipacking Oleh</span>${o.packed_by_name || 'N/A'}${o.packed_at ? ' · ' + new Date(o.packed_at).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : ''}</div>` : ''}
      </div>
      ${trackingInfoHtml(o)}
      ${o.status_packing === 'sudah_packing' ? `
      <details class="stock-details" ontoggle="if (this.open && !this.dataset.loaded) { this.dataset.loaded = '1'; loadStockInfo(${o.id}, 'stockInfo-card-${o.id}'); }">
        <summary>Stok yang dipotong</summary>
        <div id="stockInfo-card-${o.id}" class="stock-panel-body"><span class="hint">Memuat...</span></div>
      </details>` : ''}
      <div class="order-edit">
        <div>
          <label for="resi-${o.id}">Status pengiriman</label>
          <div class="form-inline">
            <select id="resi-${o.id}">
              <option value="belum_dikirim" ${o.status_resi === 'belum_dikirim' ? 'selected' : ''}>Belum Dikirim</option>
              <option value="dikirim" ${o.status_resi === 'dikirim' ? 'selected' : ''}>Dikirim</option>
              <option value="diterima" ${o.status_resi === 'diterima' ? 'selected' : ''}>Diterima</option>
            </select>
            <button class="btn-outline" onclick="updateResi(${o.id})">Simpan</button>
          </div>
        </div>
        <div>
          <label for="packer-${o.id}">Dipacking oleh</label>
          <div class="form-inline">
            <select id="packer-${o.id}">
              <option value="">N/A</option>
            </select>
            <button class="btn-outline" onclick="updatePackedBy(${o.id})">Simpan</button>
          </div>
        </div>
      </div>
    </div>
  `).join('');
  orders.forEach((o) => populatePackerSelect('packer-' + o.id, o.packed_by));
}

// Cari dulu di database, lalu (kalau hasilnya gak kebanyakan) langsung cek status
// terbaru ke kurir buat tiap hasil yang PUNYA no. resi TAPI status-nya masih
// "belum_dikirim" -- gak perlu klik tombol lagi. Order yang udah "Dikirim"/"Diterima"
// dilewatin (udah dikonfirmasi di-pickup, hemat kuota API -- tinggal pakai tombol
// "Lacak di [Kurir]" buat pantau sisa perjalanannya).
const AUTO_TRACK_MAX_RESULTS = 10;

async function doSearch() {
  const q = document.getElementById('searchInput').value.trim();
  const resultsEl = document.getElementById('searchResults');
  if (!q) return;
  resultsEl.innerHTML = '<div class="empty-state">Mencari...</div>';
  try {
    const data = await api('/orders/search?q=' + encodeURIComponent(q));
    if (data.orders.length === 0) {
      resultsEl.innerHTML = '<div class="empty-state">Pesanan tidak ditemukan. Cek lagi nomornya. Bisa jadi pesanannya belum diimport.</div>';
      return;
    }

    if (data.orders.length > AUTO_TRACK_MAX_RESULTS) {
      // Kebanyakan hasil -> jangan auto-cek semua (bisa boros kuota API), tampilin apa adanya dulu.
      renderOrderCards(data.orders);
      return;
    }

    resultsEl.innerHTML = '<div class="empty-state">Mencari dan mengecek status terbaru ke kurir...</div>';
    const withTracking = await Promise.all(data.orders.map(async (o) => {
      if (!o.no_resi || o.status_resi !== 'belum_dikirim') return o;
      try {
        const res = await api(`/orders/${o.id}/refresh-status`, { method: 'POST' });
        return res.order;
      } catch (e) {
        return { ...o, trackError: e.message };
      }
    }));
    renderOrderCards(withTracking);
  } catch (e) {
    resultsEl.innerHTML = `<div class="empty-state">${e.message}</div>`;
  }
}


async function updateResi(id) {
  const status_resi = document.getElementById('resi-' + id).value;
  try {
    await api(`/orders/${id}/status-resi`, { method: 'PATCH', body: JSON.stringify({ status_resi }) });
    doSearch();
  } catch (e) {
    alert(e.message);
  }
}

// Set/koreksi manual siapa yang packing pesanan ini -- dipakai buat nutupin "N/A" di
// pesanan yang ditandai sudah packing lewat "Kirim Pesanan"/cek resi (bukan discan asli).
async function updatePackedBy(id) {
  const packed_by = document.getElementById('packer-' + id).value;
  try {
    await api(`/orders/${id}/packed-by`, { method: 'PATCH', body: JSON.stringify({ packed_by: packed_by || null }) });
    doSearch();
  } catch (e) {
    alert(e.message);
  }
}

// ---------- Kelola Akun ----------
const ROLE_LABEL_ID = { admin: 'Admin', cs: 'Customer Service', packing: 'Tim Packing', inventory: 'Staff Inventory' };
const PERM_LABELS = {
  view_stock: 'Lihat stok',
  adjust_stock: 'Tambah dan kurangi stok',
  manage_products: 'Tambah, edit, dan hapus produk',
  manage_users: 'Kelola akun',
};
let usersCache = [];

async function loadUsers() {
  try {
    const data = await api('/users');
    usersCache = data.users;
    const todoAll = (u) => !!(u && u.permissions && u.permissions.todo_all === true);
    const meTodoAll = todoAll(usersCache.find((u) => u.id === user.id));
    document.getElementById('usersTable').innerHTML = data.users.map((u) => `
      <tr>
        <td>${u.username}</td>
        <td>${u.full_name}</td>
        <td>${ROLE_LABEL_ID[u.role] || u.role}${u.role === 'admin' ? `<div class="hint">${todoAll(u) ? 'To-do: semua orang' : 'To-do: tugas sendiri'}</div>` : ''}</td>
        <td>${u.active ? '<span class="badge badge-ok">Aktif</span>' : '<span class="badge badge-muted">Nonaktif</span>'}</td>
        <td><div class="row-actions">
          ${u.role !== 'admin' ? `<button class="btn-outline btn-sm" onclick="openPermModal(${u.id})">Atur Akses</button>` : ''}
          ${u.role === 'admin' && meTodoAll && u.id !== user.id ? `<button class="btn-outline btn-sm" onclick="toggleTodoAll(${u.id}, ${!todoAll(u)})">${todoAll(u) ? 'Batasi To-Do' : 'Buka Semua To-Do'}</button>` : ''}
          ${u.id === user.id || (todoAll(u) && !meTodoAll) ? '' : `<button class="btn-outline btn-sm" onclick="openRoleModal(${u.id})">Ubah Role</button>`}
          ${todoAll(u) && !meTodoAll ? '' : `<button class="btn-outline btn-sm" onclick="openResetPwModal(${u.id})">Reset Password</button>
          <button class="btn-outline btn-sm" onclick="toggleActive(${u.id}, ${u.active ? 0 : 1})">${u.active ? 'Nonaktifkan' : 'Aktifkan'}</button>`}
          ${u.id === user.id || (todoAll(u) && !meTodoAll) ? '' : `<button class="btn-outline btn-sm btn-danger-outline" onclick="openDeleteUserModal(${u.id})">Hapus</button>`}
        </div></td>
      </tr>
    `).join('');
  } catch (e) { console.error(e); }
}

// Akses To-Do List akun admin: semua orang, atau tugasnya sendiri saja.
async function toggleTodoAll(userId, value) {
  const u = usersCache.find((x) => x.id === userId);
  if (!u || !confirm(value ? `Izinkan ${u.full_name} melihat dan mengatur to-do list semua orang?` : `Batasi ${u.full_name} supaya hanya melihat to-do list miliknya sendiri?`)) return;
  try {
    await api(`/users/${userId}/permissions`, { method: 'PATCH', body: JSON.stringify({ permissions: { todo_all: value } }) });
    toast('Akses to-do list disimpan.', 'ok');
  } catch (e) { alert(e.message || 'Gagal menyimpan akses. Coba lagi.'); }
  loadUsers();
}

function openPermModal(userId) {
  const u = usersCache.find((x) => x.id === userId);
  if (!u) return;
  document.getElementById('permSubtitle').textContent = `${u.full_name} · ${ROLE_LABEL_ID[u.role] || u.role}`;
  document.getElementById('permList').innerHTML = Object.keys(PERM_LABELS).map((key) => `
    <div class="perm-toggle-row">
      <span>${PERM_LABELS[key]}</span>
      <label class="perm-switch">
        <input type="checkbox" ${u.effective_permissions[key] ? 'checked' : ''} onchange="togglePerm(${u.id}, '${key}', this.checked)">
        <span class="slider"></span>
      </label>
    </div>
  `).join('');
  document.getElementById('permOverlay').style.display = 'flex';
}

function closePermModal() {
  document.getElementById('permOverlay').style.display = 'none';
}

async function togglePerm(userId, key, value) {
  try {
    const res = await api(`/users/${userId}/permissions`, {
      method: 'PATCH',
      body: JSON.stringify({ permissions: { [key]: value } }),
    });
    const idx = usersCache.findIndex((x) => x.id === userId);
    if (idx !== -1) usersCache[idx] = { ...usersCache[idx], ...res.user };
  } catch (e) {
    alert(e.message || 'Gagal memperbarui izin akses. Coba lagi.');
    openPermModal(userId); // revert tampilan toggle ke kondisi terakhir yang valid
  }
}

// ---------- Ubah role & hapus akun (khusus admin) ----------
let roleUserId = null;
function openRoleModal(userId) {
  const u = usersCache.find((x) => x.id === userId);
  if (!u) return;
  roleUserId = userId;
  document.getElementById('roleSubtitle').textContent = `${u.full_name} · ${ROLE_LABEL_ID[u.role] || u.role}`;
  document.getElementById('roleSelect').value = u.role;
  document.getElementById('roleMsg').textContent = '';
  document.getElementById('roleOverlay').style.display = 'flex';
}
function closeRoleModal() {
  document.getElementById('roleOverlay').style.display = 'none';
  roleUserId = null;
}
async function submitRole() {
  const u = usersCache.find((x) => x.id === roleUserId);
  const role = document.getElementById('roleSelect').value;
  const msg = document.getElementById('roleMsg');
  const btn = document.getElementById('roleBtn');
  if (!u) return;
  if (role === u.role) { msg.textContent = 'Pilih role yang berbeda dari role sekarang.'; return; }
  btn.disabled = true;
  msg.textContent = '';
  try {
    await api(`/users/${u.id}/role`, { method: 'PATCH', body: JSON.stringify({ role }) });
    packerOptionsCache = null;
    closeRoleModal();
    toast(`Role ${u.full_name} sekarang ${ROLE_LABEL_ID[role]}.`, 'ok');
    loadUsers();
  } catch (e) {
    msg.textContent = e.message || 'Gagal mengubah role. Coba lagi.';
  } finally {
    btn.disabled = false;
  }
}

let deleteUserId = null;
function openDeleteUserModal(userId) {
  const u = usersCache.find((x) => x.id === userId);
  if (!u) return;
  deleteUserId = userId;
  document.getElementById('deleteUserSubtitle').textContent = `${u.full_name} · ${u.username} · ${ROLE_LABEL_ID[u.role] || u.role}`;
  document.getElementById('deleteUserMsg').textContent = '';
  document.getElementById('deleteUserOverlay').style.display = 'flex';
}
function closeDeleteUserModal() {
  document.getElementById('deleteUserOverlay').style.display = 'none';
  deleteUserId = null;
}
async function submitDeleteUser() {
  const u = usersCache.find((x) => x.id === deleteUserId);
  const msg = document.getElementById('deleteUserMsg');
  const btn = document.getElementById('deleteUserBtn');
  if (!u) return;
  btn.disabled = true;
  msg.textContent = '';
  try {
    await api(`/users/${u.id}`, { method: 'DELETE' });
    packerOptionsCache = null;
    closeDeleteUserModal();
    toast(`Akun ${u.full_name} dihapus.`, 'ok');
    loadUsers();
  } catch (e) {
    msg.textContent = e.message || 'Gagal menghapus akun. Coba lagi.';
  } finally {
    btn.disabled = false;
  }
}

// ---------- Reset password akun (khusus admin) ----------
let resetPwUserId = null;

function openResetPwModal(userId) {
  const u = usersCache.find((x) => x.id === userId);
  if (!u) return;
  resetPwUserId = userId;
  document.getElementById('resetPwSubtitle').textContent = `${u.full_name} · ${u.username}`;
  const input = document.getElementById('resetPwInput');
  input.value = '';
  input.type = 'password';
  document.getElementById('resetPwShow').checked = false;
  document.getElementById('resetPwMsg').textContent = '';
  document.getElementById('resetPwOverlay').style.display = 'flex';
  setTimeout(() => input.focus(), 50);
}

function closeResetPwModal() {
  document.getElementById('resetPwOverlay').style.display = 'none';
  document.getElementById('resetPwInput').value = '';
  resetPwUserId = null;
}

async function submitResetPw() {
  const msg = document.getElementById('resetPwMsg');
  const btn = document.getElementById('resetPwBtn');
  const pw = document.getElementById('resetPwInput').value;
  if (!resetPwUserId) return;
  if (pw.length < 6) { msg.textContent = 'Password baru minimal 6 karakter.'; return; }
  const u = usersCache.find((x) => x.id === resetPwUserId);
  btn.disabled = true;
  msg.textContent = '';
  try {
    await api(`/users/${resetPwUserId}/reset-password`, { method: 'POST', body: JSON.stringify({ new_password: pw }) });
    closeResetPwModal();
    alert(`Password ${u ? u.username : 'akun'} berhasil diganti.`);
  } catch (e) {
    msg.textContent = e.message || 'Gagal mengganti password. Coba lagi.';
  } finally {
    btn.disabled = false;
  }
}

async function createUser() {
  const username = document.getElementById('newUsername').value.trim();
  const full_name = document.getElementById('newFullname').value.trim();
  const password = document.getElementById('newPassword').value;
  const role = document.getElementById('newRole').value;
  if (!username || !full_name || !password) { alert('Lengkapi semua kolom.'); return; }
  try {
    await api('/users', { method: 'POST', body: JSON.stringify({ username, full_name, password, role }) });
    document.getElementById('newUsername').value = '';
    document.getElementById('newFullname').value = '';
    document.getElementById('newPassword').value = '';
    loadUsers();
  } catch (e) { alert(e.message); }
}

async function toggleActive(id, active) {
  try {
    await api(`/users/${id}/active`, { method: 'PATCH', body: JSON.stringify({ active }) });
    loadUsers();
  } catch (e) { alert(e.message); }
}

// ---------- Performa Packing ----------
function todayStrLocal() {
  // Dipakai cuma buat default tampilan kalender; perhitungan rentang sesungguhnya tetap di server.
  return new Date().toISOString().slice(0, 10);
}

function initPerformance() {
  perfState = { preset: 'realtime', from: null, to: null };
  perfExpandedUsers.clear();
  closeCalPopup();
  loadPerformance();
}

function setPerfPreset(preset) {
  perfState = { preset, from: null, to: null };
  perfExpandedUsers.clear();
  closeCalPopup();
  loadPerformance();
}

function stopPerfLiveRefresh() {
  if (perfLiveTimer) { clearInterval(perfLiveTimer); perfLiveTimer = null; }
}

async function loadPerformance(silent) {
  stopPerfLiveRefresh();
  updatePerfChipsActive();

  // Auto-refresh (silent) TIDAK mengosongkan tampilan -- dulu tiap 20 detik papan peringkat
  // berkedip jadi "Memuat data..." lalu muncul lagi. Sekarang angkanya diganti di tempat.
  if (!silent) {
    document.getElementById('perfLeaderboard').innerHTML = '<div class="empty-state">Memuat data...</div>';
    document.getElementById('perfTrendChart').innerHTML = '';
  }

  try {
    const params = new URLSearchParams({ preset: perfState.preset });
    if (perfState.preset === 'custom') {
      params.set('from', perfState.from);
      params.set('to', perfState.to);
    }
    const data = await api('/packing/performance?' + params.toString());
    renderPerformance(data);

    if (perfState.preset === 'realtime') {
      perfLiveTimer = setInterval(() => { if (!document.hidden) loadPerformance(true); }, PERF_LIVE_REFRESH_MS);
    }
  } catch (e) {
    if (silent) {
      // Gagal refresh otomatis: biarkan data lama tampil, coba lagi di siklus berikutnya.
      perfLiveTimer = setInterval(() => { if (!document.hidden) loadPerformance(true); }, PERF_LIVE_REFRESH_MS);
      return;
    }
    document.getElementById('perfLeaderboard').innerHTML = `<div class="empty-state">${e.message}</div>`;
  }
}

function updatePerfChipsActive() {
  ['realtime', 'yesterday', 'month'].forEach((p) => {
    document.getElementById('chip-' + p).classList.toggle('active', perfState.preset === p);
  });
  document.getElementById('chip-custom').classList.toggle('active', perfState.preset === 'custom');
}

function renderPackerCourierBreakdown(u) {
  const breakdown = u.courier_breakdown || [];
  if (!breakdown.length) return '<div class="empty-state" style="padding:10px 0;">Tidak ada data kurir untuk packer ini.</div>';
  const max = breakdown[0].total || 1;
  return breakdown.map((c) => `
    <div class="perf-mini-row">
      <div class="perf-mini-top">
        <span class="perf-mini-name">${c.courier}</span>
        <span class="perf-mini-total">${c.total} pcs (${c.percentage}%)</span>
      </div>
      <div class="perf-bar-track perf-bar-track-mini"><div class="perf-bar-fill" style="width:${Math.round((c.total / max) * 100)}%"></div></div>
    </div>
  `).join('');
}

// Dipertahankan lintas re-render (bukan lokal ke satu render) supaya pas mode Real Time
// auto-refresh tiap beberapa detik, baris yang lagi dibuka gak ke-collapse balik.
// Dikunci ke user_id (bukan index urutan), soalnya urutan ranking bisa berubah antar refresh.
// (perfExpandedUsers dideklarasi di atas, deket state Performa Packing lain -- lihat catatan di sana)

function togglePackerDetail(userId, i) {
  const detail = document.getElementById('perfDetail-' + i);
  const caret = document.getElementById('perfCaret-' + i);
  if (!detail) return;
  const opening = !perfExpandedUsers.has(userId);
  if (opening) perfExpandedUsers.add(userId); else perfExpandedUsers.delete(userId);
  detail.style.display = opening ? 'block' : 'none';
  if (caret) caret.innerHTML = opening ? '&#9662;' : '&#9656;';
}

function renderPerformance(data) {
  document.getElementById('perfRangeLabel').textContent = data.range.from !== data.range.to
    ? `${formatWIBDateLabel(data.range.from)} – ${formatWIBDateLabel(data.range.to)}`
    : formatWIBDateLabel(data.range.from);

  document.getElementById('perfTotal').textContent = data.total_packing;
  document.getElementById('perfActivePackers').textContent = data.active_packers;
  document.getElementById('perfAvg').textContent = data.avg_per_packer;
  document.getElementById('perfBelum').textContent = data.belum_packing;
  document.getElementById('perfTotalSemua').textContent = data.total_semua;

  const board = document.getElementById('perfLeaderboard');
  if (!data.leaderboard.length) {
    board.innerHTML = '<div class="empty-state">Belum ada packing yang tercatat di periode ini.</div>';
  } else {
    const max = data.leaderboard[0].total || 1;
    board.innerHTML = data.leaderboard.map((u, i) => {
      const isOpen = perfExpandedUsers.has(u.user_id);
      return `
      <div class="perf-rank-row perf-rank-clickable ${i < 3 ? 'rank-' + (i + 1) : ''}" onclick="togglePackerDetail(${u.user_id}, ${i})">
        <div class="perf-rank-num">${i + 1}</div>
        <div class="perf-rank-body">
          <div class="perf-rank-top">
            <div class="perf-rank-name">${u.full_name} <span class="perf-rank-caret" id="perfCaret-${i}">${isOpen ? '&#9662;' : '&#9656;'}</span></div>
            <div class="perf-rank-total">${u.total}<span class="unit">pcs (${u.percentage}%)</span></div>
          </div>
          <div class="perf-bar-track"><div class="perf-bar-fill" style="width:${Math.round((u.total / max) * 100)}%"></div></div>
          <div class="perf-packer-detail" id="perfDetail-${i}" style="display:${isOpen ? 'block' : 'none'};">
            ${renderPackerCourierBreakdown(u)}
          </div>
        </div>
      </div>
    `;
    }).join('');
  }

  const courierWrap = document.getElementById('perfCourierBreakdown');
  const courierBreakdown = data.courier_breakdown || [];
  if (!courierBreakdown.length) {
    courierWrap.innerHTML = '<div class="empty-state">Belum ada packing yang tercatat di periode ini.</div>';
  } else {
    const maxCourier = courierBreakdown[0].total || 1;
    courierWrap.innerHTML = courierBreakdown.map((c) => `
      <div class="perf-rank-row">
        <div class="perf-rank-body">
          <div class="perf-rank-top">
            <div class="perf-rank-name">${c.courier}</div>
            <div class="perf-rank-total">${c.total}<span class="unit">pcs (${c.percentage}%)</span></div>
          </div>
          <div class="perf-bar-track"><div class="perf-bar-fill" style="width:${Math.round((c.total / maxCourier) * 100)}%"></div></div>
        </div>
      </div>
    `).join('');
  }

  const trendWrap = document.getElementById('perfTrendChart');
  const trend = data.daily_trend || [];
  if (!trend.length) {
    trendWrap.innerHTML = '<div class="empty-state">Tidak ada data.</div>';
  } else {
    const maxTrend = Math.max(1, ...trend.map((d) => d.total));
    trendWrap.innerHTML = trend.map((d) => {
      const heightPct = Math.round((d.total / maxTrend) * 100);
      const label = new Date(d.date + 'T00:00:00Z').toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
      return `
        <div class="trend-bar-col" title="${d.date}: ${d.total} pcs">
          <div class="trend-bar-value">${d.total}</div>
          <div class="trend-bar ${d.total > 0 ? 'has-value' : ''}" style="height:${Math.max(heightPct, 2)}%"></div>
          <div class="trend-bar-label">${label}</div>
        </div>
      `;
    }).join('');
  }
}

// ---------- Affiliate ----------
function initAffiliate() {
  affiliateState = { preset: 'this_month', from: null, to: null };
  affiliateExpanded.clear();
  closeCalPopup('affiliate');
  loadAffiliateSummary();
}

function setAffiliatePreset(preset) {
  affiliateState = { preset, from: null, to: null };
  affiliateExpanded.clear();
  closeCalPopup('affiliate');
  loadAffiliateSummary();
}

function updateAffiliateChipsActive() {
  ['this_month', 'last_month'].forEach((p) => {
    document.getElementById('chip-aff-' + p).classList.toggle('active', affiliateState.preset === p);
  });
  document.getElementById('chip-aff-custom').classList.toggle('active', affiliateState.preset === 'custom');
}

async function loadAffiliateSummary() {
  updateAffiliateChipsActive();
  document.getElementById('affiliateLeaderboard').innerHTML = '<div class="empty-state">Memuat data...</div>';
  document.getElementById('affiliateMotifBreakdown').innerHTML = '<div class="empty-state">Memuat data...</div>';

  try {
    const params = new URLSearchParams({ preset: affiliateState.preset });
    if (affiliateState.preset === 'custom') {
      params.set('from', affiliateState.from);
      params.set('to', affiliateState.to);
    }
    const data = await api('/affiliate/summary?' + params.toString());
    renderAffiliateSummary(data);
  } catch (e) {
    document.getElementById('affiliateLeaderboard').innerHTML = `<div class="empty-state">${e.message}</div>`;
    document.getElementById('affiliateMotifBreakdown').innerHTML = '';
  }
}

function renderAffiliateSummary(data) {
  document.getElementById('affiliateRangeLabel').textContent = prettyRangeLabel(data.range.label);
  document.getElementById('affTotalOrders').textContent = data.total_orders;
  document.getElementById('affTotalOngkir').textContent = formatRupiah(data.total_ongkir);
  document.getElementById('affActiveCount').textContent = data.affiliates.length;

  const board = document.getElementById('affiliateLeaderboard');
  if (!data.affiliates.length) {
    board.innerHTML = '<div class="empty-state">Belum ada pesanan affiliate yang tercatat di periode ini.</div>';
  } else {
    const max = Math.max(1, ...data.affiliates.map((a) => a.total_ongkir));
    board.innerHTML = data.affiliates.map((a, i) => {
      const isOpen = affiliateExpanded.has(a.affiliate_name);
      const motifChips = (a.motifs || []).slice(0, 4).map((m) => `<span class="sku-chip">${m.motif} <span class="sku-chip-qty">&times;${m.total}</span></span>`).join('');
      return `
      <div class="perf-rank-row perf-rank-clickable" onclick="toggleAffiliateDetail('${a.affiliate_name.replace(/'/g, "\\'")}', ${i})">
        <div class="perf-rank-body">
          <div class="perf-rank-top">
            <div class="perf-rank-name">${a.affiliate_name} <span class="perf-rank-caret" id="affCaret-${i}">${isOpen ? '&#9662;' : '&#9656;'}</span></div>
            <div class="perf-rank-total">${formatRupiah(a.total_ongkir)}<span class="unit">${a.total_orders} pesanan</span></div>
          </div>
          <div class="perf-bar-track"><div class="perf-bar-fill" style="width:${Math.round((a.total_ongkir / max) * 100)}%"></div></div>
          ${motifChips ? `<div class="sku-chip-list" style="margin-top:8px; max-width:none;">${motifChips}</div>` : ''}
          <div class="perf-packer-detail" id="affDetail-${i}" style="display:${isOpen ? 'block' : 'none'};">
            <div class="empty-state" id="affOrdersWrap-${i}">Memuat pesanan...</div>
          </div>
        </div>
      </div>
    `;
    }).join('');
    // Kalau ada baris yang lagi expanded dari render sebelumnya (misal auto-refresh
    // sewaktu-waktu ditambahin), langsung tarik ulang detailnya.
    data.affiliates.forEach((a, i) => {
      if (affiliateExpanded.has(a.affiliate_name)) loadAffiliateOrders(a.affiliate_name, i);
    });
  }

  const motifWrap = document.getElementById('affiliateMotifBreakdown');
  const motifs = data.motif_breakdown || [];
  if (!motifs.length) {
    motifWrap.innerHTML = '<div class="empty-state">Belum ada data motif di periode ini.</div>';
  } else {
    const maxMotif = Math.max(1, ...motifs.map((m) => m.total));
    // Sengaja gak nampilin nominal (Rp) di sini -- section ini buat tracking motif produk
    // paling sering dikirim (buat affiliate), bukan buat lihat pengeluaran, jadi cukup
    // jumlah pesanannya aja. Nominal ongkir tetap ada di "Rekap per Affiliate" di atas.
    motifWrap.innerHTML = motifs.map((m) => `
      <div class="perf-rank-row">
        <div class="perf-rank-body">
          <div class="perf-rank-top">
            <div class="perf-rank-name">${m.motif}</div>
            <div class="perf-rank-total">${m.total}<span class="unit">pesanan</span></div>
          </div>
          <div class="perf-bar-track"><div class="perf-bar-fill" style="width:${Math.round((m.total / maxMotif) * 100)}%"></div></div>
        </div>
      </div>
    `).join('');
  }
}

function toggleAffiliateDetail(affiliateName, i) {
  const detail = document.getElementById('affDetail-' + i);
  const caret = document.getElementById('affCaret-' + i);
  if (!detail) return;
  const opening = !affiliateExpanded.has(affiliateName);
  if (opening) affiliateExpanded.add(affiliateName); else affiliateExpanded.delete(affiliateName);
  detail.style.display = opening ? 'block' : 'none';
  if (caret) caret.innerHTML = opening ? '&#9662;' : '&#9656;';
  if (opening) loadAffiliateOrders(affiliateName, i);
}

async function loadAffiliateOrders(affiliateName, i) {
  const wrap = document.getElementById('affOrdersWrap-' + i);
  if (!wrap) return;
  try {
    const params = new URLSearchParams({ affiliate_name: affiliateName, preset: affiliateState.preset });
    if (affiliateState.preset === 'custom') {
      params.set('from', affiliateState.from);
      params.set('to', affiliateState.to);
    }
    const data = await api('/affiliate/orders?' + params.toString());
    if (!data.orders.length) {
      wrap.outerHTML = '<div class="empty-state" style="padding:10px 0;">Tidak ada pesanan di periode ini.</div>';
      return;
    }
    wrap.outerHTML = `
      <div class="table-wrap" style="margin-top:4px;">
        <table>
          <thead><tr><th>No. Pesanan</th><th>Waktu Pesanan</th><th>Motif</th><th>Ongkir</th><th>SKU</th></tr></thead>
          <tbody>
            ${data.orders.map((o) => `
              <tr onclick="event.stopPropagation();" style="cursor:default;">
                <td>${o.no_pesanan}</td>
                <td>${o.waktu_pesanan_dibuat || '-'}</td>
                <td>${o.affiliate_motif || '-'}</td>
                <td>${formatRupiah(o.affiliate_ongkir)}</td>
                <td>${formatSkuInline(o.sku)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  } catch (e) {
    wrap.outerHTML = `<div class="empty-state" style="padding:10px 0;">${e.message}</div>`;
  }
}

// ---------- Estimasi Penghasilan ----------
// Backend: api/_lib/routes/estimasi.js. Harga SKU Advance Fulfilment: api/_lib/skuPrices.js.
function estEsc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function estRupiah(n) {
  return 'Rp' + Math.round(Number(n) || 0).toLocaleString('id-ID');
}
function estNum(n) {
  return (Number(n) || 0).toLocaleString('id-ID');
}

function renderEstimasiExportRangeText() {
  const el = document.getElementById('estExportRangeText');
  if (!el) return;
  el.textContent = estimasiExportRange.from && estimasiExportRange.to
    ? `${formatDateDisplay(estimasiExportRange.from)} - ${formatDateDisplay(estimasiExportRange.to)}`
    : 'Pilih tanggal';
}

function initEstimasi() {
  estimasiState = { preset: 'this_month', from: null, to: null };
  estimasiDay = null;
  closeCalPopup('estimasi');
  closeCalPopup('estexport');
  if (!estimasiExportRange.from || !estimasiExportRange.to) {
    // default: tanggal 1 bulan ini sampai hari ini (otomatis <= 31 hari)
    const today = new Date();
    estimasiExportRange = { from: toDateInputValue(new Date(today.getFullYear(), today.getMonth(), 1)), to: toDateInputValue(today) };
  }
  renderEstimasiExportRangeText();
  loadEstimasi();
}

function setEstimasiPreset(preset) {
  estimasiState = { preset, from: null, to: null };
  estimasiDay = null;
  closeCalPopup('estimasi');
  loadEstimasi();
}

// ---------- Konfigurasi Harga (potongan advance shipment & harga per SKU) ----------
let konfigPrices = [];

async function loadKonfigurasi() {
  const body = document.getElementById('konfigPriceTable');
  body.innerHTML = '<tr><td colspan="4" class="empty-state">Memuat data...</td></tr>';
  try {
    const d = await api('/estimasi/config');
    konfigPrices = d.prices || [];
    document.getElementById('konfigPotongan').value = d.potongan;
    document.getElementById('konfigNotReady').textContent = d.ready === false
      ? 'Konfigurasi belum aktif. Jalankan migration-estimasi-config.sql di Supabase SQL Editor. Sebelum itu, estimasi pakai potongan 26% dan harga bawaan sistem.'
      : '';
    renderKonfigPrices();
    renderKonfigSheet(d.sheet);
    const ex = d.defaults && d.defaults.exact ? Object.entries(d.defaults.exact).map(([k, v]) => `${estEsc(k)} ${estRupiah(v)}`).join(', ') : '';
    const bs = d.defaults && d.defaults.by_size ? ['S', 'M', 'L', 'XL'].filter((k) => d.defaults.by_size[k] != null).map((k) => `${k} ${estRupiah(d.defaults.by_size[k])}`).join(', ') : '';
    document.getElementById('konfigDefaults').innerHTML = `Urutan harga: tabel Harga per SKU di atas, lalu Google Sheet (kolom toko kalau pesanannya punya toko, kalau tidak Harga Normal), lalu harga bawaan sistem untuk SKU yang tidak ada di sheet. SKU paket <b>PKT{n}-KODE</b> (PKT12, PKT20, PKT50, PKT100, dst.) otomatis dipecah jadi <b>KODE × n pcs</b>, lalu dihargai dari price list satuan × jumlah pcs. Harga bawaan ini hanya acuan: harga yang disimpan di atas selalu diutamakan. Kalau motifnya belum ada di price list, dipakai harga paket 50 per ukuran${bs ? ` (${bs})` : ''}.${ex ? ' Harga khusus bawaan: ' + ex + '.' : ''}`;
  } catch (e) {
    body.innerHTML = `<tr><td colspan="4" class="empty-state">${estEsc(e.message)}</td></tr>`;
  }
}

// Status price list Google Sheet (sinkron otomatis, lihat api/_lib/priceSheet.js).
function renderKonfigSheet(s) {
  const el = document.getElementById('konfigSheetStatus');
  if (!el) return;
  if (!s) { el.textContent = ''; return; }
  document.getElementById('konfigSheetUrl').value = s.custom_url || '';
  const waktu = s.fetched_at ? new Date(s.fetched_at).toLocaleString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }) + ' WIB' : '-';
  const link = `<a href="${estEsc(s.sheet_edit_url)}" target="_blank" rel="noopener">Buka sheet</a>`;
  const toko = s.stores && s.stores.length ? ` Kolom harga toko: ${s.stores.map(estEsc).join(', ')}.` : '';
  if (s.source === 'live' && !s.error) {
    el.style.color = '';
    el.innerHTML = `<b>Tersambung.</b> ${estNum(s.sku_count)} SKU, terakhir dibaca ${estEsc(waktu)}.${toko} ${link}`;
  } else if (s.source === 'live') {
    el.style.color = 'var(--danger)';
    el.innerHTML = `Pembacaan terakhir gagal: ${estEsc(s.error)} Masih memakai harga yang dibaca ${estEsc(waktu)} (${estNum(s.sku_count)} SKU). ${link}`;
  } else {
    el.style.color = 'var(--danger)';
    el.innerHTML = `<b>Belum tersambung otomatis.</b> ${estEsc(s.error || 'Sheet belum dibaca.')} Sementara memakai salinan sheet per ${estEsc(waktu)} (${estNum(s.sku_count)} SKU). ${link}`;
  }
}

async function saveKonfigSheet() {
  const msg = document.getElementById('konfigSheetMsg');
  msg.textContent = 'Menyimpan dan membaca sheet...';
  try {
    const d = await api('/estimasi/config/sheet', { method: 'PUT', body: JSON.stringify({ url: document.getElementById('konfigSheetUrl').value.trim() }) });
    renderKonfigSheet(d.sheet);
    msg.textContent = d.sheet && d.sheet.source === 'live' && !d.sheet.error ? 'Link tersimpan, sheet berhasil dibaca.' : 'Link tersimpan, tapi sheet belum bisa dibaca.';
  } catch (e) {
    msg.textContent = e.message;
  }
}

async function syncKonfigSheet() {
  const msg = document.getElementById('konfigSheetMsg');
  msg.textContent = 'Membaca sheet...';
  try {
    const d = await api('/estimasi/config/sheet/sync', { method: 'POST' });
    renderKonfigSheet(d.sheet);
    msg.textContent = d.sheet && d.sheet.source === 'live' && !d.sheet.error ? 'Harga sudah diperbarui dari sheet.' : 'Sheet belum bisa dibaca.';
  } catch (e) {
    msg.textContent = e.message;
  }
}

function renderKonfigPrices() {
  const body = document.getElementById('konfigPriceTable');
  if (!konfigPrices.length) {
    body.innerHTML = '<tr><td colspan="4" class="empty-state">Belum ada harga yang diatur. Harga bawaan sistem dipakai.</td></tr>';
    return;
  }
  body.innerHTML = konfigPrices.map((r) => `<tr>
    <td><b>${estEsc(r.sku)}</b></td>
    <td style="text-align:right;">${estRupiah(r.price)}</td>
    <td>${estEsc(r.note || '')}</td>
    <td style="text-align:center; white-space:nowrap;">
      <div class="row-actions"><button type="button" class="btn-outline btn-sm" data-sku="${estEsc(r.sku)}" onclick="editKonfigPrice(this.dataset.sku)">Ubah</button>
      <button type="button" class="btn-outline btn-sm" data-sku="${estEsc(r.sku)}" onclick="deleteKonfigPrice(this.dataset.sku)">Hapus</button></div>
    </td>
  </tr>`).join('');
}

async function saveKonfigPotongan() {
  const msg = document.getElementById('konfigPotonganMsg');
  const el = document.getElementById('konfigPotongan');
  const v = Number(String(el.value).replace(',', '.'));
  if (!isFinite(v) || v < 0 || v > 100) { msg.textContent = 'Potongan harus angka 0 sampai 100'; return; }
  msg.textContent = 'Menyimpan...';
  try {
    await api('/estimasi/config/potongan', { method: 'PUT', body: JSON.stringify({ potongan: v }) });
    msg.textContent = 'Tersimpan: ' + estNum(v) + '%';
  } catch (e) {
    msg.textContent = e.message;
  }
}

async function saveKonfigPrice() {
  const msg = document.getElementById('konfigPriceMsg');
  const sku = document.getElementById('konfigSku').value.trim();
  const price = document.getElementById('konfigPrice').value;
  const note = document.getElementById('konfigNote').value.trim();
  if (!sku) { msg.textContent = 'Kode SKU wajib diisi'; return; }
  if (price === '' || !isFinite(Number(price)) || Number(price) < 0) { msg.textContent = 'Harga wajib diisi (angka, Rp)'; return; }
  msg.textContent = 'Menyimpan...';
  try {
    await api('/estimasi/config/prices', { method: 'PUT', body: JSON.stringify({ sku, price: Number(price), note }) });
    document.getElementById('konfigSku').value = '';
    document.getElementById('konfigPrice').value = '';
    document.getElementById('konfigNote').value = '';
    msg.textContent = 'Harga tersimpan';
    loadKonfigurasi();
  } catch (e) {
    msg.textContent = e.message;
  }
}

function editKonfigPrice(sku) {
  const r = konfigPrices.find((x) => x.sku === sku);
  if (!r) return;
  document.getElementById('konfigSku').value = r.sku;
  document.getElementById('konfigPrice').value = r.price;
  document.getElementById('konfigNote').value = r.note || '';
  document.getElementById('konfigPriceMsg').textContent = 'Ubah harga lalu klik Simpan harga.';
  document.getElementById('konfigPrice').focus();
}

async function deleteKonfigPrice(sku) {
  if (!confirm('Hapus harga ' + sku + '? Setelah dihapus, harga bawaan sistem akan dipakai (kalau ada).')) return;
  const msg = document.getElementById('konfigPriceMsg');
  try {
    await api('/estimasi/config/prices/' + encodeURIComponent(sku), { method: 'DELETE' });
    msg.textContent = 'Harga dihapus';
    loadKonfigurasi();
  } catch (e) {
    msg.textContent = e.message;
  }
}

function updateEstimasiChipsActive() {
  ['today', 'yesterday', 'this_month', 'last_month'].forEach((p) => {
    document.getElementById('chip-est-' + p).classList.toggle('active', estimasiState.preset === p);
  });
  document.getElementById('chip-est-custom').classList.toggle('active', estimasiState.preset === 'custom');
}

function estimasiParams(extra) {
  const params = new URLSearchParams();
  if (estimasiDay) {
    params.set('preset', 'custom'); params.set('from', estimasiDay); params.set('to', estimasiDay);
  } else {
    params.set('preset', estimasiState.preset);
    if (estimasiState.preset === 'custom') { params.set('from', estimasiState.from); params.set('to', estimasiState.to); }
  }
  Object.entries(extra || {}).forEach(([k, v]) => params.set(k, v));
  return params;
}

async function loadEstimasi() {
  updateEstimasiChipsActive();
  const seq = ++estimasiReqSeq;
  document.getElementById('estMonthTable').innerHTML = '<div class="empty-state">Memuat data...</div>';
  document.getElementById('estDayTable').innerHTML = '<div class="empty-state">Memuat data...</div>';
  document.getElementById('estWarning').innerHTML = '';

  // Ringkasan selalu untuk SELURUH periode (bukan 1 hari), daftar pesanan boleh difokuskan ke 1 hari.
  const sumParams = new URLSearchParams({ preset: estimasiState.preset });
  if (estimasiState.preset === 'custom') { sumParams.set('from', estimasiState.from); sumParams.set('to', estimasiState.to); }
  try {
    const data = await api('/estimasi/summary?' + sumParams.toString());
    if (seq !== estimasiReqSeq) return;
    renderEstimasiSummary(data);
  } catch (e) {
    if (seq !== estimasiReqSeq) return;
    document.getElementById('estDayTable').innerHTML = `<div class="empty-state">${estEsc(e.message)}</div>`;
    document.getElementById('estMonthTable').innerHTML = '';
  }
  estimasiPage = 1;
  loadEstimasiOrders();
}

function renderEstimasiSummary(data) {
  document.getElementById('estimasiRangeLabel').textContent = prettyRangeLabel(data.range.label);
  document.getElementById('estTotal').textContent = estRupiah(data.total_estimasi);
  document.getElementById('estOrders').textContent = estNum(data.total_orders);
  document.getElementById('estQty').textContent = estNum(data.total_qty);
  const returEl = document.getElementById('estRetur');
  if (returEl) {
    returEl.textContent = estNum(data.total_retur || 0);
    document.getElementById('estReturNilai').textContent = data.total_retur ? '−' + estRupiah(data.total_retur_nilai) + ' tidak dihitung' : 'tidak ada retur';
  }
  document.getElementById('estPotonganInfo').textContent = estNum(data.potongan) + '%';

  if (data.sku_tanpa_harga && data.sku_tanpa_harga.length) {
    document.getElementById('estWarning').innerHTML = `<div class="notice"><span>
      <b>${estNum(data.orders_tanpa_harga)} pesanan dihitung Rp0</b> karena harga SKU-nya belum diatur:
      ${data.sku_tanpa_harga.slice(0, 15).map(estEsc).join(', ')}${data.sku_tanpa_harga.length > 15 ? ', ...' : ''}.
      <a href="/dashboard.html?tab=konfigurasi">Atur harga</a>
    </span></div>`;
  }

  const row = (cells, attrs) => `<tr ${attrs || ''}>${cells.map((c, i) => `<td style="${i > 0 ? 'text-align:right;' : ''}">${c}</td>`).join('')}</tr>`;
  // Kolom Retur: jumlah pesanan retur + nilainya (sudah TIDAK termasuk di Estimasi Penghasilan).
  const returCell = (n, nilai) => (n ? `<span class="badge badge-danger">${estNum(n)}</span> <span class="hint">−${estRupiah(nilai)}</span>` : '<span class="hint">-</span>');
  const head = (first) => `<thead><tr><th>${first}</th><th style="text-align:right;">Pesanan</th><th style="text-align:right;">Jumlah</th><th style="text-align:right;">Retur</th><th style="text-align:right;">Estimasi Penghasilan</th></tr></thead>`;
  const total = (label) => `<tfoot><tr style="font-weight:700;"><td>${label}</td><td style="text-align:right;">${estNum(data.total_orders)}</td><td style="text-align:right;">${estNum(data.total_qty)}</td><td style="text-align:right;">${returCell(data.total_retur, data.total_retur_nilai)}</td><td style="text-align:right;">${estRupiah(data.total_estimasi)}</td></tr></tfoot>`;

  const monthEl = document.getElementById('estMonthTable');
  if (!data.months.length) monthEl.innerHTML = '<div class="empty-state">Belum ada pesanan di periode ini.</div>';
  else {
    monthEl.innerHTML = `<div class="table-wrap"><table>${head('Bulan')}<tbody>${data.months.map((m) => row([estEsc(m.label), estNum(m.orders), estNum(m.qty), returCell(m.retur, m.retur_nilai), `<b>${estRupiah(m.estimasi)}</b>`])).join('')}</tbody>${total('Total')}</table></div>`;
  }

  const dayEl = document.getElementById('estDayTable');
  if (!data.days.length) dayEl.innerHTML = '<div class="empty-state">Belum ada pesanan di periode ini.</div>';
  else {
    dayEl.innerHTML = `<div class="table-wrap"><table>${head('Hari')}<tbody>${data.days.map((d) => row(
      [estEsc(d.label), estNum(d.orders), estNum(d.qty), returCell(d.retur, d.retur_nilai), `<b>${estRupiah(d.estimasi)}</b>`],
      `class="order-row" style="cursor:pointer;${estimasiDay === d.date ? 'background:var(--bg-sunk);' : ''}" onclick="selectEstimasiDay('${d.date}')"`
    )).join('')}</tbody>${total('Total')}</table></div>`;
  }
}

function selectEstimasiDay(dateStr) {
  estimasiDay = estimasiDay === dateStr ? null : dateStr;
  estimasiPage = 1;
  // Highlight baris hari terpilih tanpa narik ulang ringkasan.
  document.querySelectorAll('#estDayTable tr.order-row').forEach((tr) => {
    tr.style.background = tr.getAttribute('onclick').includes(`'${estimasiDay}'`) ? 'var(--bg-sunk)' : '';
  });
  loadEstimasiOrders();
  document.getElementById('estDetailTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function clearEstimasiDay() {
  estimasiDay = null;
  document.querySelectorAll('#estDayTable tr.order-row').forEach((tr) => { tr.style.background = ''; });
  estimasiPage = 1;
  loadEstimasiOrders();
}

async function loadEstimasiOrders() {
  const seq = ++estimasiOrdersSeq;
  const tbody = document.getElementById('estOrdersTable');
  const filterEl = document.getElementById('estDetailFilter');
  tbody.innerHTML = '<tr><td colspan="6" class="empty-state">Memuat data...</td></tr>';
  document.getElementById('estDetailTitle').textContent = estimasiDay ? `Detail Pesanan: ${formatWIBDateLabel(estimasiDay)}` : 'Detail Pesanan';
  if (estimasiDay) {
    filterEl.style.display = 'block';
    filterEl.innerHTML = `<button type="button" class="btn-outline btn-sm" onclick="clearEstimasiDay()">Tampilkan semua hari</button>`;
  } else {
    filterEl.style.display = 'none';
  }

  try {
    const data = await api('/estimasi/orders?' + estimasiParams({ page: estimasiPage, limit: 50 }).toString());
    if (seq !== estimasiOrdersSeq) return;
    estimasiTotalPages = data.total_pages;
    if (!data.orders.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-state">Belum ada pesanan.</td></tr>';
    } else {
      tbody.innerHTML = data.orders.map((o) => {
        const noPrice = o.sku_tanpa_harga && o.sku_tanpa_harga.length;
        const tag = o.sumber === 'dana_platform' ? ' <span class="badge badge-muted tag-inline" title="Dari Pelepasan Dana Platform">Dana Platform</span>' : o.sumber === 'harga_sku' ? ' <span class="badge badge-muted tag-inline" title="Dihitung dari harga per SKU' + (o.potongan != null ? ' (' + estRupiah(o.bruto) + ' dikurangi ' + o.potongan + '%)' : '') + '">Harga SKU' + (o.potongan ? ' −' + o.potongan + '%' : '') + '</span>' : '';
        const warn = noPrice ? ` <span class="badge badge-warn tag-inline" title="${estEsc(o.sku_tanpa_harga.join(', '))}">Harga SKU belum ada</span>` : '';
        const acuan = o.sku_acuan && o.sku_acuan.length ? ` <span class="badge badge-muted tag-inline" title="Harga dari price list (satuan x pcs), hanya acuan: ${estEsc(o.sku_acuan.join(', '))}">Harga acuan</span>` : '';
        const hasSplit = o.sku_split && /dari PKT/i.test(o.sku_split);
        const splitNote = hasSplit ? `<div class="hint" style="margin-top:2px;">Split: ${estEsc(o.sku_split)}</div>` : '';
        const returTag = o.retur ? ` <span class="badge badge-danger tag-inline" title="${estEsc('Retur' + (o.retur_sebagian ? ' sebagian' : '') + (o.retur_alasan ? ': ' + o.retur_alasan : '') + (o.retur_kondisi === 'tidak_sesuai' ? ' (tidak sesuai)' : ' (sesuai)'))}">${o.retur_sebagian ? 'Retur sebagian' : 'Retur'}</span>` : '';
        const estCell = o.retur ? `<span class="est-strike">${estRupiah(o.retur_nilai)}</span> <b>${estRupiah(o.estimasi)}</b>` : `<b>${estRupiah(o.estimasi)}</b>`;
        return `<tr${o.retur ? ' class="row-retur"' : ''}>
          <td>${estEsc(o.no_pesanan)}${returTag}${tag}${acuan}${warn}</td>
          <td>${estEsc(o.toko || '-')}</td>
          <td>${formatSkuChips(o.sku)}${splitNote}</td>
          <td style="text-align:right;">${estNum(o.jumlah)}</td>
          <td style="text-align:right;">${estCell}</td>
          <td style="text-align:center;"><button type="button" class="badge ${o.cs_input ? 'badge-ok' : 'badge-danger'}" style="border:0; cursor:pointer;" data-no="${estEsc(o.no_pesanan)}" data-done="${o.cs_input ? '1' : '0'}" title="Klik untuk mengubah status input CS" onclick="toggleCsInput(this)">${o.cs_input ? 'Sudah' : 'Belum'}</button></td>
        </tr>`;
      }).join('');
    }
    document.getElementById('estCsHint').textContent = data.cs_input_ready === false
      ? 'Status input CS belum aktif. Jalankan migration-estimasi-cs-input.sql di Supabase SQL Editor.'
      : '';
    const from = data.total ? (data.page - 1) * data.limit + 1 : 0;
    const to = Math.min(data.total, data.page * data.limit);
    document.getElementById('estPageInfo').textContent = `${estNum(from)}–${estNum(to)} dari ${estNum(data.total)} pesanan`;
    document.getElementById('estPrevBtn').disabled = data.page <= 1;
    document.getElementById('estNextBtn').disabled = data.page >= data.total_pages;
  } catch (e) {
    if (seq !== estimasiOrdersSeq) return;
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">${estEsc(e.message)}</td></tr>`;
  }
}

// Ubah tanda Input CS (merah = belum diinput tim CS, hijau = sudah) untuk satu pesanan.
async function toggleCsInput(btn) {
  const next = btn.dataset.done !== '1';
  btn.disabled = true;
  try {
    await api('/estimasi/cs-input', { method: 'PATCH', body: JSON.stringify({ no_pesanan: btn.dataset.no, done: next }) });
    btn.dataset.done = next ? '1' : '0';
    btn.className = 'badge ' + (next ? 'badge-ok' : 'badge-danger');
    btn.textContent = next ? 'Sudah' : 'Belum';
  } catch (e) {
    alert(e.message || 'Gagal menyimpan status');
  } finally {
    btn.disabled = false;
  }
}

// Export pesanan di rentang tanggal yang dipilih di kartu "Export Estimasi ke Excel" ke Excel
// (satu sheet per hari + Orders + Daily Summary). Rentang ini terpisah dari periode yang lagi tampil.
async function exportEstimasiExcel() {
  const btn = document.getElementById('estExportBtn');
  const msg = document.getElementById('estExportMsg');
  const sort = document.getElementById('estExportSort').value;
  const { from, to } = estimasiExportRange;
  if (!from || !to) { msg.textContent = 'Pilih tanggal awal dan tanggal akhir dulu.'; return; }
  if (new Date(to) < new Date(from)) { msg.textContent = 'Tanggal akhir harus setelah atau sama dengan tanggal awal'; return; }
  const rangeDays = Math.round((new Date(to) - new Date(from)) / 86400000) + 1;
  if (rangeDays > EXPORT_MAX_RANGE_DAYS) { msg.textContent = `Rentang tanggal maksimal ${EXPORT_MAX_RANGE_DAYS} hari (1 bulan). Sekarang: ${rangeDays} hari.`; return; }
  btn.disabled = true;
  msg.textContent = 'Menyiapkan file...';
  try {
    const token = getToken();
    const res = await fetch('/api/estimasi/export?' + new URLSearchParams({ preset: 'custom', from, to, sort }).toString(), {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (res.status === 401) {
      clearSession();
      window.location.href = '/login.html';
      return;
    }
    if (!res.ok) {
      let errMsg = 'Export gagal. Coba lagi.';
      try { const err = await res.json(); errMsg = err.error || errMsg; } catch (e) {}
      throw new Error(errMsg);
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename="([^"]+)"/);
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = m ? m[1] : `estimasi-penghasilan-${todayStrLocal()}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.URL.revokeObjectURL(url);
    msg.textContent = 'File sudah di-download';
  } catch (e) {
    msg.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

function changeEstimasiPage(delta) {
  const next = estimasiPage + delta;
  if (next < 1 || next > estimasiTotalPages) return;
  estimasiPage = next;
  loadEstimasiOrders();
}

// ---------- Kalender rentang tanggal custom (ala Shopee), dipakai di Performa Packing & Export Data ----------
// target: 'perf' atau 'export' -- masing-masing punya popup & state sendiri-sendiri.
const CAL_MAX_RANGE_DAYS = { perf: null, export: EXPORT_MAX_RANGE_DAYS, affiliate: null, estimasi: null, estexport: EXPORT_MAX_RANGE_DAYS, retur: null }; // null = gak dibatasi

function toggleCalPopup(target) {
  const popup = document.getElementById('calPopup-' + target);
  if (popup.style.display === 'block') { closeCalPopup(target); return; }
  closeCalPopup('perf');
  closeCalPopup('export');
  closeCalPopup('affiliate');
  closeCalPopup('estimasi');
  closeCalPopup('estexport');
  closeCalPopup('retur');

  const st = calStates[target];
  st.viewDate = new Date();
  if (target === 'perf') {
    st.rangeStart = perfState.preset === 'custom' ? perfState.from : null;
    st.rangeEnd = perfState.preset === 'custom' ? perfState.to : null;
  } else if (target === 'export') {
    st.rangeStart = exportRange.from || null;
    st.rangeEnd = exportRange.to || null;
  } else if (target === 'affiliate') {
    st.rangeStart = affiliateState.preset === 'custom' ? affiliateState.from : null;
    st.rangeEnd = affiliateState.preset === 'custom' ? affiliateState.to : null;
  } else if (target === 'estexport') {
    st.rangeStart = estimasiExportRange.from || null;
    st.rangeEnd = estimasiExportRange.to || null;
  } else if (target === 'estimasi') {
    st.rangeStart = estimasiState.preset === 'custom' ? estimasiState.from : null;
    st.rangeEnd = estimasiState.preset === 'custom' ? estimasiState.to : null;
  } else if (target === 'retur' && typeof getReturRange === 'function') {
    const r = getReturRange();
    st.rangeStart = r.from || null;
    st.rangeEnd = r.to || null;
  }
  popup.style.display = 'block';
  renderCalPopup(target);
  document.addEventListener('click', handleCalOutsideClick, true);
}

function closeCalPopup(target) {
  const popup = document.getElementById('calPopup-' + target);
  if (popup) popup.style.display = 'none';
  document.removeEventListener('click', handleCalOutsideClick, true);
}

function handleCalOutsideClick(e) {
  document.querySelectorAll('.cal-popup-wrap').forEach((wrap) => {
    if (!wrap.contains(e.target)) {
      const popup = wrap.querySelector('.cal-popup');
      if (popup) popup.style.display = 'none';
    }
  });
}

function calMonthLabel(d) {
  return d.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
}

function calNavMonth(target, delta) {
  const st = calStates[target];
  st.viewDate = new Date(st.viewDate.getFullYear(), st.viewDate.getMonth() + delta, 1);
  renderCalPopup(target);
}

function calPickDay(target, dateStr) {
  const st = calStates[target];
  const todayStr = todayStrLocal();
  if (dateStr > todayStr) return; // gak bisa pilih tanggal masa depan

  if (!st.rangeStart || (st.rangeStart && st.rangeEnd)) {
    st.rangeStart = dateStr;
    st.rangeEnd = null;
  } else if (dateStr < st.rangeStart) {
    st.rangeStart = dateStr;
    st.rangeEnd = null;
  } else {
    st.rangeEnd = dateStr;
  }
  renderCalPopup(target);
}

function calRangeDaysCount(st) {
  if (!st.rangeStart || !st.rangeEnd) return 0;
  return Math.round((new Date(st.rangeEnd) - new Date(st.rangeStart)) / 86400000) + 1;
}

function calApplyRange(target) {
  const st = calStates[target];
  if (!st.rangeStart) return;
  const maxDays = CAL_MAX_RANGE_DAYS[target];
  const rangeDays = calRangeDaysCount(st) || 1;
  if (maxDays && rangeDays > maxDays) return; // tombol Terapkan udah didisable, ini jaga-jaga

  const from = st.rangeStart;
  const to = st.rangeEnd || st.rangeStart;
  closeCalPopup(target);

  if (target === 'perf') {
    perfState = { preset: 'custom', from, to };
    perfExpandedUsers.clear();
    loadPerformance();
  } else if (target === 'export') {
    exportRange = { from, to };
    renderExportRangeText();
    document.getElementById('exportResult').innerHTML = '';
  } else if (target === 'affiliate') {
    affiliateState = { preset: 'custom', from, to };
    affiliateExpanded.clear();
    loadAffiliateSummary();
  } else if (target === 'estexport') {
    estimasiExportRange = { from, to };
    renderEstimasiExportRangeText();
    document.getElementById('estExportMsg').textContent = '';
  } else if (target === 'estimasi') {
    estimasiState = { preset: 'custom', from, to };
    estimasiDay = null;
    loadEstimasi();
  } else if (target === 'retur' && typeof setReturRange === 'function') {
    setReturRange(from, to);
  }
}

function renderCalPopup(target) {
  const st = calStates[target];
  const popup = document.getElementById('calPopup-' + target);
  const year = st.viewDate.getFullYear();
  const month = st.viewDate.getMonth();
  const firstDay = new Date(year, month, 1);
  const startOffset = firstDay.getDay(); // 0 = Minggu
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayStr = todayStrLocal();

  let cells = '';
  for (let i = 0; i < startOffset; i++) {
    cells += `<div class="cal-cell"><div class="cal-day empty"></div></div>`;
  }
  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const disabled = dateStr > todayStr;
    const isStart = dateStr === st.rangeStart;
    const isEnd = dateStr === st.rangeEnd;
    const inRange = st.rangeStart && st.rangeEnd && dateStr > st.rangeStart && dateStr < st.rangeEnd;

    let cellClass = 'cal-cell';
    let dayClass = 'cal-day';
    if (disabled) dayClass += ' disabled';
    if (isStart && isEnd) dayClass += ' range-single';
    else if (isStart) { dayClass += ' range-start'; if (st.rangeEnd) cellClass += ' in-range range-start'; }
    else if (isEnd) { dayClass += ' range-end'; cellClass += ' in-range range-end'; }
    else if (inRange) { cellClass += ' in-range'; }

    cells += `<div class="${cellClass}"><div class="${dayClass}" ${disabled ? '' : `onclick="calPickDay('${target}', '${dateStr}')"`}>${day}</div></div>`;
  }

  const maxDays = CAL_MAX_RANGE_DAYS[target];
  const rangeDays = calRangeDaysCount(st);
  const overLimit = maxDays && rangeDays > maxDays;

  let selectionText = 'Pilih tanggal mulai';
  if (st.rangeStart && !st.rangeEnd) selectionText = `${formatShortDate(st.rangeStart)}, pilih tanggal akhir`;
  else if (st.rangeStart && st.rangeEnd) selectionText = `${formatDateRange(st.rangeStart, st.rangeEnd)} (${rangeDays} hari)`;

  popup.innerHTML = `
    <div class="cal-header">
      <button class="cal-nav-btn" onclick="calNavMonth('${target}', -1)" aria-label="Bulan sebelumnya">&lsaquo;</button>
      <div class="cal-title">${calMonthLabel(st.viewDate)}</div>
      <button class="cal-nav-btn" onclick="calNavMonth('${target}', 1)" aria-label="Bulan berikutnya">&rsaquo;</button>
    </div>
    <div class="cal-grid">
      ${['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'].map((d) => `<div class="cal-dow">${d}</div>`).join('')}
      ${cells}
    </div>
    ${overLimit ? `<div class="cal-warn">Rentang maksimal ${maxDays} hari. Saat ini ${rangeDays} hari. Pilih ulang rentangnya.</div>` : ''}
    <div class="cal-footer">
      <span class="cal-selection">${selectionText}</span>
      <button class="btn" onclick="calApplyRange('${target}')" ${(!st.rangeStart || overLimit) ? 'disabled' : ''}>Terapkan</button>
    </div>
  `;
}
