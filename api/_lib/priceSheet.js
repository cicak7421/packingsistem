// Price list dari Google Sheet "Price List AI" (tab PRICE LIST) buat ESTIMASI PENGHASILAN
// pesanan Advance Fulfilment (pesanan yang harganya "-").
//
// Sinkron otomatis: server baca sheet-nya (format CSV) paling lama tiap SHEET_TTL_MS. Ubah harga di
// sheet -> beberapa menit kemudian estimasi di dashboard ikut harga baru, tanpa deploy ulang.
// Alamat CSV-nya diatur di menu Konfigurasi Harga (disimpan di estimasi_settings, key
// "price_sheet_url"), cadangannya env PRICE_SHEET_CSV_URL, lalu DEFAULT_SHEET_URL di bawah.
// Kalau sheet gak bisa dibaca (privat / internet putus), dipakai salinan terakhir yang berhasil,
// dan kalau belum pernah berhasil sama sekali, dipakai priceSheetSnapshot.json (salinan sheet yang
// ikut di-deploy; perbarui pakai: node scripts/update-price-snapshot.js <file.csv/.tsv>).
//
// Layout sheet yang dibaca:
//   baris judul  : SKU | Harga Normal | BagusBag | CeriaBag | OkeOkeBag | ... (nama toko)
//   baris data   : SP3M | 2899 | 2899 | 2889 | ...   (kolom toko boleh kosong -> pakai Harga Normal)
//   baris rentang: "PB1S - PB18S" | 6999  -> PB1S, PB2S, ..., PB18S semuanya 6999
//   baris lain (judul kelompok "SPUNBOND", "SKU | Harga", baris kosong) dilewati.
const snapshot = require('./priceSheetSnapshot.json');

const SHEET_ID = '1dI64EsMIJKdLgP6uDwMFYWiasb0yLLBHU0CeqNZ5BuA';
const SHEET_GID = '1859218230';
const DEFAULT_SHEET_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${SHEET_GID}`;
const SHEET_TTL_MS = 5 * 60 * 1000;   // baca ulang sheet paling cepat tiap 5 menit
const RETRY_FAIL_MS = 60 * 1000;      // kalau gagal, coba lagi 1 menit kemudian
const FETCH_TIMEOUT_MS = 8000;

const normSku = (v) => String(v ?? '').replace(/[\s ​-‍﻿]+/g, '').toUpperCase();

// "Bagus Bag Jakarta" / "BagusBag" -> "bagusbag"; "Ceria Bag Indonesia" -> "ceriabag".
function normToko(v) {
  return String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
    .replace(/(indonesia|jakarta|official|officialstore|store|shop)+$/, '');
}

// CSV sederhana (dukung tanda kutip "..." dan "" di dalamnya). TSV juga bisa (delim = '\t').
function parseDelimited(text, delim) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"' && cell === '') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function parseText(text) {
  const head = String(text).slice(0, 2000);
  const tabs = (head.match(/\t/g) || []).length;
  const commas = (head.match(/,/g) || []).length;
  return parseDelimited(String(text), tabs > commas ? '\t' : ',');
}

// "3.388" / "Rp 3,388" / "3388" -> 3388; kosong / bukan angka -> null.
function parsePrice(v) {
  const s = String(v ?? '').replace(/rp/gi, '').replace(/[\s.,]/g, '');
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n > 0 ? n : null;
}

// "PB1S - PB18S" -> [PB1S..PB18S]; "SP3M" -> [SP3M]; teks lain -> [].
function expandSkuCell(v) {
  const raw = String(v ?? '').trim().toUpperCase();
  const r = /^([A-Z-]+?)(\d+)([A-Z]*)\s*[-–]\s*\1(\d+)\3$/.exec(raw.replace(/\s+/g, ' '));
  if (r) {
    const a = Number(r[2]), b = Number(r[4]);
    if (a <= b && b - a <= 200) {
      const out = [];
      for (let n = a; n <= b; n++) out.push(`${r[1]}${n}${r[3]}`);
      return out;
    }
  }
  const k = normSku(raw);
  return /^[A-Z][A-Z0-9-]{0,29}$/.test(k) ? [k] : [];
}

// rows (array of array) -> { normal: {SKU: harga}, stores: {kolom: {SKU: harga}}, storeNames: [...] }
function buildPriceList(rows) {
  const normal = {};
  const stores = {};
  let storeCols = []; // [{ idx, name, key }]
  for (const r of rows) {
    const first = String(r[0] ?? '').trim();
    if (/^sku$/i.test(first)) {
      // Baris judul utama (ada "Harga Normal") -> kolom setelahnya = nama toko.
      if (/harga\s*normal/i.test(String(r[1] ?? ''))) {
        storeCols = [];
        for (let i = 2; i < r.length; i++) {
          const name = String(r[i] ?? '').trim();
          if (name) storeCols.push({ idx: i, name, key: normToko(name) });
        }
        for (const c of storeCols) stores[c.name] = stores[c.name] || {};
      }
      continue;
    }
    const skus = expandSkuCell(first);
    const price = parsePrice(r[1]);
    if (!skus.length || price === null) continue;
    for (const sku of skus) {
      if (!(sku in normal)) normal[sku] = price;
      for (const c of storeCols) {
        const p = parsePrice(r[c.idx]);
        if (p !== null && !(sku in stores[c.name])) stores[c.name][sku] = p;
      }
    }
  }
  return { normal, stores, storeNames: storeCols.map((c) => c.name) };
}

function makeState(list, source, fetchedAt) {
  const storeIndex = Object.keys(list.stores).map((name) => ({ name, key: normToko(name), prices: list.stores[name] }));
  return { ...list, storeIndex, source, fetched_at: fetchedAt, sku_count: Object.keys(list.normal).length };
}

let state = makeState(buildPriceList(snapshot.rows || []), 'snapshot', snapshot.fetched_at || null);
let lastTry = 0;
let lastOk = 0;
let lastError = null;
let lastUrl = null;
let inflight = null;

async function fetchSheet(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: ctrl.signal, headers: { 'cache-control': 'no-cache' } });
    const PRIVATE_MSG = 'Sheet masih privat, jadi server belum bisa membacanya. Di Google Sheet: Bagikan > Akses umum > "Siapa saja yang memiliki link" (Pelihat), atau File > Bagikan > Publikasikan ke web (tab PRICE LIST, format CSV) lalu tempel link-nya di bawah.';
    if (res.status === 401 || res.status === 403) throw new Error(PRIVATE_MSG);
    if (!res.ok) throw new Error(`Google Sheet menjawab HTTP ${res.status}.`);
    const text = await res.text();
    if (/^\s*<(!doctype|html)/i.test(text)) throw new Error(PRIVATE_MSG);
    const list = buildPriceList(parseText(text));
    if (Object.keys(list.normal).length < 10) throw new Error('Isi sheet gak kebaca sebagai price list (kolom SKU / Harga Normal gak ketemu).');
    return list;
  } finally {
    clearTimeout(t);
  }
}

// Pastikan price list cukup baru. url = alamat CSV dari Konfigurasi (boleh kosong).
async function ensure(url, force = false) {
  const target = String(url || process.env.PRICE_SHEET_CSV_URL || DEFAULT_SHEET_URL).trim();
  const now = Date.now();
  const fresh = target === lastUrl && (lastError ? now - lastTry < RETRY_FAIL_MS : now - lastOk < SHEET_TTL_MS);
  if (!force && fresh) return state;
  if (inflight) return inflight;
  lastTry = now;
  lastUrl = target;
  inflight = fetchSheet(target)
    .then((list) => {
      state = makeState(list, 'live', new Date().toISOString());
      lastOk = Date.now();
      lastError = null;
      return state;
    })
    .catch((e) => {
      lastError = e.name === 'AbortError' ? 'Google Sheet gak menjawab (timeout)' : e.message;
      return state; // tetap pakai salinan terakhir / snapshot
    })
    .finally(() => { inflight = null; });
  return inflight;
}

// Harga 1 pcs SKU dari sheet: kolom toko kalau ada & terisi, kalau gak Harga Normal; null kalau gak ada.
function price(sku, toko) {
  const key = normSku(sku);
  if (!key) return null;
  const tk = normToko(toko);
  if (tk) {
    for (const s of state.storeIndex) {
      if (s.key && (tk === s.key || tk.startsWith(s.key)) && Object.prototype.hasOwnProperty.call(s.prices, key)) return s.prices[key];
    }
  }
  return Object.prototype.hasOwnProperty.call(state.normal, key) ? state.normal[key] : null;
}

function status() {
  return {
    source: state.source,            // 'live' = baru dibaca dari sheet, 'snapshot' = salinan bawaan
    fetched_at: state.fetched_at,
    sku_count: state.sku_count,
    stores: state.storeNames,
    error: lastError,
    url: lastUrl,
    default_url: DEFAULT_SHEET_URL,
    sheet_edit_url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=${SHEET_GID}`,
    ttl_minutes: SHEET_TTL_MS / 60000,
  };
}

module.exports = { ensure, price, status, buildPriceList, parseText, parsePrice, expandSkuCell, normToko, DEFAULT_SHEET_URL };
