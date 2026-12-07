'use strict';
// Konzole provozovatele (superadmin)
const express = require('express');
const fs = require('node:fs');
const { db, tx, getSetting, setSetting } = require('../db');
const { audit } = require('../audit');
const { requireRole } = require('../auth');
const orders = require('../orders');
const util = require('../util');
const { sendMail } = require('../mail');
const { HttpError } = util;

const router = express.Router();
router.use(requireRole('admin'));
const str = (v, max = 300) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
const finite = v => (v === '' || v === null || v === undefined || typeof v === 'boolean') ? NaN : Number(String(v).replace(',', '.'));
const toBool = v => v === true || v === 1 || v === '1' || v === 'true';
// LIKE s escapováním zástupných znaků
const like = q => `%${String(q || '').trim().replace(/[\\%_]/g, m => '\\' + m)}%`;
// povolené přechody stavu objednávky v konzoli provozovatele
const ADMIN_TRANSITIONS = {
  pending_payment: ['paid', 'cancelled'],
  paid: ['accepted', 'cancelled'],
  accepted: ['done', 'ready', 'cancelled', 'paid'],
  done: ['ready', 'accepted'],
  ready: ['picked_up', 'done'],
  picked_up: ['ready'],
  cancelled: [],
};

function diff(oldRow, upd) {
  const changed = {};
  for (const [k, v] of Object.entries(upd)) if (v !== undefined && String(oldRow[k] ?? '') !== String(v ?? '')) changed[k] = { from: oldRow[k], to: v };
  return changed;
}
function applyUpdate(table, id, changed, extra = '') {
  if (!Object.keys(changed).length) return;
  const sets = Object.keys(changed).map(k => `${k} = ?`).join(', ');
  db.prepare(`UPDATE ${table} SET ${sets}${extra} WHERE id = ?`).run(...Object.values(changed).map(c => c.to), id);
}

// ---------- přehled ----------
router.get('/dashboard', (_req, res) => {
  const month = new Date().toISOString().slice(0, 7);
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  res.json({
    printers_active: one(`SELECT COUNT(*) c FROM printers WHERE status = 'active'`).c,
    printers_draft: one(`SELECT COUNT(*) c FROM printers WHERE status = 'draft'`).c,
    customers: one('SELECT COUNT(*) c FROM customers').c,
    orders_total: one('SELECT COUNT(*) c FROM orders').c,
    orders_open: one(`SELECT COUNT(*) c FROM orders WHERE status IN ('paid','accepted','done','ready')`).c,
    orders_pending_payment: one(`SELECT COUNT(*) c FROM orders WHERE status = 'pending_payment'`).c,
    month,
    month_gmv: one(`SELECT COALESCE(SUM(total),0) s FROM orders WHERE payment_status = 'paid' AND substr(paid_at,1,7) = ?`, month).s,
    month_commission: one(`SELECT COALESCE(SUM(commission_amount),0) s FROM orders WHERE payment_status = 'paid' AND substr(paid_at,1,7) = ?`, month).s,
    commission_pct: Number(getSetting('commission_pct')),
    uninvoiced_commission: one(`SELECT COALESCE(SUM(commission_amount),0) s FROM orders WHERE payment_status = 'paid' AND invoice_id IS NULL`).s,
    unpaid_invoices: one(`SELECT COALESCE(SUM(commission_amount),0) s FROM invoices WHERE status = 'issued'`).s,
  });
});

// ---------- objednávky ----------
router.get('/orders', (req, res) => {
  const q = like(req.query.q);
  const status = String(req.query.status || '');
  const rows = db.prepare(`SELECT o.*, COALESCE(p.brand, p.name) AS printer_name, l.name AS location_name
    FROM orders o JOIN printers p ON p.id = o.printer_id LEFT JOIN locations l ON l.id = o.location_id
    WHERE (? = '' OR o.status = ?) AND (o.code LIKE ? ESCAPE '\\' OR o.contact_email LIKE ? ESCAPE '\\' OR o.contact_phone LIKE ? ESCAPE '\\' OR COALESCE(o.contact_name,'') LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR COALESCE(p.brand,'') LIKE ? ESCAPE '\\')
    ORDER BY o.id DESC LIMIT 500`).all(status, status, q, q, q, q, q, q);
  res.json(rows.map(o => ({ ...o, status_label: orders.STATUS_LABELS[o.status] })));
});

router.get('/orders/:code', (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE code = ?').get(req.params.code);
  if (!o) throw new HttpError(404, 'Objednávka nenalezena.');
  const out = orders.publicOrder(o);
  out.history = db.prepare(`SELECT * FROM audit_log WHERE entity = 'order' AND entity_id = ? ORDER BY id`).all(o.code);
  out.emails = db.prepare('SELECT * FROM outbox WHERE order_id = ? ORDER BY id').all(o.id);
  res.json(out);
});

router.put('/orders/:code', (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE code = ?').get(req.params.code);
  if (!o) throw new HttpError(404, 'Objednávka nenalezena.');
  const b = req.body || {};
  if (b.contact_email !== undefined && !util.isEmail(b.contact_email)) throw new HttpError(400, 'Neplatný e-mail.');
  const upd = {
    contact_email: b.contact_email !== undefined ? str(b.contact_email) : undefined,
    contact_phone: b.contact_phone !== undefined ? str(b.contact_phone) : undefined,
    contact_name: b.contact_name !== undefined ? str(b.contact_name) : undefined,
    customer_note: b.customer_note !== undefined ? str(b.customer_note, 1000) : undefined,
  };
  if (b.status !== undefined && b.status !== o.status) {
    if (!orders.STATUS_LABELS[b.status]) throw new HttpError(400, 'Neznámý stav.');
    if (!(ADMIN_TRANSITIONS[o.status] || []).includes(b.status)) throw new HttpError(409, `Přechod „${orders.STATUS_LABELS[o.status]}“ → „${orders.STATUS_LABELS[b.status]}“ není povolen.`);
    if (b.status === 'cancelled' && o.invoice_id) throw new HttpError(409, 'Objednávka je již vyfakturována – nejprve stornujte fakturu.');
    if (b.status === 'paid' && o.status === 'pending_payment' && !str(b.reason)) throw new HttpError(400, 'Uveďte důvod ručního označení platby (např. ověřeno na výpisu).');
  }
  if (b.total !== undefined) {
    const total = finite(b.total);
    if (!(total >= 0)) throw new HttpError(400, 'Neplatná cena.');
    upd.total = util.round2(total);
    upd.commission_amount = util.round2(total * o.commission_pct / 100);
  }
  if (b.commission_pct !== undefined) {
    const pct = finite(b.commission_pct);
    if (!(pct >= 0 && pct <= 100)) throw new HttpError(400, 'Neplatná provize.');
    upd.commission_pct = pct;
    upd.commission_amount = util.round2((upd.total ?? o.total) * pct / 100);
  }
  if ((upd.total !== undefined || upd.commission_pct !== undefined) && o.invoice_id) throw new HttpError(409, 'Objednávka je již vyfakturována – cenu ani provizi nelze měnit.');
  const changed = diff(o, upd);
  applyUpdate('orders', o.id, changed, `, updated_at = datetime('now')`);
  if (Object.keys(changed).length) audit(req, 'admin.order_update', 'order', o.code, changed);
  if (b.status && b.status !== o.status) {
    orders.setStatus(req, orders.getOrder(o.id), b.status, { reason: str(b.reason) || 'Změněno administrátorem' });
  }
  res.json({ ok: true });
});

router.post('/orders/:code/messages', (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE code = ?').get(req.params.code);
  if (!o) throw new HttpError(404, 'Objednávka nenalezena.');
  orders.addMessage(req, o, 'admin', req.body.body);
  res.json({ ok: true });
});

router.get('/orders/:code/files/:id', (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE code = ?').get(req.params.code);
  const f = o && db.prepare('SELECT * FROM files WHERE id = ? AND order_id = ?').get(req.params.id, o.id);
  if (!f) throw new HttpError(404, 'Soubor nenalezen.');
  audit(req, 'order.file_download', 'order', o.code, { file: f.original_name });
  res.type('application/pdf');
  fs.createReadStream(f.pdf_path).pipe(res);
});

// ---------- tiskárny ----------
router.get('/printers', (_req, res) => {
  res.json(db.prepare(`SELECT p.*,
      (SELECT COUNT(*) FROM locations l WHERE l.printer_id = p.id) AS locations_count,
      (SELECT COUNT(*) FROM orders o WHERE o.printer_id = p.id) AS orders_count,
      (SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.printer_id = p.id AND o.payment_status = 'paid') AS gmv,
      (SELECT email FROM users u WHERE u.printer_id = p.id ORDER BY id LIMIT 1) AS login_email
    FROM printers p ORDER BY p.id DESC`).all());
});

router.get('/printers/:id', (req, res) => {
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(req.params.id);
  if (!p) throw new HttpError(404, 'Tiskárna nenalezena.');
  res.json({
    ...p,
    users: db.prepare('SELECT id, email, name, active, last_login_at FROM users WHERE printer_id = ?').all(p.id),
    locations: db.prepare('SELECT * FROM locations WHERE printer_id = ?').all(p.id),
    prices: db.prepare('SELECT * FROM price_items WHERE printer_id = ?').all(p.id),
    bindings: db.prepare('SELECT * FROM binding_items WHERE printer_id = ?').all(p.id),
    invoices: db.prepare('SELECT * FROM invoices WHERE printer_id = ? ORDER BY period DESC').all(p.id),
  });
});

router.put('/printers/:id', (req, res) => {
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(req.params.id);
  if (!p) throw new HttpError(404, 'Tiskárna nenalezena.');
  const b = req.body || {};
  const upd = {};
  for (const k of ['name', 'brand', 'legal_address', 'email', 'phone', 'web', 'description', 'dic']) if (b[k] !== undefined) upd[k] = str(b[k], 2000);
  if (b.status !== undefined) {
    if (!['draft', 'active', 'suspended'].includes(b.status)) throw new HttpError(400, 'Neplatný stav.');
    upd.status = b.status;
  }
  if (b.commission_pct !== undefined) {
    if (b.commission_pct === '' || b.commission_pct === null) upd.commission_pct = null;
    else {
      const n = finite(b.commission_pct);
      if (!(n >= 0 && n <= 100)) throw new HttpError(400, 'Provize musí být 0–100 %.');
      upd.commission_pct = n;
    }
  }
  if (b.bank_account !== undefined) {
    const bank = str(b.bank_account, 40);
    const iban = bank ? (/^[A-Z]{2}\d{2}/i.test(bank) ? bank.replace(/\s+/g, '').toUpperCase() : util.czAccountToIban(bank)) : null;
    if (bank && (!iban || !util.validIban(iban))) throw new HttpError(400, 'Neplatný bankovní účet.');
    upd.bank_account = bank; upd.iban = iban;
  }
  if ('name' in upd && !upd.name) throw new HttpError(400, 'Obchodní firma nesmí být prázdná.');
  const changed = diff(p, upd);
  applyUpdate('printers', p.id, changed, `, updated_at = datetime('now')`);
  if (Object.keys(changed).length) audit(req, 'admin.printer_update', 'printer', p.id, changed);
  res.json({ ok: true });
});

router.post('/printers/:id/reset-password', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE printer_id = ? ORDER BY id LIMIT 1').get(req.params.id);
  if (!u) throw new HttpError(404, 'Tiskárna nemá uživatelský účet.');
  const pw = util.randomCode(10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(util.hashPassword(pw), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  sendMail({ to: u.email, printerId: Number(req.params.id), subject: 'CMYK.cz – nové heslo', body: `Vaše heslo bylo administrátorem resetováno. Nové dočasné heslo: ${pw}\nPo přihlášení si jej prosím změňte.` });
  audit(req, 'admin.printer_password_reset', 'user', u.id, { printer_id: Number(req.params.id) });
  res.json({ ok: true, email: u.email });
});

// ---------- zákazníci ----------
router.get('/customers', (req, res) => {
  const q = like(req.query.q);
  res.json(db.prepare(`SELECT c.*, COUNT(o.id) AS orders_count, COALESCE(SUM(CASE WHEN o.payment_status='paid' THEN o.total END),0) AS spent, MAX(o.created_at) AS last_order_at
    FROM customers c LEFT JOIN orders o ON o.customer_id = c.id
    WHERE c.email LIKE ? ESCAPE '\\' OR COALESCE(c.phone,'') LIKE ? ESCAPE '\\' OR COALESCE(c.name,'') LIKE ? ESCAPE '\\'
    GROUP BY c.id ORDER BY c.id DESC LIMIT 500`).all(q, q, q));
});

router.get('/customers/:id', (req, res) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!c) throw new HttpError(404, 'Zákazník nenalezen.');
  c.orders = db.prepare('SELECT code, status, total, created_at FROM orders WHERE customer_id = ? ORDER BY id DESC').all(c.id)
    .map(o => ({ ...o, status_label: orders.STATUS_LABELS[o.status] }));
  res.json(c);
});

router.put('/customers/:id', (req, res) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!c) throw new HttpError(404, 'Zákazník nenalezen.');
  const b = req.body || {};
  if (b.email !== undefined && !util.isEmail(b.email)) throw new HttpError(400, 'Neplatný e-mail.');
  if (b.email && b.email.toLowerCase() !== c.email.toLowerCase() && db.prepare('SELECT 1 FROM customers WHERE email = ?').get(b.email)) throw new HttpError(409, 'Zákazník s tímto e-mailem již existuje.');
  const changed = diff(c, { email: b.email !== undefined ? str(b.email) : undefined, phone: b.phone !== undefined ? str(b.phone) : undefined, name: b.name !== undefined ? str(b.name) : undefined, note: b.note !== undefined ? str(b.note, 2000) : undefined });
  applyUpdate('customers', c.id, changed);
  if (Object.keys(changed).length) audit(req, 'admin.customer_update', 'customer', c.id, changed);
  res.json({ ok: true });
});

// ---------- uživatelé ----------
router.get('/users', (_req, res) => {
  res.json(db.prepare(`SELECT u.id, u.email, u.name, u.role, u.active, u.printer_id, u.created_at, u.last_login_at, COALESCE(p.brand,p.name) AS printer_name
    FROM users u LEFT JOIN printers p ON p.id = u.printer_id ORDER BY u.id`).all());
});
router.post('/users', (req, res) => {
  const b = req.body || {};
  if (!util.isEmail(b.email)) throw new HttpError(400, 'Neplatný e-mail.');
  if (String(b.password || '').length < 8) throw new HttpError(400, 'Heslo musí mít alespoň 8 znaků.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(b.email)) throw new HttpError(409, 'Uživatel již existuje.');
  const r = db.prepare(`INSERT INTO users(email, password_hash, name, role) VALUES (?, ?, ?, 'admin')`).run(b.email, util.hashPassword(b.password), str(b.name));
  audit(req, 'admin.user_create', 'user', r.lastInsertRowid, { email: b.email, role: 'admin' });
  res.json({ ok: true });
});
router.put('/users/:id', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!u) throw new HttpError(404, 'Uživatel nenalezen.');
  const active = req.body.active !== undefined ? (toBool(req.body.active) ? 1 : 0) : undefined;
  if (active === 0 && u.id === req.user.id) throw new HttpError(400, 'Nemůžete deaktivovat sám sebe.');
  if (active === 0 && u.role === 'admin' && db.prepare(`SELECT COUNT(*) c FROM users WHERE role = 'admin' AND active = 1 AND id <> ?`).get(u.id).c === 0) throw new HttpError(400, 'Nelze zablokovat posledního aktivního administrátora.');
  const changed = diff(u, { active, name: req.body.name !== undefined ? str(req.body.name) : undefined });
  applyUpdate('users', u.id, changed);
  if (changed.active && !changed.active.to) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  if (Object.keys(changed).length) audit(req, 'admin.user_update', 'user', u.id, changed);
  res.json({ ok: true });
});

// ---------- nastavení ----------
router.get('/settings', (_req, res) => {
  res.json(Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value])));
});
router.put('/settings', (req, res) => {
  const b = req.body || {};
  const next = {};
  if (b.commission_pct !== undefined) {
    const n = finite(b.commission_pct);
    if (!(n >= 0 && n <= 100)) throw new HttpError(400, 'Provize musí být číslo v rozmezí 0–100 %.');
    next.commission_pct = String(n);
  }
  if (b.invoice_due_days !== undefined) {
    const n = finite(b.invoice_due_days);
    if (!(Number.isInteger(n) && n >= 1 && n <= 90)) throw new HttpError(400, 'Splatnost musí být celé číslo 1–90 dní.');
    next.invoice_due_days = String(n);
  }
  const changed = {};
  for (const [k, v] of Object.entries(next)) if (getSetting(k) !== v) changed[k] = { from: getSetting(k), to: v };
  tx(() => { for (const [k, c] of Object.entries(changed)) setSetting(k, c.to); });
  if (Object.keys(changed).length) audit(req, 'admin.settings_update', 'settings', null, changed);
  res.json({ ok: true });
});

// ---------- provize a fakturace ----------
router.get('/commissions', (req, res) => {
  const period = /^\d{4}-\d{2}$/.test(req.query.period || '') ? req.query.period : new Date().toISOString().slice(0, 7);
  const rows = db.prepare(`SELECT p.id AS printer_id, COALESCE(p.brand,p.name) AS printer_name, p.name AS legal_name, p.ico,
      COUNT(o.id) AS orders_count, COALESCE(SUM(o.total),0) AS base_amount, COALESCE(SUM(o.commission_amount),0) AS commission_amount,
      SUM(CASE WHEN o.invoice_id IS NULL THEN 1 ELSE 0 END) AS uninvoiced,
      (SELECT i.id FROM invoices i WHERE i.printer_id = p.id AND i.period = ? AND i.status <> 'cancelled') AS invoice_id,
      (SELECT i.number FROM invoices i WHERE i.printer_id = p.id AND i.period = ? AND i.status <> 'cancelled') AS invoice_number,
      (SELECT i.status FROM invoices i WHERE i.printer_id = p.id AND i.period = ? AND i.status <> 'cancelled') AS invoice_status
    FROM orders o JOIN printers p ON p.id = o.printer_id
    WHERE o.payment_status = 'paid' AND substr(o.paid_at,1,7) = ?
    GROUP BY p.id ORDER BY commission_amount DESC`).all(period, period, period, period);
  res.json({ period, rows });
});

router.post('/invoices', (req, res) => {
  const period = String(req.body.period || '');
  const printerId = Number(req.body.printer_id);
  if (!/^\d{4}-\d{2}$/.test(period)) throw new HttpError(400, 'Neplatné období.');
  if (period >= new Date().toISOString().slice(0, 7) && !req.body.force) throw new HttpError(400, 'Období ještě neskončilo. Fakturovat lze až uplynulý měsíc (v demu lze vynutit).');
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(printerId);
  if (!p) throw new HttpError(404, 'Tiskárna nenalezena.');
  if (db.prepare(`SELECT 1 FROM invoices WHERE printer_id = ? AND period = ? AND status <> 'cancelled'`).get(printerId, period)) throw new HttpError(409, 'Faktura za toto období již existuje.');
  const agg = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(total),0) base, COALESCE(SUM(commission_amount),0) comm FROM orders
    WHERE printer_id = ? AND payment_status = 'paid' AND invoice_id IS NULL AND substr(paid_at,1,7) = ?`).get(printerId, period);
  if (!agg.c) throw new HttpError(400, 'Za období nejsou žádné nevyfakturované objednávky.');
  const inv = tx(() => {
    const seq = db.prepare(`SELECT COUNT(*) c FROM invoices WHERE substr(number,1,6) = ?`).get(period.replace('-', '')).c + 1;
    const number = period.replace('-', '') + String(seq).padStart(4, '0');
    const due = new Date(Date.now() + Number(getSetting('invoice_due_days') || 14) * 864e5).toISOString().slice(0, 10);
    const r = db.prepare(`INSERT INTO invoices(number, printer_id, period, orders_count, base_amount, commission_amount, due_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(number, printerId, period, agg.c, util.round2(agg.base), util.round2(agg.comm), due);
    const id = Number(r.lastInsertRowid);
    db.prepare(`UPDATE orders SET invoice_id = ? WHERE printer_id = ? AND payment_status = 'paid' AND invoice_id IS NULL AND substr(paid_at,1,7) = ?`).run(id, printerId, period);
    return db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
  });
  sendMail({ to: p.email, printerId: p.id, subject: `Faktura č. ${inv.number} – provize CMYK.cz za ${period}`,
    body: `Dobrý den,\n\nzasíláme fakturu č. ${inv.number} za zprostředkování objednávek v období ${period}.\nPočet objednávek: ${inv.orders_count}\nObrat: ${inv.base_amount.toFixed(2)} Kč\nProvize k úhradě: ${inv.commission_amount.toFixed(2)} Kč\nSplatnost: ${inv.due_at}\n\nCMYK.cz` });
  for (const o of db.prepare('SELECT code FROM orders WHERE invoice_id = ?').all(inv.id)) audit(req, 'order.invoiced', 'order', o.code, { invoice: inv.number });
  audit(req, 'invoice.issue', 'invoice', inv.number, { printer_id: printerId, period, amount: inv.commission_amount });
  res.json(inv);
});

router.get('/invoices', (_req, res) => {
  res.json(db.prepare(`SELECT i.*, COALESCE(p.brand,p.name) AS printer_name, p.ico FROM invoices i JOIN printers p ON p.id = i.printer_id ORDER BY i.id DESC`).all());
});

router.get('/invoices/:id', (req, res) => {
  const inv = db.prepare(`SELECT i.*, p.name AS legal_name, p.ico, p.dic, p.legal_address FROM invoices i JOIN printers p ON p.id = i.printer_id WHERE i.id = ?`).get(req.params.id);
  if (!inv) throw new HttpError(404, 'Faktura nenalezena.');
  inv.orders = db.prepare('SELECT code, paid_at, total, commission_pct, commission_amount FROM orders WHERE invoice_id = ? ORDER BY paid_at').all(inv.id);
  res.json(inv);
});

router.put('/invoices/:id', (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) throw new HttpError(404, 'Faktura nenalezena.');
  const status = req.body.status;
  if (!['issued', 'paid', 'cancelled'].includes(status)) throw new HttpError(400, 'Neplatný stav faktury.');
  if (status === 'issued' || inv.status !== 'issued') throw new HttpError(409, 'Změnit lze jen vystavenou fakturu, a to na „uhrazeno“ nebo „stornováno“.');
  if (status === 'cancelled') for (const o of db.prepare('SELECT code FROM orders WHERE invoice_id = ?').all(inv.id)) audit(req, 'order.invoice_released', 'order', o.code, { invoice: inv.number });
  tx(() => {
    db.prepare(`UPDATE invoices SET status = ?, paid_at = ? WHERE id = ?`).run(status, status === 'paid' ? new Date().toISOString() : null, inv.id);
    if (status === 'cancelled') db.prepare('UPDATE orders SET invoice_id = NULL WHERE invoice_id = ?').run(inv.id);
  });
  audit(req, 'invoice.status', 'invoice', inv.number, { from: inv.status, to: status });
  res.json({ ok: true });
});

// ---------- audit a e-maily ----------
router.get('/audit', (req, res) => {
  const q = like(req.query.q);
  const limit = Math.min(parseInt(req.query.limit, 10) || 300, 2000);
  res.json(db.prepare(`SELECT * FROM audit_log WHERE action LIKE ? ESCAPE '\\' OR COALESCE(entity_id,'') LIKE ? ESCAPE '\\' OR COALESCE(actor_label,'') LIKE ? ESCAPE '\\' OR COALESCE(details,'') LIKE ? ESCAPE '\\'
    ORDER BY id DESC LIMIT ?`).all(q, q, q, q, limit));
});

router.get('/outbox', (_req, res) => {
  res.json(db.prepare('SELECT * FROM outbox ORDER BY id DESC LIMIT 300').all());
});

module.exports = router;
