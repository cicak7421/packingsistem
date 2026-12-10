const express = require('express');
const supabase = require('../supabase');
const { requireAuth, requireRole } = require('../auth');

// ---------- To-Do List CS ----------
// Tugas yang dioper antar CS (mis. paket hilang, komplain, follow up). Khusus admin & CS:
// akun packing / inventory tidak bisa melihat maupun mengubah. Tabel: migration-todo.sql.

const router = express.Router();
const staff = [requireAuth, requireRole('admin', 'cs')];

const KATEGORI = ['Paket hilang', 'Komplain pembeli', 'Retur / refund', 'Follow up', 'Lainnya'];
const MISSING_MSG = 'Tabel to-do belum ada di database. Jalankan migration-todo.sql di Supabase SQL Editor.';
const isMissing = (err) => /cs_todos/i.test(String((err && err.message) || '')) && /(does not exist|schema cache|could not find)/i.test(String((err && err.message) || ''));
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const MAX_NOTES = 200;

async function staffList() {
  const { data } = await supabase.from('users').select('id, full_name, role, active').in('role', ['admin', 'cs']).order('full_name');
  return (data || []).filter((u) => u.active !== false).map((u) => ({ id: u.id, name: u.full_name, role: u.role }));
}

async function validAssignee(id) {
  if (id === null || id === undefined || id === '') return { ok: true, value: null };
  const n = parseInt(id, 10);
  if (!Number.isInteger(n)) return { ok: false };
  const { data } = await supabase.from('users').select('id, role, active').eq('id', n).maybeSingle();
  if (!data || !['admin', 'cs'].includes(data.role) || data.active === false) return { ok: false };
  return { ok: true, value: n };
}

const view = (t, names) => ({
  id: t.id,
  judul: t.judul,
  kategori: t.kategori,
  prioritas: t.prioritas === 'penting' ? 'penting' : 'normal',
  no_pesanan: t.no_pesanan || '',
  assigned_to: t.assigned_to || null,
  assigned_name: t.assigned_to ? names[t.assigned_to] || 'Akun dihapus' : null,
  done: !!t.done,
  done_at: t.done_at || null,
  done_by_name: t.done_by ? names[t.done_by] || null : null,
  catatan: Array.isArray(t.catatan) ? t.catatan : [],
  created_by: t.created_by || null,
  created_by_name: t.created_by ? names[t.created_by] || null : null,
  created_at: t.created_at,
  updated_at: t.updated_at,
});

// Daftar tugas. Query: status = open (bawaan) | done | all, q = cari judul / No. Pesanan / catatan.
// Tugas belum selesai: penting dulu, lalu yang terlama. Selesai: yang terbaru diselesaikan dulu (maks 300).
router.get('/', ...staff, async (req, res) => {
  const status = ['open', 'done', 'all'].includes(req.query.status) ? req.query.status : 'open';
  let query = supabase.from('cs_todos').select('*');
  if (status === 'open') query = query.eq('done', false).order('created_at', { ascending: true });
  else if (status === 'done') query = query.eq('done', true).order('done_at', { ascending: false, nullsFirst: false });
  else query = query.order('done', { ascending: true }).order('created_at', { ascending: false });
  const { data, error } = await query.limit(status === 'open' ? 1000 : 300);
  const users = await staffList();
  if (error) {
    if (isMissing(error)) return res.json({ ready: false, message: MISSING_MSG, todos: [], users, kategori: KATEGORI, counts: { open: 0, mine: 0, penting: 0, done_today: 0 } });
    return res.status(500).json({ error: 'Gagal mengambil to-do: ' + error.message });
  }

  const ids = new Set();
  (data || []).forEach((t) => [t.assigned_to, t.done_by, t.created_by].forEach((x) => x && ids.add(x)));
  const names = Object.fromEntries(users.map((u) => [u.id, u.name]));
  const missing = [...ids].filter((id) => !names[id]);
  if (missing.length) {
    const { data: more } = await supabase.from('users').select('id, full_name').in('id', missing);
    (more || []).forEach((u) => { names[u.id] = u.full_name; });
  }

  let todos = (data || []).map((t) => view(t, names));
  const q = text(req.query.q, 80).toLowerCase();
  if (q) todos = todos.filter((t) => [t.judul, t.no_pesanan, t.kategori, ...t.catatan.map((n) => n.text)].some((s) => String(s || '').toLowerCase().includes(q)));
  if (status === 'open') todos.sort((a, b) => (a.prioritas === b.prioritas ? 0 : a.prioritas === 'penting' ? -1 : 1));

  // Hitungan buat kartu ringkasan (selalu dari semua tugas, bukan cuma filter yang lagi dipakai).
  const startToday = new Date(new Date(new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10) + 'T00:00:00Z').getTime() - 7 * 3600e3).toISOString();
  const [{ data: openRows }, { count: doneToday }] = await Promise.all([
    supabase.from('cs_todos').select('assigned_to, prioritas').eq('done', false).limit(5000),
    supabase.from('cs_todos').select('id', { count: 'exact', head: true }).eq('done', true).gte('done_at', startToday),
  ]);
  const open = openRows || [];
  const counts = {
    open: open.length,
    mine: open.filter((t) => t.assigned_to === req.user.id).length,
    penting: open.filter((t) => t.prioritas === 'penting').length,
    done_today: doneToday || 0,
  };
  res.json({ ready: true, todos, users, kategori: KATEGORI, counts, me: req.user.id });
});

// Tambah tugas. Body: { judul, kategori, prioritas, no_pesanan, assigned_to, catatan }
router.post('/', ...staff, async (req, res) => {
  const b = req.body || {};
  const judul = text(b.judul, 160);
  if (!judul) return res.status(400).json({ error: 'Judul tugas wajib diisi' });
  const who = await validAssignee(b.assigned_to);
  if (!who.ok) return res.status(400).json({ error: 'Akun tujuan tidak valid. Pilih akun CS atau admin yang aktif.' });
  const note = text(b.catatan, 1000);
  const now = new Date().toISOString();
  const row = {
    judul,
    kategori: KATEGORI.includes(b.kategori) ? b.kategori : 'Lainnya',
    prioritas: b.prioritas === 'penting' ? 'penting' : 'normal',
    no_pesanan: text(b.no_pesanan, 60) || null,
    assigned_to: who.value,
    catatan: note ? [{ by: req.user.id, name: req.user.full_name, at: now, text: note }] : [],
    created_by: req.user.id,
    created_at: now,
    updated_at: now,
  };
  const { data, error } = await supabase.from('cs_todos').insert(row).select('id').single();
  if (error) return res.status(500).json({ error: isMissing(error) ? MISSING_MSG : 'Gagal menyimpan tugas: ' + error.message });
  res.json({ ok: true, id: data.id });
});

// Ubah tugas: centang selesai / buka lagi, oper ke CS lain, ganti judul / kategori / prioritas.
// Body (semua opsional): { done, assigned_to, judul, kategori, prioritas, no_pesanan }
router.patch('/:id', ...staff, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID tugas tidak valid' });
  const b = req.body || {};
  const { data: cur, error: gErr } = await supabase.from('cs_todos').select('*').eq('id', id).maybeSingle();
  if (gErr) return res.status(500).json({ error: isMissing(gErr) ? MISSING_MSG : 'Gagal mencari tugas' });
  if (!cur) return res.status(404).json({ error: 'Tugas tidak ditemukan' });

  const now = new Date().toISOString();
  const patch = { updated_at: now };
  const log = [];
  if ('done' in b) {
    const done = !!b.done;
    patch.done = done;
    patch.done_at = done ? now : null;
    patch.done_by = done ? req.user.id : null;
  }
  if ('assigned_to' in b) {
    const who = await validAssignee(b.assigned_to);
    if (!who.ok) return res.status(400).json({ error: 'Akun tujuan tidak valid. Pilih akun CS atau admin yang aktif.' });
    if (who.value !== (cur.assigned_to || null)) {
      patch.assigned_to = who.value;
      let name = 'semua CS';
      if (who.value) {
        const { data: u } = await supabase.from('users').select('full_name').eq('id', who.value).maybeSingle();
        name = u ? u.full_name : 'akun lain';
      }
      log.push(`Dioper ke ${name}`);
    }
  }
  if ('judul' in b) { const j = text(b.judul, 160); if (!j) return res.status(400).json({ error: 'Judul tugas wajib diisi' }); patch.judul = j; }
  if ('kategori' in b) patch.kategori = KATEGORI.includes(b.kategori) ? b.kategori : 'Lainnya';
  if ('prioritas' in b) patch.prioritas = b.prioritas === 'penting' ? 'penting' : 'normal';
  if ('no_pesanan' in b) patch.no_pesanan = text(b.no_pesanan, 60) || null;
  if (log.length) {
    const notes = Array.isArray(cur.catatan) ? cur.catatan : [];
    patch.catatan = [...notes, ...log.map((t) => ({ by: req.user.id, name: req.user.full_name, at: now, text: t, system: true }))].slice(-MAX_NOTES);
  }

  const { error } = await supabase.from('cs_todos').update(patch).eq('id', id);
  if (error) return res.status(500).json({ error: 'Gagal mengubah tugas: ' + error.message });
  res.json({ ok: true });
});

// Tambah catatan ke tugas. Body: { text }
router.post('/:id/notes', ...staff, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID tugas tidak valid' });
  const note = text((req.body || {}).text, 1000);
  if (!note) return res.status(400).json({ error: 'Catatan kosong' });
  const { data: cur, error: gErr } = await supabase.from('cs_todos').select('catatan').eq('id', id).maybeSingle();
  if (gErr) return res.status(500).json({ error: isMissing(gErr) ? MISSING_MSG : 'Gagal mencari tugas' });
  if (!cur) return res.status(404).json({ error: 'Tugas tidak ditemukan' });
  const now = new Date().toISOString();
  const catatan = [...(Array.isArray(cur.catatan) ? cur.catatan : []), { by: req.user.id, name: req.user.full_name, at: now, text: note }].slice(-MAX_NOTES);
  const { error } = await supabase.from('cs_todos').update({ catatan, updated_at: now }).eq('id', id);
  if (error) return res.status(500).json({ error: 'Gagal menyimpan catatan: ' + error.message });
  res.json({ ok: true, catatan });
});

// Hapus tugas: admin, atau CS yang membuatnya.
router.delete('/:id', ...staff, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID tugas tidak valid' });
  const { data: cur } = await supabase.from('cs_todos').select('created_by').eq('id', id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Tugas tidak ditemukan' });
  if (req.user.role !== 'admin' && cur.created_by !== req.user.id) return res.status(403).json({ error: 'Tugas tidak bisa dihapus. Hanya admin atau pembuat tugas yang berhak menghapus.' });
  const { error } = await supabase.from('cs_todos').delete().eq('id', id);
  if (error) return res.status(500).json({ error: 'Gagal menghapus tugas: ' + error.message });
  res.json({ ok: true });
});

module.exports = router;
