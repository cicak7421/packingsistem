// Harga offline dari Google Sheet "Price List Details", tab "Harga Offline" (Kode | Ukuran | Harga per pcs).
// Dipakai menu Invoice & Sablon. Dibaca ulang paling lama tiap 5 menit; kalau sheet gagal dibaca dipakai
// hasil terakhir, dan kalau belum pernah berhasil dipakai offlinePricesSnapshot.json (salinan 30 Des 2026).
const { parseText, parsePrice, expandSkuCell } = require('./priceSheet');
const snapshot = require('./offlinePricesSnapshot.json');

const SHEET_ID = '16rMp8Ekm7QavwMsx9ODogYGN6N2pol-nWqxCvUQPv9U';
const SHEET_GID = '1474314257';
const CSV_URL = process.env.OFFLINE_PRICE_CSV_URL || `https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${SHEET_GID}`;
const EDIT_URL = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=${SHEET_GID}`;
const TTL_MS = 5 * 60e3;
const RETRY_MS = 60e3;

// Nama produk bawaan; di form tetap bisa diganti, dan nama terakhir yang dipakai untuk SKU itu lebih diutamakan.
const NAMES = [
  [/^(SP30|SP7[0-3]|SPH)/, 'Goodie Bag Hologram'],
  [/^SP/, 'Goodie Bag Spunbond'],
  [/^(NCH?\d)/, 'Goodie Bag Natal'],
  [/^PBC/, 'Paper Bag Natal'],
  [/^N?PB/, 'Paper Bag'],
  [/^IF/, 'Tas Idul Fitri'],
  [/^CB/, 'Cooler Bag'],
  [/^HB/, 'Tas Ulang Tahun'],
  [/^KT/, 'Goodie Bag Karakter'],
  [/^GC/, 'Kartu Ucapan'],
];
const nameFor = (sku) => (NAMES.find(([re]) => re.test(sku)) || [null, 'Goodie Bag'])[1];

function build(rows) {
  const out = new Map();
  for (const r of rows) {
    const harga = parsePrice(r[2]);
    if (harga === null) continue;
    const ukuran = String(r[1] ?? '').trim().replace(/^[–-]$/, '');
    for (const sku of expandSkuCell(r[0])) if (!out.has(sku)) out.set(sku, { sku, ukuran, harga, nama: nameFor(sku) });
  }
  return [...out.values()];
}

let state = { list: build(snapshot.rows), live: false, at: snapshot.fetched_at };
let lastTry = 0;
let failed = false;
let inflight = null;

async function read() {
  const res = await fetch(CSV_URL, { redirect: 'follow', signal: AbortSignal.timeout(8000), headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const list = build(parseText(await res.text()));
  if (list.length < 50) throw new Error('isi tab Harga Offline tidak terbaca');
  return { list, live: true, at: new Date().toISOString() };
}

// -> { list: [{ sku, ukuran, harga, nama }], live, at, stale }
async function get(force = false) {
  const wait = failed ? RETRY_MS : TTL_MS;
  if (force || Date.now() - lastTry >= wait) {
    inflight = inflight || read()
      .then((s) => { state = s; failed = false; })
      .catch((e) => { failed = true; console.error('[harga offline]', e.message); })
      .finally(() => { lastTry = Date.now(); inflight = null; });
  }
  if (inflight) await inflight;
  return { ...state, stale: failed || !state.live, sheet_url: EDIT_URL };
}

module.exports = { get };
