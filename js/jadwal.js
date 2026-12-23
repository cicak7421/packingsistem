// Tab "To-Do List" di dashboard: jadwal kerja tim, KHUSUS ADMIN. Backend: api/_lib/routes/jadwal.js.
// Penguncian sebenarnya ada di server; di sini tampilannya cuma dibuat kalau yang login admin.
// Dimuat setelah dashboard.js, jadi boleh pakai helper-nya (api, user, toast, initials).
(function () {
  'use strict';

  const panel = document.getElementById('panel-jadwal');
  if (!panel || typeof user === 'undefined' || !user || user.role !== 'admin') return;

  const MAX_FILES = 10;
  const MAX_FILE_MB = 25;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const say = (msg, type) => { if (typeof toast === 'function') toast(msg, type || 'info'); };
  const $ = (id) => document.getElementById(id);
  const icon = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const I = {
    check: '<path d="m5 12 5 5 9-10"/>', down: '<path d="m6 9 6 6 6-6"/>', left: '<path d="m15 6-6 6 6 6"/>', right: '<path d="m9 6 6 6-6 6"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="m7 22-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', x: '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>',
    file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/>',
  };

  // ---------- Tanggal (kalender WIB, "YYYY-MM-DD") ----------
  const wib = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);
  const now = () => wib(Date.now());
  const addDays = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
  const fmt = (s, o) => new Date(s + 'T00:00:00Z').toLocaleDateString('id-ID', { timeZone: 'UTC', ...o });
  const longDate = (s) => fmt(s, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const weekStart = (s) => addDays(s, -((new Date(s + 'T00:00:00Z').getUTCDay() + 6) % 7)); // Senin
  const monthEnd = (s) => { const [y, m] = s.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
  const moveMonth = (ym, n) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7); };

  const state = {
    view: 'daftar', status: 'aktif', periode: 'semua', from: '', to: '', orang: '', kategori: '', q: '', // view: daftar | orang | kalender
    month: now().slice(0, 7), day: now(), today: now(), tasks: [], people: [], kategoriList: [], open: new Set(), ready: true, loaded: false, seq: 0, prog: 'minggu', all: false, me: '', // all = boleh melihat tugas semua orang (ditentukan server)
  };
  const STATUS = { belum: 'Penugasan', proses: 'Pengerjaan', cek: 'Pengecekan', selesai: 'Selesai' };
  const STAGES = Object.keys(STATUS);
  const PRIO = { rendah: 'Rendah', normal: 'Normal', penting: 'Penting' };
  const ULANG = { tidak: 'Tidak berulang', harian: 'Setiap hari', mingguan: 'Setiap minggu', bulanan: 'Setiap bulan' };
  // Terlambat = lewat deadline. Tugas tanpa deadline dianggap harus beres di tanggalnya.
  const isLate = (t) => t.status !== 'selesai' && (t.deadline ? Date.parse(t.deadline) < Date.now() : t.tanggal < state.today);
  const isRunning = (t) => t.status !== 'selesai' && t.tanggal < state.today && !isLate(t); // sudah mulai, deadline belum lewat
  const isToday = (t) => t.tanggal === state.today || isRunning(t);
  const local = (iso) => new Date(Date.parse(iso) + 7 * 3600e3).toISOString().slice(0, 16); // jam WIB untuk input datetime-local
  function timeLeft(iso) {
    const ms = Date.parse(iso) - Date.now();
    const m = Math.max(1, Math.round(Math.abs(ms) / 60000));
    const txt = m < 60 ? m + ' menit' : m < 48 * 60 ? Math.floor(m / 60) + ' jam' : Math.floor(m / 1440) + ' hari';
    return ms >= 0 ? txt + ' lagi' : 'lewat ' + txt;
  }

  // ---------- Kerangka halaman ----------
  function build() {
    panel.innerHTML = `
      <div class="jd-head">
        <div><h1 class="page-title">To-Do List</h1>
        <p class="page-subtitle" id="jdSub"></p></div>
        <div class="jd-head-btns"><button type="button" class="btn-outline" data-act="export" id="jdExport" style="display:none;">Export Excel</button><button type="button" class="btn" data-act="new">Tambah Tugas</button></div>
      </div>
      <div id="jdNotice"></div>
      <div class="stat-row stat-row-4">
        <div class="stat-card stat-danger stat-card-click" data-act="stat" data-v="telat"><div class="stat-value" id="jdLate">-</div><div class="stat-label">Terlambat</div></div>
        <div class="stat-card stat-brand stat-card-click" data-act="stat" data-v="hari"><div class="stat-value" id="jdToday">-</div><div class="stat-label">Hari Ini</div></div>
        <div class="stat-card stat-warn stat-card-click" data-act="stat" data-v="nanti"><div class="stat-value" id="jdNext">-</div><div class="stat-label">Akan Datang</div></div>
        <div class="stat-card stat-ok stat-card-click" data-act="stat" data-v="selesai"><div class="stat-value" id="jdDone">-</div><div class="stat-label">Selesai Hari Ini</div></div>
      </div>
      <div id="jdPush"></div>
      <div id="jdProg"></div>
      <div class="card">
        <div class="jd-bar">
          <div class="todo-tabs" id="jdView">
            <button type="button" data-act="view" data-v="daftar">Daftar</button>
            <button type="button" data-act="view" data-v="orang">Per Orang</button>
            <button type="button" data-act="view" data-v="kalender">Kalender</button>
          </div>
          <input type="text" id="jdSearch" class="search-input" placeholder="Cari tugas..." aria-label="Cari tugas">
        </div>
        <div class="jd-filters">
          <select id="jdOrang" aria-label="Filter orang"></select>
          <select id="jdStatus" aria-label="Filter status">
            <option value="aktif">Belum selesai</option><option value="belum">Tahap Penugasan</option><option value="proses">Tahap Pengerjaan</option><option value="cek">Tahap Pengecekan</option><option value="selesai">Selesai</option><option value="semua">Semua status</option>
          </select>
          <select id="jdPeriode" aria-label="Filter tanggal">
            <option value="semua">Semua tanggal</option><option value="telat">Terlambat</option><option value="hari">Hari ini</option><option value="besok">Besok</option><option value="minggu">Minggu ini</option><option value="bulan">Bulan ini</option><option value="nanti">Setelah hari ini</option><option value="custom">Pilih tanggal...</option>
          </select>
          <select id="jdKategori" aria-label="Filter kategori"></select>
          <span class="jd-custom" id="jdCustom"><input type="date" id="jdFrom" aria-label="Dari tanggal"><span class="hint">sampai</span><input type="date" id="jdTo" aria-label="Sampai tanggal"></span>
          <button type="button" class="btn-ghost" data-act="reset" id="jdReset">Reset filter</button>
        </div>
        <div id="jdBody"><div class="empty-state">Memuat tugas...</div></div>
      </div>`;
    ['jdFrom', 'jdTo'].forEach((id) => attachPicker($(id))); // js/picker.js
    let timer;
    $('jdSearch').addEventListener('input', (e) => { clearTimeout(timer); timer = setTimeout(() => { state.q = e.target.value.trim().toLowerCase(); render(); }, 200); });
    [['jdOrang', 'orang'], ['jdStatus', 'status'], ['jdKategori', 'kategori']].forEach(([id, k]) => $(id).addEventListener('change', (e) => { state[k] = e.target.value; render(); }));
    $('jdPeriode').addEventListener('change', (e) => {
      state.periode = e.target.value;
      if (state.periode === 'custom' && !state.from) { state.from = state.today; state.to = addDays(state.today, 6); }
      render(); load();
    });
    ['jdFrom', 'jdTo'].forEach((id) => $(id).addEventListener('change', () => {
      state.from = $('jdFrom').value; state.to = $('jdTo').value;
      if (state.from && state.to && state.from > state.to) [state.from, state.to] = [state.to, state.from];
      render(); load();
    }));
  }

  // ---------- Data ----------
  function periodRange() {
    const t = state.today;
    switch (state.periode) {
      case 'telat': return ['', addDays(t, -1)];
      case 'hari': return [t, t];
      case 'besok': return [addDays(t, 1), addDays(t, 1)];
      case 'minggu': return [weekStart(t), addDays(weekStart(t), 6)];
      case 'bulan': return [t.slice(0, 8) + '01', monthEnd(t)];
      case 'nanti': return [addDays(t, 1), ''];
      case 'custom': return [state.from, state.to];
      default: return ['', ''];
    }
  }
  const gridStart = () => weekStart(state.month + '-01');
  async function load() {
    const seq = ++state.seq;
    // Tugas selesai diambil per rentang tanggal; yang belum selesai selalu lengkap.
    const [a, b] = state.view === 'kalender' ? [gridStart(), addDays(gridStart(), 41)] : periodRange();
    const minFrom = addDays(state.today, -60);
    const maxTo = addDays(state.today, 60);
    const p = new URLSearchParams({ done_from: a && a < minFrom ? a : minFrom, done_to: b && b > maxTo ? b : maxTo });
    try {
      const d = await api('/jadwal?' + p);
      if (seq !== state.seq) return;
      Object.assign(state, { tasks: d.tasks || [], people: d.people || [], kategoriList: d.kategori || [], today: d.today || now(), ready: d.ready !== false, all: d.all === true, me: d.me || '', loaded: true });
      if (!state.all) { state.orang = ''; if (state.view === 'orang') state.view = 'daftar'; }
      $('jdNotice').innerHTML = state.ready ? '' : `<div class="notice"><span><b>To-do list belum aktif.</b> ${esc(d.message)}</span></div>`;
      render();
    } catch (e) {
      if (seq !== state.seq) return;
      if (state.loaded) say(e.message || 'Gagal memuat tugas', 'err');
      else $('jdBody').innerHTML = `<div class="empty-state">${esc(e.message || 'Gagal memuat tugas')}</div>`;
    }
  }

  function filtered(ignoreDate) {
    const [a, b] = ignoreDate ? ['', ''] : periodRange();
    return state.tasks.filter((t) => {
      if (state.status === 'aktif' ? t.status === 'selesai' : state.status !== 'semua' && t.status !== state.status) return false;
      if (state.orang === '-' ? t.orang : state.orang && t.orang !== state.orang) return false;
      if (state.kategori && t.kategori !== state.kategori) return false;
      if (!ignoreDate && state.periode === 'telat') { if (!isLate(t)) return false; }
      else if (!ignoreDate && state.periode === 'hari') { if (!isToday(t)) return false; }
      else if ((a && t.tanggal < a) || (b && t.tanggal > b)) return false;
      const hay = [t.judul, t.deskripsi, t.orang, t.kategori, ...t.checklist.map((c) => c.text), ...t.links.map((l) => l.label + ' ' + l.url), ...t.files.map((f) => f.name)];
      return !state.q || hay.some((s) => String(s || '').toLowerCase().includes(state.q));
    });
  }
  const PR = { penting: 0, normal: 1, rendah: 2 };
  const dueKey = (t) => (t.deadline ? local(t.deadline) : t.tanggal + 'T23:59'); // deadline terdekat di atas
  const byOrder = (x, y) => (x.status === 'selesai') - (y.status === 'selesai') || dueKey(x).localeCompare(dueKey(y)) || PR[x.prioritas] - PR[y.prioritas] || (x.jam || '99').localeCompare(y.jam || '99') || x.id - y.id;

  // ---------- Lampiran ----------
  // File tidak punya alamat publik: diambil lewat API memakai login admin, lalu dibuka dari memori browser.
  const IMG_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif' };
  const VIEW_TYPES = { ...IMG_TYPES, pdf: 'application/pdf' }; // jenis lain selalu diunduh, tidak dibuka di tab
  const ext = (name) => (/\.([a-z0-9]+)$/i.exec(name || '') || ['', ''])[1].toLowerCase();
  const sizeText = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
  const thumbs = new Map(); // id -> Promise<objectURL>
  async function fetchFile(id, thumb) {
    const r = await fetch(`${API_BASE}/jadwal/files/${id}${thumb ? '?thumb=1' : ''}`, { headers: { Authorization: 'Bearer ' + getToken() } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'File gagal dibuka');
    return r.blob();
  }
  function loadThumbs(root) {
    root.querySelectorAll('img[data-thumb]').forEach((img) => {
      const id = img.dataset.thumb;
      if (!thumbs.has(id)) {
        const p = fetchFile(id, true).then((b) => URL.createObjectURL(new Blob([b], { type: 'image/jpeg' })));
        thumbs.set(id, p);
        p.catch(() => thumbs.delete(id));
      }
      thumbs.get(id).then((u) => { img.src = u; }, () => { img.alt = 'Gambar gagal dimuat'; });
    });
  }
  async function openFile(f) {
    const type = VIEW_TYPES[ext(f.name)];
    const win = type ? window.open('', '_blank') : null; // dibuka sebelum menunggu data supaya tidak diblokir browser
    try {
      const url = URL.createObjectURL(new Blob([await fetchFile(f.id)], { type: type || 'application/octet-stream' }));
      if (win) win.location.href = url;
      else {
        const a = document.createElement('a');
        a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 10 * 60000);
    } catch (e) { if (win) win.close(); say(e.message || 'File gagal dibuka', 'err'); }
  }
  const fileView = (f) => (f.image
    ? `<button type="button" class="jd-thumb" data-act="file" data-file="${esc(f.id)}" title="${esc(f.name)}"><img data-thumb="${esc(f.id)}" alt="${esc(f.name)}"></button>`
    : `<button type="button" class="jd-file" data-act="file" data-file="${esc(f.id)}" title="${esc(f.name)}">${icon(I.file)}<span>${esc(f.name)}</span><em>${sizeText(f.size)}</em></button>`);

  // ---------- Tampilan ----------
  function fill(el, first, list, value) {
    const extra = value && value !== '-' && !list.includes(value) ? [value] : [];
    el.innerHTML = first + [...list, ...extra].map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
    el.value = value;
  }
  function render() {
    const open = state.tasks.filter((t) => t.status !== 'selesai');
    const late = open.filter(isLate).length;
    const todayCount = open.filter(isToday).length;
    if (state.loaded) {
      $('jdLate').textContent = late;
      $('jdToday').textContent = todayCount;
      $('jdNext').textContent = open.filter((t) => t.tanggal > state.today).length;
      $('jdDone').textContent = state.tasks.filter((t) => t.done_at && wib(Date.parse(t.done_at)) === state.today).length;
      if (typeof setNavBadge === 'function') setNavBadge('jadwal', open.filter((t) => isLate(t) || isToday(t)).length);
    }
    const cal = state.view === 'kalender';
    if (state.loaded) $('jdSub').textContent = state.all ? 'Jadwal kerja tim per tanggal dan per orang. Akun kamu bisa melihat tugas semua orang.' : 'Jadwal kerja kamu. Di sini hanya ada tugas milikmu sendiri.';
    panel.querySelector('#jdView [data-v="orang"]').style.display = state.all ? '' : 'none';
    $('jdOrang').style.display = state.all ? '' : 'none';
    $('jdExport').style.display = state.all && state.ready ? '' : 'none';
    fill($('jdOrang'), '<option value="">Semua orang</option><option value="-">Belum ditentukan</option>', state.people, state.orang);
    fill($('jdKategori'), '<option value="">Semua kategori</option>', state.kategoriList, state.kategori);
    $('jdStatus').value = state.status;
    $('jdPeriode').value = state.periode;
    $('jdPeriode').style.display = cal ? 'none' : '';
    $('jdCustom').style.display = state.periode === 'custom' && !cal ? '' : 'none';
    $('jdFrom').value = state.from; $('jdTo').value = state.to;
    $('jdReset').style.display = state.orang || state.kategori || state.q || state.status !== (cal ? 'semua' : 'aktif') || (state.periode !== 'semua' && !cal) ? '' : 'none';
    panel.querySelectorAll('#jdView button').forEach((b) => b.classList.toggle('active', b.dataset.v === state.view));
    if (!state.loaded) return;
    renderProgress();
    $('jdBody').innerHTML = cal ? calendar() : list(filtered());
    loadThumbs($('jdBody'));
  }

  // ---------- Notifikasi deadline (js/reminder.js) ----------
  async function renderPush() {
    const s = window.todoPush ? await window.todoPush.state().catch(() => 'unsupported') : 'unsupported';
    const row = (t, btn) => `<div class="jd-push">${icon(I.clock)}<span>${t}</span>${btn || ''}</div>`;
    $('jdPush').innerHTML = {
      off: row('<b>Pengingat deadline tiap 2 jam.</b> Nyalakan supaya notifikasinya tetap masuk walau website ini tidak dibuka.', '<button type="button" class="btn btn-sm" data-act="pushOn">Nyalakan Notifikasi</button>'),
      on: row('Notifikasi deadline aktif di perangkat ini.', '<button type="button" class="btn-ghost" data-act="pushOff">Matikan</button>'),
      denied: row('Notifikasi diblokir di browser ini. Klik ikon di kiri alamat website, lalu izinkan Notifikasi. Popup pengingat di dalam website tetap muncul.'),
      unsupported: row('Browser ini tidak mendukung notifikasi. Popup pengingat tetap muncul selama website dibuka.'),
    }[s];
  }

  // ---------- Progress ----------
  // Persen satu tugas: Penugasan 0, Pengerjaan 50 (kalau ada checklist: 10-80 sesuai yang dicentang), Pengecekan 90, Selesai 100.
  function percent(t) {
    if (t.status === 'selesai') return 100;
    if (t.status === 'cek') return 90;
    if (t.status === 'belum') return 0;
    return t.checklist.length ? 10 + Math.round(70 * t.checklist.filter((c) => c.done).length / t.checklist.length) : 50;
  }
  const average = (ts) => (ts.length ? Math.round(ts.reduce((n, t) => n + percent(t), 0) / ts.length) : 0);
  const countBy = (ts) => STAGES.map((s) => [s, ts.filter((t) => t.status === s).length]);
  const clock = (iso) => new Date(iso).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  function stepper(t) {
    const at = STAGES.indexOf(t.status);
    // Jam terakhir masuk ke tiap tahap. Tahap yang dilewati tidak punya jam.
    const times = { belum: t.created_at };
    (t.riwayat || []).forEach((r) => { if (r.status !== 'belum') times[r.status] = r.at; });
    return `<div class="jd-steps" role="group" aria-label="Tahap tugas">${STAGES.map((s, i) => {
      const cls = i < at || t.status === 'selesai' ? 'is-past' : i === at ? 'is-now' : '';
      const sub = s === 'belum' ? t.orang || 'Belum ada orangnya' : i <= at && times[s] ? clock(times[s]) : i <= at ? '' : 'Belum';
      return `<button type="button" class="jd-step ${cls}" data-act="stage" data-id="${t.id}" data-v="${s}"${i <= at ? ' disabled' : ''}${i === at ? ' aria-current="step"' : ''} title="${i > at ? 'Pindah ke tahap ' + STATUS[s] : i === at ? 'Tahap sekarang' : 'Tahap ini sudah lewat'}"><span class="jd-step-dot">${cls === 'is-past' ? icon(I.check) : i + 1}</span><b>${STATUS[s]}</b><small>${esc(sub)}</small></button>`;
    }).join('')}</div>`;
  }

  const PROG = { hari: 'Hari Ini', minggu: 'Minggu Ini', bulan: 'Bulan Ini' };
  function progressTasks() {
    const t = state.today;
    const [a, b] = state.prog === 'hari' ? [t, t] : state.prog === 'minggu' ? [weekStart(t), addDays(weekStart(t), 6)] : [t.slice(0, 8) + '01', monthEnd(t)];
    // Tugas dari periode sebelumnya yang belum selesai tetap dihitung karena masih harus dikerjakan.
    return state.tasks.filter((x) => (x.tanggal >= a && x.tanggal <= b) || (x.status !== 'selesai' && x.tanggal < a));
  }
  function donut(ts) {
    const R = 54;
    const C = 2 * Math.PI * R;
    const parts = countBy(ts).filter(([, n]) => n);
    const gap = parts.length > 1 ? 2.5 : 0;
    let pos = 0;
    const arcs = parts.map(([s, n]) => {
      const len = (n / ts.length) * C;
      const el = `<circle class="jd-arc st-${s}" cx="70" cy="70" r="${R}" stroke-dasharray="${Math.max(1, len - gap)} ${C}" stroke-dashoffset="${-pos}" data-tip="${STATUS[s]}: ${n} dari ${ts.length} tugas"/>`;
      pos += len;
      return el;
    }).join('');
    return `<div class="jd-donut"><svg viewBox="0 0 140 140" role="img" aria-label="Progress rata-rata ${average(ts)} persen"><circle class="jd-track" cx="70" cy="70" r="${R}"/><g transform="rotate(-90 70 70)">${arcs}</g></svg><div class="jd-donut-mid"><b>${average(ts)}%</b><span>progress</span></div></div>`;
  }
  function renderProgress() {
    const box = $('jdProg');
    if (!state.tasks.length) { box.innerHTML = ''; box.__html = ''; return; }
    const ts = progressTasks();
    const people = new Map();
    ts.forEach((t) => { if (!people.has(t.orang)) people.set(t.orang, []); people.get(t.orang).push(t); });
    const rows = [...people].sort(([a, x], [b, y]) => (!a) - (!b) || y.length - x.length || a.localeCompare(b, 'id'));
    const days = Array.from({ length: 7 }, (_, i) => addDays(state.today, i - 6)).map((d) => [d, state.tasks.filter((t) => t.status === 'selesai' && t.done_at && wib(Date.parse(t.done_at)) === d).length]);
    const max = Math.max(1, ...days.map(([, n]) => n));
    const total7 = days.reduce((n, [, x]) => n + x, 0);
    const html = `<div class="card">
      <div class="jd-bar"><div class="card-title">${state.all ? 'Progress Tim' : 'Progress Saya'}</div><div class="todo-tabs">${Object.entries(PROG).map(([k, v]) => `<button type="button" class="${k === state.prog ? 'active' : ''}" data-act="prog" data-v="${k}">${v}</button>`).join('')}</div></div>
      <div class="jd-prog${state.all ? '' : ' is-own'}">
        <section><h3>Tahap tugas</h3>
          ${ts.length ? `<div class="jd-stage">${donut(ts)}<ul class="jd-legend">${countBy(ts).map(([s, n]) => `<li><i class="st-${s}"></i><span>${STATUS[s]}</span><b>${n}</b></li>`).join('')}</ul></div>` : '<div class="hint jd-none">Tidak ada tugas di periode ini.</div>'}
        </section>
        ${state.all ? `<section><h3>Per orang</h3>
          ${rows.length ? `<div class="jd-people">${rows.map(([p, x]) => `<button type="button" class="jd-person" data-act="person" data-v="${esc(p || '-')}" title="Lihat tugasnya">
            <span class="jd-person-top"><b>${esc(p || 'Belum ditentukan')}</b><span>${x.filter((t) => t.status === 'selesai').length} dari ${x.length} selesai</span></span>
            <span class="jd-person-line"><span class="jd-stack">${countBy(x).filter(([, n]) => n).map(([s, n]) => `<i class="st-${s}" style="flex:${n}" data-tip="${esc(p || 'Belum ditentukan')}, ${STATUS[s]}: ${n} tugas"></i>`).join('')}</span><em>${average(x)}%</em></span></button>`).join('')}</div>` : '<div class="hint jd-none">Tidak ada tugas di periode ini.</div>'}
        </section>` : ''}
        <section><h3>Selesai 7 hari terakhir <span class="hint">${total7} tugas</span></h3>
          <div class="jd-cols">${days.map(([d, n]) => `<div class="jd-col" tabindex="0" data-tip="${esc(longDate(d))}: ${n} tugas selesai" aria-label="${esc(longDate(d))}: ${n} tugas selesai"><span class="jd-col-plot"><b>${n || ''}</b><i style="height:${n ? Math.max(6, Math.round((n / max) * 82)) : 0}%"></i></span><small class="${d === state.today ? 'is-today' : ''}">${d === state.today ? 'Hari ini' : esc(fmt(d, { weekday: 'short' }))}</small></div>`).join('')}</div>
        </section>
      </div></div>`;
    if (box.__html !== html) { box.innerHTML = html; box.__html = html; } // tidak digambar ulang kalau isinya sama
  }
  // Keterangan yang muncul saat grafik disentuh / disorot.
  let tip = null;
  function showTip(e) {
    const el = e.target.closest && e.target.closest('[data-tip]');
    if (!el) { if (tip) tip.style.display = 'none'; return; }
    if (!tip) { tip = document.createElement('div'); tip.className = 'jd-tip'; document.body.appendChild(tip); }
    tip.textContent = el.dataset.tip;
    tip.style.display = 'block';
    const r = el.getBoundingClientRect();
    const x = e.type === 'focusin' ? r.left + r.width / 2 : e.clientX;
    const y = e.type === 'focusin' ? r.top : e.clientY;
    tip.style.left = Math.min(innerWidth - tip.offsetWidth - 8, Math.max(8, x - tip.offsetWidth / 2)) + 'px';
    tip.style.top = Math.max(8, y - tip.offsetHeight - 12) + 'px';
  }
  ['pointermove', 'pointerdown', 'focusin'].forEach((ev) => panel.addEventListener(ev, showTip));
  ['pointerleave', 'focusout'].forEach((ev) => panel.addEventListener(ev, () => { if (tip) tip.style.display = 'none'; }));

  function dateLabel(d) {
    const diff = Math.round((Date.parse(d) - Date.parse(state.today)) / 86400e3);
    const rel = { '-1': 'Kemarin', 0: 'Hari ini', 1: 'Besok' }[diff];
    return (rel ? rel + ', ' : '') + longDate(d);
  }
  function list(tasks) {
    if (!tasks.length) {
      return state.tasks.length
        ? '<div class="empty-state">Tidak ada tugas yang cocok dengan filter ini.</div>'
        : '<div class="empty-state">Belum ada tugas.<br><button type="button" class="btn-ghost" data-act="new">Tambah tugas pertama</button></div>';
    }
    const perPerson = state.view === 'orang';
    const groups = new Map();
    tasks.sort(byOrder).forEach((t) => {
      const key = perPerson ? t.orang : isLate(t) ? 'telat' : isRunning(t) ? state.today : t.tanggal;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t);
    });
    const entries = [...groups];
    if (perPerson) entries.sort(([a], [b]) => (!a) - (!b) || a.localeCompare(b, 'id'));
    else if (state.status === 'selesai') entries.sort(([a], [b]) => b.localeCompare(a));
    else entries.sort(([a], [b]) => (b === 'telat') - (a === 'telat') || a.localeCompare(b));
    return entries.map(([key, items]) => {
      const title = perPerson ? key || 'Belum ditentukan' : key === 'telat' ? 'Terlambat' : dateLabel(key);
      return `<section class="jd-group"><div class="jd-group-head${key === 'telat' && !perPerson ? ' is-late' : ''}"><h2>${esc(title)}</h2><span class="hint">${items.length} tugas</span>
        <button type="button" class="btn-ghost" data-act="copy" data-ids="${items.map((t) => t.id).join(',')}" data-title="${esc('To-do ' + title)}">Salin untuk WhatsApp</button></div>
        <ul class="todo-list">${items.map(item).join('')}</ul></section>`;
    }).join('');
  }

  function item(t) {
    const open = state.open.has(t.id);
    const done = t.status === 'selesai';
    const perPerson = state.view === 'orang';
    const soon = t.deadline && !done && !isLate(t) && Date.parse(t.deadline) - Date.now() < 86400e3;
    const meta = [
      t.deadline ? `<span class="jd-tag jd-dl${done ? '' : isLate(t) ? ' is-late' : soon ? ' is-soon' : ''}">${icon(I.clock)}Deadline ${esc(clock(t.deadline))}${done ? '' : ` <b>${timeLeft(t.deadline)}</b>`}</span>` : '',
      perPerson || isLate(t) || isRunning(t) ? `<span class="jd-tag${isLate(t) && !t.deadline ? ' is-late' : ''}">${t.deadline ? 'Mulai ' : ''}${esc(fmt(t.tanggal, { weekday: 'short', day: 'numeric', month: 'short' }))}</span>` : '',
      t.jam ? `<span class="jd-tag">${icon(I.clock)}${esc(t.jam)}</span>` : '',
      `<span class="todo-kat">${esc(t.kategori)}</span>`,
      t.prioritas === 'penting' ? '<span class="badge badge-danger">Penting</span>' : t.prioritas === 'rendah' ? '<span class="badge badge-muted">Prioritas rendah</span>' : '',
      t.ulang !== 'tidak' ? `<span class="jd-tag">${icon(I.repeat)}${ULANG[t.ulang]}</span>` : '',
      t.checklist.length ? `<span class="jd-tag">${icon(I.check)}${t.checklist.filter((c) => c.done).length}/${t.checklist.length}</span>` : '',
      perPerson ? '' : t.orang ? `<span class="todo-assignee"><span class="todo-avatar">${esc(initials(t.orang))}</span>${esc(t.orang)}</span>` : '<span class="todo-assignee is-all">Belum ditentukan</span>',
    ].join('');
    const links = t.links.length ? `<div class="jd-links">${t.links.map((l) => {
      let host = l.url; try { host = new URL(l.url).hostname.replace(/^www\./, ''); } catch (e) { /* tampilkan apa adanya */ }
      return `<a href="${esc(/^https?:/i.test(l.url) ? l.url : '#')}" target="_blank" rel="noopener noreferrer" title="${esc(l.url)}">${icon(I.link)}<span>${esc(l.label || host)}</span></a>`;
    }).join('')}</div>` : '';
    const files = t.files.length ? `<div class="jd-files">${t.files.map(fileView).join('')}</div>` : '';
    const pc = percent(t);
    const progress = `<div class="jd-pbar"><span class="jd-pstage"><i class="st-${t.status}"></i>${STATUS[t.status]}</span><span class="jd-ptrack" role="progressbar" aria-label="Progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pc}"><i class="st-${t.status}" style="width:${pc}%"></i></span><b>${pc}%</b></div>`;
    const detail = open ? `<div class="todo-detail">
        ${stepper(t)}
        ${t.deskripsi ? `<div class="jd-desc">${esc(t.deskripsi)}</div>` : ''}
        ${t.checklist.length ? `<div class="jd-checks">${t.checklist.map((c, i) => `<label class="${c.done ? 'is-done' : ''}"><input type="checkbox" data-act="ck" data-id="${t.id}" data-i="${i}"${c.done ? ' checked' : ''}><span>${esc(c.text)}</span></label>`).join('')}</div>` : ''}
        <div class="todo-detail-actions">
          ${done || !t.can_edit ? '' : `<button type="button" class="btn-outline" data-act="tomorrow" data-id="${t.id}">Pindah ke besok</button>`}
          ${t.can_edit ? `<button type="button" class="btn-outline" data-act="edit" data-id="${t.id}">Edit</button>
          <button type="button" class="btn-outline" data-act="dup" data-id="${t.id}">Duplikat</button>
          <button type="button" class="btn-outline todo-del" data-act="del" data-id="${t.id}">Hapus</button>` : `<button type="button" class="btn-outline" data-act="attach" data-id="${t.id}">Tambah lampiran</button>`}
        </div></div>` : '';
    return `<li class="todo-item${done ? ' is-done' : ''}${t.prioritas === 'penting' && !done ? ' is-penting' : ''}${open ? ' is-open' : ''}">
      <div class="todo-row">
        <label class="todo-check" title="${done ? 'Sudah selesai' : 'Tandai selesai'}"><input type="checkbox" data-act="done" data-id="${t.id}" aria-label="Selesai: ${esc(t.judul)}"${done ? ' checked disabled' : ''}><span class="todo-check-box">${icon(I.check)}</span></label>
        <div class="todo-main"><div data-act="toggle" data-id="${t.id}"><div class="todo-title">${esc(t.judul)}</div><div class="todo-meta">${meta}</div>${progress}</div>${links}${files}</div>
        <button type="button" class="todo-expand" data-act="toggle" data-id="${t.id}" aria-expanded="${open}" aria-label="Buka detail">${icon(I.down)}</button>
      </div>${detail}</li>`;
  }

  function calendar() {
    const start = gridStart();
    const byDay = {};
    filtered(true).sort(byOrder).forEach((t) => { 
      // Tugas muncul di tanggal mulainya, dan sekali lagi di tanggal deadline kalau beda hari.
      const end = t.deadline ? local(t.deadline).slice(0, 10) : t.tanggal;
      new Set([t.tanggal, end]).forEach((d) => (byDay[d] = byDay[d] || []).push(t));
    });
    let cells = '';
    for (let i = 0; i < 42; i++) {
      const d = addDays(start, i);
      if (i >= 28 && i % 7 === 0 && d.slice(0, 7) > state.month) break; // baris terakhir hanya kalau perlu
      const ts = byDay[d] || [];
      cells += `<button type="button" class="jd-day${d.slice(0, 7) !== state.month ? ' is-out' : ''}${d === state.today ? ' is-today' : ''}${d === state.day ? ' is-sel' : ''}" data-act="day" data-v="${d}" aria-label="${esc(longDate(d))}, ${ts.length} tugas">
        <span class="jd-day-num">${Number(d.slice(8))}</span>
        ${ts.slice(0, 3).map((t) => `<span class="jd-pill${t.status === 'selesai' ? ' is-done' : isLate(t) || t.prioritas === 'penting' ? ' is-hot' : ''}">${t.deadline && local(t.deadline).slice(0, 10) === d ? icon(I.clock) : ''}${esc((t.orang ? t.orang.split(' ')[0] + ': ' : '') + t.judul)}</span>`).join('')}
        ${ts.length > 3 ? `<span class="jd-more">+${ts.length - 3} lagi</span>` : ''}${ts.length ? `<span class="jd-dot">${ts.length}</span>` : ''}</button>`;
    }
    const sel = byDay[state.day] || [];
    return `<div class="jd-cal-head"><button type="button" class="btn-outline btn-sm" data-act="month" data-v="-1" aria-label="Bulan sebelumnya">${icon(I.left)}</button>
        <h2>${esc(fmt(state.month + '-01', { month: 'long', year: 'numeric' }))}</h2>
        <button type="button" class="btn-outline btn-sm" data-act="month" data-v="1" aria-label="Bulan berikutnya">${icon(I.right)}</button>
        <button type="button" class="btn-outline btn-sm" data-act="month" data-v="0">Hari Ini</button></div>
      <div class="jd-cal"><div class="jd-dow">${['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'].map((x) => `<span>${x}</span>`).join('')}</div><div class="jd-grid">${cells}</div></div>
      <section class="jd-group"><div class="jd-group-head"><h2>${esc(dateLabel(state.day))}</h2><span class="hint">${sel.length} tugas</span><button type="button" class="btn-ghost" data-act="new" data-v="${state.day}">Tambah di tanggal ini</button></div>
      ${sel.length ? `<ul class="todo-list">${sel.map(item).join('')}</ul>` : '<div class="empty-state">Tidak ada tugas di tanggal ini.</div>'}</section>`;
  }

  // ---------- Pindah tahap: selalu lewat konfirmasi, dan tidak bisa mundur ----------
  function askMove(t, to) {
    return new Promise((resolve) => {
      const from = STAGES.indexOf(t.status);
      const skipped = STAGES.slice(from + 1, STAGES.indexOf(to)).map((s) => STATUS[s]);
      const left = t.checklist.filter((c) => !c.done).length;
      const notes = [
        skipped.length ? `Tahap ${skipped.join(' dan ')} dilewati.` : '',
        to === 'selesai' && left ? `Masih ada ${left} checklist yang belum dicentang.` : '',
        to === 'selesai' && t.ulang !== 'tidak' ? 'Jadwal berikutnya dibuat otomatis.' : '',
      ].filter(Boolean);
      const back = document.activeElement;
      const el = document.createElement('div');
      el.className = 'modal-overlay';
      el.innerHTML = `<div class="modal-box" style="max-width:420px;" role="alertdialog" aria-modal="true" aria-labelledby="jdmTitle" aria-describedby="jdmText">
        <div class="modal-header"><div><div class="modal-title" id="jdmTitle">Pindah ke tahap ${STATUS[to]}?</div><div class="modal-subtitle">${esc(t.judul)}</div></div></div>
        <div class="jd-move"><span>${STATUS[t.status]}</span>${icon(I.right)}<b>${STATUS[to]}</b></div>
        <div id="jdmText">${notes.length ? `<p>${notes.join(' ')}</p>` : ''}<p><b>Setelah dipindah, tahapnya tidak bisa dikembalikan.</b></p></div>
        <div class="modal-actions"><button type="button" class="btn-outline" data-m="0">Batal</button><button type="button" class="btn" data-m="1">Ya, Pindahkan</button></div></div>`;
      const close = (ok) => { el.remove(); if (back && back.isConnected) back.focus({ preventScroll: true }); resolve(ok); };
      el.addEventListener('click', (e) => { const b = e.target.closest('[data-m]'); if (b) close(b.dataset.m === '1'); else if (e.target === el) close(false); });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); close(false); }
        if (e.key === 'Tab') { e.preventDefault(); const [a, b] = el.querySelectorAll('[data-m]'); (document.activeElement === a ? b : a).focus(); }
      });
      document.body.appendChild(el);
      el.querySelector('[data-m="0"]').focus(); // Enter yang tidak sengaja = batal
    });
  }
  async function move(t, to, extra) {
    if (!t || STAGES.indexOf(to) <= STAGES.indexOf(t.status)) return false;
    if (!(await askMove(t, to))) return false;
    await patch(t.id, { ...extra, status: to }, `Tugas masuk tahap ${STATUS[to]}.`);
    return true;
  }

  // ---------- Aksi ----------
  const find = (id) => state.tasks.find((t) => t.id === Number(id));
  async function patch(id, body, msg) {
    try {
      const r = await api('/jadwal/' + id, { method: 'PATCH', body: JSON.stringify(body) });
      if (r.next) say(`Selesai. Jadwal berikutnya dibuat untuk ${longDate(r.next.tanggal)}.`, 'ok');
      else if (msg) say(msg, 'ok');
    } catch (e) { say(e.message || 'Gagal menyimpan', 'err'); }
    await load();
  }
  function shareText(title, tasks) {
    const out = [`*${title}*`];
    let last = '';
    tasks.forEach((t, n) => {
      if (t.tanggal !== last) { out.push('', `_${longDate(t.tanggal)}_`); last = t.tanggal; }
      out.push(`${n + 1}. ${t.judul}${t.jam ? ` (jam ${t.jam})` : ''}${t.prioritas === 'penting' ? ' *PENTING*' : ''}${t.status === 'selesai' ? ' (selesai)' : ''}`);
      if (t.deadline) out.push(`Deadline: ${clock(t.deadline)}`);
      if (t.deskripsi) out.push(t.deskripsi);
      t.checklist.forEach((c) => out.push(`- ${c.text}${c.done ? ' (selesai)' : ''}`));
      t.links.forEach((l) => out.push(`${l.label ? l.label + ': ' : ''}${l.url}`));
    });
    return out.join('\n');
  }
  async function copy(value) {
    try { await navigator.clipboard.writeText(value); } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = value; document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      if (!ok) { say('Gagal menyalin. Coba lagi.', 'err'); return; }
    }
    say('Daftar tugas disalin. Tinggal tempel di WhatsApp.', 'ok');
  }

  const actions = {
    new: (el) => openForm(null, el.dataset.v),
    stat: (el) => {
      const v = el.dataset.v;
      if (state.view === 'kalender') state.view = 'daftar';
      state.status = v === 'selesai' ? 'selesai' : 'aktif';
      state.periode = v === 'selesai' ? 'semua' : v;
      render(); load();
    },
    view: (el) => {
      const was = state.view;
      state.view = el.dataset.v;
      if (state.view === 'kalender' && state.status === 'aktif') state.status = 'semua';
      else if (was === 'kalender' && state.view !== 'kalender' && state.status === 'semua') state.status = 'aktif';
      render(); load();
    },
    reset: () => { Object.assign(state, { orang: '', kategori: '', q: '', status: state.view === 'kalender' ? 'semua' : 'aktif', periode: 'semua', from: '', to: '' }); $('jdSearch').value = ''; render(); load(); },
    toggle: (el) => { const id = Number(el.dataset.id); if (state.open.has(id)) state.open.delete(id); else state.open.add(id); render(); },
    day: (el) => { state.day = el.dataset.v; render(); },
    month: (el) => {
      const n = Number(el.dataset.v);
      state.month = n ? moveMonth(state.month, n) : state.today.slice(0, 7);
      state.day = state.month === state.today.slice(0, 7) ? state.today : state.month + '-01';
      render(); load();
    },
    export: () => openExport(),
    prog: (el) => { state.prog = el.dataset.v; render(); },
    person: (el) => {
      Object.assign(state, { orang: el.dataset.v, status: 'semua', periode: 'semua', kategori: '', q: '', view: state.view === 'kalender' ? 'daftar' : state.view });
      $('jdSearch').value = '';
      render(); load();
      $('jdView').scrollIntoView({ block: 'start', behavior: 'smooth' });
    },
    stage: (el) => move(find(el.dataset.id), el.dataset.v),
    // Untuk yang mengerjakan tugas pemberian orang lain: tidak bisa edit, tapi bisa menambah hasil kerja.
    attach: (el) => {
      const input = document.createElement('input');
      input.type = 'file'; input.multiple = true;
      input.onchange = async () => {
        let n = 0;
        try {
          for (const file of input.files) {
            if (file.size > MAX_FILE_MB * 1048576) throw new Error(`"${file.name}" terlalu besar, maksimal ${MAX_FILE_MB} MB.`);
            await uploadFile(el.dataset.id, file, await makeThumb(file));
            n++;
          }
        } catch (e) { say(e.message || 'Gagal mengunggah file', 'err'); }
        if (n) say(`${n} lampiran ditambahkan.`, 'ok');
        load();
      };
      input.click();
    },
    file: (el) => { const f = state.tasks.flatMap((t) => t.files).find((x) => x.id === el.dataset.file); if (f) openFile(f); },
    copy: (el) => copy(shareText(el.dataset.title, el.dataset.ids.split(',').map(find).filter(Boolean))),
    edit: (el) => openForm(find(el.dataset.id)),
    dup: (el) => { const t = find(el.dataset.id); openForm({ ...t, id: null, files: [], status: 'belum', deadline: undefined, tanggal: t.tanggal < state.today ? state.today : t.tanggal }); },
    tomorrow: (el) => {
      const t = find(el.dataset.id);
      const tanggal = addDays(state.today, 1);
      const dl = t.deadline ? local(t.deadline) : '';
      const moved = dl && dl.slice(0, 10) < tanggal; // deadline yang jatuh sebelum besok ikut pindah, jamnya tetap
      patch(t.id, { tanggal, ...(moved ? { deadline: tanggal + dl.slice(10) } : {}) }, moved ? 'Tugas dan deadline-nya dipindah ke besok.' : 'Tugas dipindah ke besok.');
    },
    pushOn: async (el) => {
      el.disabled = true;
      try { const r = await window.todoPush.enable(); say(r.sent ? 'Notifikasi aktif. Contohnya baru saja dikirim ke perangkat ini.' : 'Notifikasi tersimpan, tapi contohnya gagal dikirim. Coba nyalakan lagi.', r.sent ? 'ok' : 'err'); } catch (e) { say(e.message || 'Notifikasi gagal dinyalakan', 'err'); }
      renderPush();
    },
    pushOff: async (el) => { el.disabled = true; try { await window.todoPush.disable(); say('Notifikasi dimatikan di perangkat ini.', 'ok'); } catch (e) { say('Notifikasi gagal dimatikan', 'err'); } renderPush(); },
    del: async (el) => {
      const t = find(el.dataset.id);
      if (!t || !confirm(`Hapus tugas "${t.judul}"?\n\nTugas dan lampirannya terhapus permanen.`)) return;
      try { await api('/jadwal/' + t.id, { method: 'DELETE' }); state.open.delete(t.id); say('Tugas dihapus.', 'ok'); } catch (e) { say(e.message || 'Gagal menghapus', 'err'); }
      load();
    },
  };
  const changes = {
    done: async (el) => { el.checked = false; await move(find(el.dataset.id), 'selesai'); },
    ck: async (el) => {
      const t = find(el.dataset.id);
      const checklist = t.checklist.map((c, i) => (i === Number(el.dataset.i) ? { ...c, done: el.checked } : c));
      // Mencentang langkah pertama berarti mulai dikerjakan, jadi ikut minta konfirmasi pindah tahap.
      if (t.status === 'belum' && el.checked) { el.checked = false; await move(t, 'proses', { checklist }); return; }
      t.checklist = checklist;
      render();
      patch(t.id, { checklist });
    },
  };
  panel.addEventListener('click', (e) => { const el = e.target.closest('[data-act]'); if (el && panel.contains(el) && actions[el.dataset.act]) actions[el.dataset.act](el); });
  panel.addEventListener('change', (e) => { const f = changes[e.target.dataset && e.target.dataset.act]; if (f) f(e.target); });

  // ---------- Export Excel (hanya akun yang bisa melihat semua tugas) ----------
  function openExport() {
    const t = state.today;
    const monday = weekStart(t);
    const lastMonth = moveMonth(t.slice(0, 7), -1) + '-01';
    const presets = { minggu: ['Minggu Ini', monday, addDays(monday, 6)], lalu: ['Minggu Lalu', addDays(monday, -7), addDays(monday, -1)], bulan: ['Bulan Ini', t.slice(0, 8) + '01', monthEnd(t)], bulanlalu: ['Bulan Lalu', lastMonth, monthEnd(lastMonth)] };
    const back = document.activeElement;
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = `<div class="modal-box" style="max-width:460px;" role="dialog" aria-modal="true" aria-labelledby="jdxTitle">
      <div class="modal-header"><div><div class="modal-title" id="jdxTitle">Export To-Do ke Excel</div><div class="modal-subtitle">Isinya tugas yang dijadwalkan atau diselesaikan di rentang tanggal ini.</div></div><button type="button" class="modal-close" data-x="close" aria-label="Tutup">&times;</button></div>
      <label for="jdxOrang">Orang</label><select id="jdxOrang"><option value="">Semua orang</option>${state.people.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('')}<option value="-">Belum ditentukan</option></select>
      <label>Tanggal</label><div class="jd-presets">${Object.entries(presets).map(([k, [l]]) => `<button type="button" class="btn-outline btn-sm" data-x="preset" data-v="${k}">${l}</button>`).join('')}</div>
      <div class="jd-custom"><input type="date" id="jdxFrom" data-required="1" aria-label="Dari tanggal" value="${presets.bulan[1]}"><span class="hint">sampai</span><input type="date" id="jdxTo" data-required="1" data-min="#jdxFrom" aria-label="Sampai tanggal" value="${presets.bulan[2]}"></div>
      <div class="error-msg" id="jdxMsg" style="display:none; margin-top:14px;" role="alert"></div>
      <div class="modal-actions"><button type="button" class="btn-outline" data-x="close">Batal</button><button type="button" class="btn" id="jdxGo" data-x="go">Download Excel</button></div></div>`;
    document.body.appendChild(el);
    ['jdxFrom', 'jdxTo'].forEach((id) => attachPicker($(id)));
    $('jdxOrang').value = state.orang;
    $('jdxOrang').focus();
    const close = () => { el.remove(); if (back && back.isConnected) back.focus({ preventScroll: true }); };
    const fail = (m) => { $('jdxMsg').textContent = m; $('jdxMsg').style.display = m ? 'block' : 'none'; };
    const go = async () => {
      const btn = $('jdxGo');
      const p = new URLSearchParams({ from: $('jdxFrom').value, to: $('jdxTo').value, orang: $('jdxOrang').value });
      fail('');
      btn.disabled = true; btn.textContent = 'Menyiapkan...';
      try {
        const r = await fetch(`${API_BASE}/jadwal/export?${p}`, { headers: { Authorization: 'Bearer ' + getToken() } });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Export gagal. Coba lagi.');
        const m = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') || '');
        const url = URL.createObjectURL(await r.blob());
        const a = document.createElement('a');
        a.href = url; a.download = m ? m[1] : 'Todo.xlsx'; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        close();
        say('File Excel sudah di-download.', 'ok');
      } catch (e) { btn.disabled = false; btn.textContent = 'Download Excel'; fail(e.message || 'Export gagal. Coba lagi.'); }
    };
    el.addEventListener('click', (e) => {
      if (e.target === el) { close(); return; }
      const b = e.target.closest('[data-x]');
      if (!b) return;
      if (b.dataset.x === 'close') close();
      else if (b.dataset.x === 'go') go();
      else { [, $('jdxFrom').value, $('jdxTo').value] = presets[b.dataset.v]; fail(''); }
    });
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  }

  // ---------- Form tambah / edit ----------
  let form = null; // { id, keep: [lampiran tersimpan], fresh: [{ file, thumb, url }], dirty, busy }
  let overlay = null;
  function options(obj, v) { return Object.entries(obj).map(([k, l]) => `<option value="${k}"${k === v ? ' selected' : ''}>${l}</option>`).join(''); }
  // Deadline bawaan: jam 17.00 di tanggal mulai. Kalau hari ini sudah lewat jam 16.00, jadi besok.
  function defaultDeadline(tanggal) {
    const n = local(new Date().toISOString());
    return (tanggal === n.slice(0, 10) && n.slice(11) >= '16:00' ? addDays(tanggal, 1) : tanggal) + 'T17:00';
  }
  const linkRow = (l) => `<div class="jd-row"><input type="text" class="jdf-url" inputmode="url" maxlength="2000" placeholder="https://..." aria-label="Alamat link" value="${esc(l.url || '')}"><input type="text" class="jdf-label" maxlength="80" placeholder="Nama link (opsional)" aria-label="Nama link" value="${esc(l.label || '')}"><button type="button" class="modal-close" data-f="rm" aria-label="Hapus link">&times;</button></div>`;
  const ckRow = (c) => `<div class="jd-row"><input type="text" class="jdf-ck" maxlength="200" placeholder="Langkah pekerjaan" aria-label="Isi checklist" data-done="${c.done ? 1 : ''}" value="${esc(c.text || '')}"><button type="button" class="modal-close" data-f="rm" aria-label="Hapus langkah">&times;</button></div>`;

  function openForm(t, date) {
    if (!state.ready) { say('To-do list belum aktif di database.', 'err'); return; }
    const v = t || { judul: '', deskripsi: '', orang: state.orang === '-' ? '' : state.orang, tanggal: date || state.today, jam: '', kategori: state.kategori || 'Lainnya', prioritas: 'normal', status: 'belum', ulang: 'tidak', links: [], checklist: [], files: [] };
    form = { id: v.id || null, keep: [...v.files], fresh: [], dirty: false, busy: false };
    overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `<div class="modal-box jd-form" style="max-width:640px;" role="dialog" aria-modal="true" aria-labelledby="jdfTitle">
      <div class="modal-header"><div class="modal-title" id="jdfTitle">${form.id ? 'Edit Tugas' : 'Tambah Tugas'}</div><button type="button" class="modal-close" data-f="close" aria-label="Tutup">&times;</button></div>
      <label for="jdfJudul">Tugas *</label><input id="jdfJudul" type="text" maxlength="200" placeholder="Contoh: Upload 10 produk baru ke Shopee" value="${esc(v.judul)}">
      <div class="jd-form-grid">
        <div><label for="jdfOrang">Dikerjakan oleh</label><input id="jdfOrang" type="text" maxlength="60" list="jdfPeople" autocomplete="off" placeholder="Pilih atau ketik nama" value="${esc(state.all ? v.orang : state.me)}"${state.all ? '' : ' disabled'}><datalist id="jdfPeople">${state.people.map((p) => `<option value="${esc(p)}">`).join('')}</datalist></div>
        <div><label for="jdfTanggal">Tanggal mulai *</label><input id="jdfTanggal" type="date" data-required="1" value="${esc(v.tanggal)}"></div>
        <div><label for="jdfJam">Jam mulai <span class="hint">Opsional</span></label><input id="jdfJam" type="time" value="${esc(v.jam || '')}"></div>
        <div class="jd-span2"><label for="jdfDeadline">Deadline <span class="hint">Diingatkan tiap 2 jam mulai 24 jam sebelumnya</span></label><input id="jdfDeadline" type="datetime-local" data-min="#jdfTanggal" value="${esc(v.deadline ? local(v.deadline) : v.id ? '' : defaultDeadline(v.tanggal))}"></div>
        <div><label for="jdfKategori">Kategori</label><select id="jdfKategori">${state.kategoriList.map((k) => `<option${k === v.kategori ? ' selected' : ''}>${esc(k)}</option>`).join('')}</select></div>
        <div><label for="jdfPrioritas">Prioritas</label><select id="jdfPrioritas">${options(PRIO, v.prioritas)}</select></div>
        <div><label for="jdfUlang">Ulangi</label><select id="jdfUlang">${options(ULANG, v.ulang)}</select></div>
      </div>
      <label for="jdfDesk">Keterangan <span class="hint">Opsional</span></label><textarea id="jdfDesk" rows="3" maxlength="5000">${esc(v.deskripsi)}</textarea>
      <label>Link <span class="hint">Opsional</span></label><div id="jdfLinks">${(v.links.length ? v.links : [{}]).map(linkRow).join('')}</div><button type="button" class="btn-ghost" data-f="addLink">Tambah link</button>
      <label class="jd-gap">Checklist <span class="hint">Opsional</span></label><div id="jdfChecks">${v.checklist.map(ckRow).join('')}</div><button type="button" class="btn-ghost" data-f="addCk">Tambah langkah</button>
      <label class="jd-gap">Lampiran <span class="hint">Opsional. Gambar atau file apa saja, maksimal ${MAX_FILE_MB} MB per file</span></label>
      <div class="jd-files" id="jdfFiles"></div>
      <label class="jd-drop" id="jdfDrop"><input type="file" id="jdfFile" multiple><b>Pilih file</b><span class="hint">atau tarik ke sini, atau tempel gambar dengan Ctrl + V</span></label>
      <div class="error-msg" id="jdfMsg" style="display:none; margin-top:14px;" role="alert"></div>
      <div class="modal-sticky-actions"><div class="modal-actions"><button type="button" class="btn-outline" data-f="close">Batal</button><button type="button" class="btn" id="jdfSave" data-f="save">Simpan Tugas</button></div></div>
    </div>`;
    document.body.appendChild(overlay);
    ['jdfTanggal', 'jdfJam', 'jdfDeadline'].forEach((id) => attachPicker($(id)));
    drawFiles();
    overlay.addEventListener('input', () => { form.dirty = true; });
    // Tanggal mulai diganti: deadline ikut kalau belum diubah sendiri, atau kalau jadi lebih awal dari tanggal mulai.
    let ownDeadline = !!v.id;
    $('jdfDeadline').addEventListener('input', () => { ownDeadline = true; });
    $('jdfTanggal').addEventListener('change', () => {
      const d = $('jdfTanggal').value;
      const dl = $('jdfDeadline').value;
      if (!d || (!dl && ownDeadline)) return;
      if (!ownDeadline) $('jdfDeadline').value = defaultDeadline(d);
      else if (dl.slice(0, 10) < d) $('jdfDeadline').value = d + dl.slice(10);
    });
    let downOnScrim = false;
    overlay.addEventListener('mousedown', (e) => { downOnScrim = e.target === overlay; });
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) { if (downOnScrim) closeForm(); return; }
      const el = e.target.closest('[data-f]');
      if (!el || form.busy) return;
      const f = el.dataset.f;
      if (f === 'close') closeForm();
      else if (f === 'save') save();
      else if (f === 'rm') { el.parentNode.remove(); form.dirty = true; }
      else if (f === 'addLink') addRow('jdfLinks', linkRow({}));
      else if (f === 'addCk') addRow('jdfChecks', ckRow({}));
      else if (f === 'rmKeep' || f === 'rmFresh') { form[f === 'rmKeep' ? 'keep' : 'fresh'].splice(Number(el.dataset.i), 1); form.dirty = true; drawFiles(); }
    });
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeForm(); }
      if (e.key !== 'Enter') return;
      if (e.target.classList.contains('jdf-ck')) { e.preventDefault(); addRow('jdfChecks', ckRow({})); }
      else if (e.target.id === 'jdfJudul') { e.preventDefault(); save(); }
    });
    overlay.addEventListener('paste', (e) => { const f = [...((e.clipboardData && e.clipboardData.files) || [])]; if (f.length) { e.preventDefault(); addFiles(f); } });
    $('jdfFile').addEventListener('change', (e) => { const f = [...e.target.files]; e.target.value = ''; addFiles(f); });
    // File yang meleset dari kotak tidak boleh membuat browser membuka filenya dan membuang isian.
    overlay.addEventListener('dragover', (e) => { e.preventDefault(); $('jdfDrop').classList.add('is-over'); });
    overlay.addEventListener('dragleave', () => $('jdfDrop').classList.remove('is-over'));
    overlay.addEventListener('drop', (e) => { e.preventDefault(); $('jdfDrop').classList.remove('is-over'); addFiles([...e.dataTransfer.files]); });
    $('jdfJudul').focus();
  }
  function addRow(id, html) { $(id).insertAdjacentHTML('beforeend', html); $(id).lastElementChild.querySelector('input').focus(); }
  function closeForm(force) {
    if (!overlay || (form.busy && force !== true)) return;
    if (force !== true && form.dirty && !confirm('Tutup tanpa menyimpan? Isian tugas ini akan hilang.')) return;
    form.fresh.forEach((f) => f.url && URL.revokeObjectURL(f.url));
    closePicker();
    overlay.remove(); overlay = null; form = null;
  }
  function drawFiles() {
    const cell = (inner, act, i) => `<span class="jd-file-edit">${inner}<button type="button" data-f="${act}" data-i="${i}" aria-label="Hapus lampiran">${icon(I.x)}</button></span>`;
    const box = (name, size) => `<span class="jd-file">${icon(I.file)}<span>${esc(name)}</span><em>${sizeText(size)}</em></span>`;
    $('jdfFiles').innerHTML = form.keep.map((f, i) => cell(f.image ? `<span class="jd-thumb"><img data-thumb="${esc(f.id)}" alt="${esc(f.name)}"></span>` : box(f.name, f.size), 'rmKeep', i)).join('')
      + form.fresh.map((f, i) => cell(f.url ? `<span class="jd-thumb"><img src="${f.url}" alt="${esc(f.file.name)}"></span>` : box(f.file.name, f.file.size), 'rmFresh', i)).join('');
    loadThumbs($('jdfFiles'));
  }
  // File asli diunggah apa adanya. Untuk gambar dibuat juga versi kecil supaya daftar tugas tetap ringan.
  function makeThumb(file) {
    return new Promise((resolve) => {
      if (!IMG_TYPES[ext(file.name)]) { resolve(null); return; }
      const url = URL.createObjectURL(file);
      const img = new Image();
      const finish = (b) => { URL.revokeObjectURL(url); resolve(b); };
      img.onload = () => {
        const k = Math.min(1, 240 / Math.min(img.width, img.height), 720 / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
        const g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
        c.toBlob(finish, 'image/jpeg', 0.8);
      };
      img.onerror = () => finish(null);
      img.src = url;
    });
  }
  async function addFiles(files) {
    const cur = form;
    for (const file of files) {
      if (!cur || cur.busy) return;
      if (file.size > MAX_FILE_MB * 1048576) { say(`"${file.name}" terlalu besar, maksimal ${MAX_FILE_MB} MB.`, 'err'); continue; }
      if (!file.size) { say(`"${file.name}" kosong atau berupa folder.`, 'err'); continue; }
      const thumb = await makeThumb(file);
      if (form !== cur) return;
      if (cur.keep.length + cur.fresh.length >= MAX_FILES) { say(`Maksimal ${MAX_FILES} lampiran per tugas.`, 'err'); return; }
      cur.fresh.push({ file, thumb, url: thumb ? URL.createObjectURL(thumb) : '' });
      cur.dirty = true;
      drawFiles();
    }
  }
  function showMsg(m) { const el = $('jdfMsg'); el.textContent = m; el.style.display = m ? 'block' : 'none'; }
  async function save() {
    if (form.busy) return;
    const body = {
      judul: $('jdfJudul').value.trim(), orang: $('jdfOrang').value, tanggal: $('jdfTanggal').value, jam: $('jdfJam').value, deadline: $('jdfDeadline').value.slice(0, 16),
      kategori: $('jdfKategori').value, prioritas: $('jdfPrioritas').value, ulang: $('jdfUlang').value, deskripsi: $('jdfDesk').value,
      links: [...overlay.querySelectorAll('#jdfLinks .jd-row')].map((r) => ({ url: r.querySelector('.jdf-url').value.trim(), label: r.querySelector('.jdf-label').value.trim() })).filter((l) => l.url),
      checklist: [...overlay.querySelectorAll('.jdf-ck')].map((i) => ({ text: i.value.trim(), done: !!i.dataset.done })).filter((c) => c.text),
    };
    if (!body.judul) { showMsg('Isi tugasnya dulu.'); $('jdfJudul').focus(); return; }
    if (!body.tanggal) { showMsg('Pilih tanggal mulainya dulu.'); $('jdfTanggal').focus(); return; }
    if (body.deadline && body.deadline.slice(0, 10) < body.tanggal) { showMsg('Deadline tidak boleh sebelum tanggal mulai.'); $('jdfDeadline').focus(); return; }
    const btn = $('jdfSave');
    form.busy = true; btn.disabled = true; btn.textContent = 'Menyimpan...'; showMsg('');
    try {
      if (form.id) {
        await api('/jadwal/' + form.id, { method: 'PATCH', body: JSON.stringify({ ...body, keep_files: form.keep.map((f) => f.id) }) });
        await uploadFresh();
      } else {
        // id langsung dicatat: kalau unggah file gagal, klik Simpan lagi tidak membuat tugas dobel.
        form.id = (await api('/jadwal', { method: 'POST', body: JSON.stringify(body) })).id;
        await uploadFresh();
      }
      closeForm(true);
      say('Tugas disimpan.', 'ok');
    } catch (e) {
      form.busy = false; btn.disabled = false; btn.textContent = 'Simpan Tugas';
      showMsg(e.message || 'Gagal menyimpan. Coba lagi.');
    }
    load();
  }
  function uploadFile(id, file, thumb) {
    const fd = new FormData();
    fd.append('file', file, file.name);
    if (thumb) fd.append('thumb', thumb, 'thumb.jpg');
    return api(`/jadwal/${id}/files`, { method: 'POST', body: fd });
  }
  async function uploadFresh() {
    while (form.fresh.length) {
      const { file, thumb, url } = form.fresh[0];
      const r = await uploadFile(form.id, file, thumb);
      form.keep.push(r.file);
      form.fresh.shift();
      if (url) URL.revokeObjectURL(url);
      drawFiles();
    }
  }

  build();
  window.initJadwal = function () { render(); load(); renderPush(); };
  // Sisa waktu deadline diperbarui tiap menit.
  visibleInterval(() => { if (state.loaded && panel.style.display !== 'none' && !document.querySelector('.modal-overlay[role], .jd-form')) render(); }, 60000);
  // Halaman dibuka langsung di ?tab=jadwal: showPanel() sudah jalan sebelum file ini dimuat.
  if (panel.style.display !== 'none') window.initJadwal();
})();
