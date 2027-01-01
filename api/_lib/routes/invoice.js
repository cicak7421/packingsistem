const express = require('express');
const supabase = require('../supabase');
const { requireAuth } = require('../auth');
const offlinePrices = require('../offlinePrices');
const { buildDocx, buildPdf, BATAS_REKENING, noInvoice, UnsupportedText } = require('../invoiceDoc');

// ---------- Invoice penjualan offline + sablon (admin & CS) ----------
// Tabel offline_orders (migration-invoice-sablon.sql). Semua angka dihitung ulang di server;
// angka yang tampil di form cuma pratinjau. Laporan sablon dihitung dari tabel yang sama.
const router = express.Router();
const TABLE = 'offline_orders';
const TARIF_SABLON = 2200;    // Rp per pcs, per sisi, per warna
const NOMOR_AWAL = 2002;      // INV-02001 sudah dipakai sebelum ada sistem ini
const METODE = ['Transfer', 'Cash', 'QRIS', 'COD'];
const PAGE_SIZE = 25;
const PAGE = 1000;
const PROFIL_KEY = 'invoice_profil';
const PROFIL_KOSONG = { nama: '', alamat: '', rekening: '', rekening_kecil: '', penutup: 'Terima kasih atas pembelian Anda • Invoice ini merupakan bukti transaksi penjualan offline.' };

class BadInput extends Error {}
const MISSING_MSG = 'Tabel invoice belum ada di database. Jalankan migration-invoice-sablon.sql di Supabase SQL Editor.';
const isMissing = (err) => /offline_orders/i.test(String((err && err.message) || '')) && /(does not exist|schema cache|could not find)/i.test(String(err.message));
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof BadInput || e instanceof UnsupportedText) return res.status(400).json({ error: e.message });
    if (isMissing(e)) return res.status(503).json({ error: MISSING_MSG });
    console.error('[invoice]', req.method, req.path, e.message);
    res.status(500).json({ error: 'Terjadi kesalahan di server. Coba lagi sebentar lagi.' });
  }
};

// Role dicek ulang ke database, jadi akun yang dinonaktifkan langsung kehilangan akses.
router.use(requireAuth, async (req, res, next) => {
  const { data: u, error } = await supabase.from('users').select('id, full_name, role, active').eq('id', req.user.id).maybeSingle();
  if (error) return res.status(500).json({ error: 'Gagal memeriksa akses. Coba lagi.' });
  if (!u || u.active === false || !['admin', 'cs'].includes(u.role)) return res.status(403).json({ error: 'Menu ini khusus admin dan CS.' });
  req.me = { id: u.id, name: String(u.full_name || '').trim(), admin: u.role === 'admin' };
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

// ---------- Validasi & hitungan ----------
const todayWIB = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const isMonth = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ''));
const text = (v, max) => String(v ?? '').trim().replace(/[ \t]+/g, ' ').slice(0, max);
function int(v, label, min, max) {
  const n = Number(v);
  if (v === '' || v === null || v === undefined || !Number.isInteger(n) || n < min || n > max) throw new BadInput(`${label} tidak valid`);
  return n;
}

function readOrder(b, tarif) {
  const jenis = b.jenis === 'sablon' ? 'sablon' : 'invoice';
  const inv = jenis === 'invoice';
  if (!isDate(b.tanggal)) throw new BadInput('Tanggal wajib diisi');
  if (!Array.isArray(b.items) || !b.items.length) throw new BadInput('Isi minimal satu barang');
  if (b.items.length > 60) throw new BadInput('Maksimal 60 barang per invoice');
  const items = b.items.map((it, i) => {
    const at = `Barang ${i + 1}: `;
    const sku = text(it && it.sku, 40).toUpperCase();
    const nama = text(it && it.nama, 120);
    if (!sku && !nama) throw new BadInput(at + 'isi kode SKU atau nama produknya');
    const warna = Array.isArray(it.warna) ? it.warna : [];
    if (warna.length > 4) throw new BadInput(at + 'maksimal 4 sisi sablon');
    const row = {
      sku, nama,
      qty: int(it.qty, at + 'jumlah', 1, 1e6),
      harga: inv ? int(it.harga, at + 'harga satuan', 0, 1e8) : 0,
      warna: warna.map((w, k) => int(w, `${at}jumlah warna sisi ${k + 1}`, 1, 12)),
    };
    if (!inv && !row.warna.length) throw new BadInput(at + 'pilih jumlah sisi sablonnya');
    return row;
  });
  const cetak = (it) => it.warna.reduce((a, c) => a + c, 0);
  const sum = (f) => items.reduce((a, it) => a + f(it), 0);
  const sablon_pcs = sum((it) => (it.warna.length ? it.qty : 0));
  const sablon_cetak = sum((it) => it.qty * cetak(it));
  const sablon_biaya = sablon_cetak * tarif;
  const subtotal = sum((it) => it.qty * it.harga) + sablon_biaya;
  if (subtotal > 1e12) throw new BadInput('Totalnya terlalu besar. Cek lagi jumlah dan harganya.');

  const diskon_tipe = b.diskon_tipe === 'persen' ? 'persen' : 'rp';
  const diskon_nilai = inv ? Number(b.diskon_nilai || 0) : 0;
  if (!Number.isFinite(diskon_nilai) || diskon_nilai < 0) throw new BadInput('Diskon tidak valid');
  if (diskon_tipe === 'persen' && diskon_nilai > 100) throw new BadInput('Diskon maksimal 100%');
  const diskon = Math.round(diskon_tipe === 'persen' ? (subtotal * diskon_nilai) / 100 : diskon_nilai);
  if (diskon > subtotal) throw new BadInput('Diskon lebih besar dari subtotal');
  const ongkir = inv ? int(b.ongkir || 0, 'Ongkir / biaya lain', 0, 1e9) : 0;
  const customer = text(b.customer, 120);
  if (inv && !customer) throw new BadInput('Nama customer wajib diisi');
  return {
    jenis, tanggal: b.tanggal, customer, items, tarif_sablon: tarif,
    hp: inv ? text(b.hp, 40) : '', alamat: inv ? text(b.alamat, 300) : '', sales: text(b.sales, 80),
    metode: METODE.includes(b.metode) ? b.metode : METODE[0], status: b.status === 'lunas' ? 'lunas' : 'belum', catatan: text(b.catatan, 500),
    subtotal, diskon_tipe, diskon_nilai, diskon, ongkir, total: subtotal - diskon + ongkir, sablon_pcs, sablon_cetak, sablon_biaya,
  };
}

async function nextNomor() {
  const { data, error } = await supabase.from(TABLE).select('nomor').not('nomor', 'is', null).order('nomor', { ascending: false }).limit(1);
  if (error) throw error;
  return Math.max(NOMOR_AWAL, data.length ? data[0].nomor + 1 : 0);
}

async function loadProfil() {
  const { data, error } = await supabase.from('estimasi_settings').select('value').eq('key', PROFIL_KEY).maybeSingle();
  if (error) throw error;
  try { return { ...PROFIL_KOSONG, ...JSON.parse((data && data.value) || '{}') }; } catch (e) { return PROFIL_KOSONG; }
}
async function loadOrder(id) {
  const { data, error } = await supabase.from(TABLE).select('*').eq('id', int(id, 'Invoice', 1, 2147483647)).maybeSingle();
  if (error) throw error;
  if (!data) throw new BadInput('Data tidak ditemukan');
  return data;
}

// ---------- Isi form ----------
router.get('/meta', wrap(async (req, res) => {
  const [prices, nomor, profil, last] = await Promise.all([
    offlinePrices.get(req.query.segarkan === '1'), nextNomor(), loadProfil(),
    supabase.from(TABLE).select('items').eq('jenis', 'invoice').order('id', { ascending: false }).limit(200),
  ]);
  if (last.error) throw last.error;
  const names = {}; // nama terakhir yang diketik untuk tiap SKU
  last.data.forEach((o) => o.items.forEach((it) => { if (it.sku && it.nama && !(it.sku in names)) names[it.sku] = it.nama; }));
  res.json({ prices, names, nomor, profil, tarif: TARIF_SABLON, batas_rekening: BATAS_REKENING, metode: METODE, me: req.me });
}));

router.put('/profil', wrap(async (req, res) => {
  if (!req.me.admin) return res.status(403).json({ error: 'Data toko hanya bisa diubah admin.' });
  const b = req.body || {};
  const rek = (v) => String(v ?? '').split(/\r?\n/).map((l) => text(l, 120)).filter(Boolean).slice(0, 5).join('\n');
  const profil = { nama: text(b.nama, 80), alamat: text(b.alamat, 200), rekening: rek(b.rekening), rekening_kecil: rek(b.rekening_kecil), penutup: text(b.penutup, 200) };
  if (!profil.nama) throw new BadInput('Nama toko wajib diisi');
  const { error } = await supabase.from('estimasi_settings')
    .upsert({ key: PROFIL_KEY, value: JSON.stringify(profil), updated_at: new Date().toISOString(), updated_by: req.me.id }, { onConflict: 'key' });
  if (error) throw error;
  res.json({ profil });
}));

// ---------- Laporan sablon ----------
const monthEnd = (m) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10); };
const shiftMonth = (m, n) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7); };

async function sablonRows(from, to, cols) {
  const all = [];
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await supabase.from(TABLE).select(cols).eq('batal', false).gt('sablon_cetak', 0)
      .gte('tanggal', from).lte('tanggal', to).order('tanggal').order('id').range(off, off + PAGE - 1);
    if (error) throw error;
    all.push(...data);
    if (data.length < PAGE) return all;
  }
}
async function sablonReport(bulan) {
  const first = shiftMonth(bulan, -11);
  const [orders, year] = await Promise.all([
    sablonRows(bulan + '-01', monthEnd(bulan), '*'),
    sablonRows(first + '-01', monthEnd(bulan), 'id, tanggal, sablon_pcs, sablon_cetak, sablon_biaya'),
  ]);
  const add = (t, o) => { t.order += 1; t.pcs += o.sablon_pcs; t.cetak += o.sablon_cetak; t.biaya += Number(o.sablon_biaya); };
  const kosong = () => ({ order: 0, pcs: 0, cetak: 0, biaya: 0 });
  const bulanan = Array.from({ length: 12 }, (_, i) => ({ bulan: shiftMonth(first, i), ...kosong() }));
  year.forEach((o) => add(bulanan.find((m) => m.bulan === o.tanggal.slice(0, 7)), o));
  const total = kosong();
  orders.forEach((o) => add(total, o));
  const bySku = new Map();
  const rincian = [];
  orders.forEach((o) => o.items.filter((it) => it.warna.length).forEach((it) => {
    const cetak = it.qty * it.warna.reduce((a, c) => a + c, 0);
    const biaya = cetak * o.tarif_sablon;
    const key = it.sku || it.nama;
    if (!bySku.has(key)) bySku.set(key, { sku: key, nama: it.nama, order: new Set(), pcs: 0, cetak: 0, biaya: 0 });
    const s = bySku.get(key);
    s.nama = s.nama || it.nama;
    s.order.add(o.id); s.pcs += it.qty; s.cetak += cetak; s.biaya += biaya;
    rincian.push({ id: o.id, tanggal: o.tanggal, nomor: o.nomor && noInvoice(o.nomor), customer: o.customer, sku: key, nama: it.nama, qty: it.qty, warna: it.warna, cetak, tarif: o.tarif_sablon, biaya, sales: o.sales, catatan: o.catatan });
  }));
  return { bulan, total, bulanan, per_sku: [...bySku.values()].map((s) => ({ ...s, order: s.order.size })).sort((a, b) => b.biaya - a.biaya), rincian };
}
const readBulan = (v) => { if (!v) return todayWIB().slice(0, 7); if (!isMonth(v)) throw new BadInput('Bulan tidak valid'); return v; };

router.get('/laporan', wrap(async (req, res) => res.json(await sablonReport(readBulan(req.query.bulan)))));

router.get('/laporan/export', wrap(async (req, res) => {
  const r = await sablonReport(readBulan(req.query.bulan));
  const ExcelJS = require('exceljs'); // lazy: cuma dibutuhkan waktu export
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Flowmua';
  const RP = '"Rp" #,##0';
  const sheet = (name, cols, rows) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = cols.map(([header, key, width, numFmt]) => ({ header, key, width, style: numFmt ? { numFmt } : {} }));
    ws.getRow(1).eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } }; });
    rows.forEach((x) => ws.addRow(x));
    return ws;
  };
  const N = '#,##0';
  const ANGKA = [['Total Pcs', 'pcs', 12, N], ['Total Cetakan', 'cetak', 14, N], ['Biaya Sablon', 'biaya', 18, RP]];
  const total = (ws, label, key) => { ws.addRow({ [key]: label, order: r.total.order, pcs: r.total.pcs, cetak: r.total.cetak, biaya: r.total.biaya }).font = { bold: true }; };
  total(sheet('Per SKU', [['SKU', 'sku', 18], ['Nama Produk', 'nama', 30], ['Jumlah Order', 'order', 14, N], ...ANGKA], r.per_sku), 'TOTAL', 'sku');
  total(sheet('Rincian', [['Tanggal', 'tanggal', 12], ['No. Invoice', 'nomor', 14], ['Customer', 'customer', 26], ['SKU', 'sku', 16], ['Nama Produk', 'nama', 28], ['Sisi', 'sisi', 7], ['Warna per Sisi', 'warna', 15], ['Total Pcs', 'pcs', 12, N], ['Total Cetakan', 'cetak', 14, N], ['Tarif', 'tarif', 12, RP], ['Biaya Sablon', 'biaya', 18, RP], ['Sales', 'sales', 20], ['Catatan', 'catatan', 36]],
    r.rincian.map((x) => ({ ...x, tanggal: x.tanggal.split('-').reverse().join('/'), nomor: x.nomor || 'Tanpa invoice', sisi: x.warna.length, warna: x.warna.join(' + '), pcs: x.qty }))), 'TOTAL', 'tanggal');
  sheet('12 Bulan', [['Bulan', 'bulan', 12], ['Jumlah Order', 'order', 14, N], ...ANGKA], r.bulanan);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Laporan_Sablon_${r.bulan}.xlsx"`);
  res.send(Buffer.from(await wb.xlsx.writeBuffer()));
}));

// ---------- Daftar ----------
router.get('/', wrap(async (req, res) => {
  const page = Math.max(1, Math.min(10000, parseInt(req.query.page, 10) || 1));
  let q = supabase.from(TABLE).select('*', { count: 'exact' });
  const f = req.query.filter;
  if (f === 'batal') q = q.eq('batal', true);
  else {
    q = q.eq('batal', false);
    if (f === 'belum' || f === 'lunas') q = q.eq('jenis', 'invoice').eq('status', f);
    if (f === 'sablon') q = q.gt('sablon_cetak', 0);
  }
  // Huruf khusus filter Supabase dibuang supaya pencarian tidak bisa mengubah isi query.
  const cari = text(req.query.q, 60).replace(/[%_,()\\"*:]/g, ' ').trim();
  if (cari) {
    const n = /^(?:inv-?)?0*(\d{1,8})$/i.exec(cari);
    q = q.or([`customer.ilike.%${cari}%`, `hp.ilike.%${cari}%`, `catatan.ilike.%${cari}%`, ...(n ? [`nomor.eq.${n[1]}`] : [])].join(','));
  }
  const { data, error, count } = await q.order('tanggal', { ascending: false }).order('id', { ascending: false }).range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1);
  if (error) throw error;
  res.json({ orders: data, total: count, page, pages: Math.max(1, Math.ceil(count / PAGE_SIZE)) });
}));

// ---------- Simpan ----------
router.post('/', wrap(async (req, res) => {
  const row = { ...readOrder(req.body || {}, TARIF_SABLON), created_by: req.me.id, updated_by: req.me.id };
  for (let i = 0; ; i++) {
    row.nomor = row.jenis === 'invoice' ? await nextNomor() : null;
    const { data, error } = await supabase.from(TABLE).insert(row).select('*').single();
    if (!error) return res.status(201).json({ order: data });
    if (error.code !== '23505') throw error;
    if (i >= 5) throw error; // nomornya keduluan orang lain: ambil nomor berikutnya
  }
}));

router.put('/:id', wrap(async (req, res) => {
  const old = await loadOrder(req.params.id);
  if (old.batal) throw new BadInput('Invoice ini sudah dibatalkan. Aktifkan lagi dulu.');
  // Tarif sablon ikut yang berlaku waktu dibuat. Jenis, nomor, dan status tidak berubah lewat sini.
  const row = { ...readOrder({ ...req.body, jenis: old.jenis }, old.tarif_sablon), updated_by: req.me.id, updated_at: new Date().toISOString() };
  delete row.status;
  const { data, error } = await supabase.from(TABLE).update(row).eq('id', old.id).select('*').single();
  if (error) throw error;
  res.json({ order: data });
}));

router.patch('/:id', wrap(async (req, res) => {
  const old = await loadOrder(req.params.id);
  const b = req.body || {};
  const row = { updated_by: req.me.id, updated_at: new Date().toISOString() };
  if (b.status === 'lunas') row.status = 'lunas';
  else if (b.status !== undefined) return res.status(409).json({ error: 'Invoice yang sudah Lunas tidak bisa dikembalikan ke Belum Lunas.' }); // status cuma bisa maju
  if (row.status && (old.batal || old.jenis !== 'invoice')) throw new BadInput('Status data ini tidak bisa diubah');
  if (b.batal === true && old.status === 'lunas' && !req.me.admin) return res.status(403).json({ error: 'Invoice yang sudah Lunas hanya bisa dibatalkan admin.' });
  if (typeof b.batal === 'boolean') row.batal = b.batal;
  const { data, error } = await supabase.from(TABLE).update(row).eq('id', old.id).select('*').single();
  if (error) throw error;
  res.json({ order: data });
}));

// ---------- Download ----------
router.get('/:id/file', wrap(async (req, res) => {
  const [o, profil] = await Promise.all([loadOrder(req.params.id), loadProfil()]);
  if (o.jenis !== 'invoice') throw new BadInput('Catatan sablon tidak punya invoice');
  if (o.batal) throw new BadInput('Invoice ini sudah dibatalkan');
  if (!profil.nama || !profil.rekening) throw new BadInput('Nama toko atau rekening untuk invoice belum diisi. Admin bisa mengisinya di bagian bawah tab Hitung & Buat.');
  const pdf = req.query.format === 'pdf';
  const buffer = await (pdf ? buildPdf : buildDocx)(o, profil);
  const who = o.customer.normalize('NFKD').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  res.setHeader('Content-Type', pdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  res.setHeader('Content-Disposition', `attachment; filename="${noInvoice(o.nomor)}${who ? '_' + who : ''}.${pdf ? 'pdf' : 'docx'}"`);
  res.send(buffer);
}));

module.exports = router;
