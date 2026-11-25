/**
 * Integration tests for Jadwal Kuliah (Class Schedule) feature.
 * Uses an isolated temporary SQLite database.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gradify-schedule-test-'));
process.env.GRADIFY_DB_PATH = path.join(TMP_DIR, 'gradify.db');

const { router: authRouter } = require('../server/routes/auth');
const academicsRouter = require('../server/routes/academics');
const adminRouter = require('../server/routes/admin');
const { db } = require('../server/db');

const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);
app.use('/api/academics', academicsRouter);
app.use('/api/admin', adminRouter);

let server;
let baseUrl;
let adminToken;
let studentToken;
let adminId;
let studentId;
let semesterId;
let classId;
let roomId;
let slotId;

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

async function apiFetch(url, options = {}, token = adminToken) {
  const res = await fetch(`${baseUrl}${url}`, {
    ...options,
    headers: { ...authHeaders(token), ...(options.headers || {}) }
  });
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  return { res, data };
}

function json(url, method, body, token = adminToken) {
  return apiFetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  }, token);
}

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  // Create admin user
  const adminInfo = db.prepare('INSERT INTO users (email, password_hash, salt, full_name, is_admin) VALUES (?, ?, ?, ?, 1)')
    .run('admin@schedule.local', 'hash', 'salt', 'Admin Schedule');
  adminId = Number(adminInfo.lastInsertRowid);
  adminToken = `admin-sched-${adminId}-${Date.now()}`;
  db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))")
    .run(adminToken, adminId);

  // Create student user
  const studentInfo = db.prepare('INSERT INTO users (email, password_hash, salt, full_name) VALUES (?, ?, ?, ?)')
    .run('student@schedule.local', 'hash', 'salt', 'Mahasiswa Jadwal');
  studentId = Number(studentInfo.lastInsertRowid);
  studentToken = `student-sched-${studentId}-${Date.now()}`;
  db.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))")
    .run(studentToken, studentId);

  // Create semester for admin
  const semInfo = db.prepare("INSERT INTO semesters (user_id, semester_number, academic_year, is_active) VALUES (?, 1, 'Ganjil 2026/2027', 1)")
    .run(adminId);
  semesterId = Number(semInfo.lastInsertRowid);

  // Create semester for student (same attributes so schedule matches)
  db.prepare("INSERT INTO semesters (user_id, semester_number, academic_year, is_active) VALUES (?, 1, 'Ganjil 2026/2027', 1)")
    .run(studentId);

  // Create class group
  const classInfo = db.prepare("INSERT INTO class_groups (kode_kelas, nama_kelas, semester_id, jumlah_mahasiswa) VALUES (?, ?, ?, 30)")
    .run('TI 2024 A', 'Teknik Informatika 2024 A', semesterId);
  classId = Number(classInfo.lastInsertRowid);

  // Create room
  const roomInfo = db.prepare("INSERT INTO rooms (kode_ruang, nama_ruang, kapasitas) VALUES (?, 'Ruang Kuliah 201', 40)")
    .run('R. 201');
  roomId = Number(roomInfo.lastInsertRowid);

  // Create time slot
  const slotInfo = db.prepare("INSERT INTO time_slots (hari, jam_mulai, jam_selesai, nama_slot) VALUES ('Senin', '08:00', '09:40', 'Slot 1')")
    .run();
  slotId = Number(slotInfo.lastInsertRowid);

  // Create a course for the student (for schedule reference)
  const courseInfo = db.prepare("INSERT INTO courses (user_id, semester_id, course_code, course_name, sks, day, start_time, end_time) VALUES (?, ?, 'TI101', 'Matematika Diskrit', 3, 'Senin', '08:00', '09:40')")
    .run(studentId, semesterId);
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

test('admin CRUD: class groups', async () => {
  // Create a new class for this test (don't use classId from before to avoid cross-test dependency)
  const created = await json('/api/admin/schedule/classes', 'POST', {
    kode_kelas: 'TI 2024 B',
    nama_kelas: 'Teknik Informatika 2024 B',
    semester_id: semesterId,
    jumlah_mahasiswa: 25
  });
  assert.equal(created.res.status, 201, 'create class: ' + JSON.stringify(created.data));
  const newClassId = Number(created.data.id);

  const list = await json('/api/admin/schedule/classes?semester_id=' + semesterId);
  assert.equal(list.res.status, 200);
  assert.ok(list.data.classes.some(c => c.kode_kelas === 'TI 2024 B'));

  const updated = await json(`/api/admin/schedule/classes/${newClassId}`, 'PUT', {
    jumlah_mahasiswa: 35
  });
  assert.equal(updated.res.status, 200, 'update class: ' + JSON.stringify(updated.data));

  const del = await json(`/api/admin/schedule/classes/${newClassId}`, 'DELETE');
  assert.equal(del.res.status, 200, 'delete class: ' + JSON.stringify(del.data));
  assert.equal(del.data.removed, true);
});

test('admin CRUD: rooms', async () => {
  const created = await json('/api/admin/schedule/rooms', 'POST', {
    kode_ruang: 'R. 202',
    nama_ruang: 'Ruang Kuliah 202',
    kapasitas: 35,
    gedung: 'Gedung A',
    lantai: 2
  });
  assert.equal(created.res.status, 201);

  const list = await json('/api/admin/schedule/rooms');
  assert.equal(list.res.status, 200);
  assert.ok(list.data.rooms.some(r => r.kode_ruang === 'R. 202'));
});

test('admin CRUD: time slots', async () => {
  const created = await json('/api/admin/schedule/time-slots', 'POST', {
    hari: 'Selasa',
    jam_mulai: '10:00',
    jam_selesai: '11:40',
    nama_slot: 'Slot 2'
  });
  assert.equal(created.res.status, 201);

  const list = await json('/api/admin/schedule/time-slots');
  assert.equal(list.res.status, 200);
  assert.ok(list.data.time_slots.some(s => s.hari === 'Selasa'));
});

test('admin create schedule with conflict detection', async () => {
  // Create first schedule (no conflict)
  const created = await json('/api/admin/schedule/schedules', 'POST', {
    semester_id: semesterId,
    mata_kuliah_id: null,
    dosen_id: null,
    class_group_id: classId,
    room_id: roomId,
    time_slot_id: slotId,
    sks: 3,
    catatan: 'Jadwal resmi'
  });
  assert.equal(created.res.status, 201);

  // Try to create conflicting schedule (same class, same time)
  const conflict = await json('/api/admin/schedule/schedules', 'POST', {
    semester_id: semesterId,
    mata_kuliah_id: null,
    dosen_id: null,
    class_group_id: classId,
    room_id: null,
    time_slot_id: slotId,
    sks: 3,
    catatan: 'Bentrok kelas'
  });
  assert.equal(conflict.res.status, 409);
  assert.match(conflict.data.error, /kelas/i);

  // List schedules
  const list = await json('/api/admin/schedule/schedules?semester_id=' + semesterId);
  assert.equal(list.res.status, 200);
  assert.equal(list.data.schedules.length, 1);
});

test('admin publish and unpublish schedule', async () => {
  const published = await json('/api/admin/schedule/publish', 'POST', {
    semester_id: semesterId
  });
  assert.equal(published.res.status, 200);
  assert.equal(published.data.published, 1);
  assert.ok(published.data.log_id);

  // Unpublish
  const unpublished = await json('/api/admin/schedule/unpublish', 'POST', {
    semester_id: semesterId
  });
  assert.equal(unpublished.res.status, 200);
  assert.equal(unpublished.data.unpublished, 1);
});

test('student can view published schedule', async () => {
  // Publish first
  await json('/api/admin/schedule/publish', 'POST', { semester_id: semesterId });

  const sched = await apiFetch('/api/academics/schedule', {}, studentToken);
  assert.equal(sched.res.status, 200);
  assert.ok(sched.data.schedule.length > 0);
  assert.equal(sched.data.semester.semester_number, 1);
  assert.equal(sched.data.semester.academic_year, 'Ganjil 2026/2027');
});

test('conflict detection endpoint', async () => {
  const conflicts = await json('/api/admin/schedule/conflicts?semester_id=' + semesterId);
  assert.equal(conflicts.res.status, 200);
  assert.ok(Array.isArray(conflicts.data.conflicts));
});

test('admin CRUD: campus semesters', async () => {
  // Create campus semester
  const created = await json('/api/admin/schedule/semesters', 'POST', {
    semester_number: 2,
    academic_year: 'Genap 2026/2027',
    is_active: 1
  });
  assert.equal(created.res.status, 201, 'create campus semester: ' + JSON.stringify(created.data));
  const campusSemesterId = Number(created.data.id);

  // List campus semesters
  const list = await json('/api/admin/schedule/semesters');
  assert.equal(list.res.status, 200);
  assert.ok(list.data.semesters.some(s => s.academic_year === 'Genap 2026/2027' && s.is_campus === 1));

  // Update campus semester
  const updated = await json(`/api/admin/schedule/semesters/${campusSemesterId}`, 'PUT', {
    is_active: 0
  });
  assert.equal(updated.res.status, 200, 'update campus semester: ' + JSON.stringify(updated.data));

  // Try to delete (should succeed since no class_groups reference it yet)
  const del = await json(`/api/admin/schedule/semesters/${campusSemesterId}`, 'DELETE');
  assert.equal(del.res.status, 200, 'delete campus semester: ' + JSON.stringify(del.data));
  assert.equal(del.data.removed, true);
});
