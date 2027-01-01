// File invoice penjualan offline: PDF (pdfkit) dan Word (WordprocessingML) dengan tampilan yang sama.
// Data toko (nama, alamat, rekening) tidak ditulis di kode karena repo ini publik; diisi admin di menu Invoice & Sablon.
const fs = require('fs');
const path = require('path');

const ASSETS = path.join(__dirname, 'invoiceAssets');
const asset = (f) => fs.readFileSync(path.join(ASSETS, f));
const num = (n) => Math.round(Number(n) || 0).toLocaleString('id-ID');
const rp = (n) => 'Rp ' + num(n);
const noInvoice = (n) => 'INV-' + String(n).padStart(5, '0');

const C = { blue: '#1559D6', ink: '#10182B', muted: '#5B6579', line: '#DFE5EE', pale: '#F2F6FD', white: '#FFFFFF' };
const TAGLINE = 'SUPPLIER GOODIE BAG';
const SITUS = 'bagusbagus88.com';
// Logo sama dengan header bagusbagus88.com (kotak 40 x 40). Versi Word memakai invoiceAssets/logo.png.
const LOGO = {
  tile: 'M9 0h22a9 9 0 0 1 9 9v22a9 9 0 0 1-9 9H9a9 9 0 0 1-9-9V9a9 9 0 0 1 9-9Z',
  handle: 'M14 15.5V12a6 6 0 0 1 12 0v3.5',
  bb: 'M9.5 22h5.6c2.6 0 3.8 1.5 3.8 3.2 0 1.3-.7 2.2-1.8 2.6 1.4.4 2.4 1.5 2.4 3 0 2.1-1.5 3.2-4.1 3.2H9.5Zm3 2.3v2.5h2.2c.9 0 1.4-.6 1.4-1.3 0-.7-.4-1.2-1.4-1.2Zm0 4.7v2.7h2.5c1.1 0 1.6-.5 1.6-1.3 0-.8-.5-1.4-1.6-1.4Zm8-7h5.6c2.6 0 3.8 1.5 3.8 3.2 0 1.3-.7 2.2-1.8 2.6 1.4.4 2.4 1.5 2.4 3 0 2.1-1.5 3.2-4.1 3.2h-5.9Zm3 2.3v2.5h2.2c.9 0 1.4-.6 1.4-1.3 0-.7-.4-1.2-1.4-1.2Zm0 4.7v2.7h2.5c1.1 0 1.6-.5 1.6-1.3 0-.8-.5-1.4-1.6-1.4Z',
};

// [2, 1] -> "2 Sisi (2 + 1 Warna)"; [2, 2] -> "2 Sisi x 2 Warna"; [1] -> "1 Sisi x 1 Warna"
function sablonLabel(warna) {
  if (!warna.length) return '';
  return warna.every((w) => w === warna[0]) ? `${warna.length} Sisi x ${warna[0]} Warna` : `${warna.length} Sisi (${warna.join(' + ')} Warna)`;
}

// Satu barang yang disablon menjadi dua baris: tasnya, lalu sablonnya.
function lines(o) {
  const out = [];
  o.items.forEach((it) => {
    out.push({ judul: it.nama || it.sku || '-', sub: it.nama && it.sku ? it.sku : '', qty: it.qty, harga: it.harga });
    const cetak = it.warna.reduce((a, b) => a + b, 0);
    if (cetak) out.push({ judul: 'Sablon ' + sablonLabel(it.warna), sub: 'Untuk ' + (it.sku || it.nama), qty: it.qty, harga: cetak * o.tarif_sablon });
  });
  return out;
}

// Total akhir (setelah diskon dan ongkir) menentukan rekening yang dicetak: di bawah batas memakai
// rekening_kecil, mulai dari batas memakai rekening perusahaan. Kalau rekening_kecil kosong, semua memakai rekening perusahaan.
const BATAS_REKENING = 2000000;
const rekeningFor = (profil, total) => (Number(total) < BATAS_REKENING && profil.rekening_kecil) || profil.rekening || '';

// "BANK BCA : 123456789 a/n Nama" -> { bank, no, nama }. Tulisan yang polanya lain dicetak apa adanya.
function readRekening(s) {
  return String(s).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = /^([a-z][a-z .]*?)\s*[:-]?\s*(\d[\d .-]{4,}\d)\s*(?:a\s*[/.]\s*n\b\.?|atas nama\b)?\s*[:-]?\s*(.*)$/i.exec(l);
    return m ? { bank: m[1].trim(), no: m[2], nama: m[3].trim() } : { teks: l };
  });
}

const ANGKA = ['', 'satu', 'dua', 'tiga', 'empat', 'lima', 'enam', 'tujuh', 'delapan', 'sembilan', 'sepuluh', 'sebelas'];
function eja(n) {
  if (n < 12) return ANGKA[n];
  if (n < 20) return eja(n - 10) + ' belas';
  const bagi = (d, kata) => `${eja(Math.floor(n / d))} ${kata} ${eja(n % d)}`.trim();
  if (n < 100) return bagi(10, 'puluh');
  if (n < 200) return ('seratus ' + eja(n - 100)).trim();
  if (n < 1000) return bagi(100, 'ratus');
  if (n < 2000) return ('seribu ' + eja(n - 1000)).trim();
  if (n < 1e6) return bagi(1000, 'ribu');
  if (n < 1e9) return bagi(1e6, 'juta');
  if (n < 1e12) return bagi(1e9, 'miliar');
  return bagi(1e12, 'triliun');
}
function terbilang(v) {
  const s = eja(Math.round(Number(v) || 0)) || 'nol';
  return s[0].toUpperCase() + s.slice(1) + ' rupiah';
}

// Semua isi invoice, dipakai PDF dan Word.
function isi(o, profil) {
  const lunas = o.status === 'lunas';
  const persen = o.diskon_tipe === 'persen' ? ` (${String(Number(o.diskon_nilai)).replace('.', ',')}%)` : '';
  return {
    nomor: noInvoice(o.nomor),
    status: lunas ? { teks: 'LUNAS', warna: '#0B6B3F', latar: '#DFF5E9' } : { teks: 'BELUM LUNAS', warna: '#8A4B00', latar: '#FFF0D6' },
    toko: profil.nama || '',
    alamatToko: [...String(profil.alamat || '').split('•').map((s) => s.trim()).filter(Boolean), SITUS],
    penutup: profil.penutup || '',
    customer: o.customer || '-',
    kontak: [o.hp, o.alamat].filter(Boolean),
    info: [
      ['Tanggal', new Date(o.tanggal + 'T00:00:00Z').toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })],
      ['Metode bayar', o.metode || '-'],
      ...(o.sales ? [['Sales', o.sales]] : []),
    ],
    baris: lines(o).map((l) => ({ ...l, qty: num(l.qty), harga: rp(l.harga), jumlah: rp(l.harga * l.qty) })),
    hitungan: [
      ['Subtotal', rp(o.subtotal)],
      ...(o.diskon > 0 ? [['Diskon' + persen, '- ' + rp(o.diskon)]] : []),
      ...(o.ongkir > 0 ? [['Ongkir / biaya lain', rp(o.ongkir)]] : []),
    ],
    total: rp(o.total),
    terbilang: terbilang(o.total),
    bayar: lunas ? 'Dibayar ke' : 'Pembayaran ke',
    rekening: readRekening(rekeningFor(profil, o.total)),
  };
}

// Ukuran bersama (pt), kertas A4.
const X = 48, W = 499.3;
const KOLOM = [26, 213.3, 62, 94, 104]; // No, Produk, Qty, Harga satuan, Jumlah
const JUDUL = ['No', 'Produk', 'Qty', 'Harga satuan', 'Jumlah'];
const KIRI = 250, KANAN = 214, KANAN_X = X + W - KANAN;

// ---------- PDF ----------
class UnsupportedText extends Error {}

function buildPdf(o, profil) {
  const d = isi(o, profil);
  // Font PDF hanya dipakai untuk huruf Latin.
  if (/[^\u0000-ÿ–—‘’“”•…€]/.test(JSON.stringify(d))) {
    throw new UnsupportedText('PDF belum bisa menulis emoji atau huruf non-Latin (misalnya Mandarin). Pakai Download Word, atau ganti hurufnya dulu.');
  }
  const PDFDocument = require('pdfkit'); // lazy: cuma dibutuhkan waktu download
  const BAWAH = 772;
  const pdf = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true, info: { Title: `${d.nomor} ${o.customer}`.trim(), Author: d.toko } });
  pdf.registerFont('R', asset('PlusJakartaSans-Regular.ttf'));
  pdf.registerFont('B', asset('PlusJakartaSans-Bold.ttf'));
  const chunks = [];
  const done = new Promise((res, rej) => { pdf.on('data', (c) => chunks.push(c)); pdf.on('end', () => res(Buffer.concat(chunks))); pdf.on('error', rej); });

  const set = (s) => pdf.font(s.b ? 'B' : 'R').fontSize(s.sz || 9);
  const tinggi = (t, w, s = {}) => set(s).heightOfString(t, { width: w, lineGap: s.gap || 0 });
  // Menulis teks dan mengembalikan posisi y di bawahnya.
  function tulis(t, x, y, w, s = {}) {
    const h = tinggi(t, w, s);
    pdf.fillColor(s.c || C.ink).text(t, x, y, { width: w, align: s.al || 'left', lineGap: s.gap || 0, characterSpacing: s.sp || 0 });
    return y + h;
  }
  const garis = (y, c = C.line, w = 0.75) => pdf.moveTo(X, y).lineTo(X + W, y).lineWidth(w).stroke(c);

  // Kop
  pdf.save().translate(X, 44).scale(1.1);
  pdf.path(LOGO.tile).fill(C.blue);
  pdf.path(LOGO.handle).lineWidth(3).lineCap('round').stroke(C.white);
  pdf.path(LOGO.bb).fill(C.white, 'even-odd');
  pdf.restore();
  tulis(d.toko, X + 55, 46, 250, { b: 1, sz: 16 });
  tulis(TAGLINE, X + 55, 69, 250, { sz: 7.5, c: C.muted, sp: 0.9 });
  let kiri = 100;
  d.alamatToko.forEach((t) => { kiri = tulis(t, X, kiri, 290, { sz: 8, c: C.muted, gap: 1 }) + 1; });
  tulis('INVOICE', KANAN_X, 40, KANAN, { b: 1, sz: 26, al: 'right' });
  tulis(d.nomor, KANAN_X, 74, KANAN, { b: 1, sz: 11, c: C.blue, al: 'right' });
  const bw = set({ b: 1, sz: 7.5 }).widthOfString(d.status.teks) + 16;
  pdf.roundedRect(X + W - bw, 96, bw, 17, 4).fill(d.status.latar);
  tulis(d.status.teks, X + W - bw, 99.8, bw, { b: 1, sz: 7.5, c: d.status.warna, al: 'center' });

  let y = Math.max(kiri, 113) + 14;
  garis(y);
  y += 16;

  // Customer dan keterangan
  let a = tulis('Ditagihkan kepada', X, y, KIRI, { sz: 8, c: C.muted }) + 3;
  a = tulis(d.customer, X, a, KIRI, { b: 1, sz: 11.5 }) + 2;
  d.kontak.forEach((t) => { a = tulis(t, X, a, KIRI, { c: C.muted, gap: 1 }) + 1; });
  let b = y;
  d.info.forEach(([k, v]) => {
    tulis(k, KANAN_X, b, 80, { c: C.muted });
    b = Math.max(b + 12, tulis(v, KANAN_X + 84, b, KANAN - 84, { b: 1, al: 'right' })) + 5;
  });
  y = Math.max(a, b) + 18;

  // Tabel barang
  const xs = KOLOM.map((_, i) => X + KOLOM.slice(0, i).reduce((p, q) => p + q, 0));
  const sel = (i, t, yy, s) => tulis(t, xs[i] + 8, yy, KOLOM[i] - (i === 0 ? 8 : 16), { al: i > 1 ? 'right' : 'left', ...s });
  const kepala = () => {
    pdf.rect(X, y, W, 25).fill(C.blue);
    JUDUL.forEach((t, i) => sel(i, t, y + 7.3, { b: 1, sz: 8, c: C.white }));
    y += 25;
  };
  const muat = (h) => { if (y + h <= BAWAH) return false; pdf.addPage(); y = 48; return true; };
  kepala();
  d.baris.forEach((l, i) => {
    const w = KOLOM[1] - 16;
    const hJudul = tinggi(l.judul, w, { b: 1 });
    const h = 18 + hJudul + (l.sub ? 2 + tinggi(l.sub, w, { sz: 8 }) : 0);
    if (muat(h)) kepala();
    sel(0, String(i + 1), y + 9, { c: C.muted });
    sel(1, l.judul, y + 9, { b: 1 });
    if (l.sub) sel(1, l.sub, y + 11 + hJudul, { sz: 8, c: C.muted });
    sel(2, l.qty, y + 9); sel(3, l.harga, y + 9); sel(4, l.jumlah, y + 9, { b: 1 });
    y += h;
    garis(y);
  });

  // Rekening (kiri) dan total (kanan), selalu di halaman yang sama
  y += 18;
  const P = 14;
  const isiRek = (gambar) => {
    let t = y + P;
    const put = (s, st) => { t = gambar ? tulis(s, X + P, t, KIRI - P * 2, st) : t + tinggi(s, KIRI - P * 2, st); };
    put(d.bayar, { sz: 8, c: C.muted }); t += 4;
    d.rekening.forEach((r, i) => {
      if (i) t += 8;
      if (r.teks) { put(r.teks, { b: 1 }); return; }
      put(r.bank, { b: 1, sz: 9 }); t += 1;
      put(r.no, { b: 1, sz: 15, c: C.blue });
      if (r.nama) { t += 1; put('a/n ' + r.nama, { sz: 9 }); }
    });
    return t + P - y;
  };
  const hTerbilang = tinggi('Terbilang: ' + d.terbilang, W, { sz: 8 });
  const hTotal = d.hitungan.length * 19 + 6 + 34;
  muat(Math.max(isiRek(false), hTotal) + 14 + hTerbilang);
  const hRek = isiRek(false);
  pdf.roundedRect(X, y, KIRI, hRek, 6).fill(C.pale);
  isiRek(true);
  let t = y;
  d.hitungan.forEach(([k, v]) => {
    tulis(k, KANAN_X + 12, t + 3, 100, { c: C.muted });
    tulis(v, KANAN_X + 102, t + 3, KANAN - 114, { al: 'right' });
    t += 19;
  });
  t += 6;
  pdf.roundedRect(KANAN_X, t, KANAN, 34, 6).fill(C.blue);
  tulis('Total', KANAN_X + 12, t + 10.5, 60, { b: 1, sz: 10, c: C.white });
  tulis(d.total, KANAN_X + 62, t + 8, KANAN - 74, { b: 1, sz: 14, c: C.white, al: 'right' });
  y = Math.max(y + hRek, t + 34) + 14;
  tulis('Terbilang: ' + d.terbilang, X, y, W, { sz: 8, c: C.muted });

  // Kaki halaman
  const { count } = pdf.bufferedPageRange();
  for (let i = 0; i < count; i++) {
    pdf.switchToPage(i);
    garis(792);
    tulis(d.penutup, X, 801, W - 90, { sz: 7.5, c: C.muted });
    tulis(`Halaman ${i + 1} dari ${count}`, X + W - 80, 801, 80, { sz: 7.5, c: C.muted, al: 'right' });
  }
  pdf.end();
  return done;
}

// ---------- Word ----------
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const FONT = 'Plus Jakarta Sans';
const xml = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const hex = (c) => c.slice(1);
const dx = (pt) => Math.round(pt * 20);
const rPr = (s = {}) => `<w:rPr>${s.b ? '<w:b/><w:bCs/>' : ''}<w:color w:val="${hex(s.c || C.ink)}"/>${s.sp ? `<w:spacing w:val="${dx(s.sp)}"/>` : ''}<w:sz w:val="${Math.round((s.sz || 9) * 2)}"/><w:szCs w:val="${Math.round((s.sz || 9) * 2)}"/>${s.latar ? `<w:shd w:val="clear" w:color="auto" w:fill="${hex(s.latar)}"/>` : ''}</w:rPr>`;
const r = (t, s) => `<w:r>${rPr(s)}<w:t xml:space="preserve">${xml(t).split(/\r?\n/).join('</w:t><w:br/><w:t xml:space="preserve">')}</w:t></w:r>`;
const p = (runs, s = {}) => `<w:p><w:pPr>${s.keep ? '<w:keepNext/>' : ''}<w:spacing w:before="${dx(s.before || 0)}" w:after="${dx(s.after || 0)}"${s.line ? ` w:line="${dx(s.line)}" w:lineRule="exact"` : ''}/><w:jc w:val="${s.al || 'left'}"/></w:pPr>${runs}</w:p>`;
const jarak = (pt, keep) => p('', { line: pt, keep });
// mar: [atas, kanan, bawah, kiri]
const tc = (w, body, s = {}) => {
  const [mt, mr, mb, ml] = s.mar || [0, 0, 0, 0];
  return `<w:tc><w:tcPr><w:tcW w:w="${dx(w)}" w:type="dxa"/>${s.garis ? `<w:tcBorders><w:bottom w:val="single" w:sz="6" w:space="0" w:color="${hex(C.line)}"/></w:tcBorders>` : ''}${s.latar ? `<w:shd w:val="clear" w:color="auto" w:fill="${hex(s.latar)}"/>` : ''}<w:tcMar><w:top w:w="${dx(mt)}" w:type="dxa"/><w:left w:w="${dx(ml)}" w:type="dxa"/><w:bottom w:w="${dx(mb)}" w:type="dxa"/><w:right w:w="${dx(mr)}" w:type="dxa"/></w:tcMar><w:vAlign w:val="${s.va || 'top'}"/></w:tcPr>${body}</w:tc>`;
};
const tr = (cells, s = {}) => `<w:tr><w:trPr><w:cantSplit/>${s.h ? `<w:trHeight w:val="${dx(s.h)}" w:hRule="atLeast"/>` : ''}${s.kepala ? '<w:tblHeader/>' : ''}</w:trPr>${cells.join('')}</w:tr>`;
const tbl = (ws, rows) => `<w:tbl><w:tblPr><w:tblW w:w="${ws.reduce((a, w) => a + dx(w), 0)}" w:type="dxa"/><w:tblInd w:w="0" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${ws.map((w) => `<w:gridCol w:w="${dx(w)}"/>`).join('')}</w:tblGrid>${rows.join('')}</w:tbl>`;
const EMU = 12700;
const gambarLogo = (pt) => `<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${pt * EMU}" cy="${pt * EMU}"/><wp:docPr id="1" name="Logo" descr="Logo toko"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="logo.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId4"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${pt * EMU}" cy="${pt * EMU}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;

function documentXml(d) {
  const M = { c: C.muted };
  const kanan = { al: 'right' };
  const kop = tbl([55, W - 55 - KANAN, KANAN], [tr([
    tc(55, p(gambarLogo(44))),
    tc(W - 55 - KANAN, p(r(d.toko, { b: 1, sz: 16 }), { before: 2 }) + p(r(TAGLINE, { ...M, sz: 7.5, sp: 0.9 }), { before: 2 })),
    tc(KANAN, p(r('INVOICE', { b: 1, sz: 26 }), { ...kanan, line: 32 }) + p(r(d.nomor, { b: 1, sz: 11, c: C.blue }), kanan)),
  ])]);
  const bw = d.status.teks.length * 5 + 16;
  const alamat = tbl([W - 120, 120], [tr([
    tc(W - 120, d.alamatToko.map((t) => p(r(t, { ...M, sz: 8 }), { after: 1 })).join(''), { garis: 1, mar: [6, 0, 13, 0] }),
    tc(120, tbl([120 - bw, bw], [tr([tc(120 - bw, p('')), tc(bw, p(r(d.status.teks, { b: 1, sz: 7.5, c: d.status.warna }), { al: 'center' }), { latar: d.status.latar, va: 'center', mar: [3, 0, 3, 0] })])]) + p('', { line: 1 }), { garis: 1, mar: [6, 0, 13, 0] }),
  ])]);
  const info = tbl([W - KANAN, KANAN - 130, 130], d.info.map(([k, v], i) => tr([
    `${tc(W - KANAN, i ? p('') : p(r('Ditagihkan kepada', { ...M, sz: 8 }), { after: 2 }) + p(r(d.customer, { b: 1, sz: 11.5 }), { after: 2 }) + d.kontak.map((t) => p(r(t, M), { after: 1 })).join(''), { mar: [0, 35, 0, 0] })
      .replace('<w:tcMar>', `<w:vMerge${i ? '' : ' w:val="restart"'}/><w:tcMar>`)}`,
    tc(KANAN - 130, p(r(k, M), { after: 4 })),
    tc(130, p(r(v, { b: 1 }), { ...kanan, after: 4 })),
  ])));
  const mar = (i, v) => [v, 8, v, 8];
  const barang = tbl(KOLOM, [
    tr(JUDUL.map((t, i) => tc(KOLOM[i], p(r(t, { b: 1, sz: 8, c: C.white }), { al: i > 1 ? 'right' : 'left', keep: 1 }), { latar: C.blue, va: 'center', mar: i ? mar(i, 6) : [6, 0, 6, 8] })), { kepala: 1 }),
    ...d.baris.map((l, n) => tr([
      p(r(String(n + 1), M)),
      p(r(l.judul, { b: 1 })) + (l.sub ? p(r(l.sub, { ...M, sz: 8 }), { before: 1 }) : ''),
      p(r(l.qty), kanan), p(r(l.harga), kanan), p(r(l.jumlah, { b: 1 }), kanan),
    ].map((body, i) => tc(KOLOM[i], body, { garis: 1, mar: i ? mar(i, 8) : [8, 0, 8, 8] })))),
  ]);
  const K = { keep: 1 };
  const rek = d.rekening.map((x, i) => {
    const before = i ? 8 : 4;
    if (x.teks) return p(r(x.teks, { b: 1 }), { ...K, before });
    return p(r(x.bank, { b: 1 }), { ...K, before }) + p(r(x.no, { b: 1, sz: 15, c: C.blue }), K) + (x.nama ? p(r('a/n ' + x.nama), K) : '');
  }).join('');
  const L = 88;
  const total = tbl([L, KANAN - L], [
    ...d.hitungan.map(([k, v]) => tr([tc(L, p(r(k, M), K), { mar: [3, 0, 3, 12] }), tc(KANAN - L, p(r(v), { ...kanan, ...K }), { mar: [3, 12, 3, 0] })])),
    tr([tc(L, jarak(6, 1)), tc(KANAN - L, jarak(6, 1))]),
    tr([tc(L, p(r('Total', { b: 1, sz: 10, c: C.white }), K), { latar: C.blue, va: 'center', mar: [7, 0, 7, 12] }), tc(KANAN - L, p(r(d.total, { b: 1, sz: 14, c: C.white }), { ...kanan, ...K }), { latar: C.blue, va: 'center', mar: [7, 12, 7, 0] })]),
  ]);
  const sela = W - KIRI - KANAN;
  const bawah = tbl([KIRI, sela, KANAN], [tr([
    tc(KIRI, p(r(d.bayar, { ...M, sz: 8 }), { ...K, before: 12 }) + rek + jarak(12, 1), { latar: C.pale, mar: [0, 14, 0, 14] }),
    tc(sela, p('', K)),
    tc(KANAN, total + p('', { line: 1, keep: 1 })),
  ])]);
  return `${HEAD}<w:document ${NS}><w:body>${kop}${jarak(4)}${alamat}${jarak(16)}${info}${jarak(14)}${barang}${jarak(18, 1)}${bawah}${p(r('Terbilang: ' + d.terbilang, { ...M, sz: 8 }), { before: 12 })}<w:sectPr><w:footerReference w:type="default" r:id="rId3"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="880" w:right="960" w:bottom="1200" w:left="960" w:header="400" w:footer="560" w:gutter="0"/></w:sectPr></w:body></w:document>`;
}

function footerXml(d) {
  const s = { c: C.muted, sz: 7.5 };
  const field = (f) => `<w:r>${rPr(s)}<w:fldChar w:fldCharType="begin"/></w:r><w:r>${rPr(s)}<w:instrText xml:space="preserve"> ${f} </w:instrText></w:r><w:r>${rPr(s)}<w:fldChar w:fldCharType="separate"/></w:r>${r('1', s)}<w:r>${rPr(s)}<w:fldChar w:fldCharType="end"/></w:r>`;
  const atas = (c) => c.replace('<w:tcMar>', `<w:tcBorders><w:top w:val="single" w:sz="6" w:space="0" w:color="${hex(C.line)}"/></w:tcBorders><w:tcMar>`);
  return `${HEAD}<w:ftr ${NS}>${tbl([W - 90, 90], [tr([atas(tc(W - 90, p(r(d.penutup, s)), { mar: [7, 0, 0, 0] })), atas(tc(90, p(r('Halaman ', s) + field('PAGE') + r(' dari ', s) + field('NUMPAGES'), { al: 'right' }), { mar: [7, 0, 0, 0] }))])])}${p('', { line: 1 })}</w:ftr>`;
}

// Font ditanam di file supaya tampilannya sama di komputer yang tidak punya fontnya. Aturan Word:
// 32 byte pertama di-XOR dengan GUID yang dibaca terbalik (ECMA-376 bagian 4, 2.8.1).
function tanamFont(file, guid) {
  const key = Buffer.from(guid.replace(/-/g, ''), 'hex').reverse();
  const buf = Buffer.from(asset(file));
  for (let i = 0; i < 32; i++) buf[i] ^= key[i % 16];
  return buf;
}

async function buildDocx(o, profil) {
  const JSZip = require('jszip'); // lazy: cuma dibutuhkan waktu download
  const d = isi(o, profil);
  const OD = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const WM = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
  const rels = (list) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${OD}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
  const GUID = ['5B1F6A52-3C0E-4E0B-9A63-2D7C41F08A11', '8E27D4C9-61B5-4F3A-8D12-7A90C3E5B622'];
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="odttf" ContentType="application/vnd.openxmlformats-officedocument.obfuscatedFont"/>${[['document', 'document.main'], ['styles', 'styles'], ['settings', 'settings'], ['fontTable', 'fontTable'], ['footer1', 'footer']].map(([f, t]) => `<Override PartName="/word/${f}.xml" ContentType="${WM}.${t}+xml"/>`).join('')}</Types>`);
  zip.file('_rels/.rels', rels([['rId1', 'officeDocument', 'word/document.xml']]));
  zip.file('word/_rels/document.xml.rels', rels([['rId1', 'styles', 'styles.xml'], ['rId2', 'settings', 'settings.xml'], ['rId3', 'footer', 'footer1.xml'], ['rId4', 'image', 'media/logo.png'], ['rId5', 'fontTable', 'fontTable.xml']]));
  zip.file('word/document.xml', documentXml(d));
  zip.file('word/footer1.xml', footerXml(d));
  zip.file('word/styles.xml', `${HEAD}<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:cs="${FONT}"/><w:sz w:val="18"/><w:szCs w:val="18"/><w:lang w:val="id-ID"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`);
  zip.file('word/settings.xml', `${HEAD}<w:settings ${NS}><w:embedTrueTypeFonts/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`);
  zip.file('word/fontTable.xml', `${HEAD}<w:fonts ${NS}><w:font w:name="${FONT}"><w:altName w:val="Arial"/><w:charset w:val="00"/><w:family w:val="swiss"/><w:pitch w:val="variable"/><w:embedRegular r:id="rId1" w:fontKey="{${GUID[0]}}"/><w:embedBold r:id="rId2" w:fontKey="{${GUID[1]}}"/></w:font></w:fonts>`);
  zip.file('word/_rels/fontTable.xml.rels', rels([['rId1', 'font', 'fonts/font1.odttf'], ['rId2', 'font', 'fonts/font2.odttf']]));
  zip.file('word/fonts/font1.odttf', tanamFont('PlusJakartaSans-Regular.ttf', GUID[0]));
  zip.file('word/fonts/font2.odttf', tanamFont('PlusJakartaSans-Bold.ttf', GUID[1]));
  zip.file('word/media/logo.png', asset('logo.png'));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

module.exports = { buildDocx, buildPdf, rekeningFor, BATAS_REKENING, sablonLabel, noInvoice, UnsupportedText, readRekening, terbilang };
