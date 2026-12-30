-- Flowmua: Invoice penjualan offline + catatan sablon (menu "Invoice & Sablon").
-- Cara pakai: Supabase -> SQL Editor -> New Query -> paste semua isi file ini -> Run.
-- Aman dijalankan ulang (pakai IF NOT EXISTS).

create table if not exists offline_orders (
  id serial primary key,
  jenis text not null default 'invoice' check (jenis in ('invoice', 'sablon')), -- 'sablon' = catatan sablon tanpa invoice
  nomor integer unique,                            -- 1016 = INV-01016; kosong untuk jenis 'sablon'
  tanggal date not null,
  customer text not null default '',
  hp text not null default '',
  alamat text not null default '',
  sales text not null default '',
  metode text not null default 'Transfer',
  status text not null default 'belum' check (status in ('belum', 'lunas')),
  catatan text not null default '',                -- catatan internal, tidak dicetak di invoice
  items jsonb not null default '[]'::jsonb,        -- [{ "sku", "nama", "qty", "harga", "warna": [2, 1] }]; warna = jumlah warna sablon tiap sisi, [] = tanpa sablon
  tarif_sablon integer not null,                   -- Rp per pcs per sisi per warna, dikunci saat disimpan
  subtotal bigint not null default 0,
  diskon_tipe text not null default 'rp' check (diskon_tipe in ('rp', 'persen')),
  diskon_nilai numeric not null default 0,
  diskon bigint not null default 0,                -- hasil hitungan dalam rupiah
  ongkir bigint not null default 0,
  total bigint not null default 0,
  sablon_pcs integer not null default 0,           -- jumlah tas yang disablon
  sablon_cetak integer not null default 0,         -- pcs x jumlah warna di semua sisi
  sablon_biaya bigint not null default 0,          -- sablon_cetak x tarif_sablon, sebelum diskon
  batal boolean not null default false,
  created_by integer references users(id),
  updated_by integer references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((jenis = 'invoice') = (nomor is not null))
);

create index if not exists idx_offline_orders_tanggal on offline_orders(tanggal);

-- Hanya server (service_role) yang boleh mengakses.
alter table offline_orders enable row level security;
revoke all on offline_orders from anon, authenticated;
grant all on offline_orders to service_role;
revoke all on sequence offline_orders_id_seq from anon, authenticated;
grant usage, select on sequence offline_orders_id_seq to service_role;
