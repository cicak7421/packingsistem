// Menu "Invoice & Sablon" (admin & CS): kalkulator biaya sablon sekaligus pembuat invoice offline,
// riwayat, dan laporan sablon bulanan. Backend: api/_lib/routes/invoice.js.
// Dimuat setelah dashboard.js dan picker.js (pakai api, estEsc, toast, attachPicker).
(function () {
  'use strict';

  const REFRESH_MS = 5 * 60e3; // harga offline dibaca ulang selama menu ini terbuka
  const $ = (id) => document.getElementById(id);
  const esc = (v) => estEsc(v);
  const say = (m, t) => toast(m, t || 'info');
  const num = (n) => Math.round(Number(n) || 0).toLocaleString('id-ID');
  const rp = (n) => 'Rp ' + num(n);
  const digits = (v) => { const s = String(v ?? '').replace(/\D/g, ''); return s ? Number(s) : ''; };
  const noInv = (n) => 'INV-' + String(n).padStart(5, '0');
  const today = () => todayWIBDateStr();
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const tgl = (s) => formatShortDate(s);
  const bulanLabel = (m, opt) => new Date(m + '-01T00:00:00Z').toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC', ...opt });
  const ICON_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

  const ICON_OK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

  const st = { tab: 'buat', meta: null, metaAt: 0, prices: new Map(), f: null, list: { filter: 'semua', q: '', page: 1, seq: 0, rows: [] }, bulan: '', lapSeq: 0 };
  let uid = 0;
  let searchTimer = null;

  const newItem = () => ({ id: ++uid, sku: '', nama: '', namaAuto: true, qty: '', harga: '', hargaAuto: true, warna: [] });
  const newForm = () => ({
    id: null, jenis: 'invoice', nomor: null, tanggal: today(), customer: '', hp: '', alamat: '', sales: (st.meta && st.meta.me.name) || '',
    metode: 'Transfer', status: 'belum', catatan: '', diskon_tipe: 'rp', diskon_nilai: '', ongkir: '', tarif: null, items: [newItem()],
  });

  // ---------- Harga ----------
  // Kode yang diketik CS dicocokkan ke kode di tab Harga Offline: HB01S -> HBS, NPB2M -> NPBM, CB1L -> CB-L, SP70M -> SP70.
  function findPrice(raw) {
    const k = String(raw || '').toUpperCase().replace(/\s+/g, '');
    if (!k) return null;
    const P = st.prices;
    if (P.has(k)) return P.get(k);
    let m = /^(CB|HB|NPB)-?\d+-?(S|M|L|XL)$/.exec(k);
    if (m) return P.get(`${m[1]}-${m[2]}`) || P.get(m[1] + m[2]) || null;
    m = /^(.*\d)(S|M|L|XL)$/.exec(k);
    return (m && P.get(m[1])) || null;
  }
  function skuHint(it) {
    if (!it.sku || !st.meta) return '';
    const p = findPrice(it.sku);
    if (p) {
      const beda = st.f.jenis === 'invoice' && it.harga !== '' && it.harga !== p.harga;
      return `${p.ukuran ? esc(p.ukuran) + ' &middot; ' : ''}Harga offline ${rp(p.harga)}${beda ? ' <button type="button" class="btn-ghost iv-pakai" data-a="pakai">Pakai harga ini</button>' : ''}`;
    }
    const k = it.sku.replace(/\s+/g, '');
    const sizes = ['S', 'M', 'L', 'XL', 'B'].map((s) => k + s).filter((s) => st.prices.has(s));
    if (sizes.length) return `Pilih ukurannya: ${sizes.map((s) => `<button type="button" class="btn-ghost iv-pakai" data-a="ukuran" data-v="${esc(s)}">${esc(s)}</button>`).join(' ')}`;
    return `<span class="iv-warn">Kode ini tidak ada di price list.${st.f.jenis === 'invoice' ? ' Isi harganya manual.' : ''}</span>`;
  }
  const namaFor = (it) => { const p = findPrice(it.sku); return (st.meta && st.meta.names[it.sku]) || (p ? p.nama : ''); };
  function applySku(it) {
    const p = findPrice(it.sku);
    if (it.hargaAuto) it.harga = p ? p.harga : '';
    if (it.namaAuto) it.nama = namaFor(it);
  }

  // ---------- Hitungan (server menghitung ulang waktu disimpan) ----------
  const tarif = () => st.f.tarif || (st.meta && st.meta.tarif) || 2200;
  function calc() {
    const f = st.f;
    const inv = f.jenis === 'invoice';
    const c = { barang: 0, pcs: 0, cetak: 0 };
    f.items.forEach((it) => {
      const w = sum(it.warna);
      const q = Number(it.qty) || 0;
      if (inv) c.barang += q * (Number(it.harga) || 0);
      if (w) c.pcs += q;
      c.cetak += q * w;
    });
    c.sablon = c.cetak * tarif();
    c.subtotal = c.barang + c.sablon;
    const dv = inv ? Number(f.diskon_nilai) || 0 : 0;
    c.diskon = Math.round(f.diskon_tipe === 'persen' ? (c.subtotal * dv) / 100 : dv);
    c.ongkir = inv ? Number(f.ongkir) || 0 : 0;
    c.total = c.subtotal - c.diskon + c.ongkir;
    return c;
  }

  // ---------- Kerangka ----------
  function build() {
    const p = $('panel-invoice');
    if (p.firstElementChild) return;
    const filters = [['semua', 'Semua'], ['belum', 'Belum Lunas'], ['lunas', 'Lunas'], ['sablon', 'Ada Sablon'], ['batal', 'Dibatalkan']];
    p.innerHTML = `
      <h1 class="page-title">Invoice &amp; Sablon</h1>
      <p class="page-subtitle">Hitung biaya sablon per SKU, buat invoice untuk customer offline, dan lihat total sablon tiap bulan.</p>
      <div class="todo-tabs iv-tabs" role="tablist">
        <button type="button" role="tab" data-tab="buat">Hitung &amp; Buat</button>
        <button type="button" role="tab" data-tab="riwayat">Riwayat</button>
        <button type="button" role="tab" data-tab="laporan">Laporan Sablon</button>
      </div>
      <div id="ivNotice"></div>
      <div id="iv-buat"></div>
      <div id="iv-riwayat" hidden>
        <div class="card">
          <div class="todo-toolbar">
            <div class="todo-tabs" id="ivFilter">${filters.map(([k, l]) => `<button type="button" data-f="${k}">${l}</button>`).join('')}</div>
            <input type="text" class="search-input" id="ivCari" placeholder="Cari No. Invoice, customer, No. HP..." aria-label="Cari invoice">
          </div>
          <div id="ivList" class="table-bleed"></div>
        </div>
      </div>
      <div id="iv-laporan" hidden></div>`;
    p.addEventListener('click', onClick);
    p.addEventListener('input', onInput);
    p.addEventListener('change', onChange);
    p.addEventListener('focusout', (e) => { // selesai mengetik kode: rapikan hurufnya
      const it = e.target.dataset && e.target.dataset.k === 'sku' && itemOf(e.target);
      if (it) { e.target.value = it.sku; paintItem(it); }
    });
  }

  window.initInvoice = async function () {
    build();
    if (!st.f) { st.f = newForm(); renderForm(); }
    setTab(st.tab);
    await loadMeta();
    if (!window.__ivTimer) {
      window.__ivTimer = visibleInterval(() => {
        if ($('panel-invoice').style.display !== 'none' && Date.now() - st.metaAt >= REFRESH_MS - 1000) loadMeta();
      }, 60e3);
    }
  };

  async function loadMeta(force) {
    try {
      const m = await api('/invoice/meta' + (force ? '?segarkan=1' : ''));
      const first = !st.meta;
      st.meta = m;
      st.metaAt = Date.now();
      st.prices = new Map(m.prices.list.map((x) => [x.sku, x]));
      paintNotice();
      // Harga yang belum diubah manual ikut harga terbaru; invoice tersimpan yang sedang diubah tidak ikut.
      if (!st.f.id) st.f.items.forEach((it) => { if (it.sku) applySku(it); });
      if (first) {
        if (!st.f.sales) st.f.sales = m.me.name;
        renderForm();
        return;
      }
      $('ivSku').innerHTML = skuOptions();
      if ($('ivNomor') && !st.f.id) $('ivNomor').textContent = noInv(m.nomor);
      st.f.items.forEach((it) => paintItem(it));
      paintInfo();
      paintTotals();
    } catch (e) {
      $('ivNotice').innerHTML = `<div class="notice"><span>${esc(e.message)}</span></div>`;
    }
  }

  // Tanpa rekening, invoice tidak bisa di-download.
  function paintNotice() {
    const { profil: p, me } = st.meta;
    $('ivNotice').innerHTML = p.nama && p.rekening ? '' : `<div class="notice"><span>${p.nama ? 'Rekening' : 'Data toko'} untuk invoice belum diisi, jadi invoice belum bisa di-download. ${me.admin ? 'Isi di bagian Data toko di bawah.' : 'Minta admin mengisinya.'}</span></div>`;
  }

  function setTab(t) {
    st.tab = t;
    $('panel-invoice').querySelectorAll('[data-tab]').forEach((b) => { const on = b.dataset.tab === t; b.classList.toggle('active', on); b.setAttribute('aria-selected', on); });
    ['buat', 'riwayat', 'laporan'].forEach((x) => { $('iv-' + x).hidden = x !== t; });
    if (t === 'riwayat') loadList();
    if (t === 'laporan') loadLaporan();
  }

  // ---------- Form ----------
  const skuOptions = () => [...st.prices.values()].map((p) => `<option value="${esc(p.sku)}">${esc([p.nama, p.ukuran, rp(p.harga)].filter(Boolean).join(' · '))}</option>`).join('');
  const opt = (v, l, cur) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(l)}</option>`;
  const money = (v) => (v === '' ? '' : num(v));

  function itemHtml(it, i) {
    const inv = st.f.jenis === 'invoice';
    const sisi = [inv ? opt(0, 'Tanpa sablon', it.warna.length) : it.warna.length ? '' : opt(0, 'Pilih sisi', 0), ...[1, 2, 3, 4].map((n) => opt(n, n + ' sisi', it.warna.length))];
    const warna = (w, k) => `<div><label for="ivW${it.id}-${k}">Warna sisi ${k + 1}</label><select id="ivW${it.id}-${k}" data-k="warna" data-i="${k}">${Array.from({ length: Math.max(6, w) }, (_, n) => opt(n + 1, `${n + 1} warna`, w)).join('')}</select></div>`;
    return `<div class="iv-item" data-id="${it.id}">
      <div class="iv-item-head"><b>Barang ${i + 1}</b>${st.f.items.length > 1 ? `<button type="button" class="icon-btn" data-a="hapus" aria-label="Hapus barang ${i + 1}" title="Hapus barang">${ICON_X}</button>` : ''}</div>
      <div class="iv-grid${inv ? '' : ' is-sablon'}">
        <div class="iv-c-sku"><label for="ivS${it.id}">Kode SKU</label><input id="ivS${it.id}" data-k="sku" list="ivSku" value="${esc(it.sku)}" maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="Contoh: SP70M"></div>
        <div class="iv-c-nama"><label for="ivN${it.id}">Nama produk</label><input id="ivN${it.id}" data-k="nama" value="${esc(it.nama)}" maxlength="120" autocomplete="off"></div>
        <div><label for="ivQ${it.id}">Jumlah (pcs)</label><input id="ivQ${it.id}" data-k="qty" inputmode="numeric" value="${money(it.qty)}" autocomplete="off" placeholder="0"></div>
        ${inv ? `<div><label for="ivH${it.id}">Harga satuan</label><input id="ivH${it.id}" data-k="harga" inputmode="numeric" value="${money(it.harga)}" autocomplete="off" placeholder="0"></div>` : ''}
      </div>
      <div class="hint iv-hint" data-o="hint">${skuHint(it)}</div>
      <div class="iv-sablon">
        <div><label for="ivSisi${it.id}">Sablon</label><select id="ivSisi${it.id}" data-k="sisi">${sisi.join('')}</select></div>
        ${it.warna.map(warna).join('')}
      </div>
      <div class="iv-rumus" data-o="rumus">${rumus(it)}</div>
    </div>`;
  }
  function rumus(it) {
    const q = Number(it.qty) || 0;
    const w = sum(it.warna);
    const rows = [];
    if (st.f.jenis === 'invoice' && q && it.harga !== '') rows.push([`${esc(it.sku || 'Barang')}: ${num(q)} pcs × ${rp(it.harga)}`, q * it.harga]);
    if (w && q) rows.push([`Sablon: ${num(q)} pcs × ${it.warna.length > 1 ? `(${it.warna.join(' + ')})` : w} warna × ${rp(tarif())}`, q * w * tarif()]);
    return rows.map(([a, b]) => `<div><span>${a}</span><b>${rp(b)}</b></div>`).join('');
  }

  function renderForm() {
    const f = st.f;
    const inv = f.jenis === 'invoice';
    const seg = (attr, v, l, cur) => `<button type="button" ${attr}="${v}" class="${v === cur ? 'active' : ''}" aria-pressed="${v === cur}">${l}</button>`;
    $('iv-buat').innerHTML = `
      <datalist id="ivSku">${skuOptions()}</datalist>
      <div class="iv-layout">
        <div>
          ${f.id ? `<div class="notice iv-edit"><span>Mengubah <b>${inv ? noInv(f.nomor) : 'catatan sablon ' + tgl(f.tanggal)}</b></span><button type="button" class="btn-ghost" data-a="baru">Batal ubah</button></div>`
    : `<div class="todo-tabs iv-jenis" role="group" aria-label="Jenis">${seg('data-jenis', 'invoice', 'Invoice customer', f.jenis)}${seg('data-jenis', 'sablon', 'Catat sablon saja', f.jenis)}</div>`}
          <div class="card">
            <div class="card-title">Barang <span class="hint" id="ivInfo"></span></div>
            <div id="ivItems">${f.items.map(itemHtml).join('')}</div>
            <button type="button" class="btn-outline" data-a="tambah">Tambah Barang</button>
          </div>
          <div class="card">
            <div class="card-title">${inv ? `Data Customer <span class="hint">No. Invoice otomatis${f.id || st.meta ? `: <b id="ivNomor">${noInv(f.id ? f.nomor : st.meta.nomor)}</b>` : ''}</span>` : 'Keterangan'}</div>
            <div class="iv-data">
              <div><label for="ivTanggal">Tanggal</label><input type="date" id="ivTanggal" data-f="tanggal" data-required="1" value="${f.tanggal}"></div>
              <div><label for="ivCustomer">${inv ? 'Nama customer' : 'Customer <span class="hint">Opsional</span>'}</label><input id="ivCustomer" data-f="customer" value="${esc(f.customer)}" maxlength="120" autocomplete="off"></div>
              ${inv ? `<div><label for="ivHp">No. HP <span class="hint">Opsional</span></label><input id="ivHp" data-f="hp" inputmode="tel" value="${esc(f.hp)}" maxlength="40" autocomplete="off"></div>
              <div class="is-wide"><label for="ivAlamat">Alamat <span class="hint">Opsional</span></label><input id="ivAlamat" data-f="alamat" value="${esc(f.alamat)}" maxlength="300" autocomplete="off"></div>` : ''}
              <div><label for="ivSales">Sales / kasir</label><input id="ivSales" data-f="sales" value="${esc(f.sales)}" maxlength="80" autocomplete="off"></div>
              ${inv ? `<div><label for="ivMetode">Metode bayar</label><select id="ivMetode" data-f="metode">${((st.meta && st.meta.metode) || ['Transfer']).map((m) => opt(m, m, f.metode)).join('')}</select></div>
              ${f.id ? '' : `<div><label for="ivStatus">Status</label><select id="ivStatus" data-f="status">${opt('belum', 'Belum Lunas', f.status)}${opt('lunas', 'Lunas', f.status)}</select></div>`}` : ''}
              <div class="is-wide"><label for="ivCatatan">Catatan internal <span class="hint">${inv ? 'Tidak dicetak di invoice' : 'Misalnya No. Pesanan Shopee'}</span></label><input id="ivCatatan" data-f="catatan" value="${esc(f.catatan)}" maxlength="500" autocomplete="off"></div>
            </div>
          </div>
        </div>
        <aside class="card iv-sum">
          <div class="card-title">${inv ? 'Total Invoice' : 'Total Sablon'}</div>
          <div class="iv-sum-rows" id="ivBiaya"></div>
          ${inv ? `<div class="iv-sum-form">
            <label for="ivDiskon">Diskon</label>
            <div class="iv-diskon"><input id="ivDiskon" data-f="diskon_nilai" inputmode="decimal" value="${f.diskon_tipe === 'rp' ? money(f.diskon_nilai) : String(f.diskon_nilai).replace('.', ',')}" placeholder="0" autocomplete="off">
              <div class="todo-seg" role="group" aria-label="Jenis diskon">${seg('data-diskon', 'rp', 'Rp', f.diskon_tipe)}${seg('data-diskon', 'persen', '%', f.diskon_tipe)}</div></div>
            <label for="ivOngkir">Ongkir / biaya lain</label><input id="ivOngkir" data-f="ongkir" inputmode="numeric" value="${money(f.ongkir)}" placeholder="0" autocomplete="off">
          </div>` : ''}
          <div class="iv-sum-rows" id="ivTotal" aria-live="polite"></div>
          <div class="error-msg" id="ivErr" style="display:none;" role="alert"></div>
          <button type="button" class="btn iv-save" id="ivSave" data-a="simpan">${f.id ? 'Simpan Perubahan' : inv ? 'Simpan Invoice' : 'Simpan Catatan Sablon'}</button>
        </aside>
      </div>
      ${inv && !f.id && st.meta ? profilHtml() : ''}`;
    attachPicker($('ivTanggal'));
    paintInfo();
    paintTotals();
  }

  const itemOf = (target) => { const el = target.closest('.iv-item'); return el && st.f.items.find((x) => x.id === Number(el.dataset.id)); };
  function paintItem(it) {
    const el = $('ivItems').querySelector(`[data-id="${it.id}"]`);
    if (!el) return;
    ['nama', 'harga'].forEach((k) => {
      const inp = el.querySelector(`[data-k="${k}"]`);
      if (inp && inp !== document.activeElement) inp.value = k === 'harga' ? money(it.harga) : it.nama;
    });
    el.querySelector('[data-o="hint"]').innerHTML = skuHint(it);
    el.querySelector('[data-o="rumus"]').innerHTML = rumus(it);
  }
  function renderItems() { $('ivItems').innerHTML = st.f.items.map(itemHtml).join(''); }
  function paintInfo() {
    if (!st.meta || !$('ivInfo')) return;
    const p = st.meta.prices;
    const jam = new Date(p.at).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
    $('ivInfo').innerHTML = (p.stale
      ? `<span class="iv-warn">Google Sheet sedang tidak terbaca, memakai harga ${esc(jam)}</span>`
      : `Harga dari <a href="${esc(p.sheet_url)}" target="_blank" rel="noopener">tab Harga Offline</a>, ${esc(jam)}`)
      + ' <button type="button" class="btn-ghost iv-pakai" data-a="segarkan">Ambil harga terbaru</button>';
  }
  function paintTotals() {
    if (!$('ivTotal')) return;
    const c = calc();
    const inv = st.f.jenis === 'invoice';
    const row = (a, b, cls) => `<div class="${cls || ''}"><span>${a}</span><b>${b}</b></div>`;
    $('ivBiaya').innerHTML = (inv ? row('Harga barang', rp(c.barang)) : row('Jumlah disablon', num(c.pcs) + ' pcs') + row('Total cetakan', num(c.cetak)))
      + row(`Sablon <span class="hint">${rp(tarif())} per sisi per warna</span>`, rp(c.sablon)) + (inv ? row('Subtotal', rp(c.subtotal), 'is-line') : '');
    $('ivTotal').innerHTML = (c.diskon ? row('Potongan diskon', '- ' + rp(c.diskon)) : '') + row('Total', rp(c.total), 'is-total') + (inv && c.total ? rekHtml(c.total) : '');
  }
  // Rekening yang akan tercetak; aturannya sama dengan rekeningFor di api/_lib/invoiceDoc.js.
  function rekHtml(total) {
    if (!st.meta) return '';
    const p = st.meta.profil;
    const rek = (total < st.meta.batas_rekening && p.rekening_kecil) || p.rekening;
    return rek ? `<p class="hint iv-rek">Rekening di invoice:<br>${esc(rek).replace(/\n/g, '<br>')}</p>` : '';
  }
  function showErr(m) { const e = $('ivErr'); e.textContent = m || ''; e.style.display = m ? 'block' : 'none'; }

  // Titik ribuan ditambahkan sambil mengetik; posisi kursor dihitung dari kanan supaya tidak loncat.
  function formatMoney(t, v) {
    const right = t.value.length - t.selectionEnd;
    t.value = money(v);
    const at = Math.max(0, t.value.length - right);
    if (document.activeElement === t) t.setSelectionRange(at, at);
  }
  function onInput(e) {
    const t = e.target;
    if (t.id === 'ivCari') {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { st.list.q = t.value.trim(); st.list.page = 1; loadList(); }, 300);
      return;
    }
    const k = t.dataset.k;
    if (k === 'sisi' || k === 'warna') return; // ditangani onChange
    if (k) {
      const it = itemOf(t);
      if (k === 'sku') { it.sku = t.value.toUpperCase().trim(); applySku(it); }
      if (k === 'nama') { it.nama = t.value; it.namaAuto = !t.value; }
      if (k === 'qty' || k === 'harga') { it[k] = digits(t.value); formatMoney(t, it[k]); }
      if (k === 'harga') it.hargaAuto = false;
      paintItem(it);
      paintTotals();
      return;
    }
    const key = t.dataset.f;
    if (!key) return;
    const f = st.f;
    if (key === 'ongkir' || (key === 'diskon_nilai' && f.diskon_tipe === 'rp')) { f[key] = digits(t.value); formatMoney(t, f[key]); }
    else if (key === 'diskon_nilai') f.diskon_nilai = Number(t.value.replace(',', '.').replace(/[^\d.]/g, '')) || '';
    else f[key] = t.value;
    paintTotals();
  }
  function onChange(e) {
    const t = e.target;
    const k = t.dataset.k;
    if (k !== 'sisi' && k !== 'warna') return;
    const it = itemOf(t);
    if (k === 'sisi') {
      it.warna = Array.from({ length: Number(t.value) }, (_, i) => it.warna[i] || 1);
      const id = t.id;
      renderItems();
      $(id).focus();
    } else { it.warna[Number(t.dataset.i)] = Number(t.value); paintItem(it); }
    paintTotals();
  }

  // ---------- Simpan ----------
  async function save() {
    const f = st.f;
    const inv = f.jenis === 'invoice';
    showErr('');
    const items = f.items.filter((it) => it.sku || it.nama || it.qty); // baris yang kosong sama sekali dilewati
    if (!items.length) { showErr('Isi minimal satu barang'); return; }
    if (inv && !f.customer.trim()) { showErr('Nama customer wajib diisi'); $('ivCustomer').focus(); return; }
    const btn = $('ivSave');
    btn.disabled = true; btn.classList.add('is-busy');
    try {
      const { id, nomor: _n, tarif: _t, items: _i, ...rest } = f;
      const { order } = await api('/invoice' + (id ? '/' + id : ''), {
        method: id ? 'PUT' : 'POST',
        body: JSON.stringify({ ...rest, diskon_nilai: f.diskon_nilai || 0, ongkir: f.ongkir || 0, items: items.map(({ sku, nama, qty, harga, warna }) => ({ sku, nama, qty, harga, warna })) }),
      });
      st.f = newForm();
      if (!inv) st.f.jenis = 'sablon';
      renderForm();
      loadMeta();
      if (inv) savedModal(order); else say(`Catatan sablon ${num(order.sablon_pcs)} pcs tersimpan, biaya ${rp(order.sablon_biaya)}.`, 'ok');
    } catch (e) {
      showErr(e.message || 'Gagal menyimpan. Coba lagi.');
      btn.disabled = false; btn.classList.remove('is-busy');
    }
  }

  function savedModal(o) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = `<div class="modal-box" style="max-width:440px;" role="dialog" aria-modal="true" aria-labelledby="ivOkT">
      <div class="modal-header"><div><div class="modal-title" id="ivOkT">${noInv(o.nomor)} tersimpan</div><div class="modal-subtitle">${esc(o.customer)}, total ${rp(o.total)}</div></div>
      <button type="button" class="modal-close" data-m="close" aria-label="Tutup">&times;</button></div>
      <p class="hint" style="margin:0;">Download filenya untuk dikirim ke customer. Bisa di-download lagi kapan saja dari Riwayat.</p>
      <div class="modal-actions"><button type="button" class="btn-outline" data-m="docx">Download Word</button><button type="button" class="btn" data-m="pdf">Download PDF</button></div></div>`;
    document.body.appendChild(el);
    const key = (e) => { if (e.key === 'Escape') close(); };
    const close = () => { document.removeEventListener('keydown', key); el.remove(); };
    document.addEventListener('keydown', key);
    el.addEventListener('click', (e) => {
      const m = e.target === el ? 'close' : e.target.dataset.m;
      if (m === 'close') close(); else if (m) download(`/invoice/${o.id}/file?format=${m}`, e.target);
    });
    el.querySelector('.btn').focus();
  }

  async function download(path, btn) {
    btn.disabled = true;
    try {
      const r = await fetch(API_BASE + path, { headers: { Authorization: 'Bearer ' + getToken() } });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Download gagal. Coba lagi.');
      const m = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') || '');
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement('a');
      a.href = url; a.download = m ? m[1] : 'invoice'; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      say(`${a.download} sudah di-download.`, 'ok');
    } catch (e) { say(e.message, 'err'); }
    btn.disabled = false;
  }

  // ---------- Riwayat ----------
  function orderRow(o) {
    const inv = o.jenis === 'invoice';
    const act = (a, t, cls) => `<button type="button" class="btn-outline btn-sm ${cls || ''}" data-a="${a}">${t}</button>`;
    const lunas = o.status === 'lunas';
    const status = o.batal ? '<span class="badge badge-muted">Dibatalkan</span>' : inv ? lunas ? `<span class="badge badge-ok">${ICON_OK} Lunas</span>` : '<button type="button" class="badge badge-warn" data-a="lunas" title="Klik kalau sudah dibayar">Belum Lunas</button>' : '';
    return `<tr data-order="${o.id}"><td>${inv ? noInv(o.nomor) : 'Catatan sablon'}<div class="hint">${tgl(o.tanggal)}</div></td>
      <td>${esc(o.customer || '-')}${o.hp || o.catatan ? `<div class="hint">${esc([o.hp, o.catatan].filter(Boolean).join(' · '))}</div>` : ''}</td>
      <td><div class="sku-chip-list">${o.items.map((it) => `<span class="sku-chip">${esc(it.sku || it.nama)} <span class="sku-chip-qty">×${num(it.qty)}</span></span>`).join('')}</div></td>
      <td class="iv-r">${o.sablon_cetak ? `${rp(o.sablon_biaya)}<div class="hint">${num(o.sablon_pcs)} pcs</div>` : '-'}</td>
      <td class="iv-r">${inv ? `<b>${rp(o.total)}</b>${o.diskon ? `<div class="hint">Diskon ${rp(o.diskon)}</div>` : ''}` : '-'}</td>
      <td>${status}</td>
      <td><div class="row-actions">${o.batal ? act('aktifkan', 'Aktifkan Lagi') : `${inv ? act('pdf', 'PDF') + act('docx', 'Word') : ''}${act('ubah', 'Ubah')}${lunas && user.role !== 'admin' ? '' : act('batalkan', 'Batalkan', 'btn-danger-outline')}`}</div></td></tr>`;
  }
  async function loadList() {
    const l = st.list;
    const seq = ++l.seq;
    $('ivFilter').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.f === l.filter));
    if (!l.rows.length) $('ivList').innerHTML = '<div class="empty-state empty-loading">Memuat data...</div>';
    try {
      const d = await api('/invoice?' + new URLSearchParams({ filter: l.filter, q: l.q, page: l.page }));
      if (seq !== l.seq) return;
      l.rows = d.orders;
      if (!d.orders.length) {
        $('ivList').innerHTML = `<div class="empty-state">${l.q ? 'Tidak ada invoice yang cocok dengan pencarian ini.' : l.filter === 'semua' ? 'Belum ada invoice. Buat yang pertama lewat Hitung &amp; Buat.' : 'Tidak ada data di kategori ini.'}</div>`;
        return;
      }
      $('ivList').innerHTML = `<div class="table-wrap"><table class="iv-table"><thead><tr><th>No. Invoice</th><th>Customer</th><th>SKU</th><th class="iv-r">Sablon</th><th class="iv-r">Total</th><th>Status</th><th></th></tr></thead><tbody>${d.orders.map(orderRow).join('')}</tbody></table></div>
        ${d.pages > 1 ? `<div class="pagination-bar"><span class="hint">Halaman ${d.page} dari ${d.pages} (${num(d.total)} data)</span><div class="pagination-controls"><button type="button" class="btn-outline" data-hal="-1" ${d.page <= 1 ? 'disabled' : ''}>&larr; Sebelumnya</button><button type="button" class="btn-outline" data-hal="1" ${d.page >= d.pages ? 'disabled' : ''}>Selanjutnya &rarr;</button></div></div>` : ''}`;
    } catch (e) {
      if (seq === l.seq) $('ivList').innerHTML = `<div class="empty-state">${esc(e.message)}</div>`;
    }
  }

  function editOrder(o) {
    st.f = {
      id: o.id, jenis: o.jenis, nomor: o.nomor, tanggal: o.tanggal, customer: o.customer, hp: o.hp, alamat: o.alamat, sales: o.sales, metode: o.metode, status: o.status, catatan: o.catatan,
      diskon_tipe: o.diskon_tipe, diskon_nilai: Number(o.diskon_nilai) || '', ongkir: Number(o.ongkir) || '', tarif: o.tarif_sablon,
      items: o.items.map((it) => ({ ...newItem(), ...it, warna: [...it.warna], namaAuto: false, hargaAuto: false })),
    };
    setTab('buat');
    renderForm();
    window.scrollTo({ top: 0 });
  }

  // Belum Lunas -> Lunas. Satu arah: server juga menolak kalau dikembalikan.
  function lunasModal(o) {
    const back = document.activeElement;
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = `<div class="modal-box ivl" role="dialog" aria-modal="true" aria-labelledby="ivlT">
      <div class="ivl-top"><div class="ivl-ico"><svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="32" cy="32" r="28" stroke-width="3" pathLength="100"/><path d="m20 33 8.5 8.5L45 24.5" stroke-width="4.5" pathLength="100"/></svg></div>
        <div class="ivl-title" id="ivlT" aria-live="polite">Pembayaran sudah masuk?</div>
        <div class="ivl-total">${rp(o.total)}</div></div>
      <div class="ivl-info"><div><span>No. Invoice</span><b>${noInv(o.nomor)}</b></div><div><span>Customer</span><b>${esc(o.customer)}</b></div><div><span>Metode bayar</span><b>${esc(o.metode)}</b></div>
        <div><span>Status</span><b class="ivl-alur"><span class="badge badge-warn">Belum Lunas</span><span aria-label="menjadi">&rarr;</span><span class="badge badge-ok">Lunas</span></b></div></div>
      <p class="ivl-note">Setelah jadi Lunas, status tidak bisa dikembalikan ke Belum Lunas, dan invoice ini hanya bisa dibatalkan admin.</p>
      <div class="error-msg" style="display:none;" role="alert"></div>
      <div class="modal-actions"><button type="button" class="btn-outline" data-m="close">Belum</button><button type="button" class="btn ivl-ok" data-m="ok">Ya, Sudah Lunas</button></div></div>`;
    document.body.appendChild(el);
    const box = el.firstElementChild;
    const ok = el.querySelector('.ivl-ok');
    let busy = false;
    const close = () => { if (busy) return; document.removeEventListener('keydown', key); el.remove(); if (back && back.isConnected) back.focus({ preventScroll: true }); };
    const key = (e) => {
      if (e.key === 'Escape') close();
      if (e.key === 'Tab') { // fokus tetap di dalam popup
        const f = [...box.querySelectorAll('button:not(:disabled)')];
        const i = f.indexOf(document.activeElement);
        e.preventDefault();
        if (f.length) f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length].focus();
      }
    };
    document.addEventListener('keydown', key);
    el.addEventListener('click', async (e) => {
      const m = e.target === el ? 'close' : e.target.dataset.m;
      if (m === 'close') { close(); return; }
      if (m !== 'ok' || busy) return;
      busy = true; ok.disabled = true; ok.classList.add('is-busy');
      const err = el.querySelector('.error-msg');
      err.style.display = 'none';
      try {
        await api('/invoice/' + o.id, { method: 'PATCH', body: JSON.stringify({ status: 'lunas' }) });
        busy = false;
        box.classList.add('is-done');
        el.querySelector('.ivl-title').textContent = `${noInv(o.nomor)} Lunas`;
        el.querySelector('.modal-actions').innerHTML = '<button type="button" class="btn" data-m="close">Selesai</button>';
        el.querySelector('.modal-actions .btn').focus();
        loadList();
      } catch (x) {
        busy = false; ok.disabled = false; ok.classList.remove('is-busy');
        err.textContent = x.message; err.style.display = 'block';
      }
    });
    ok.focus();
  }

  async function orderAction(a, o, btn) {
    const nama = o.jenis === 'invoice' ? noInv(o.nomor) : 'Catatan sablon ' + tgl(o.tanggal);
    if (a === 'pdf' || a === 'docx') { download(`/invoice/${o.id}/file?format=${a}`, btn); return; }
    if (a === 'ubah') { editOrder(o); return; }
    if (a === 'lunas') { lunasModal(o); return; }
    const batal = a === 'batalkan';
    if (batal && !confirm(`Batalkan ${nama}?\n\nDatanya tidak dihitung lagi di laporan sablon. Bisa diaktifkan lagi dari filter Dibatalkan.`)) return;
    btn.disabled = true;
    try {
      await api('/invoice/' + o.id, { method: 'PATCH', body: JSON.stringify({ batal }) });
      say(`${nama} ${batal ? 'dibatalkan' : 'aktif lagi'}.`, 'ok');
      loadList();
    } catch (e) { btn.disabled = false; say(e.message, 'err'); }
  }

  // ---------- Laporan ----------
  const geser = (m, n) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7); };
  function tabel(head, rows) {
    return `<div class="table-bleed"><div class="table-wrap"><table><thead><tr>${head.map(([t, r]) => `<th${r ? ' class="iv-r"' : ''}>${t}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div></div>`;
  }
  function barBulan(m, aktif, max) {
    const info = `${bulanLabel(m.bulan)}: ${num(m.pcs)} pcs, ${rp(m.biaya)}`;
    const h = m.pcs ? Math.max(3, Math.round((m.pcs / max) * 110)) : 2;
    return `<button type="button" data-bulan="${m.bulan}" class="${m.bulan === aktif ? 'active' : ''}" title="${info}" aria-label="${info}"><span>${m.pcs ? num(m.pcs) : ''}</span><i style="height:${h}px"></i><span>${bulanLabel(m.bulan, { month: 'short', year: '2-digit' })}</span></button>`;
  }
  async function loadLaporan() {
    const ini = today().slice(0, 7);
    st.bulan = st.bulan || ini;
    const seq = ++st.lapSeq;
    const box = $('iv-laporan');
    if (!box.firstElementChild) box.innerHTML = '<div class="empty-state empty-loading">Memuat data...</div>';
    try {
      const d = await api('/invoice/laporan?bulan=' + st.bulan);
      if (seq !== st.lapSeq) return;
      const t = d.total;
      const max = Math.max(1, ...d.bulanan.map((m) => m.pcs));
      const stat = (v, l, h) => `<div class="stat-card"><div class="stat-value" title="${v}">${v}</div><div class="stat-label">${l}</div>${h ? `<div class="hint">${h}</div>` : ''}</div>`;
      const kosong = `<div class="empty-state">Belum ada sablon di ${bulanLabel(d.bulan)}.</div>`;
      const td = (v, r) => `<td${r ? ' class="iv-r"' : ''}>${v}</td>`;
      const skuRows = d.per_sku.map((s) => `<tr>${td(esc(s.sku))}${td(esc(s.nama || '-'))}${td(num(s.order), 1)}${td(num(s.pcs), 1)}${td(num(s.cetak), 1)}${td(`<b>${rp(s.biaya)}</b>`, 1)}</tr>`);
      const detRows = d.rincian.map((r) => `<tr>${td(tgl(r.tanggal))}${td(`${r.nomor || 'Tanpa invoice'}<div class="hint">${esc(r.customer || r.catatan || '')}</div>`)}${td(esc(r.sku))}${td(`${r.warna.length} sisi <span class="hint">${r.warna.join(' + ')} warna</span>`)}${td(num(r.qty), 1)}${td(`<b>${rp(r.biaya)}</b>`, 1)}</tr>`);
      box.innerHTML = `
        <div class="perf-toolbar iv-bulan">
          <button type="button" class="perf-chip" data-bulan="${geser(d.bulan, -1)}" aria-label="Bulan sebelumnya">&larr;</button>
          <b>${bulanLabel(d.bulan)}</b>
          <button type="button" class="perf-chip" data-bulan="${geser(d.bulan, 1)}" aria-label="Bulan berikutnya" ${d.bulan >= ini ? 'disabled' : ''}>&rarr;</button>
          ${d.bulan === ini ? '' : `<button type="button" class="perf-chip" data-bulan="${ini}">Bulan Ini</button>`}
          <button type="button" class="btn-outline iv-export" data-a="export" ${d.rincian.length ? '' : 'disabled'}>Export ke Excel</button>
        </div>
        <div class="stat-row stat-row-4">
          ${stat(num(t.pcs) + ' pcs', 'Total Disablon')}${stat(rp(t.biaya), 'Total Biaya Sablon', 'Sebelum diskon invoice')}${stat(num(t.cetak), 'Total Cetakan', 'Pcs × jumlah warna di semua sisi')}${stat(num(t.order), 'Jumlah Order')}
        </div>
        <div class="card"><div class="card-title">Per SKU</div>${skuRows.length ? tabel([['SKU'], ['Nama Produk'], ['Order', 1], ['Pcs', 1], ['Cetakan', 1], ['Biaya Sablon', 1]], skuRows) : kosong}</div>
        <div class="card"><div class="card-title">12 Bulan Terakhir <span class="hint">Jumlah pcs disablon. Klik bulan untuk membuka laporannya.</span></div><div class="iv-tahun">${d.bulanan.map((m) => barBulan(m, d.bulan, max)).join('')}</div></div>
        <div class="card"><div class="card-title">Rincian</div>${detRows.length ? tabel([['Tanggal'], ['Order'], ['SKU'], ['Sisi & Warna'], ['Pcs', 1], ['Biaya Sablon', 1]], detRows) : kosong}</div>`;
    } catch (e) {
      if (seq === st.lapSeq) box.innerHTML = `<div class="empty-state">${esc(e.message)}</div>`;
    }
  }

  // ---------- Data toko (kop, rekening) ----------
  function profilHtml() {
    const { profil: p, me } = st.meta;
    const kosong = !p.nama || !p.rekening;
    if (!me.admin) return '';
    return `<details class="card iv-profil plain" ${kosong ? 'open' : ''}><summary>Data toko di invoice (khusus admin)</summary>
      <div class="iv-data">
        <div><label for="ivpNama">Nama toko</label><input id="ivpNama" value="${esc(p.nama)}" maxlength="80"></div>
        <div><label for="ivpAlamat">Alamat dan No. Telp</label><input id="ivpAlamat" value="${esc(p.alamat)}" maxlength="200"></div>
        <div><label for="ivpRekKecil">Rekening untuk total di bawah ${rp(st.meta.batas_rekening)}</label><textarea id="ivpRekKecil" rows="2" placeholder="Kalau kosong, memakai rekening perusahaan">${esc(p.rekening_kecil)}</textarea></div>
        <div><label for="ivpRek">Rekening untuk total ${rp(st.meta.batas_rekening)} ke atas</label><textarea id="ivpRek" rows="2">${esc(p.rekening)}</textarea></div>
        <div class="is-wide"><label for="ivpTutup">Kalimat di bawah halaman</label><textarea id="ivpTutup" rows="2" maxlength="200">${esc(p.penutup)}</textarea></div>
      </div><button type="button" class="btn-outline" data-a="profil">Simpan Data Toko</button></details>`;
  }
  async function saveProfil(btn) {
    btn.disabled = true;
    try {
      const { profil } = await api('/invoice/profil', { method: 'PUT', body: JSON.stringify({ nama: $('ivpNama').value, alamat: $('ivpAlamat').value, rekening: $('ivpRek').value, rekening_kecil: $('ivpRekKecil').value, penutup: $('ivpTutup').value }) });
      st.meta.profil = profil;
      paintNotice();
      paintTotals();
      say('Data toko tersimpan. Berlaku untuk semua invoice yang di-download setelah ini.', 'ok');
    } catch (e) { say(e.message, 'err'); }
    btn.disabled = false;
  }

  // ---------- Klik ----------
  function onClick(e) {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    const d = b.dataset;
    const f = st.f;
    if (d.tab) { setTab(d.tab); return; }
    if (d.f && b.parentElement.id === 'ivFilter') { Object.assign(st.list, { filter: d.f, page: 1 }); loadList(); return; }
    if (d.hal) { st.list.page += Number(d.hal); loadList(); return; }
    if (d.bulan) { st.bulan = d.bulan; loadLaporan(); return; }
    if (d.jenis) { if (f.jenis !== d.jenis) { f.jenis = d.jenis; renderForm(); } return; }
    if (d.diskon) {
      if (f.diskon_tipe !== d.diskon) { f.diskon_tipe = d.diskon; f.diskon_nilai = ''; renderForm(); $('ivDiskon').focus(); }
      return;
    }
    const tr = b.closest('[data-order]');
    if (tr && d.a) { orderAction(d.a, st.list.rows.find((o) => o.id === Number(tr.dataset.order)), b); return; }
    const it = itemOf(b);
    switch (d.a) {
      case 'tambah': { const n = newItem(); f.items.push(n); renderItems(); $('ivS' + n.id).focus(); break; }
      case 'hapus': f.items = f.items.filter((x) => x !== it); renderItems(); paintTotals(); break;
      case 'pakai': it.hargaAuto = true; applySku(it); paintItem(it); paintTotals(); break;
      case 'ukuran': it.sku = d.v; applySku(it); $('ivS' + it.id).value = it.sku; paintItem(it); paintTotals(); break;
      case 'segarkan': b.disabled = true; loadMeta(true).then(() => { if (st.meta && !st.meta.prices.stale) say('Harga offline sudah yang terbaru.', 'ok'); }); break;
      case 'baru': st.f = newForm(); renderForm(); break;
      case 'simpan': save(); break;
      case 'profil': saveProfil(b); break;
      case 'export': download('/invoice/laporan/export?bulan=' + st.bulan, b); break;
      default:
    }
  }

  // Halaman dibuka langsung di ?tab=invoice: showPanel() sudah jalan sebelum file ini dimuat.
  if ($('panel-invoice').style.display !== 'none') window.initInvoice();
})();
