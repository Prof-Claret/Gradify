/**
 * Telegram reminder bot untuk Gradify.
 *
 * Fitur:
 * - Menghubungkan akun Gradify ke Telegram lewat kode 8 karakter.
 * - Preferensi pengingat: agenda harian, deadline, ujian, presensi.
 * - Perintah bot: /start, /stop, /hariini, /deadline, /ujian, /presensi,
 *   /status, /bantuan.
 * - Long polling (tanpa webhook) agar cocok untuk deployment mandiri.
 *
 * Token bot hanya dibaca dari environment `TELEGRAM_BOT_TOKEN`; tidak pernah
 * disimpan di database. Modul ini juga tidak melakukan panggilan jaringan saat
 * di-require, sehingga aman untuk test.
 */
const crypto = require('node:crypto');
const { db } = require('../db');
const { getSetting } = require('./settings');

function safeTimezone(value) {
  const candidate = String(value || '').trim() || 'Asia/Jakarta';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return 'Asia/Jakarta';
  }
}

function safeTime(value, fallback) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || '')) ? String(value) : fallback;
}

const API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const DEFAULT_TZ = safeTimezone(process.env.TELEGRAM_REMINDER_TZ);
const DEFAULT_DAILY_TIME = safeTime(process.env.TELEGRAM_DAILY_TIME, '07:00');
const DEADLINE_TIME = safeTime(process.env.TELEGRAM_DEADLINE_TIME, '20:00');
const EXAM_TIME = safeTime(process.env.TELEGRAM_EXAM_TIME, '08:00');
const ATTENDANCE_TIME = safeTime(process.env.TELEGRAM_ATTENDANCE_TIME, '08:00');
const TICK_MS = Math.max(Number(process.env.TELEGRAM_TICK_MS) || 60000, 10000);
const LINK_CODE_TTL_MS = 15 * 60 * 1000;
const LINK_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const WEEKDAY_ID = {
  Sunday: 'Minggu', Monday: 'Senin', Tuesday: 'Selasa', Wednesday: 'Rabu',
  Thursday: 'Kamis', Friday: 'Jumat', Saturday: 'Sabtu'
};

let botInfo = null;
let polling = false;
let pollingPromise = null;
let updateOffset = 0;
let scheduler = null;
let firstTickTimer = null;

/* ============================================================
 * CONFIG & SMALL HELPERS
 * ============================================================ */
function getToken() {
  return String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
}

function isConfigured() {
  return Boolean(getToken());
}

function isFeatureEnabled() {
  return isConfigured() && getSetting('telegram_enabled', '1') === '1';
}

function getBotUsername() {
  const fromEnv = String(process.env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, '');
  return fromEnv || botInfo?.username || null;
}

function botDeepLink(code) {
  const username = getBotUsername();
  if (!username || !code) return null;
  return `https://t.me/${username}?start=${encodeURIComponent(code)}`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function clip(value, max = 120) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isValidTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value || ''));
}

function isValidTimezone(value) {
  if (!value || String(value).length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: String(value) }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function toMinutes(value) {
  if (!isValidTime(value)) return -1;
  const [h, m] = String(value).split(':').map(Number);
  return h * 60 + m;
}

function timeAtLeast(nowTime, targetTime) {
  return toMinutes(nowTime) >= toMinutes(targetTime);
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function formatDateId(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
  }).format(d);
}

function formatTime(value) {
  return value ? String(value).slice(0, 5) : '—';
}

function localParts(now, timezone) {
  const tz = isValidTimezone(timezone) ? timezone : DEFAULT_TZ;
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  });
  const parts = {};
  for (const part of fmt.formatToParts(now)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  const hour = parts.hour === '24' ? '00' : parts.hour;
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(now);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${hour}:${parts.minute}`,
    weekday,
    weekdayId: WEEKDAY_ID[weekday] || new Intl.DateTimeFormat('id-ID', { timeZone: tz, weekday: 'long' }).format(now)
  };
}

/* ============================================================
 * TELEGRAM API
 * ============================================================ */
async function apiCall(method, payload = {}, options = {}) {
  const token = getToken();
  if (!token) throw new Error('Telegram bot token belum dikonfigurasi.');

  const timeoutMs = options.timeoutMs || 15000;
  let res;
  try {
    res = await fetch(`${API_BASE}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    throw new Error(`Tidak dapat menghubungi Telegram: ${err.message}`);
  }

  let data;
  try { data = await res.json(); }
  catch { throw new Error(`Telegram API ${method} mengembalikan respons tidak valid.`); }

  if (!res.ok || !data?.ok) {
    const message = data?.description || `HTTP ${res.status}`;
    const error = new Error(`Telegram API: ${message}`);
    error.status = res.status;
    error.telegram = data;
    throw error;
  }
  return data.result;
}

async function ensureBotInfo() {
  if (!isConfigured()) return null;
  if (botInfo) return botInfo;
  try {
    botInfo = await apiCall('getMe', {}, { timeoutMs: 10000 });
    return botInfo;
  } catch (err) {
    console.error('[Telegram] Gagal mengambil info bot:', err.message);
    return null;
  }
}

async function sendMessage(chatId, text, extra = {}) {
  const safeText = String(text ?? '').slice(0, 4096);
  return apiCall('sendMessage', {
    chat_id: chatId,
    text: safeText,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...extra
  });
}

async function sendTestMessage(userId) {
  const link = getLink(userId);
  if (!link?.telegram_chat_id) throw new Error('Akun Telegram belum terhubung.');
  await sendMessage(link.telegram_chat_id, [
    '✅ <b>Tes pengingat Gradify</b>',
    '',
    'Jika Anda menerima pesan ini, koneksi Telegram sudah berfungsi.',
    'Pengingat agenda, deadline, ujian, dan presensi akan dikirim sesuai preferensi Anda.'
  ].join('\n'));
  return true;
}

/* ============================================================
 * LINKING
 * ============================================================ */
function generateLinkCode() {
  let code = '';
  for (let i = 0; i < 8; i++) code += LINK_ALPHABET[crypto.randomInt(0, LINK_ALPHABET.length)];
  return code;
}

function getLink(userId) {
  return db.prepare('SELECT * FROM telegram_links WHERE user_id = ?').get(userId) || null;
}

function getLinkByTelegram(telegramUserId) {
  return db.prepare(`
    SELECT l.*, u.full_name
    FROM telegram_links l
    JOIN users u ON u.id = l.user_id
    WHERE l.telegram_user_id = ?
  `).get(String(telegramUserId)) || null;
}

function createLinkCode(userId) {
  if (!isConfigured()) throw new Error('Fitur Telegram belum dikonfigurasi oleh administrator.');
  if (!isFeatureEnabled()) throw new Error('Fitur pengingat Telegram sedang dinonaktifkan oleh administrator.');

  const existing = getLink(userId);
  if (existing?.telegram_user_id) throw new Error('Akun Telegram sudah terhubung. Putuskan terlebih dahulu jika ingin mengganti.');

  const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MS)
    .toISOString().slice(0, 19).replace('T', ' ');

  const upsert = db.prepare(`
    INSERT INTO telegram_links (user_id, link_code, link_code_expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      link_code = excluded.link_code,
      link_code_expires_at = excluded.link_code_expires_at,
      updated_at = datetime('now')
  `);

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateLinkCode();
    try {
      upsert.run(userId, code, expiresAt);
      return {
        code,
        expires_at: expiresAt,
        bot_username: getBotUsername(),
        deep_link: botDeepLink(code)
      };
    } catch (err) {
      // Sangat jarang: tabrakan kode dengan pengguna lain. Coba kode baru.
      if (!String(err.message).includes('UNIQUE')) throw err;
    }
  }
  throw new Error('Gagal membuat kode tautan. Silakan coba lagi.');
}

function consumeLinkCode(code, telegramUser = {}) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{8}$/.test(normalized)) {
    return { ok: false, error: 'Kode tautan tidak valid.' };
  }

  const link = db.prepare(`
    SELECT * FROM telegram_links
    WHERE link_code = ? AND link_code_expires_at > datetime('now')
  `).get(normalized);

  if (!link) {
    return { ok: false, error: 'Kode tautan tidak ditemukan atau sudah kedaluwarsa. Buat kode baru dari halaman Profil.' };
  }

  const telegramUserId = String(telegramUser.id || '');
  if (!telegramUserId) return { ok: false, error: 'Identitas Telegram tidak valid.' };

  const conflict = db.prepare(`
    SELECT user_id FROM telegram_links
    WHERE telegram_user_id = ? AND user_id != ?
  `).get(telegramUserId, link.user_id);
  if (conflict) {
    return { ok: false, error: 'Akun Telegram ini sudah terhubung ke akun Gradify lain.' };
  }

  const chatId = String(telegramUser.chatId || telegramUserId);
  try {
    db.prepare(`
      UPDATE telegram_links SET
        telegram_user_id = ?,
        telegram_username = ?,
        telegram_chat_id = ?,
        linked_at = datetime('now'),
        link_code = NULL,
        link_code_expires_at = NULL,
        last_seen_at = datetime('now'),
        updated_at = datetime('now')
      WHERE user_id = ?
    `).run(telegramUserId, telegramUser.username || null, chatId, link.user_id);
  } catch (err) {
    // Race condition: akun Telegram keburu dipakai pengguna lain.
    if (String(err.message).includes('UNIQUE')) {
      return { ok: false, error: 'Akun Telegram ini sudah terhubung ke akun Gradify lain.' };
    }
    throw err;
  }

  return { ok: true, userId: link.user_id };
}

function unlink(userId) {
  return db.prepare('DELETE FROM telegram_links WHERE user_id = ?').run(userId).changes > 0;
}

function unlinkByTelegram(telegramUserId) {
  return db.prepare('DELETE FROM telegram_links WHERE telegram_user_id = ?')
    .run(String(telegramUserId)).changes > 0;
}

function updatePreferences(userId, patch = {}) {
  const link = getLink(userId);
  if (!link?.telegram_user_id) throw new Error('Hubungkan akun Telegram terlebih dahulu.');

  const updates = [];
  const values = [];

  for (const key of ['daily_agenda', 'deadline_alerts', 'exam_alerts', 'attendance_alerts']) {
    if (key in patch) {
      updates.push(`${key} = ?`);
      values.push(patch[key] ? 1 : 0);
    }
  }

  if ('daily_time' in patch) {
    const value = String(patch.daily_time || '');
    if (!isValidTime(value)) throw new Error('Format jam agenda harus HH:MM (contoh 07:00).');
    updates.push('daily_time = ?');
    values.push(value);
  }

  if ('timezone' in patch) {
    const value = String(patch.timezone || '');
    if (!isValidTimezone(value)) throw new Error('Zona waktu tidak valid.');
    updates.push('timezone = ?');
    values.push(value);
  }

  if (!updates.length) return getLink(userId);

  updates.push("updated_at = datetime('now')");
  db.prepare(`UPDATE telegram_links SET ${updates.join(', ')} WHERE user_id = ?`)
    .run(...values, userId);
  return getLink(userId);
}

function getStatus(userId) {
  const link = getLink(userId);
  const pending = link?.link_code && link?.link_code_expires_at
    ? new Date(`${String(link.link_code_expires_at).replace(' ', 'T')}Z`) > new Date()
    : false;

  return {
    configured: isConfigured(),
    enabled: isFeatureEnabled(),
    bot_username: getBotUsername(),
    linked: Boolean(link?.telegram_user_id),
    telegram_username: link?.telegram_username || null,
    linked_at: link?.linked_at || null,
    preferences: {
      daily_agenda: link ? Boolean(link.daily_agenda) : true,
      deadline_alerts: link ? Boolean(link.deadline_alerts) : true,
      exam_alerts: link ? Boolean(link.exam_alerts) : true,
      attendance_alerts: link ? Boolean(link.attendance_alerts) : true,
      daily_time: isValidTime(link?.daily_time) ? link.daily_time : DEFAULT_DAILY_TIME,
      timezone: isValidTimezone(link?.timezone) ? link.timezone : DEFAULT_TZ
    },
    pending_code: pending
      ? { code: link.link_code, expires_at: link.link_code_expires_at, deep_link: botDeepLink(link.link_code) }
      : null
  };
}

/* ============================================================
 * REMINDER MESSAGES
 * ============================================================ */
function activeSemesterId(userId) {
  const active = db.prepare(`
    SELECT id FROM semesters WHERE user_id = ? AND is_active = 1
    ORDER BY semester_number DESC LIMIT 1
  `).get(userId);
  if (active) return active.id;
  const latest = db.prepare(`
    SELECT id FROM semesters WHERE user_id = ?
    ORDER BY semester_number DESC LIMIT 1
  `).get(userId);
  return latest?.id || null;
}

function dailyAgendaMessage(userId, localDate, weekdayId) {
  if (!weekdayId) {
    try {
      const en = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' })
        .format(new Date(`${localDate}T12:00:00Z`));
      weekdayId = WEEKDAY_ID[en] || 'Senin';
    } catch {
      weekdayId = 'Senin';
    }
  }

  const semesterId = activeSemesterId(userId);
  const courses = semesterId
    ? db.prepare(`
        SELECT course_name, course_code, start_time, end_time, room
        FROM courses
        WHERE user_id = ? AND semester_id = ? AND day = ?
        ORDER BY start_time
        LIMIT 12
      `).all(userId, semesterId, weekdayId)
    : [];

  const tasks = db.prepare(`
    SELECT t.title, t.priority, t.type, c.course_name
    FROM tasks t LEFT JOIN courses c ON c.id = t.course_id
    WHERE t.user_id = ? AND t.status != 'done' AND substr(t.due_date, 1, 10) = ?
    ORDER BY t.priority DESC, t.title
    LIMIT 10
  `).all(userId, localDate);

  const exams = db.prepare(`
    SELECT e.type, e.start_time, e.room, c.course_name
    FROM exams e LEFT JOIN courses c ON c.id = e.course_id
    WHERE e.user_id = ? AND substr(e.exam_date, 1, 10) = ?
    ORDER BY e.start_time
    LIMIT 5
  `).all(userId, localDate);

  const lines = [
    '📅 <b>Agenda Hari Ini</b>',
    `<i>${escapeHtml(formatDateId(localDate))}</i>`
  ];

  if (courses.length) {
    lines.push('', '📚 <b>Jadwal Kuliah</b>');
    for (const c of courses) {
      const time = c.start_time
        ? `${formatTime(c.start_time)}${c.end_time ? `–${formatTime(c.end_time)}` : ''}`
        : 'Waktu belum diisi';
      lines.push(`• ${escapeHtml(time)} — <b>${escapeHtml(clip(c.course_name))}</b>${c.room ? ` (${escapeHtml(clip(c.room, 60))})` : ''}`);
    }
  }

  if (tasks.length) {
    lines.push('', '📝 <b>Tugas Hari Ini</b>');
    for (const t of tasks) {
      lines.push(`• <b>${escapeHtml(clip(t.title))}</b>${t.course_name ? ` — ${escapeHtml(clip(t.course_name))}` : ''}${t.priority ? ` [${escapeHtml(t.priority)}]` : ''}`);
    }
  }

  if (exams.length) {
    lines.push('', '🧪 <b>Ujian Hari Ini</b>');
    for (const e of exams) {
      lines.push(`• <b>${escapeHtml(e.type)}</b>${e.course_name ? ` — ${escapeHtml(clip(e.course_name))}` : ''}${e.start_time ? `, ${escapeHtml(formatTime(e.start_time))}` : ''}${e.room ? ` (${escapeHtml(clip(e.room, 60))})` : ''}`);
    }
  }

  if (!courses.length && !tasks.length && !exams.length) {
    lines.push('', 'Tidak ada jadwal kuliah, tugas, atau ujian hari ini. Waktu yang tepat untuk istirahat atau belajar mandiri. 🌿');
  } else {
    lines.push('', 'Semangat! 🎓');
  }

  return lines.join('\n');
}

function deadlineMessage(userId, localDate) {
  const endDate = addDays(localDate, 3);
  const select = `
    SELECT t.title, t.priority, t.due_date, c.course_name
    FROM tasks t LEFT JOIN courses c ON c.id = t.course_id
    WHERE t.user_id = ? AND t.status != 'done'
  `;
  // Tugas terlambat ditampilkan paling dekat tenggat, lalu tugas 3 hari ke depan.
  const overdue = db.prepare(`${select}
    AND substr(t.due_date, 1, 10) < ?
    ORDER BY substr(t.due_date, 1, 10) DESC, t.priority DESC
    LIMIT 5
  `).all(userId, localDate);
  const upcoming = db.prepare(`${select}
    AND substr(t.due_date, 1, 10) BETWEEN ? AND ?
    ORDER BY substr(t.due_date, 1, 10), t.priority DESC
    LIMIT 10
  `).all(userId, localDate, endDate);
  const tasks = [...overdue, ...upcoming];

  if (!tasks.length) return null;

  const lines = ['⏰ <b>Pengingat Deadline</b>', '<i>Tugas dalam 3 hari ke depan (termasuk yang terlambat)</i>', ''];
  for (const t of tasks) {
    const due = String(t.due_date || '').slice(0, 10);
    const label = due < localDate
      ? '⚠️ TERLAMBAT'
      : due === localDate
        ? '⏰ HARI INI'
        : `📅 ${escapeHtml(formatDateId(due))}`;
    lines.push(`• <b>${escapeHtml(clip(t.title))}</b>${t.course_name ? ` — ${escapeHtml(clip(t.course_name))}` : ''}\n  ${label}${t.priority ? ` · prioritas ${escapeHtml(t.priority)}` : ''}`);
  }
  return lines.join('\n');
}

function examMessage(userId, localDate) {
  const endDate = addDays(localDate, 3);
  const exams = db.prepare(`
    SELECT e.type, e.exam_date, e.start_time, e.end_time, e.room, c.course_name
    FROM exams e LEFT JOIN courses c ON c.id = e.course_id
    WHERE e.user_id = ? AND substr(e.exam_date, 1, 10) BETWEEN ? AND ?
    ORDER BY substr(e.exam_date, 1, 10), e.start_time
    LIMIT 15
  `).all(userId, localDate, endDate);

  if (!exams.length) return null;

  const lines = ['🧪 <b>Pengingat Ujian</b>', '<i>Jadwal ujian dalam 3 hari ke depan</i>', ''];
  for (const e of exams) {
    const date = String(e.exam_date || '').slice(0, 10);
    const time = e.start_time
      ? `${formatTime(e.start_time)}${e.end_time ? `–${formatTime(e.end_time)}` : ''}`
      : 'waktu belum diisi';
    lines.push(`• <b>${escapeHtml(e.type)}</b> — ${escapeHtml(clip(e.course_name || 'Mata kuliah'))}\n  ${escapeHtml(formatDateId(date))} · ${escapeHtml(time)}${e.room ? ` · ${escapeHtml(clip(e.room, 60))}` : ''}`);
  }
  return lines.join('\n');
}

function attendanceMessage(userId) {
  const semesterId = activeSemesterId(userId);
  if (!semesterId) return null;

  const courses = db.prepare(`
    SELECT id, course_name, course_code
    FROM courses WHERE user_id = ? AND semester_id = ?
    ORDER BY course_name
  `).all(userId, semesterId);

  const warnings = [];
  for (const course of courses) {
    const rows = db.prepare(`
      SELECT status, COUNT(*) AS total
      FROM attendance WHERE user_id = ? AND course_id = ?
      GROUP BY status
    `).all(userId, course.id);

    const total = rows.reduce((sum, row) => sum + Number(row.total || 0), 0);
    if (total < 3) continue;

    const present = Number(rows.find(row => row.status === 'hadir')?.total || 0);
    const percentage = Math.round((present / total) * 1000) / 10;
    if (percentage < 75) {
      warnings.push({ ...course, total, present, percentage });
    }
  }

  if (!warnings.length) return null;

  const lines = ['📋 <b>Peringatan Presensi</b>', '<i>Kehadiran di bawah 75%</i>', ''];
  for (const course of warnings.slice(0, 10)) {
    lines.push(`• <b>${escapeHtml(clip(course.course_name))}</b>\n  ${course.present}/${course.total} pertemuan hadir (${course.percentage}%)`);
  }
  if (warnings.length > 10) {
    lines.push('', `…dan ${warnings.length - 10} mata kuliah lainnya.`);
  }
  lines.push('', 'Segera koordinasikan dengan dosen atau wali akademik jika berhalangan. 🙏');
  return lines.join('\n');
}

function buildReminder(kind, userId, localDate, weekdayId) {
  if (kind === 'daily') return dailyAgendaMessage(userId, localDate, weekdayId);
  if (kind === 'deadline') return deadlineMessage(userId, localDate);
  if (kind === 'exam') return examMessage(userId, localDate);
  if (kind === 'attendance') return attendanceMessage(userId);
  return null;
}

/* ============================================================
 * REMINDER SCHEDULER
 * ============================================================ */
function hasReminderLog(userId, kind, refKey, sentDate) {
  return Boolean(db.prepare(`
    SELECT 1 FROM telegram_reminder_log
    WHERE user_id = ? AND kind = ? AND ref_key = ? AND sent_date = ?
  `).get(userId, kind, refKey, sentDate));
}

function logReminder(userId, kind, refKey, sentDate) {
  db.prepare(`
    INSERT OR IGNORE INTO telegram_reminder_log (user_id, kind, ref_key, sent_date)
    VALUES (?, ?, ?, ?)
  `).run(userId, kind, refKey, sentDate);
}

async function runReminderTick({ now = new Date(), send = sendMessage, force = false } = {}) {
  if (!isFeatureEnabled()) return { sent: 0, skipped: 0, errors: 0, disabled: true };

  const links = db.prepare(`
    SELECT * FROM telegram_links
    WHERE telegram_user_id IS NOT NULL AND telegram_chat_id IS NOT NULL
  `).all();

  let sent = 0;
  let skipped = 0;
  let errors = 0;

  for (const link of links) {
    const timezone = isValidTimezone(link.timezone) ? link.timezone : DEFAULT_TZ;
    const parts = localParts(now, timezone);
    const dailyTime = isValidTime(link.daily_time) ? link.daily_time : DEFAULT_DAILY_TIME;

    const due = [];
    if (link.daily_agenda && (force || timeAtLeast(parts.time, dailyTime))) due.push('daily');
    if (link.deadline_alerts && (force || timeAtLeast(parts.time, DEADLINE_TIME))) due.push('deadline');
    if (link.exam_alerts && (force || timeAtLeast(parts.time, EXAM_TIME))) due.push('exam');
    if (link.attendance_alerts && (force || (parts.weekday === 'Monday' && timeAtLeast(parts.time, ATTENDANCE_TIME)))) {
      due.push('attendance');
    }

    for (const kind of due) {
      if (hasReminderLog(link.user_id, kind, kind, parts.date)) {
        skipped++;
        continue;
      }

      const message = buildReminder(kind, link.user_id, parts.date, parts.weekdayId);
      if (!message) {
        skipped++;
        continue;
      }

      try {
        await send(link.telegram_chat_id, message);
        logReminder(link.user_id, kind, kind, parts.date);
        sent++;
      } catch (err) {
        errors++;
        console.error(`[Telegram] Gagal mengirim ${kind} ke user ${link.user_id}:`, err.message);
      }
    }
  }

  return { sent, skipped, errors, disabled: false };
}

function startReminderScheduler() {
  if (!isConfigured()) return null;
  if (scheduler) return scheduler;

  scheduler = setInterval(() => {
    runReminderTick().catch(err => console.error('[Telegram] Tick error:', err.message));
  }, TICK_MS);
  scheduler.unref?.();

  firstTickTimer = setTimeout(() => {
    runReminderTick().catch(err => console.error('[Telegram] First tick error:', err.message));
  }, 10000);
  firstTickTimer.unref?.();

  return scheduler;
}

function stopReminderScheduler() {
  if (scheduler) clearInterval(scheduler);
  if (firstTickTimer) clearTimeout(firstTickTimer);
  scheduler = null;
  firstTickTimer = null;
}

/* ============================================================
 * BOT COMMANDS
 * ============================================================ */
function helpMessage() {
  return [
    '🤖 <b>Gradify Reminder Bot</b>',
    '',
    'Perintah yang tersedia:',
    '/hariini — agenda kuliah, tugas & ujian hari ini',
    '/deadline — deadline tugas 3 hari ke depan',
    '/ujian — jadwal ujian 3 hari ke depan',
    '/presensi — peringatan kehadiran di bawah 75%',
    '/status — status akun & preferensi',
    '/stop — putuskan akun Telegram',
    '/bantuan — tampilkan bantuan ini',
    '',
    'Hubungkan akun dari halaman <b>Profil</b> di Gradify, lalu kirim:',
    '<code>/start KODE</code>'
  ].join('\n');
}

function notLinkedMessage() {
  return [
    '🔗 <b>Akun Telegram belum terhubung.</b>',
    '',
    'Buka halaman <b>Profil</b> di Gradify, klik <b>Hubungkan Telegram</b>, lalu kirim kode yang muncul ke bot ini dengan format:',
    '<code>/start KODE</code>'
  ].join('\n');
}

function statusMessage(link) {
  const dailyTime = isValidTime(link.daily_time) ? link.daily_time : DEFAULT_DAILY_TIME;
  const timezone = isValidTimezone(link.timezone) ? link.timezone : DEFAULT_TZ;
  return [
    '👤 <b>Status Telegram Gradify</b>',
    '',
    `Akun: @${escapeHtml(link.telegram_username || '—')}`,
    `Agenda harian: ${link.daily_agenda ? '✅' : '❌'} (${escapeHtml(dailyTime)})`,
    `Deadline: ${link.deadline_alerts ? '✅' : '❌'}`,
    `Ujian: ${link.exam_alerts ? '✅' : '❌'}`,
    `Presensi: ${link.attendance_alerts ? '✅' : '❌'}`,
    `Zona waktu: ${escapeHtml(timezone)}`,
    '',
    'Ubah preferensi di halaman Profil Gradify.'
  ].join('\n');
}

async function processUpdate(update, { send = sendMessage, now = new Date() } = {}) {
  const message = update?.message;
  if (!message?.text) return { ignored: true, reason: 'no-text' };

  const chat = message.chat || {};
  if (chat.type !== 'private') return { ignored: true, reason: 'not-private' };

  const telegramUserId = String(message.from?.id || chat.id || '');
  const chatId = String(chat.id || telegramUserId);
  if (!telegramUserId || !chatId) return { ignored: true, reason: 'no-chat' };

  const text = String(message.text).trim();
  if (!text.startsWith('/')) return { ignored: true, reason: 'not-command' };

  const [rawCommand, ...args] = text.split(/\s+/);
  const command = rawCommand.toLowerCase().replace(/@.*$/, '');

  const reply = (body) => send(chatId, body);
  const link = getLinkByTelegram(telegramUserId);

  if (link) {
    db.prepare("UPDATE telegram_links SET last_seen_at = datetime('now') WHERE telegram_user_id = ?")
      .run(telegramUserId);
  }

  if (command === '/stop') {
    const removed = unlinkByTelegram(telegramUserId);
    await reply(removed
      ? '🔌 Akun Telegram berhasil diputuskan dari Gradify. Anda tidak akan menerima pengingat lagi.'
      : 'ℹ️ Akun Telegram ini belum terhubung ke Gradify.');
    return { command, replied: true, chatId };
  }

  if (!isFeatureEnabled()) {
    await reply('⏸️ Fitur pengingat Telegram sedang dinonaktifkan oleh administrator.');
    return { command, replied: true, chatId, disabled: true };
  }

  if (command === '/start') {
    const code = args[0];
    if (!code) {
      await reply(helpMessage());
      return { command, replied: true, chatId };
    }

    const result = consumeLinkCode(code, {
      id: telegramUserId,
      username: message.from?.username || null,
      chatId
    });

    if (!result.ok) {
      await reply(`❌ ${escapeHtml(result.error)}`);
      return { command, replied: true, chatId, linked: false };
    }

    const linked = getLinkByTelegram(telegramUserId);
    await reply([
      '✅ <b>Akun Telegram berhasil terhubung!</b>',
      '',
      `Halo${linked?.full_name ? `, <b>${escapeHtml(linked.full_name)}</b>` : ''}! 👋`,
      'Anda akan menerima pengingat agenda, deadline, ujian, dan presensi sesuai preferensi.',
      '',
      'Ketik /bantuan untuk melihat daftar perintah.'
    ].join('\n'));
    return { command, replied: true, chatId, linked: true };
  }

  if (command === '/bantuan' || command === '/help') {
    await reply(helpMessage());
    return { command, replied: true, chatId };
  }

  if (!link) {
    await reply(notLinkedMessage());
    return { command, replied: true, chatId, linked: false };
  }

  const timezone = isValidTimezone(link.timezone) ? link.timezone : DEFAULT_TZ;
  const parts = localParts(now, timezone);

  if (command === '/status') {
    await reply(statusMessage(link));
    return { command, replied: true, chatId };
  }

  if (command === '/hariini') {
    await reply(dailyAgendaMessage(link.user_id, parts.date, parts.weekdayId));
    return { command, replied: true, chatId };
  }

  if (command === '/deadline') {
    await reply(deadlineMessage(link.user_id, parts.date) || '🎉 Tidak ada deadline tugas dalam 3 hari ke depan.');
    return { command, replied: true, chatId };
  }

  if (command === '/ujian') {
    await reply(examMessage(link.user_id, parts.date) || '🎉 Tidak ada ujian dalam 3 hari ke depan.');
    return { command, replied: true, chatId };
  }

  if (command === '/presensi') {
    await reply(attendanceMessage(link.user_id) || '👍 Presensi semua mata kuliah aman (≥75%).');
    return { command, replied: true, chatId };
  }

  await reply('❓ Perintah tidak dikenal.\n\n' + helpMessage());
  return { command, replied: true, chatId, unknown: true };
}

/* ============================================================
 * LONG POLLING
 * ============================================================ */
async function startPolling() {
  if (!isConfigured()) return null;
  if (String(process.env.TELEGRAM_POLLING || '1') === '0') return null;
  if (pollingPromise) return pollingPromise;

  polling = true;
  pollingPromise = (async () => {
    await ensureBotInfo();
    while (polling) {
      try {
        const updates = await apiCall('getUpdates', {
          offset: updateOffset,
          timeout: 30,
          allowed_updates: ['message']
        }, { timeoutMs: 40000 });

        for (const update of updates || []) {
          if (typeof update.update_id === 'number') {
            updateOffset = Math.max(updateOffset, update.update_id + 1);
          }
          try {
            await processUpdate(update);
          } catch (err) {
            console.error('[Telegram] Gagal memproses update:', err.message);
          }
        }
      } catch (err) {
        if (!polling) break;
        console.error('[Telegram] Polling error:', err.message);
        await sleep(5000);
      }
    }
  })().finally(() => {
    polling = false;
    pollingPromise = null;
  });

  return pollingPromise;
}

function stopPolling() {
  polling = false;
}

function startTelegram() {
  if (!isConfigured()) {
    console.log('[Telegram] TELEGRAM_BOT_TOKEN belum diatur; fitur pengingat Telegram nonaktif.');
    return { polling: null, scheduler: null };
  }

  const timer = startReminderScheduler();
  const pollingEnabled = String(process.env.TELEGRAM_POLLING || '1') !== '0';
  const poll = startPolling().catch(err => {
    console.error('[Telegram] Polling fatal:', err.message);
  });
  console.log(pollingEnabled
    ? '[Telegram] Bot pengingat aktif (long polling).'
    : '[Telegram] Pengingat aktif; polling dimatikan (TELEGRAM_POLLING=0).');
  return { polling: poll, scheduler: timer };
}

function stopTelegram() {
  stopPolling();
  stopReminderScheduler();
}

module.exports = {
  // config
  isConfigured,
  isFeatureEnabled,
  getBotUsername,
  botDeepLink,
  // linking
  createLinkCode,
  consumeLinkCode,
  getLink,
  getLinkByTelegram,
  unlink,
  unlinkByTelegram,
  updatePreferences,
  getStatus,
  // messages
  escapeHtml,
  dailyAgendaMessage,
  deadlineMessage,
  examMessage,
  attendanceMessage,
  buildReminder,
  // reminders
  runReminderTick,
  startReminderScheduler,
  stopReminderScheduler,
  // bot
  processUpdate,
  startPolling,
  stopPolling,
  startTelegram,
  stopTelegram,
  sendMessage,
  sendTestMessage,
  // exposed for tests
  localParts,
  formatDateId,
  isValidTime,
  isValidTimezone
};
