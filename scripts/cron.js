// Tugas terjadwal buat hosting Node.js biasa (Hostinger). Dijalankan oleh Cron Jobs di hPanel:
//
//   node scripts/cron.js resi      <- TIAP MENIT (* * * * *)
//   node scripts/cron.js cleanup   <- sekali sehari
//
// "resi" punya dua mode, dipilih otomatis:
//   - CEPAT (tiap menit, jam 06.00-23.00 WIB): cuma kurir yang punya jalur cek GRATIS -- SPX
//     (spx.co.id) dan J&T Cargo (jtcargo). Pesanan yang SUDAH di-packing dicek tiap menit, jadi
//     begitu kurir scan paketnya, status pindah ke "dikirim" paling lama ~1 menit kemudian. Yang
//     belum di-packing dicek tiap 5 menit. BinderByte (berbayar) TIDAK pernah dipakai di mode ini.
//   - LENGKAP (tiap ~10 menit, 24 jam): sama persis dengan jadwal lama -- semua kurir + pantau
//     paket SPX yang sudah dikirim sampai "diterima".
//
// Environment variable: cron Hostinger TIDAK otomatis membawa variabel milik website, jadi skrip
// ini memuat sendiri file hbuilds/config/.env (tempat Hostinger menyimpan variabel website).
// Bisa juga dimuat dari perintah cron-nya: node --env-file=/home/uXXXX/domains/DOMAIN/hbuilds/config/.env ...
const fs = require('fs');
const os = require('os');
const path = require('path');

function loadHostEnv() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  // Skrip ini ada di hbuilds/versions/<build>/nodejs/scripts -> config ada di hbuilds/config/.env
  const here = fs.realpathSync(__dirname);
  const candidates = [
    path.resolve(here, '../../../../config/.env'),
    path.resolve(here, '../../../config/.env'),
    path.resolve(here, '../.env'),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      if (typeof process.loadEnvFile === 'function') process.loadEnvFile(file);
      else {
        for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
          const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
          if (!m || process.env[m[1]] !== undefined) continue;
          process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
        }
      }
      if (process.env.SUPABASE_URL) return;
    } catch (e) { /* coba kandidat berikutnya */ }
  }
}
loadHostEnv();

const FAST_FROM_HOUR_WIB = Number(process.env.CRON_SPX_FAST_FROM_HOUR || 6);
const FAST_TO_HOUR_WIB = Number(process.env.CRON_SPX_FAST_TO_HOUR || 23);
const FULL_EVERY_MIN = Number(process.env.CRON_RESI_FULL_EVERY_MINUTES || 10);
const UNPACKED_RECHECK_MIN = Number(process.env.CRON_SPX_UNPACKED_RECHECK_MINUTES || 5);
const BACKOFF_MIN = 10; // kalau kurir menolak banyak permintaan sekaligus, istirahat dulu segini menit
const PAID_BLOCK_HOURS = 3; // kalau BinderByte menolak (saldo habis), jangan dicoba lagi selama segini jam
// Alamat website sendiri, dipanggil tiap menit supaya proses Node.js di Hostinger tetap "hangat"
// (Hostinger mematikan proses yang lama tidak dikunjungi; pengunjung pertama jadi menunggu lama).
const APP_URL = String(process.env.APP_URL || 'https://packingsistem.my.id').replace(/\/+$/, '');

async function keepWarm() {
  if (process.env.CRON_KEEP_WARM === '0') return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  const t0 = Date.now();
  try {
    const res = await fetch(`${APP_URL}/api/health`, { signal: ctrl.signal, headers: { 'User-Agent': 'flowmua-cron' } });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, ms: Date.now() - t0, db_ms: body.db_ms ?? null };
  } catch (e) {
    return { error: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally {
    clearTimeout(timer);
  }
}
const RUN_BUDGET_MS = 42000; // tiap run harus selesai sebelum menit berikutnya
const HARD_LIMIT_MS = 55000;

// Catatan kecil antar-run (kapan terakhir run lengkap, lagi jalan atau tidak, lagi istirahat atau tidak).
const STATE_FILE = path.join(os.homedir() || os.tmpdir(), '.flowmua-cron-state.json');
function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch (e) { return {}; }
}
function writeState(patch) {
  const next = { ...readState(), ...patch };
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(next)); } catch (e) { /* tanpa state pun tetap jalan */ }
  return next;
}
const log = (obj) => console.log(JSON.stringify({ at: new Date().toISOString(), ...obj }));

// Gagal yang tandanya kurir lagi membatasi / susah dihubungi (bukan sekadar "resi belum ada riwayat").
const BLOCKED_RE = /HTTP (403|429|5\d\d)|non-JSON|timeout|Gagal menghubungi|fetch failed/i;

// Pengingat deadline To-Do List (api/_lib/reminders.js mengatur jam & jarak 2 jamnya). Gagal di sini tidak
// boleh mengganggu cek resi.
async function remind() {
  try {
    const r = await require('../api/_lib/reminders').runReminders();
    if (r.tasks) log({ job: 'reminders', ...r });
  } catch (e) { log({ job: 'reminders', error: e.message }); }
}

async function jobResi() {
  const now = Date.now();
  const state = readState();
  const [warm] = await Promise.all([keepWarm(), remind()]); // selalu, termasuk di luar jam cek cepat
  if (state.runningSince && now - state.runningSince < HARD_LIMIT_MS) return log({ job: 'resi', skipped: 'run sebelumnya masih jalan', warm });

  const wibHour = new Date(now + 7 * 3600000).getUTCHours();
  const fastHours = wibHour >= FAST_FROM_HOUR_WIB && wibHour < FAST_TO_HOUR_WIB;
  const fullDue = !state.lastFullAt || now - state.lastFullAt >= FULL_EVERY_MIN * 60000 - 20000;
  const resting = state.blockedUntil && now < state.blockedUntil;
  if (!fullDue && (!fastHours || resting)) return log({ job: 'resi', skipped: resting ? 'istirahat dulu, kurir tadi banyak menolak' : 'di luar jam cek cepat', warm });

  const { runResiSync } = require('../api/_lib/resiSync');
  const mode = fullDue ? 'lengkap' : 'cepat';
  writeState({ runningSince: now });
  let results;
  try {
    results = fullDue
      ? await runResiSync({
        // Kurir berbayar (BinderByte): cuma di jam kerja kurir, dan dijeda kalau saldonya habis.
        skipPaid: !fastHours || (state.paidBlockedUntil && now < state.paidBlockedUntil),
        maxPickup: Number(process.env.CRON_RESI_MAX_PER_RUN || 150),
        maxTransit: Number(process.env.CRON_RESI_TRANSIT_PER_RUN || 60),
        timeBudgetMs: RUN_BUDGET_MS, concurrency: Number(process.env.CRON_RESI_CONCURRENCY || 8), requestTimeoutMs: 6000,
      })
      : await runResiSync({
        spxOnly: true, maxPickup: 400, maxTransit: 0, unpackedRecheckMinutes: UNPACKED_RECHECK_MIN,
        timeBudgetMs: RUN_BUDGET_MS, concurrency: Number(process.env.CRON_RESI_CONCURRENCY || 8), requestTimeoutMs: 5000,
      });
  } finally {
    writeState({ runningSince: 0, ...(fullDue ? { lastFullAt: now } : {}) });
  }

  const { changes, ...summary } = results;
  // Banyak permintaan ditolak sekaligus = kemungkinan kurir lagi membatasi; jangan ditembak terus tiap
  // menit. Cuma dinilai di mode cepat (di mode lengkap, gagal bisa dari BinderByte yang saldonya habis).
  const blocked = Object.entries(summary.failure_reasons || {}).reduce((n, [msg, c]) => n + (BLOCKED_RE.test(msg) ? c : 0), 0);
  if (!fullDue && blocked >= 10 && blocked > summary.checked) writeState({ blockedUntil: Date.now() + BACKOFF_MIN * 60000 });
  if (summary.binderbyte_blocked) writeState({ paidBlockedUntil: Date.now() + PAID_BLOCK_HOURS * 3600000 });
  log({ job: 'resi', mode, ...summary, warm, changed: (changes || []).map((c) => `${c.no_resi}:${c.status}`) });
}

async function jobCleanup() {
  const { purgeOldOrders } = require('../api/_lib/cleanup');
  log({ job: 'cleanup', ...(await purgeOldOrders({ timeBudgetMs: 120000 })) });
}

(async () => {
  const job = process.argv[2];
  if (job !== 'resi' && job !== 'cleanup') {
    console.error('Pemakaian: node scripts/cron.js resi | cleanup');
    process.exit(2);
  }
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY belum terbaca. Isi di hPanel > Variabel environment, atau tambahkan --env-file=.../hbuilds/config/.env di perintah cron.');
    process.exit(1);
  }
  // Pengaman: run "resi" gak boleh numpuk dengan run menit berikutnya.
  if (job === 'resi') setTimeout(() => { log({ job, error: 'dihentikan paksa, melewati batas waktu' }); process.exit(1); }, HARD_LIMIT_MS).unref();
  try {
    await (job === 'resi' ? jobResi() : jobCleanup());
    process.exit(0);
  } catch (e) {
    log({ job, error: e.message });
    process.exit(1);
  }
})();
