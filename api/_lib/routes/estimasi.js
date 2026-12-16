const express = require('express');
const supabase = require('../supabase');
const { requireAuth, requireRole } = require('../auth');
const { splitSkuQty, cleanSku } = require('../skuHelpers');
const { lineValue, splitBundleSku, AF_DEFAULT_POTONGAN_PERSEN, SKU_PRICE_EXACT, PKT50_PRICE_BY_SIZE } = require('../skuPrices');
const { returCols, normKondisi, returQtyMap } = require('../returHelpers');
const priceSheet = require('../priceSheet');

const router = express.Router();

// ---------- Estimasi penghasilan ----------
// Aturan hitung per pesanan:
//   - Pesanan regular dari import Excel: pakai "Pelepasan Dana Platform" (dana yang benar-benar
//     cair setelah potongan platform) kalau ada; kalau kosong, pakai harga pesanan
//     (subtotal_pesanan). Ubah USE_PELEPASAN_DANA ke false kalau mau selalu pakai harga pesanan.
//   - Pesanan Advance Fulfilment / advance shipment (harga "-" / kosong) -> jumlahkan
//     harga per SKU x qty dari tabel api/_lib/skuPrices.js, lalu DIKURANGI potongan (%)
//     (bawaan 26%, bisa diubah dari tab Estimasi lewat query ?potongan=).
//   - Pesanan affiliate (kiriman gratis/sample) TIDAK dihitung sebagai penghasilan.
//   - Pesanan RETUR (orders.retur_at terisi, lihat routes/retur.js) dihitung Rp0; nilai yang
//     hilang dicatat terpisah ("Nilai Retur") di layar & di export Excel.
// Pengelompokan hari & bulan pakai kalender WIB (UTC+7), konsisten sama dashboard lain.
// Periode, rekap harian/bulanan, daftar pesanan & export semuanya berdasarkan WAKTU PESANAN DIBUAT
// (kolom waktu_pesanan_at, dari kolom "Waktu Pesanan Dibuat" di file Shopee). Kalau kolom itu kosong
// (pesanan lama / advance shipment), dipakai TANGGAL IMPORT (imported_at) sebagai cadangan. imported_at
// diisi sekali waktu pesanan pertama kali masuk dan TIDAK ditimpa import ulang (lihat mergeWithExisting
// di import.js). Pesanan yang masuk setelah jam 22:30 WIB dihitung ke hari berikutnya (lihat
// CUTOFF_* di bawah). Pesanan affiliate tidak dihitung di sini.

const USE_PELEPASAN_DANA = true;

// ---------- Nama toko otomatis buat pesanan tanpa toko (advance shipment) ----------
// Pesanan Advance Fulfilment / advance shipment gak bawa nama toko (kolom toko kosong / "-").
// Biar di daftar & export Excel tetap ada nama tokonya, dipilihkan salah satu dari AUTO_TOKO_NAMES.
// Pilihannya STABIL: dihitung dari hash No. Pesanan (bukan Math.random), jadi pesanan yang sama
// SELALU dapat toko yang sama di setiap export / refresh, dan gak ada yang disimpan di database.
// Cuma label tampilan (bukan toko asli dari marketplace). Mau ganti daftar toko -> ubah di sini
// (urutan penting: ganti urutan/isi bakal mengubah pembagian toko pesanan lama).
const crypto = require('crypto');
const AUTO_TOKO_NAMES = ['Ceria Bag Indonesia', 'Bagus Bag Jakarta', 'Oke Oke Bag'];
function tokoName(o) {
  const t = String((o && o.toko) || '').trim();
  if (t && t !== '-') return t; // toko asli dari file import dipakai apa adanya
  const key = String((o && o.no_pesanan) || '').trim();
  if (!key) return '';
  return AUTO_TOKO_NAMES[crypto.createHash('sha1').update(key).digest().readUInt32BE(0) % AUTO_TOKO_NAMES.length];
}

// ---------- Konfigurasi (menu "Konfigurasi Harga") ----------
// Potongan advance shipment (%) & harga per SKU advance shipment / pengiriman cepat disimpan di
// database (migration-estimasi-config.sql) supaya semua user & export pakai angka yang sama.
// Harga yang diatur di sini MENANG atas tabel bawaan di skuPrices.js. Kalau tabelnya belum dibuat,
// estimasi tetap jalan pakai nilai bawaan (ready = false).
const CONFIG_TTL_MS = 10 * 1000;
let configCache = { at: 0, potongan: null, prices: new Map(), ready: true };
let skuOverrides = new Map(); // SKU (huruf besar, tanpa spasi) -> harga

const normSku = (v) => String(v ?? '').replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, '').toUpperCase();
const CONFIG_MISSING_MSG = 'Tabel konfigurasi belum ada di database. Jalankan migration-estimasi-config.sql di Supabase SQL Editor.';
const isCfgTableErr = (err) => /estimasi_(settings|sku_prices)/i.test(String((err && err.message) || ''));

async function loadConfig(force = false, forceSheet = false) {
  if (!force && Date.now() - configCache.at < CONFIG_TTL_MS) return configCache;
  let potongan = null;
  let sheetUrl = '';
  const prices = new Map();
  let ready = true;
  try {
    const [st, pr] = await Promise.all([
      supabase.from('estimasi_settings').select('key, value').in('key', ['potongan', 'price_sheet_url']),
      supabase.from('estimasi_sku_prices').select('sku, price, note, updated_at'),
    ]);
    if (st.error) ready = false;
    else {
      for (const r of st.data || []) {
        if (r.key === 'potongan') {
          const n = Number(r.value);
          if (Number.isFinite(n)) potongan = Math.min(100, Math.max(0, n));
        } else if (r.key === 'price_sheet_url') sheetUrl = String(r.value || '').trim();
      }
    }
    if (pr.error) ready = false;
    else for (const r of pr.data || []) prices.set(r.sku, { sku: r.sku, price: Number(r.price), note: r.note || '', updated_at: r.updated_at });
  } catch (e) {
    ready = false;
  }
  // Price list Google Sheet: dibaca ulang paling cepat tiap 5 menit (lihat priceSheet.js).
  await priceSheet.ensure(sheetUrl, force && forceSheet);
  configCache = { at: Date.now(), potongan, prices, ready, sheetUrl };
  skuOverrides = new Map([...prices.values()].map((r) => [r.sku, r.price]));
  return configCache;
}

// Toko ASLI pesanan (dari file import). Pesanan tanpa toko (advance shipment) -> "" -> Harga Normal;
// label toko otomatis dari tokoName() sengaja TIDAK dipakai buat milih harga.
function realToko(o) {
  const t = String((o && o.toko) || "").trim();
  return t && t !== "-" ? t : "";
}
// Harga yang diatur di menu Konfigurasi (menang atas price list); null kalau gak ada.
function getOverride(key) {
  return skuOverrides.has(key) ? skuOverrides.get(key) : null;
}
// Nilai 1 baris item (sudah di-split): { total, perUnit, acuan, ... } atau null kalau harga belum ada.
// toko = nama toko pesanan: kalau sheet punya kolom harga toko itu, harga toko yang dipakai.
function itemValue(it, toko) {
  return lineValue(it.pack, it.packQty, getOverride, (key) => priceSheet.price(key, toko));
}

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const PAGE_SIZE = 1000; // batas PostgREST per request
const MAX_ROWS = 50000; // pengaman

function wibDateStr(ts) {
  return new Date(new Date(ts).getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);
}

// ---------- Batas hari (cut-off) ----------
// Pesanan yang masuk SETELAH jam 22:30 WIB dihitung ke hari berikutnya (22:30:59 masih hari itu,
// 22:31:00 sudah besok). Ganti angka di bawah kalau batasnya berubah. Berlaku buat semua tampilan
// Estimasi: rekap harian/bulanan, daftar pesanan, filter periode, dan kolom Order Date di export.
const CUTOFF_JAM_WIB = 22;
const CUTOFF_MENIT_WIB = 30;
const CUTOFF_SHIFT_MS = (24 * 60 - (CUTOFF_JAM_WIB * 60 + CUTOFF_MENIT_WIB + 1)) * 60000; // 1j 29m
// Tanggal hari-kerja (WIB) sebuah waktu, sudah memperhitungkan batas di atas.
function orderDayStr(ts) {
  return new Date(new Date(ts).getTime() + WIB_OFFSET_MS + CUTOFF_SHIFT_MS).toISOString().slice(0, 10);
}
function todayWIB() {
  return orderDayStr(Date.now()); // "hari ini" juga ikut batas: lewat 22:30 WIB sudah dihitung hari berikutnya
}
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function wibStartUTC(dateStr) {
  return new Date(new Date(`${dateStr}T00:00:00.000Z`).getTime() - WIB_OFFSET_MS).toISOString();
}
function labelTanggal(dateStr) {
  return new Date(`${dateStr}T00:00:00Z`).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
function labelBulan(ym) {
  return new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

// Rentang [fromDate, toDate] inklusif, dalam tanggal kalender WIB.
function resolveRange(preset, from, to) {
  const today = todayWIB();
  if (preset === 'today') return { from: today, to: today, label: labelTanggal(today) };
  if (preset === 'yesterday') { const y = addDays(today, -1); return { from: y, to: y, label: labelTanggal(y) }; }
  if (preset === 'last_month') {
    const [yy, mm] = today.split('-').map(Number);
    const first = new Date(Date.UTC(yy, mm - 2, 1));
    const last = new Date(Date.UTC(yy, mm - 1, 0));
    const f = first.toISOString().slice(0, 10);
    return { from: f, to: last.toISOString().slice(0, 10), label: labelBulan(f.slice(0, 7)) };
  }
  if (preset === 'custom') {
    const re = /^\d{4}-\d{2}-\d{2}$/;
    if (!re.test(String(from || '')) || !re.test(String(to || ''))) throw new Error('Tanggal awal dan akhir wajib diisi (format YYYY-MM-DD)');
    if (from > to) throw new Error('Tanggal awal tidak boleh setelah tanggal akhir');
    return { from, to, label: from === to ? labelTanggal(from) : `${from} s/d ${to}` };
  }
  // default this_month
  const first = `${today.slice(0, 7)}-01`;
  return { from: first, to: today, label: labelBulan(today.slice(0, 7)) };
}

// "126000", "126.000", "314.475", "572892.00", "1,234,567", "Rp 150.000", "150000,50" -> angka.
// Selain itu ("-", kosong, teks) -> null.
function parseMoney(raw) {
  let s = String(raw ?? '').trim().replace(/^rp\.?\s*/i, '').replace(/\s+/g, '');
  if (!s || s === '-') return null;
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.'); // 1.234.567,50
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, ''); // 1,234,567.50
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.'); // 150000,50
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// Pecah kolom sku ("PKT50-SP29S x2, SP35M x1") jadi item per SKU SATUAN.
// Paket PKT{n}-KODE otomatis di-split: "PKT100-SP35M x2" -> { sku: 'SP35M', qty: 200 }.
//   sku/qty          = SKU satuan & total pcs (setelah split)
//   pack/packQty     = SKU & qty persis seperti ditulis di pesanan (dipakai buat cari harga)
//   perPack          = isi per paket (1 kalau bukan paket)
function parseItems(order) {
  const raw = String(order.sku || '').trim();
  if (!raw) return [];
  const fallbackQty = parseInt(String(order.jumlah || '').trim(), 10) || 1;
  return raw.split(',').map((p) => p.trim()).filter(Boolean).map((p) => {
    const parsed = splitSkuQty(p);
    const packQty = parsed.qty !== null ? parsed.qty : fallbackQty;
    const b = splitBundleSku(parsed.sku);
    if (!b) return { sku: parsed.sku, qty: packQty, pack: parsed.sku, packQty, perPack: 1 };
    return { sku: b.base, qty: packQty * b.perPack, pack: parsed.sku, packQty, perPack: b.perPack };
  }).filter((i) => i.sku);
}

// "PKT100-SP35M x2" -> "SP35M x200 (dari PKT100-SP35M x2)"; SKU satuan apa adanya.
function splitLabel(items) {
  return items.map((i) => (i.perPack > 1 ? `${i.sku} x${i.qty} (dari ${i.pack} x${i.packQty})` : `${i.sku} x${i.qty}`)).join(', ');
}

// -> { estimasi, qty (total pcs setelah split PKT), sumber, sku_tanpa_harga: [], sku_acuan: [] }
//    sku_acuan = SKU yang harganya cuma ACUAN dari price list (satuan x pcs), bukan harga patokan.
function estimateOrder(order, potonganPersen) {
  const potongan = Number.isFinite(potonganPersen) ? potonganPersen : AF_DEFAULT_POTONGAN_PERSEN;
  const items = parseItems(order);
  const qty = items.reduce((s, i) => s + i.qty, 0);
  if (USE_PELEPASAN_DANA) {
    const dana = parseMoney(order.pelepasan_dana);
    if (dana !== null && dana > 0) return { estimasi: dana, qty, sumber: 'dana_platform', sku_tanpa_harga: [], sku_acuan: [] };
  }
  const subtotal = parseMoney(order.subtotal_pesanan);
  if (subtotal !== null) return { estimasi: subtotal, qty, sumber: 'harga_pesanan', sku_tanpa_harga: [], sku_acuan: [] };

  let total = 0;
  const unknown = [];
  const acuan = [];
  for (const it of items) {
    const v = itemValue(it, realToko(order));
    if (v === null) unknown.push(it.pack);
    else {
      total += v.total;
      if (v.acuan) acuan.push(it.pack);
    }
  }
  return { estimasi: Math.round(total * (1 - potongan / 100)), bruto: Math.round(total), potongan, qty, sumber: 'harga_sku', sku_tanpa_harga: unknown, sku_acuan: acuan };
}

// Nilai retur sebuah pesanan (bagian dari e.estimasi yang TIDAK jadi penghasilan).
//   - bukan retur -> 0
//   - retur semua produk (atau pilihan belum diisi) -> e.estimasi penuh
//   - retur sebagian -> e.estimasi x porsi produk yang diretur. Porsinya dihitung dari harga per SKU
//     (price list / Konfigurasi); kalau ada SKU yang belum punya harga, dihitung dari jumlah pcs.
function returValue(o, e) {
  if (!o.retur_at) return 0;
  const pick = returQtyMap(o);
  if (!pick) return e.estimasi;
  const items = parseItems(o);
  if (!items.length) return e.estimasi;
  const per = new Map(); // SKU satuan -> { qty, val }
  let priced = true;
  for (const it of items) {
    const key = cleanSku(it.sku).toUpperCase();
    const v = itemValue(it, realToko(o));
    if (!v) priced = false;
    const cur = per.get(key) || { qty: 0, val: 0 };
    cur.qty += it.qty; cur.val += v ? v.total : 0;
    per.set(key, cur);
  }
  let all = 0, ret = 0;
  for (const [key, p] of per) {
    const w = priced ? p.val : p.qty;
    const share = p.qty > 0 ? Math.min(p.qty, pick.get(key) || 0) / p.qty : 0;
    all += w; ret += w * share;
  }
  if (all <= 0) return e.estimasi;
  return Math.round(e.estimasi * (ret / all));
}

// Waktu yang dipakai buat nentuin tanggal sebuah pesanan di Estimasi: waktu pesanan dibuat,
// cadangannya waktu import.
function orderTime(o) {
  return o.waktu_pesanan_at || o.imported_at || null;
}
// Filter rentang [from, to] (tanggal WIB) di sisi database: pakai waktu_pesanan_at kalau ada,
// kalau kosong pakai imported_at. Dipakai bareng di baseQuery & hitung total (countQ).
function inRangeFilter(range) {
  const a = new Date(new Date(wibStartUTC(range.from)).getTime() - CUTOFF_SHIFT_MS).toISOString();
  const b = new Date(new Date(wibStartUTC(addDays(range.to, 1))).getTime() - CUTOFF_SHIFT_MS).toISOString();
  return `and(waktu_pesanan_at.gte.${a},waktu_pesanan_at.lt.${b}),and(waktu_pesanan_at.is.null,imported_at.gte.${a},imported_at.lt.${b})`;
}

const SELECT_COLS = 'no_pesanan, sku, jumlah, subtotal_pesanan, pelepasan_dana, waktu_pesanan_at, toko, imported_at';
// Daftar pesanan & export juga bawa status "sudah diinput tim CS" (kolom cs_input_done, lihat
// migration-estimasi-cs-input.sql). Kalau migration-nya belum dijalankan, daftar tetap jalan
// (semua dianggap merah/belum) -- ringkasan & rekap gak pernah butuh kolom ini.
const SELECT_COLS_LIST = SELECT_COLS + ', cs_input_done';
const isCsColErr = (err) => /cs_input_done/i.test(String((err && err.message) || ''));
// Kolom retur ikut diambil kalau migration-retur.sql sudah dijalankan (kalau belum: tidak ada retur).
const withRetur = (cols, rc) => (rc ? cols + ', ' + rc : cols);

function baseQuery(range, cols = SELECT_COLS) {
  return supabase
    .from('orders')
    .select(cols)
    .eq('is_affiliate', false)
    .or(inRangeFilter(range))
    .order('waktu_pesanan_at', { ascending: false, nullsFirst: false })
    .order('imported_at', { ascending: false })
    .order('id', { ascending: false });
}

// Potongan (%) advance shipment dari query ?potongan=, dibatasi 0-100; kosong/ngaco -> bawaan.
function getPotongan(req, cfg) {
  if (cfg && cfg.potongan !== null) return cfg.potongan; // yang disimpan di menu Konfigurasi
  const raw = String(req.query.potongan ?? '').trim().replace(',', '.');
  if (raw === '') return AF_DEFAULT_POTONGAN_PERSEN;
  const n = Number(raw);
  if (!Number.isFinite(n)) return AF_DEFAULT_POTONGAN_PERSEN;
  return Math.min(100, Math.max(0, n));
}

function getRange(req) {
  const { preset = 'this_month', from, to } = req.query;
  return resolveRange(preset, from, to);
}

// Ringkasan: total, rekap per hari, rekap per bulan.
router.get('/summary', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  let range;
  try { range = getRange(req); } catch (e) { return res.status(400).json({ error: e.message }); }

  const potongan = getPotongan(req, await loadConfig());
  const cols = withRetur(SELECT_COLS, await returCols());
  const days = new Map(); // 'YYYY-MM-DD' -> { orders, qty, estimasi, retur, retur_nilai }
  let totalOrders = 0, totalQty = 0, totalEstimasi = 0, ordersTanpaHarga = 0, totalRetur = 0, totalReturNilai = 0;
  const skuTanpaHarga = new Set();

  for (let off = 0; off < MAX_ROWS; off += PAGE_SIZE) {
    const { data, error } = await baseQuery(range, cols).range(off, off + PAGE_SIZE - 1);
    if (error) return res.status(500).json({ error: 'Gagal mengambil data estimasi: ' + error.message });
    for (const o of data || []) {
      const e = estimateOrder(o, potongan);
      const day = orderDayStr(orderTime(o));
      const d = days.get(day) || { orders: 0, qty: 0, estimasi: 0, retur: 0, retur_nilai: 0 };
      const retur = !!o.retur_at;
      const rv = returValue(o, e);
      const income = e.estimasi - rv; // produk yang diretur = tidak jadi penghasilan
      d.orders += 1; d.qty += e.qty; d.estimasi += income;
      if (retur) { d.retur += 1; d.retur_nilai += rv; totalRetur += 1; totalReturNilai += rv; }
      days.set(day, d);
      totalOrders += 1; totalQty += e.qty; totalEstimasi += income;
      if (e.sku_tanpa_harga.length) { ordersTanpaHarga += 1; e.sku_tanpa_harga.forEach((s) => skuTanpaHarga.add(s)); }
    }
    if (!data || data.length < PAGE_SIZE) break;
  }

  const dayList = [...days.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([date, v]) => ({ date, label: labelTanggal(date), ...v }));

  const months = new Map();
  for (const d of dayList) {
    const ym = d.date.slice(0, 7);
    const m = months.get(ym) || { orders: 0, qty: 0, estimasi: 0, retur: 0, retur_nilai: 0 };
    m.orders += d.orders; m.qty += d.qty; m.estimasi += d.estimasi; m.retur += d.retur; m.retur_nilai += d.retur_nilai;
    months.set(ym, m);
  }
  const monthList = [...months.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([ym, v]) => ({ month: ym, label: labelBulan(ym), ...v }));

  res.json({
    range: { from: range.from, to: range.to, label: range.label },
    potongan,
    total_orders: totalOrders,
    total_qty: totalQty,
    total_estimasi: totalEstimasi,
    total_retur: totalRetur,
    total_retur_nilai: totalReturNilai,
    orders_tanpa_harga: ordersTanpaHarga,
    sku_tanpa_harga: [...skuTanpaHarga].sort(),
    days: dayList,
    months: monthList,
  });
});

// Daftar pesanan (No. Pesanan, SKU, Jumlah, Estimasi), dipaginasi.
// Query: preset/from/to (sama seperti /summary), page, limit. Klik 1 hari di rekap harian
// = panggil dengan preset=custom&from=hari&to=hari.
router.get('/orders', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  let range;
  try { range = getRange(req); } catch (e) { return res.status(400).json({ error: e.message }); }

  const potongan = getPotongan(req, await loadConfig());
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const fromIdx = (page - 1) * limit;

  const countQ = supabase
    .from('orders')
    .select('id', { count: 'exact', head: true })
    .eq('is_affiliate', false)
    .or(inRangeFilter(range));

  let csReady = true;
  const returOk = await returCols();
  let [{ count, error: cErr }, { data, error }] = await Promise.all([countQ, baseQuery(range, withRetur(SELECT_COLS_LIST, returOk)).range(fromIdx, fromIdx + limit - 1)]);
  if (error && isCsColErr(error)) {
    csReady = false; // migration belum dijalankan -> tampilkan daftar tanpa status input CS
    ({ data, error } = await baseQuery(range, withRetur(SELECT_COLS, returOk)).range(fromIdx, fromIdx + limit - 1));
  }
  if (cErr || error) return res.status(500).json({ error: 'Gagal mengambil daftar pesanan: ' + (cErr || error).message });

  const orders = (data || []).map((o) => {
    const e = estimateOrder(o, potongan);
    const rv = returValue(o, e);
    return {
      no_pesanan: o.no_pesanan,
      toko: tokoName(o),
      sku: o.sku || '',
      sku_split: splitLabel(parseItems(o)),
      jumlah: e.qty,
      estimasi: e.estimasi - rv,
      retur: !!o.retur_at,
      retur_sebagian: !!o.retur_at && rv < e.estimasi,
      retur_nilai: rv,
      retur_kondisi: o.retur_at ? normKondisi(o.retur_kondisi) : null,
      retur_alasan: o.retur_alasan || null,
      sumber: e.sumber,
      bruto: e.bruto ?? null,
      potongan: e.sumber === 'harga_sku' ? e.potongan : null,
      sku_tanpa_harga: e.sku_tanpa_harga,
      sku_acuan: e.sku_acuan,
      tanggal: orderDayStr(orderTime(o)),
      cs_input: !!o.cs_input_done,
    };
  });

  res.json({ orders, page, limit, total: count || 0, total_pages: Math.max(1, Math.ceil((count || 0) / limit)), cs_input_ready: csReady, retur_ready: !!returOk });
});

// ---- Konfigurasi: potongan advance shipment & harga per SKU ----
router.get('/config', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const cfg = await loadConfig(true);
  res.json({
    ready: cfg.ready,
    potongan: cfg.potongan !== null ? cfg.potongan : AF_DEFAULT_POTONGAN_PERSEN,
    potongan_default: AF_DEFAULT_POTONGAN_PERSEN,
    prices: [...cfg.prices.values()].sort((a, b) => (a.sku < b.sku ? -1 : 1)),
    defaults: { exact: SKU_PRICE_EXACT, by_size: PKT50_PRICE_BY_SIZE },
    sheet: { ...priceSheet.status(), custom_url: cfg.sheetUrl || '' },
  });
});

// Alamat price list harus Google Sheets (biar server gak bisa disuruh buka alamat sembarangan).
// Link biasa ".../edit#gid=123" otomatis diubah jadi link CSV; link "Publikasikan ke web" dipakai apa adanya.
function normalizeSheetUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com' || !u.pathname.startsWith('/spreadsheets/d/')) return null;
  const m = /^\/spreadsheets\/d\/([A-Za-z0-9_-]+)\/(edit|view|htmlview)?$/.exec(u.pathname);
  if (m && m[1] !== 'e') {
    const gid = (/[?#&]gid=(\d+)/.exec(u.search + u.hash) || [])[1] || '0';
    return `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv&gid=${gid}`;
  }
  return u.toString();
}

// Simpan alamat price list (kosong = balik ke sheet bawaan), lalu langsung coba baca.
router.put('/config/sheet', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const url = normalizeSheetUrl(req.body && req.body.url);
  if (url === null || url.length > 500) return res.status(400).json({ error: 'Link harus link Google Sheets (https://docs.google.com/spreadsheets/...)' });
  const q = url
    ? supabase.from('estimasi_settings').upsert({ key: 'price_sheet_url', value: url, updated_at: new Date().toISOString(), updated_by: req.user.id }, { onConflict: 'key' })
    : supabase.from('estimasi_settings').delete().eq('key', 'price_sheet_url');
  const { error } = await q;
  if (error) return res.status(500).json({ error: isCfgTableErr(error) ? CONFIG_MISSING_MSG : 'Gagal menyimpan link: ' + error.message });
  const cfg = await loadConfig(true, true);
  res.json({ sheet: { ...priceSheet.status(), custom_url: cfg.sheetUrl || '' } });
});

// Baca ulang price list dari Google Sheet sekarang juga (tanpa nunggu 5 menit).
router.post('/config/sheet/sync', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const cfg = await loadConfig(true, true);
  res.json({ sheet: { ...priceSheet.status(), custom_url: cfg.sheetUrl || '' } });
});

router.put('/config/potongan', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const n = Number(String((req.body && req.body.potongan) ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > 100) return res.status(400).json({ error: 'Potongan harus angka 0 sampai 100' });
  const { error } = await supabase.from('estimasi_settings')
    .upsert({ key: 'potongan', value: String(n), updated_at: new Date().toISOString(), updated_by: req.user.id }, { onConflict: 'key' });
  if (error) return res.status(500).json({ error: isCfgTableErr(error) ? CONFIG_MISSING_MSG : 'Gagal menyimpan potongan: ' + error.message });
  configCache.at = 0;
  res.json({ potongan: n });
});

router.put('/config/prices', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const sku = normSku(req.body && req.body.sku);
  const rawPrice = req.body && req.body.price;
  const price = typeof rawPrice === 'number' ? rawPrice : parseMoney(rawPrice); // "50.000" = 50 ribu
  const note = String((req.body && req.body.note) || '').trim().slice(0, 120);
  if (!sku || sku.length > 60) return res.status(400).json({ error: 'Kode SKU wajib diisi (maksimal 60 karakter)' });
  if (price === null || !Number.isFinite(price) || price < 0) return res.status(400).json({ error: 'Harga harus angka (Rp), minimal 0' });
  const { error } = await supabase.from('estimasi_sku_prices')
    .upsert({ sku, price: Math.round(price), note: note || null, updated_at: new Date().toISOString(), updated_by: req.user.id }, { onConflict: 'sku' });
  if (error) return res.status(500).json({ error: isCfgTableErr(error) ? CONFIG_MISSING_MSG : 'Gagal menyimpan harga: ' + error.message });
  configCache.at = 0;
  res.json({ sku, price: Math.round(price), note });
});

router.delete('/config/prices/:sku', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const sku = normSku(req.params.sku);
  if (!sku) return res.status(400).json({ error: 'Kode SKU wajib diisi' });
  const { error } = await supabase.from('estimasi_sku_prices').delete().eq('sku', sku);
  if (error) return res.status(500).json({ error: isCfgTableErr(error) ? CONFIG_MISSING_MSG : 'Gagal menghapus harga: ' + error.message });
  configCache.at = 0;
  res.json({ sku, deleted: true });
});

// Tandai pesanan sudah / belum diinput tim CS (merah = belum, hijau = sudah). Body: { no_pesanan, done }.
router.patch('/cs-input', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const noPesanan = String((req.body && req.body.no_pesanan) || '').trim();
  if (!noPesanan) return res.status(400).json({ error: 'No. Pesanan wajib diisi' });
  const done = !!(req.body && req.body.done === true);

  const { data, error } = await supabase
    .from('orders')
    .update({ cs_input_done: done, cs_input_at: done ? new Date().toISOString() : null })
    .eq('no_pesanan', noPesanan)
    .select('no_pesanan');
  if (error) {
    if (/cs_input_(done|at)/i.test(error.message || '')) {
      return res.status(500).json({ error: 'Kolom status input CS belum ada di database. Jalankan migration-estimasi-cs-input.sql di Supabase SQL Editor.' });
    }
    return res.status(500).json({ error: 'Gagal menyimpan status: ' + error.message });
  }
  if (!data || !data.length) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
  res.json({ no_pesanan: noPesanan, cs_input: done });
});

// Export ke Excel dengan format "Report Daily Order": sheet Orders (semua), satu sheet per hari
// (nama sheet = tanggal import, otomatis terpisah), dan sheet Daily Summary.
// Satu baris = satu SKU dalam pesanan (pesanan multi-SKU jadi beberapa baris); "Shopee Estimated
// Order Income" per PESANAN, jadi diisi di baris pertama pesanan saja (biar total tidak dobel).
// Periode, tanggal & urutan semuanya pakai WAKTU PESANAN DIBUAT (cadangan: tanggal import), sama seperti angka di layar.
// Pesanan RETUR: kolom Income diisi 0 (jadi total otomatis bersih), kolom "Status" = RETUR dan
// "Retur Amount" = nilai yang hilang; barisnya diwarnai merah muda. Daily Summary dapat kolom
// jumlah & nilai retur per hari, dan ada sheet "Retur" berisi daftar semua pesanan retur.
// Query: preset/from/to/potongan (sama seperti /summary), sort:
//   toko    (bawaan) -> urut nama toko A-Z, di dalam toko dari pesanan terlama ke terbaru
//   terlama           -> urut tanggal pesanan terlama dulu
//   terbaru           -> urut tanggal pesanan terbaru dulu
const EXPORT_HEAD = [
  'Order Date 日期', 'Order No. 订单号', 'Store 商店 ', 'SKU 商品编码', 'Quantity 数量',
  'Unit Price 单价', 'Line Total 行金额', 'Shopee Estimated Order Income 预计订单收入',
  'Status 状态', 'Retur Amount 退货金额',
];
const RETUR_HEAD = [
  'Order Date 日期', 'Validated Date 验收日期', 'Order No. 订单号', 'Store 商店', 'SKU 商品编码', 'Quantity 数量',
  'Condition 状况', 'Reason 原因', 'Retur Amount 退货金额',
];
const SUMMARY_HEAD = [
  'Date 日期', 'Orders 订单数', 'Total Quantity 总数量',
  'Total GMV', 'Shopee Estimated Order Income 预计订单收入合计',
  'Retur Orders 退货订单数', 'Retur Amount 退货金额',
];
// Retur yang divalidasi CS di rentang [from, to] (tanggal validasi WIB) -> baris sheet "Retur".
// SKU & Quantity = barang yang benar-benar KEMBALI (hasil validasi), Retur Amount = nilai produk
// yang diretur (sama dengan potongan penghasilan di tanggal pesanannya).
async function validatedReturRows(range, potongan) {
  const rows = [];
  const a = wibStartUTC(range.from), b = wibStartUTC(addDays(range.to, 1));
  for (let off = 0; off < MAX_ROWS; off += PAGE_SIZE) {
    const { data, error } = await supabase.from('orders').select('*').not('retur_at', 'is', null)
      .gte('retur_validated_at', a).lt('retur_validated_at', b)
      .order('retur_validated_at', { ascending: true }).order('id', { ascending: true }).range(off, off + PAGE_SIZE - 1);
    if (error) { rows.error = error.message; return rows; }
    for (const o of data || []) {
      const e = estimateOrder(o, potongan);
      const det = Array.isArray(o.retur_items) && o.retur_items.some((it) => it && it.qty_balik !== undefined) ? o.retur_items : null;
      let sku, qty;
      if (det) {
        const back = det.filter((it) => Number(it.qty_balik) > 0);
        sku = back.map((it) => `${it.sku} x${it.qty_balik}${Number(it.qty_rusak) ? ` (rusak ${it.qty_rusak})` : ''}`).join(', ') || 'Tidak ada barang kembali';
        qty = back.reduce((s, it) => s + (Number(it.qty_balik) || 0), 0);
      } else {
        sku = splitLabel(parseItems(o)) || o.sku || '';
        qty = e.qty;
      }
      rows.push({
        day: orderTime(o) ? orderDayStr(orderTime(o)) : '-', returDay: wibDateStr(o.retur_validated_at), no: o.no_pesanan, toko: tokoName(o) || '-',
        sku, qty, kondisi: normKondisi(o.retur_kondisi) === 'tidak_sesuai' ? `Tidak sesuai${o.retur_masalah ? ': ' + o.retur_masalah : ''}` : 'Sesuai',
        alasan: o.retur_alasan || '', amount: o.is_affiliate ? 0 : returValue(o, e),
      });
    }
    if (!data || data.length < PAGE_SIZE) break;
  }
  return rows;
}

const EXPORT_MAX_RANGE_DAYS = 31; // sama kayak menu Export Data
const RP_FMT = '"Rp" #,##0;[Red]-"Rp" #,##0';

function styleHeader(row, argb, height) {
  row.height = height;
  row.eachCell((c) => {
    c.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  });
}

router.get('/export', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  let range;
  try { range = getRange(req); } catch (e) { return res.status(400).json({ error: e.message }); }

  const rangeDays = Math.round((new Date(`${range.to}T00:00:00Z`) - new Date(`${range.from}T00:00:00Z`)) / 86400000) + 1;
  if (rangeDays > EXPORT_MAX_RANGE_DAYS) {
    return res.status(400).json({ error: `Rentang tanggal export maksimal ${EXPORT_MAX_RANGE_DAYS} hari. Rentang yang dipilih ${rangeDays} hari.` });
  }

  const potongan = getPotongan(req, await loadConfig());
  const sort = ['toko', 'terlama', 'terbaru'].includes(req.query.sort) ? req.query.sort : 'toko';

  const all = [];
  const returOk = await returCols();
  let csCols = true;
  let cols = withRetur(SELECT_COLS_LIST, returOk);
  for (let off = 0; off < MAX_ROWS; off += PAGE_SIZE) {
    let { data, error } = await baseQuery(range, cols).range(off, off + PAGE_SIZE - 1);
    if (error && csCols && isCsColErr(error)) {
      csCols = false;
      cols = withRetur(SELECT_COLS, returOk); // migration belum dijalankan -> semua dianggap belum diinput
      ({ data, error } = await baseQuery(range, cols).range(off, off + PAGE_SIZE - 1));
    }
    if (error) return res.status(500).json({ error: 'Gagal mengambil data untuk export: ' + error.message });
    all.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }

  // t = waktu pesanan dibuat (ms), cadangannya waktu import; kalau dua-duanya kosong ditaruh paling akhir.
  const items = all.map((o) => ({ o, e: estimateOrder(o, potongan), t: orderTime(o) ? new Date(orderTime(o)).getTime() : null }));
  const tCmp = (a, b, dir) => {
    if (a.t === null && b.t === null) return 0;
    if (a.t === null) return 1;
    if (b.t === null) return -1;
    return dir * (a.t - b.t);
  };
  const tokoKey = (x) => tokoName(x.o).toLowerCase();
  if (sort === 'terlama') items.sort((a, b) => tCmp(a, b, 1));
  else if (sort === 'terbaru') items.sort((a, b) => tCmp(a, b, -1));
  else {
    items.sort((a, b) => {
      const ka = tokoKey(a), kb = tokoKey(b);
      if (ka !== kb) {
        if (!ka) return 1; // pesanan tanpa nama toko ditaruh paling bawah
        if (!kb) return -1;
        return ka < kb ? -1 : 1;
      }
      return tCmp(a, b, 1);
    });
  }

  // Pecah jadi baris per SKU.
  const lines = [];
  const perDay = new Map(); // tanggal -> { orders, lines, qty, total, income, retur, returAmount }
  for (const { o, e } of items) {
    const day = orderTime(o) ? orderDayStr(orderTime(o)) : '-';
    const skuItems = parseItems(o);
    const rows = skuItems.length ? skuItems : [{ sku: '', qty: null }];
    const d = perDay.get(day) || { orders: 0, lines: 0, qty: 0, total: 0, income: 0, retur: 0, returAmount: 0 };
    const retur = !!o.retur_at;
    const rv = returValue(o, e);
    d.orders += 1;
    d.income += e.estimasi - rv;
    if (retur) {
      d.retur += 1;
      d.returAmount += rv;
    }
    // Harga satuan: kalau pesanan punya total harga (subtotal_pesanan) -> total / jumlah barang
    // (rata-rata kalau pesanannya multi-SKU, karena harga per SKU gak disimpen); kalau gak ada
    // (advance fulfilment) -> harga dari tabel SKU (skuPrices.js), kosong kalau SKU belum terdaftar.
    const subtotal = parseMoney(o.subtotal_pesanan);
    const orderQty = rows.reduce((sum, it) => sum + (it.qty || 0), 0);
    const avgPrice = subtotal !== null && orderQty > 0 ? subtotal / orderQty : null;
    rows.forEach((it, idx) => {
      // Pesanan multi-SKU: harga tiap SKU diambil dari skuPrices / Konfigurasi (bukan dibagi rata).
      // Rata-rata (subtotal / jumlah) cuma dipakai kalau pesanan 1 SKU, atau harga SKU-nya belum ada.
      const useSkuPrice = it.sku && (avgPrice === null || rows.length > 1);
      const val = useSkuPrice ? itemValue(it, realToko(o)) : null;
      const usedAvg = !val && avgPrice !== null;
      const price = val ? val.perUnit : (usedAvg ? avgPrice : null);
      const lineTotal = it.qty !== null && price !== null ? it.qty * price : null;
      lines.push({
        day,
        no: o.no_pesanan,
        toko: tokoName(o) || '-',
        sku: it.sku,
        qty: it.qty,
        price,
        lineTotal,
        income: idx === 0 ? e.estimasi - rv : null,
        retur,
        returAmount: retur && idx === 0 ? rv : null,
      });
      d.lines += 1;
      d.qty += it.qty || 0;
      d.total += lineTotal || 0;
    });
    perDay.set(day, d);
  }
  const days = [...perDay.keys()].sort();

  // Sheet "Retur" = barang retur yang DIVALIDASI CS di rentang tanggal export (tanggal validasi WIB),
  // apa pun tanggal pesanannya. Potongan penghasilannya tetap di tanggal pesanan (sheet harian di atas).
  const returRows = await validatedReturRows(range, potongan);

  const ExcelJS = require('exceljs'); // lazy: lumayan berat, cuma dibutuhkan waktu export
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Flowmua';

  function addLineSheet(name, subset, asDate) {
    const ws = wb.addWorksheet(name);
    ws.columns = [14, 24, 24, 24, 12, 14, 18, 30, 12, 20].map((width) => ({ width }));
    styleHeader(ws.addRow(EXPORT_HEAD), 'FF1F4E78', 48);
    subset.forEach((l, i) => {
      const r = i + 2;
      const row = ws.addRow([
        asDate ? new Date(Date.UTC(+l.day.slice(0, 4), +l.day.slice(5, 7) - 1, +l.day.slice(8, 10))) : l.day,
        l.no, l.toko, l.sku, l.qty, l.price,
        { formula: `IF(OR(E${r}="",F${r}=""),"",E${r}*F${r})`, result: l.lineTotal === null ? '' : l.lineTotal },
        l.income,
        l.retur ? 'RETUR' : null,
        l.returAmount,
      ]);
      row.getCell(1).numFmt = asDate ? 'yyyy-mm-dd' : '@';
      row.getCell(5).numFmt = '#,##0';
      row.getCell(6).numFmt = '#,##0';
      row.getCell(7).numFmt = RP_FMT;
      row.getCell(8).numFmt = RP_FMT;
      row.getCell(10).numFmt = RP_FMT;
      row.getCell(9).alignment = { horizontal: 'center' };
      if (asDate) for (let c = 5; c <= 8; c++) row.getCell(c).alignment = { horizontal: 'center' };
      row.eachCell({ includeEmpty: true }, (c) => { c.font = { name: 'Calibri', size: 11 }; });
      if (l.retur) {
        for (let c = 1; c <= 10; c++) row.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE2E1' } };
        row.getCell(9).font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFC00000' } };
      }
    });
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    if (asDate && subset.length) ws.autoFilter = { from: 'A1', to: { row: subset.length + 1, column: 10 } };
    return ws;
  }

  addLineSheet('Orders', lines, true);
  for (const day of days) addLineSheet(day, lines.filter((l) => l.day === day), false);

  const sum = wb.addWorksheet('Daily Summary');
  sum.columns = [14, 11, 16, 22, 38, 16, 22].map((width) => ({ width }));
  styleHeader(sum.addRow(SUMMARY_HEAD), 'FF548235', 46);
  days.forEach((day, i) => {
    const d = perDay.get(day);
    const q = `'${day}'`;
    const row = sum.addRow([
      day,
      d.orders,
      { formula: `SUM(${q}!E:E)`, result: d.qty },
      { formula: `SUM(${q}!G:G)`, result: d.total },
      { formula: `SUM(${q}!H:H)`, result: d.income },
      { formula: `COUNTIF(${q}!I:I,"RETUR")`, result: d.retur },
      { formula: `SUM(${q}!J:J)`, result: d.returAmount },
    ]);
    row.getCell(1).numFmt = '@';
    for (let c = 2; c <= 3; c++) row.getCell(c).numFmt = '#,##0';
    row.getCell(4).numFmt = RP_FMT;
    row.getCell(5).numFmt = RP_FMT;
    row.getCell(6).numFmt = '#,##0';
    row.getCell(7).numFmt = RP_FMT;
    for (let c = 2; c <= 7; c++) row.getCell(c).alignment = { horizontal: 'center' };
    row.eachCell({ includeEmpty: true }, (c) => { c.font = { name: 'Calibri', size: 11 }; });
  });
  if (days.length) {
    const last = days.length + 1;
    const tot = sum.addRow(['TOTAL', ...['B', 'C', 'D', 'E', 'F', 'G'].map((col, i) => ({
      formula: `SUM(${col}2:${col}${last})`,
      result: days.reduce((s, day) => { const d = perDay.get(day); return s + [d.orders, d.qty, d.total, d.income, d.retur, d.returAmount][i]; }, 0),
    }))]);
    [2, 3, 6].forEach((c) => { tot.getCell(c).numFmt = '#,##0'; });
    [4, 5, 7].forEach((c) => { tot.getCell(c).numFmt = RP_FMT; });
    tot.eachCell({ includeEmpty: true }, (c) => { c.font = { name: 'Calibri', size: 11, bold: true }; c.alignment = { horizontal: 'center' }; c.border = { top: { style: 'thin' } }; });
  }
  sum.views = [{ state: 'frozen', ySplit: 1 }];

  // Sheet "Retur": semua pesanan retur di periode ini (kosong kalau tidak ada).
  const rs = wb.addWorksheet('Retur');
  rs.columns = [14, 14, 24, 24, 34, 12, 20, 34, 22].map((width) => ({ width }));
  styleHeader(rs.addRow(RETUR_HEAD), 'FFC00000', 46);
  if (returRows.error) returRows.push({ day: '', returDay: '', no: 'Gagal mengambil data retur: ' + returRows.error, toko: '', sku: '', qty: 0, kondisi: '', alasan: '', amount: 0 });
  for (const r of returRows) {
    const row = rs.addRow([r.day, r.returDay, r.no, r.toko, r.sku, r.qty, r.kondisi, r.alasan, r.amount]);
    row.getCell(6).numFmt = '#,##0';
    row.getCell(9).numFmt = RP_FMT;
    row.eachCell({ includeEmpty: true }, (c) => { c.font = { name: 'Calibri', size: 11 }; });
  }
  if (returRows.length) {
    const last = returRows.length + 1;
    const tot = rs.addRow(['TOTAL', null, { formula: `COUNTA(C2:C${last})`, result: returRows.length }, null, null, { formula: `SUM(F2:F${last})`, result: returRows.reduce((s, r) => s + r.qty, 0) }, null, null, { formula: `SUM(I2:I${last})`, result: returRows.reduce((s, r) => s + r.amount, 0) }]);
    tot.getCell(9).numFmt = RP_FMT;
    tot.eachCell({ includeEmpty: true }, (c) => { c.font = { name: 'Calibri', size: 11, bold: true }; c.border = { top: { style: 'thin' } }; });
    rs.autoFilter = { from: 'A1', to: { row: last, column: 9 } };
  } else {
    rs.addRow(['Tidak ada retur yang divalidasi CS di periode ini.']);
  }
  rs.views = [{ state: 'frozen', ySplit: 1 }];

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const filename = `Report_Daily_Order_${range.from}_sd_${range.to}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', buffer.length);
  res.send(buffer);
});

module.exports = router;
module.exports.estimateOrder = estimateOrder;
module.exports.parseMoney = parseMoney;
module.exports.loadConfig = loadConfig;
module.exports.returValue = returValue;
