-- Flowmua — To-Do List CS (oper tugas antar CS, khusus admin & CS)
-- Cara pakai: Supabase -> SQL Editor -> New Query -> paste semua isi file ini -> Run.
-- Aman dijalankan ulang (pakai IF NOT EXISTS).

create table if not exists cs_todos (
  id serial primary key,
  judul text not null,
  kategori text not null default 'Lainnya',      -- Paket hilang, Komplain pembeli, Retur / refund, Follow up, Lainnya
  prioritas text not null default 'normal',      -- normal | penting
  no_pesanan text,                               -- opsional: No. Pesanan / No. Resi terkait
  assigned_to integer references users(id),      -- dioper ke CS ini; kosong = semua CS
  done boolean not null default false,
  done_at timestamptz,
  done_by integer references users(id),
  catatan jsonb not null default '[]'::jsonb,    -- [{ "by": 3, "name": "Rina", "at": "...", "text": "..." }]
  created_by integer references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_cs_todos_open on cs_todos(done, created_at desc);
create index if not exists idx_cs_todos_assigned on cs_todos(assigned_to) where done = false;

-- Diakses lewat server (service_role) saja; RLS aktif tanpa policy = tertutup buat anon key.
alter table cs_todos enable row level security;
