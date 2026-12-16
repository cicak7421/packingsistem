// Perbarui salinan price list bawaan (api/_lib/priceSheetSnapshot.json) dari file sheet.
// Salinan ini cuma CADANGAN: dipakai kalau server belum bisa baca Google Sheet langsung.
// Cara: di Google Sheet "Price List AI" tab PRICE LIST -> File -> Download -> CSV (atau TSV), lalu
//   node scripts/update-price-snapshot.js "C:\path\Price List AI - PRICE LIST.csv"
const fs = require('fs');
const path = require('path');
const { parseText, buildPriceList } = require('../api/_lib/priceSheet');

const file = process.argv[2];
if (!file) { console.error('Pakai: node scripts/update-price-snapshot.js <file.csv|file.tsv>'); process.exit(1); }
const rows = parseText(fs.readFileSync(file, 'utf8'));
const list = buildPriceList(rows);
const n = Object.keys(list.normal).length;
if (n < 10) { console.error('Isi file gak kebaca sebagai price list (cuma ' + n + ' SKU).'); process.exit(1); }
const trimmed = rows.map((r) => { const c = r.slice(); while (c.length && String(c[c.length - 1]).trim() === '') c.pop(); return c; });
const out = path.join(__dirname, '..', 'api', '_lib', 'priceSheetSnapshot.json');
fs.writeFileSync(out, JSON.stringify({ fetched_at: new Date().toISOString(), rows: trimmed }) + '\n');
console.log(`Tersimpan ${out}: ${n} SKU, toko: ${list.storeNames.join(', ') || '-'}`);
