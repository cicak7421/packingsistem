// Tab "To-Do CS" di dashboard (admin & CS). Backend: api/_lib/routes/todo.js.
// Dimuat setelah dashboard.js, jadi boleh pakai helper-nya (api, estEsc, toast).
(function () {
  'use strict';

  const state = { filter: 'open', q: '', seq: 0, users: [], kategori: [], me: null, todos: [], open: new Set() };
  let searchTimer = null;
  const $ = (id) => document.getElementById(id);
  const esc = (v) => (typeof estEsc === 'function' ? estEsc(v) : String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const say = (msg, type) => { if (typeof toast === 'function') toast(msg, type || 'info'); };

  function ago(ts) {
    const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
    if (s < 60) return 'baru saja';
    if (s < 3600) return Math.floor(s / 60) + ' menit lalu';
    if (s < 86400) return Math.floor(s / 3600) + ' jam lalu';
    if (s < 7 * 86400) return Math.floor(s / 86400) + ' hari lalu';
    return new Date(ts).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', timeZone: 'Asia/Jakarta' });
  }
  const fullTime = (ts) => new Date(ts).toLocaleString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
  const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
  const KAT_CLASS = { 'Paket hilang': 'k-hilang', 'Komplain pembeli': 'k-komplain', 'Retur / refund': 'k-retur', 'Follow up': 'k-follow' };

  window.initTodo = function () {
    load();
  };

  function fillSelects() {
    const kat = $('todoKategori');
    if (kat && state.kategori.length && kat.options.length !== state.kategori.length) {
      kat.innerHTML = state.kategori.map((k) => `<option>${esc(k)}</option>`).join('');
    }
    const as = $('todoAssign');
    if (as) {
      const cur = as.value;
      as.innerHTML = '<option value="">Semua CS</option>' + state.users.map((u) => `<option value="${u.id}">${esc(u.name)}${u.id === state.me ? ' (saya)' : ''}</option>`).join('');
      if (cur) as.value = cur;
    }
  }

  async function load() {
    const seq = ++state.seq;
    const params = new URLSearchParams({ status: state.filter === 'done' ? 'done' : 'open' });
    if (state.q) params.set('q', state.q);
    try {
      const data = await api('/todo?' + params.toString());
      if (seq !== state.seq) return;
      state.users = data.users || [];
      state.kategori = data.kategori || [];
      state.me = data.me || (typeof user !== 'undefined' && user ? user.id : null);
      state.todos = data.todos || [];
      fillSelects();
      $('todoNotice').innerHTML = data.ready === false
        ? `<div class="card" style="border-color:var(--warn);"><b>To-Do belum aktif.</b> <span class="hint">${esc(data.message || '')}</span></div>`
        : '';
      const c = data.counts || {};
      $('todoCountOpen').textContent = c.open ?? 0;
      $('todoCountMine').textContent = c.mine ?? 0;
      $('todoCountPenting').textContent = c.penting ?? 0;
      $('todoCountDone').textContent = c.done_today ?? 0;
      render();
    } catch (e) {
      if (seq !== state.seq) return;
      $('todoList').innerHTML = `<div class="empty-state">${esc(e.message || 'Gagal memuat tugas')}</div>`;
    }
  }

  function visible() {
    if (state.filter === 'mine') return state.todos.filter((t) => t.assigned_to === state.me);
    if (state.filter === 'penting') return state.todos.filter((t) => t.prioritas === 'penting');
    return state.todos;
  }

  function render() {
    document.querySelectorAll('#todoTabs button').forEach((b) => b.classList.toggle('active', b.dataset.f === state.filter));
    const list = visible();
    if (!list.length) {
      const msg = state.q ? 'Tidak ada tugas yang cocok dengan pencarian.'
        : state.filter === 'done' ? 'Belum ada tugas yang selesai.'
        : state.filter === 'mine' ? 'Tidak ada tugas yang ditugaskan kepada Anda.'
        : state.filter === 'penting' ? 'Tidak ada tugas penting yang belum selesai.'
        : 'Semua tugas sudah selesai.';
      $('todoList').innerHTML = `<div class="empty-state">${msg}</div>`;
      return;
    }
    $('todoList').innerHTML = `<ul class="todo-list">${list.map(item).join('')}</ul>`;
  }

  function item(t) {
    const expanded = state.open.has(t.id);
    const notes = t.catatan || [];
    const userNotes = notes.filter((n) => !n.system).length;
    const last = notes.length ? notes[notes.length - 1] : null;
    const assign = t.assigned_name
      ? `<span class="todo-assignee${t.assigned_to === state.me ? ' is-me' : ''}" title="Dioper ke ${esc(t.assigned_name)}"><span class="todo-avatar">${esc(initials(t.assigned_name))}</span>${t.assigned_to === state.me ? 'Saya' : esc(t.assigned_name)}</span>`
      : '<span class="todo-assignee is-all">Semua CS</span>';
    const meta = [
      `<span class="todo-kat ${KAT_CLASS[t.kategori] || ''}">${esc(t.kategori)}</span>`,
      t.prioritas === 'penting' ? '<span class="badge badge-danger">Penting</span>' : '',
      t.no_pesanan ? `<span class="todo-order" title="No. Pesanan / Resi">#${esc(t.no_pesanan)}</span>` : '',
      assign,
    ].join('');
    const sub = t.done
      ? `Selesai ${esc(ago(t.done_at))}${t.done_by_name ? ' oleh ' + esc(t.done_by_name) : ''}`
      : `Dibuat ${esc(ago(t.created_at))}${t.created_by_name ? ' oleh ' + esc(t.created_by_name) : ''}`;
    const preview = !expanded && last
      ? `<div class="todo-last${last.system ? ' is-system' : ''}"><b>${esc(last.name || '')}:</b> ${esc(last.text)}</div>` : '';
    const canDelete = typeof user !== 'undefined' && user && (user.role === 'admin' || t.created_by === user.id);
    const detail = expanded ? `
      <div class="todo-detail">
        <div class="todo-notes">
          ${notes.length ? notes.map((n) => n.system
            ? `<div class="todo-note is-system"><span>${esc(n.text)}</span> <span class="hint">· ${esc(n.name || '')} · <span title="${esc(fullTime(n.at))}">${esc(ago(n.at))}</span></span></div>`
            : `<div class="todo-note"><span class="todo-avatar">${esc(initials(n.name))}</span><div><div class="todo-note-head"><b>${esc(n.name || '')}</b> <span class="hint" title="${esc(fullTime(n.at))}">${esc(ago(n.at))}</span></div><div class="todo-note-text">${esc(n.text)}</div></div></div>`).join('')
            : '<div class="hint">Belum ada catatan.</div>'}
        </div>
        <div class="todo-note-add">
          <textarea rows="2" maxlength="1000" placeholder="Tulis catatan atau perkembangan..." data-id="${t.id}" onkeydown="if(event.key==='Enter' && (event.ctrlKey||event.metaKey)){event.preventDefault(); addTodoNote(${t.id});}"></textarea>
          <button type="button" class="btn" style="width:auto; margin:0;" onclick="addTodoNote(${t.id})">Simpan Catatan</button>
        </div>
        <div class="todo-detail-actions">
          <label>Oper ke
            <select onchange="assignTodo(${t.id}, this)" data-prev="${t.assigned_to || ''}">
              <option value=""${t.assigned_to ? '' : ' selected'}>Semua CS</option>
              ${state.users.map((u) => `<option value="${u.id}"${u.id === t.assigned_to ? ' selected' : ''}>${esc(u.name)}${u.id === state.me ? ' (saya)' : ''}</option>`).join('')}
            </select>
          </label>
          <button type="button" class="btn-outline" onclick="toggleTodoPenting(${t.id})">${t.prioritas === 'penting' ? 'Jadikan Normal' : 'Tandai Penting'}</button>
          ${canDelete ? `<button type="button" class="btn-outline todo-del" onclick="deleteTodo(${t.id})">Hapus</button>` : ''}
        </div>
      </div>` : '';
    return `<li class="todo-item${t.done ? ' is-done' : ''}${t.prioritas === 'penting' && !t.done ? ' is-penting' : ''}${expanded ? ' is-open' : ''}" data-id="${t.id}">
      <div class="todo-row">
        <label class="todo-check" title="${t.done ? 'Tandai belum selesai' : 'Tandai selesai'}">
          <input type="checkbox"${t.done ? ' checked' : ''} onchange="toggleTodoDone(${t.id}, this.checked)">
          <span class="todo-check-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg></span>
        </label>
        <div class="todo-main" onclick="toggleTodoOpen(${t.id})">
          <div class="todo-title">${esc(t.judul)}</div>
          <div class="todo-meta">${meta}</div>
          <div class="todo-sub hint">${sub}</div>
          ${preview}
        </div>
        <button type="button" class="todo-expand" onclick="toggleTodoOpen(${t.id})" aria-label="Buka detail">
          ${userNotes ? `<span class="todo-note-count">${userNotes}</span>` : ''}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
        </button>
      </div>
      ${detail}
    </li>`;
  }

  window.toggleTodoOpen = function (id) {
    if (state.open.has(id)) state.open.delete(id); else state.open.add(id);
    render();
    if (state.open.has(id)) {
      const ta = document.querySelector(`.todo-note-add textarea[data-id="${id}"]`);
      if (ta) ta.focus({ preventScroll: true });
    }
  };

  window.setTodoFilter = function (f) {
    const needReload = (f === 'done') !== (state.filter === 'done');
    state.filter = f;
    if (needReload) { $('todoList').innerHTML = '<div class="empty-state">Memuat tugas...</div>'; load(); } else render();
  };

  window.onTodoSearch = function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.q = $('todoSearch').value.trim(); load(); }, 300);
  };

  window.pickTodoPrioritas = function (btn) {
    document.querySelectorAll('#todoPrioritas button').forEach((b) => b.classList.toggle('active', b === btn));
  };

  window.submitTodo = async function () {
    const judul = $('todoJudul').value.trim();
    const msg = $('todoMsg');
    if (!judul) { msg.textContent = 'Isi judul tugas terlebih dahulu.'; $('todoJudul').focus(); return; }
    const pr = document.querySelector('#todoPrioritas button.active');
    const btn = $('todoSubmitBtn');
    btn.disabled = true;
    msg.textContent = 'Menyimpan...';
    try {
      await api('/todo', {
        method: 'POST',
        body: JSON.stringify({
          judul,
          kategori: $('todoKategori').value,
          assigned_to: $('todoAssign').value || null,
          no_pesanan: $('todoNoPesanan').value,
          prioritas: pr ? pr.dataset.v : 'normal',
          catatan: $('todoCatatan').value,
        }),
      });
      ['todoJudul', 'todoNoPesanan', 'todoCatatan'].forEach((id) => { $(id).value = ''; });
      window.pickTodoPrioritas(document.querySelector('#todoPrioritas button[data-v="normal"]'));
      msg.textContent = '';
      say('Tugas ditambahkan.', 'ok');
      if (state.filter === 'done') state.filter = 'open';
      load();
    } catch (e) {
      msg.textContent = e.message || 'Gagal menyimpan tugas. Coba lagi.';
    } finally {
      btn.disabled = false;
    }
  };

  async function patch(id, body, okMsg) {
    try {
      await api('/todo/' + id, { method: 'PATCH', body: JSON.stringify(body) });
      if (okMsg) say(okMsg, 'ok');
    } catch (e) {
      say(e.message || 'Gagal menyimpan', 'err');
    }
    load();
  }

  window.toggleTodoDone = function (id, done) {
    const li = document.querySelector(`.todo-item[data-id="${id}"]`);
    if (li) li.classList.toggle('is-done', done);
    // Jeda sebentar biar animasi centangnya kelihatan sebelum item pindah dari daftar.
    setTimeout(() => patch(id, { done }, done ? 'Tugas ditandai selesai.' : 'Tugas dibuka kembali.'), 350);
  };

  window.assignTodo = function (id, sel) {
    const name = sel.value ? sel.options[sel.selectedIndex].text.replace(' (saya)', '') : 'semua CS';
    patch(id, { assigned_to: sel.value || null }, 'Dioper ke ' + name + '.');
  };

  window.toggleTodoPenting = function (id) {
    const t = state.todos.find((x) => x.id === id);
    if (t) patch(id, { prioritas: t.prioritas === 'penting' ? 'normal' : 'penting' });
  };

  window.addTodoNote = async function (id) {
    const ta = document.querySelector(`.todo-note-add textarea[data-id="${id}"]`);
    const text = ta ? ta.value.trim() : '';
    if (!text) { if (ta) ta.focus(); return; }
    ta.disabled = true;
    try {
      await api('/todo/' + id + '/notes', { method: 'POST', body: JSON.stringify({ text }) });
      say('Catatan disimpan.', 'ok');
      await load();
    } catch (e) {
      say(e.message || 'Gagal menyimpan catatan. Coba lagi.', 'err');
      ta.disabled = false;
    }
  };

  window.deleteTodo = async function (id) {
    const t = state.todos.find((x) => x.id === id);
    if (!confirm(`Hapus tugas "${t ? t.judul : ''}"?\n\nTugas dan semua catatannya akan terhapus permanen.`)) return;
    try {
      await api('/todo/' + id, { method: 'DELETE' });
      state.open.delete(id);
      say('Tugas dihapus.', 'ok');
    } catch (e) {
      say(e.message || 'Gagal menghapus', 'err');
    }
    load();
  };

  // Halaman dibuka langsung di ?tab=todo: showPanel() sudah jalan sebelum file ini dimuat.
  const panel = $('panel-todo');
  if (panel && panel.style.display !== 'none') window.initTodo();
})();
