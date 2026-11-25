/**
 * Jadwal Kuliah — Tampilan Mahasiswa
 * Menampilkan jadwal yang telah dipublikasikan admin untuk semester aktif.
 */
import { api, esc, toast } from '../app.js';

export const subtitle = () => 'Jadwal kuliah terbaru untuk semester aktif Anda';

export async function render(main, ctx) {
  const { api } = ctx;

  let data;
  try {
    data = await api.get('/api/academics/schedule');
  } catch (err) {
    main.innerHTML = `
      <div class="a-card p-6 bg-rose-50 border border-rose-200 rounded-xl">
        <h3 class="font-bold text-rose-800">Gagal memuat jadwal</h3>
        <p class="text-rose-700 text-sm mt-1">${esc(err.message)}</p>
        <button onclick="location.reload()" class="a-btn a-btn-light mt-3">↻ Coba lagi</button>
      </div>`;
    return;
  }

  const { schedule, semester, total } = data;

  const hariIndo = {
    Senin: 'Senin', Selasa: 'Selasa', Rabu: 'Rabu',
    Kamis: 'Kamis', Jumat: 'Jumat', Sabtu: 'Sabtu', Minggu: 'Minggu'
  };

  const groupByHari = (rows) => {
    const groups = {};
    for (const s of rows) {
      const h = s.hari || 'Senin';
      if (!groups[h]) groups[h] = [];
      groups[h].push(s);
    }
    const order = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];
    return order.filter(h => groups[h]).map(h => ({ hari: h, items: groups[h] }));
  };

  const groups = groupByHari(schedule);

  const semesterLabel = semester
    ? `${esc(semester.semester_number)} ${esc(semester.academic_year)}`
    : '—';

  if (!schedule.length) {
    main.innerHTML = `
      <div class="a-card p-6 text-center">
        <div class="text-4xl mb-3">📅</div>
        <h3 class="font-bold text-slate-800">Belum Ada Jadwal</h3>
        <p class="text-slate-500 text-sm mt-1">
          Jadwal kuliah untuk semester <b>${esc(semesterLabel)}</b> belum dipublikasikan oleh admin.
        </p>
        <p class="text-[11px] text-slate-400 mt-3">
          Jika Anda menurutnya jadwal seharusnya sudah tersedia, silakan konfirmasikan ke administrator kampus.
        </p>
      </div>`;
    return;
  }

  const dayCards = groups.map(g => `
    <div class="a-card p-4 mb-4 border-l-4 border-l-indigo-500">
      <div class="flex items-center gap-2 mb-3">
        <span class="text-xl font-bold bg-indigo-50 text-indigo-700 px-2.5 py-0.5 rounded-full">
          ${hariIndo[g.hari] || g.hari}
        </span>
        <span class="text-xs font-semibold text-slate-500 uppercase tracking-wide">${g.items.length} mata kuliah</span>
      </div>
      <div class="space-y-2">
        ${g.items.map(s => `
          <div class="flex items-start gap-3 p-3 rounded-xl border border-slate-200 bg-white/50">
            <div class="flex-1">
              <p class="font-bold text-slate-800 text-sm">${esc(s.course_name || 'Mata Kuliah')}${s.course_code ? ` <span class="text-[10px] font-normal text-slate-400">[${esc(s.course_code)}]</span>` : ''}</p>
              <div class="flex gap-2 text-xs text-slate-500 mt-0.5">
                ${s.dosen_nama ? `<span>👨‍🏫 ${esc(s.dosen_nama)}</span>` : ''}
                ${s.kode_ruang ? `<span>🏢 ${esc(s.kode_ruang)}</span>` : ''}
                ${s.sks ? `<span>📊 ${esc(s.sks)} SKS</span>` : ''}
              </div>
              <p class="text-xs font-semibold text-slate-700 mt-1">
                🕐 ${esc(s.jam_mulai || '—')} – ${esc(s.jam_selesai || '—')}
              </p>
              ${s.nama_slot ? `<p class="text-[10px] text-slate-400 mt-0.5">Slot: ${esc(s.nama_slot)}</p>` : ''}
              ${s.catatan ? `<p class="text-[10px] text-slate-500 italic mt-0.5">📝 ${esc(s.catatan)}</p>` : ''}
            </div>
            <span class="text-xs font-semibold text-slate-400 self-start mt-0.5">${hariIndo[s.hari] || s.hari}</span>
          </div>
        `).join('')}
      </div>
    </div>
  `).join('');

  main.innerHTML = `
    <div class="space-y-5">
      <!-- Header -->
      <div class="a-card p-5 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-xl shadow-lg">
        <div class="flex items-center justify-between">
          <div>
            <p class="text-indigo-100 text-[11px] uppercase tracking-widest font-semibold">📅 Jadwal Kuliah</p>
            <h2 class="text-xl font-extrabold mt-1">Jadwal Semester Aktif</h2>
            <p class="text-indigo-200 text-sm mt-1">${esc(semesterLabel)} · ${total} mata kuliah</p>
          </div>
          <span class="bg-white/20 backdrop-blur px-3 py-1 rounded-full text-xs font-semibold border border-white/30">
            Terbitkan oleh Admin
          </span>
        </div>
      </div>

      <!-- Jadwal per Hari -->
      <div class="space-y-3">
        ${dayCards}
      </div>

      <!-- Info -->
      <div class="a-card p-4 bg-slate-50 border border-slate-200 rounded-xl">
        <h4 class="font-bold text-slate-800 text-sm mb-2">ℹ️ Informasi</h4>
        <ul class="text-sm text-slate-600 space-y-1 list-disc list-inside">
          <li>Jadwal diatur oleh admin kampus dan akan diperbarui dari waktu ke waktu.</li>
          <li>Jika ada bentrok atau jadwal yang kurang tepat, silakan hubungi bagian akademik.</li>
          <li>Notifikasi jadwal baru juga akan dikirim lewat Telegram jika Anda telah menghubungkan akun.</li>
        </ul>
      </div>
    </div>`;
}
