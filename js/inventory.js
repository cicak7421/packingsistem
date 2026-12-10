const user = requireLogin(['admin', 'inventory', 'packing', 'cs']);
if (user) renderAppShell('inventory');

// PERMS mulai dari data localStorage (bisa basi kalau admin baru aja ubah izin), lalu
// di-refresh dari /auth/me (selalu ambil dari DB) begitu halaman dibuka -- biar perubahan
// izin dari "Atur Akses Akun" langsung kepakai tanpa user harus logout-login dulu.
const PERMS = (user && user.permissions) || {};
// Admin selalu boleh akses semua aksi kelola inventory (nambah/edit/hapus produk, adjust stok,
// dll) -- sama kayak backend (lihat requirePermission di auth.js, role admin selalu bypass).
// Ini jaga-jaga kalau data permissions di sesi login somehow kosong/gak lengkap.
const isAdmin = !!(user && user.role === 'admin');
function canManageProducts() { return !!(PERMS.manage_products || isAdmin); }
function canAdjustStock() { return !!(PERMS.adjust_stock || isAdmin); }
function applyPermissionUI() {
  const btnAdd = document.getElementById('btnAddProduct');
  if (btnAdd) btnAdd.style.display = canManageProducts() ? '' : 'none';
  const btnImp = document.getElementById('btnImportStock');
  if (btnImp) btnImp.style.display = (canAdjustStock() && (isAdmin || (user && user.role === 'inventory'))) ? '' : 'none';
}
async function refreshPerms() {
  try {
    const data = await api('/auth/me');
    Object.assign(PERMS, data.user.permissions || {});
    setSession(getToken(), data.user); // sinkronkan cache lokal juga
  } catch (e) { /* diamkan -- tetap pakai PERMS dari sesi login kalau gagal */ }
  applyPermissionUI();
}
let currentProducts = [];
let lastGridSignature = '';
let pollTimer = null;
let editingProductId = null; // null = mode tambah
let adjustState = { productId: null, mode: 'plus' };

document.addEventListener('DOMContentLoaded', () => {
  applyPermissionUI();
  refreshPerms();
  loadCategories();
  loadRakList();
  loadSummary();
  loadProducts();
  loadMovementChart();
  loadCategoryChart();
  startPolling();
  // Hemat request: polling berhenti saat tab gak keliatan, langsung refresh begitu balik lagi.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearInterval(pollTimer); pollTimer = null; }
    else { refreshAll(true); startPolling(); }
  });
});

let pollTick = 0;
function refreshAll(silent) {
  loadSummary();
  loadProducts(silent);
  // Grafik pergerakan & kategori jarang berubah dan lebih berat (narik banyak data), jadi
  // cukup tiap ~48 detik (6 x 8 detik). Dulu semuanya nembak server tiap 5 detik.
  if (pollTick++ % 6 === 0) { loadMovementChart(true); loadCategoryChart(true); }
}
function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => refreshAll(true), 8000);
}

// ---------- Grafik: Pergerakan Stok (masuk vs keluar per hari) ----------
async function loadMovementChart(silent) {
  const wrap = document.getElementById('invMovementChart');
  try {
    const data = await api('/inventory/stock-chart?days=14');
    const daily = data.daily || [];
    if (!daily.length || daily.every((d) => !d.masuk && !d.keluar)) { wrap.innerHTML = '<div class="empty-state">Belum ada pergerakan stok dalam 14 hari terakhir.</div>'; return; }
    const maxVal = Math.max(1, ...daily.map((d) => Math.max(d.masuk, d.keluar)));
    wrap.innerHTML = daily.map((d) => {
      const label = new Date(d.date + 'T00:00:00Z').toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
      const hMasuk = Math.max(Math.round((d.masuk / maxVal) * 100), 2);
      const hKeluar = Math.max(Math.round((d.keluar / maxVal) * 100), 2);
      return `
        <div class="inv-dual-bar-col" title="${d.date} · Masuk: ${d.masuk}, Keluar: ${d.keluar}">
          <div class="inv-dual-bar-pair">
            <div class="inv-dual-bar masuk ${d.masuk > 0 ? 'has-value' : ''}" style="height:${hMasuk}%"></div>
            <div class="inv-dual-bar keluar ${d.keluar > 0 ? 'has-value' : ''}" style="height:${hKeluar}%"></div>
          </div>
          <div class="trend-bar-label">${label}</div>
        </div>
      `;
    }).join('');
  } catch (e) {
    if (!silent) wrap.innerHTML = `<div class="empty-state">${escapeHtml(e.message)}</div>`;
  }
}

// ---------- Grafik: Total Stok per Kategori ----------
// Sengaja fetch produk unfiltered (bukan currentProducts yang bisa lagi difilter search/kategori),
// biar grafik ini selalu nunjukin gambaran keseluruhan gudang.
async function loadCategoryChart(silent) {
  const wrap = document.getElementById('invCategoryChart');
  try {
    const data = await api('/inventory/products');
    const byCat = new Map();
    for (const p of data.products) {
      const cat = p.category || 'Tanpa Kategori';
      byCat.set(cat, (byCat.get(cat) || 0) + (p.stock_qty || 0));
    }
    const rows = [...byCat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (!rows.length) { wrap.innerHTML = '<div class="empty-state">Belum ada produk.</div>'; return; }
    const maxVal = Math.max(1, ...rows.map((r) => r[1]));
    wrap.innerHTML = rows.map(([cat, total]) => `
      <div class="inv-cat-row">
        <div class="inv-cat-name" title="${escapeAttr(cat)}">${escapeHtml(cat)}</div>
        <div class="inv-cat-track"><div class="inv-cat-fill" style="width:${Math.round((total / maxVal) * 100)}%"></div></div>
        <div class="inv-cat-value">${total.toLocaleString('id-ID')}</div>
      </div>
    `).join('');
  } catch (e) {
    if (!silent) wrap.innerHTML = `<div class="empty-state">${escapeHtml(e.message)}</div>`;
  }
}

let searchTimer = null;
function onSearchInput() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadProducts, 350);
}

async function loadSummary() {
  try {
    const data = await api('/inventory/summary');
    document.getElementById('sumTotalProduk').textContent = data.total_products;
    document.getElementById('sumTotalUnit').textContent = data.total_units.toLocaleString('id-ID');
    document.getElementById('sumLowStock').textContent = data.low_stock_count;
  } catch (e) { /* diam-diam, biar gak spam alert tiap polling gagal sesaat */ }
}

async function loadCategories() {
  try {
    const data = await api('/inventory/categories');
    const sel = document.getElementById('invCategoryFilter');
    const current = sel.value;
    sel.innerHTML = '<option value="">Semua Kategori</option>' + data.categories.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    sel.value = current;
  } catch (e) {}
}

async function loadProducts(silent) {
  const search = document.getElementById('invSearch').value.trim();
  const category = document.getElementById('invCategoryFilter').value;
  const lowStock = document.getElementById('invLowStockOnly').checked;
  const rakId = document.getElementById('invRakFilter').value;

  const params = new URLSearchParams();
  if (search) params.set('search', search);
  if (category) params.set('category', category);
  if (lowStock) params.set('low_stock', '1');
  if (rakId) params.set('rak_id', rakId);

  try {
    const data = await api('/inventory/products?' + params.toString());
    document.getElementById('invLiveIndicator').style.color = 'var(--ok)';
    currentProducts = data.products;

    // Cuma re-render kalau datanya beneran berubah -- biar gak "kedip" tiap polling.
    const signature = JSON.stringify(currentProducts);
    if (signature === lastGridSignature) return;
    lastGridSignature = signature;
    renderGrid(currentProducts);
  } catch (e) {
    document.getElementById('invLiveIndicator').style.color = 'var(--danger)';
    if (!silent) {
      document.getElementById('invGrid').innerHTML = `<div class="empty-state">Gagal memuat produk: ${escapeHtml(e.message)}</div>`;
    }
  }
}

function renderGrid(products) {
  const grid = document.getElementById('invGrid');
  if (products.length === 0) {
    grid.innerHTML = '<div class="empty-state">Belum ada produk. Tambahkan produk pertama.</div>';
    return;
  }
  grid.innerHTML = products.map((p) => {
    const low = p.stock_qty <= p.min_stock;
    const rakBadges = (p.rak_breakdown || []).map((b) => `<span class="badge badge-muted">${escapeHtml(b.kode)}: ${b.qty}</span>`).join(' ');
    const unallocBadge = p.unallocated_qty > 0 ? `<span class="badge badge-warn">Belum ditempatkan: ${p.unallocated_qty}</span>` : '';
    return `
    <div class="inv-card">
      <div class="inv-card-img" onclick="openLogModal(${p.id}, '${escapeAttr(p.name)}')">
        ${p.image_url ? `<img src="${p.image_url}" alt="${escapeAttr(p.name)}" loading="lazy">` : '<span>Belum ada gambar</span>'}
      </div>
      <div class="inv-card-body">
        <div class="inv-card-name">${escapeHtml(p.name)}</div>
        <div class="inv-card-sku">${escapeHtml(p.sku)}${p.category ? ' · ' + escapeHtml(p.category) : ''}</div>
        <div class="inv-card-stock-row">
          <span class="inv-card-stock ${low ? 'inv-card-low' : ''}">${p.stock_qty}</span>
          <span class="inv-card-unit">${escapeHtml(p.unit || 'pcs')}${low ? ' · <span style="color:var(--danger); font-weight:700;">Stok menipis</span>' : ''}</span>
        </div>
        ${(rakBadges || unallocBadge) ? `<div style="display:flex; flex-wrap:wrap; gap:5px; margin-top:2px;">${rakBadges} ${unallocBadge}</div>` : '<div class="hint">Belum ada lokasi rak</div>'}
        ${canAdjustStock() ? `
        <div class="inv-card-actions">
          <button class="inv-qty-btn minus" onclick="openAdjustModal(${p.id}, 'minus')">− Kurang</button>
          <button class="inv-qty-btn plus" onclick="openAdjustModal(${p.id}, 'plus')">+ Tambah</button>
        </div>` : ''}
      </div>
      ${(canAdjustStock() || canManageProducts()) ? `
      <div class="inv-card-footer">
        ${canAdjustStock() ? `<button class="btn-outline" onclick="openRakModal(${p.id})">Lokasi Rak</button>` : ''}
        ${canManageProducts() ? `<button class="btn-outline" onclick="openProductForm(${p.id})">Edit</button>` : ''}
        ${canManageProducts() ? `<button class="btn-outline" style="color:var(--danger); border-color:var(--danger-soft);" onclick="deleteProduct(${p.id}, '${escapeAttr(p.name)}')">Hapus</button>` : ''}
      </div>` : ''}
    </div>`;
  }).join('');
}

// ---------- Rak (lokasi) ----------
let rakListCache = [];

async function loadRakList() {
  try {
    const data = await api('/inventory/rak-lokasi');
    rakListCache = data.rak;
    const filterSel = document.getElementById('invRakFilter');
    const current = filterSel.value;
    filterSel.innerHTML = '<option value="">Semua Rak</option>' + rakListCache.map((r) => `<option value="${r.id}">${escapeHtml(r.kode)}</option>`).join('');
    filterSel.value = current;
  } catch (e) {}
}

function rakOptionsHtml(selectedId) {
  return rakListCache.map((r) => `<option value="${r.id}" ${String(r.id) === String(selectedId) ? 'selected' : ''}>${escapeHtml(r.kode)}</option>`).join('');
}

// ---------- Modal Lokasi Rak per produk ----------
let rakModalProductId = null;

async function openRakModal(productId) {
  rakModalProductId = productId;
  document.getElementById('rakMoveError').style.display = 'none';
  document.getElementById('rakMoveQty').value = '';
  document.getElementById('rakBreakdownList').innerHTML = '<div class="empty-state">Memuat...</div>';
  document.getElementById('rakOverlay').style.display = 'flex';

  try {
    const data = await api(`/inventory/products/${productId}/rak`);
    const p = data.product;
    document.getElementById('rakModalTitle').textContent = `Lokasi Rak · ${p.name}`;

    const rows = [...p.rak_breakdown];
    let html = '';
    if (rows.length === 0 && p.unallocated_qty === 0) {
      html = '<div class="empty-state">Belum ada data lokasi.</div>';
    } else {
      html = rows.map((r) => `<div class="stock-log-row"><div>${escapeHtml(r.kode)}</div><div style="font-weight:700;">${r.qty} ${escapeHtml(p.unit || 'pcs')}</div></div>`).join('');
      if (p.unallocated_qty > 0) {
        html += `<div class="stock-log-row"><div style="color:var(--warn);">Belum ditempatkan</div><div style="font-weight:700; color:var(--warn);">${p.unallocated_qty} ${escapeHtml(p.unit || 'pcs')}</div></div>`;
      }
    }
    document.getElementById('rakBreakdownList').innerHTML = html;

    document.getElementById('rakMoveFrom').innerHTML = '<option value="">Belum ditempatkan</option>' + rakOptionsHtml();
    document.getElementById('rakMoveTo').innerHTML = '<option value="">Pilih rak tujuan</option>' + rakOptionsHtml();
  } catch (e) {
    document.getElementById('rakBreakdownList').innerHTML = `<div class="empty-state">${escapeHtml(e.message)}</div>`;
  }
}

function closeRakModal() {
  document.getElementById('rakOverlay').style.display = 'none';
}

async function submitRakMove() {
  const fromRakId = document.getElementById('rakMoveFrom').value || null;
  const toRakId = document.getElementById('rakMoveTo').value;
  const qty = parseInt(document.getElementById('rakMoveQty').value, 10);
  const errBox = document.getElementById('rakMoveError');
  errBox.style.display = 'none';

  if (!toRakId) { errBox.textContent = 'Pilih rak tujuan'; errBox.style.display = 'block'; return; }
  if (!qty || qty <= 0) { errBox.textContent = 'Masukkan jumlah yang valid'; errBox.style.display = 'block'; return; }

  try {
    await api(`/inventory/products/${rakModalProductId}/rak/move`, {
      method: 'POST',
      body: JSON.stringify({ from_rak_id: fromRakId, to_rak_id: toRakId, qty }),
    });
    lastGridSignature = '';
    loadProducts();
    openRakModal(rakModalProductId); // refresh breakdown di modal yang sama
  } catch (e) {
    errBox.textContent = e.message || 'Gagal memindahkan stok';
    errBox.style.display = 'block';
  }
}

// ---------- Modal Kelola Rak (master daftar) ----------
function openRakManageModal() {
  document.getElementById('rakManageError').style.display = 'none';
  document.getElementById('rakNewKode').value = '';
  document.getElementById('rakNewKeterangan').value = '';
  renderRakManageList();
  document.getElementById('rakManageOverlay').style.display = 'flex';
}

function closeRakManageModal() {
  document.getElementById('rakManageOverlay').style.display = 'none';
}

let rakEditingId = null;

function renderRakManageList() {
  const list = document.getElementById('rakManageList');
  if (rakListCache.length === 0) {
    list.innerHTML = '<div class="empty-state">Belum ada rak. Tambahkan di atas.</div>';
    return;
  }
  list.innerHTML = rakListCache.map((r) => {
    if (rakEditingId === r.id) {
      return `
        <div class="stock-log-row" style="flex-direction:column; align-items:stretch; gap:6px;">
          <input id="rakEditKode-${r.id}" type="text" value="${escapeAttr(r.kode)}" placeholder="Kode rak" style="margin:0;">
          <input id="rakEditKeterangan-${r.id}" type="text" value="${escapeAttr(r.keterangan || '')}" placeholder="Keterangan (opsional)" style="margin:0;">
          <div class="error-msg" id="rakEditError-${r.id}" style="display:none;"></div>
          <div style="display:flex; gap:6px;">
            <button class="btn-outline" style="width:auto; margin:0; padding:5px 10px; font-size:11.5px;" onclick="cancelRenameRak()">Batal</button>
            <button class="btn" style="width:auto; margin:0; padding:5px 10px; font-size:11.5px;" onclick="submitRenameRak(${r.id})">Simpan</button>
          </div>
        </div>
      `;
    }
    return `
    <div class="stock-log-row">
      <div>
        <div style="font-weight:600;">${escapeHtml(r.kode)}</div>
        ${r.keterangan ? `<div class="stock-log-meta">${escapeHtml(r.keterangan)}</div>` : ''}
      </div>
      ${canManageProducts() ? `
        <div style="display:flex; gap:6px;">
          <button class="btn-outline" style="width:auto; margin:0; padding:5px 10px; font-size:11.5px;" onclick="startRenameRak(${r.id})">Ubah Nama</button>
          <button class="btn-outline" style="width:auto; margin:0; padding:5px 10px; font-size:11.5px; color:var(--danger); border-color:var(--danger-soft);" onclick="deleteRak(${r.id})">Hapus</button>
        </div>
      ` : ''}
    </div>
  `;
  }).join('');
}

function startRenameRak(id) {
  rakEditingId = id;
  renderRakManageList();
}

function cancelRenameRak() {
  rakEditingId = null;
  renderRakManageList();
}

async function submitRenameRak(id) {
  const kode = document.getElementById(`rakEditKode-${id}`).value.trim();
  const keterangan = document.getElementById(`rakEditKeterangan-${id}`).value.trim();
  const errBox = document.getElementById(`rakEditError-${id}`);
  errBox.style.display = 'none';
  if (!kode) { errBox.textContent = 'Kode rak wajib diisi'; errBox.style.display = 'block'; return; }

  try {
    await api(`/inventory/rak-lokasi/${id}`, { method: 'PATCH', body: JSON.stringify({ kode, keterangan }) });
    rakEditingId = null;
    await loadRakList();
    renderRakManageList();
    loadProducts(true); // badge rak di grid produk ikut ke-update namanya
  } catch (e) {
    errBox.textContent = e.message || 'Gagal mengubah rak';
    errBox.style.display = 'block';
  }
}

async function submitNewRak() {
  const kode = document.getElementById('rakNewKode').value.trim();
  const keterangan = document.getElementById('rakNewKeterangan').value.trim();
  const errBox = document.getElementById('rakManageError');
  errBox.style.display = 'none';
  if (!kode) { errBox.textContent = 'Kode rak wajib diisi'; errBox.style.display = 'block'; return; }

  try {
    await api('/inventory/rak-lokasi', { method: 'POST', body: JSON.stringify({ kode, keterangan }) });
    document.getElementById('rakNewKode').value = '';
    document.getElementById('rakNewKeterangan').value = '';
    await loadRakList();
    renderRakManageList();
  } catch (e) {
    errBox.textContent = e.message || 'Gagal menambah rak';
    errBox.style.display = 'block';
  }
}

async function deleteRak(id) {
  if (!confirm('Hapus kode rak ini?')) return;
  try {
    await api(`/inventory/rak-lokasi/${id}`, { method: 'DELETE' });
    await loadRakList();
    renderRakManageList();
  } catch (e) {
    alert(e.message || 'Gagal menghapus rak');
  }
}

// ---------- Modal Tambah/Edit Produk ----------
let pfImageBase64 = null;

function openProductForm(productId) {
  editingProductId = productId || null;
  pfImageBase64 = null;
  document.getElementById('pfErrorMsg').style.display = 'none';
  document.getElementById('pfImagePicker').innerHTML = '<span id="pfImagePlaceholder">Klik untuk memilih gambar produk</span>';

  if (editingProductId) {
    const p = currentProducts.find((x) => x.id === editingProductId);
    document.getElementById('pfTitle').textContent = 'Edit Produk';
    document.getElementById('pfSku').value = p.sku;
    document.getElementById('pfName').value = p.name;
    document.getElementById('pfCategory').value = p.category || '';
    document.getElementById('pfUnit').value = p.unit || 'pcs';
    document.getElementById('pfMinStock').value = p.min_stock;
    document.getElementById('pfStockWrap').style.display = 'none'; // stok diubah lewat tombol +/-, bukan form edit
    if (p.image_url) {
      document.getElementById('pfImagePicker').innerHTML = `<img src="${p.image_url}" alt="">`;
    }
  } else {
    document.getElementById('pfTitle').textContent = 'Tambah Produk';
    document.getElementById('pfSku').value = '';
    document.getElementById('pfName').value = '';
    document.getElementById('pfCategory').value = '';
    document.getElementById('pfUnit').value = 'pcs';
    document.getElementById('pfStock').value = '0';
    document.getElementById('pfMinStock').value = '0';
    document.getElementById('pfStockWrap').style.display = '';
  }
  document.getElementById('productFormOverlay').style.display = 'flex';
}

function closeProductForm() {
  document.getElementById('productFormOverlay').style.display = 'none';
}

function onProductImageChosen(evt) {
  const file = evt.target.files[0];
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) { alert('Gambar terlalu besar. Ukuran maksimal 4 MB.'); return; }
  const reader = new FileReader();
  reader.onload = () => {
    pfImageBase64 = reader.result;
    document.getElementById('pfImagePicker').innerHTML = `<img src="${pfImageBase64}" alt="">`;
  };
  reader.readAsDataURL(file);
}

async function submitProductForm() {
  const sku = document.getElementById('pfSku').value.trim();
  const name = document.getElementById('pfName').value.trim();
  const category = document.getElementById('pfCategory').value.trim();
  const unit = document.getElementById('pfUnit').value.trim() || 'pcs';
  const min_stock = document.getElementById('pfMinStock').value;
  const errBox = document.getElementById('pfErrorMsg');
  errBox.style.display = 'none';

  if (!sku || !name) {
    errBox.textContent = 'SKU dan Nama produk wajib diisi';
    errBox.style.display = 'block';
    return;
  }

  const btn = document.getElementById('pfSubmitBtn');
  btn.disabled = true;
  btn.textContent = 'Menyimpan...';
  try {
    if (editingProductId) {
      const body = { sku, name, category: category || null, unit, min_stock };
      if (pfImageBase64) body.image_base64 = pfImageBase64;
      await api(`/inventory/products/${editingProductId}`, { method: 'PATCH', body: JSON.stringify(body) });
    } else {
      const stock_qty = document.getElementById('pfStock').value;
      const body = { sku, name, category: category || null, unit, min_stock, stock_qty };
      if (pfImageBase64) body.image_base64 = pfImageBase64;
      await api('/inventory/products', { method: 'POST', body: JSON.stringify(body) });
      loadCategories();
    }
    lastGridSignature = ''; // paksa render ulang walau signature kebetulan sama
    closeProductForm();
    loadProducts();
    loadSummary();
    loadMovementChart();
    loadCategoryChart();
  } catch (e) {
    errBox.textContent = e.message || 'Gagal menyimpan produk';
    errBox.style.display = 'block';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Simpan';
  }
}

async function deleteProduct(id, name) {
  if (!confirm(`Hapus produk "${name}"? Produk akan diarsipkan (riwayat stok tetap aman).`)) return;
  try {
    await api(`/inventory/products/${id}`, { method: 'DELETE' });
    lastGridSignature = '';
    loadProducts();
    loadSummary();
    loadCategoryChart();
  } catch (e) {
    alert(e.message || 'Gagal menghapus produk');
  }
}

// ---------- Modal Adjust Stok ----------
function openAdjustModal(productId, mode) {
  const p = currentProducts.find((x) => x.id === productId);
  adjustState = { productId, mode };
  document.getElementById('adjTitle').textContent = mode === 'plus' ? 'Tambah Stok' : 'Kurangi Stok';
  document.getElementById('adjSubtitle').textContent = `${p.name} · Stok saat ini: ${p.stock_qty} ${p.unit || 'pcs'}`;
  document.getElementById('adjQtyLabel').textContent = mode === 'plus' ? 'Jumlah ditambah' : 'Jumlah dikurangi';
  document.getElementById('adjRakLabel').textContent = mode === 'plus' ? 'Masuk ke rak (opsional)' : 'Ambil dari rak (opsional)';
  document.getElementById('adjRakSelect').innerHTML = '<option value="">Tidak ditentukan</option>' + rakOptionsHtml();
  document.getElementById('adjQty').value = '';
  document.getElementById('adjNote').value = '';
  document.getElementById('adjErrorMsg').style.display = 'none';
  document.getElementById('adjustOverlay').style.display = 'flex';
  setTimeout(() => document.getElementById('adjQty').focus(), 50);
}

function closeAdjustModal() {
  document.getElementById('adjustOverlay').style.display = 'none';
}

async function submitAdjust() {
  const qty = parseInt(document.getElementById('adjQty').value, 10);
  const note = document.getElementById('adjNote').value.trim();
  const errBox = document.getElementById('adjErrorMsg');
  errBox.style.display = 'none';

  if (!qty || qty <= 0) {
    errBox.textContent = 'Masukkan jumlah yang valid (lebih dari 0)';
    errBox.style.display = 'block';
    return;
  }

  const change_qty = adjustState.mode === 'plus' ? qty : -qty;
  const rak_id = document.getElementById('adjRakSelect').value || null;
  const btn = document.getElementById('adjSubmitBtn');
  btn.disabled = true;
  btn.textContent = 'Menyimpan...';
  try {
    await api(`/inventory/products/${adjustState.productId}/adjust`, {
      method: 'POST',
      body: JSON.stringify({ change_qty, note, rak_id }),
    });
    lastGridSignature = '';
    closeAdjustModal();
    loadProducts();
    loadSummary();
    loadMovementChart();
    loadCategoryChart();
  } catch (e) {
    errBox.textContent = e.message || 'Gagal memperbarui stok. Coba lagi.';
    errBox.style.display = 'block';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Simpan';
  }
}

// ---------- Modal Riwayat Stok ----------
async function openLogModal(productId, name) {
  document.getElementById('logTitle').textContent = `Riwayat Stok · ${name}`;
  document.getElementById('logList').innerHTML = '<div class="empty-state">Memuat...</div>';
  document.getElementById('logOverlay').style.display = 'flex';
  try {
    const data = await api(`/inventory/products/${productId}/logs`);
    if (data.logs.length === 0) {
      document.getElementById('logList').innerHTML = '<div class="empty-state">Belum ada riwayat perubahan stok.</div>';
      return;
    }
    document.getElementById('logList').innerHTML = data.logs.map((l) => {
      const pos = l.change_qty > 0;
      const sourceLabel = l.source === 'auto_packing' ? 'Otomatis (Packing)' : (l.source === 'import' ? 'Import Excel' : (l.source === 'manual' ? 'Manual' : 'Penyesuaian'));
      return `
      <div class="stock-log-row">
        <div>
          <div>${sourceLabel}${l.note ? ': ' + escapeHtml(l.note) : ''}</div>
          <div class="stock-log-meta">${new Date(l.created_at).toLocaleString('id-ID')} · ${escapeHtml(l.user_name)}</div>
        </div>
        <div class="stock-log-change ${pos ? 'pos' : 'neg'}">${pos ? '+' : ''}${l.change_qty} <span style="color:var(--muted); font-weight:400;">(menjadi ${l.resulting_stock})</span></div>
      </div>`;
    }).join('');
  } catch (e) {
    document.getElementById('logList').innerHTML = `<div class="empty-state">Gagal memuat riwayat: ${escapeHtml(e.message)}</div>`;
  }
}

function closeLogModal() {
  document.getElementById('logOverlay').style.display = 'none';
}


// ---------- Upload stok massal (Excel) ----------
let importPreviewed = false;

function openImportModal() {
  document.getElementById('impFile').value = '';
  document.getElementById('impResult').innerHTML = '';
  document.getElementById('impError').style.display = 'none';
  document.getElementById('impCreate').checked = false;
  document.getElementById('impCreateWrap').style.display = canManageProducts() ? 'flex' : 'none';
  importPreviewed = false;
  document.getElementById('impApplyBtn').disabled = true;
  document.getElementById('importOverlay').style.display = 'flex';
}
function closeImportModal() { document.getElementById('importOverlay').style.display = 'none'; }

// Ganti file / opsi => hasil preview lama tidak berlaku lagi, wajib "Cek Dulu" ulang
function onImportInputChanged() {
  importPreviewed = false;
  document.getElementById('impApplyBtn').disabled = true;
  document.getElementById('impResult').innerHTML = '';
  document.getElementById('impError').style.display = 'none';
}

function buildImportForm() {
  const file = document.getElementById('impFile').files[0];
  if (!file) return null;
  const fd = new FormData();
  fd.append('file', file);
  fd.append('mode', document.getElementById('impMode').value);
  if (document.getElementById('impCreate').checked) fd.append('create_new', '1');
  return fd;
}

function showImportError(msg) {
  const el = document.getElementById('impError');
  el.textContent = msg; el.style.display = 'block';
}

function statBox(label, value, color) {
  return `<div style="flex:1; min-width:100px; padding:8px 10px; border:1px solid var(--border); border-radius:8px;">
    <div style="font-size:11.5px; color:var(--muted);">${label}</div>
    <div style="font-size:18px; font-weight:700; ${color ? 'color:' + color + ';' : ''}">${value}</div></div>`;
}

async function previewImport() {
  const fd = buildImportForm();
  if (!fd) return showImportError('Pilih file Excel terlebih dahulu.');
  document.getElementById('impError').style.display = 'none';
  const btn = document.getElementById('impPreviewBtn');
  btn.disabled = true; btn.textContent = 'Membaca file...';
  try {
    const d = await api('/inventory/import-stock/preview', { method: 'POST', body: fd });
    const s = d.summary;
    let html = `<div style="display:flex; gap:8px; flex-wrap:wrap;">
      ${statBox('Baris di file', s.total_rows)}
      ${statBox('Akan diubah', s.to_update, 'var(--primary)')}
      ${statBox('Sama (dilewati)', s.unchanged)}
      ${statBox('SKU tak ditemukan', s.not_found, s.not_found ? 'var(--danger)' : '')}
      ${statBox('Baris error', s.invalid, s.invalid ? 'var(--danger)' : '')}
    </div>
    <div class="hint" style="margin-top:8px;">Total stok naik <b>+${s.total_increase}</b> · turun <b>−${s.total_decrease}</b>${s.inactive_touched ? ` · ${s.inactive_touched} produk nonaktif ikut diperbarui` : ''}</div>`;

    if (s.duplicates) html += `<div class="error-msg" style="display:block; margin-top:8px;">${s.duplicates} SKU muncul lebih dari sekali di file. Baris terakhir yang dipakai (misalnya ${d.duplicates.slice(0, 3).map((x) => escapeHtml(x.sku)).join(', ')}).</div>`;

    if (d.changes.length) {
      html += `<div style="margin-top:10px; font-weight:600; font-size:13px;">Perubahan${d.changes_truncated ? ' (300 pertama)' : ''}</div>
      <div style="max-height:220px; overflow:auto; border:1px solid var(--border); border-radius:8px;">
      <table style="width:100%; font-size:12.5px; border-collapse:collapse;">
        <tr style="text-align:left; position:sticky; top:0; background:var(--bg);"><th style="padding:5px 8px;">SKU</th><th>Nama</th><th style="text-align:right;">Lama</th><th style="text-align:right;">Baru</th><th style="text-align:right; padding-right:8px;">Selisih</th></tr>
        ${d.changes.map((c) => `<tr style="border-top:1px solid var(--border);"><td style="padding:4px 8px;">${escapeHtml(c.sku)}</td><td>${escapeHtml(c.name)}</td><td style="text-align:right;">${c.old_stock}</td><td style="text-align:right;">${c.new_stock}</td><td style="text-align:right; padding-right:8px; color:${c.diff > 0 ? 'var(--primary)' : 'var(--danger)'};">${c.diff > 0 ? '+' : ''}${c.diff}</td></tr>`).join('')}
      </table></div>`;
    }
    if (d.not_found.length) {
      html += `<details style="margin-top:10px;"><summary style="cursor:pointer; font-size:13px;">SKU belum terdaftar di sistem (${s.not_found}). Akan dilewati kecuali opsi "buat produk baru" dicentang.</summary>
        <div style="font-size:12px; color:var(--muted); max-height:120px; overflow:auto; margin-top:6px;">${d.not_found.map((n) => escapeHtml(n.sku) + ' (' + n.qty + ')').join(', ')}</div></details>`;
    }
    if (d.invalid.length) {
      html += `<details style="margin-top:8px;" open><summary style="cursor:pointer; font-size:13px; color:var(--danger);">Baris bermasalah (${s.invalid}), dilewati</summary>
        <div style="font-size:12px; max-height:120px; overflow:auto; margin-top:6px;">${d.invalid.map((n) => `Baris ${n.row}: ${escapeHtml(n.sku)}: ${escapeHtml(n.reason)}`).join('<br>')}</div></details>`;
    }
    document.getElementById('impResult').innerHTML = html;

    const willCreate = document.getElementById('impCreate').checked && s.not_found > 0;
    importPreviewed = true;
    document.getElementById('impApplyBtn').disabled = !(s.to_update > 0 || willCreate);
  } catch (e) {
    showImportError(e.message);
  } finally {
    btn.disabled = false; btn.textContent = '1. Periksa File';
  }
}

async function applyImport() {
  if (!importPreviewed) return showImportError('Klik "Periksa File" sebelum menerapkan.');
  const fd = buildImportForm();
  if (!fd) return showImportError('Pilih file Excel terlebih dahulu.');
  if (!confirm('Terapkan perubahan stok sekarang? Stok produk akan langsung berubah.')) return;
  const btn = document.getElementById('impApplyBtn');
  btn.disabled = true; btn.textContent = 'Menyimpan...';
  document.getElementById('impError').style.display = 'none';
  try {
    const r = await api('/inventory/import-stock/apply', { method: 'POST', body: fd });
    let html = `<div style="display:flex; gap:8px; flex-wrap:wrap;">
      ${statBox('Stok diperbarui', r.updated, 'var(--primary)')}
      ${statBox('Produk baru', r.created)}
      ${statBox('Sama (dilewati)', r.unchanged)}
      ${statBox('Dilewati (tak terdaftar)', r.skipped_not_found)}
    </div><div class="hint" style="margin-top:8px;">Selesai. Setiap perubahan tercatat di riwayat sebagai "Import Excel".</div>`;
    const problems = [...(r.conflicts || []), ...(r.failed || [])];
    if (problems.length) {
      html += `<div class="error-msg" style="display:block; margin-top:8px;">${problems.length} SKU tidak diperbarui:<br>${problems.slice(0, 20).map((p) => escapeHtml(p.sku) + ': ' + escapeHtml(p.reason)).join('<br>')}</div>`;
    }
    document.getElementById('impResult').innerHTML = html;
    importPreviewed = false;
    btn.textContent = '2. Terapkan';
    loadSummary(); loadProducts(); loadCategories(); loadMovementChart(); loadCategoryChart();
  } catch (e) {
    showImportError(e.message);
    btn.disabled = false; btn.textContent = '2. Terapkan';
  }
}

// ---------- Util ----------
function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(str) {
  return String(str ?? '').replace(/'/g, "\\'");
}
