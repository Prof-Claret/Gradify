/**
 * API pengingat Telegram — semua endpoint membutuhkan sesi mahasiswa.
 * Token bot tidak pernah dikirim ke frontend.
 */
const express = require('express');
const { requireAuth } = require('./auth');
const {
  isConfigured,
  isFeatureEnabled,
  getStatus,
  createLinkCode,
  unlink,
  updatePreferences,
  sendTestMessage
} = require('../utils/telegram');

const router = express.Router();

router.get('/status', requireAuth, (req, res) => {
  res.json({ telegram: getStatus(req.user.id) });
});

router.post('/link', requireAuth, (req, res) => {
  if (!isConfigured()) {
    return res.status(503).json({
      error: 'Fitur Telegram belum dikonfigurasi. Administrator perlu mengatur TELEGRAM_BOT_TOKEN di server.'
    });
  }
  if (!isFeatureEnabled()) {
    return res.status(403).json({ error: 'Fitur pengingat Telegram sedang dinonaktifkan oleh administrator.' });
  }

  try {
    const link = createLinkCode(req.user.id);
    res.json({ ok: true, ...link });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/link', requireAuth, (req, res) => {
  const removed = unlink(req.user.id);
  res.json({
    ok: true,
    removed,
    message: removed
      ? 'Akun Telegram berhasil diputuskan. Anda tidak akan menerima pengingat lagi.'
      : 'Akun Telegram memang belum terhubung.'
  });
});

router.put('/preferences', requireAuth, (req, res) => {
  try {
    const link = updatePreferences(req.user.id, req.body || {});
    res.json({
      ok: true,
      preferences: {
        daily_agenda: Boolean(link.daily_agenda),
        deadline_alerts: Boolean(link.deadline_alerts),
        exam_alerts: Boolean(link.exam_alerts),
        attendance_alerts: Boolean(link.attendance_alerts),
        daily_time: link.daily_time,
        timezone: link.timezone
      },
      message: 'Preferensi pengingat Telegram disimpan.'
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/test', requireAuth, async (req, res) => {
  if (!isConfigured()) {
    return res.status(503).json({ error: 'Fitur Telegram belum dikonfigurasi oleh administrator.' });
  }
  if (!isFeatureEnabled()) {
    return res.status(403).json({ error: 'Fitur pengingat Telegram sedang dinonaktifkan oleh administrator.' });
  }

  try {
    await sendTestMessage(req.user.id);
    res.json({ ok: true, message: 'Pesan tes berhasil dikirim ke Telegram.' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
