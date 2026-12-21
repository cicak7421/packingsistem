const express = require('express');
const multer = require('multer');
const XLSX = require('../xlsxLazy'); // lazy: lihat xlsxLazy.js
const supabase = require('../supabase');
const { requireAuth, requireRole } = require('../auth');
const { cleanSku, cleanResi } = require('../skuHelpers');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// Satu-satunya format yang didukung mulai sekarang: export "Export Order Package" dari
// Shopee Seller Center (satu file bisa berisi banyak toko/platform sekaligus, kolom toko
// & platform sudah ada langsung di file -- gak perlu input manual lagi). Kalau formatnya
// berubah lagi di kemudian hari, cukup sesuaikan mapping kolom di bawah ini.
const COLUMN_MAP = {
  no_pesanan: 'No. Pesanan',
  toko: 'Nama Toko',
  platform: 'Platform',
  opsi_pengiriman: 'Nama Logistik',
  no_resi: 'Nomor Resi',
  nama_pembeli: 'Nama',
  sku: 'SKU Platform',
  subtotal_pesanan: 'Total Jumlah Pesanan',
  harga_satuan: 'Harga Satuan', // format export baru: gak ada "Total Jumlah Pesanan", adanya harga per barang
  pelepasan_dana: 'Pelepasan Dana Platform', // dana yang dicairkan platform (setelah potongan) -> dasar Estimasi Penghasilan
  no_hp: 'No. CP 1',
  negara: 'Negara/Wilayah',
  provinsi: 'Provinsi',
  kota: 'Kota',
  kode_pos: 'Kode Pos',
  alamat: 'Alamat Lengkap 1',
  nama_penerima: 'Nama Panggilan Pembeli',
  jumlah: 'Jumlah Barang',
  waktu_pesanan_dibuat: 'Waktu Pemesanan',
};

// Peta normalisasi nama toko yang "aneh"/kode internal di file export ke nama toko asli
// + platform yang benar. Tambahin entry baru di sini kalau ada toko lain yang perlu
// di-normalisasi/di-benerin otomatis pas import (key HARUS huruf kecil).
const STORE_MAP = {
  'plsfmgshop': { toko: 'Bagusbag Jakarta', platform: 'tiktok' },
  'bagusbag.jakarta': { toko: 'Bagusbag Jakarta', platform: 'shopee' },
  // Username toko Shopee yang tercetak sebagai "Pengirim" di resi Advance Fulfilment.
  'bagusbagjakarta': { toko: 'Bagusbag Jakarta', platform: 'shopee' },
  'ceriabagindonesia': { toko: 'Ceria Bag Indonesia', platform: 'shopee' },
  'okeokebag': { toko: 'Oke Oke Bag', platform: 'shopee' },
  'cantikbagindonesia': { toko: 'Cantik bag Indonesia', platform: 'shopee' },
  'larisbagjakarta': { toko: 'Laris Bag Jakarta', platform: 'shopee' },
};

// Terapin normalisasi: kalau nama toko mentah dari file ketemu di STORE_MAP, dipakai
// nilai yang sudah dibenerin (toko + platform-nya sekalian, gak peduli apa kata file).
// Kalau gak ketemu, dipakai apa adanya dari file (platform di-lowercase biar konsisten).
function normalizeStore(rawToko, rawPlatform) {
  const key = String(rawToko || '').trim().toLowerCase();
  if (STORE_MAP[key]) return STORE_MAP[key];
  const toko = String(rawToko || '').trim();
  const platform = String(rawPlatform || '').trim().toLowerCase();
  return { toko: toko || null, platform: platform || null };
}

// Daftar provinsi Indonesia, dipakai buat deteksi otomatis provinsi dari teks alamat
// lengkap (fitur "Input Manual" -- CS cuma isi alamat lengkap, sisanya (kota/provinsi/
// kode pos) otomatis kesplit, gak perlu isi form terpisah-pisah). Diurutkan dari nama
// terpanjang ke terpendek biar "Kalimantan Timur" ke-match duluan sebelum "Kalimantan".
const INDONESIA_PROVINCES = [
  'Kepulauan Bangka Belitung', 'Kepulauan Riau', 'Daerah Istimewa Yogyakarta', 'DI Yogyakarta',
  'DKI Jakarta', 'Sulawesi Tenggara', 'Sulawesi Selatan', 'Sulawesi Tengah', 'Sulawesi Utara',
  'Sulawesi Barat', 'Kalimantan Selatan', 'Kalimantan Tengah', 'Kalimantan Timur',
  'Kalimantan Barat', 'Kalimantan Utara', 'Nusa Tenggara Timur', 'Nusa Tenggara Barat',
  'Papua Barat Daya', 'Papua Pegunungan', 'Papua Selatan', 'Papua Tengah', 'Papua Barat',
  'Sumatera Selatan', 'Sumatera Utara', 'Sumatera Barat', 'Jawa Tengah', 'Jawa Timur',
  'Jawa Barat', 'Bangka Belitung', 'Bengkulu', 'Lampung', 'Banten', 'Jambi', 'Aceh', 'Riau',
  'Bali', 'Gorontalo', 'Maluku Utara', 'Maluku', 'Papua', 'Yogyakarta',
];

// Split alamat lengkap (satu baris teks bebas dari CS) jadi negara/provinsi/kota/kode pos
// secara otomatis, biar CS gak perlu isi 4 kolom terpisah pas Input Manual:
// - Kode pos: ambil angka 5 digit TERAKHIR yang berdiri sendiri di teks (biasanya di ujung alamat).
// - Provinsi: dicocokkan ke daftar 38 provinsi Indonesia (INDONESIA_PROVINCES di atas).
// - Kota: cari pola "Kota <nama>" / "Kabupaten <nama>" / "Kab. <nama>" di teks.
// - Negara: default "Indonesia" (sistem ini buat pengiriman domestik).
// Ini heuristik berbasis pola teks, bukan geocoding penuh -- kalau alamatnya gak nyebut
// pola-pola di atas secara eksplisit, field terkait tetap dikosongin (bukan error, karena
// semua kolom ini opsional) dan bisa dibenerin manual belakangan kalau perlu.
function parseAlamatLengkap(alamatRaw) {
  const text = String(alamatRaw || '').trim();
  if (!text) return { negara: '', provinsi: '', kota: '', kode_pos: '' };

  const kodePosMatches = text.match(/\b\d{5}\b/g);
  const kodePos = kodePosMatches ? kodePosMatches[kodePosMatches.length - 1] : '';

  let provinsi = '';
  const lower = text.toLowerCase();
  for (const p of INDONESIA_PROVINCES) {
    if (lower.includes(p.toLowerCase())) { provinsi = p; break; }
  }

  let kota = '';
  const kotaMatch = text.match(/\b(Kota|Kabupaten|Kab\.)\s+([A-Za-z.]+(?:\s+[A-Za-z.]+)?)/i);
  if (kotaMatch) {
    const prefix = /^kab/i.test(kotaMatch[1]) ? 'Kabupaten' : 'Kota';
    kota = `${prefix} ${kotaMatch[2].trim()}`;
  }

  return { negara: 'Indonesia', provinsi, kota, kode_pos: kodePos };
}

// Kalau satu pesanan punya lebih dari satu SKU, Excel-nya nampilin baris pertama isi
// lengkap lalu baris-baris berikutnya cuma isi SKU Platform + Jumlah Barang -- kolom
// lainnya (No. Pesanan, Toko, alamat, dst) kelihatan kosong tapi sebenarnya "merged cell"
// yang nyambung ke baris pertama grupnya. SheetJS nyimpen info merge ini di
// sheet['!merges']; kita "unmerge" manual dengan nyalin nilai sel kiri-atas ke semua sel
// lain dalam rentang merge-nya, SEBELUM di-convert ke JSON. Ini lebih akurat dibanding
// nebak "isi kosong = lanjutan baris atasnya", karena pakai info merge asli dari Excel-nya.
function expandMergedCells(sheet) {
  const merges = sheet['!merges'] || [];
  for (const range of merges) {
    const topLeftAddr = XLSX.utils.encode_cell({ r: range.s.r, c: range.s.c });
    const topLeftCell = sheet[topLeftAddr];
    if (!topLeftCell) continue;
    for (let r = range.s.r; r <= range.e.r; r++) {
      for (let c = range.s.c; c <= range.e.c; c++) {
        if (r === range.s.r && c === range.s.c) continue;
        const addr = XLSX.utils.encode_cell({ r, c });
        sheet[addr] = { ...topLeftCell };
      }
    }
  }
}

// Cari sheet yang punya kolom "No. Pesanan" (setelah cell yang di-merge di-"unmerge" dulu).
function findOrderRows(workbook) {
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    expandMergedCells(sheet);
    const json = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    if (json.length > 0 && COLUMN_MAP.no_pesanan in json[0]) {
      return json;
    }
  }
  return null;
}

// "Waktu Pemesanan" di file formatnya "DD-MM-YYYY HH:mm:ss" (contoh: "07-08-2026 16:46:47"),
// dalam waktu Indonesia bagian Barat (WIB / UTC+7). Diparse manual (bukan `new Date(str)`)
// karena kalau diserahkan ke parser bawaan JS, DD-MM-YYYY gampang kebaca salah jadi
// MM-DD-YYYY (format Amerika). Dipakai buat kolom `waktu_pesanan_at` (timestamptz asli),
// supaya bisa diurutkan dengan benar -- teks aslinya tetap disimpan apa adanya di
// `waktu_pesanan_dibuat` buat ditampilkan ke user.
function parseWaktuPemesanan(raw) {
  const str = String(raw || '').trim();
  const m = str.match(/^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  const [, dd, mm, yyyy, hh, min, ss] = m;
  const utcMs = Date.UTC(+yyyy, +mm - 1, +dd, +hh, +min, +ss) - 7 * 60 * 60 * 1000; // WIB -> UTC
  const date = new Date(utcMs);
  return isNaN(date.getTime()) ? null : date.toISOString();
}

// Format export baru gak punya kolom "Total Jumlah Pesanan", cuma "Harga Satuan" per baris SKU.
// Total pesanan = jumlah dari (Harga Satuan x Jumlah Barang) di tiap baris SKU. Angka dari Excel bisa
// berupa "116244.00" / 116244 / "116.244" -- yang gak bisa dibaca dianggap 0 (hasil 0 -> dikosongkan).
function parseHargaAngka(raw) {
  let t = String(raw ?? '').trim().replace(/^rp\.?\s*/i, '').replace(/\s+/g, '');
  if (!t) return 0;
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, '');
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Batch upsert biar gak kena limit ukuran request Supabase kalau file-nya gede
const BATCH_SIZE = 500;

// Field-field yang boleh "dipertahankan" dari data lama di database kalau file yang lagi
// diimpor kebetulan gak bawa info itu (kolomnya kosong) buat No. Pesanan yang SAMA.
// Ini penting karena `upsert` normalnya nimpa SELURUH kolom apa adanya -- jadi kalau ada
// pesanan yang sebelumnya sudah lengkap (Toko, No. Resi, SKU, Jumlah, dst dari file
// "Export Order Package" yang lengkap), lalu No. Pesanan yang sama nongol lagi di file lain
// yang formatnya beda/gak selengkap itu (misal file rekap resi doang, atau baris yang
// kolomnya kebetulan kosong di sumbernya), field-field itu bisa KETIMPA jadi kosong tanpa
// sengaja walau sebenarnya data lamanya sudah benar. Field yang TIDAK masuk daftar ini
// (imported_by, waktu_pesanan_at) sengaja dibiarkan nimpa seperti biasa karena itu memang
// harus selalu reflect aktor/waktu import yang paling baru.
const MERGE_KEEP_OLD_IF_BLANK_FIELDS = [
  'toko', 'platform', 'opsi_pengiriman', 'no_resi', 'nama_pembeli', 'sku',
  'subtotal_pesanan', 'pelepasan_dana', 'no_hp', 'negara', 'provinsi', 'kota', 'kode_pos',
  'alamat', 'nama_penerima', 'jumlah', 'waktu_pesanan_dibuat',
  // affiliate_name/affiliate_motif/affiliate_ongkir ikut aturan yang sama: kalau CS cuma
  // mau benerin field lain (misal No. Resi doang) lewat Input Manual dan gak nyentuh bagian
  // affiliate, data affiliate yang sudah ada sebelumnya gak boleh ke-blank-in. Buat
  // affiliate_ongkir, "kosong" artinya null (bukan string ""), soalnya angka 0 itu valid
  // (misal ongkirnya beneran gratis) -- lihat isBlankValue().
  'affiliate_name', 'affiliate_motif', 'affiliate_ongkir',
];

// "jumlah" itu total barang -- kalau nilainya "0" itu sama aja gak ada info (gak masuk akal
// ada pesanan isi 0 barang), jadi diperlakukan sebagai kosong juga, bukan cuma string kosong.
function isBlankValue(field, value) {
  if (field === 'affiliate_ongkir') return value === null || value === undefined; // 0 itu valid, bukan "kosong"
  const str = String(value ?? '').trim();
  if (field === 'jumlah') return str === '' || str === '0';
  return str === '';
}

// Gabungkan baris baru (dari file yang lagi diimpor) dengan baris lama di database (kalau
// No. Pesanan-nya sudah ada) -- field yang kosong di baris baru dipertahankan dari baris
// lama, field yang ada isinya di baris baru tetap dipakai (baris baru selalu menang kalau
// beneran bawa data). Lihat komentar MERGE_KEEP_OLD_IF_BLANK_FIELDS di atas buat alasannya.
//
// CATATAN: bypass otomatis buat kurir instant/sameday (lihat isInstantCourier() di
// courierTracking.js) SENGAJA TIDAK diterapkan di sini (saat import/Input Manual) --
// pesanan instant/sameday tetap masuk sebagai "belum_packing" seperti pesanan lain, dan
// baru di-bypass ke "sudah_packing" + "sudah dikirim" pas beneran discan tim packing (lihat
// api/_lib/routes/packing.js). Ini biar flow-nya konsisten: import cuma nyatet pesanan
// masuk, packing yang nentuin kapan pesanan dianggap sudah diproses -- bukan langsung
// "lompat" ke sudah dikirim dari import.
function mergeWithExisting(newRow, existingRow) {
  const merged = { ...newRow };

  // status_packing itu status internal sistem, BUKAN field yang datang dari file
  // export/form Input Manual -- baris dari buildRowsFromFile()/route manual gak pernah
  // nyetel field ini kecuali kena instant courier bypass. Kalau dibiarkan gak disetel sama
  // sekali di sini, WAJIB disetel eksplisit: kalau pesanannya sudah ada, pertahankan status
  // lama; kalau pesanan baru, pakai default 'belum_packing'. Ini PENTING buat proses import
  // file yang upsert banyak baris sekaligus dalam satu batch -- kalau ada baris lain di batch
  // yang SUDAH punya key `status_packing` (misal kena instant courier bypass) sementara baris
  // ini nggak punya key itu sama sekali, Supabase/PostgREST bakal nyetel NULL eksplisit buat
  // baris yang gak punya key ini, ngelewatin default kolom di database & bikin error
  // "null value in column status_packing violates not-null constraint".
  if (merged.status_packing === undefined) {
    merged.status_packing = existingRow ? existingRow.status_packing : 'belum_packing';
  }

  if (!existingRow) return merged;
  for (const field of MERGE_KEEP_OLD_IF_BLANK_FIELDS) {
    if (isBlankValue(field, merged[field]) && !isBlankValue(field, existingRow[field])) {
      merged[field] = existingRow[field];
    }
  }
  // waktu_pesanan_at (timestamptz asli, dipakai buat urutan) ngikut waktu_pesanan_dibuat --
  // kalau teksnya dipertahankan dari data lama di atas, timestamp-nya juga harus ikut data
  // lama (bukan malah jadi null padahal teksnya ada), biar tetap konsisten & bisa diurutkan.
  if (merged.waktu_pesanan_dibuat === existingRow.waktu_pesanan_dibuat && !merged.waktu_pesanan_at && existingRow.waktu_pesanan_at) {
    merged.waktu_pesanan_at = existingRow.waktu_pesanan_at;
  }
  return merged;
}

// Satu pesanan (dikelompokkan per No. Pesanan) bisa punya beberapa baris SKU -- digabung
// jadi satu baris `orders` di database, dengan SKU + jumlahnya masing-masing digabung
// dalam satu kolom `sku` (contoh: "SP30S x20, SP74 x3, SP35L x2"), dan `jumlah` diisi
// total keseluruhan barang di pesanan itu.
function buildRowsFromFile(rows, opts) {
  const groups = new Map(); // no_pesanan -> { field-field pesanan, skuLines: [], jumlahTotal }
  let skippedTanpaNoPesanan = 0;

  for (const item of rows) {
    const noPesanan = String(item[COLUMN_MAP.no_pesanan] || '').trim();
    if (!noPesanan) {
      skippedTanpaNoPesanan++;
      continue;
    }

    const sku = cleanSku(item[COLUMN_MAP.sku]);
    const jumlahBaris = parseInt(String(item[COLUMN_MAP.jumlah] || '0').trim(), 10) || 0;

    if (!groups.has(noPesanan)) {
      groups.set(noPesanan, {
        toko: String(item[COLUMN_MAP.toko] || '').trim(),
        platform: String(item[COLUMN_MAP.platform] || '').trim(),
        opsi_pengiriman: String(item[COLUMN_MAP.opsi_pengiriman] || '').trim(),
        no_resi: cleanResi(item[COLUMN_MAP.no_resi]),
        nama_pembeli: String(item[COLUMN_MAP.nama_pembeli] || '').trim(),
        subtotal_pesanan: String(item[COLUMN_MAP.subtotal_pesanan] || '').trim(),
        pelepasan_dana: String(item[COLUMN_MAP.pelepasan_dana] || '').trim(),
        no_hp: String(item[COLUMN_MAP.no_hp] || '').trim(),
        negara: String(item[COLUMN_MAP.negara] || '').trim(),
        provinsi: String(item[COLUMN_MAP.provinsi] || '').trim(),
        kota: String(item[COLUMN_MAP.kota] || '').trim(),
        kode_pos: String(item[COLUMN_MAP.kode_pos] || '').trim(),
        alamat: String(item[COLUMN_MAP.alamat] || '').trim(),
        nama_penerima: String(item[COLUMN_MAP.nama_penerima] || '').trim(),
        waktu_pesanan_dibuat: String(item[COLUMN_MAP.waktu_pesanan_dibuat] || '').trim(),
        skuLines: [],
        jumlahTotal: 0,
        hargaTotal: 0,
      });
    }
    const g = groups.get(noPesanan);
    g.hargaTotal += parseHargaAngka(item[COLUMN_MAP.harga_satuan]) * jumlahBaris;
    if (sku) g.skuLines.push(jumlahBaris ? `${sku} x${jumlahBaris}` : sku);
    g.jumlahTotal += jumlahBaris;
  }

  const toUpsert = [];
  for (const [noPesanan, g] of groups.entries()) {
    const store = normalizeStore(g.toko, g.platform);
    toUpsert.push({
      no_pesanan: noPesanan,
      toko: store.toko || null,
      platform: store.platform || null,
      opsi_pengiriman: g.opsi_pengiriman,
      no_resi: g.no_resi,
      nama_pembeli: g.nama_pembeli,
      sku: g.skuLines.join(', '),
      // Pakai "Total Jumlah Pesanan" kalau ada di file; kalau gak ada (format baru), hitung dari Harga Satuan x Jumlah.
      subtotal_pesanan: g.subtotal_pesanan || (g.hargaTotal > 0 ? String(Math.round(g.hargaTotal * 100) / 100) : ''),
      pelepasan_dana: g.pelepasan_dana,
      no_hp: g.no_hp,
      negara: g.negara,
      provinsi: g.provinsi,
      kota: g.kota,
      kode_pos: g.kode_pos,
      alamat: g.alamat,
      nama_penerima: g.nama_penerima,
      jumlah: String(g.jumlahTotal),
      waktu_pesanan_dibuat: g.waktu_pesanan_dibuat,
      waktu_pesanan_at: parseWaktuPemesanan(g.waktu_pesanan_dibuat),
      imported_by: opts.userId,
    });
  }

  return { toUpsert, skipped: skippedTanpaNoPesanan, totalPesananUnik: toUpsert.length };
}

// Pesanan dianggap "udah diproses" (gak boleh ketiban update dari import lagi) kalau
// sudah packing ATAU status resinya udah dikirim/diterima. Dipakai buat nolak duplikat yang
// beresiko: kalau tim udah packing/kirim berdasarkan data lama, terus ada file lain nyusul
// bawa No. Pesanan yang sama dengan data beda (alamat/SKU/dll ketuker atau kekoreksi di
// marketplace setelahnya), re-import BISA nimpa data yang udah dipakai buat packing fisik --
// gak nyambung lagi sama paket yang sudah beneran dikemas/dikirim. Pesanan yang masih
// Belum Packing tetap boleh diupdate seperti biasa (itu justru gunanya merge/upsert -- benerin
// No. Resi dkk yang nyusul sebelum sempat diproses).
function isAlreadyProcessed(existingRow) {
  if (!existingRow) return false;
  if (existingRow.status_packing === 'sudah_packing') return true;
  if (existingRow.status_resi === 'dikirim' || existingRow.status_resi === 'diterima') return true;
  return false;
}

// Simpan daftar baris pesanan ke tabel `orders` (dipakai bareng oleh import file Excel dan
// import PDF Advance Fulfilment, biar aturan duplikat/merge/penolakan-nya SELALU sama).
// Isinya persis alur yang dulu ada langsung di route POST '/':
//
// Ambil data LENGKAP (bukan cuma No. Pesanan) buat pesanan yang sudah ada di database
// sebelum di-upsert -- dipakai buat dua hal: (1) tau berapa yang beneran baru vs duplikat
// (udah pernah diimport sebelumnya) buat laporan hasil import, dan (2) "mempertahankan"
// field yang kosong di data yang lagi diimpor lewat mergeWithExisting() (lihat komentar di
// atas MERGE_KEEP_OLD_IF_BLANK_FIELDS), biar re-import dari sumber yang gak selengkap
// sebelumnya gak menghapus data yang sudah lengkap.
//
// `finalizeRow` (opsional) dipanggil untuk tiap baris SETELAH di-merge dengan data lama,
// buat nyetel nilai bawaan yang cuma boleh dipakai kalau datanya memang masih kosong
// (misal harga "-" atau waktu pesanan default).
//
// Hasil: { error, stage } kalau gagal ('check' = gagal baca data lama, 'save' = gagal
// upsert, `inserted` = berapa yang sempat tersimpan), atau { inserted, baru, duplikat,
// ditolak } kalau berhasil.
//
// `opts.timpa` (true cuma buat import Excel oleh ADMIN): pesanan yang sudah packing/dikirim TIDAK
// ditolak lagi, datanya (SKU, jumlah, harga, alamat, dst) ditimpa dengan isi file. Status
// packing/resi, packed_by, packed_at, dikirim_at, imported_at tetap utuh (gak ada di baris upsert).
// Sel yang kosong di file tetap mempertahankan data lama (lihat mergeWithExisting) biar gak hilang
// gara-gara kolom kosong. Pesanan yang sudah diproses & SKU/jumlahnya berubah dicatat di
// `diubahSudahDiproses`, karena stok sudah terpotong pakai SKU lama pas di-scan packing.
async function persistOrders(toUpsert, finalizeRow, opts = {}) {
  const timpa = !!opts.timpa;
  const totalPesananUnik = toUpsert.length;
  const allNoPesanan = toUpsert.map((o) => o.no_pesanan);
  const existingByNoPesanan = new Map();
  for (let i = 0; i < allNoPesanan.length; i += BATCH_SIZE) {
    const chunk = allNoPesanan.slice(i, i + BATCH_SIZE);
    const { data: existingRows, error: checkError } = await supabase
      .from('orders')
      .select('*')
      .in('no_pesanan', chunk);
    if (checkError) {
      console.error(checkError);
      return { stage: 'check', error: 'Gagal mengecek pesanan yang sudah ada: ' + checkError.message };
    }
    for (const row of existingRows) existingByNoPesanan.set(row.no_pesanan, row);
  }
  const duplikat = allNoPesanan.filter((no) => existingByNoPesanan.has(no)).length;
  const baru = totalPesananUnik - duplikat;

  // Pisahin baris yang boleh diupsert vs yang ditolak karena pesanannya udah diproses
  // (sudah packing/dikirim/diterima) -- lihat isAlreadyProcessed() di atas. Yang ditolak
  // SAMA SEKALI gak disentuh (data lama di database dibiarkan apa adanya), bukan cuma
  // dilewatin sebagian field-nya kayak mergeWithExisting() buat yang masih belum diproses.
  const ditolakSudahDiproses = [];
  const diubahSudahDiproses = [];
  const toUpsertFiltered = toUpsert.filter((row) => {
    const existingRow = existingByNoPesanan.get(row.no_pesanan);
    if (timpa) {
      if (isAlreadyProcessed(existingRow)
        && (String(row.sku || '') !== String(existingRow.sku || '') || String(row.jumlah || '') !== String(existingRow.jumlah || ''))
        && String(row.sku || '').trim() !== '') {
        diubahSudahDiproses.push(row.no_pesanan);
      }
      return true;
    }
    if (isAlreadyProcessed(existingRow)) {
      ditolakSudahDiproses.push(row.no_pesanan);
      return false;
    }
    return true;
  });

  const mergedToUpsert = toUpsertFiltered.map((row) => {
    const existingRow = existingByNoPesanan.get(row.no_pesanan);
    const merged = mergeWithExisting(row, existingRow);
    return finalizeRow ? finalizeRow(merged) : merged;
  });

  let inserted = 0;
  for (let i = 0; i < mergedToUpsert.length; i += BATCH_SIZE) {
    const batch = mergedToUpsert.slice(i, i + BATCH_SIZE);
    const { error } = await supabase.from('orders').upsert(batch, { onConflict: 'no_pesanan' });
    if (error) {
      console.error(error);
      return { stage: 'save', error: 'Gagal menyimpan sebagian data ke database: ' + error.message, inserted };
    }
    inserted += batch.length;
  }

  return { inserted, baru, duplikat, ditolak: ditolakSudahDiproses, diubahSudahDiproses };
}

// Satu baris log per import (kelihatan di hPanel > Log runtime) supaya kalau ada yang bilang
// "import gagal", bisa dicek apa yang sebenarnya terjadi di server. Tanpa data pembeli.
function logImport(req, startedAt, info) {
  const f = req.file || {};
  console.log('[import] ' + JSON.stringify({
    user: req.user && req.user.username,
    file: String(f.originalname || '').slice(0, 80),
    kb: f.size ? Math.round(f.size / 1024) : 0,
    ms: Date.now() - startedAt,
    ...info,
  }));
}

router.post('/', requireAuth, requireRole('admin', 'cs'), upload.single('file'), async (req, res) => {
  const startedAt = Date.now();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    const b = body || {};
    logImport(req, startedAt, b.error
      ? { status: res.statusCode, error: String(b.error).slice(0, 160) }
      : { status: res.statusCode, rows: b.total_rows, unik: b.total_pesanan_unik, baru: b.pesanan_baru, duplikat: b.pesanan_duplikat, ditolak: b.ditolak_sudah_diproses, timpa: b.timpa });
    return origJson(body);
  };
  if (!req.file) return res.status(400).json({ error: 'File tidak ditemukan' });

  // Mode "timpa" (overwrite pesanan lama, termasuk yang sudah packing/dikirim) KHUSUS admin --
  // dicek di server, bukan cuma disembunyiin di tampilan.
  const timpa = req.body && (req.body.timpa === '1' || req.body.timpa === 'true');
  if (timpa && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Import timpa data hanya bisa dilakukan admin.' });
  }

  let workbook;
  try {
    workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
  } catch (e) {
    return res.status(400).json({ error: 'File tidak bisa dibaca. Pakai file .xlsx atau .xlsm hasil "Export Order Package".' });
  }

  const rows = findOrderRows(workbook);
  if (!rows) {
    return res.status(400).json({
      error: 'Format file tidak dikenali. Pakai file hasil "Export Order Package" yang punya kolom "No. Pesanan".',
    });
  }

  const { toUpsert, skipped, totalPesananUnik } = buildRowsFromFile(rows, { userId: req.user.id });

  const result = await persistOrders(toUpsert, undefined, { timpa });
  if (result.error) {
    const body = { error: result.error };
    if (result.stage === 'save') {
      body.inserted = result.inserted;
      body.skipped_baris_tanpa_no_pesanan = skipped;
    }
    return res.status(500).json(body);
  }

  res.json({
    ok: true,
    total_rows: rows.length,
    inserted: result.inserted,
    total_pesanan_unik: totalPesananUnik,
    pesanan_baru: result.baru,
    pesanan_duplikat: result.duplikat,
    skipped_baris_tanpa_no_pesanan: skipped,
    ditolak_sudah_diproses: result.ditolak.length,
    ditolak_sudah_diproses_list: result.ditolak.slice(0, 50),
    timpa,
    ditimpa_sudah_diproses_berubah: result.diubahSudahDiproses.length,
    ditimpa_sudah_diproses_berubah_list: result.diubahSudahDiproses.slice(0, 50),
  });
});

// ---------- Import Advance Fulfilment (PDF batch resi) ----------
// PDF-nya dibaca di BROWSER (js/afParser.js + pdf.js), bukan di sini -- Vercel membatasi body
// request ~4,5MB, sementara satu halaman resi ~55KB, jadi batch 100+ resi gak akan muat kalau
// PDF-nya di-upload. Browser cuma ngirim hasil bacaannya (JSON kecil):
//   { orders: [{ no_pesanan, no_resi, pengirim, penerima, alamat, opsi_pengiriman,
//                items: [{ sku, qty }] }] }
// Di sini datanya divalidasi ulang (jangan percaya klien begitu aja), dirapikan ke kolom
// `orders`, lalu disimpan lewat persistOrders() yang sama dengan import Excel.
//
// Pemetaan field resi -> kolom orders:
//   Pengirim            -> toko (platform selalu "shopee": Advance Fulfilment program Shopee)
//   Penerima            -> nama_penerima + nama_pembeli (di resi AF, penerimanya hub/RDC Shopee)
//   Alamat penerima     -> alamat (+ kota/provinsi/kode pos otomatis lewat parseAlamatLengkap)
//   SKU + Qty           -> sku ("PKT50-SP35M x1") + jumlah (total qty)
//   Harga               -> TIDAK ada di resi, diisi "-" (kalau pesanan itu sudah punya harga dari
//                          import Excel sebelumnya, harga lama dipertahankan)
//   Waktu pesanan       -> TIDAK ada di resi, dipakai waktu import (sama seperti Input Manual)
const MAX_AF_ORDERS = 2000;
const AF_CODE_RE = /^[A-Za-z0-9]{6,40}$/;
const AF_PRICE_PLACEHOLDER = '-';

function buildAdvanceFulfilmentRow(o, userId) {
  if (!o || typeof o !== 'object') return { error: 'Data pesanan tidak valid' };
  const noPesanan = cleanSku(o.no_pesanan);
  const noResi = cleanResi(o.no_resi);
  const label = noPesanan || noResi || '(tanpa nomor)';
  if (!AF_CODE_RE.test(noPesanan)) return { label, error: 'No. Pesanan kosong atau formatnya tidak valid' };
  if (!AF_CODE_RE.test(noResi)) return { label, error: 'No. Resi kosong atau formatnya tidak valid' };

  const rawItems = Array.isArray(o.items) ? o.items.map((it) => ({ sku: it && it.sku, qty: it && it.qty })) : [];
  const itemsResult = normalizeManualItems(rawItems);
  if (itemsResult.error) return { label, error: itemsResult.error };
  if (itemsResult.items.length === 0) return { label, error: 'SKU kosong' };

  const pengirim = String(o.pengirim || '').trim().slice(0, 200);
  const penerima = String(o.penerima || '').trim().slice(0, 200);
  const alamat = String(o.alamat || '').trim().slice(0, 1000);
  const store = normalizeStore(pengirim, 'shopee');
  const parsedAddress = parseAlamatLengkap(alamat);

  return {
    label,
    row: {
      no_pesanan: noPesanan,
      toko: store.toko || null,
      platform: 'shopee',
      opsi_pengiriman: String(o.opsi_pengiriman || '').trim().slice(0, 60),
      no_resi: noResi,
      nama_pembeli: penerima,
      sku: itemsResult.items.map((i) => `${i.sku} x${i.qty}`).join(', '),
      subtotal_pesanan: '', // diisi "-" di finalizeAdvanceFulfilmentRow kalau memang masih kosong
      no_hp: '', // nomor di resi itu nomor pengirim, bukan pembeli -- jangan dicampur
      negara: parsedAddress.negara,
      provinsi: parsedAddress.provinsi,
      // Alamat di resi AF sering ada bagian HURUF KAPITAL ("KOTA SURABAYA") -- dirapikan jadi
      // "Kota Surabaya" biar seragam dengan data dari import Excel.
      kota: parsedAddress.kota.replace(/\S+/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()),
      kode_pos: parsedAddress.kode_pos,
      alamat,
      nama_penerima: penerima,
      jumlah: String(itemsResult.items.reduce((sum, i) => sum + i.qty, 0)),
      waktu_pesanan_dibuat: '',
      waktu_pesanan_at: null, // diisi waktu import di finalizeAdvanceFulfilmentRow kalau belum ada
      imported_by: userId,
    },
  };
}

// Dipanggil SETELAH merge dengan data lama (lihat persistOrders): nilai bawaan cuma dipakai
// kalau datanya memang masih kosong -- harga & waktu pesanan asli dari import Excel sebelumnya
// gak boleh ketimpa placeholder.
function finalizeAdvanceFulfilmentRow(merged) {
  if (!String(merged.subtotal_pesanan || '').trim()) merged.subtotal_pesanan = AF_PRICE_PLACEHOLDER;
  if (!merged.waktu_pesanan_at) merged.waktu_pesanan_at = new Date().toISOString();
  return merged;
}

router.post('/advance-fulfilment', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const list = req.body && req.body.orders;
  if (!Array.isArray(list) || list.length === 0) {
    return res.status(400).json({ error: 'Tidak ada pesanan untuk disimpan. Baca file PDF resi dulu.' });
  }
  if (list.length > MAX_AF_ORDERS) {
    return res.status(400).json({ error: `Terlalu banyak pesanan sekaligus (maksimal ${MAX_AF_ORDERS}). Pecah PDF-nya jadi beberapa bagian.` });
  }

  const rows = [];
  const gagal = []; // [{ no_pesanan, alasan }]
  const seen = new Set();
  let dobelDiRequest = 0;
  for (const o of list) {
    const built = buildAdvanceFulfilmentRow(o, req.user.id);
    if (built.error) { gagal.push({ no_pesanan: built.label || '(tanpa nomor)', alasan: built.error }); continue; }
    if (seen.has(built.row.no_pesanan)) { dobelDiRequest++; continue; }
    seen.add(built.row.no_pesanan);
    rows.push(built.row);
  }
  if (rows.length === 0) {
    return res.status(400).json({ error: 'Tidak ada pesanan yang valid untuk disimpan.', gagal });
  }

  const result = await persistOrders(rows, finalizeAdvanceFulfilmentRow);
  if (result.error) {
    return res.status(500).json({ error: result.error, ...(result.stage === 'save' ? { inserted: result.inserted } : {}) });
  }

  res.json({
    ok: true,
    total_dikirim: list.length,
    inserted: result.inserted,
    pesanan_baru: result.baru,
    pesanan_duplikat: result.duplikat,
    dobel_di_file: dobelDiRequest,
    gagal,
    ditolak_sudah_diproses: result.ditolak.length,
    ditolak_sudah_diproses_list: result.ditolak.slice(0, 50),
  });
});

// Validasi & rapihin daftar barang dari form Input Manual. Baris kosong (SKU belum diisi)
// dilewatin diam-diam; SKU yang sama di dua baris digabung (qty dijumlah) biar stok gak
// kepotong dobel/ambigu; qty harus bilangan bulat >= 1. Karakter koma & "x" di akhir kode
// SKU ditolak karena bakal bikin format "SKU xQty" gak bisa dibaca balik dengan benar.
function normalizeManualItems(rawItems) {
  if (rawItems === undefined || rawItems === null) return { items: [] };
  if (!Array.isArray(rawItems)) return { error: 'Format daftar barang tidak valid' };
  const merged = new Map();
  for (const it of rawItems) {
    const sku = cleanSku(it && it.sku);
    if (!sku) continue;
    if (sku.includes(',')) return { error: `Kode SKU "${sku}" tidak boleh mengandung koma` };
    const qty = Number(it.qty);
    if (!Number.isInteger(qty) || qty < 1) return { error: `Jumlah untuk SKU ${sku} harus bilangan bulat minimal 1` };
    if (qty > 100000) return { error: `Jumlah untuk SKU ${sku} terlalu besar` };
    const key = sku.toLowerCase();
    if (merged.has(key)) merged.get(key).qty += qty;
    else merged.set(key, { sku, qty });
  }
  return { items: [...merged.values()] };
}

// Input manual satu pesanan (dipakai CS/admin lewat popup "Input Manual" di halaman Import
// Pesanan, buat kasus pesanan yang gak kebawa/gak ada di file export marketplace -- misal
// pesanan COD, pesanan dari platform yang belum didukung export-nya, atau perbaikan data
// satu pesanan tanpa perlu re-upload file lengkap). Field wajib cuma No. Pesanan, sisanya
// opsional (konsisten sama kolom `orders` yang emang nullable). Pakai upsert onConflict
// no_pesanan yang sama kayak import file, jadi kalau No. Pesanan-nya udah ada, datanya
// diperbarui (bukan bikin baris duplikat) -- makanya kita cek dulu ada/nggaknya SEBELUM
// upsert, biar bisa dikasih tau ke user apakah ini pesanan baru atau nimpa data lama.
router.post('/manual', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const b = req.body || {};
  const noPesanan = String(b.no_pesanan || '').trim();
  if (!noPesanan) return res.status(400).json({ error: 'No. Pesanan wajib diisi' });

  // Ambil baris LENGKAP (bukan cuma No. Pesanan) kalau pesanan ini sudah ada -- dipakai buat
  // (1) info is_duplicate di response, dan (2) mergeWithExisting() di bawah, biar field yang
  // gak diisi di form (misal CS cuma mau benerin No. Resi doang) gak nge-blank-in field lain
  // yang sudah terisi lengkap sebelumnya dari import file.
  const { data: existing, error: checkError } = await supabase
    .from('orders')
    .select('*')
    .eq('no_pesanan', noPesanan)
    .maybeSingle();
  if (checkError) {
    console.error(checkError);
    return res.status(500).json({ error: 'Gagal mengecek pesanan yang sudah ada: ' + checkError.message });
  }

  // Sama kayak import file: pesanan yang udah diproses (sudah packing/dikirim/diterima)
  // ditolak, gak boleh ketiban data baru dari form ini -- lihat isAlreadyProcessed() di atas.
  if (isAlreadyProcessed(existing)) {
    return res.status(409).json({
      error: `Pesanan ${noPesanan} sudah ${existing.status_packing === 'sudah_packing' ? 'dipacking' : 'dikirim/diterima'}, jadi tidak bisa ditimpa lewat form ini. Kalau perlu dikoreksi, ubah datanya lewat menu terkait (misalnya "Dipacking Oleh" di Dashboard).`,
      already_processed: true,
    });
  }

  const store = normalizeStore(b.toko, b.platform);
  const waktuPesananDibuat = String(b.waktu_pesanan_dibuat || '').trim();

  // Barang per SKU: form Input Manual sekarang ngirim `items: [{ sku, qty }]` (satu baris
  // per SKU, masing-masing punya jumlah sendiri). Kolom `sku` disusun dengan format yang
  // sama persis kayak hasil import file ("SP30S x2, SP74 x1") dan `jumlah` diisi total --
  // jadi parseSkuLines() di inventoryHelpers.js (auto-potong stok pas packing) tetap baca
  // qty tiap SKU dengan benar, bukan satu angka yang sama buat semua SKU. Kalau `items`
  // gak dikirim (klien lama), jatuh ke field `sku` + `jumlah` teks bebas seperti sebelumnya.
  const itemsResult = normalizeManualItems(b.items);
  if (itemsResult.error) return res.status(400).json({ error: itemsResult.error });
  const hasItems = itemsResult.items.length > 0;
  const skuText = hasItems ? itemsResult.items.map((i) => `${i.sku} x${i.qty}`).join(', ') : String(b.sku || '').trim();
  const jumlahRaw = hasItems
    ? String(itemsResult.items.reduce((sum, i) => sum + i.qty, 0))
    : String(b.jumlah || '').trim();
  const alamat = String(b.alamat || '').trim();
  const namaPembeli = String(b.nama_pembeli || '').trim();

  // Kode pos/negara/provinsi/kota gak ada lagi di form Input Manual -- otomatis kesplit
  // dari Alamat Lengkap. Body request masih boleh ngirim nilainya langsung (misal dari
  // integrasi lain di masa depan), makanya tetap diprioritaskan kalau ada.
  const parsedAddress = parseAlamatLengkap(alamat);
  const negara = String(b.negara || '').trim() || parsedAddress.negara;
  const provinsi = String(b.provinsi || '').trim() || parsedAddress.provinsi;
  const kota = String(b.kota || '').trim() || parsedAddress.kota;
  const kodePos = String(b.kode_pos || '').trim() || parsedAddress.kode_pos;

  // Pesanan Affiliate: checkbox "Ini Pesanan Affiliate" di form Input Manual. Beda dari
  // field lain, is_affiliate SENGAJA selalu nimpa nilai lama sesuai state checkbox pas
  // disubmit (gak masuk MERGE_KEEP_OLD_IF_BLANK_FIELDS) -- form ini nge-assert status
  // TERKINI tiap kali disubmit, konsisten sama gimana field lain di Input Manual dipakai
  // buat "koreksi data sekarang", bukan cuma nambahin info baru.
  const isAffiliate = b.is_affiliate === true || b.is_affiliate === 'true';
  // Ongkir diketik user sebagai teks bebas (misal "15.000" atau "15000") -- dibersihin dulu
  // ke angka murni. String kosong -> null (bukan 0), biar isBlankValue() bisa bedain
  // "belum diisi" dari "beneran 0".
  const affiliateOngkirRaw = String(b.affiliate_ongkir || '').trim();
  const affiliateOngkir = affiliateOngkirRaw ? Number(affiliateOngkirRaw.replace(/[^0-9.]/g, '')) : null;

  const row = {
    no_pesanan: noPesanan,
    toko: store.toko || null,
    platform: store.platform || null,
    opsi_pengiriman: String(b.opsi_pengiriman || '').trim(),
    no_resi: cleanResi(b.no_resi),
    nama_pembeli: namaPembeli,
    sku: skuText,
    subtotal_pesanan: String(b.subtotal_pesanan || '').trim(),
    no_hp: String(b.no_hp || '').trim(),
    negara,
    provinsi,
    kota,
    kode_pos: kodePos,
    alamat,
    // Nama Panggilan Penerima gak ada lagi di form Input Manual -- default ke Nama
    // Pembeli (biasanya orang yang sama), kalau body ngirim nilainya sendiri baru dipakai itu.
    nama_penerima: String(b.nama_penerima || '').trim() || namaPembeli,
    jumlah: jumlahRaw,
    waktu_pesanan_dibuat: waktuPesananDibuat,
    // Null kalau teksnya kosong/gak bisa diparse -- biar mergeWithExisting() di bawah bisa
    // narik nilai lama (kalau ada) sebelum jatuh ke fallback new Date() di baris berikutnya.
    waktu_pesanan_at: parseWaktuPemesanan(waktuPesananDibuat),
    imported_by: req.user.id,
    is_affiliate: isAffiliate,
    affiliate_name: String(b.affiliate_name || '').trim(),
    affiliate_motif: hasItems ? skuText : String(b.affiliate_motif || '').trim(),
    affiliate_ongkir: (affiliateOngkir === null || isNaN(affiliateOngkir)) ? null : affiliateOngkir,
  };

  const mergedRow = mergeWithExisting(row, existing);
  if (!mergedRow.waktu_pesanan_at) mergedRow.waktu_pesanan_at = new Date().toISOString();

  const { error } = await supabase.from('orders').upsert(mergedRow, { onConflict: 'no_pesanan' });
  if (error) {
    console.error(error);
    return res.status(500).json({ error: 'Gagal menyimpan pesanan: ' + error.message });
  }

  res.json({ ok: true, no_pesanan: noPesanan, is_duplicate: !!existing });
});

// Error import yang tampil di layar pengguna dikirim ke sini, lalu dicatat di log server. Gunanya:
// error yang tidak pernah sampai ke server (koneksi putus, timeout di browser) tetap ketahuan.
router.post('/client-log', requireAuth, requireRole('admin', 'cs'), (req, res) => {
  const b = req.body || {};
  console.warn('[import-client] ' + JSON.stringify({
    user: req.user && req.user.username,
    jenis: String(b.kind || '').slice(0, 40),
    pesan: String(b.message || '').slice(0, 300),
    status: Number(b.status) || null,
    percobaan: Number(b.attempt) || null,
    ms: Number(b.ms) || null,
    kb: Number(b.kb) || null,
    file: String(b.file || '').slice(0, 80),
    online: b.online === undefined ? null : !!b.online,
  }));
  res.json({ ok: true });
});

module.exports = router;
