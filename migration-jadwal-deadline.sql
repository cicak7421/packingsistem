-- Flowmua: deadline To-Do List + pengingat tiap 2 jam (jalankan sesudah migration-jadwal-akses.sql).
-- Aman dijalankan ulang.
alter table admin_tasks add column if not exists deadline timestamptz;
alter table admin_tasks add column if not exists reminded_at timestamptz; -- kapan pengingat terakhir dikirim
create index if not exists idx_admin_tasks_deadline on admin_tasks(deadline) where status in ('belum', 'proses');

-- Perangkat yang menyalakan notifikasi browser.
create table if not exists push_subs (
  endpoint text primary key,
  user_id integer not null references users(id) on delete cascade,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_push_subs_user on push_subs(user_id);

-- Kunci pengirim notifikasi (VAPID). Dibuat otomatis oleh server saat pertama dipakai, cukup satu baris.
create table if not exists push_config (
  id integer primary key check (id = 1),
  public_key text not null,
  private_key text not null
);

-- Hanya server (service_role) yang boleh mengakses.
alter table push_subs enable row level security;
alter table push_config enable row level security;
revoke all on push_subs, push_config from anon, authenticated;
grant all on push_subs, push_config to service_role;
notify pgrst, 'reload schema';
