/**
 * Gradify Admin API — authentication, user management, settings, database backup/restore.
 * Mounted at /api/admin. All endpoints after the public setup/login block require an admin session.
 */
const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const multer = require('multer');
const { DatabaseSync } = require('node:sqlite');

const { db, DB_PATH, DEFAULT_APP_SETTINGS } = require('../db');
const {
  hashPassword, createSession, publicUser, requireAuth
} = require('./auth');
const {
  BOOLEAN_SETTINGS, getSettings, setSettings, ensureDefaultSettings
} = require('../utils/settings');
const { deleteOldAvatarFile } = require('../utils/avatarSecurity');
const { sendMessage, getLink } = require('../utils/telegram');
const {
  getCampusLogo, setCampusLogo, deleteCampusLogo
} = require('../utils/campusLogos');
const {
  getCampusTree, getAllFeatures, getProgramFeatures, setProgramFeatures,
  getFacultyFeatures, setFacultyFeatures, createCampus, updateCampus, deleteCampus,
  createFaculty, updateFaculty, deleteFaculty, createProgram, updateProgram, deleteProgram,
  setUserAcademic, seedPresets, migrateUserAcademicLinks
} = require('../utils/campusCatalog');
const { buildXiiArchive, readXiiArchive, restoreUploads } = require('../utils/xiiArchive');
const {
  isConfigured: isTelegramConfigured,
  getBotUsername: getTelegramBotUsername
} = require('../utils/telegram');

const router = express.Router();
const packageJson = require('../../package.json');

const DATA_TABLES = [
  'features',
  'campuses',
  'faculties',
  'programs',
  'users',
  'telegram_links',
  'telegram_reminder_log',
  'semesters',
  'class_groups',
  'rooms',
  'time_slots',
  'courses',
  'tasks',
  'notes',
  'dosen',
  'attendance',
  'materials',
  'exams',
  'calendar_events',
  'announcements',
  'krs',
  'class_schedules',
  'schedule_publish_log',
  'skripsi_milestones',
  'portfolio_items',
  'app_settings',
  'campus_logos',
  'program_features',
  'faculty_features'
];
const RESET_SEQUENCE_TABLES = [
  'users', 'semesters', 'courses', 'tasks', 'notes', 'dosen', 'attendance', 'materials',
  'exams', 'calendar_events', 'announcements', 'krs', 'telegram_reminder_log',
  'campuses', 'faculties', 'programs',
  'class_groups', 'rooms', 'time_slots', 'class_schedules', 'schedule_publish_log',
  'skripsi_milestones', 'portfolio_items', 'campus_logos'
];

const backupUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 1 }
});

/* Arsip .xii mencakup database + seluruh upload (foto, logo, lampiran),
 * sehingga batasnya lebih besar daripada backup JSON/SQLite. */
const xiiUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 250 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (/\.xii$/i.test(file.originalname || '')) cb(null, true);
    else cb(new Error('Format file harus .xii.'));
  }
});

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Format file tidak didukung. Gunakan PNG, JPG, WebP, atau SVG.'));
  }
});

/* ============================================================
 * HELPERS
 * ============================================================ */
function adminCount() {
  return db.prepare('SELECT COUNT(*) AS c FROM users WHERE is_admin = 1').get().c;
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user?.is_admin) return next();
    res.status(403).json({ error: 'Akses ditolak. Akun ini bukan administrator.' });
  });
}

function timestamp() {
  return new Date().toISOString().replace('T', '_').replace(/[:.]/g, '-').slice(0, 23);
}

function dbSize() {
  let total = 0;
  for (const file of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
    try { total += fs.statSync(file).size; } catch { /* not present */ }
  }
  return total;
}

function backupDir() {
  const dir = path.join(path.dirname(DB_PATH), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function vacuumInto(file) {
  try {
    db.prepare('VACUUM INTO ?').run(file);
  } catch {
    const escaped = file.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  }
}

function pruneSafetyBackups(max = 10) {
  const dir = backupDir();
  const files = fs.readdirSync(dir)
    .filter(f => /^gradify-pre-import-.*\.db$/.test(f))
    .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const item of files.slice(max)) {
    try { fs.rmSync(path.join(dir, item.f), { force: true }); } catch { /* ignore */ }
  }
}

function createSafetyBackup() {
  const suffix = crypto.randomBytes(2).toString('hex');
  const file = path.join(backupDir(), `gradify-pre-import-${timestamp()}-${suffix}.db`);
  vacuumInto(file);
  pruneSafetyBackups();
  return path.basename(file);
}

function listSafetyBackups() {
  const dir = backupDir();
  return fs.readdirSync(dir)
    .filter(f => /^gradify-pre-import-.*\.db$/.test(f))
    .map(f => {
      const stat = fs.statSync(path.join(dir, f));
      return { filename: f, size: stat.size, created_at: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

function tableColumns(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
}

function tableCounts() {
  const counts = {};
  for (const table of DATA_TABLES) {
    counts[table] = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
  }
  return counts;
}

function parseJsonBackup(buffer) {
  let parsed;
  try { parsed = JSON.parse(buffer.toString('utf8')); }
  catch { throw new Error('File JSON tidak valid.'); }

  const source = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('Struktur backup JSON tidak dikenali.');
  }

  const tables = {};
  for (const table of DATA_TABLES) {
    const rows = source[table];
    if (rows !== undefined && !Array.isArray(rows)) {
      throw new Error(`Tabel "${table}" pada backup tidak berisi array.`);
    }
    tables[table] = rows || [];
  }
  return tables;
}

function parseSqliteBackup(buffer) {
  const signature = buffer.subarray(0, 16).toString('utf8');
  if (signature !== 'SQLite format 3\u0000') {
    throw new Error('File bukan database SQLite yang valid.');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gradify-import-'));
  const tmpFile = path.join(tmpDir, 'import.db');
  fs.writeFileSync(tmpFile, buffer);

  let source;
  try {
    source = new DatabaseSync(tmpFile);
    const integrity = source.prepare('PRAGMA integrity_check').get();
    const result = integrity?.integrity_check;
    if (result !== 'ok') throw new Error('Pemeriksaan integritas database gagal.');

    const names = new Set(source.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'"
    ).all().map(r => r.name));

    const tables = {};
    for (const table of DATA_TABLES) {
      tables[table] = names.has(table)
        ? source.prepare(`SELECT * FROM "${table}"`).all()
        : [];
    }
    return tables;
  } finally {
    try { source?.close(); } catch { /* ignore */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function validateImportTables(tables) {
  const users = tables.users;
  if (!Array.isArray(users) || users.length === 0) {
    throw new Error('Backup tidak memiliki data pengguna.');
  }
  if (!users.some(u => Number(u.is_admin) === 1)) {
    throw new Error('Backup tidak memiliki akun administrator. Import dibatalkan agar dashboard tidak terkunci.');
  }
  for (const user of users) {
    if (!user.email || !user.full_name || !user.password_hash || !user.salt) {
      throw new Error('Data pengguna pada backup tidak lengkap (email/nama/password).');
    }
  }
}

function importTables(tables) {
  validateImportTables(tables);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM sessions');
    for (const table of [...DATA_TABLES].reverse()) {
      db.exec(`DELETE FROM ${table}`);
    }
    db.exec(`DELETE FROM sqlite_sequence WHERE name IN (${RESET_SEQUENCE_TABLES.map(t => `'${t}'`).join(',')})`);

    for (const table of DATA_TABLES) {
      const rows = tables[table] || [];
      if (rows.length === 0) continue;
      const columns = tableColumns(table);
      const stmt = db.prepare(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
      );
      for (const row of rows) {
        stmt.run(...columns.map(c => row[c] === undefined ? null : row[c]));
      }
    }

    ensureDefaultSettings();
    db.exec('COMMIT');

    // Backup lama mungkin belum punya katalog kampus → seed ulang & migrasi user
    const featureCount = db.prepare('SELECT COUNT(*) AS c FROM features').get().c;
    const campusCount = db.prepare('SELECT COUNT(*) AS c FROM campuses').get().c;
    if (featureCount === 0 || campusCount === 0) seedPresets();
    migrateUserAcademicLinks();

    return tableCounts();
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/* ============================================================
 * ADMIN LOGIN RATE LIMIT
 * ============================================================ */
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 10;

function checkLoginRate(key) {
  const now = Date.now();
  const history = (loginAttempts.get(key) || []).filter(t => now - t < LOGIN_WINDOW_MS);
  if (history.length >= MAX_LOGIN_ATTEMPTS) return false;
  history.push(now);
  loginAttempts.set(key, history);
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, history] of loginAttempts.entries()) {
    const fresh = history.filter(t => now - t < LOGIN_WINDOW_MS);
    if (fresh.length) loginAttempts.set(key, fresh);
    else loginAttempts.delete(key);
  }
}, 10 * 60 * 1000).unref();

/* ============================================================
 * PUBLIC: setup & login
 * ============================================================ */
router.get('/setup-status', (req, res) => {
  res.json({
    needsSetup: adminCount() === 0,
    app: { name: 'Gradify', version: packageJson.version }
  });
});

router.post('/setup', (req, res) => {
  if (adminCount() > 0) {
    return res.status(403).json({ error: 'Administrator sudah tersedia. Silakan login.' });
  }

  const { email, password, full_name } = req.body;
  if (!email || !password || !full_name) {
    return res.status(400).json({ error: 'Nama, email, dan password wajib diisi.' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password administrator minimal 8 karakter.' });
  }
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase())) {
    return res.status(409).json({ error: 'Email sudah terdaftar. Gunakan email lain untuk administrator.' });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt);
  const info = db.prepare(`
    INSERT INTO users (email, password_hash, salt, full_name, avatar_emoji, campus_name,
      active_semester, target_gpa, is_admin)
    VALUES (?, ?, ?, ?, '🛡️', 'Administrator Gradify', 1, 3.5, 1)
  `).run(email.toLowerCase(), hash, salt, full_name);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  const token = createSession(user.id);
  res.status(201).json({ token, user: publicUser(user) });
});

router.post('/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email dan password wajib diisi.' });
  }

  const rateKey = `${req.ip || 'unknown'}:${String(email).toLowerCase()}`;
  if (!checkLoginRate(rateKey)) {
    return res.status(429).json({ error: 'Terlalu banyak percobaan login. Coba lagi dalam 5 menit.' });
  }

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase());
  if (!user || !user.is_admin) {
    return res.status(401).json({ error: 'Email atau password administrator salah.' });
  }

  const hash = hashPassword(password, user.salt);
  const ok = hash.length === user.password_hash.length &&
    crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.password_hash));
  if (!ok) return res.status(401).json({ error: 'Email atau password administrator salah.' });

  loginAttempts.delete(rateKey);
  const token = createSession(user.id);
  res.json({ token, user: publicUser(user) });
});

/* ============================================================
 * ADMIN SESSION
 * ============================================================ */
router.use(requireAdmin);

router.get('/me', (req, res) => {
  res.json({ user: publicUser(req.user) });
});

router.post('/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(req.token);
  res.json({ ok: true });
});

router.put('/password', (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'Password saat ini dan password baru wajib diisi.' });
  }
  if (new_password.length < 8) {
    return res.status(400).json({ error: 'Password baru minimal 8 karakter.' });
  }

  const currentHash = hashPassword(current_password, req.user.salt);
  const ok = currentHash.length === req.user.password_hash.length &&
    crypto.timingSafeEqual(Buffer.from(currentHash), Buffer.from(req.user.password_hash));
  if (!ok) return res.status(401).json({ error: 'Password saat ini salah.' });

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(new_password, salt);
  db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, req.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(req.user.id, req.token);
  res.json({ ok: true, message: 'Password administrator berhasil diubah.' });
});

/* ============================================================
 * DASHBOARD
 * ============================================================ */
router.get('/stats', (req, res) => {
  const counts = tableCounts();
  const recentUsers = db.prepare(`
    SELECT id, full_name, email, npm_nim, study_program, is_admin, avatar_emoji, created_at
    FROM users ORDER BY created_at DESC LIMIT 6
  `).all();
  const newUsers7d = db.prepare(
    "SELECT COUNT(*) AS c FROM users WHERE created_at >= datetime('now', '-7 days')"
  ).get().c;
  const activeSessions = db.prepare(
    "SELECT COUNT(*) AS c FROM sessions WHERE expires_at > datetime('now')"
  ).get().c;
  const pendingTasks = db.prepare(
    "SELECT COUNT(*) AS c FROM tasks WHERE status = 'pending'"
  ).get().c;
  const latestActivity = db.prepare(`
    SELECT 'user' AS type, id, full_name AS title, created_at FROM users
    UNION ALL
    SELECT 'note' AS type, id, title, updated_at AS created_at FROM notes
    UNION ALL
    SELECT 'portfolio' AS type, id, title, created_at FROM portfolio_items
    ORDER BY created_at DESC LIMIT 8
  `).all();

  res.json({
    counts,
    users: {
      total: counts.users,
      admins: db.prepare('SELECT COUNT(*) AS c FROM users WHERE is_admin = 1').get().c,
      new_7d: newUsers7d,
      active_sessions: activeSessions
    },
    pending_tasks: pendingTasks,
    recent_users: recentUsers,
    latest_activity: latestActivity,
    database: {
      size_bytes: dbSize(),
      path: DB_PATH,
      tables: counts
    },
    system: {
      app_version: packageJson.version,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      uptime_seconds: Math.floor(process.uptime()),
      memory_mb: +(process.memoryUsage().rss / 1024 / 1024).toFixed(1)
    }
  });
});

/* ============================================================
 * USER MANAGEMENT
 * ============================================================ */
router.get('/users', (req, res) => {
  const search = String(req.query.search || '').trim();
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const offset = (page - 1) * limit;

  let where = '';
  const params = [];
  if (search) {
    where = `WHERE u.full_name LIKE ? OR u.email LIKE ? OR COALESCE(u.npm_nim, '') LIKE ? OR COALESCE(u.study_program, '') LIKE ?`;
    const q = `%${search}%`;
    params.push(q, q, q, q);
  }

  const total = db.prepare(`SELECT COUNT(*) AS c FROM users u ${where}`).get(...params).c;
  const rows = db.prepare(`
    SELECT u.id, u.email, u.full_name, u.avatar_emoji, u.avatar_url, u.npm_nim,
      u.campus_name, u.faculty, u.study_program, u.active_semester, u.target_gpa,
      u.expected_graduation_year, u.is_admin, u.created_at,
      (SELECT COUNT(*) FROM courses c WHERE c.user_id = u.id) AS course_count,
      (SELECT COUNT(*) FROM notes n WHERE n.user_id = u.id) AS note_count,
      (SELECT COUNT(*) FROM tasks t WHERE t.user_id = u.id) AS task_count
    FROM users u ${where}
    ORDER BY u.created_at DESC, u.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);

  res.json({ users: rows, total, page, limit, pages: Math.max(Math.ceil(total / limit), 1) });
});

router.get('/users/:id', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });

  const counts = {
    semesters: db.prepare('SELECT COUNT(*) AS c FROM semesters WHERE user_id = ?').get(user.id).c,
    courses: db.prepare('SELECT COUNT(*) AS c FROM courses WHERE user_id = ?').get(user.id).c,
    notes: db.prepare('SELECT COUNT(*) AS c FROM notes WHERE user_id = ?').get(user.id).c,
    tasks: db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ?').get(user.id).c,
    skripsi_milestones: db.prepare('SELECT COUNT(*) AS c FROM skripsi_milestones WHERE user_id = ?').get(user.id).c,
    portfolio_items: db.prepare('SELECT COUNT(*) AS c FROM portfolio_items WHERE user_id = ?').get(user.id).c
  };
  const semesters = db.prepare(
    'SELECT id, semester_number, academic_year, is_active, ips FROM semesters WHERE user_id = ? ORDER BY semester_number'
  ).all(user.id);

  res.json({ user: publicUser(user), counts, semesters });
});

router.put('/users/:id', (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });

  /* Perubahan kampus/fakultas/prodi (admin only) — gunakan ID agar konsisten */
  const hasAcademicIds = ['campus_id', 'faculty_id', 'program_id'].some(k => k in req.body);
  if (hasAcademicIds) {
    const result = setUserAcademic(target.id, {
      campus_id: req.body.campus_id || null,
      faculty_id: req.body.faculty_id || null,
      program_id: req.body.program_id || null
    });
    if (result.error) return res.status(400).json({ error: result.error });
  }

  const allowed = [
    'full_name', 'email', 'npm_nim', 'active_semester', 'target_gpa',
    'expected_graduation_year', 'avatar_emoji', 'is_admin'
  ];
  // Kompatibilitas: teks akademik hanya dipakai bila ID tidak dikirim
  if (!hasAcademicIds) allowed.push('campus_name', 'faculty', 'study_program');

  const updates = [];
  const values = [];

  for (const key of allowed) {
    if (!(key in req.body)) continue;
    let value = req.body[key];
    if (key === 'email') {
      value = String(value || '').trim().toLowerCase();
      if (!value) return res.status(400).json({ error: 'Email tidak boleh kosong.' });
      const duplicate = db.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').get(value, target.id);
      if (duplicate) return res.status(409).json({ error: 'Email sudah digunakan pengguna lain.' });
    }
    if (key === 'full_name' && !String(value || '').trim()) {
      return res.status(400).json({ error: 'Nama lengkap tidak boleh kosong.' });
    }
    if (key === 'active_semester') value = Math.min(Math.max(parseInt(value, 10) || 1, 1), 9);
    if (key === 'target_gpa') {
      const parsed = parseFloat(value);
      value = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 4) : 3.5;
    }
    if (key === 'expected_graduation_year') value = value ? parseInt(value, 10) : null;
    if (key === 'is_admin') {
      value = value ? 1 : 0;
      if (target.id === req.user.id && value === 0) {
        return res.status(400).json({ error: 'Tidak dapat mencabut status admin dari akun yang sedang digunakan.' });
      }
      if (target.is_admin && value === 0 && adminCount() <= 1) {
        return res.status(400).json({ error: 'Minimal harus ada satu administrator aktif.' });
      }
    }
    updates.push(`${key} = ?`);
    values.push(value);
  }

  if (updates.length === 0 && !hasAcademicIds) {
    return res.status(400).json({ error: 'Tidak ada perubahan.' });
  }

  if (updates.length > 0) {
    db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...values, target.id);
  }
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  res.json({ user: publicUser(updated), message: 'Data pengguna berhasil diperbarui.' });
});

router.post('/users/:id/reset-password', (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });

  const { new_password } = req.body;
  if (!new_password || new_password.length < 6) {
    return res.status(400).json({ error: 'Password baru minimal 6 karakter.' });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(new_password, salt);
  db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, target.id);
  if (target.id === req.user.id) {
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(target.id, req.token);
  } else {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
  }
  res.json({ ok: true, message: 'Password pengguna berhasil direset. Sesi lama telah dihentikan.' });
});

router.delete('/users/:id', (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
  if (target.id === req.user.id) {
    return res.status(400).json({ error: 'Tidak dapat menghapus akun yang sedang digunakan.' });
  }
  if (target.is_admin && adminCount() <= 1) {
    return res.status(400).json({ error: 'Minimal harus ada satu administrator aktif.' });
  }

  deleteOldAvatarFile(target.avatar_url, target.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
  res.json({ ok: true, message: `Pengguna ${target.full_name} berhasil dihapus.` });
});

/* ============================================================
 * SETTINGS
 * ============================================================ */
router.get('/settings', (req, res) => {
  res.json({
    settings: getSettings(),
    defaults: DEFAULT_APP_SETTINGS,
    booleans: [...BOOLEAN_SETTINGS],
    telegram: {
      configured: isTelegramConfigured(),
      bot_username: getTelegramBotUsername()
    }
  });
});

router.put('/settings', (req, res) => {
  const patch = req.body || {};
  if (!Object.keys(patch).length) {
    return res.status(400).json({ error: 'Tidak ada pengaturan yang dikirim.' });
  }
  if ('site_name' in patch && !String(patch.site_name || '').trim()) {
    return res.status(400).json({ error: 'Nama situs tidak boleh kosong.' });
  }
  if ('support_email' in patch && patch.support_email &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(patch.support_email))) {
    return res.status(400).json({ error: 'Format email dukungan tidak valid.' });
  }

  const updated = setSettings(patch);
  res.json({ settings: updated, message: 'Pengaturan berhasil disimpan.' });
});

/* ============================================================
 * LOGO UPLOAD
 * ============================================================ */
const LOGO_EXTENSIONS = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/svg+xml': '.svg'
};

function saveLogoFile(buffer, prefix, mimetype) {
  const uploadDir = path.join(path.dirname(DB_PATH), 'uploads', 'logos');
  fs.mkdirSync(uploadDir, { recursive: true });
  const ext = LOGO_EXTENSIONS[mimetype] || '.png';
  const suffix = crypto.randomBytes(4).toString('hex');
  const filename = `${prefix}-${Date.now()}-${suffix}${ext}`;
  const filepath = path.join(uploadDir, filename);
  fs.writeFileSync(filepath, buffer);
  return `/uploads/logos/${filename}`;
}

function deleteLogoFile(logoUrl) {
  if (!logoUrl || !logoUrl.startsWith('/uploads/logos/')) return;
  try {
    const filepath = path.join(path.dirname(DB_PATH), logoUrl);
    if (fs.existsSync(filepath)) fs.rmSync(filepath, { force: true });
  } catch { /* ignore */ }
}

router.post('/settings/logo/site', logoUpload.single('logo'), (req, res) => {
  if (!req.file?.buffer) {
    return res.status(400).json({ error: 'Pilih file logo terlebih dahulu.' });
  }
  try {
    const currentSettings = getSettings();
    if (currentSettings.site_logo) deleteLogoFile(currentSettings.site_logo);
    const logoUrl = saveLogoFile(req.file.buffer, 'site-logo', req.file.mimetype);
    const updated = setSettings({ site_logo: logoUrl });
    res.json({ settings: updated, message: 'Logo situs berhasil diunggah.' });
  } catch (err) {
    res.status(500).json({ error: 'Gagal menyimpan logo situs.' });
  }
});

router.delete('/settings/logo/site', (req, res) => {
  try {
    const currentSettings = getSettings();
    if (currentSettings.site_logo) deleteLogoFile(currentSettings.site_logo);
    const updated = setSettings({ site_logo: '' });
    res.json({ settings: updated, message: 'Logo situs berhasil dihapus.' });
  } catch (err) {
    res.status(500).json({ error: 'Gagal menghapus logo situs.' });
  }
});

/* ============================================================
 * KAMPUS, FAKULTAS, PRODI & FITUR
 * ============================================================ */
router.get('/campuses', (req, res) => {
  res.json({ campuses: getCampusTree({ includeInactive: true }) });
});

router.get('/features', (req, res) => {
  res.json({ features: getAllFeatures() });
});

router.post('/campuses', (req, res) => {
  const result = createCampus(req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  res.status(201).json({ id: result.id, message: 'Kampus berhasil ditambahkan.' });
});

router.put('/campuses/:id(\\d+)', (req, res) => {
  const result = updateCampus(Number(req.params.id), req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ id: result.id, message: 'Kampus berhasil diperbarui.' });
});

router.delete('/campuses/:id(\\d+)', (req, res) => {
  const result = deleteCampus(Number(req.params.id));
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ ok: true, message: 'Kampus berhasil dihapus.' });
});

router.post('/faculties', (req, res) => {
  const result = createFaculty(req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  res.status(201).json({ id: result.id, message: 'Fakultas berhasil ditambahkan.' });
});

router.put('/faculties/:id(\\d+)', (req, res) => {
  const result = updateFaculty(Number(req.params.id), req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ id: result.id, message: 'Fakultas berhasil diperbarui.' });
});

router.delete('/faculties/:id(\\d+)', (req, res) => {
  const result = deleteFaculty(Number(req.params.id));
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ ok: true, message: 'Fakultas berhasil dihapus.' });
});

router.post('/programs', (req, res) => {
  const result = createProgram(req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  res.status(201).json({ id: result.id, message: 'Prodi berhasil ditambahkan.' });
});

router.put('/programs/:id(\\d+)', (req, res) => {
  const result = updateProgram(Number(req.params.id), req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ id: result.id, message: 'Prodi berhasil diperbarui.' });
});

router.delete('/programs/:id(\\d+)', (req, res) => {
  const result = deleteProgram(Number(req.params.id));
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ ok: true, message: 'Prodi berhasil dihapus.' });
});

router.get('/programs/:id(\\d+)/features', (req, res) => {
  const program = db.prepare('SELECT id, name FROM programs WHERE id = ?').get(req.params.id);
  if (!program) return res.status(404).json({ error: 'Prodi tidak ditemukan.' });
  res.json({ program, features: getProgramFeatures(program.id) });
});

router.put('/programs/:id(\\d+)/features', (req, res) => {
  const result = setProgramFeatures(Number(req.params.id), req.body?.features);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ features: result.features, message: 'Fitur prodi berhasil disimpan.' });
});

router.get('/faculties/:id(\\d+)/features', (req, res) => {
  const faculty = db.prepare('SELECT id, name FROM faculties WHERE id = ?').get(req.params.id);
  if (!faculty) return res.status(404).json({ error: 'Fakultas tidak ditemukan.' });
  res.json({ faculty, features: getFacultyFeatures(faculty.id) });
});

router.put('/faculties/:id(\\d+)/features', (req, res) => {
  const result = setFacultyFeatures(Number(req.params.id), req.body?.features);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ features: result.features, message: 'Fitur fakultas berhasil disimpan.' });
});

/* ============================================================
 * CAMPUS LOGOS — satu logo per nama kampus
 * ============================================================ */
router.post('/campuses/logo', logoUpload.single('logo'), (req, res) => {
  const campusName = String(req.body?.campus_name || '').trim();
  if (!campusName) {
    return res.status(400).json({ error: 'Nama kampus wajib dipilih.' });
  }
  if (campusName.length > 120) {
    return res.status(400).json({ error: 'Nama kampus terlalu panjang.' });
  }
  if (!req.file?.buffer) {
    return res.status(400).json({ error: 'Pilih file logo terlebih dahulu.' });
  }

  try {
    deleteLogoFile(getCampusLogo(campusName));
    const logoUrl = saveLogoFile(req.file.buffer, 'campus-logo', req.file.mimetype);
    setCampusLogo(campusName, logoUrl);
    res.json({
      campus_name: campusName,
      logo_url: logoUrl,
      message: `Logo untuk ${campusName} berhasil diunggah.`
    });
  } catch (err) {
    res.status(500).json({ error: 'Gagal menyimpan logo kampus.' });
  }
});

router.delete('/campuses/logo', (req, res) => {
  const campusName = String(req.query.campus || '').trim();
  if (!campusName) {
    return res.status(400).json({ error: 'Nama kampus wajib disertakan.' });
  }
  try {
    const removed = deleteCampusLogo(campusName);
    if (!removed) {
      return res.status(404).json({ error: 'Logo kampus tidak ditemukan.' });
    }
    deleteLogoFile(removed);
    res.json({ ok: true, message: `Logo untuk ${campusName} berhasil dihapus.` });
  } catch (err) {
    res.status(500).json({ error: 'Gagal menghapus logo kampus.' });
  }
});

/* ============================================================
 * DATABASE EXPORT
 * ============================================================ */
router.get('/database/export', (req, res, next) => {
  const format = req.query.format === 'sqlite' ? 'sqlite' : 'json';
  const stamp = timestamp();

  if (format === 'json') {
    const data = {};
    for (const table of DATA_TABLES) {
      data[table] = db.prepare(`SELECT * FROM ${table}`).all();
    }
    const payload = {
      meta: {
        app: 'Gradify',
        version: packageJson.version,
        format: 'json',
        exported_at: new Date().toISOString(),
        tables: tableCounts()
      },
      data
    };
    res.setHeader('Content-Disposition', `attachment; filename="gradify-backup-${stamp}.json"`);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(JSON.stringify(payload, null, 2));
  }

  let tmpDir = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gradify-export-'));
    const file = path.join(tmpDir, 'gradify.db');
    vacuumInto(file);
    res.download(file, `gradify-backup-${stamp}.db`, (err) => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (err && !res.headersSent) next(err);
    });
  } catch (err) {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    next(err);
  }
});

/* ============================================================
 * DATABASE IMPORT & SAFETY BACKUPS
 * ============================================================ */
router.post('/database/import', (req, res) => {
  backupUpload.single('backup')(req, res, (err) => {
    if (err) {
      const message = err.code === 'LIMIT_FILE_SIZE'
        ? 'Ukuran file backup melebihi 50 MB.'
        : err.message;
      return res.status(400).json({ error: message });
    }

    try {
      if (!req.file?.buffer) {
        return res.status(400).json({ error: 'Pilih file backup terlebih dahulu.' });
      }

      const ext = path.extname(req.file.originalname || '').toLowerCase();
      let tables;
      if (ext === '.json') tables = parseJsonBackup(req.file.buffer);
      else if (['.db', '.sqlite', '.sqlite3'].includes(ext)) tables = parseSqliteBackup(req.file.buffer);
      else return res.status(400).json({ error: 'Format backup harus .json, .db, .sqlite, atau .sqlite3.' });

      validateImportTables(tables);
      const safetyBackup = createSafetyBackup();
      const counts = importTables(tables);

      res.json({
        ok: true,
        reauth: true,
        message: 'Database berhasil dipulihkan. Semua sesi dihentikan; silakan login kembali.',
        safety_backup: safetyBackup,
        counts
      });
    } catch (importError) {
      console.error('[Admin Import]', importError.message);
      res.status(400).json({ error: importError.message || 'Import database gagal.' });
    }
  });
});

/* ============================================================
 * EXPORT / IMPORT DATA (.xii) — database + seluruh upload
 * ============================================================ */
function uploadsDir() {
  return path.join(path.dirname(DB_PATH), 'uploads');
}

router.get('/database/export-xii', (req, res, next) => {
  try {
    const { buffer, manifest } = buildXiiArchive({
      db,
      tables: DATA_TABLES,
      uploadsDir: uploadsDir(),
      appVersion: packageJson.version
    });
    const filename = `gradify-data-${timestamp()}.xii`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('X-Gradify-Archive', 'xii');
    res.setHeader('X-Gradify-Tables', String(Object.keys(manifest.tables).length));
    res.setHeader('X-Gradify-Uploads', String(manifest.uploads.count));
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

router.post('/database/import-xii', (req, res) => {
  xiiUpload.single('backup')(req, res, (err) => {
    if (err) {
      const message = err.code === 'LIMIT_FILE_SIZE'
        ? 'Ukuran file .xii melebihi 250 MB.'
        : err.message;
      return res.status(400).json({ error: message });
    }

    try {
      if (!req.file?.buffer) {
        return res.status(400).json({ error: 'Pilih file .xii terlebih dahulu.' });
      }

      const archive = readXiiArchive(req.file.buffer, {
        maxEntries: 20000,
        maxTotalBytes: 2 * 1024 * 1024 * 1024
      });

      validateImportTables(archive.tables);

      const safetyBackup = createSafetyBackup();

      // Tulis file lebih dulu: jika import database gagal, file tambahan
      // hanya menjadi orphan dan tidak merusak data lama.
      const fileResult = restoreUploads(archive.files, uploadsDir());
      const counts = importTables(archive.tables);

      res.json({
        ok: true,
        reauth: true,
        message: 'Data .xii berhasil dipulihkan. Semua sesi dihentikan; silakan login kembali.',
        safety_backup: safetyBackup,
        counts,
        uploads: fileResult,
        archive: {
          version: archive.manifest.version,
          exported_at: archive.manifest.exported_at,
          app_version: archive.manifest.app_version
        }
      });
    } catch (importError) {
      console.error('[Admin Import XII]', importError.message);
      res.status(400).json({ error: importError.message || 'Import data .xii gagal.' });
    }
  });
});

router.get('/database/backups', (req, res) => {
  res.json({ backups: listSafetyBackups() });
});

router.get('/database/backups/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  if (!/^gradify-pre-import-.*\.db$/.test(filename)) {
    return res.status(400).json({ error: 'Nama file backup tidak valid.' });
  }
  const file = path.join(backupDir(), filename);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Backup tidak ditemukan.' });
  res.download(file, filename);
});

router.delete('/database/backups/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  if (!/^gradify-pre-import-.*\.db$/.test(filename)) {
    return res.status(400).json({ error: 'Nama file backup tidak valid.' });
  }
  const file = path.join(backupDir(), filename);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Backup tidak ditemukan.' });
  fs.rmSync(file, { force: true });
  res.json({ ok: true, message: 'Backup dihapus.' });
});

router.post('/database/vacuum', (req, res) => {
  const before = dbSize();
  db.exec('VACUUM');
  res.json({ ok: true, message: 'Database berhasil dioptimalkan.', before, after: dbSize() });
});

/* ============================================================
 * JADWAL KULIAH (Admin Schedule Management)
 * ============================================================ */

/* ---------- Class Groups (Kelas) ---------- */
router.get('/schedule/classes', requireAdmin, (req, res) => {
  const semesterId = Number(req.query.semester_id || 0);
  let rows;
  if (semesterId) {
    rows = db.prepare(`SELECT * FROM class_groups WHERE semester_id = ? ORDER BY kode_kelas`).all(semesterId);
  } else {
    rows = db.prepare('SELECT * FROM class_groups ORDER BY semester_id, kode_kelas').all();
  }
  res.json({ classes: rows });
});

router.post('/schedule/classes', requireAdmin, (req, res) => {
  const { kode_kelas, nama_kelas, program_id, semester_id, jumlah_mahasiswa } = req.body || {};
  if (!kode_kelas || !semester_id) {
    return res.status(400).json({ error: 'Kode kelas dan semester wajib diisi.' });
  }
  try {
    const info = db.prepare(`INSERT INTO class_groups (kode_kelas, nama_kelas, program_id, semester_id, jumlah_mahasiswa)
      VALUES (?, ?, ?, ?, ?)`).run(kode_kelas, nama_kelas || null, program_id || null, Number(semester_id), Number(jumlah_mahasiswa || 0));
    res.status(201).json({ id: Number(info.lastInsertRowid), message: 'Kelas berhasil ditambahkan.' });
  } catch (err) {
    res.status(400).json({ error: err.message.includes('UNIQUE') ? 'Kode kelas sudah ada.' : err.message });
  }
});

router.put('/schedule/classes/:id(\\d+)', requireAdmin, (req, res) => {
  const { kode_kelas, nama_kelas, program_id, semester_id, jumlah_mahasiswa, is_active } = req.body || {};
  const id = Number(req.params.id);
  const updates = [], values = [];
  if (kode_kelas !== undefined) { updates.push('kode_kelas = ?'); values.push(kode_kelas); }
  if (nama_kelas !== undefined) { updates.push('nama_kelas = ?'); values.push(nama_kelas); }
  if (program_id !== undefined) { updates.push('program_id = ?'); values.push(program_id); }
  if (semester_id !== undefined) { updates.push('semester_id = ?'); values.push(Number(semester_id)); }
  if (jumlah_mahasiswa !== undefined) { updates.push('jumlah_mahasiswa = ?'); values.push(Number(jumlah_mahasiswa)); }
  if (is_active !== undefined) { updates.push('is_active = ?'); values.push(is_active ? 1 : 0); }
  if (!updates.length) return res.status(400).json({ error: 'Tidak ada data yang diubah.' });
  updates.push('updated_at = datetime(\'now\')');
  values.push(id);
  try {
    db.prepare(`UPDATE class_groups SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    res.json({ ok: true, message: 'Kelas berhasil diperbarui.' });
  } catch (err) {
    res.status(400).json({ error: err.message.includes('UNIQUE') ? 'Kode kelas sudah ada.' : err.message });
  }
});

router.delete('/schedule/classes/:id(\\d+)', requireAdmin, (req, res) => {
  const changes = db.prepare('DELETE FROM class_groups WHERE id = ?').run(Number(req.params.id)).changes;
  res.json({ ok: true, removed: changes > 0, message: changes > 0 ? 'Kelas berhasil dihapus.' : 'Kelas tidak ditemukan.' });
});

/* ---------- Rooms (Ruang) ---------- */
router.get('/schedule/rooms', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM rooms ORDER BY kode_ruang').all();
  res.json({ rooms: rows });
});

router.post('/schedule/rooms', requireAdmin, (req, res) => {
  const { kode_ruang, nama_ruang, kapasitas, gedung, lantai, fasilitas } = req.body || {};
  if (!kode_ruang) return res.status(400).json({ error: 'Kode ruang wajib diisi.' });
  try {
    const info = db.prepare(`INSERT INTO rooms (kode_ruang, nama_ruang, kapasitas, gedung, lantai, fasilitas)
      VALUES (?, ?, ?, ?, ?, ?)`).run(kode_ruang, nama_ruang || null, Number(kapasitas || 0), gedung || null, lantai ? Number(lantai) : null, fasilitas || null);
    res.status(201).json({ id: Number(info.lastInsertRowid), message: 'Ruang berhasil ditambahkan.' });
  } catch (err) {
    res.status(400).json({ error: err.message.includes('UNIQUE') ? 'Kode ruang sudah ada.' : err.message });
  }
});

router.put('/schedule/rooms/:id(\\d+)', requireAdmin, (req, res) => {
  const { kode_ruang, nama_ruang, kapasitas, gedung, lantai, fasilitas, is_active } = req.body || {};
  const id = Number(req.params.id);
  const updates = [], values = [];
  if (kode_ruang !== undefined) { updates.push('kode_ruang = ?'); values.push(kode_ruang); }
  if (nama_ruang !== undefined) { updates.push('nama_ruang = ?'); values.push(nama_ruang); }
  if (kapasitas !== undefined) { updates.push('kapasitas = ?'); values.push(Number(kapasitas)); }
  if (gedung !== undefined) { updates.push('gedung = ?'); values.push(gedung); }
  if (lantai !== undefined) { updates.push('lantai = ?'); values.push(lantai ? Number(lantai) : null); }
  if (fasilitas !== undefined) { updates.push('fasilitas = ?'); values.push(fasilitas); }
  if (is_active !== undefined) { updates.push('is_active = ?'); values.push(is_active ? 1 : 0); }
  if (!updates.length) return res.status(400).json({ error: 'Tidak ada data yang diubah.' });
  updates.push('updated_at = datetime(\'now\')');
  values.push(id);
  try {
    db.prepare(`UPDATE rooms SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    res.json({ ok: true, message: 'Ruang berhasil diperbarui.' });
  } catch (err) {
    res.status(400).json({ error: err.message.includes('UNIQUE') ? 'Kode ruang sudah ada.' : err.message });
  }
});

router.delete('/schedule/rooms/:id(\\d+)', requireAdmin, (req, res) => {
  const changes = db.prepare('DELETE FROM rooms WHERE id = ?').run(Number(req.params.id)).changes;
  res.json({ ok: true, removed: changes > 0, message: changes > 0 ? 'Ruang berhasil dihapus.' : 'Ruang tidak ditemukan.' });
});

/* ---------- Time Slots (Waktu Kuliah) ---------- */
router.get('/schedule/time-slots', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM time_slots ORDER BY CASE hari WHEN \'Senin\' THEN 1 WHEN \'Selasa\' THEN 2 WHEN \'Rabu\' THEN 3 WHEN \'Kamis\' THEN 4 WHEN \'Jumat\' THEN 5 WHEN \'Sabtu\' THEN 6 WHEN \'Minggu\' THEN 7 ELSE 8 END, jam_mulai').all();
  res.json({ time_slots: rows });
});

router.post('/schedule/time-slots', requireAdmin, (req, res) => {
  const { hari, jam_mulai, jam_selesai, nama_slot, urutan } = req.body || {};
  if (!hari || !jam_mulai || !jam_selesai) {
    return res.status(400).json({ error: 'Hari, jam mulai, dan jam selesai wajib diisi.' });
  }
  try {
    const info = db.prepare(`INSERT INTO time_slots (hari, jam_mulai, jam_selesai, nama_slot, urutan)
      VALUES (?, ?, ?, ?, ?)`).run(hari, jam_mulai, jam_selesai, nama_slot || null, urutan ? Number(urutan) : null);
    res.status(201).json({ id: Number(info.lastInsertRowid), message: 'Slot waktu berhasil ditambahkan.' });
  } catch (err) {
    res.status(400).json({ error: err.message.includes('UNIQUE') ? 'Slot waktu sudah ada.' : err.message });
  }
});

router.put('/schedule/time-slots/:id(\\d+)', requireAdmin, (req, res) => {
  const { hari, jam_mulai, jam_selesai, nama_slot, urutan, is_active } = req.body || {};
  const id = Number(req.params.id);
  const updates = [], values = [];
  if (hari !== undefined) { updates.push('hari = ?'); values.push(hari); }
  if (jam_mulai !== undefined) { updates.push('jam_mulai = ?'); values.push(jam_mulai); }
  if (jam_selesai !== undefined) { updates.push('jam_selesai = ?'); values.push(jam_selesai); }
  if (nama_slot !== undefined) { updates.push('nama_slot = ?'); values.push(nama_slot); }
  if (urutan !== undefined) { updates.push('urutan = ?'); values.push(Number(urutan)); }
  if (is_active !== undefined) { updates.push('is_active = ?'); values.push(is_active ? 1 : 0); }
  if (!updates.length) return res.status(400).json({ error: 'Tidak ada data yang diubah.' });
  updates.push('updated_at = datetime(\'now\')');
  values.push(id);
  try {
    db.prepare(`UPDATE time_slots SET ${updates.join(', ')} WHERE id = ?`).run(...values);
    res.json({ ok: true, message: 'Slot waktu berhasil diperbarui.' });
  } catch (err) {
    res.status(400).json({ error: err.message.includes('UNIQUE') ? 'Slot waktu sudah ada.' : err.message });
  }
});

router.delete('/schedule/time-slots/:id(\\d+)', requireAdmin, (req, res) => {
  const changes = db.prepare('DELETE FROM time_slots WHERE id = ?').run(Number(req.params.id)).changes;
  res.json({ ok: true, removed: changes > 0, message: changes > 0 ? 'Slot waktu berhasil dihapus.' : 'Slot waktu tidak ditemukan.' });
});

/* ---------- Class Schedules (Jadwal Kuliah) ---------- */
router.get('/schedule/schedules', requireAdmin, (req, res) => {
  const semesterId = Number(req.query.semester_id || 0);
  const classId = Number(req.query.class_id || 0);
  let sql = `SELECT cs.*, cg.kode_kelas, cg.nama_kelas, c.course_name, c.course_code, d.nama AS dosen_nama,
    r.kode_ruang, r.nama_ruang, ts.hari, ts.jam_mulai, ts.jam_selesai, ts.nama_slot
    FROM class_schedules cs
    LEFT JOIN class_groups cg ON cs.class_group_id = cg.id
    LEFT JOIN courses c ON cs.mata_kuliah_id = c.id
    LEFT JOIN dosen d ON cs.dosen_id = d.id
    LEFT JOIN rooms r ON cs.room_id = r.id
    LEFT JOIN time_slots ts ON cs.time_slot_id = ts.id
    WHERE 1=1`;
  const params = [];
  if (semesterId) { sql += ' AND cs.semester_id = ?'; params.push(semesterId); }
  if (classId) { sql += ' AND cs.class_group_id = ?'; params.push(classId); }
  sql += ' ORDER BY ts.hari, ts.jam_mulai, cg.kode_kelas';
  const rows = db.prepare(sql).all(...params);
  res.json({ schedules: rows });
});

router.post('/schedule/schedules', requireAdmin, (req, res) => {
  const { semester_id, mata_kuliah_id, dosen_id, class_group_id, room_id, time_slot_id, sks, catatan } = req.body || {};
  if (!semester_id || !class_group_id || !time_slot_id) {
    return res.status(400).json({ error: 'Semester, kelas, dan slot waktu wajib diisi.' });
  }
  // Cek bentrok dosen
  if (dosen_id) {
    const clash = db.prepare(`SELECT cs.id, cg.kode_kelas, c.course_name, ts.hari, ts.jam_mulai, ts.jam_selesai
      FROM class_schedules cs
      JOIN time_slots ts ON cs.time_slot_id = ts.id
      JOIN class_groups cg ON cs.class_group_id = cg.id
      LEFT JOIN courses c ON cs.mata_kuliah_id = c.id
      WHERE cs.dosen_id = ? AND cs.semester_id = ? AND cs.time_slot_id = ?`).get(Number(dosen_id), Number(semester_id), Number(time_slot_id));
    if (clash) {
      return res.status(409).json({
        error: 'Bentrok jadwal dosen.',
        clash: { ...clash, dosen_id }
      });
    }
  }
  // Cek bentrok ruang
  if (room_id) {
    const clash = db.prepare(`SELECT cs.id, cg.kode_kelas, c.course_name, ts.hari, ts.jam_mulai, ts.jam_selesai
      FROM class_schedules cs
      JOIN time_slots ts ON cs.time_slot_id = ts.id
      JOIN class_groups cg ON cs.class_group_id = cg.id
      LEFT JOIN courses c ON cs.mata_kuliah_id = c.id
      WHERE cs.room_id = ? AND cs.semester_id = ? AND cs.time_slot_id = ?`).get(Number(room_id), Number(semester_id), Number(time_slot_id));
    if (clash) {
      return res.status(409).json({
        error: 'Bentrok jadwal ruang.',
        clash: { ...clash, room_id }
      });
    }
  }
  // Cek bentrok kelas (sama kelas di waktu yang sama)
  const classClash = db.prepare(`SELECT cs.id, c.course_name, d.nama AS dosen_nama, ts.hari, ts.jam_mulai, ts.jam_selesai
    FROM class_schedules cs
    JOIN time_slots ts ON cs.time_slot_id = ts.id
    LEFT JOIN courses c ON cs.mata_kuliah_id = c.id
    LEFT JOIN dosen d ON cs.dosen_id = d.id
    WHERE cs.class_group_id = ? AND cs.semester_id = ? AND cs.time_slot_id = ?`).get(Number(class_group_id), Number(semester_id), Number(time_slot_id));
  if (classClash) {
    return res.status(409).json({
      error: 'Kelas sudah memiliki jadwal pada waktu ini.',
      clash: { ...classClash, class_group_id }
    });
  }
  try {
    const info = db.prepare(`INSERT INTO class_schedules
      (semester_id, mata_kuliah_id, dosen_id, class_group_id, room_id, time_slot_id, sks, catatan)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      Number(semester_id), mata_kuliah_id ? Number(mata_kuliah_id) : null,
      dosen_id ? Number(dosen_id) : null, Number(class_group_id),
      room_id ? Number(room_id) : null, Number(time_slot_id),
      sks ? Number(sks) : null, catatan || null);
    res.status(201).json({ id: Number(info.lastInsertRowid), message: 'Jadwal berhasil ditambahkan.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/schedule/schedules/:id(\\d+)', requireAdmin, (req, res) => {
  const { mata_kuliah_id, dosen_id, class_group_id, room_id, time_slot_id, sks, catatan, is_published } = req.body || {};
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM class_schedules WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Jadwal tidak ditemukan.' });

  const semester_id = class_group_id !== undefined ? db.prepare('SELECT semester_id FROM class_groups WHERE id = ?').get(Number(class_group_id)).semester_id : existing.semester_id;
  const finalDosonId = dosen_id !== undefined ? Number(dosen_id) : existing.dosen_id;
  const finalRoomId = room_id !== undefined ? Number(room_id) : existing.room_id;
  const finalTimeSlotId = time_slot_id !== undefined ? Number(time_slot_id) : existing.time_slot_id;
  const finalClassId = class_group_id !== undefined ? Number(class_group_id) : existing.class_group_id;

  // Cek bentrok (kecuali dirinya sendiri)
  if (finalDosonId) {
    const clash = db.prepare(`SELECT cs.id FROM class_schedules cs
      WHERE cs.dosen_id = ? AND cs.semester_id = ? AND cs.time_slot_id = ? AND cs.id != ?`).get(finalDosonId, semester_id, finalTimeSlotId, id);
    if (clash) return res.status(409).json({ error: 'Bentrok jadwal dosen.', clash });
  }
  if (finalRoomId) {
    const clash = db.prepare(`SELECT cs.id FROM class_schedules cs
      WHERE cs.room_id = ? AND cs.semester_id = ? AND cs.time_slot_id = ? AND cs.id != ?`).get(finalRoomId, semester_id, finalTimeSlotId, id);
    if (clash) return res.status(409).json({ error: 'Bentrok jadwal ruang.', clash });
  }
  const classClash = db.prepare(`SELECT cs.id FROM class_schedules cs
    WHERE cs.class_group_id = ? AND cs.semester_id = ? AND cs.time_slot_id = ? AND cs.id != ?`).get(finalClassId, semester_id, finalTimeSlotId, id);
  if (classClash) return res.status(409).json({ error: 'Kelas sudah memiliki jadwal pada waktu ini.', clash: classClash });

  const updates = [], values = [];
  if (mata_kuliah_id !== undefined) { updates.push('mata_kuliah_id = ?'); values.push(Number(mata_kuliah_id)); }
  if (dosen_id !== undefined) { updates.push('dosen_id = ?'); values.push(Number(dosen_id)); }
  if (class_group_id !== undefined) { updates.push('class_group_id = ?'); values.push(Number(class_group_id)); }
  if (room_id !== undefined) { updates.push('room_id = ?'); values.push(Number(room_id)); }
  if (time_slot_id !== undefined) { updates.push('time_slot_id = ?'); values.push(Number(time_slot_id)); }
  if (sks !== undefined) { updates.push('sks = ?'); values.push(Number(sks)); }
  if (catatan !== undefined) { updates.push('catatan = ?'); values.push(catatan); }
  if (is_published !== undefined) { updates.push('is_published = ?'); values.push(is_published ? 1 : 0); }
  if (!updates.length) return res.status(400).json({ error: 'Tidak ada data yang diubah.' });
  updates.push('updated_at = datetime(\'now\')');
  values.push(id);
  db.prepare(`UPDATE class_schedules SET ${updates.join(', ')} WHERE id = ?`).run(...values);
  res.json({ ok: true, message: 'Jadwal berhasil diperbarui.' });
});

router.delete('/schedule/schedules/:id(\\d+)', requireAdmin, (req, res) => {
  const changes = db.prepare('DELETE FROM class_schedules WHERE id = ?').run(Number(req.params.id)).changes;
  res.json({ ok: true, removed: changes > 0, message: changes > 0 ? 'Jadwal berhasil dihapus.' : 'Jadwal tidak ditemukan.' });
});

/* ---------- Conflict Check ---------- */
router.get('/schedule/conflicts', requireAdmin, (req, res) => {
  const semesterId = Number(req.query.semester_id || 0);
  if (!semesterId) return res.status(400).json({ error: 'Semester wajib diisi.' });
  const conflicts = [];
  // Dosen bentrok
  const dosenClash = db.prepare(`SELECT cs.id, cg.kode_kelas, c.course_name, d.nama AS dosen_nama, ts.hari, ts.jam_mulai, ts.jam_selesai
    FROM class_schedules cs
    JOIN time_slots ts ON cs.time_slot_id = ts.id
    JOIN class_groups cg ON cs.class_group_id = cg.id
    LEFT JOIN courses c ON cs.mata_kuliah_id = c.id
    LEFT JOIN dosen d ON cs.dosen_id = d.id
    WHERE cs.semester_id = ? AND cs.dosen_id IS NOT NULL
    GROUP BY cs.dosen_id, cs.time_slot_id
    HAVING COUNT(*) > 1`).all(semesterId);
  // Actually group by doesn't give individual rows; do simpler pairwise check per slot
  const dosenSlotRows = db.prepare(`SELECT cs.id, cg.kode_kelas, c.course_name, d.nama AS dosen_nama, ts.hari, ts.jam_mulai, ts.jam_selesai
    FROM class_schedules cs
    JOIN time_slots ts ON cs.time_slot_id = ts.id
    JOIN class_groups cg ON cs.class_group_id = cg.id
    LEFT JOIN courses c ON cs.mata_kuliah_id = c.id
    LEFT JOIN dosen d ON cs.dosen_id = d.id
    WHERE cs.semester_id = ? AND cs.dosen_id IS NOT NULL
    ORDER BY cs.dosen_id, ts.hari, ts.jam_mulai`).all(semesterId);
  const dosenMap = new Map();
  for (const r of dosenSlotRows) {
    const key = `${r.dosen_id}|${r.time_slot_id}`;
    if (!dosenMap.has(key)) dosenMap.set(key, []);
    dosenMap.get(key).push(r);
  }
  for (const [key, rows] of dosenMap) {
    if (rows.length > 1) conflicts.push({ type: 'dosen', rows });
  }
  // Ruang bentrok
  const roomSlotRows = db.prepare(`SELECT cs.id, cg.kode_kelas, c.course_name, r.kode_ruang, ts.hari, ts.jam_mulai, ts.jam_selesai
    FROM class_schedules cs
    JOIN time_slots ts ON cs.time_slot_id = ts.id
    JOIN class_groups cg ON cs.class_group_id = cg.id
    LEFT JOIN courses c ON cs.mata_kuliah_id = c.id
    LEFT JOIN rooms r ON cs.room_id = r.id
    WHERE cs.semester_id = ? AND cs.room_id IS NOT NULL
    ORDER BY cs.room_id, ts.hari, ts.jam_mulai`).all(semesterId);
  const roomMap = new Map();
  for (const r of roomSlotRows) {
    const key = `${r.room_id}|${r.time_slot_id}`;
    if (!roomMap.has(key)) roomMap.set(key, []);
    roomMap.get(key).push(r);
  }
  for (const [key, rows] of roomMap) {
    if (rows.length > 1) conflicts.push({ type: 'ruang', rows });
  }
  // Kelas bentrok
  const classSlotRows = db.prepare(`SELECT cs.id, c.course_name, d.nama AS dosen_nama, ts.hari, ts.jam_mulai, ts.jam_selesai
    FROM class_schedules cs
    JOIN time_slots ts ON cs.time_slot_id = ts.id
    JOIN class_groups cg ON cs.class_group_id = cg.id
    LEFT JOIN courses c ON cs.mata_kuliah_id = c.id
    LEFT JOIN dosen d ON cs.dosen_id = d.id
    WHERE cs.semester_id = ?
    ORDER BY cs.class_group_id, ts.hari, ts.jam_mulai`).all(semesterId);
  const classMap = new Map();
  for (const r of classSlotRows) {
    const key = `${r.class_group_id}|${r.time_slot_id}`;
    if (!classMap.has(key)) classMap.set(key, []);
    classMap.get(key).push(r);
  }
  for (const [key, rows] of classMap) {
    if (rows.length > 1) conflicts.push({ type: 'kelas', rows });
  }
  res.json({ conflicts, total: conflicts.reduce((s, c) => s + c.rows.length, 0) });
});

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/* ---------- Publish Schedule ---------- */
router.post('/schedule/publish', requireAdmin, async (req, res) => {
  const { semester_id } = req.body || {};
  if (!semester_id) return res.status(400).json({ error: 'Semester wajib diisi.' });
  const semesterId = Number(semester_id);

  const semesterInfo = db.prepare('SELECT semester_number, academic_year FROM semesters WHERE id = ?').get(semesterId);
  if (!semesterInfo) return res.status(404).json({ error: 'Semester tidak ditemukan.' });

  const schedules = db.prepare(`SELECT cs.*, cg.kode_kelas, cg.nama_kelas, c.course_name, d.nama AS dosen_nama,
    r.kode_ruang, ts.hari, ts.jam_mulai, ts.jam_selesai, ts.nama_slot
    FROM class_schedules cs
    JOIN class_groups cg ON cs.class_group_id = cg.id
    LEFT JOIN courses c ON cs.mata_kuliah_id = c.id
    LEFT JOIN dosen d ON cs.dosen_id = d.id
    LEFT JOIN rooms r ON cs.room_id = r.id
    LEFT JOIN time_slots ts ON cs.time_slot_id = ts.id
    WHERE cs.semester_id = ?`).all(semesterId);

  if (!schedules.length) return res.status(400).json({ error: 'Belum ada jadwal untuk semester ini.' });

  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE class_schedules SET is_published = 1, published_at = ?, published_by = ? WHERE semester_id = ?`)
      .run(now, req.user.id, semesterId);
    const info = db.prepare(`INSERT INTO schedule_publish_log (semester_id, total_jadwal, total_kelas, published_by, catatan)
      VALUES (?, ?, ?, ?, ?)`).run(semesterId, schedules.length, new Set(schedules.map(s => s.class_group_id)).size, req.user.id, 'Publish jadwal kuliah');
    db.exec('COMMIT');

    // --- Kirim notifikasi Telegram ke mahasiswa yang terkait ---
    let notifSent = 0;
    let notifFailed = 0;
    try {
      const linkedUsers = db.prepare(`
        SELECT u.id, u.full_name, t.telegram_chat_id
        FROM telegram_links t
        JOIN users u ON u.id = t.user_id
        WHERE t.telegram_chat_id IS NOT NULL
      `).all();

      const semesterLabel = `${semesterInfo.semester_number} ${semesterInfo.academic_year}`;
      const msgLines = [
        '📅 <b>Jadwal Kuliah Baru Telah Diterbitkan!</b>',
        '',
        `Semester: ${escapeHtml(semesterLabel)}`,
        `Total mata kuliah: ${schedules.length}`,
        `Kelas: ${new Set(schedules.map(s => s.kode_kelas)).size}`,
        '',
        'Buka aplikasi Gradify untuk melihat jadwal lengkap Anda.',
        '',
        'Perintah bot: /hariini · /deadline · /ujian · /status'
      ];

      for (const u of linkedUsers) {
        try {
          await sendMessage(u.telegram_chat_id, msgLines.join('\n'));
          notifSent++;
        } catch {
          notifFailed++;
        }
      }
    } catch {
      // Telegram notifikasi bersifat best-effort, jangan gagalkan publish
    }

    res.json({
      ok: true,
      message: 'Jadwal berhasil dipublikasikan.',
      published: schedules.length,
      kelas: new Set(schedules.map(s => s.class_group_id)).size,
      log_id: Number(info.lastInsertRowid),
      notifikasi: { terkirim: notifSent, gagal: notifFailed }
    });
  } catch (err) {
    db.exec('ROLLBACK');
    res.status(500).json({ error: err.message });
  }
});

/* ---------- Unpublish ---------- */
router.post('/schedule/unpublish', requireAdmin, (req, res) => {
  const { semester_id } = req.body || {};
  if (!semester_id) return res.status(400).json({ error: 'Semester wajib diisi.' });
  const changes = db.prepare(`UPDATE class_schedules SET is_published = 0, published_at = NULL, published_by = NULL WHERE semester_id = ?`)
    .run(Number(semester_id)).changes;
  res.json({ ok: true, unpublished: changes, message: changes > 0 ? 'Jadwal diunpublish.' : 'Tidak ada jadwal yang diubah.' });
});

/* ---------- Semester Kampus (untuk Penjadwalan) ---------- */
router.get('/schedule/semesters', requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT s.*, u.full_name AS created_by_name
    FROM semesters s
    LEFT JOIN users u ON s.user_id = u.id
    WHERE s.is_campus = 1
    ORDER BY s.semester_number, s.academic_year`).all();
  res.json({ semesters: rows });
});

router.post('/schedule/semesters', requireAdmin, (req, res) => {
  const { semester_number, academic_year, is_active } = req.body || {};
  if (!semester_number || !academic_year) {
    return res.status(400).json({ error: 'Nomor semester dan tahun akademik wajib diisi.' });
  }
  try {
    const info = db.prepare(`INSERT INTO semesters (user_id, semester_number, academic_year, is_active, is_campus)
      VALUES (?, ?, ?, ?, 1)`).run(req.user.id, Number(semester_number), academic_year, is_active ? 1 : 0);
    res.status(201).json({ id: Number(info.lastInsertRowid), message: 'Semester kampus berhasil ditambahkan.' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/schedule/semesters/:id(\\d+)', requireAdmin, (req, res) => {
  const { semester_number, academic_year, is_active } = req.body || {};
  const id = Number(req.params.id);
  const updates = [], values = [];
  if (semester_number !== undefined) { updates.push('semester_number = ?'); values.push(Number(semester_number)); }
  if (academic_year !== undefined) { updates.push('academic_year = ?'); values.push(academic_year); }
  if (is_active !== undefined) { updates.push('is_active = ?'); values.push(is_active ? 1 : 0); }
  if (!updates.length) return res.status(400).json({ error: 'Tidak ada data yang diubah.' });
  values.push(id);
  try {
    db.prepare(`UPDATE semesters SET ${updates.join(', ')} WHERE id = ? AND is_campus = 1`).run(...values);
    res.json({ ok: true, message: 'Semester kampus berhasil diperbarui.' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/schedule/semesters/:id(\\d+)', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  // Cek apakah masih digunakan oleh class_groups atau class_schedules
  const used = db.prepare('SELECT COUNT(*) AS c FROM class_groups WHERE semester_id = ?').get(id).c;
  if (used > 0) {
    return res.status(400).json({ error: 'Semester masih digunakan oleh data kelas. Hapus kelas terlebih dahulu.' });
  }
  const changes = db.prepare('DELETE FROM semesters WHERE id = ? AND is_campus = 1').run(id).changes;
  res.json({ ok: true, removed: changes > 0, message: changes > 0 ? 'Semester kampus berhasil dihapus.' : 'Semester tidak ditemukan.' });
});

module.exports = router;
