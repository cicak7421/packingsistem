const express = require('express');
const supabase = require('../supabase');
const { requireAuth, requireRole } = require('../auth');
const { cleanResi } = require('../skuHelpers');
const { AF_DEFAULT_POTONGAN_PERSEN } = require('../skuPrices');
const { RETUR_MISSING_MSG, VALIDASI_MISSING_MSG, DETAIL_MISSING_MSG, RETUR_ALASAN, RETUR_MASALAH, isReturColErr, isValidasiColErr, isDetailColErr, normKondisi, returOrderItems, returItemsWithPilihan, isReturSebagian, adjustStockForRetur } = require('../returHelpers');
const estimasi = require('./estimasi');

const router = express.Router();

// ---------- Alur Retur ----------
// 1. Paket balik ke gudang -> tim packing buka Scan Packing, pindah ke mode "Retur", lalu scan
//    resinya (tanpa pilih apa pun). Alasan retur diisi admin/CS di tab Retur.
// 2. Pesanan ditandai retur (orders.retur_at). Stok BELUM berubah -- statusnya "menunggu validasi".
// 2b. Admin/CS memvalidasi di tab Retur dengan DETAIL per SKU: berapa pcs yang balik dan berapa
//    yang rusak. Yang masuk Inventory = balik - rusak. Semua balik & tidak ada yang rusak = SESUAI;
//    selain itu TIDAK SESUAI dan wajib diisi kenapa (retur_masalah). Detail disimpan di retur_items.
// 3. Estimasi Penghasilan: pesanan retur dihitung Rp0, nilainya dicatat terpisah (layar & Excel).
// 4. Salah scan? Batalkan dari tab Retur -> status & stok kembali seperti semula.
// 5. Retur sebagian: CS memilih produk (dan jumlah pcs) mana saja yang diretur pembeli
//    (PUT /:id/items, atau kolom "Diretur" di form validasi). Yang tidak diretur tetap dihitung
//    penghasilan di Estimasi, dan validasi membandingkan barang balik dengan yang DIRETUR saja.

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const wibDate = (ts) => new Date(new Date(ts).getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);
const wibStartUTC = (dateStr) => new Date(new Date(`${dateStr}T00:00:00.000Z`).getTime() - WIB_OFFSET_MS).toISOString();
const addDays = (dateStr, n) => { const d = new Date(`${dateStr}T00:00:00.000Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const text = (v, max) => String(v ?? '').trim().slice(0, max);

async function findOrder(rawValue) {
  // Buang spasi/enter nyasar + karakter yang punya arti khusus di filter PostgREST.
  const value = cleanResi(rawValue).replace(/[,()"\\]/g, '');
  if (!value) return { value };
  const { data, error } = await supabase.from('orders').select('*').or(`no_resi.eq.${value},no_pesanan.eq.${value}`).limit(1).maybeSingle();
  return { value, order: data, error };
}

async function userName(id) {
  if (!id) return null;
  const { data } = await supabase.from('users').select('full_name').eq('id', id).maybeSingle();
  return data ? data.full_name : null;
}

// Alasan & catatan retur KHUSUS admin/CS: akun packing tidak bisa mengisi maupun melihatnya.
const canSeeAlasan = (user) => ['admin', 'cs'].includes(user.role);
const hideAlasan = (order) => { const o = { ...order }; delete o.retur_alasan; delete o.retur_catatan; return o; };

// Tandai satu paket sebagai retur. Body: { value, kondisi: 'sesuai'|'tidak_sesuai' } + khusus admin/CS: alasan, catatan.
// Siapa pun yang mencatat, stok TIDAK langsung berubah: harus divalidasi dulu (POST /:id/validate).
router.post('/scan', requireAuth, requireRole('packing', 'admin', 'cs'), async (req, res) => {
  const body = req.body || {};
  const staff = canSeeAlasan(req.user);
  const view = (o) => (staff || !o ? o : hideAlasan(o));
  const kondisi = normKondisi(body.kondisi);
  const { value, order, error } = await findOrder(body.value);
  if (!value) return res.status(400).json({ error: 'Nilai scan kosong' });
  if (error) return res.status(500).json({ error: 'Gagal mencari pesanan' });
  if (!order) {
    return res.status(404).json({
      status: 'tidak_ditemukan',
      message: 'No. Resi atau No. Pesanan tidak ditemukan di sistem. Pesanan lebih dari 60 hari terhapus otomatis, jadi catat retur secara manual.',
    });
  }
  if (order.retur_at) {
    const by = (await userName(order.retur_by)) || 'akun lain';
    return res.status(409).json({ status: 'sudah_retur', message: `Paket ini sudah dicatat retur sebelumnya oleh ${by}.`, order: view(order) });
  }
  if (order.status_packing !== 'sudah_packing' && !['dikirim', 'diterima'].includes(order.status_resi)) {
    return res.status(409).json({
      status: 'belum_packing',
      message: 'Pesanan ini belum di-packing atau dikirim, jadi bukan paket retur. Periksa kembali paketnya.',
      order: view(order),
    });
  }

  const payload = {
    retur_at: new Date().toISOString(),
    retur_by: req.user.id,
    retur_kondisi: kondisi,
    retur_alasan: staff ? text(body.alasan, 80) || null : null,
    retur_catatan: staff ? text(body.catatan, 300) || null : null,
  };
  const { data: updated, error: updErr } = await supabase.from('orders').update(payload).eq('id', order.id).is('retur_at', null).select('*').maybeSingle();
  if (updErr) return res.status(500).json({ error: isReturColErr(updErr) ? RETUR_MISSING_MSG : 'Gagal mencatat retur: ' + updErr.message });
  if (!updated) return res.status(409).json({ status: 'sudah_retur', message: 'Paket ini baru saja dicatat retur oleh akun lain.', order: view(order) });

  // Scan dari halaman packing tidak mengirim kondisi (packer tidak memilih apa pun) -> pesan netral.
  const hasil = body.kondisi ? `: ${kondisi === 'sesuai' ? 'sesuai' : 'tidak sesuai'}` : '';
  const message = `Retur dicatat${hasil}. Menunggu validasi admin/CS, stok belum berubah.`;
  res.json({ status: 'ok', message, order: { ...view(updated), retur_by_name: req.user.full_name } });
});

// Riwayat retur hari ini (kalender WIB) untuk akun yang login -- dipakai halaman Scan Packing.
router.get('/my-today', requireAuth, requireRole('packing', 'admin', 'cs'), async (req, res) => {
  const { data, error } = await supabase
    .from('orders')
    .select('id, no_pesanan, no_resi, sku, retur_at, retur_kondisi')
    .eq('retur_by', req.user.id)
    .gte('retur_at', wibStartUTC(wibDate(Date.now())))
    .order('retur_at', { ascending: false })
    .limit(200);
  if (error) return res.json({ returs: [], ready: !isReturColErr(error) });
  res.json({ returs: data || [], ready: true });
});

// Daftar retur + ringkasan. Query: from, to (YYYY-MM-DD, tanggal retur WIB; bawaan 30 hari terakhir),
// q (cari No. Resi / No. Pesanan), page, limit.
router.get('/', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const today = wibDate(Date.now());
  const from = DATE_RE.test(String(req.query.from || '')) ? req.query.from : addDays(today, -29);
  const to = DATE_RE.test(String(req.query.to || '')) ? req.query.to : today;
  if (from > to) return res.status(400).json({ error: 'Tanggal awal tidak boleh setelah tanggal akhir' });
  const q = cleanResi(req.query.q).replace(/[,()"\\%*]/g, '').slice(0, 60);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);

  const build = () => {
    let query = supabase.from('orders').select('*').not('retur_at', 'is', null)
      .gte('retur_at', wibStartUTC(from)).lt('retur_at', wibStartUTC(addDays(to, 1)));
    if (q) query = query.or(`no_resi.ilike.%${q}%,no_pesanan.ilike.%${q}%`);
    return query.order('retur_at', { ascending: false }).order('id', { ascending: false });
  };

  const all = [];
  for (let off = 0; off < 20000; off += 1000) {
    const { data, error } = await build().range(off, off + 999);
    if (error) {
      if (isReturColErr(error)) return res.json({ ready: false, message: RETUR_MISSING_MSG, returs: [], total: 0, page: 1, total_pages: 1, summary: { total: 0, nilai: 0, menunggu: 0, sesuai: 0, tidak_sesuai: 0 }, range: { from, to }, alasan: RETUR_ALASAN, masalah: RETUR_MASALAH });
      return res.status(500).json({ error: 'Gagal mengambil data retur: ' + error.message });
    }
    all.push(...(data || []));
    if (!data || data.length < 1000) break;
  }

  const cfg = await estimasi.loadConfig();
  const potongan = cfg.potongan !== null ? cfg.potongan : AF_DEFAULT_POTONGAN_PERSEN;
  // menunggu = belum divalidasi; sesuai / tidak_sesuai = hasil akhir yang SUDAH divalidasi.
  const summary = { total: all.length, nilai: 0, menunggu: 0, sesuai: 0, tidak_sesuai: 0 };
  const rows = all.map((o) => {
    const nilai = o.is_affiliate ? 0 : estimasi.returValue(o, estimasi.estimateOrder(o, potongan));
    summary.nilai += nilai;
    summary[o.retur_validated_at ? normKondisi(o.retur_kondisi) : 'menunggu'] += 1;
    return { o, nilai };
  });

  const slice = rows.slice((page - 1) * limit, page * limit);
  const userIds = [...new Set(slice.flatMap((r) => [r.o.retur_by, r.o.retur_validated_by]).filter(Boolean))];
  let names = {};
  if (userIds.length) {
    const { data: users } = await supabase.from('users').select('id, full_name').in('id', userIds);
    names = Object.fromEntries((users || []).map((u) => [u.id, u.full_name]));
  }

  res.json({
    ready: true,
    range: { from, to },
    alasan: RETUR_ALASAN,
    masalah: RETUR_MASALAH,
    summary,
    total: rows.length,
    page,
    limit,
    total_pages: Math.max(1, Math.ceil(rows.length / limit)),
    returs: slice.map(({ o, nilai }) => ({
      id: o.id,
      no_pesanan: o.no_pesanan,
      no_resi: o.no_resi,
      toko: o.toko,
      platform: o.platform,
      opsi_pengiriman: o.opsi_pengiriman,
      sku: o.sku || '',
      jumlah: o.jumlah,
      retur_at: o.retur_at,
      retur_kondisi: normKondisi(o.retur_kondisi),
      validated: !!o.retur_validated_at,
      retur_validated_at: o.retur_validated_at || null,
      retur_validated_by_name: names[o.retur_validated_by] || null,
      retur_alasan: o.retur_alasan || '',
      retur_catatan: o.retur_catatan || '',
      retur_by_name: names[o.retur_by] || null,
      items: returItemsWithPilihan(o), // isi pesanan per SKU + pcs yang diretur -> bahan form pilih / validasi
      sebagian: isReturSebagian(o),
      retur_items: Array.isArray(o.retur_items) ? o.retur_items : null, // detail hasil validasi
      retur_masalah: o.retur_masalah || '',
      nilai,
    })),
  });
});

// Export daftar retur ke Excel (admin/CS). Query: from, to, q -- sama seperti daftar di atas, jadi
// isi file = persis yang lagi tampil di tab Retur (semua halaman, bukan cuma 50 baris pertama).
router.get('/export', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const today = wibDate(Date.now());
  const from = DATE_RE.test(String(req.query.from || '')) ? req.query.from : addDays(today, -29);
  const to = DATE_RE.test(String(req.query.to || '')) ? req.query.to : today;
  if (from > to) return res.status(400).json({ error: 'Tanggal awal tidak boleh setelah tanggal akhir' });
  const q = cleanResi(req.query.q).replace(/[,()"\\%*]/g, '').slice(0, 60);

  const all = [];
  for (let off = 0; off < 20000; off += 1000) {
    let query = supabase.from('orders').select('*').not('retur_at', 'is', null)
      .gte('retur_at', wibStartUTC(from)).lt('retur_at', wibStartUTC(addDays(to, 1)));
    if (q) query = query.or(`no_resi.ilike.%${q}%,no_pesanan.ilike.%${q}%`);
    const { data, error } = await query.order('retur_at', { ascending: true }).order('id', { ascending: true }).range(off, off + 999);
    if (error) return res.status(500).json({ error: isReturColErr(error) ? RETUR_MISSING_MSG : 'Gagal mengambil data retur: ' + error.message });
    all.push(...(data || []));
    if (!data || data.length < 1000) break;
  }

  const userIds = [...new Set(all.flatMap((o) => [o.retur_by, o.retur_validated_by]).filter(Boolean))];
  let names = {};
  if (userIds.length) {
    const { data: users } = await supabase.from('users').select('id, full_name').in('id', userIds);
    names = Object.fromEntries((users || []).map((u) => [u.id, u.full_name]));
  }
  const cfg = await estimasi.loadConfig();
  const potongan = cfg.potongan !== null ? cfg.potongan : AF_DEFAULT_POTONGAN_PERSEN;
  const wibDateTime = (ts) => (ts ? new Date(new Date(ts).getTime() + WIB_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') : '');

  const ExcelJS = require('exceljs'); // lazy: cuma dibutuhkan waktu export
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Flowmua';
  const ws = wb.addWorksheet('Retur');
  const HEAD = ['Waktu Retur (WIB)', 'Tanggal Pesanan', 'No. Pesanan', 'No. Resi', 'Toko', 'Platform', 'Jasa Kirim', 'SKU', 'Jumlah', 'Produk Diretur',
    'Status Validasi', 'Hasil', 'Kenapa Tidak Sesuai', 'Pcs Balik', 'Pcs Rusak', 'Pcs Masuk Stok', 'Detail per SKU',
    'Alasan', 'Catatan', 'Dicatat Oleh', 'Divalidasi Oleh', 'Waktu Validasi (WIB)', 'Nilai Retur'];
  ws.columns = [18, 14, 24, 22, 22, 12, 18, 30, 9, 30, 18, 14, 26, 10, 10, 12, 44, 34, 30, 18, 18, 18, 18].map((width) => ({ width }));
  const NILAI_COL = HEAD.length; // kolom terakhir
  const NILAI_LETTER = ws.getColumn(NILAI_COL).letter;
  const head = ws.addRow(HEAD);
  head.height = 30;
  head.eachCell((c) => {
    c.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC00000' } };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  });
  const RP = '"Rp" #,##0';
  const count = { menunggu: 0, sesuai: 0, tidak_sesuai: 0 };
  let totalNilai = 0;
  for (const o of all) {
    const nilai = o.is_affiliate ? 0 : estimasi.returValue(o, estimasi.estimateOrder(o, potongan));
    const kondisi = normKondisi(o.retur_kondisi);
    const validated = !!o.retur_validated_at;
    count[validated ? kondisi : 'menunggu'] += 1;
    totalNilai += nilai;
    const orderTs = o.waktu_pesanan_at || o.imported_at;
    const det = validated && Array.isArray(o.retur_items) ? o.retur_items : null;
    const sum = (k) => (det ? det.reduce((s, it) => s + (Number(it[k]) || 0), 0) : null);
    const diretur = isReturSebagian(o) ? returItemsWithPilihan(o).filter((it) => it.qty_retur > 0).map((it) => `${it.sku} x${it.qty_retur}`).join(', ') + ' (sebagian)' : 'Semua';
    const detText = det ? det.map((it) => `${it.sku}: balik ${it.qty_balik}/${it.qty_retur ?? it.qty_pesan}${it.qty_rusak ? `, rusak ${it.qty_rusak}` : ''}`).join('; ') : '';
    const row = ws.addRow([
      wibDateTime(o.retur_at), orderTs ? wibDate(orderTs) : '', o.no_pesanan, o.no_resi || '', o.toko || '', o.platform || '', o.opsi_pengiriman || '',
      o.sku || '', parseInt(String(o.jumlah || '').trim(), 10) || null, diretur,
      validated ? 'Sudah divalidasi' : 'Menunggu validasi',
      !validated ? '' : kondisi === 'tidak_sesuai' ? 'Tidak sesuai' : 'Sesuai (stok masuk)',
      validated && kondisi === 'tidak_sesuai' ? o.retur_masalah || '' : '', sum('qty_balik'), sum('qty_rusak'), det ? sum('qty_balik') - sum('qty_rusak') : null, detText,
      o.retur_alasan || '', o.retur_catatan || '', names[o.retur_by] || '', names[o.retur_validated_by] || '', wibDateTime(o.retur_validated_at), nilai,
    ]);
    row.getCell(NILAI_COL).numFmt = RP;
    row.eachCell({ includeEmpty: true }, (c) => { c.font = { name: 'Calibri', size: 11 }; });
    const tint = !validated ? 'FFFFF2CC' : kondisi === 'tidak_sesuai' ? 'FFFDE2E1' : null; // kuning = menunggu, merah muda = tidak sesuai
    if (tint) [11, 12].forEach((c) => { row.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: tint } }; });
  }
  if (all.length) {
    const last = all.length + 1;
    const tot = ws.addRow(['TOTAL', null, { formula: `COUNTA(C2:C${last})`, result: all.length }]);
    tot.getCell(NILAI_COL).value = { formula: `SUM(${NILAI_LETTER}2:${NILAI_LETTER}${last})`, result: totalNilai };
    tot.getCell(NILAI_COL).numFmt = RP;
    tot.eachCell({ includeEmpty: true }, (c) => { c.font = { name: 'Calibri', size: 11, bold: true }; c.border = { top: { style: 'thin' } }; });
    ws.autoFilter = { from: 'A1', to: { row: last, column: NILAI_COL } };
  } else {
    ws.addRow(['Tidak ada retur di rentang tanggal ini.']);
  }
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  const rk = wb.addWorksheet('Ringkasan');
  rk.columns = [{ width: 30 }, { width: 22 }];
  [['Periode retur', `${from} s/d ${to}`], ['Total retur', all.length], ['Menunggu validasi', count.menunggu], ['Sesuai (stok masuk)', count.sesuai], ['Tidak sesuai', count.tidak_sesuai], ['Total nilai retur', totalNilai]]
    .forEach((r, i) => {
      const row = rk.addRow(r);
      row.getCell(1).font = { name: 'Calibri', size: 11, bold: true };
      row.getCell(2).font = { name: 'Calibri', size: 11 };
      row.getCell(2).alignment = { horizontal: 'left' };
      if (i === 5) row.getCell(2).numFmt = RP;
    });

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Retur_${from}_sd_${to}.xlsx"`);
  res.setHeader('Content-Length', buffer.length);
  res.send(buffer);
});

// Isi / ubah alasan & catatan retur (admin/CS) -- dipakai buat retur yang discan tim packing,
// karena packer tidak mengisi alasan. Body: { alasan, catatan } (yang tidak dikirim tidak diubah).
router.patch('/:id', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID pesanan tidak valid' });
  const body = req.body || {};
  const payload = {};
  if ('alasan' in body) payload.retur_alasan = text(body.alasan, 80) || null;
  if ('catatan' in body) payload.retur_catatan = text(body.catatan, 300) || null;
  if (!Object.keys(payload).length) return res.status(400).json({ error: 'Tidak ada yang diubah' });
  const { data, error } = await supabase.from('orders').update(payload).eq('id', id).not('retur_at', 'is', null).select('id, retur_alasan, retur_catatan');
  if (error) return res.status(500).json({ error: isReturColErr(error) ? RETUR_MISSING_MSG : 'Gagal menyimpan alasan: ' + error.message });
  if (!data || !data.length) return res.status(404).json({ error: 'Pesanan retur tidak ditemukan' });
  res.json({ ok: true, ...data[0] });
});

// Pilih produk yang diretur (retur sebagian). Body: { items: [{ sku, qty }] } -- qty = pcs yang
// diretur (0 = tidak diretur). Retur yang sudah divalidasi diubah lewat form Koreksi (validate).
router.put('/:id/items', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID pesanan tidak valid' });
  const { data: order, error } = await supabase.from('orders').select('*').eq('id', id).maybeSingle();
  if (error) return res.status(500).json({ error: 'Gagal mencari pesanan' });
  if (!order || !order.retur_at) return res.status(404).json({ error: 'Pesanan retur tidak ditemukan' });
  if (order.retur_validated_at) return res.status(409).json({ error: 'Retur ini sudah divalidasi. Ubah produk yang diretur lewat tombol Koreksi.' });
  const orderItems = returOrderItems(order);
  if (!orderItems.length) return res.status(400).json({ error: 'SKU pesanan ini tidak terbaca, jadi tidak bisa dipilih per produk.' });
  const input = new Map((Array.isArray((req.body || {}).items) ? req.body.items : []).map((it) => [String((it && it.sku) || '').trim().toUpperCase(), it || {}]));
  const items = orderItems.map((it) => {
    const n = parseInt((input.get(it.sku) || {}).qty, 10);
    return { sku: it.sku, qty_pesan: it.qty, qty_retur: Math.max(0, Math.min(it.qty, Number.isFinite(n) ? n : 0)) };
  });
  if (!items.some((it) => it.qty_retur > 0)) return res.status(400).json({ error: 'Pilih minimal 1 produk yang diretur. Jika salah scan, gunakan tombol Batalkan.' });
  const { error: updErr } = await supabase.from('orders').update({ retur_items: items }).eq('id', id).is('retur_validated_at', null);
  if (updErr) return res.status(500).json({ error: isDetailColErr(updErr) ? DETAIL_MISSING_MSG.replace('Detail validasi (pcs balik/rusak & kenapa tidak sesuai)', 'Pilihan produk yang diretur') : 'Gagal menyimpan produk yang diretur: ' + updErr.message });
  const sebagian = items.some((it) => it.qty_retur < it.qty_pesan);
  const cfg = await estimasi.loadConfig();
  const potongan = cfg.potongan !== null ? cfg.potongan : AF_DEFAULT_POTONGAN_PERSEN;
  const updated = { ...order, retur_items: items };
  const nilai = order.is_affiliate ? 0 : estimasi.returValue(updated, estimasi.estimateOrder(updated, potongan));
  res.json({ ok: true, no_pesanan: order.no_pesanan, items, sebagian, nilai, message: sebagian ? 'Disimpan: retur sebagian.' : 'Disimpan: semua produk diretur.' });
});

// Validasi retur oleh admin/CS, dengan detail per SKU.
// Body: { items: [{ sku, retur, balik, rusak }], masalah, catatan }
//   retur = pcs yang diretur pembeli (retur sebagian; bawaan = pilihan tersimpan / semua).
//   balik = pcs yang benar-benar diterima kembali (0..qty pesanan), rusak = dari yang balik, berapa
//   yang rusak / tidak layak jual. Masuk Inventory = balik - rusak.
//   Semua balik & tidak ada rusak -> SESUAI. Selain itu TIDAK SESUAI dan `masalah` wajib diisi.
// Body lama { kondisi } masih diterima (sesuai = semua balik, tidak_sesuai = tidak ada yang masuk).
// Aman diulang / dikoreksi kapan saja: stok ikut menyesuaikan selisihnya.
router.post('/:id/validate', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID pesanan tidak valid' });
  const { data: order, error } = await supabase.from('orders').select('*').eq('id', id).maybeSingle();
  if (error) return res.status(500).json({ error: 'Gagal mencari pesanan' });
  if (!order || !order.retur_at) return res.status(404).json({ error: 'Pesanan retur tidak ditemukan' });

  const body = req.body || {};
  const orderItems = returItemsWithPilihan(order);
  const int = (v, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : def; };
  const clamp = (n, max) => Math.max(0, Math.min(max, n));
  const input = new Map((Array.isArray(body.items) ? body.items : []).map((it) => [String((it && it.sku) || '').trim().toUpperCase(), it || {}]));
  const legacy = !Array.isArray(body.items); // klien lama: cuma kirim { kondisi }
  const legacyTidak = legacy && normKondisi(body.kondisi ?? order.retur_kondisi) === 'tidak_sesuai';
  const items = orderItems.map((it) => {
    const inp = input.get(it.sku) || {};
    const retur = legacy ? it.qty_retur : clamp(int(inp.retur, it.qty_retur), it.qty);
    const balik = legacy ? (legacyTidak ? 0 : retur) : clamp(int(inp.balik, retur), retur);
    return { sku: it.sku, qty_pesan: it.qty, qty_retur: retur, qty_balik: balik, qty_rusak: legacy ? 0 : clamp(int(inp.rusak, 0), balik) };
  });
  if (items.length && !items.some((it) => it.qty_retur > 0)) return res.status(400).json({ error: 'Minimal 1 produk wajib diretur. Jika salah scan, gunakan tombol Batalkan.' });
  // Pesanan tanpa SKU yang terbaca: tidak ada yang bisa dihitung, pakai pilihan kondisi apa adanya.
  // Sesuai = semua yang DIRETUR balik lengkap & tidak ada yang rusak.
  const kondisi = items.length
    ? (items.every((it) => it.qty_balik === it.qty_retur && !it.qty_rusak) ? 'sesuai' : 'tidak_sesuai')
    : normKondisi(body.kondisi ?? order.retur_kondisi);
  const masalah = kondisi === 'tidak_sesuai' ? text(body.masalah, 80) : '';
  if (kondisi === 'tidak_sesuai' && !masalah && !legacy) return res.status(400).json({ error: 'Alasan retur tidak sesuai wajib dipilih.' });

  const base = { retur_kondisi: kondisi, retur_validated_at: new Date().toISOString(), retur_validated_by: req.user.id };
  if ('catatan' in body) base.retur_catatan = text(body.catatan, 300) || null;
  let detailSaved = true;
  let { error: updErr } = await supabase.from('orders').update({ ...base, retur_items: items, retur_masalah: masalah || null }).eq('id', id);
  if (updErr && isDetailColErr(updErr)) { // kolom detail belum ada: validasi tetap jalan, detailnya saja yang tidak tersimpan
    detailSaved = false;
    ({ error: updErr } = await supabase.from('orders').update(base).eq('id', id));
  }
  if (updErr) return res.status(500).json({ error: isValidasiColErr(updErr) ? VALIDASI_MISSING_MSG : 'Gagal memvalidasi retur: ' + updErr.message });

  const targets = new Map(items.map((it) => [it.sku, it.qty_balik - it.qty_rusak]));
  const restock = await adjustStockForRetur(order, req.user.id, 1, targets);
  const masuk = restock.restocked.filter((r) => r.qty > 0).map((r) => `${r.sku} +${r.qty}`);
  const tarik = restock.restocked.filter((r) => r.qty < 0).map((r) => `${r.sku} ${r.qty}`);
  let message = kondisi === 'sesuai' ? 'Divalidasi sesuai.' : `Divalidasi tidak sesuai${masalah ? ` (${masalah})` : ''}.`;
  if (restock.error) message += ' Namun stok gagal diubah: ' + restock.error;
  else {
    if (masuk.length) message += ` Stok masuk: ${masuk.join(', ')}.`;
    if (tarik.length) message += ` Stok ditarik kembali: ${tarik.join(', ')}.`;
    if (!masuk.length && !tarik.length) message += ' Stok tidak berubah.';
    if (restock.skus_not_registered.length) message += ` SKU belum terdaftar di Inventory: ${restock.skus_not_registered.join(', ')}.`;
  }
  if (!detailSaved) message += ' ' + DETAIL_MISSING_MSG;
  res.json({ ok: true, no_pesanan: order.no_pesanan, kondisi, masalah, items, detail_saved: detailSaved, message, restock });
});

// Batalkan retur (salah scan). Stok yang sempat dikembalikan ikut ditarik lagi.
router.delete('/:id', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID pesanan tidak valid' });
  const { data: order, error } = await supabase.from('orders').select('*').eq('id', id).maybeSingle();
  if (error) return res.status(500).json({ error: 'Gagal mencari pesanan' });
  if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
  if (!order.retur_at) return res.status(409).json({ error: 'Pesanan ini tidak berstatus retur' });

  const clear = { retur_at: null, retur_by: null, retur_kondisi: null, retur_alasan: null, retur_catatan: null };
  let { error: updErr } = await supabase.from('orders').update({ ...clear, retur_validated_at: null, retur_validated_by: null, retur_items: null, retur_masalah: null }).eq('id', id);
  if (updErr && isDetailColErr(updErr)) ({ error: updErr } = await supabase.from('orders').update({ ...clear, retur_validated_at: null, retur_validated_by: null }).eq('id', id)); // kolom detail belum ada
  if (updErr && isValidasiColErr(updErr)) ({ error: updErr } = await supabase.from('orders').update(clear).eq('id', id)); // kolom validasi belum ada
  if (updErr) return res.status(500).json({ error: 'Gagal membatalkan retur: ' + updErr.message });

  const restock = await adjustStockForRetur(order, req.user.id, -1);
  res.json({ ok: true, no_pesanan: order.no_pesanan, restock });
});

module.exports = router;
