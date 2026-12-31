const express = require('express');
const bcrypt = require('bcryptjs');
const supabase = require('../supabase');
const { requireAuth, requireRole, forgetAccount, effectivePermissions, DEFAULT_PERMISSIONS } = require('../auth');

const router = express.Router();
const ROLES = ['admin', 'cs', 'packing', 'inventory'];

// Izin "todo_all" = melihat semua To-Do List (routes/jadwal.js). Hanya pemegang izin ini yang boleh memberi /
// mencabutnya, dan hanya mereka yang boleh reset password / menonaktifkan sesama pemegang izin. Tanpa ini,
// admin lain bisa membuka to-do list semua orang dengan mengganti password akun tersebut.
const hasTodoAll = (u) => !!(u && u.role === 'admin' && u.active !== false && u.permissions && u.permissions.todo_all === true);
// "Hapus akun" tidak membuang barisnya: scan_log, orders, stock_log, dan lainnya menunjuk ke users, dan riwayat
// itu harus tetap menampilkan nama orangnya. Akun ditandai permissions.deleted_at, dinonaktifkan, dan username-nya
// diganti supaya bisa dipakai lagi. Akun bertanda ini dianggap tidak ada di semua route pengaturan akun.
const isDeleted = (u) => !!(u && u.permissions && u.permissions.deleted_at);
const findUser = async (id) => {
  const { data } = await supabase.from('users').select('id, username, full_name, role, active, permissions').eq('id', Number(id) || 0).maybeSingle();
  return data && !isDeleted(data) ? data : null;
};

// Perubahan akun dijalankan satu per satu, supaya dua admin yang saling menghapus di detik yang sama tidak
// sama-sama lolos pengecekan dan menyisakan nol admin.
let accountQueue = Promise.resolve();
const oneAtATime = (fn) => (req, res) => {
  const run = accountQueue.then(() => fn(req, res));
  accountQueue = run.catch(() => {});
  return run;
};
// true kalau masih ada admin aktif selain akun ini. Gagal dicek = dianggap tidak ada (ditolak).
async function otherAdminExists(id) {
  const { data, error } = await supabase.from('users').select('id').eq('role', 'admin').eq('active', true);
  return !error && (data || []).some((u) => u.id !== id);
}
const LAST_ADMIN_MSG = 'Ini admin aktif terakhir. Buat atau aktifkan admin lain dulu.';

// Pengecekan bersama untuk ubah role & hapus. Pelakunya juga dibaca ulang karena bisa saja baru diturunkan
// selagi menunggu giliran. Mengembalikan akun sasaran, atau null kalau jawabannya sudah dikirim.
async function loadTarget(req, res, selfMsg) {
  const [me, target] = await Promise.all([findUser(req.user.id), findUser(req.params.id)]);
  const deny = (code, error) => { res.status(code).json({ error }); return null; };
  if (!me || !me.active || me.role !== 'admin') return deny(403, 'Akun ini tidak punya akses untuk tindakan ini.');
  if (!target) return deny(404, 'User tidak ditemukan');
  if (target.id === me.id) return deny(400, selfMsg);
  if (target.permissions && target.permissions.todo_all === true && !hasTodoAll(me)) {
    return deny(403, 'Akun ini hanya bisa diatur oleh akun yang punya akses semua to-do list.');
  }
  return target;
}
async function protectTodoAll(req, res, next) {
  const target = await findUser(req.params.id);
  if (!target) return res.status(404).json({ error: 'User tidak ditemukan' }); // gagal dicek = ditolak
  if (target.permissions && target.permissions.todo_all === true && !hasTodoAll(await findUser(req.user.id))) {
    return res.status(403).json({ error: 'Akun ini hanya bisa diatur oleh akun yang punya akses semua to-do list.' });
  }
  next();
}

// List user yang bisa dipilih sebagai "packing oleh" (dipakai di dropdown halaman Tracking
// & Kirim Pesanan). Sengaja dibuka buat admin & CS (bukan cuma admin) karena Tracking juga
// bisa diakses CS -- tapi cuma expose id & nama, gak expose username/data sensitif lain.
router.get('/packers', requireAuth, requireRole('admin', 'cs'), async (req, res) => {
  const { data: users, error } = await supabase
    .from('users')
    .select('id, full_name, role')
    .in('role', ['packing', 'admin'])
    .eq('active', true)
    .order('full_name');
  if (error) return res.status(500).json({ error: 'Gagal mengambil daftar packer' });
  res.json({ users });
});

// List all users (admin only) -- termasuk permissions efektif (default role + override)
// biar UI Kelola Akun bisa nampilin toggle yang sesuai kondisi sebenarnya tiap akun.
router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { data: users, error } = await supabase
    .from('users')
    .select('id, username, full_name, role, active, permissions, created_at')
    .order('id');
  if (error) return res.status(500).json({ error: 'Gagal mengambil daftar user' });
  const enriched = users.filter((u) => !isDeleted(u)).map((u) => ({ ...u, effective_permissions: effectivePermissions(u) }));
  res.json({ users: enriched, default_permissions: DEFAULT_PERMISSIONS });
});

// Create user (admin only)
router.post('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { username, password, full_name, role } = req.body;
  if (!username || !password || !full_name || !role) {
    return res.status(400).json({ error: 'Semua kolom wajib diisi' });
  }
  if (!ROLES.includes(role)) {
    return res.status(400).json({ error: 'Role tidak valid' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password minimal 6 karakter' });
  }

  const { data: exists } = await supabase.from('users').select('id').eq('username', username).maybeSingle();
  if (exists) return res.status(409).json({ error: 'Username sudah dipakai' });

  const hash = bcrypt.hashSync(password, 10);
  const { data: inserted, error } = await supabase
    .from('users')
    .insert({ username, password_hash: hash, full_name, role })
    .select('id')
    .single();

  if (error) return res.status(500).json({ error: 'Gagal membuat user' });
  res.json({ id: inserted.id });
});

// Atur permission granular per akun (admin only) -- ini yang bikin "sub account bisa
// di-adjust sesuai kebutuhan". body: { permissions: { view_stock, adjust_stock,
// manage_products, manage_users } } -- cuma key yang dikirim yang di-override, key lain
// tetap ikut default role (lihat effectivePermissions() di auth.js).
router.patch('/:id/permissions', requireAuth, requireRole('admin'), async (req, res) => {
  const incoming = req.body.permissions;
  if (!incoming || typeof incoming !== 'object') {
    return res.status(400).json({ error: 'Data izin akses wajib diisi' });
  }
  const ALLOWED_KEYS = ['view_stock', 'adjust_stock', 'manage_products', 'manage_users'];
  const cleaned = {};
  for (const key of ALLOWED_KEYS) {
    if (key in incoming) cleaned[key] = !!incoming[key];
  }

  if ('todo_all' in incoming) {
    if (!hasTodoAll(await findUser(req.user.id))) return res.status(403).json({ error: 'Akun kamu tidak bisa mengatur akses to-do list.' });
    if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'Akses to-do list akun sendiri tidak bisa diubah.' });
    cleaned.todo_all = incoming.todo_all === true;
  }

  const target = await findUser(req.params.id);
  if (!target) return res.status(404).json({ error: 'User tidak ditemukan' });

  const merged = { ...(target.permissions || {}), ...cleaned };
  const { data: updated, error } = await supabase
    .from('users')
    .update({ permissions: merged })
    .eq('id', target.id)
    .select('id, username, full_name, role, permissions')
    .single();
  if (error) return res.status(500).json({ error: 'Gagal memperbarui izin akses: ' + error.message });
  forgetAccount(target.id);

  res.json({ user: { ...updated, effective_permissions: effectivePermissions(updated) } });
});

// Deactivate / reactivate user (admin only)
router.patch('/:id/active', requireAuth, requireRole('admin'), protectTodoAll, oneAtATime(async (req, res) => {
  const { active } = req.body;
  const target = await findUser(req.params.id); // dibaca ulang: bisa saja baru dihapus selagi menunggu giliran
  if (!target) return res.status(404).json({ error: 'User tidak ditemukan' });
  if (!active && target.role === 'admin' && target.active && !(await otherAdminExists(target.id))) return res.status(409).json({ error: LAST_ADMIN_MSG });
  const { error } = await supabase.from('users').update({ active: !!active }).eq('id', req.params.id);
  if (error) return res.status(500).json({ error: 'Gagal memperbarui status user' });
  forgetAccount(target.id);
  res.json({ ok: true });
}));

// Ubah role (admin only). body: { role }. Izin khusus akun (Atur Akses, akses to-do list) dikembalikan ke bawaan
// role baru, supaya izin dari role lama tidak terbawa.
router.patch('/:id/role', requireAuth, requireRole('admin'), oneAtATime(async (req, res) => {
  const role = req.body && req.body.role;
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Role tidak valid' });
  const target = await loadTarget(req, res, 'Role akun sendiri tidak bisa diubah. Minta admin lain.');
  if (!target) return;
  if (target.role === role) return res.json({ ok: true, role });
  if (target.role === 'admin' && !(await otherAdminExists(target.id))) return res.status(409).json({ error: LAST_ADMIN_MSG });
  const { error } = await supabase.from('users').update({ role, permissions: {} }).eq('id', target.id);
  if (error) return res.status(500).json({ error: 'Gagal mengubah role' });
  forgetAccount(target.id);
  res.json({ ok: true, role });
}));

// Hapus akun (admin only). Riwayat scan dan data lain tidak disentuh, lihat isDeleted() di atas.
router.delete('/:id', requireAuth, requireRole('admin'), oneAtATime(async (req, res) => {
  const target = await loadTarget(req, res, 'Akun sendiri tidak bisa dihapus. Minta admin lain.');
  if (!target) return;
  if (target.role === 'admin' && !(await otherAdminExists(target.id))) return res.status(409).json({ error: LAST_ADMIN_MSG });
  const { error } = await supabase.from('users').update({
    active: false,
    username: `${target.username}#dihapus-${target.id}`,
    permissions: { deleted_at: new Date().toISOString(), deleted_by: req.user.id },
  }).eq('id', target.id);
  if (error) return res.status(500).json({ error: 'Gagal menghapus akun' });
  forgetAccount(target.id);
  res.json({ ok: true });
}));

// Reset password (admin only)
router.post('/:id/reset-password', requireAuth, requireRole('admin'), protectTodoAll, async (req, res) => {
  const { new_password } = req.body;
  if (!new_password || new_password.length < 6) {
    return res.status(400).json({ error: 'Password baru minimal 6 karakter' });
  }
  const hash = bcrypt.hashSync(new_password, 10);
  const { error } = await supabase.from('users').update({ password_hash: hash }).eq('id', req.params.id);
  if (error) return res.status(500).json({ error: 'Gagal reset password' });
  res.json({ ok: true });
});

module.exports = router;
