'use strict';
// Zákaznický účet: přihlášení odkazem z e-mailu, historie, oblíbené tiskárny, kredit, doporučení.
const express = require('express');
const { db, getSetting } = require('../db');
const { audit } = require('../audit');
const { sendMail, orderLink, BASE_URL } = require('../mail');
const customers = require('../customers');
const orders = require('../orders');
const util = require('../util');
const { HttpError } = util;

const router = express.Router();
const actor = c => ({ type: 'customer', id: c.id, label: c.email });

// omezení počtu odkazů: max. 5 za 15 minut na e-mail
const sent = new Map();
router.post('/login', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!util.isEmail(email)) throw new HttpError(400, 'Zadejte platný e-mail.');
  const now = Date.now();
  const list = (sent.get(email) || []).filter(t => now - t < 15 * 60e3);
  if (list.length >= 5) throw new HttpError(429, 'Odkaz jsme Vám již několikrát poslali. Zkuste to prosím za 15 minut.');
  list.push(now); sent.set(email, list);
  const c = customers.ensureCustomer(email);
  const t = util.token(24);
  db.prepare('INSERT INTO login_tokens(token, customer_id, expires_at) VALUES (?, ?, ?)').run(t, c.id, new Date(now + 30 * 60e3).toISOString());
  const link = `${BASE_URL}/ucet.html?prihlaseni=${t}`;
  sendMail({ to: email, subject: 'Přihlášení do účtu CMYK.cz', body: `Dobrý den,\n\npro přihlášení klikněte na odkaz (platí 30 minut):\n${link}\n\nPokud jste o přihlášení nežádal(a), zprávu ignorujte.\n\nCMYK.cz` });
  audit(req, 'customer.login_link', 'customer', c.id, null, actor(c));
  // DEMO: e-maily se neodesílají, proto odkaz vracíme rovnou (v produkci nastavit DEMO_LINKS=0)
  res.json({ ok: true, demo_link: process.env.DEMO_LINKS === '0' ? undefined : `/ucet.html?prihlaseni=${t}` });
});

router.post('/verify', (req, res) => {
  const t = String(req.body.token || '');
  const row = db.prepare('SELECT * FROM login_tokens WHERE token = ?').get(t);
  if (!row || row.used_at || row.expires_at < new Date().toISOString()) throw new HttpError(400, 'Odkaz pro přihlášení je neplatný nebo vypršel. Požádejte o nový.');
  db.prepare(`UPDATE login_tokens SET used_at = datetime('now') WHERE token = ?`).run(t);
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(row.customer_id);
  const student = customers.isStudentEmail(c.email) ? 1 : 0;
  db.prepare(`UPDATE customers SET verified_at = COALESCE(verified_at, datetime('now')), last_login_at = datetime('now'), student_verified = MAX(student_verified, ?) WHERE id = ?`).run(student, c.id);
  customers.createCustomerSession(res, c.id);
  audit(req, 'customer.login', 'customer', c.id, { student: !!student }, actor(c));
  res.json({ ok: true, student: !!student });
});

router.post('/logout', (req, res) => {
  if (req.customer) audit(req, 'customer.logout', 'customer', req.customer.id, null, actor(req.customer));
  customers.destroyCustomerSession(req, res);
  res.json({ ok: true });
});

router.get('/me', (req, res) => {
  if (!req.customer) return res.json({ customer: null });
  res.json({ customer: customers.publicCustomer(req.customer) });
});

router.use(customers.requireCustomer);

router.put('/me', (req, res) => {
  const b = req.body || {};
  const c = req.customer;
  if (b.phone !== undefined && b.phone && !util.isPhone(b.phone)) throw new HttpError(400, 'Neplatné telefonní číslo.');
  const name = b.name !== undefined ? (String(b.name).trim().slice(0, 120) || null) : c.name;
  const phone = b.phone !== undefined ? (String(b.phone).trim() || null) : c.phone;
  const sms = b.notify_sms !== undefined ? ([true, 1, '1', 'true'].includes(b.notify_sms) ? 1 : 0) : c.notify_sms;
  db.prepare('UPDATE customers SET name = ?, phone = ?, notify_sms = ? WHERE id = ?').run(name, phone, sms, c.id);
  audit(req, 'customer.update', 'customer', c.id, null, actor(c));
  res.json({ customer: customers.publicCustomer(db.prepare('SELECT * FROM customers WHERE id = ?').get(c.id)) });
});

router.get('/orders', (req, res) => {
  const rows = db.prepare(`SELECT o.code, o.access_token, o.status, o.total, o.created_at, o.pages, o.copies, o.due_at, o.printer_id,
      COALESCE(p.brand, p.name) AS printer_name, l.name AS location_name,
      (SELECT 1 FROM reviews r WHERE r.order_id = o.id) AS reviewed
    FROM orders o JOIN printers p ON p.id = o.printer_id LEFT JOIN locations l ON l.id = o.location_id
    WHERE o.customer_id = ? OR lower(o.contact_email) = lower(?) ORDER BY o.id DESC LIMIT 200`).all(req.customer.id, req.customer.email);
  res.json(rows.map(o => ({ ...o, access_token: undefined, link: orderLink(o).replace(BASE_URL, ''), status_label: orders.STATUS_LABELS[o.status], reviewed: !!o.reviewed })));
});

router.get('/credit', (req, res) => {
  res.json({
    balance: customers.creditBalance(req.customer.id),
    entries: db.prepare('SELECT ts, type, amount, note FROM customer_credit WHERE customer_id = ? ORDER BY id DESC LIMIT 200').all(req.customer.id),
    referral_code: customers.referralCode(req.customer),
    referral_link: `${BASE_URL}/objednat.html?ref=${customers.referralCode(req.customer)}`,
    referred_count: db.prepare('SELECT COUNT(*) c FROM customers WHERE referred_by = ?').get(req.customer.id).c,
    loyalty_pct: Number(getSetting('loyalty_pct') || 0), referral_bonus: Number(getSetting('referral_bonus') || 0),
  });
});

router.get('/favorites', (req, res) => {
  res.json(db.prepare(`SELECT p.id, COALESCE(p.brand, p.name) AS name, p.status FROM favorites f JOIN printers p ON p.id = f.printer_id WHERE f.customer_id = ? ORDER BY f.created_at DESC`).all(req.customer.id));
});
router.post('/favorites/:printerId', (req, res) => {
  const p = db.prepare(`SELECT id FROM printers WHERE id = ? AND status = 'active'`).get(req.params.printerId);
  if (!p) throw new HttpError(404, 'Tiskárna nenalezena.');
  db.prepare('INSERT OR IGNORE INTO favorites(customer_id, printer_id) VALUES (?, ?)').run(req.customer.id, p.id);
  res.json({ ok: true });
});
router.delete('/favorites/:printerId', (req, res) => {
  db.prepare('DELETE FROM favorites WHERE customer_id = ? AND printer_id = ?').run(req.customer.id, req.params.printerId);
  res.json({ ok: true });
});

module.exports = router;
