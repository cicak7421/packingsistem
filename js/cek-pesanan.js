const user = requireLogin(['admin', 'cs', 'inventory']);
if (user) renderAppShell('cek-pesanan');

const LATE_PAGE_LIMIT = 30;
let latePage = 1;
let lateLevel = 'all';
let lateRows = {};
let cvOrders = {};

const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDT = (v) => (v ? new Date(v).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-');
const isAdmin = !!(user && user.role === 'admin');
const canUnvalidate = !!(user && (user.role === 'admin' || user.role === 'cs'));

// ---------- Cek satu pesanan ----------
document.getElementById('cvInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); cvLookup(); }
});

async function cvLookup(value) {
  const input = document.getElementById('cvInput');
  if (typeof value === 'string') input.value = value;
  const q = input.value.trim();
  const out = document.getElementById('cvResult');
  if (!q) return;
  out.innerHTML = '<div class="card"><div class="empty-state">Mengecek...</div></div>';
  try {
    const data = await api('/cek-pesanan/lookup?q=' + encodeURIComponent(q));
    if (!data.orders.length) {
      out.innerHTML = '<div class="result-box result-danger"><div class="icon">' + statusIcon('warn') + '</div><div class="msg">Pesanan tidak ditemukan</div><div class="sub">Cek lagi nomornya. Bisa jadi pesanannya belum diimport.</div></div>';
      return;
    }
    cvOrders = Object.fromEntries(data.orders.map((o) => [o.id, o]));
    const note = !data.exact ? `<div class="hint" style="margin-bottom:10px;">Tidak ada yang cocok persis, menampilkan ${data.orders.length} pesanan yang mengandung "${esc(q)}".</div>` : '';
    out.innerHTML = note + data.orders.map(orderCardHtml).join('');
    input.select();
  } catch (e) {
    out.innerHTML = `<div class="result-box result-danger"><div class="icon">${statusIcon('warn')}</div><div class="msg">${esc(e.message)}</div></div>`;
  }
}

function checkIcon(level) { return statusIcon(level === 'ok' ? 'ok' : level === 'warn' ? 'warn' : 'err'); }

function formatPackingTime(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return 'Tidak tercatat';
  const timeZone = 'Asia/Jakarta';
  const day = date.toLocaleDateString('en-GB', { timeZone }).replace(/\//g, '-');
  const time = date.toLocaleTimeString('en-GB', { timeZone });
  return `${day} ${time} WIB`;
}

function orderCardHtml(o) {
  const lateCls = o.late && o.late.level === 'critical' ? 'cv-critical' : o.late && o.late.is_late ? 'cv-late' : '';
  const validCls = o.validated_at ? 'cv-valid' : '';
  const packed = o.status_packing === 'sudah_packing';
  const packBadge = packed
    ? '<span class="badge badge-ok">Sudah Packing</span>' : '<span class="badge badge-warn">Belum Packing</span>';
  const resiMap = { belum_dikirim: ['badge-muted', 'Belum Dikirim'], dikirim: ['badge-ok', 'Dikirim'], diterima: ['badge-ok', 'Diterima'] };
  const [rc, rl] = resiMap[o.status_resi] || ['badge-muted', o.status_resi || '-'];

  const items = o.items.length ? `
    <table class="cv-items">
      <thead><tr><th>SKU</th><th>Produk di Inventory</th><th>Jumlah</th><th>Stok Sekarang</th></tr></thead>
      <tbody>${o.items.map((i) => `
        <tr>
          <td><b>${esc(i.sku)}</b></td>
          <td>${i.registered ? esc(i.name) : '<span class="bad">Belum terdaftar</span>'}</td>
          <td>&times;${i.qty}</td>
          <td>${i.registered ? `<span class="${i.stock_enough || packed ? 'good' : 'bad'}">${i.stock_qty}</span>` : '-'}</td>
        </tr>`).join('')}
      </tbody>
    </table>` : '<div class="hint" style="margin-bottom:14px;">Pesanan ini tidak punya SKU.</div>';

  const validated = o.validated_at ? `
    <div class="cv-valid-box">Sudah divalidasi oleh <b>${esc(o.validated_by_name || 'N/A')}</b> · ${fmtDT(o.validated_at)}${o.validation_note ? `<br><span style="font-weight:500;">Catatan: ${esc(o.validation_note)}</span>` : ''}</div>
    ${canUnvalidate ? `<button class="btn-outline" onclick="cvUnvalidate(${o.id})">Batalkan validasi</button>` : ''}` : '';

  const errors = o.checks.some((c) => c.level === 'error');
  const validateForm = `
    <input id="cvNote-${o.id}" type="text" maxlength="300" placeholder="Catatan (opsional), misalnya: box sudah dicek 2x">
    <button class="btn" onclick="cvValidate(${o.id}, false)" ${errors ? 'disabled title="Selesaikan masalah yang ditandai merah dulu"' : ''}>${o.validated_at ? 'Validasi Ulang' : 'Validasi Pesanan'}</button>
    ${errors && isAdmin ? `<button class="btn-outline btn-danger-outline" onclick="cvValidate(${o.id}, true)" title="Khusus admin">Tetap Validasi</button>` : ''}`;

  return `
  <div class="card cv-order ${lateCls} ${validCls}" id="cv-card-${o.id}">
    ${o.late && o.late.is_late ? `<div class="late-banner static">${o.late.level === 'critical' ? 'Paket kritis' : 'Paket terlambat dikirim'}. Umur pesanan ${o.late.age_label}. Prioritaskan pengiriman hari ini.</div>` : ''}
    <div class="cv-head">
      <div>
        <div class="cv-no">${esc(o.no_pesanan)}</div>
        <div class="hint">Resi: ${esc(o.no_resi || '-')}${o.opsi_pengiriman ? ` · ${esc(o.opsi_pengiriman)}` : ''}</div>
      </div>
      <div class="cv-badges">
        ${lateBadge(o.late)}
        ${packBadge}
        <span class="badge ${rc}">${rl}</span>
        ${o.validated_at ? '<span class="badge badge-ok">Tervalidasi</span>' : '<span class="badge badge-muted">Belum Divalidasi</span>'}
      </div>
    </div>
    <div class="cv-grid" style="grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); overflow-wrap: anywhere;">
      <div><span class="lbl">Toko / Platform</span>${esc([o.toko, platformLabel(o.platform)].filter(Boolean).join(' · ') || '-')}</div>
      <div><span class="lbl">Penerima</span>${esc(o.nama_penerima || '-')}${o.kota ? ` (${esc(o.kota)})` : ''}</div>
      <div><span class="lbl">Pesanan dibuat</span>${esc(o.waktu_pesanan_dibuat || '-')}</div>
      <div><span class="lbl">Dipacking oleh</span>${packed ? esc(o.packed_by_name || 'N/A') : '-'}</div>
      <div><span class="lbl">Waktu packing</span>${packed ? formatPackingTime(o.packed_at) : '-'}</div>
    </div>
    <ul class="cv-checks">
      ${o.checks.map((c) => `<li class="cv-check ${c.level}"><span class="ico">${checkIcon(c.level)}</span><span>${esc(c.text)}</span></li>`).join('')}
    </ul>
    ${items}
    <div class="cv-validate">${o.validated_at ? validated : validateForm}</div>
    ${o.validated_at ? `<div class="cv-validate" style="border-top:none; padding-top:10px;">${validateForm}</div>` : ''}
  </div>`;
}

async function cvValidate(id, force) {
  const note = (document.getElementById('cvNote-' + id) || {}).value || '';
  if (force && !confirm('Pesanan ini masih punya masalah yang ditandai merah. Tetap validasi?')) return;
  try {
    const data = await api(`/cek-pesanan/${id}/validate`, { method: 'POST', body: JSON.stringify({ note, force }) });
    replaceCard(data.order);
    loadLate(latePage);
  } catch (e) {
    if (e.status === 409 && e.data && e.data.order) replaceCard(e.data.order);
    alert(e.message);
  }
}

async function cvUnvalidate(id) {
  if (!confirm('Batalkan validasi pesanan ini?')) return;
  try {
    const data = await api(`/cek-pesanan/${id}/validate`, { method: 'DELETE' });
    replaceCard(data.order);
    loadLate(latePage);
  } catch (e) { alert(e.message); }
}

function replaceCard(order) {
  cvOrders[order.id] = order;
  const el = document.getElementById('cv-card-' + order.id);
  if (el) el.outerHTML = orderCardHtml(order);
}

// ---------- Daftar paket telat ----------
function setLateLevel(level) {
  lateLevel = level;
  document.getElementById('lateStatCritical').classList.toggle('active', level === 'critical');
  document.getElementById('lateStatAll').classList.toggle('active', level === 'all');
  document.getElementById('lateStatSoon').classList.toggle('active', level === 'soon');
  loadLate(1);
}

async function loadCounts() {
  try {
    const d = await api('/cek-pesanan/late-count');
    document.getElementById('cntCritical').textContent = d.critical_count;
    document.getElementById('cntLate').textContent = d.late_count;
    document.getElementById('cntSoon').textContent = d.soon_count;
    const t = d.thresholds || {};
    document.getElementById('hintCritical').textContent = t.critical_hours ? `> ${t.critical_hours} jam` : '';
    document.getElementById('hintLate').textContent = t.late_hours ? `> ${t.late_hours} jam` : '';
    document.getElementById('hintSoon').textContent = t.soon_hours ? `${t.soon_hours}–${t.late_hours} jam` : '';
  } catch (e) { /* diamkan */ }
}

async function loadLate(page) {
  latePage = Math.max(1, page || 1);
  const tbody = document.getElementById('lateTable');
  const title = { all: 'Paket Terlambat Dikirim', critical: 'Paket Kritis', soon: 'Paket Hampir Terlambat' }[lateLevel];
  document.getElementById('lateTitle').innerHTML = `${title} <span class="hint">Terlama di atas. Klik baris untuk mengecek.</span>`;
  try {
    const params = new URLSearchParams({ level: lateLevel, page: latePage, limit: LATE_PAGE_LIMIT });
    const pf = document.getElementById('latePackingFilter').value;
    if (pf) params.set('status_packing', pf);
    const [data] = await Promise.all([api('/cek-pesanan/late?' + params.toString()), loadCounts()]);
    lateRows = Object.fromEntries(data.orders.map((o) => [o.id, o]));
    tbody.innerHTML = data.orders.map((o) => `
      <tr class="order-row ${lateRowClass(o)}" data-q="${esc(o.no_resi || o.no_pesanan)}" onclick="cvLookup(this.dataset.q); window.scrollTo({ top: 0, behavior: 'smooth' });">
        <td>${lateBadge(o.late)}</td>
        <td>${esc(o.no_pesanan)}</td>
        <td>${esc(o.no_resi || '-')}</td>
        <td>${esc([o.toko, platformLabel(o.platform)].filter(Boolean).join(' · ') || '-')}</td>
        <td>${esc(o.opsi_pengiriman || '-')}</td>
        <td>${esc(o.nama_penerima || '-')}</td>
        <td>${formatSkuChips(o.sku)}</td>
        <td>${o.status_packing === 'sudah_packing' ? '<span class="badge badge-ok">Sudah</span>' : '<span class="badge badge-warn">Belum</span>'}</td>
        <td>${o.validated_at ? '<span class="badge badge-ok">Valid</span>' : '<span class="badge badge-muted">-</span>'}</td>
      </tr>`).join('') || `<tr><td colspan="9" class="empty-state">${lateLevel === 'soon' ? 'Tidak ada paket yang hampir terlambat.' : 'Tidak ada paket terlambat.'}</td></tr>`;

    const totalPages = Math.max(1, Math.ceil((data.total || 0) / LATE_PAGE_LIMIT));
    document.getElementById('latePageInfo').textContent = data.total ? `Halaman ${latePage} dari ${totalPages} (${data.total} paket)` : '';
    document.getElementById('latePrev').disabled = latePage <= 1;
    document.getElementById('lateNext').disabled = latePage >= totalPages;
    document.getElementById('lateUpdated').textContent = 'Diperbarui ' + new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="9" class="empty-state">${esc(e.message)}</td></tr>`;
  }
}

// Helper SKU chip (sama seperti di dashboard)
function formatSkuChips(skuRaw) {
  const str = String(skuRaw || '').trim();
  if (!str) return '-';
  const chips = str.split(',').map((p) => p.trim()).filter(Boolean).map((p) => {
    const m = p.match(/^(.*?)\s+x(\d+)$/i);
    return m ? `<span class="sku-chip">${esc(m[1])} <span class="sku-chip-qty">&times;${m[2]}</span></span>` : `<span class="sku-chip">${esc(p)}</span>`;
  });
  return `<div class="sku-chip-list">${chips.join('')}</div>`;
}

if (user) {
  const params = new URLSearchParams(location.search);
  const lv = params.get('level');
  if (['all', 'critical', 'soon'].includes(lv)) lateLevel = lv;
  setLateLevel(lateLevel);
  const q = params.get('q');
  if (q) cvLookup(q);
  visibleInterval(() => loadLate(latePage), 60000);
}
