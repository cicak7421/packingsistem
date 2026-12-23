-- Flowmua: To-Do List khusus admin (jadwal kerja tim, kerjaan umum).
-- Tidak terkait pesanan / resi, dan terpisah dari "Tugas CS" (migration-todo.sql).
-- Cara pakai: Supabase -> SQL Editor -> New Query -> paste semua isi file ini -> Run.
-- Aman dijalankan ulang (pakai IF NOT EXISTS).

create table if not exists admin_tasks (
  id serial primary key,
  judul text not null,
  deskripsi text not null default '',
  orang text not null default '',                 -- nama yang mengerjakan (bebas, tidak harus punya akun); kosong = belum ditentukan
  tanggal date not null,                          -- tanggal pengerjaan
  jam text,                                       -- opsional, "HH:MM"
  kategori text not null default 'Lainnya',
  prioritas text not null default 'normal' check (prioritas in ('rendah', 'normal', 'penting')),
  status text not null default 'belum' check (status in ('belum', 'proses', 'selesai')),
  ulang text not null default 'tidak' check (ulang in ('tidak', 'harian', 'mingguan', 'bulanan')),
  ulang_tgl integer,                              -- tanggal acuan untuk ulang bulanan (31 tetap 31 walau lewat Februari)
  links jsonb not null default '[]'::jsonb,       -- [{ "label": "...", "url": "https://..." }]
  checklist jsonb not null default '[]'::jsonb,   -- [{ "text": "...", "done": false }]
  files jsonb not null default '[]'::jsonb,       -- [{ "id": "...", "name": "brief.pdf", "size": 1234, "image": false }]; isinya di disk Hostinger
  next_id integer references admin_tasks(id) on delete set null, -- tugas berikutnya kalau berulang
  done_at timestamptz,
  done_by integer references users(id),
  created_by integer references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_admin_tasks_tanggal on admin_tasks(status, tanggal);

-- Hanya server (service_role) yang boleh mengakses. RLS aktif tanpa policy + izin dicabut
-- = tertutup total buat anon key maupun akun login Supabase.
alter table admin_tasks enable row level security;
revoke all on admin_tasks from anon, authenticated;
grant all on admin_tasks to service_role;
revoke all on sequence admin_tasks_id_seq from anon, authenticated;
grant usage, select on sequence admin_tasks_id_seq to service_role;
