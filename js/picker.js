// Pemilih tanggal & jam sendiri (pengganti bawaan browser): bahasa Indonesia, 24 jam, jam mentok di 23
// dan menit mentok di 59 (tidak berputar balik ke 00).
//
//   attachPicker(input)  untuk <input type="date | time | datetime-local">
//
// Input aslinya tetap ada (disembunyikan) dengan id dan format nilai yang sama, jadi kode halaman tetap
// membaca / mengisi `.value` dan menerima event input + change seperti biasa.
// Atribut opsional: data-min="#idInputLain" = tanggal sebelum nilai input itu tidak bisa dipilih.
(function () {
  'use strict';
  const pad = (n) => String(n).padStart(2, '0');
  const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10); // kalender WIB
  const add = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
  const fmt = (s, o) => new Date(s + 'T00:00:00Z').toLocaleDateString('id-ID', { timeZone: 'UTC', ...o });
  const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const CAL = svg('<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17"/><path d="M8 3v4"/><path d="M16 3v4"/>');
  const CLOCK = svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>');
  const ROW = 36; // tinggi satu baris angka, sama dengan .dtp-wheel button di css/style.css
  let open = null; // { el, close }

  function wheel(count, value, label, onPick) {
    const el = document.createElement('div');
    el.className = 'dtp-wheel';
    el.tabIndex = 0;
    el.setAttribute('role', 'spinbutton');
    el.setAttribute('aria-label', label);
    el.setAttribute('aria-valuemin', 0);
    el.setAttribute('aria-valuemax', count - 1);
    el.innerHTML = Array.from({ length: count }, (_, i) => `<button type="button" tabindex="-1" data-n="${i}">${pad(i)}</button>`).join('');
    let cur = -1;
    let typed = '';
    let typedAt = 0;
    const clamp = (n) => Math.max(0, Math.min(count - 1, n));
    function mark(n, tell) {
      if (n === cur) return;
      if (el.children[cur]) el.children[cur].classList.remove('on');
      cur = n;
      el.children[n].classList.add('on');
      el.setAttribute('aria-valuenow', n);
      if (tell) onPick(n);
    }
    const middle = () => clamp(Math.round(el.scrollTop / ROW));
    let target = null; // tujuan gulir otomatis (klik / ketik / tombol cepat); selama menuju ke sana, angka yang terlewati tidak dihitung
    function go(n, smooth, tell = true) {
      target = clamp(n);
      mark(target, tell);
      el.scrollTo({ top: target * ROW, behavior: smooth ? 'smooth' : 'auto' });
    }
    // Digulir sendiri: angka yang berada di tengah = yang terpilih.
    ['wheel', 'touchstart', 'pointerdown'].forEach((ev) => el.addEventListener(ev, () => { target = null; }, { passive: true }));
    el.addEventListener('scroll', () => {
      if (target === null) mark(middle(), true);
      else if (middle() === target && Math.abs(el.scrollTop - target * ROW) < 2) target = null;
    });
    el.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { go(Number(b.dataset.n), true); el.focus({ preventScroll: true }); } });
    el.addEventListener('keydown', (e) => {
      const step = { ArrowUp: -1, ArrowDown: 1, PageUp: -5, PageDown: 5, Home: -count, End: count }[e.key];
      if (step) { e.preventDefault(); go(cur + step); return; }
      if (!/^\d$/.test(e.key)) return;
      e.preventDefault(); // ketik angkanya langsung, mis. 1 lalu 7 = 17
      typed = Date.now() - typedAt < 1200 && typed.length < 2 ? typed + e.key : e.key;
      typedAt = Date.now();
      if (Number(typed) < count) go(Number(typed)); else { typed = e.key; go(Number(typed)); }
    });
    return { el, set: (n) => go(n, true, false), init: () => go(value, false, false), get: () => (target === null ? middle() : target) };
  }

  function show(input, btn, kind) {
    if (open) { const same = open.btn === btn; open.close(); if (same) return; }
    const start = input.value;
    const hasDate = kind !== 'time';
    const hasTime = kind !== 'date';
    const minEl = input.dataset.min ? document.querySelector(input.dataset.min) : null;
    const min = (minEl && minEl.value) || '';
    let date = hasDate ? start.slice(0, 10) : '';
    let [h, m] = hasTime && start ? start.slice(-5).split(':').map(Number) : [kind === 'time' ? 9 : 17, 0];
    let month = (date || (min > today() ? min : today())).slice(0, 7);

    const el = document.createElement('div');
    el.className = `dtp dtp-${kind}`;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', kind === 'time' ? 'Pilih jam' : 'Pilih tanggal');
    el.innerHTML = `<div class="dtp-body">
        ${hasDate ? '<div class="dtp-cal"></div>' : ''}
        ${hasTime ? '<div class="dtp-time"><div class="dtp-time-head"><span>Jam</span><span>Menit</span></div><div class="dtp-wheels"></div><div class="dtp-quick"></div></div>' : ''}
      </div>
      <div class="dtp-foot">${input.required || input.dataset.required ? '<span></span>' : '<button type="button" class="btn-ghost" data-p="clear">Kosongkan</button>'}<button type="button" class="btn btn-sm" data-p="ok">Selesai</button></div>`;

    const value = () => (kind === 'date' ? date : kind === 'time' ? `${pad(h)}:${pad(m)}` : date ? `${date}T${pad(h)}:${pad(m)}` : '');
    function commit(v) {
      if (v === input.value) return;
      input.value = v;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function close() {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      el.remove(); if (shade) shade.remove();
      btn.setAttribute('aria-expanded', 'false');
      open = null;
    }
    const done = () => { close(); btn.focus({ preventScroll: true }); };
    const outside = (e) => { if (!el.contains(e.target) && !btn.contains(e.target)) close(); };

    function drawCal() {
      const box = el.querySelector('.dtp-cal');
      const first = month + '-01';
      const from = add(first, -((new Date(first + 'T00:00:00Z').getUTCDay() + 6) % 7));
      const now = today();
      const quick = [['Hari ini', now], ['Besok', add(now, 1)], ['Minggu depan', add(now, 7)]].filter(([, d]) => d >= min);
      box.innerHTML = `<div class="dtp-head"><button type="button" data-p="month" data-v="-1" aria-label="Bulan sebelumnya">${svg('<path d="m15 6-6 6 6 6"/>')}</button><b>${fmt(first, { month: 'long', year: 'numeric' })}</b><button type="button" data-p="month" data-v="1" aria-label="Bulan berikutnya">${svg('<path d="m9 6 6 6-6 6"/>')}</button></div>
        <div class="dtp-grid">${['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'].map((d) => `<span>${d}</span>`).join('')}${Array.from({ length: 42 }, (_, i) => add(from, i)).map((d) => `<button type="button" data-p="day" data-v="${d}" class="${d.slice(0, 7) !== month ? 'is-out ' : ''}${d === now ? 'is-today ' : ''}${d === date ? 'is-on' : ''}"${d < min ? ' disabled' : ''}${d === date ? ' aria-current="date"' : ''} aria-label="${fmt(d, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}">${Number(d.slice(8))}</button>`).join('')}</div>
        <div class="dtp-quick">${quick.map(([l, d]) => `<button type="button" data-p="day" data-v="${d}" class="${d === date ? 'is-on' : ''}">${l}</button>`).join('')}</div>`;
    }
    let hours;
    let mins;
    function drawQuick() {
      if (hasTime) el.querySelector('.dtp-time .dtp-quick').innerHTML = [9, 12, 17, 21].map((x) => `<button type="button" data-p="time" data-v="${x}" class="${x === h && m === 0 ? 'is-on' : ''}">${pad(x)}.00</button>`).join('');
    }
    function timePicked() {
      if (hasDate && !date) { date = today() >= min ? today() : min; drawCal(); }
      drawQuick();
      commit(value());
    }

    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-p]');
      if (!b) return;
      const v = b.dataset.v;
      if (b.dataset.p === 'month') {
        const [y, mo] = month.split('-').map(Number);
        month = new Date(Date.UTC(y, mo - 1 + Number(v), 1)).toISOString().slice(0, 7);
        drawCal();
        el.querySelector(`[data-p="month"][data-v="${v}"]`).focus();
      } else if (b.dataset.p === 'day') {
        date = v; month = v.slice(0, 7);
        commit(value());
        if (kind === 'date') { done(); return; }
        drawCal();
      } else if (b.dataset.p === 'time') { h = Number(v); m = 0; hours.set(h); mins.set(0); timePicked(); }
      else if (b.dataset.p === 'clear') { commit(''); done(); }
      else {
        if (hasTime) { h = hours.get(); m = mins.get(); } // gulirannya mungkin belum sempat tercatat
        if (kind !== 'datetime' || date) commit(value());
        done();
      }
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commit(start); done(); } // batal = kembali ke nilai semula
      else if (e.key === 'Enter' && !e.target.closest('[data-p]')) { e.preventDefault(); el.querySelector('[data-p="ok"]').click(); }
      else if (e.target.dataset.p === 'day' && e.target.closest('.dtp-grid')) {
        const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
        if (!step) return;
        e.preventDefault();
        const d = add(e.target.dataset.v, step);
        if (d < min) return;
        if (!el.querySelector(`.dtp-grid [data-v="${d}"]`)) { month = d.slice(0, 7); drawCal(); }
        el.querySelector(`.dtp-grid [data-v="${d}"]`).focus();
      }
    });

    // Layar HP: lembar dari bawah. Layar lebar: di bawah kolomnya, atau di atas kalau tidak muat.
    const sheet = window.innerWidth <= 640;
    let shade = null;
    function place() {
      if (sheet) return;
      if (!btn.isConnected) { close(); return; }
      const r = btn.getBoundingClientRect();
      const w = el.offsetWidth;
      const ht = el.offsetHeight;
      const below = r.bottom + 6 + ht <= innerHeight - 8;
      el.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
      el.style.top = Math.max(8, below ? r.bottom + 6 : r.top - ht - 6 >= 8 ? r.top - ht - 6 : innerHeight - ht - 8) + 'px';
    }
    if (sheet) { shade = document.createElement('div'); shade.className = 'dtp-shade'; document.body.appendChild(shade); el.classList.add('is-sheet'); }
    if (hasDate) drawCal();
    document.body.appendChild(el);
    if (hasTime) {
      hours = wheel(24, h, 'Jam', (n) => { h = n; timePicked(); });
      mins = wheel(60, m, 'Menit', (n) => { m = n; timePicked(); });
      el.querySelector('.dtp-wheels').append(hours.el, mins.el);
      hours.init(); mins.init(); drawQuick();
    }
    place();
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    open = { btn, close };
    const f = el.querySelector('.dtp-grid .is-on, .dtp-grid .is-today:not(:disabled)') || el.querySelector('.dtp-wheel, .dtp-grid button:not(:disabled)');
    if (f) f.focus({ preventScroll: true });
  }

  window.attachPicker = function (input) {
    if (!input || input.dataset.picker) return;
    const kind = { date: 'date', time: 'time', 'datetime-local': 'datetime' }[input.type];
    if (!kind) return;
    input.dataset.picker = kind;
    const first = input.value; // sudah divalidasi browser selama tipenya masih date / time
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dtp-field';
    btn.id = input.id + 'Btn';
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = `<span></span>${kind === 'time' ? CLOCK : CAL}`;
    const label = input.getAttribute('aria-label') || '';
    const lab = document.querySelector(`label[for="${input.id}"]`);
    if (lab) lab.htmlFor = btn.id;
    const sync = () => {
      const v = input.value;
      const time = kind === 'date' ? '' : v.slice(-5).replace(':', '.');
      const text = !v ? '' : kind === 'time' ? time : fmt(v.slice(0, 10), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) + (time ? `, ${time}` : '');
      btn.firstChild.textContent = text || (kind === 'time' ? 'Pilih jam' : 'Pilih tanggal');
      btn.classList.toggle('is-empty', !text);
      if (label) btn.setAttribute('aria-label', `${label}: ${text || 'belum dipilih'}`);
    };
    input.type = 'hidden';
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    Object.defineProperty(input, 'value', { configurable: true, get() { return desc.get.call(this); }, set(v) { desc.set.call(this, v); sync(); } });
    input.value = first;
    input.focus = () => btn.focus();
    btn.addEventListener('click', () => show(input, btn, kind));
    input.after(btn);
  };
  window.closePicker = () => { if (open) open.close(); };
})();
