const { createClient } = require('@supabase/supabase-js');

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !serviceKey) {
  console.error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum di-set di environment variables.');
}

// ---------- Sambungan ke database dijaga tetap terbuka ----------
// Bawaan Node.js menutup sambungan yang menganggur 4 detik. Di server yang hidup terus (Hostinger)
// itu berarti hampir tiap request harus "kenalan" ulang dengan Supabase (TCP + TLS, 2-3 kali bolak-
// balik ke luar negeri) sebelum query pertamanya jalan. Di sini sambungan ditahan sampai 2 menit, dan
// cron memanggil /api/health tiap menit, jadi selalu ada sambungan hangat yang siap dipakai.
// Di Vercel (serverless) tidak dipakai: proses di sana memang dibekukan di antara request.
function keepAliveFetch() {
  if (process.env.VERCEL || process.env.DB_KEEPALIVE === '0') return undefined;
  try {
    const { Agent, fetch: undiciFetch } = require('undici');
    const agent = new Agent({
      keepAliveTimeout: 120000,     // tahan sambungan menganggur selama 2 menit
      keepAliveMaxTimeout: 600000,
      connections: 24,              // maksimal sambungan bersamaan ke Supabase
      connect: { timeout: 10000 },
    });
    return (input, init) => undiciFetch(input, { ...init, dispatcher: agent });
  } catch (e) {
    console.error('[supabase] keep-alive tidak aktif, pakai fetch bawaan:', e.message);
    return undefined;
  }
}
const customFetch = keepAliveFetch();

// Pakai service role key (bukan anon key) karena ini jalan di server (backend),
// bukan di browser. Service role otomatis bypass Row Level Security.
const supabase = createClient(url, serviceKey, {
  auth: { persistSession: false },
  ...(customFetch ? { global: { fetch: customFetch } } : {}),
});

module.exports = supabase;
