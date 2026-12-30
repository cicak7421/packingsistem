const express = require('express');
const cors = require('cors');

const authRoutes = require('./_lib/routes/auth');
const userRoutes = require('./_lib/routes/users');
const importRoutes = require('./_lib/routes/import');
const orderRoutes = require('./_lib/routes/orders');
const packingRoutes = require('./_lib/routes/packing');
const kirimPesananRoutes = require('./_lib/routes/kirimPesanan');
const cronRoutes = require('./_lib/routes/cron');
const affiliateRoutes = require('./_lib/routes/affiliate');
const estimasiRoutes = require('./_lib/routes/estimasi');
const inventoryRoutes = require('./_lib/routes/inventory');
const inventoryImportRoutes = require('./_lib/routes/inventoryImport');
const cekPesananRoutes = require('./_lib/routes/cekPesanan');
const returRoutes = require('./_lib/routes/retur');
const todoRoutes = require('./_lib/routes/todo');
const jadwalRoutes = require('./_lib/routes/jadwal');
const invoiceRoutes = require('./_lib/routes/invoice');

const { invalidateLateCount } = require('./_lib/lateHelpers');

const app = express();
app.disable('x-powered-by');
app.use(cors());
// Limit dinaikkan dari default 100kb karena upload gambar produk (inventory) dikirim
// sebagai base64 lewat JSON body -- tetap di bawah limit request body Vercel (~4.5MB Hobby).
app.use(express.json({ limit: '6mb' }));

// Setiap aksi yang mengubah data (POST/PATCH/PUT/DELETE) membuang cache hitungan paket telat,
// supaya angka di dashboard langsung akurat setelah scan / import / tandai dikirim.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') res.on('finish', invalidateLateCount);
  next();
});

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/import', importRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/packing', packingRoutes);
app.use('/api/kirim-pesanan', kirimPesananRoutes);
app.use('/api/cron', cronRoutes);
app.use('/api/affiliate', affiliateRoutes);
app.use('/api/estimasi', estimasiRoutes);
app.use('/api/cek-pesanan', cekPesananRoutes);
app.use('/api/retur', returRoutes);
app.use('/api/todo', todoRoutes);
app.use('/api/jadwal', jadwalRoutes); // To-Do List khusus admin
app.use('/api/invoice', invoiceRoutes); // Invoice penjualan offline + laporan sablon
// Import stok massal dari Excel -- HARUS didaftarkan sebelum '/api/inventory' biar path-nya kebaca duluan.
app.use('/api/inventory/import-stock', inventoryImportRoutes);
app.use('/api/inventory', inventoryRoutes);

app.get('/api', (req, res) => res.json({ ok: true, service: 'flowmua-api' }));

// Kalau dijalanin langsung (`node api/index.js`) buat testing lokal, baru nge-listen.
// Di Vercel, file ini di-import sebagai serverless function handler, jadi TIDAK app.listen().
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`Flowmua API jalan lokal di http://localhost:${PORT}`));
}

module.exports = app;
