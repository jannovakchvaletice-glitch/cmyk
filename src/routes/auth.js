'use strict';
const express = require('express');
const { db, tx } = require('../db');
const { audit } = require('../audit');
const { createSession, destroySession } = require('../auth');
const { lookupIco } = require('../ares');
const util = require('../util');
const { HttpError } = util;

const router = express.Router();

// Omezení hádání hesel: max. 8 neúspěšných pokusů na IP + e-mail za 15 minut (v paměti procesu)
const failed = new Map();
const WINDOW = 15 * 60 * 1000, MAX_FAILS = 8;
function tooMany(key) {
  const now = Date.now();
  const list = (failed.get(key) || []).filter(t => now - t < WINDOW);
  failed.set(key, list);
  return list.length >= MAX_FAILS;
}

router.post('/login', (req, res) => {
  const email = String(req.body.email || '').trim();
  const key = `${req.ip}|${email.toLowerCase()}`;
  if (tooMany(key)) {
    audit(req, 'auth.login_blocked', 'user', null, { email }, { type: 'anonymous', label: email });
    throw new HttpError(429, 'Příliš mnoho neúspěšných pokusů. Zkuste to znovu za 15 minut.');
  }
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!u || !u.active || !util.verifyPassword(String(req.body.password || ''), u.password_hash)) {
    failed.get(key).push(Date.now());
    audit(req, 'auth.login_failed', 'user', u ? u.id : null, { email }, { type: 'anonymous', label: email });
    throw new HttpError(401, 'Nesprávný e-mail nebo heslo.');
  }
  failed.delete(key);
  db.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE id = ?`).run(u.id);
  createSession(res, u.id);
  audit(req, 'auth.login', 'user', u.id, null, { type: u.role, id: u.id, label: u.email });
  res.json({ ok: true, role: u.role });
});

router.post('/logout', (req, res) => {
  if (req.user) audit(req, 'auth.logout', 'user', req.user.id);
  destroySession(req, res);
  res.json({ ok: true });
});

router.get('/me', (req, res) => {
  if (!req.user) return res.json({ user: null });
  const printer = req.user.printer_id ? db.prepare('SELECT id, name, brand, status FROM printers WHERE id = ?').get(req.user.printer_id) : null;
  res.json({ user: { id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role, printer_role: req.user.role === 'printer' ? req.user.printer_role : undefined }, printer });
});

// Registrace tiskárny: IČO (ověření v ARES) + přístupové údaje
router.post('/register-printer', async (req, res) => {
  const b = req.body || {};
  const ico = String(b.ico || '').replace(/\s+/g, '');
  const email = String(b.email || '').trim();
  const password = String(b.password || '');
  if (!util.validIco(ico)) throw new HttpError(400, 'IČO nemá platný formát.');
  if (!util.isEmail(email)) throw new HttpError(400, 'Zadejte platný e-mail.');
  if (password.length < 8) throw new HttpError(400, 'Heslo musí mít alespoň 8 znaků.');
  if (!b.consent) throw new HttpError(400, 'Je třeba souhlasit s podmínkami pro tiskárny.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'Účet s tímto e-mailem již existuje.');
  if (db.prepare('SELECT 1 FROM printers WHERE ico = ?').get(ico)) throw new HttpError(409, 'Tiskárna s tímto IČO je již registrována.');

  const ares = await lookupIco(ico);
  if (!ares.ok && !ares.unavailable) throw new HttpError(400, ares.error);
  const name = ares.ok ? ares.name : String(b.name || '').trim();
  if (!name) throw new HttpError(400, 'Vyplňte obchodní firmu (ARES je nedostupný).');

  const { printerId, userId } = tx(() => {
    const p = db.prepare(`INSERT INTO printers(ico, dic, name, brand, legal_address, email, phone, ares_verified)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      ico, ares.ok ? ares.dic : (b.dic || null), name, String(b.brand || '').trim() || null,
      ares.ok ? ares.legal_address : (String(b.legal_address || '').trim() || null),
      email, String(b.phone || '').trim() || null, ares.ok ? 1 : 0);
    const printerId = Number(p.lastInsertRowid);
    const u = db.prepare(`INSERT INTO users(email, password_hash, name, role, printer_id) VALUES (?, ?, ?, 'printer', ?)`)
      .run(email, util.hashPassword(password), String(b.contact_name || '').trim() || null, printerId);
    return { printerId, userId: Number(u.lastInsertRowid) };
  });
  createSession(res, userId);
  audit(req, 'printer.register', 'printer', printerId, { ico, ares: ares.ok ? 'verified' : 'unavailable' }, { type: 'printer', id: userId, label: email });
  res.json({ ok: true, printer_id: printerId, ares_verified: !!ares.ok });
});

router.post('/change-password', (req, res) => {
  if (!req.user) throw new HttpError(401, 'Nejste přihlášen(a).');
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!util.verifyPassword(String(req.body.old_password || ''), u.password_hash)) throw new HttpError(400, 'Původní heslo nesouhlasí.');
  const pw = String(req.body.new_password || '');
  if (pw.length < 8) throw new HttpError(400, 'Nové heslo musí mít alespoň 8 znaků.');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(util.hashPassword(pw), u.id);
  audit(req, 'auth.password_change', 'user', u.id);
  res.json({ ok: true });
});

module.exports = router;
