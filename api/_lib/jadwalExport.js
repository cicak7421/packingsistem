// File Excel To-Do List admin (dipakai routes/jadwal.js, GET /export).
// Sheet "Ringkasan": rekap per orang. Sheet "Detail Tugas": satu baris per tugas.
const { span } = require('./reminders');
const WIB_MS = 7 * 3600e3;
const TAHAP = { belum: 'Penugasan', proses: 'Pengerjaan', cek: 'Pengecekan', selesai: 'Selesai' };
const PRIORITAS = { rendah: 'Rendah', normal: 'Normal', penting: 'Penting' };
const TANPA_ORANG = 'Belum ditentukan';

// Excel tidak mengenal zona waktu: jam WIB ditulis sebagai angka jamnya langsung.
const day = (s) => new Date(s + 'T00:00:00Z');
const wibTime = (iso) => (iso ? new Date(new Date(iso).getTime() + WIB_MS) : null);
const wibDay = (iso) => wibTime(iso).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((day(b) - day(a)) / 86400e3);

// Rumusnya sama dengan percent() di js/jadwal.js.
function percent(t) {
  if (t.status === 'selesai') return 100;
  if (t.status === 'cek') return 90;
  if (t.status === 'belum') return 0;
  const ck = t.checklist || [];
  return ck.length ? 10 + Math.round((70 * ck.filter((c) => c.done).length) / ck.length) : 50;
}
// Batas waktu = deadline. Tugas tanpa deadline dianggap harus beres di tanggalnya.
function isLate(t, today) {
  if (t.deadline) return (t.status === 'selesai' ? Date.parse(t.done_at) : Date.now()) > Date.parse(t.deadline);
  return t.status === 'selesai' ? !!t.done_at && wibDay(t.done_at) > t.tanggal : t.tanggal < today;
}
function ketepatan(t, today) {
  if (t.deadline && isLate(t, today)) {
    const over = span((t.status === 'selesai' ? Date.parse(t.done_at) : Date.now()) - Date.parse(t.deadline));
    return t.status === 'selesai' ? `Selesai, telat ${over}` : `Belum selesai, lewat ${over}`;
  }
  if (t.status === 'selesai') return isLate(t, today) ? `Selesai, telat ${daysBetween(t.tanggal, wibDay(t.done_at))} hari` : 'Selesai tepat waktu';
  return isLate(t, today) ? `Belum selesai, lewat ${daysBetween(t.tanggal, today)} hari` : 'Belum jatuh tempo';
}
// Terakhir kali tugas masuk ke satu tahap.
const stageAt = (t, s) => { const r = (t.riwayat || []).filter((x) => x.status === s).pop(); return r ? wibTime(r.at) : null; };

const FONT = { name: 'Calibri', size: 11 };
function header(ws, titles) {
  const row = ws.addRow(titles);
  row.height = 28;
  row.eachCell((c) => {
    c.font = { ...FONT, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2447D6' } };
    c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  });
  return row;
}

async function buildExport(rows, { from, to, orang, today }) {
  const ExcelJS = require('exceljs'); // lazy: cuma dibutuhkan waktu export
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Flowmua';
  const name = (t) => t.orang || TANPA_ORANG;
  const tasks = [...rows].sort((a, b) => (!a.orang) - (!b.orang) || name(a).localeCompare(name(b), 'id') || a.tanggal.localeCompare(b.tanggal) || a.id - b.id);

  // ---------- Ringkasan ----------
  const rk = wb.addWorksheet('Ringkasan');
  rk.columns = [26, 13, 13, 13, 13, 13, 13, 16].map((width) => ({ width }));
  rk.addRow(['To-Do List']).font = { ...FONT, size: 14, bold: true };
  rk.addRow([`Periode ${from.split('-').reverse().join('/')} sampai ${to.split('-').reverse().join('/')}`]).font = FONT;
  rk.addRow([`Orang: ${orang === null ? 'semua' : orang || TANPA_ORANG}`]).font = FONT;
  rk.addRow([]);
  const head = header(rk, ['Nama', 'Total Tugas', 'Penugasan', 'Pengerjaan', 'Pengecekan', 'Selesai', 'Terlambat', 'Progress']).number;
  const groups = new Map();
  tasks.forEach((t) => { if (!groups.has(name(t))) groups.set(name(t), []); groups.get(name(t)).push(t); });
  const recap = (label, ts) => [label, ts.length, ...Object.keys(TAHAP).map((s) => ts.filter((t) => t.status === s).length), ts.filter((t) => isLate(t, today)).length,
    ts.length ? ts.reduce((n, t) => n + percent(t), 0) / ts.length / 100 : 0];
  const put = (values, bold) => {
    const row = rk.addRow(values);
    row.eachCell((c, i) => { c.font = { ...FONT, bold }; if (i > 1) c.alignment = { horizontal: 'center' }; if (bold) c.border = { top: { style: 'thin' } }; });
    row.getCell(8).numFmt = '0%';
  };
  if (!tasks.length) rk.addRow(['Tidak ada tugas di periode ini.']).font = FONT;
  groups.forEach((ts, n) => put(recap(n, ts), false));
  if (groups.size > 1) put(recap('TOTAL', tasks), true);
  rk.views = [{ state: 'frozen', ySplit: head }];

  // ---------- Detail ----------
  const ws = wb.addWorksheet('Detail Tugas');
  const COLS = [['Nama', 20], ['Tanggal Mulai', 13], ['Jam', 8], ['Deadline', 17], ['Tugas', 38], ['Keterangan', 46], ['Kategori', 16], ['Prioritas', 11], ['Tahap', 13], ['Progress', 10],
    ['Ketepatan Waktu', 28], ['Mulai Dikerjakan', 17], ['Masuk Pengecekan', 17], ['Selesai', 17], ['Checklist', 34], ['Link', 40], ['Lampiran', 30]];
  ws.columns = COLS.map(([, width]) => ({ width }));
  header(ws, COLS.map(([t]) => t));
  tasks.forEach((t) => {
    const row = ws.addRow([
      name(t), day(t.tanggal), t.jam || '', wibTime(t.deadline), t.judul, t.deskripsi || '', t.kategori, PRIORITAS[t.prioritas] || t.prioritas, TAHAP[t.status] || t.status, percent(t) / 100,
      ketepatan(t, today), stageAt(t, 'proses'), stageAt(t, 'cek'), t.status === 'selesai' ? wibTime(t.done_at) : null,
      (t.checklist || []).map((c) => `[${c.done ? 'x' : ' '}] ${c.text}`).join('\n'),
      (t.links || []).map((l) => (l.label ? `${l.label}: ${l.url}` : l.url)).join('\n'),
      (t.files || []).map((f) => f.name).join('\n'),
    ]);
    row.eachCell({ includeEmpty: true }, (c) => { c.font = FONT; c.alignment = { vertical: 'top', wrapText: true }; });
    row.getCell(2).numFmt = 'dd/mm/yyyy';
    row.getCell(10).numFmt = '0%';
    [4, 12, 13, 14].forEach((i) => { row.getCell(i).numFmt = 'dd/mm/yyyy hh:mm'; });
    const tint = isLate(t, today) ? 'FFFDE2E1' : t.status === 'selesai' ? 'FFE2F3EA' : null; // merah muda = terlambat, hijau = selesai
    if (tint) [9, 11].forEach((i) => { row.getCell(i).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: tint } }; });
  });
  if (tasks.length) ws.autoFilter = { from: 'A1', to: { row: tasks.length + 1, column: COLS.length } };
  else ws.addRow(['Tidak ada tugas di periode ini.']).font = FONT;
  ws.views = [{ state: 'frozen', ySplit: 1, xSplit: 1 }];

  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { buildExport };
