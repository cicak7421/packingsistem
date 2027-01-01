# Flowmua — Sistem Tracking Packing & Pengiriman

Sistem internal buat tim CS & packing: import data pesanan dari marketplace, tim packing scan barcode resi pas packing, CS bisa cek status kapan aja.

Versi ini sudah disesuaikan supaya bisa deploy di **Vercel** dengan database **Supabase (Postgres)**. Backend aslinya pakai SQLite (file lokal di server) — itu **tidak bisa** dipakai di Vercel karena Vercel serverless nggak punya disk permanen, jadi semua query database sudah dikonversi ke Supabase.

## Struktur

```
flowmua/
  api/
    index.js         <- entry point serverless function (Express app, semua route /api/*)
    _lib/
      supabase.js     <- koneksi ke Supabase (pakai service_role key)
      auth.js          <- middleware JWT (requireAuth, requireRole)
      routes/          <- auth, users, orders, import, packing (query Supabase)
  index.html, login.html, dashboard.html, packing.html   <- frontend, di-serve statis oleh Vercel
  admin.html, cs.html   <- redirect stub ke dashboard.html (buat bookmark lama, aman dihapus)
  css/, js/
  schema.sql          <- jalanin ini di Supabase SQL Editor buat bikin tabel
  vercel.json          <- routing /api/* ke serverless function
  package.json
  .env.example
```

### Lapisan UI & transisi (`js/ui.js` + blok "v6" di akhir `css/style.css`)

Bikin perpindahan terasa instan, tanpa mengubah logika bisnis:

- **Pindah tab di dashboard = tanpa reload** (soft navigation + `history.pushState`, tombol Back tetap jalan). Pill menu aktif meluncur ke posisi baru.
- **Pindah antar halaman**: transisi native (View Transitions) dengan sidebar yang tetap hidup; browser tanpa dukungan dapat fade-out cepat + prefetch saat hover.
- **Progress bar atas** otomatis muncul untuk request `/api` yang > 250 ms.
- Angka statistik berhitung naik, **toast** menggantikan `alert()`, ripple & spinner tombol, modal tutup beranimasi, **Command Palette** (`Ctrl/Cmd + K`).
- Hormati `prefers-reduced-motion`. Jalankan `npm run stamp` setelah mengubah file di `js/` atau `css/`.

### Halaman & hak akses

| Halaman | Role yang bisa akses | Isi |
|---|---|---|
| `login.html` | siapa saja (belum login) | form login |
| `dashboard.html` | `admin`, `cs` | tab Dashboard, Import Pesanan, Cek Status — tab **Kirim Pesanan** dan **Kelola Akun** cuma muncul buat `admin` |
| `packing.html` | `packing`, `admin` | scan kamera buat tandai paket sudah di-packing |

Jadi CS sekarang **full akses** ke Dashboard, Import Pesanan, dan Cek Status (bisa update status resi) — cuma dibatasi dari Kirim Pesanan dan Kelola Akun (tambah/nonaktifkan user), sesuai kebutuhan. Navigasi antar tab konsisten di satu halaman (bukan pindah-pindah file terpisah), jadi gak ada lagi halaman yang "kejebak" tanpa jalan balik.

### Import Advance Fulfilment (PDF batch resi)

Di menu **Import Pesanan** ada kartu **Advance Fulfilment** buat pesanan yang gak ada file export-nya, tapi punya PDF batch resi dari Shopee (satu halaman = satu resi). Alurnya:
1. Pilih PDF → klik **Baca Resi**. PDF dibaca langsung di browser (pakai pdf.js, lihat `js/afParser.js` + `js/vendor/pdfjs/`), jadi batch besar tetap aman dari batas ukuran request Vercel (~4,5MB).
2. Hasil bacaan ditampilkan dulu di tabel (No. Pesanan, No. Resi, SKU, Penerima, Pengirim, Alamat) — cek sekilas, halaman yang gak terbaca dilaporkan terpisah.
3. Klik **Simpan** → dikirim ke `POST /api/import/advance-fulfilment`, disimpan lewat aturan yang sama dengan import Excel (No. Pesanan sudah ada → data diperbarui; sudah packing/dikirim → ditolak).

Pemetaan resi → kolom pesanan:

| Di resi | Disimpan sebagai |
|---|---|
| `Pesan: (No. Pesanan) (No. Resi)` | `no_pesanan`, `no_resi` |
| Pengirim | `toko` (platform otomatis `shopee`) |
| Penerima | `nama_penerima` & `nama_pembeli` (di resi AF, penerimanya hub/RDC Shopee) |
| Alamat penerima | `alamat` + `kota`, `provinsi`, `kode_pos` (otomatis dari teks alamat) |
| Tabel produk (SKU + Qty) | `sku` (`PKT50-SP35M x1`) + `jumlah` |
| Layanan (misal `ECO`) | `opsi_pengiriman` (`SPX ECO`) |
| — (gak ada di resi) | `subtotal_pesanan` = `-`; waktu pesanan = waktu import |

Kalau pesanan yang sama sebelumnya sudah masuk dari import Excel dengan harga/waktu pesanan asli, nilai itu dipertahankan (gak ditimpa `-`).

### Estimasi Penghasilan (admin & cs)

Tab **Estimasi Penghasilan** di sidebar. Isinya: total estimasi, rekap per bulan, rekap per hari (klik satu hari buat lihat pesanannya), dan daftar pesanan (No. Pesanan, SKU, Jumlah, Estimasi). Filter: Hari Ini, Kemarin, Bulan Ini, Bulan Lalu, atau pilih tanggal sendiri. Hari & bulan dihitung pakai kalender WIB dari `waktu_pesanan_at`.

Cara hitung per pesanan:
- Pesanan regular (import Excel): pakai kolom **Pelepasan Dana Platform** (dana yang cair setelah potongan platform). Kalau kosong, pakai `subtotal_pesanan`. Mau selalu pakai harga pesanan? Set `USE_PELEPASAN_DANA = false` di `api/_lib/routes/estimasi.js`. **Jalankan `migration-pelepasan-dana.sql` di Supabase dulu sebelum deploy.**
- Pesanan Advance Fulfilment (harga `-`/kosong) -> jumlah (harga SKU x qty) dari `api/_lib/skuPrices.js`, **dikurangi potongan 26%** (bawaan `AF_DEFAULT_POTONGAN_PERSEN`; bisa diubah lewat kolom "Potongan advance shipment" di tab Estimasi, tersimpan di browser). Semua SKU `PKT50-...` dihargai menurut ukuran di ujung kode: S 126.000, M 136.000, L 183.500, XL 193.500 (misal `PKT50-SP29S`, `PKT50-SP35M`). Harga persis per SKU bisa ditambah di `SKU_PRICE_EXACT`.
- SKU yang belum ada harganya dihitung Rp0 dan muncul peringatan di atas tabel.
- Pesanan affiliate tidak dihitung. 

### Retur (paket balik ke gudang)

**Jalankan `migration-retur.sql` di Supabase SQL Editor dulu** (sekali saja). Sebelum itu dijalankan, fitur lain tetap normal; hanya pencatatan retur yang belum aktif.

Alurnya:
1. Paket balik sampai di gudang. Tim packing buka **Scan Packing**, pindah saklar ke **Retur**, lalu langsung scan resinya (tanpa pilih apa pun; hasil cek **Sesuai** / **Tidak sesuai** ditentukan admin/CS saat validasi). Stok BELUM berubah di tahap ini. Akun packing TIDAK mengisi dan tidak bisa melihat alasan retur -- itu khusus admin/CS (diisi dari daftar di tab Retur). Halaman selalu kembali ke mode Packing tiap dibuka ulang, supaya tidak ada paket yang salah tercatat.
2. Admin/CS bisa mencatat manual (ketik No. Resi / No. Pesanan) di tab **Retur**, melihat daftar + total nilai retur, dan **memvalidasi** tiap retur lewat form detail: per SKU diisi berapa pcs yang **balik** dan berapa yang **rusak**; yang masuk ke Inventory = balik - rusak. Semua balik dan tidak ada yang rusak = **Sesuai**; selain itu **Tidak sesuai** dan wajib dipilih kenapa (jumlah kurang, barang rusak, barang beda, dst.). Hasil validasi bisa dikoreksi, stok ikut menyesuaikan selisihnya. Butuh kolom `retur_items` & `retur_masalah` (jalankan ulang `migration-retur.sql`). Retur yang salah scan bisa **dibatalkan** (stok yang sempat masuk ditarik lagi). Tombol **Export ke Excel** di daftar retur mengunduh semua retur di rentang tanggal yang dipilih (sheet Retur + Ringkasan).
2b. **Retur sebagian**: di marketplace pembeli bisa meretur cuma sebagian isi pesanan. Di tab Retur klik **Pilih produk** (otomatis muncul juga setelah catat retur manual untuk pesanan isi > 1 pcs), lalu centang produk + jumlah pcs yang diretur. Pilihan disimpan di `retur_items` (field `qty_retur`, tanpa kolom baru). Form validasi punya kolom **Diretur** juga: hasil **Sesuai** = yang diretur balik lengkap & tidak rusak, dan stok yang masuk dibatasi ke yang diretur. Belum dipilih = semua produk dianggap diretur (perilaku lama).
3. **Estimasi Penghasilan**: produk yang diretur dihitung Rp0 (retur sebagian: hanya porsi produk yang diretur, dihitung dari harga per SKU; kalau ada SKU tanpa harga, dari jumlah pcs). Jumlah & nilai retur tampil di kartu "Pesanan Retur", kolom Retur di rekap harian/bulanan, dan tanda RETUR di daftar pesanan.
4. **Export Excel estimasi**: baris pesanan retur berwarna merah muda, kolom Income = 0, ada kolom `Status` (RETUR) dan `Retur Amount`. Sheet **Daily Summary** punya kolom jumlah & nilai retur per hari + baris TOTAL, dan ada sheet **Retur** berisi daftar semua pesanan retur (tanggal pesanan, tanggal retur, kondisi, alasan, nilai).

Catatan: retur dihitung di tanggal PESANAN-nya (bukan tanggal paket balik), jadi export ulang bulan lalu bisa berubah kalau ada paketnya yang baru balik. Pesanan yang belum pernah di-packing/dikirim ditolak (bukan retur), dan pesanan yang sudah terhapus otomatis (lebih dari 60 hari) tidak bisa dicatat. Kode: `api/_lib/routes/retur.js`, `api/_lib/returHelpers.js`, `js/retur.js`.

### Kirim Pesanan (khusus admin)

Tab terpisah dari Import Pesanan biasa. Admin upload file export marketplace yang isinya pesanan-pesanan yang sudah dikirim (format sama seperti file import biasa, cuma butuh kolom "No. Pesanan"). Sistem:
1. Cocokkan tiap No. Pesanan di file ke pesanan yang sudah ada di database.
2. Kalau ketemu → status resi pesanan itu ditandai `dikirim` (kolom `dikirim_at` ikut keisi).
3. Kalau tidak ketemu → masuk daftar gagal beserta alasannya, ditampilkan di tabel dan bisa diunduh jadi Excel lewat tombol "Unduh Data Gagal".

Tabel "Pesanan Sudah Dikirim" di Dashboard nampilin semua pesanan berstatus resi `dikirim`, urut dari yang paling baru ditandai. Begitu status resi jadi `dikirim` (dari mana pun sumbernya: import Kirim Pesanan, update manual, atau auto-tracking kurir), `status_packing` ikut otomatis ditandai `sudah_packing` — soalnya kalau sudah dikirim ya pasti sudah kelar packing, meski belum pernah discan lewat menu Scan Packing. Bedanya: kolom "Di-packing Oleh" bakal tampil **N/A** buat pesanan yang statusnya kelar packing lewat cara ini (bukan discan beneran).

### Invoice & Sablon (admin dan CS)

Kalkulator biaya sablon (Rp 2.200 per pcs per sisi per warna, `TARIF_SABLON` di `api/_lib/routes/invoice.js`), invoice penjualan offline (Word dan PDF), dan laporan sablon bulanan (+ export Excel). Tampilan: `js/invoice.js`, tabel: `migration-invoice-sablon.sql`.

- Harga satuan dibaca dari Google Sheet "Price List Details" tab Harga Offline paling lama tiap 5 menit (`api/_lib/offlinePrices.js`). Invoice yang sudah disimpan tidak ikut berubah.
- Desain PDF dan Word ada di `api/_lib/invoiceDoc.js` (isi dan ukurannya dipakai bersama); logo dan font (Plus Jakarta Sans, lisensi OFL) di `api/_lib/invoiceAssets`. Nama toko, alamat, dan dua rekening (total akhir di bawah Rp 2.000.000, dan Rp 2.000.000 ke atas, `BATAS_REKENING` di `api/_lib/invoiceDoc.js`) diisi admin di halamannya dan disimpan di `estimasi_settings` key `invoice_profil`, tidak di repo.

### To-Do List (khusus admin)

Jadwal kerja tim (kerjaan umum, tidak terkait pesanan). Route: `api/_lib/routes/jadwal.js`, tampilan: `js/jadwal.js`, tabel: `migration-jadwal-admin.sql`. Role admin dicek ulang ke database di setiap request. Admin dengan izin `todo_all` (saat ini adrian dan Boss, diatur di Akun Tim) melihat semua tugas; admin lain hanya tugas yang ditugaskan ke akunnya.

Lampiran (maks 25 MB per file) disimpan di disk Hostinger, folder `~/packingsistem-files/todo`: di luar folder aplikasi supaya tidak terhapus saat deploy, dan di luar folder web supaya tidak punya alamat publik. Lokasinya bisa diganti lewat env `TASK_FILES_DIR`. **Jangan hapus folder ini di File Manager**, dan ikut salin kalau pindah hosting.

Pengingat deadline (`api/_lib/reminders.js`): tiap 2 jam, jam 07.00-21.00 WIB, mulai 24 jam sebelum deadline sampai tugas masuk Pengecekan. Dikirim cron `resi` tiap menit lewat Web Push (`sw.js`, `js/reminder.js`); kuncinya dibuat otomatis di tabel `push_config` (`migration-jadwal-deadline.sql`).

## Hosting: Hostinger (sejak 16 Des 2026)

Website sekarang jalan di **Hostinger** (Web App Node.js) dengan domain **packingsistem.my.id**. Alamat lama `packingsistem.vercel.app` hanya mengalihkan ke domain baru (lihat `redirects` di `vercel.json`). Database tetap Supabase, jadi tidak ada data yang dipindah.

- **Entry file**: `serve.js` (Express: file statis + semua `/api/*`). Framework preset di hPanel: Express, Node.js 22, tanpa build script.
- **Deploy**: otomatis tiap push ke `main` (hPanel → Website → packingsistem.my.id → Penempatan).
- **Environment variable** (hPanel → Variabel environment): `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `BINDERBYTE_API_KEY`. `JWT_SECRET` opsional: kalau kosong, kunci token login diturunkan dari `SUPABASE_SERVICE_ROLE_KEY`. `CRON_SECRET` opsional: kalau kosong, `/api/cron/*` lewat URL tertutup (jadwal rutin tidak butuh itu).
- **Jadwal otomatis** (hPanel → Tingkat lanjut → Cron Jobs, tipe Node.js):
  - `scripts/cron.js resi` **tiap menit** (`* * * * *`). Kurir dengan jalur cek gratis (SPX lewat spx.co.id, J&T Cargo lewat jtcargo) yang sudah di-packing dicek tiap menit (06.00 sampai 23.00 WIB), yang belum di-packing tiap 5 menit, dan tiap ~10 menit jalan cek lengkap (semua kurir + pantau sampai diterima). BinderByte tidak dipakai di cek tiap menit. Skrip ini juga memanggil `/api/health` tiap menit supaya proses Node.js tetap hangat.
  - `scripts/cron.js cleanup` sekali sehari (hapus pesanan lebih dari 60 hari).
  - Cron Hostinger tidak otomatis membawa variabel website; `scripts/cron.js` memuat sendiri `hbuilds/config/.env`.
- Kurir lain: situs lacak SiCepat dan JNE meminta 5 digit terakhir nomor HP PENERIMA (di data marketplace nomornya disamarkan), jadi tidak bisa dicek langsung; J&T Express meminta 4 digit terakhir HP penerima ATAU pengirim. Cara menambah kurir gratis baru: buat fungsi `trackXxxDirect` di `api/_lib/courierTracking.js`, daftarkan di `FREE_PROVIDERS`, dan tambahkan pola namanya di `FREE_COURIER_ILIKE`.
- Kurir berbayar lewat BinderByte (J&T Express, SiCepat, JNE, dll): supaya saldo awet, cron cuma mengecek pesanan yang sudah di-packing, tiap pesanan paling sering sekali per 60 menit (`PAID_RESI_RECHECK_MINUTES`), maksimal 25 pesanan per run (`PAID_RESI_MAX_PER_RUN`), hanya jam 06.00 sampai 23.00 WIB, dan berhenti 3 jam kalau BinderByte menolak karena saldo habis. Situs J&T Express (jet.co.id) dilindungi captcha dan sidik jari browser, jadi tidak dibuatkan pengecek otomatis langsung.
- Proses Node.js di Hostinger dimatikan saat tidak ada pengunjung dan dinyalakan lagi oleh request berikutnya, jadi jangan menaruh timer/pekerjaan latar di dalam server. Pakai cron.

Bagian "Deploy di Vercel" dan "Cron" di bawah adalah catatan lama sebelum pindah.

## 1. Setup Supabase

1. Bikin akun / login di [supabase.com](https://supabase.com) → **New Project**.
2. Kasih nama, password database (simpan baik-baik, tapi kita gak akan pakai password ini langsung), pilih region terdekat (misal Singapore).
3. Setelah project selesai dibuat, buka menu **SQL Editor** (ikon di sidebar kiri) → **New query**.
4. Copy-paste seluruh isi file `schema.sql` dari folder ini → klik **Run**.
   - Ini bakal bikin 3 tabel: `users`, `orders`, `scan_log`.
   - Otomatis juga bikin akun admin default: **username `admin`, password `admin123`** — nanti wajib diganti setelah login pertama.
5. Buka menu **Project Settings → API**. Catat dua hal ini:
   - **Project URL** (contoh: `https://abcdefgh.supabase.co`)
   - **service_role key** (di bagian "Project API keys" — bukan yang `anon public`, tapi yang `service_role`, biasanya ada tulisan "secret"). Key ini yang dipakai backend, dan **jangan pernah** ditaruh di kode frontend/browser karena dia bisa akses semua data tanpa batasan.

## 2. Push ke GitHub

1. Bikin repo baru di GitHub (public atau private, bebas).
2. Push semua isi folder ini (yang isinya `api/`, `schema.sql`, `vercel.json`, `package.json`, file-file `.html`, dst) ke repo tersebut.

```bash
cd flowmua-vercel
git init
git add .
git commit -m "Initial commit - Flowmua for Vercel + Supabase"
git branch -M main
git remote add origin https://github.com/USERNAME/NAMA-REPO.git
git push -u origin main
```

## 3. Deploy di Vercel

1. Login di [vercel.com](https://vercel.com) (bisa pakai akun GitHub langsung).
2. **Add New… → Project** → pilih repo GitHub yang tadi di-push.
3. Di halaman konfigurasi:
   - **Framework Preset**: pilih **Other** (soalnya ini bukan Next.js/React dkk, cuma HTML polos + serverless function).
   - **Root Directory**: biarin default (root repo).
   - Build & Output Settings: gak perlu diubah, biarin default kosong (gak ada build step).
4. Buka bagian **Environment Variables**, tambahkan 3 ini (Environment: pilih Production, Preview, dan Development semua biar aman):
   - `SUPABASE_URL` = Project URL dari Supabase tadi
   - `SUPABASE_SERVICE_ROLE_KEY` = service_role key dari Supabase tadi
   - `JWT_SECRET` = string acak panjang bebas (buat keamanan token login), contoh bikin lewat `openssl rand -hex 32` di terminal
5. Klik **Deploy**. Tunggu proses build selesai (biasanya cuma hitungan detik–1 menit karena gak ada build step berat).
6. Setelah selesai, Vercel kasih URL publik (misal `flowmua.vercel.app`). Buka URL itu → otomatis diarahkan ke halaman login.

## 4. Login Pertama Kali & Ganti Password

- **username:** `admin`
- **password:** `admin123`

**⚠️ Segera login dan ganti password ini** (menu di admin.html), lalu buat akun-akun packing & CS lewat menu "Kelola Akun".

## Menjalankan di Lokal (buat testing sebelum push/deploy)

```bash
npm install
cp .env.example .env   # isi SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, JWT_SECRET
npm run dev
```

Ini cuma menjalankan API-nya di `http://localhost:3000/api/...`. Untuk lihat halaman frontend sekaligus API secara lokal persis seperti di Vercel, install [Vercel CLI](https://vercel.com/docs/cli) (`npm i -g vercel`) lalu jalankan `vercel dev` di folder ini.

## Cek Status Resi Real-Time (opsional)

Halaman "Cek Status" punya tombol **"🔄 Cek Status Terbaru"** yang manggil API cek resi ke ekspedisi terkait (JNE, J&T, SiCepat, Shopee Xpress, dll) lewat [BinderByte](https://binderbyte.com/) — ini API pihak ketiga berbayar per-hit cek, bukan gratis.

Cara aktifin:
1. Daftar akun di [binderbyte.com](https://binderbyte.com/), ambil API key dari dashboard.
2. Tambahin environment variable `BINDERBYTE_API_KEY` di Vercel (Project Settings → Environment Variables), lalu redeploy.
3. Cek dokumentasi/dashboard BinderByte buat konfirmasi kode kurir yang mereka dukung — khususnya **Shopee Xpress (SPX)**, karena kode `spx` di `api/_lib/courierTracking.js` masih tebakan awal dan belum terverifikasi. Kalau kodenya beda atau kurirnya gak didukung, sesuaikan `COURIER_KEYWORD_MAP` di file itu.

Tanpa `BINDERBYTE_API_KEY` di-set, fitur ini bakal kasih pesan error yang jelas ke user (bukan error yang membingungkan), dan update status resi manual (dropdown + tombol Update yang sudah ada) tetap jalan normal.

## Cek Status Resi Otomatis (Cron — baru)

Selain tombol manual "Cek Status Terbaru", sekarang ada **cron job** (`GET /api/cron/refresh-resi`) yang jalan sendiri tanpa perlu ada orang klik apa-apa.

**Prinsip pentingnya: cron ini cuma dipakai buat 1 hal — mengonfirmasi paket udah di-*pickup*/discan kurir apa belum.** Begitu status berubah jadi `dikirim` (ada aktivitas kurir, sekali aja), cron **berhenti** ngecek pesanan itu lewat API. Sisa perjalanan paket (`dikirim` → `diterima`, bisa berhari-hari) **gak lagi dipantau lewat API berbayar** — user tinggal klik tombol **"Lacak di [Kurir]"** yang muncul otomatis di kartu pesanan, yang mengarah ke halaman tracking resmi kurirnya (misal `spx.co.id/track?...` buat Shopee Xpress — nomor resi udah otomatis kepasang di link-nya; kurir lain diarahkan ke halaman tracking mereka + nomor resi ditampilkan biar tinggal di-paste, soalnya kebanyakan kurir butuh isi manual/captcha).

Ini bikin cakupan cron per hari kira-kira = jumlah **pesanan baru sejak run sebelumnya** (bukan numpuk seluruh pesanan yang lagi di-jalan berhari-hari) — jauh lebih murah dan cocok buat volume ratusan pesanan/hari, sekaligus tetap muat di limit waktu 10 detik Vercel Hobby.

Tiap kali jalan, cron-nya:
1. Ambil pesanan yang sudah ada `no_resi`-nya dan `status_resi` MASIH `belum_dikirim` (maksimal 150 pesanan per run — bisa diubah lewat env var `CRON_RESI_MAX_PER_RUN`, yang paling lama belum dicek diprioritaskan duluan).
2. Cek status masing-masing ke BinderByte (8 request bersamaan — env var `CRON_RESI_CONCURRENCY`).
3. Begitu ketemu ada aktivitas kurir, update `status_resi` jadi `dikirim` (atau langsung `diterima` kalau ceknya kebetulan telat) dan `status_packing` ikut otomatis jadi `sudah_packing`. Setelah ini, pesanan itu otomatis gak diambil lagi di run-run berikutnya.

**Jadwal default:** jam 14:00 dan 19:00 WIB (di `vercel.json` ditulis dalam UTC: `07:00` & `12:00`, karena Vercel Cron cuma bisa UTC). Vercel Hobby membolehkan tiap cron job jalan maksimal 1x/hari — makanya ini dipecah jadi **2 cron job terpisah** (masing-masing 1x/hari), cukup buat kebutuhan sekarang (2x/hari) tanpa perlu upgrade ke Pro.

**Kalau di suatu run jumlah kandidatnya (field `candidates` di response/log) selalu mentok di batas `CRON_RESI_MAX_PER_RUN`** — tandanya volume harian udah kebesaran buat sekali proses dalam 10 detik. Opsinya: naikkan `CRON_RESI_MAX_PER_RUN` & `CRON_RESI_CONCURRENCY` dikit-dikit sambil dipantau (BinderByte punya limit rate juga), tambah cron job lagi di jam lain (masih boleh di Hobby, asal tiap cron job cuma 1x/hari), atau upgrade ke Pro (function bisa sampai 300 detik + boleh cron tiap beberapa menit).

**Yang wajib disiapkan:**
- `BINDERBYTE_API_KEY` — kalau belum di-set, cron ini otomatis di-skip (gak error, cuma gak ngapa-ngapain).
- `CRON_SECRET` — string rahasia biar endpoint `/api/cron/refresh-resi` gak bisa dipanggil orang lain dari luar (Vercel otomatis kirim header ini tiap manggil cron job kamu). Sangat disarankan di-set, meski kalau kosong tetap jalan normal.
- Setelah nambah kedua env var di atas di Vercel (Project Settings → Environment Variables), **redeploy** dulu supaya cron job-nya kebaca dan aktif (cron didaftarkan Vercel pas deploy, bukan otomatis kalau cuma ganti env var).

**Cara cek cron-nya beneran jalan:** buka tab **Cron Jobs** di dashboard project Vercel kamu — di situ kelihatan riwayat tiap run (sukses/gagal, kapan terakhir jalan, berapa kandidat/berapa yang berhasil dicek — lihat response JSON-nya). Bisa juga trigger manual dari situ buat testing tanpa nunggu jadwal.

**Catatan soal link "Lacak di [Kurir]":** URL deep-link yang confirmed langsung nampilin hasil cuma buat Shopee Xpress (SPX), sesuai contoh yang dikasih. Kurir lain (JNE, J&T, SiCepat, dll) diarahkan ke halaman tracking resmi mereka + nomor resinya ditampilkan (ada tombol "Salin Resi"), karena kebanyakan situs kurir butuh isi manual (kadang + captcha), jadi gak bisa dipastikan bisa di-deep-link otomatis. Kalau ternyata ada kurir lain yang bisa di-deep-link juga, tinggal update `COURIER_TRACKING_PAGES` di `api/_lib/courierTracking.js`.

## Update Terbaru

- **Import multi-format + toko/platform (baru)**: menu Import Pesanan sekarang otomatis mendeteksi dua format file — export "Pesanan" Shopee (seperti biasa) ATAU file rekap multi-toko/multi-platform (header 平台/店铺名称/订单号 dkk, satu pesanan bisa punya beberapa baris SKU). Kolom **Toko** & **Platform** otomatis kebaca dari file kalau ada, atau bisa diisi manual di form import (dipakai buat file lama yang gak punya info toko/platform sendiri). Nama toko yang "aneh"/kode internal (misal `plsfmgshop`) otomatis dinormalisasi ke nama toko asli lewat `STORE_MAP` di `api/_lib/routes/import.js` — tinggal tambah entry baru di situ kalau ada toko lain yang perlu dibenerin otomatis. Kolom Toko/Platform juga sudah muncul di tabel Dashboard, detail pesanan, hasil pencarian, dan export Excel.
- **Cek status resi real-time (baru)**: tombol "Cek Status Terbaru" di halaman Cek Status buat narik status terkini dari ekspedisi lewat BinderByte API (opsional, perlu API key sendiri — lihat bagian di atas).
- **Export ke Excel (baru)**: tab "Export Data" buat download data pesanan ke `.xlsx`, filter rentang tanggal import (maksimal 1 bulan / 31 hari).
- **Scan packing lebih cepat**: kamera auto-detect barcode → langsung diproses → dapet getar + bunyi sebagai tanda berhasil/gagal (gak perlu natap layar) → otomatis siap scan paket berikutnya (jeda ±0.9 detik biar gak ke-scan dobel). Gak ada tombol "konfirmasi" yang perlu ditekan.
- **Riwayat scan**: paket yang gagal ditemukan (nomor salah / belum diimport) sekarang **tidak** lagi masuk ke riwayat scan. Cuma scan yang berhasil atau kena duplikat yang tercatat.
- **CS full akses**: role `cs` sekarang bisa akses Dashboard, Import Pesanan, dan Cek Status penuh (termasuk update status resi) — cuma tab Kelola Akun yang dikunci buat `admin`.
- **UI dirapihin**: satu komponen navigasi (header + tab) dipakai konsisten di semua halaman, styling tombol/tabel/badge diperbarui, dan halaman Admin+CS digabung jadi satu `dashboard.html` biar gak ada halaman yang kehilangan jalan navigasi.

## Hal-hal yang Perlu Diperhatikan

- **Batas ukuran upload file import**: Vercel serverless function punya batas ukuran request sekitar 4.5MB (plan Hobby). Kalau file export Shopee kamu biasanya kecil (ratusan–ribuan baris teks), harusnya aman. Kalau nanti sering kena error pas upload file gede, bilang aja, nanti kita akalin (misal upload ke Supabase Storage dulu lalu diproses).
- **Riwayat scan "hari ini"**: dihitung berdasarkan tanggal UTC (bukan WIB), karena server Vercel jalan di UTC. Kalau mau pas jam 00:00 WIB, kasih tau nanti gua sesuaikan.
- **Keamanan `service_role` key**: key ini cuma dipakai di `api/_lib/supabase.js` (kode backend/server), gak pernah dikirim ke browser. Pastikan pas isi Environment Variables di Vercel, kamu isi di kolom yang benar (server-side env var, bukan yang di-expose ke publik).
- Kalau nanti mau tambah marketplace lain (Tokopedia/TikTok Shop) yang nama kolom Excel-nya beda, tinggal sesuaikan `COLUMN_MAP` (format Shopee) atau `COLUMN_MAP_MULTI` (format multi-platform) di `api/_lib/routes/import.js`.
- **Penting: jalanin ulang `schema.sql` di Supabase SQL Editor** setelah update ini (ada kolom baru `toko` & `platform` di tabel `orders`). Aman dijalanin ulang meski project udah ada isinya, karena semua statement-nya pakai `IF NOT EXISTS`.

## Modul Inventory Stock (baru)

Halaman **`inventory.html`** buat kelola stok produk, terpisah dari alur packing tapi terhubung otomatis ke sana.

**Cara aktifin:**
1. Buka **SQL Editor** di Supabase project yang sama → jalankan isi file `migration-inventory.sql` (bikin tabel `products`, `stock_log`, role baru `inventory`, kolom `users.permissions`, dan bucket Storage `product-images`).
2. Redeploy (kalau perlu) — gak ada environment variable baru yang wajib ditambah, karena upload gambar produk lewat backend yang sudah pakai `SUPABASE_SERVICE_ROLE_KEY`.
3. Login sebagai admin → menu **Kelola Akun** → bikin akun baru dengan role **Staff Inventory**, atau tetap pakai akun `packing`/`admin` yang sudah ada (mereka otomatis bisa lihat tab **Inventory**).

**Fitur:**
- Tampilan grid produk (gambar, SKU, kategori, stok) yang auto-refresh tiap 5 detik (polling ringan, bukan koneksi realtime terus-menerus) — cukup buat kebutuhan "cek stok real-time" tanpa nambah kompleksitas infra.
- Tombol **+ Tambah** / **− Kurang** stok per produk, dengan catatan opsional; setiap perubahan tercatat di riwayat (klik gambar produk buat lihat riwayat lengkap).
- Upload gambar produk (maks 4MB) langsung ke Supabase Storage lewat backend.
- **Auto-kurangi stok otomatis**: begitu tim packing scan barcode & pesanan ditandai `sudah_packing`, sistem otomatis cocokkan SKU pesanan itu ke tabel `products` dan mengurangi stoknya (dicatat sebagai riwayat "Otomatis (Packing)"). SKU yang belum terdaftar di Inventory dilewatin diam-diam, gak bikin proses scan gagal.
- **Sub-akun & izin bisa diatur admin**: role baru `inventory` (staff gudang) selain `admin`/`cs`/`packing` yang sudah ada. Di menu **Kelola Akun**, tiap akun (selain admin) punya tombol **"Atur Akses"** buat toggle 4 izin granular: Lihat Stok, Tambah/Kurangi Stok, Kelola Produk, Kelola Sub-Akun — jadi admin bisa kasih akses beda-beda per staff sesuai kebutuhan (misal staff packing cuma boleh lihat stok, gak boleh edit produk).
- **Ubah role & hapus akun** (Akun Tim, khusus admin): role baru langsung berlaku tanpa login ulang dan izin khusus akun kembali ke bawaan. Hapus = akun ditandai `permissions.deleted_at`, dinonaktifkan, dan username-nya bisa dipakai lagi; barisnya tetap ada di tabel `users` supaya riwayat scan menampilkan namanya. Jangan menghapus baris `users` lewat Supabase.

**Batasan yang perlu diketahui:**
- Auto-kurangi stok mencocokkan berdasarkan **SKU** di kolom `orders.sku` (hasil import) ke `products.sku` — pastikan SKU yang didaftarkan di Inventory sama persis dengan SKU yang dipakai di file export marketplace.
- Refresh grid pakai polling tiap 5 detik (bukan WebSocket/Supabase Realtime) — cukup real-time buat kebutuhan operasional harian; kalau butuh lebih instan (sub-detik) itu bisa di-upgrade nanti ke Supabase Realtime channel.

### Lokasi Rak (tracking barang ditaro di rak mana)

Tambahan lagi: jalankan **`migration-inventory-rak.sql`** (setelah `migration-inventory.sql`) buat aktifin fitur ini.

- Kode rak bebas format ("Rak A1", "T01", dst) — dikelola sendiri lewat tombol **🗂 Kelola Rak** di halaman Inventory, bisa ditambah/dihapus kapan aja.
- Satu produk **bisa kesebar di beberapa rak sekaligus** (misal 60 pcs di Rak A1, 40 pcs di T01) — ditampilkan sebagai badge kecil di tiap kartu produk.
- Pas nambah/kurangi stok, ada pilihan **"Masuk ke rak"** / **"Ambil dari rak"** (opsional) — kalau dipilih, breakdown lokasi ikut ke-update otomatis bareng total stok.
- Kalau ada stok yang belum "ditempatkan" secara spesifik (total stok lebih besar dari total yang sudah dialokasikan ke rak), itu ditandai badge kuning **"Belum ditempatkan"** — tinggal klik **🗂 Lokasi Rak** di kartu produk buat lihat detail & **pindahkan stok antar rak** kapan aja (tanpa mengubah total stok produk).
- Filter **"Semua Rak"** di toolbar dipakai buat cari produk mana aja yang disimpan di satu rak tertentu (klik rak-nya).

## Rencana Pengembangan Lanjutan (opsional)
- ~~Integrasi API kurir (JNE/SPX/J&T) buat update status resi otomatis~~ — **sudah ada**, lihat bagian "Cek Status Resi Otomatis (Cron)" di atas.
- Notifikasi WhatsApp/Telegram kalau ada pesanan mendekati batas kirim tapi belum packing.
- Export laporan produktivitas per akun packing (harian/mingguan).

## Upload Stok Massal (Excel)

Menu **Inventory → ⬆ Upload Stok (Excel)** (role admin / inventory). Format file: kolom `*SKU Barang` dan `Total Stok`
(contoh: hasil "Export Inventory List"); kolom lain diabaikan. Menerima `.xls`, `.xlsx`, `.csv`.

- **Cek Dulu** = preview (tidak menulis apa pun): jumlah baris, SKU yang akan berubah (lama → baru), SKU tak terdaftar, baris error, SKU dobel.
- **Terapkan** = update stok + catat `stock_log` (source `import`) + rapikan breakdown rak bila stok berkurang.
- Mode **Timpa** (stok = angka file) atau **Tambah** (stok sekarang + angka file).
- Opsi **Buat produk baru** untuk SKU yang belum ada (nama = SKU) — butuh izin `manage_products`.
- Pencocokan SKU tidak peka huruf besar/kecil dan spasi di pinggir diabaikan.
- Kalau stok sebuah produk berubah di tengah proses (mis. ada scan packing), produk itu dilewati & dilaporkan, tidak ditimpa.
- Tidak perlu migrasi SQL. Endpoint: `POST /api/inventory/import-stock/preview` dan `/apply`.

## Cek & Validasi Pesanan + Penanda Paket Telat (baru)

**Aktifkan:** jalankan `migration-cek-pesanan.sql` di Supabase SQL Editor (kolom validasi + index query telat), lalu redeploy.

**Aturan telat** (`api/_lib/lateHelpers.js`): paket belum dikirim dengan umur pesanan (dari "Waktu Pesanan Dibuat") ≥ 24 jam = **TELAT**, ≥ 48 jam = **KRITIS**, ≥ 18 jam = **Hampir telat**. Pesanan lebih tua dari 30 hari yang masih "belum dikirim" dianggap data basi dan tidak dihitung. Bisa diubah lewat env var Vercel: `LATE_AFTER_HOURS`, `LATE_CRITICAL_AFTER_HOURS`, `LATE_IGNORE_AFTER_DAYS`.

**Di mana penandanya kelihatan**
- Bar merah di atas semua halaman untuk admin / CS / inventory ("N paket TELAT kirim"), update tiap 2 menit.
- Dashboard: kartu **Telat Kirim**, banner merah, baris tabel diwarnai merah (kritis = merah tua), badge umur di samping No. Pesanan, detail pesanan, dan kartu Tracking.
- Scan Packing: kotak hasil jadi kuning-merah + badge TELAT/KRITIS, pesan "langsung kirim hari ini".

**Halaman Cek & Validasi** (`cek-pesanan.html`, role admin / CS / inventory): scan atau ketik resi/no. pesanan → muncul checklist (resi, resi dobel, data penerima, SKU terdaftar di Inventory, stok cukup, umur pesanan, status packing/kirim) + tabel barang vs stok. Tombol **Validasi Pesanan** mencatat siapa & kapan (+ catatan). Masalah level merah memblokir validasi (admin bisa paksa), CS/admin bisa membatalkan validasi. Staff inventory tidak melihat HP/alamat/nominal pembeli. Di bawahnya ada daftar paket telat (filter kritis / telat / hampir telat, filter status packing).

**Perbaikan lain:** "Riwayat scan hari ini" sekarang pakai kalender WIB (sebelumnya UTC, reset jam 07:00 WIB).


## Tracking SPX langsung (tanpa BinderByte)

Resi dengan opsi pengiriman SPX/Shopee dicek langsung ke endpoint publik `spx.co.id` (`api/_lib/courierTracking.js` -> `trackSpxDirect`). Kurir lain tetap lewat BinderByte, dan BinderByte jadi cadangan SPX kalau SPX gagal (butuh `BINDERBYTE_API_KEY`).

Env opsional: `SPX_TRACKING_URL` (ganti endpoint), `SPX_COOKIE` (kalau SPX mulai minta sesi), `SPX_DIRECT_DISABLE=1` (matikan jalur langsung).

Tes dengan resi asli sebelum diandalkan: `node scripts/test-spx.js SPXID...`. Kalau hasil terpetakan kosong/salah, nama field respons SPX kemungkinan berubah; sesuaikan `parseSpxResponse`. Catatan: ini endpoint tidak resmi, jadi bisa berubah atau memblokir request dari IP server tertentu tanpa pemberitahuan.

### Cron otomatis untuk SPX

`/api/cron/refresh-resi` (jadwal di `vercel.json`: 07:00 & 12:00 UTC = 14:00 & 19:00 WIB) sekarang tetap jalan walau `BINDERBYTE_API_KEY` kosong: dalam kondisi itu cron hanya mengecek pesanan SPX/Shopee yang masih `belum_dikirim`. Cron berhenti rapi di ~7,5 detik (`CRON_RESI_TIME_BUDGET_MS`) dan sisanya dilanjut run berikutnya. Kalau kena timeout, turunkan `CRON_RESI_MAX_PER_RUN` (default 150).
