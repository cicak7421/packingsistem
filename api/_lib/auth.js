const jwt = require('jsonwebtoken');
const supabase = require('./supabase');
const crypto = require('crypto');

// Kunci tanda tangan token login.
//   1. JWT_SECRET dari environment, kalau diisi.
//   2. Kalau tidak diisi: diturunkan dari SUPABASE_SERVICE_ROLE_KEY (rahasia yang memang sudah ada
//      di server), jadi token TIDAK bisa dipalsukan orang yang cuma membaca kode ini.
//   3. Deployment Vercel lama masih memakai kunci bawaan lama supaya sesi yang sedang login tidak
//      putus sebelum pindah hosting. Begitu alamat Vercel cuma jadi pengalih, jalur ini tidak terpakai.
function resolveSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const legacy = 'ganti-secret-ini-di-env';
  if (process.env.VERCEL) return legacy;
  const base = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return base ? crypto.createHmac('sha256', base).update('flowmua-jwt-v1').digest('hex') : legacy;
}
const SECRET = resolveSecret();

// ---------- Data akun terbaru ----------
// Role yang ikut di token login bisa basi (token berlaku 12 jam). Supaya ubah role, nonaktif, dan hapus akun
// langsung berlaku di sesi yang sedang login, akun dibaca ulang dari database dan disimpan sebentar di memori
// (satu halaman memanggil banyak API sekaligus; semuanya cukup memakai satu query).
const ACCOUNT_TTL_MS = 15000;
const accountCache = new Map(); // id -> { at, user, pending }
function freshAccount(id) {
  const hit = accountCache.get(id);
  if (hit && hit.pending) return hit.pending;
  if (hit && Date.now() - hit.at < ACCOUNT_TTL_MS) return Promise.resolve(hit.user);
  const entry = { at: 0, user: null, pending: null };
  entry.pending = (async () => {
    try {
      const { data, error } = await supabase
        .from('users')
        .select('id, username, full_name, role, permissions, active')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      entry.at = Date.now();
      entry.user = data || null;
      return entry.user;
    } catch (e) {
      if (accountCache.get(id) === entry) accountCache.delete(id);
      throw e;
    } finally { entry.pending = null; }
  })();
  accountCache.set(id, entry);
  return entry.pending;
}
// Dipanggil tiap kali data sebuah akun diubah.
const forgetAccount = (id) => accountCache.delete(Number(id));

async function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Belum login' });
  }
  const token = header.split(' ')[1];
  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch (e) {
    return res.status(401).json({ error: 'Sesi sudah habis. Login lagi.' });
  }
  let account;
  try {
    account = await freshAccount(payload.id);
  } catch (e) {
    // Database sedang bermasalah: 503 (dicoba ulang oleh browser), bukan 401 yang membuat semua orang logout.
    console.error('[auth] gagal memeriksa akun:', e && e.message);
    return res.status(503).json({ error: 'Server sedang sibuk. Coba lagi sebentar lagi.' });
  }
  if (!account || !account.active) return res.status(401).json({ error: 'Sesi sudah habis. Login lagi.' });
  // { id, username, full_name, role, permissions }: selalu keadaan terbaru, bukan isi token
  req.user = { ...payload, username: account.username, full_name: account.full_name, role: account.role, permissions: effectivePermissions(account) };
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Akun ini tidak punya akses untuk tindakan ini.' });
    }
    next();
  };
}

// ---------- Permission granular (dipakai modul Inventory) ----------
// Tiap role punya default akses masuk akal, tapi admin bisa override per-akun lewat
// kolom users.permissions (jsonb) -- lihat routes/users.js (PATCH /:id/permissions).
const DEFAULT_PERMISSIONS = {
  admin: { view_stock: true, adjust_stock: true, manage_products: true, manage_users: true },
  inventory: { view_stock: true, adjust_stock: true, manage_products: true, manage_users: false },
  packing: { view_stock: true, adjust_stock: false, manage_products: false, manage_users: false },
  cs: { view_stock: true, adjust_stock: false, manage_products: false, manage_users: false },
};

// Gabungkan default role + override per-akun (kalau ada key yang di-set eksplisit di
// users.permissions, itu yang menang -- baik true maupun false).
function effectivePermissions(user) {
  const base = DEFAULT_PERMISSIONS[user.role] || {};
  const override = user.permissions || {};
  return { ...base, ...override };
}

// Middleware: requirePermission('adjust_stock') dst. Admin selalu lolos semua permission
// (jaga-jaga biar admin gak pernah kekunci sendiri walau ada salah setting).
//
// PENTING: permission SELALU diambil ulang dari database (bukan dari field `permissions`
// yang ikut ke-bake di JWT saat login). Kalau ambil dari JWT, begitu admin ubah izin lewat
// "Atur Akses Akun", user yang sesi-nya sudah aktif gak bakal kerasa perubahannya sampai
// token-nya expired (12 jam) atau dia logout-login ulang -- ini bikin kesan "udah diaktifin
// tapi masih kekunci" padahal datanya sudah benar di DB.
function requirePermission(key) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Belum login' });
    if (req.user.role === 'admin') return next();
    const { data: freshUser, error } = await supabase
      .from('users')
      .select('id, role, permissions, active')
      .eq('id', req.user.id)
      .maybeSingle();
    if (error || !freshUser || !freshUser.active) {
      return res.status(401).json({ error: 'Sesi sudah habis. Login lagi.' });
    }
    const perms = effectivePermissions(freshUser);
    if (!perms[key]) {
      return res.status(403).json({ error: 'Akun kamu tidak punya izin untuk tindakan ini. Hubungi admin.' });
    }
    next();
  };
}

module.exports = { forgetAccount, requireAuth, requireRole, requirePermission, effectivePermissions, DEFAULT_PERMISSIONS, SECRET };
