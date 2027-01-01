// File invoice penjualan offline: Word (dari invoiceTemplate.docx) dan PDF dengan tampilan yang sama.
// Data toko (nama, alamat, rekening) tidak ditulis di kode karena repo ini publik; diisi admin di menu Invoice & Sablon.
const fs = require('fs');
const path = require('path');

const TEMPLATE = path.join(__dirname, 'invoiceTemplate.docx');
const rp = (n) => 'Rp ' + Math.round(Number(n) || 0).toLocaleString('en-US'); // format angka mengikuti template: Rp 2,197,000
const num = (n) => Number(n).toLocaleString('en-US');
const noInvoice = (n) => 'INV-' + String(n).padStart(5, '0');

// [2, 1] -> "2 Sisi (2 + 1 Warna)"; [2, 2] -> "2 Sisi x 2 Warna"; [1] -> "1 Sisi x 1 Warna"
function sablonLabel(warna) {
  if (!warna.length) return '';
  return warna.every((w) => w === warna[0]) ? `${warna.length} Sisi x ${warna[0]} Warna` : `${warna.length} Sisi (${warna.join(' + ')} Warna)`;
}

// Satu barang yang disablon menjadi dua baris, sama seperti di template: tasnya, lalu sablonnya.
function lines(o) {
  const out = [];
  o.items.forEach((it) => {
    out.push({ sku: it.sku || '-', nama: it.nama || '-', qty: it.qty, harga: it.harga });
    const cetak = it.warna.reduce((a, b) => a + b, 0);
    if (cetak) out.push({ sku: 'Sablon', nama: sablonLabel(it.warna) + (o.items.length > 1 ? `, ${it.sku || it.nama}` : ''), qty: it.qty, harga: cetak * o.tarif_sablon });
  });
  return out;
}

// Total akhir (setelah diskon dan ongkir) menentukan rekening yang dicetak: di bawah batas memakai
// rekening_kecil, mulai dari batas memakai rekening perusahaan. Kalau rekening_kecil kosong, semua memakai rekening perusahaan.
const BATAS_REKENING = 2000000;
const rekeningFor = (profil, total) => (Number(total) < BATAS_REKENING && profil.rekening_kecil) || profil.rekening || '';

function fields(o, profil) {
  return {
    NOMOR: noInvoice(o.nomor), TANGGAL: o.tanggal.split('-').reverse().join('/'),
    CUSTOMER: o.customer || '-', HP: o.hp || '-', ALAMAT: o.alamat || '-', SALES: o.sales || '-',
    METODE: o.metode || '-', STATUS: o.status === 'lunas' ? 'Lunas' : 'Belum Lunas',
    SUBTOTAL: rp(o.subtotal), DISKON_LABEL: o.diskon_tipe === 'persen' && o.diskon > 0 ? `Diskon (${Number(o.diskon_nilai)}%)` : 'Diskon',
    DISKON: o.diskon > 0 ? '- ' + rp(o.diskon) : rp(0), ONGKIR: rp(o.ongkir), TOTAL: rp(o.total),
    REKENING: 'Rekening Number\n' + (rekeningFor(profil, o.total) || '-'),
    TOKO: profil.nama || '', ALAMAT_TOKO: profil.alamat || '', PENUTUP: profil.penutup || '',
  };
}

const xml = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const run = (s) => xml(s).split(/\r?\n/).join('</w:t><w:br/><w:t xml:space="preserve">');
const fill = (tpl, data) => tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in data ? run(data[k]) : ''));

async function buildDocx(o, profil) {
  const JSZip = require('jszip'); // lazy: cuma dibutuhkan waktu download
  const zip = await JSZip.loadAsync(fs.readFileSync(TEMPLATE));
  const data = fields(o, profil);
  let doc = await zip.file('word/document.xml').async('string');
  const at = doc.indexOf('{{NO}}');
  const from = doc.lastIndexOf('<w:tr>', at);
  const to = doc.indexOf('</w:tr>', at) + '</w:tr>'.length;
  const row = doc.slice(from, to);
  const rows = lines(o).map((l, i) => fill(row, { NO: i + 1, SKU: l.sku, NAMA: l.nama, QTY: num(l.qty), HARGA: rp(l.harga), JUMLAH: rp(l.harga * l.qty) })).join('');
  doc = fill(doc.slice(0, from), data) + rows + fill(doc.slice(to), data);
  zip.file('word/document.xml', doc);
  for (const f of ['word/header1.xml', 'word/footer1.xml']) zip.file(f, fill(await zip.file(f).async('string'), data));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

class UnsupportedText extends Error {}

function buildPdf(o, profil) {
  const data = fields(o, profil);
  const rows = lines(o);
  // Font bawaan PDF hanya mengenal huruf Latin.
  const all = JSON.stringify([data, rows]);
  if (/[^\u0000-ÿ–—‘’“”•…€]/.test(all)) {
    throw new UnsupportedText('PDF belum bisa menulis emoji atau huruf non-Latin (misalnya Mandarin). Pakai Download Word, atau ganti hurufnya dulu.');
  }
  const PDFDocument = require('pdfkit');
  const X = 46.8, W = 518.4, BOTTOM = 720;
  const NAVY = '#1f4e79', PALE = '#eaf1fb', GRID = '#d9e2f3', GRAY = '#d9d9d9';
  const pdf = new PDFDocument({ size: 'LETTER', margin: 0, info: { Title: `${data.NOMOR} ${o.customer}`.trim() } });
  const chunks = [];
  const done = new Promise((res, rej) => { pdf.on('data', (c) => chunks.push(c)); pdf.on('end', () => res(Buffer.concat(chunks))); pdf.on('error', rej); });

  const font = (bold, size) => pdf.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
  // Satu baris tabel; tinggi mengikuti isi terpanjang.
  function rowOf(cells, y, minH, { pad = 6, line = GRID, lineW = 0.5 } = {}) {
    let h = minH;
    cells.forEach((c) => { font(c.bold, c.size || 8.5); h = Math.max(h, pdf.heightOfString(c.text, { width: c.w - pad * 2 }) + 11); });
    cells.forEach((c) => {
      if (c.fill) pdf.rect(c.x, y, c.w, h).fill(c.fill);
      if (line) pdf.rect(c.x, y, c.w, h).lineWidth(lineW).stroke(line);
      font(c.bold, c.size || 8.5).fillColor(c.color || '#000');
      const th = pdf.heightOfString(c.text, { width: c.w - pad * 2 });
      pdf.text(c.text, c.x + pad, y + (h - th) / 2 + 1, { width: c.w - pad * 2, align: c.align || 'left' });
    });
    return y + h;
  }
  function frame() {
    font(true, 18).fillColor(NAVY).text(data.TOKO, X, 38, { width: W, align: 'center' });
    font(false, 8).fillColor('#5a5a5a').text(data.ALAMAT_TOKO, X, pdf.y + 3, { width: W, align: 'center' });
    pdf.moveTo(X, 82).lineTo(X + W, 82).lineWidth(1).stroke(NAVY);
    font(false, 8).fillColor('#7a7a7a').text(data.PENUTUP, X, 746, { width: W, align: 'center', height: 20 });
  }
  frame();
  font(true, 17).fillColor(NAVY).text('INVOICE PENJUALAN', X, 98, { width: W, align: 'center' });

  let y = 132;
  const q = W / 4;
  [['No. Invoice', data.NOMOR, 'Tanggal', data.TANGGAL], ['Nama Customer', data.CUSTOMER, 'No. HP', data.HP], ['Alamat', data.ALAMAT, 'Sales / Kasir', data.SALES], ['Metode Bayar', data.METODE, 'Status', data.STATUS]]
    .forEach((r) => { y = rowOf(r.map((text, i) => ({ text, x: X + q * i, w: q, bold: i % 2 === 0, fill: i % 2 === 0 ? PALE : null })), y, 23); });

  y += 16;
  const cols = [30, 74, 162, 54, 92, 106.4];
  const xs = cols.map((_, i) => X + cols.slice(0, i).reduce((a, b) => a + b, 0));
  const head = () => { y = rowOf(['No.', 'SKU', 'Nama Produk / Pesanan', 'Qty', 'Harga Satuan', 'Jumlah'].map((text, i) => ({ text, x: xs[i], w: cols[i], bold: true, fill: NAVY, color: '#fff', align: 'center' })), y, 26, { line: NAVY }); };
  const room = (h) => { if (y + h <= BOTTOM) return false; pdf.addPage(); frame(); y = 98; return true; };
  head();
  rows.forEach((l, i) => {
    font(false, 8.5);
    if (room(Math.max(24, pdf.heightOfString(l.nama, { width: cols[2] - 12 }) + 11))) head();
    const vals = [String(i + 1), l.sku, l.nama, num(l.qty), rp(l.harga), rp(l.harga * l.qty)];
    y = rowOf(vals.map((text, k) => ({ text, x: xs[k], w: cols[k], align: k > 3 ? 'right' : 'center' })), y, 24, { line: GRAY });
  });

  y += 12;
  room(190);
  const half = W / 2;
  [['Subtotal', data.SUBTOTAL], [data.DISKON_LABEL, data.DISKON, true], ['Ongkir / Biaya Lain', data.ONGKIR]].forEach(([a, b, bold]) => {
    y = rowOf([{ text: a, x: X, w: half, align: 'right', size: 9 }, { text: b, x: X + half, w: half, align: 'right', size: 9, bold }], y, 20, { line: null });
  });
  y = rowOf([{ text: 'TOTAL', x: X, w: half }, { text: data.TOTAL, x: X + half, w: half }].map((c) => ({ ...c, bold: true, size: 10, align: 'right', fill: PALE })), y + 2, 26, { line: NAVY, lineW: 1 });
  rowOf([{ text: data.REKENING, x: X, w: half, bold: true, size: 9, fill: PALE }], y + 26, 36, { line: NAVY, lineW: 1 });
  pdf.end();
  return done;
}

module.exports = { buildDocx, buildPdf, rekeningFor, BATAS_REKENING, sablonLabel, noInvoice, UnsupportedText };
