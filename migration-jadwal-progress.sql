-- Flowmua: tahapan progress To-Do List admin (jalankan sesudah migration-jadwal-admin.sql).
-- Tahap: belum (Penugasan) -> proses (Pengerjaan) -> cek (Pengecekan) -> selesai.
-- Aman dijalankan ulang.
alter table admin_tasks drop constraint if exists admin_tasks_status_check;
alter table admin_tasks add constraint admin_tasks_status_check check (status in ('belum', 'proses', 'cek', 'selesai'));
alter table admin_tasks add column if not exists riwayat jsonb not null default '[]'::jsonb; -- [{ "status": "proses", "at": "...", "by": "Adrian" }]
notify pgrst, 'reload schema';
