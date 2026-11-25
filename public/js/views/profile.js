/**
 * Profile & Identity Hub (Phase 0.2) — edit metadata, photo avatar, semester aktif & keamanan
 */
import { esc, toast } from '../app.js';

export const subtitle = () => 'Metadata mahasiswa, foto profil aman, semester aktif & keamanan';

export async function render(main, ctx) {
  const { api } = ctx;
  const u = ctx.user;
  const tg = await api.get('/api/telegram/status').then(r => r.telegram).catch(() => null);

  const currentAvatarHtml = u.avatar_url
    ? `<img id="pf-avatar-current-img" src="${esc(u.avatar_url)}" alt="${esc(u.full_name)}" class="w-16 h-16 rounded-2xl object-cover border-2 border-indigo-400 shadow-sm" onerror="this.outerHTML='<div class=\\'w-16 h-16 rounded-2xl bg-indigo-100 flex items-center justify-center text-3xl\\'>${esc(u.avatar_emoji || '🎓')}</div>'" />`
    : `<div class="w-16 h-16 rounded-2xl bg-indigo-100 flex items-center justify-center text-3xl">${esc(u.avatar_emoji || '🎓')}</div>`;

  main.innerHTML = `
  <div class="grid lg:grid-cols-2 gap-6">
    <!-- Identity Form -->
    <div class="bg-white rounded-2xl border border-slate-200 shadow-sm p-5">
      <div class="flex items-center gap-4 mb-4">
        ${currentAvatarHtml}
        <div>
          <h3 class="font-bold text-slate-800">${esc(u.full_name)}</h3>
          <p class="text-xs text-slate-500">${esc(u.email)}</p>
          <p class="text-[11px] mt-1">
            <span class="bg-indigo-100 text-indigo-700 font-semibold px-2 py-0.5 rounded-full">Semester ${u.active_semester}</span>
            ${u.avatar_url ? `<span class="ml-1 bg-emerald-100 text-emerald-700 font-semibold px-2 py-0.5 rounded-full">Foto Aktif</span>` : ''}
          </p>
        </div>
      </div>

      <form id="pf-form" class="space-y-3">
        <div class="grid md:grid-cols-2 gap-3">
          <div><label class="g-lbl">Nama Lengkap</label><input name="full_name" value="${esc(u.full_name)}" class="g-inp" required /></div>
          <div><label class="g-lbl">Emoji Cadangan / Fallback</label>
            <div id="pf-avatars" class="flex flex-wrap gap-1"></div>
          </div>
        </div>
        <div class="grid md:grid-cols-2 gap-3">
          <div><label class="g-lbl">NPM / NIM</label><input name="npm_nim" value="${esc(u.npm_nim || '')}" class="g-inp" /></div>
          <div><label class="g-lbl">Semester Aktif</label>
            <select name="active_semester" class="g-inp">
              ${[...Array(8)].map((_, i) => `<option value="${i + 1}" ${u.active_semester === i + 1 ? 'selected' : ''}>Semester ${i + 1}</option>`).join('')}
              <option value="9" ${u.active_semester === 9 ? 'selected' : ''}>Semester 9+ (KPP/TA)</option>
            </select>
          </div>
        </div>
        <div class="grid md:grid-cols-2 gap-3">
          <div><label class="g-lbl">Fakultas</label>
            <input value="${esc(u.faculty || '—')}" class="g-inp bg-slate-100 text-slate-600" readonly />
          </div>
          <div><label class="g-lbl">Program Studi</label>
            <input value="${esc(u.study_program || '—')}" class="g-inp bg-slate-100 text-slate-600" readonly />
          </div>
        </div>
        <div class="grid md:grid-cols-2 gap-3">
          <div><label class="g-lbl">Target IPK/GPA</label>
            <select name="target_gpa" class="g-inp">
              ${[3.0, 3.5, 3.75, 4.0].map(v => `<option value="${v}" ${Number(u.target_gpa) === v ? 'selected' : ''}>${v} ${v === 3.5 ? '— Cum Laude' : v === 3.75 ? '— Sangat Cum Laude' : v === 4.0 ? '— Sempurna' : '— Memuaskan'}</option>`).join('')}
            </select>
          </div>
          <div><label class="g-lbl">Perkiraan Lulus</label>
            <select name="expected_graduation_year" class="g-inp">
              ${(() => { const ys = []; for (let y = new Date().getFullYear(); y <= new Date().getFullYear() + 8; y++) ys.push(y);
              return `<option value="">— Pilih —</option>` + ys.map(y => `<option ${Number(u.expected_graduation_year) === y ? 'selected' : ''}>${y}</option>`).join(''); })()}
            </select>
          </div>
        </div>
        <p class="text-[11px] text-slate-400 bg-slate-50 border border-slate-200 rounded-xl p-3">🏫 Kampus: <b>${esc(u.campus_name || '—')}</b></p>
        <p class="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-3">🔒 Kampus, fakultas, dan prodi hanya dapat diubah oleh administrator. Hubungi admin jika data akademik Anda perlu diperbarui.</p>
        <button class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2.5 rounded-xl text-sm transition">💾 Simpan Profil</button>
      </form>
    </div>

    <!-- Security + Photo Upload Hub -->
    <div class="space-y-6">
      
      <!-- Secure Profile Photo Upload Card -->
      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm p-5">
        <div class="flex items-center justify-between mb-3">
          <div class="flex items-center gap-2">
            <span class="text-xl">📸</span>
            <h3 class="font-bold text-slate-800">Foto Profil Mahasiswa</h3>
          </div>
          <span class="inline-flex items-center gap-1 text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 px-2.5 py-0.5 rounded-full">
            🛡️ Proteksi Anti-Malware Aktif
          </span>
        </div>
        <p class="text-xs text-slate-500 mb-4">
          Unggah foto profil Anda. Sistem dilengkapi proteksi multi-lapis (inspeksi magic-bytes, pembersihan metadata EXIF, dan re-encoding aman).
        </p>

        <!-- Current / Preview Avatar Box -->
        <div class="flex flex-col sm:flex-row items-center gap-4 p-4 bg-slate-50 border border-slate-200 rounded-xl mb-4">
          <div class="relative group">
            <div id="pf-avatar-preview-box" class="w-20 h-20 rounded-2xl overflow-hidden bg-indigo-100 flex items-center justify-center text-4xl shadow-inner border border-slate-200">
              ${u.avatar_url
                ? `<img src="${esc(u.avatar_url)}" alt="Avatar" class="w-full h-full object-cover" />`
                : `<span>${esc(u.avatar_emoji || '🎓')}</span>`}
            </div>
            <div id="pf-preview-badge" class="hidden absolute -bottom-1 -right-1 bg-indigo-600 text-white text-[10px] px-1.5 py-0.2 rounded-full font-bold shadow">
              Preview
            </div>
          </div>
          <div class="flex-1 text-center sm:text-left min-w-0">
            <p id="pf-avatar-status-title" class="text-sm font-semibold text-slate-700">
              ${u.avatar_url ? 'Foto Profil Kustom Aktif' : 'Menggunakan Avatar Emoji Default'}
            </p>
            <p id="pf-avatar-status-sub" class="text-xs text-slate-400 mt-0.5">
              ${u.avatar_url ? 'Format: WebP 400x400 (Tersanitasi)' : 'Pilih file foto untuk mengganti avatar'}
            </p>
            <div class="mt-2 flex flex-wrap gap-2 justify-center sm:justify-start">
              <label for="pf-avatar-file" class="cursor-pointer inline-flex items-center gap-1.5 bg-white border border-slate-300 hover:border-indigo-400 text-slate-700 hover:text-indigo-600 px-3 py-1.5 rounded-lg text-xs font-semibold shadow-sm transition">
                📁 Pilih Foto Baru
              </label>
              ${u.avatar_url ? `
                <button type="button" id="pf-avatar-delete-btn" class="inline-flex items-center gap-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 px-3 py-1.5 rounded-lg text-xs font-semibold transition">
                  🗑️ Hapus Foto
                </button>
              ` : ''}
            </div>
          </div>
        </div>

        <!-- Hidden input for file selection -->
        <input type="file" id="pf-avatar-file" accept="image/jpeg,image/png,image/webp" class="hidden" />

        <!-- Selected file confirmation & upload action -->
        <div id="pf-avatar-action-bar" class="hidden p-3 bg-indigo-50/70 border border-indigo-100 rounded-xl mb-4 space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span id="pf-selected-filename" class="font-semibold text-indigo-900 truncate"></span>
            <span id="pf-selected-filesize" class="text-indigo-600 shrink-0 ml-2"></span>
          </div>
          <div class="flex gap-2">
            <button type="button" id="pf-avatar-submit-btn" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2 rounded-lg text-xs shadow-sm transition flex items-center justify-center gap-1.5">
              <span>🚀 Unggah & Amankan Foto</span>
            </button>
            <button type="button" id="pf-avatar-cancel-btn" class="px-3 bg-white hover:bg-slate-100 text-slate-600 border border-slate-300 font-semibold py-2 rounded-lg text-xs transition">
              Batal
            </button>
          </div>
        </div>

        <!-- Security Specification Box -->
        <div class="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-1.5">
          <p class="text-[11px] font-bold text-slate-700 flex items-center gap-1">
            🔒 Standar Keamanan Upload Gradify:
          </p>
          <ul class="text-[11px] text-slate-500 space-y-1 list-disc list-inside">
            <li><b>Maksimal 2 MB</b> (JPG, PNG, atau WebP). SVG/HTML ditolak otomatis.</li>
            <li><b>Pemeriksaan Magic-Bytes Biner</b>: File skrip yang disamarkan akan dicekal.</li>
            <li><b>Transcoding & Re-encoding Otomatis</b>: Semua metadata, tag GPS, dan payload polyglot dihapus tuntas.</li>
            <li><b>Nama Acak 128-bit & Anti Path-Traversal</b>: Disimpan di folder aman non-eksekusi.</li>
          </ul>
        </div>
      </div>

      ${telegramCard(tg)}

      <!-- Student ID Card shortcut -->
      <div class="bg-gradient-to-r from-indigo-700 via-indigo-600 to-violet-600 rounded-2xl border border-indigo-500/30 shadow-sm p-5 text-white">
        <div class="flex items-start justify-between gap-3">
          <div>
            <h3 class="font-bold flex items-center gap-2">🪪 Kartu Mahasiswa</h3>
            <p class="text-xs text-indigo-100 mt-1">
              Pratinjau dan cetak KTM ukuran CR80 lengkap dengan foto, barcode, kode verifikasi, serta unduhan PNG 300 DPI.
            </p>
            ${!u.npm_nim ? `<p class="text-[11px] bg-white/15 border border-white/25 rounded-lg px-2.5 py-1.5 mt-2">⚠️ Isi NPM/NIM terlebih dahulu agar nomor kartu sesuai identitas kampus.</p>` : ''}
          </div>
          <span class="text-3xl shrink-0">🪪</span>
        </div>
        <button id="pf-open-card" class="mt-3 w-full bg-white text-indigo-700 hover:bg-indigo-50 font-bold py-2 rounded-xl text-sm transition">
          Pratinjau & Cetak KTM →
        </button>
      </div>

      <!-- Account Security -->
      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm p-5">
        <h3 class="font-bold text-slate-800 mb-3">🔒 Keamanan Akun</h3>
        <form id="pw-form" class="space-y-3">
          <div><label class="g-lbl">Password Saat Ini</label><input name="current_password" type="password" required class="g-inp" /></div>
          <div><label class="g-lbl">Password Baru (min. 6)</label><input name="new_password" type="password" minlength="6" required class="g-inp" /></div>
          <button class="bg-slate-800 hover:bg-slate-900 text-white font-semibold px-5 py-2 rounded-xl text-sm transition">Ganti Password</button>
        </form>
        <p class="text-[10px] text-slate-400 mt-3">Google OAuth & Apple ID SSO akan hadir pada rilis v1.1.</p>
      </div>

      <!-- Session Logout -->
      <div class="bg-white rounded-2xl border border-slate-200 shadow-sm p-5">
        <h3 class="font-bold text-slate-800 mb-2">🚪 Keluar</h3>
        <p class="text-xs text-slate-500 mb-3">Hentikan sesi di perangkat ini.</p>
        <button id="pf-logout" class="bg-rose-600 hover:bg-rose-700 text-white font-semibold px-5 py-2 rounded-xl text-sm transition">Logout</button>
      </div>

    </div>
  </div>`;

  injectStyles();
  bindTelegramHandlers(api);

  /* ---------- avatar emoji picker ---------- */
  let avatar = u.avatar_emoji || '🎓';
  const pick = document.getElementById('pf-avatars');
  ['🎓', '👩‍🎓', '👨‍🎓', '🧑‍💻', '👩‍🔬', '👨‍🔬', '🦉', '🚀'].forEach(a => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `w-9 h-9 rounded-lg text-xl ${a === avatar ? 'bg-indigo-600' : 'bg-slate-100 hover:bg-indigo-100'}`;
    b.textContent = a;
    b.addEventListener('click', () => {
      avatar = a;
      [...pick.children].forEach(x => x.classList.replaceAll('bg-indigo-600', 'bg-slate-100'));
      b.classList.replace('bg-slate-100', 'bg-indigo-600');
    });
    pick.appendChild(b);
  });

  /* ---------- secure avatar file upload handling ---------- */
  const fileInput = document.getElementById('pf-avatar-file');
  const actionBar = document.getElementById('pf-avatar-action-bar');
  const previewBox = document.getElementById('pf-avatar-preview-box');
  const previewBadge = document.getElementById('pf-preview-badge');
  const filenameLabel = document.getElementById('pf-selected-filename');
  const filesizeLabel = document.getElementById('pf-selected-filesize');
  const submitBtn = document.getElementById('pf-avatar-submit-btn');
  const cancelBtn = document.getElementById('pf-avatar-cancel-btn');
  const deleteBtn = document.getElementById('pf-avatar-delete-btn');

  let selectedFile = null;

  fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Client-side validation: Type
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      toast('Format file tidak didukung! Gunakan format JPG, PNG, atau WebP.', 'error');
      fileInput.value = '';
      return;
    }

    // Client-side validation: Max 2MB
    const MAX_SIZE = 2 * 1024 * 1024;
    if (file.size > MAX_SIZE) {
      toast(`Ukuran file terlalu besar (${(file.size / (1024 * 1024)).toFixed(2)} MB). Maksimal 2 MB.`, 'error');
      fileInput.value = '';
      return;
    }

    selectedFile = file;
    filenameLabel.textContent = file.name;
    filesizeLabel.textContent = `${(file.size / 1024).toFixed(1)} KB`;
    actionBar.classList.remove('hidden');

    // Create instant local preview
    const reader = new FileReader();
    reader.onload = (ev) => {
      previewBox.innerHTML = `<img src="${ev.target.result}" alt="Preview" class="w-full h-full object-cover" />`;
      previewBadge.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
  });

  cancelBtn.addEventListener('click', () => {
    selectedFile = null;
    fileInput.value = '';
    actionBar.classList.add('hidden');
    previewBadge.classList.add('hidden');
    // Restore original
    previewBox.innerHTML = u.avatar_url
      ? `<img src="${esc(u.avatar_url)}" alt="Avatar" class="w-full h-full object-cover" />`
      : `<span>${esc(u.avatar_emoji || '🎓')}</span>`;
  });

  submitBtn.addEventListener('click', async () => {
    if (!selectedFile) return;

    const originalText = submitBtn.innerHTML;
    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span>⏳ Mengamankan & Mengunggah...</span>`;

    const formData = new FormData();
    formData.append('avatar', selectedFile);

    try {
      const res = await api.upload('/api/auth/avatar', formData);
      toast(res.message || 'Foto profil berhasil diperbarui! 🎉');
      // Refresh page to apply updated session/badges
      setTimeout(() => window.location.reload(), 400);
    } catch (err) {
      toast(err.message || 'Gagal mengunggah foto profil', 'error');
      submitBtn.disabled = false;
      submitBtn.innerHTML = originalText;
    }
  });

  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      if (!confirm('Hapus foto profil dan kembali menggunakan emoji avatar?')) return;
      deleteBtn.disabled = true;
      deleteBtn.textContent = 'Menghapus...';
      try {
        const res = await api.del('/api/auth/avatar');
        toast(res.message || 'Foto profil berhasil dihapus.');
        setTimeout(() => window.location.reload(), 400);
      } catch (err) {
        toast(err.message || 'Gagal menghapus foto profil', 'error');
        deleteBtn.disabled = false;
        deleteBtn.textContent = '🗑️ Hapus Foto';
      }
    });
  }

  /* ---------- forms ---------- */
  document.getElementById('pf-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const payload = Object.fromEntries(f.entries());
    payload.target_gpa = parseFloat(payload.target_gpa);
    payload.active_semester = parseInt(payload.active_semester);
    payload.avatar_emoji = avatar;
    try {
      await api.put('/api/auth/profile', payload);
      toast('Profil berhasil disimpan ✅');
      setTimeout(() => window.location.reload(), 400);
    } catch (err) { toast(err.message, 'error'); }
  });

  document.getElementById('pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await api.put('/api/auth/password', { current_password: f.get('current_password'), new_password: f.get('new_password') });
      toast('Password berhasil diubah ✅');
      e.target.reset();
    } catch (err) { toast(err.message, 'error'); }
  });

  document.getElementById('pf-open-card')?.addEventListener('click', () => ctx.navigate('student-card'));

  document.getElementById('pf-logout').addEventListener('click', async () => {
    if (!confirm('Logout dari Gradify?')) return;
    try { await api.post('/api/auth/logout', {}); } catch { /* ignore */ }
    localStorage.removeItem('gradify_token');
    window.location.reload();
  });
}

/* ============================================================
 * TELEGRAM REMINDER CARD
 * ============================================================ */
function tgToggle(name, checked, label, description) {
  return `
    <label class="flex items-start gap-2 text-xs">
      <input type="checkbox" name="${name}" ${checked ? 'checked' : ''} class="mt-0.5 accent-sky-600" />
      <span class="min-w-0">
        <b class="text-slate-700">${label}</b>
        <span class="block text-[10px] text-slate-400">${description}</span>
      </span>
    </label>`;
}

function tzOptions(current) {
  const zones = ['Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura', 'Asia/Singapore', 'UTC'];
  if (current && !zones.includes(current)) zones.unshift(current);
  return zones.map(z => `<option value="${esc(z)}" ${z === current ? 'selected' : ''}>${esc(z)}</option>`).join('');
}

function tgUnlinkButton() {
  return `<button id="tg-unlink-btn" type="button" class="w-full mt-2 bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-semibold py-2 rounded-xl text-xs transition">🔌 Putuskan Akun Telegram</button>`;
}

function telegramCard(tg) {
  const configured = !!tg?.configured;
  const enabled = !!tg?.enabled;
  const linked = !!tg?.linked;
  const prefs = tg?.preferences || {};
  const botLabel = tg?.bot_username ? `@${tg.bot_username}` : 'bot Gradify';

  let body = '';

  if (!tg) {
    body = `
      <div class="bg-slate-50 border border-slate-200 rounded-xl p-3 text-[11px] text-slate-600">
        ℹ️ Status Telegram tidak tersedia saat ini. Coba muat ulang halaman.
      </div>`;
  } else if (!configured) {
    body = `
      <div class="bg-amber-50 border border-amber-200 rounded-xl p-3 text-[11px] text-amber-800">
        ⚠️ Fitur Telegram belum dikonfigurasi. Administrator perlu mengatur
        <code class="font-mono">TELEGRAM_BOT_TOKEN</code> di server.
      </div>
      ${linked ? tgUnlinkButton() : ''}`;
  } else if (!enabled) {
    body = `
      <div class="bg-slate-50 border border-slate-200 rounded-xl p-3 text-[11px] text-slate-600">
        ⏸️ Fitur pengingat Telegram sedang dinonaktifkan oleh administrator.
      </div>
      ${linked ? tgUnlinkButton() : ''}`;
  } else if (!linked) {
    body = `
      <p class="text-xs text-slate-500 mb-3">
        Hubungkan akun Telegram untuk menerima agenda harian, pengingat deadline,
        jadwal ujian, dan peringatan presensi.
      </p>
      <button id="tg-link-btn" type="button" class="w-full bg-sky-600 hover:bg-sky-700 text-white font-semibold py-2.5 rounded-xl text-sm transition">
        🔗 Hubungkan Telegram
      </button>
      <div id="tg-link-panel" class="hidden mt-3"></div>
      <details class="mt-3 text-[11px] text-slate-500">
        <summary class="cursor-pointer font-semibold text-slate-600">Cara menghubungkan</summary>
        <ol class="list-decimal list-inside mt-2 space-y-1">
          <li>Klik tombol di atas untuk membuat kode 8 karakter.</li>
          <li>Buka ${esc(botLabel)} di Telegram.</li>
          <li>Kirim <code class="font-mono bg-slate-100 px-1 rounded">/start KODE</code>.</li>
          <li>Halaman ini akan otomatis memperbarui status.</li>
        </ol>
      </details>`;
  } else {
    body = `
      <div class="flex items-center gap-3 bg-emerald-50 border border-emerald-200 rounded-xl p-3 mb-3">
        <span class="text-2xl">✅</span>
        <div class="min-w-0">
          <p class="text-xs font-bold text-emerald-800">Terhubung ke Telegram</p>
          <p class="text-[11px] text-emerald-700 truncate">@${esc(tg.telegram_username || 'pengguna')}</p>
        </div>
      </div>
      <form id="tg-prefs-form" class="space-y-2.5">
        ${tgToggle('daily_agenda', prefs.daily_agenda, 'Agenda harian', 'Jadwal kuliah, tugas & ujian hari ini.')}
        ${tgToggle('deadline_alerts', prefs.deadline_alerts, 'Pengingat deadline', 'Tugas yang jatuh tempo dalam 3 hari.')}
        ${tgToggle('exam_alerts', prefs.exam_alerts, 'Pengingat ujian', 'Jadwal ujian dalam 3 hari ke depan.')}
        ${tgToggle('attendance_alerts', prefs.attendance_alerts, 'Peringatan presensi', 'Kehadiran di bawah 75% (dikirim Senin).')}
        <div class="grid grid-cols-2 gap-2">
          <div><label class="g-lbl">Jam agenda</label><input type="time" name="daily_time" value="${esc(prefs.daily_time || '07:00')}" class="g-inp" /></div>
          <div><label class="g-lbl">Zona waktu</label><select name="timezone" class="g-inp">${tzOptions(prefs.timezone)}</select></div>
        </div>
        <button class="w-full bg-sky-600 hover:bg-sky-700 text-white font-semibold py-2 rounded-xl text-xs transition">💾 Simpan Preferensi</button>
      </form>
      <div class="flex gap-2 mt-2">
        <button id="tg-test-btn" type="button" class="flex-1 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 font-semibold py-2 rounded-xl text-xs transition">📨 Kirim Tes</button>
        <button id="tg-unlink-btn" type="button" class="flex-1 bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 font-semibold py-2 rounded-xl text-xs transition">🔌 Putuskan</button>
      </div>
      <details class="mt-3 text-[11px] text-slate-500">
        <summary class="cursor-pointer font-semibold text-slate-600">Perintah bot</summary>
        <p class="mt-2 leading-relaxed">
          <code>/hariini</code> · <code>/deadline</code> · <code>/ujian</code> ·
          <code>/presensi</code> · <code>/status</code> · <code>/stop</code> · <code>/bantuan</code>
        </p>
      </details>`;
  }

  let badgeText = 'Belum terhubung';
  let badgeClass = 'bg-slate-100 text-slate-500 border border-slate-200';
  if (!tg) {
    badgeText = 'Tidak tersedia';
  } else if (!configured) {
    badgeText = 'Belum dikonfigurasi';
    badgeClass = 'bg-amber-50 text-amber-700 border border-amber-200';
  } else if (!enabled) {
    badgeText = 'Nonaktif';
  } else if (linked) {
    badgeText = 'Aktif';
    badgeClass = 'bg-emerald-50 text-emerald-700 border border-emerald-200';
  }

  return `
    <div class="bg-white rounded-2xl border border-slate-200 shadow-sm p-5">
      <div class="flex items-center justify-between mb-3">
        <div class="flex items-center gap-2">
          <span class="text-xl">🤖</span>
          <h3 class="font-bold text-slate-800">Telegram Reminder</h3>
        </div>
        <span class="inline-flex items-center gap-1 text-[10px] font-semibold ${badgeClass} px-2 py-0.5 rounded-full">
          ${badgeText}
        </span>
      </div>
      ${body}
    </div>`;
}

function bindTelegramHandlers(api) {
  const linkBtn = document.getElementById('tg-link-btn');
  if (linkBtn) {
    linkBtn.addEventListener('click', async () => {
      linkBtn.disabled = true;
      const original = linkBtn.innerHTML;
      linkBtn.innerHTML = '⏳ Membuat kode…';
      try {
        const res = await api.post('/api/telegram/link', {});
        const panel = document.getElementById('tg-link-panel');
        panel.classList.remove('hidden');
        panel.innerHTML = `
          <div class="bg-sky-50 border border-sky-200 rounded-xl p-3 text-xs text-sky-900">
            <p class="font-bold mb-1">Kode tautan Anda</p>
            <div class="flex items-center gap-2">
              <code class="text-lg font-mono font-extrabold tracking-widest bg-white border border-sky-200 rounded-lg px-3 py-1">${esc(res.code)}</code>
              <button id="tg-copy-code" type="button" class="text-[11px] font-semibold text-sky-700 hover:underline">Salin</button>
            </div>
            <p class="mt-2 text-[11px]">Buka ${res.bot_username ? `<b>@${esc(res.bot_username)}</b>` : 'bot Gradify'} di Telegram, lalu kirim:</p>
            <p class="mt-1"><code class="font-mono bg-white border border-sky-200 rounded px-2 py-1">/start ${esc(res.code)}</code></p>
            ${res.deep_link ? `<a href="${esc(res.deep_link)}" target="_blank" rel="noopener" class="inline-block mt-2 bg-sky-600 text-white font-semibold px-3 py-1.5 rounded-lg text-[11px]">Buka Telegram →</a>` : ''}
            <p class="mt-2 text-[10px] text-sky-700">Kode berlaku 15 menit. Halaman ini akan memperbarui status otomatis.</p>
          </div>`;

        document.getElementById('tg-copy-code')?.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(res.code);
            toast('Kode disalin.');
          } catch {
            toast('Gagal menyalin. Salin kode secara manual.', 'error');
          }
        });

        linkBtn.classList.add('hidden');

        const started = Date.now();
        const timer = setInterval(async () => {
          if (!document.getElementById('tg-link-panel')) {
            clearInterval(timer);
            return;
          }
          if (Date.now() - started > 15 * 60 * 1000) {
            clearInterval(timer);
            toast('Kode tautan sudah kedaluwarsa. Muat ulang halaman untuk membuat kode baru.', 'error');
            return;
          }
          try {
            const st = await api.get('/api/telegram/status');
            if (st.telegram?.linked) {
              clearInterval(timer);
              toast('Telegram berhasil terhubung! 🎉');
              setTimeout(() => window.location.reload(), 700);
            }
          } catch { /* abaikan error polling */ }
        }, 3000);
      } catch (err) {
        toast(err.message, 'error');
        linkBtn.disabled = false;
        linkBtn.innerHTML = original;
      }
    });
  }

  const prefsForm = document.getElementById('tg-prefs-form');
  if (prefsForm) {
    prefsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(prefsForm);
      const btn = prefsForm.querySelector('button');
      const original = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '⏳ Menyimpan…';
      try {
        await api.put('/api/telegram/preferences', {
          daily_agenda: prefsForm.querySelector('[name="daily_agenda"]').checked,
          deadline_alerts: prefsForm.querySelector('[name="deadline_alerts"]').checked,
          exam_alerts: prefsForm.querySelector('[name="exam_alerts"]').checked,
          attendance_alerts: prefsForm.querySelector('[name="attendance_alerts"]').checked,
          daily_time: fd.get('daily_time'),
          timezone: fd.get('timezone')
        });
        toast('Preferensi Telegram disimpan ✅');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = original;
      }
    });
  }

  const testBtn = document.getElementById('tg-test-btn');
  if (testBtn) {
    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      const original = testBtn.innerHTML;
      testBtn.innerHTML = '⏳ Mengirim…';
      try {
        const res = await api.post('/api/telegram/test', {});
        toast(res.message || 'Pesan tes dikirim.');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        testBtn.disabled = false;
        testBtn.innerHTML = original;
      }
    });
  }

  const unlinkBtn = document.getElementById('tg-unlink-btn');
  if (unlinkBtn) {
    unlinkBtn.addEventListener('click', async () => {
      if (!confirm('Putuskan akun Telegram dari Gradify? Anda tidak akan menerima pengingat lagi.')) return;
      unlinkBtn.disabled = true;
      unlinkBtn.textContent = '⏳ Memutuskan…';
      try {
        const res = await api.del('/api/telegram/link');
        toast(res.message || 'Akun Telegram diputuskan.');
        setTimeout(() => window.location.reload(), 500);
      } catch (err) {
        toast(err.message, 'error');
        unlinkBtn.disabled = false;
        unlinkBtn.textContent = '🔌 Putuskan';
      }
    });
  }
}

const injectStyles = () => {
  if (document.getElementById('g-form-style')) return;
  const s = document.createElement('style');
  s.id = 'g-form-style';
  s.textContent = `.g-lbl{font-size:11px;font-weight:600;color:#475569;display:block;margin-bottom:4px}
  .g-inp{width:100%;border:1px solid #cbd5e1;border-radius:0.6rem;padding:0.55rem 0.8rem;font-size:0.85rem;outline:none}
  .g-inp:focus{border-color:#6366f1;box-shadow:0 0 0 3px #e0e7ff}`;
  document.head.appendChild(s);
};
