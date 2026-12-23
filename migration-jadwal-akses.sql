-- Flowmua: akses To-Do List per akun (jalankan sesudah migration-jadwal-progress.sql).
-- Akun dengan izin todo_all melihat dan mengatur semua tugas. Admin lain hanya melihat tugasnya sendiri.
-- Aman dijalankan ulang.
alter table admin_tasks add column if not exists orang_id integer references users(id) on delete set null; -- akun yang mengerjakan (kosong = nama bebas tanpa akun)
create index if not exists idx_admin_tasks_orang on admin_tasks(orang_id);

-- Tugas lama: sambungkan ke akun aktif yang namanya sama, hanya kalau cocok persis satu akun.
update admin_tasks t set orang_id = u.id
from users u
where t.orang_id is null and u.active and lower(trim(u.full_name)) = lower(trim(t.orang))
  and (select count(*) from users x where x.active and lower(trim(x.full_name)) = lower(trim(t.orang))) = 1;

update users set permissions = coalesce(permissions, '{}'::jsonb) || '{"todo_all": true}'::jsonb
where role = 'admin' and lower(username) in ('adrian', 'boss');
notify pgrst, 'reload schema';
