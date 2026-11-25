/**
 * Integration tests for Telegram reminder bot.
 *
 * Tidak ada panggilan ke Telegram asli:
 * - TELEGRAM_POLLING=0
 * - TELEGRAM_API_BASE diarahkan ke port lokal yang tidak aktif
 * - runReminderTick/processUpdate memakai fungsi `send` palsu
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gradify-telegram-test-'));
process.env.GRADIFY_DB_PATH = path.join(TMP_DIR, 'gradify.db');
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_BOT_USERNAME = 'gradify_test_bot';
process.env.TELEGRAM_POLLING = '0';
process.env.TELEGRAM_API_BASE = 'http://127.0.0.1:9';
process.env.TELEGRAM_REMINDER_TZ = 'Asia/Jakarta';

const { router: authRouter } = require('../server/routes/auth');
const telegramRouter = require('../server/routes/telegram');
const { db } = require('../server/db');
const {
  isConfigured,
  isFeatureEnabled,
  createLinkCode,
  consumeLinkCode,
  getLink,
  getStatus,
  updatePreferences,
  unlink,
  dailyAgendaMessage,
  deadlineMessage,
  examMessage,
  attendanceMessage,
  runReminderTick,
  processUpdate
} = require('../server/utils/telegram');

const TEST_DATE = '2026-11-25';
const TEST_WEEKDAY_ID = new Intl.DateTimeFormat('id-ID', {
  weekday: 'long', timeZone: 'Asia/Jakarta'
}).format(new Date('2026-11-25T12:00:00+07:00'));

const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);
app.use('/api/telegram', telegramRouter);

let server;
let baseUrl;
let token;
let userId;
let courseId;

function authHeaders(forToken = token) {
  return { Authorization: `Bearer ${forToken}` };
}

async function apiFetch(url, options = {}, forToken = token) {
  const res = await fetch(`${baseUrl}${url}`, {
    ...options,
    headers: { ...authHeaders(forToken), ...(options.headers || {}) }
  });
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  return { res, data };
}

function json(url, method, body, forToken = token) {
  return apiFetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  }, forToken);
}

function createUser(email) {
  const info = db.prepare('INSERT INTO users (email, password_hash, salt, full_name) VALUES (?, ?, ?, ?)')
    .run(email, 'hash', 'salt', 'Mahasiswa Telegram');
  const id = Number(info.lastInsertRowid);
  const userToken = `tg-token-${id}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))")
    .run(userToken, id);
  return { id, token: userToken };
}

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  const user = createUser('telegram-student@gradify.local');
  userId = user.id;
  token = user.token;

  const sem = db.prepare(`
    INSERT INTO semesters (user_id, semester_number, academic_year, is_active)
    VALUES (?, 1, 'Ganjil 2026/2027', 1)
  `).run(userId);
  const semesterId = Number(sem.lastInsertRowid);

  const course = db.prepare(`
    INSERT INTO courses
      (user_id, semester_id, course_code, course_name, sks, day, start_time, end_time, room)
    VALUES (?, ?, 'TI101', 'Matematika Diskrit', 3, ?, '08:00', '09:40', 'R. 201')
  `).run(userId, semesterId, TEST_WEEKDAY_ID);
  courseId = Number(course.lastInsertRowid);

  db.prepare(`
    INSERT INTO tasks (user_id, course_id, title, type, priority, due_date)
    VALUES (?, ?, 'Latihan 5', 'tugas', 'tinggi', ?)
  `).run(userId, courseId, TEST_DATE);

  db.prepare(`
    INSERT INTO exams (user_id, course_id, type, exam_date, start_time, end_time, room)
    VALUES (?, ?, 'UTS', '2026-11-26', '10:00', '11:40', 'R. 201')
  `).run(userId, courseId);

  for (let i = 1; i <= 4; i++) {
    db.prepare(`
      INSERT INTO attendance (user_id, course_id, meeting_no, date, status)
      VALUES (?, ?, ?, ?, ?)
    `).run(userId, courseId, i, `2026-11-${String(i).padStart(2, '0')}`, i === 1 ? 'hadir' : 'alfa');
  }
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

test('status awal: terkonfigurasi, aktif, belum terhubung', async () => {
  const { res, data } = await apiFetch('/api/telegram/status');
  assert.equal(res.status, 200);
  assert.equal(data.telegram.configured, true);
  assert.equal(data.telegram.enabled, true);
  assert.equal(data.telegram.linked, false);
  assert.equal(data.telegram.bot_username, 'gradify_test_bot');
  assert.equal(data.telegram.preferences.daily_time, '07:00');
});

test('membuat kode tautan dan menghubungkan akun Telegram', async () => {
  const created = await json('/api/telegram/link', 'POST', {});
  assert.equal(created.res.status, 200);
  assert.match(created.data.code, /^[A-Z0-9]{8}$/);
  assert.ok(created.data.deep_link.includes('https://t.me/gradify_test_bot?start='));

  const pending = await apiFetch('/api/telegram/status');
  assert.equal(pending.data.telegram.linked, false);
  assert.equal(pending.data.telegram.pending_code.code, created.data.code);

  const consumed = consumeLinkCode(created.data.code, {
    id: 'tg-user-1',
    username: 'student_tg',
    chatId: 'tg-user-1'
  });
  assert.equal(consumed.ok, true);

  const linked = await apiFetch('/api/telegram/status');
  assert.equal(linked.data.telegram.linked, true);
  assert.equal(linked.data.telegram.telegram_username, 'student_tg');
  assert.equal(linked.data.telegram.pending_code, null);

  // Tidak boleh membuat kode baru saat sudah terhubung.
  const again = await json('/api/telegram/link', 'POST', {});
  assert.equal(again.res.status, 400);
  assert.match(again.data.error, /sudah terhubung/i);
});

test('satu akun Telegram tidak bisa terhubung ke dua akun Gradify', async () => {
  const second = createUser('telegram-second@gradify.local');
  const created = await json('/api/telegram/link', 'POST', {}, second.token);
  assert.equal(created.res.status, 200);

  const consumed = consumeLinkCode(created.data.code, {
    id: 'tg-user-1',
    username: 'student_tg',
    chatId: 'tg-user-1'
  });
  assert.equal(consumed.ok, false);
  assert.match(consumed.error, /sudah terhubung/i);

  unlink(second.id);
});

test('preferensi dapat diubah dan divalidasi', async () => {
  const updated = await json('/api/telegram/preferences', 'PUT', {
    daily_agenda: false,
    deadline_alerts: true,
    exam_alerts: false,
    attendance_alerts: true,
    daily_time: '06:30',
    timezone: 'Asia/Makassar'
  });
  assert.equal(updated.res.status, 200);
  assert.equal(updated.data.preferences.daily_agenda, false);
  assert.equal(updated.data.preferences.exam_alerts, false);
  assert.equal(updated.data.preferences.daily_time, '06:30');
  assert.equal(updated.data.preferences.timezone, 'Asia/Makassar');

  const badTime = await json('/api/telegram/preferences', 'PUT', { daily_time: '25:99' });
  assert.equal(badTime.res.status, 400);
  assert.match(badTime.data.error, /HH:MM/i);

  const badTz = await json('/api/telegram/preferences', 'PUT', { timezone: 'Bukan/Zona' });
  assert.equal(badTz.res.status, 400);
  assert.match(badTz.data.error, /Zona waktu/i);
});

test('message builder menghasilkan agenda, deadline, ujian, dan presensi', () => {
  const daily = dailyAgendaMessage(userId, TEST_DATE, TEST_WEEKDAY_ID);
  assert.match(daily, /Agenda Hari Ini/);
  assert.match(daily, /Matematika Diskrit/);
  assert.match(daily, /Latihan 5/);

  const deadline = deadlineMessage(userId, TEST_DATE);
  assert.ok(deadline);
  assert.match(deadline, /Latihan 5/);

  const exam = examMessage(userId, TEST_DATE);
  assert.ok(exam);
  assert.match(exam, /UTS/);
  assert.match(exam, /Matematika Diskrit/);

  const attendance = attendanceMessage(userId);
  assert.ok(attendance);
  assert.match(attendance, /25%/);
});

test('reminder tick mengirim sekali dan tidak duplikat di hari yang sama', async () => {
  updatePreferences(userId, {
    daily_agenda: true,
    deadline_alerts: false,
    exam_alerts: false,
    attendance_alerts: false,
    daily_time: '00:00',
    timezone: 'Asia/Jakarta'
  });

  const sent = [];
  const now = new Date('2026-11-25T00:05:00+07:00');
  const send = async (chatId, text) => { sent.push({ chatId, text }); };

  const first = await runReminderTick({ now, send });
  assert.equal(first.disabled, false);
  assert.equal(first.sent, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, 'tg-user-1');
  assert.match(sent[0].text, /Agenda Hari Ini/);

  const second = await runReminderTick({ now, send });
  assert.equal(second.sent, 0);
  assert.equal(sent.length, 1, 'pengingat yang sama tidak boleh dikirim dua kali');

  const log = db.prepare('SELECT * FROM telegram_reminder_log WHERE user_id = ? AND kind = ?')
    .get(userId, 'daily');
  assert.ok(log);
  assert.equal(log.sent_date, TEST_DATE);
});

test('perintah bot /hariini, /deadline, /ujian, /presensi, /status, /bantuan', async () => {
  const replies = [];
  const send = async (chatId, text) => { replies.push({ chatId, text }); };
  const now = new Date('2026-11-25T12:00:00+07:00');
  const update = (text, chatType = 'private') => ({
    update_id: 1,
    message: {
      chat: { id: 'tg-user-1', type: chatType },
      from: { id: 'tg-user-1', username: 'student_tg' },
      text
    }
  });

  await processUpdate(update('/hariini'), { send, now });
  assert.match(replies.at(-1).text, /Matematika Diskrit/);

  await processUpdate(update('/deadline'), { send, now });
  assert.match(replies.at(-1).text, /Latihan 5/);

  await processUpdate(update('/ujian'), { send, now });
  assert.match(replies.at(-1).text, /UTS/);

  await processUpdate(update('/presensi'), { send, now });
  assert.match(replies.at(-1).text, /25%/);

  await processUpdate(update('/status'), { send, now });
  assert.match(replies.at(-1).text, /Agenda harian/);

  await processUpdate(update('/bantuan'), { send, now });
  assert.match(replies.at(-1).text, /\/hariini/);

  await processUpdate(update('/tidak-ada'), { send, now });
  assert.match(replies.at(-1).text, /tidak dikenal/i);
});

test('bot mengabaikan chat grup dan pesan bukan perintah', async () => {
  const replies = [];
  const send = async (chatId, text) => { replies.push({ chatId, text }); };

  const group = await processUpdate({
    message: {
      chat: { id: 'group-1', type: 'group' },
      from: { id: 'tg-user-1' },
      text: '/hariini'
    }
  }, { send });
  assert.equal(group.ignored, true);
  assert.equal(replies.length, 0);

  const plain = await processUpdate({
    message: {
      chat: { id: 'tg-user-1', type: 'private' },
      from: { id: 'tg-user-1' },
      text: 'halo'
    }
  }, { send });
  assert.equal(plain.ignored, true);
  assert.equal(replies.length, 0);
});

test('/stop memutuskan akun dan /start KODE menghubungkan kembali', async () => {
  const replies = [];
  const send = async (chatId, text) => { replies.push({ chatId, text }); };
  const update = (text) => ({
    message: {
      chat: { id: 'tg-user-1', type: 'private' },
      from: { id: 'tg-user-1', username: 'student_tg' },
      text
    }
  });

  await processUpdate(update('/stop'), { send });
  assert.equal(getLink(userId), null);
  assert.match(replies.at(-1).text, /diputuskan/i);

  await processUpdate(update('/status'), { send });
  assert.match(replies.at(-1).text, /belum terhubung/i);

  const code = createLinkCode(userId).code;
  await processUpdate(update(`/start ${code}`), { send });
  assert.match(replies.at(-1).text, /berhasil terhubung/i);
  assert.equal(getLink(userId).telegram_user_id, 'tg-user-1');

  await processUpdate(update('/start KODE-SALAH'), { send });
  assert.match(replies.at(-1).text, /tidak valid/i);
});

test('fitur dapat dinonaktifkan dan token tidak dikonfigurasi', async () => {
  db.prepare("UPDATE app_settings SET value = '0' WHERE key = 'telegram_enabled'").run();
  assert.equal(isFeatureEnabled(), false);

  const sent = [];
  const disabled = await runReminderTick({
    now: new Date('2026-11-26T00:05:00+07:00'),
    send: async (chatId, text) => { sent.push({ chatId, text }); }
  });
  assert.equal(disabled.disabled, true);
  assert.equal(sent.length, 0);

  const link = await json('/api/telegram/link', 'POST', {});
  assert.equal(link.res.status, 403);

  db.prepare("UPDATE app_settings SET value = '1' WHERE key = 'telegram_enabled'").run();

  delete process.env.TELEGRAM_BOT_TOKEN;
  assert.equal(isConfigured(), false);
  assert.equal(getStatus(userId).configured, false);
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  assert.equal(isConfigured(), true);
});
