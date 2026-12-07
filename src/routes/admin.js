'use strict';
// Konzole provozovatele (superadmin)
const express = require('express');
const fs = require('node:fs');
const { db, tx, getSetting, setSetting } = require('../db');
const { audit } = require('../audit');
const { requireRole } = require('../auth');
const orders = require('../orders');
const ledger = require('../ledger');
const customers = require('../customers');
const scheduler = require('../scheduler');
const pricing = require('../pricing');
const { lookupIco } = require('../ares');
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
    unpaid_invoices: one(`SELECT COALESCE(SUM(amount_due),0) s FROM invoices WHERE status = 'issued'`).s,
    month_boosts: -one(`SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE type IN ('boost','boost_refund') AND substr(ts,1,7) = ?`, month).s,
    month_platform_discounts: one(`SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE type IN ('platform_discount','platform_discount_reversal') AND substr(ts,1,7) = ?`, month).s,
    month_withheld: one(`SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE type IN ('split_withheld','split_refund') AND substr(ts,1,7) = ?`, month).s,
    receivables: -one(`SELECT COALESCE(SUM(b),0) s FROM (SELECT SUM(amount) b FROM ledger GROUP BY printer_id HAVING b < 0)`).s,
    payables: one(`SELECT COALESCE(SUM(b),0) s FROM (SELECT SUM(amount) b FROM ledger GROUP BY printer_id HAVING b > 0)`).s,
    open_disputes: one(`SELECT COUNT(*) c FROM disputes WHERE status = 'open'`).c,
    open_reports: one(`SELECT COUNT(*) c FROM content_reports WHERE status = 'open'`).c,
    unverified_printers: one(`SELECT COUNT(*) c FROM printers WHERE verified = 0 AND status <> 'suspended'`).c,
  });
});

// ---------- objednávky ----------
router.get('/orders', (req, res) => {
  const q = like(req.query.q);
  const status = String(req.query.status || '');
  const rows = db.prepare(`SELECT o.*, COALESCE(p.brand, p.name) AS printer_name, l.name AS location_name,
      (SELECT d.status FROM disputes d WHERE d.order_id = o.id ORDER BY d.id DESC LIMIT 1) AS dispute_status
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
  if ((upd.total !== undefined || upd.commission_pct !== undefined) && o.status !== 'pending_payment') throw new HttpError(409, 'Cenu a provizi lze měnit jen u nezaplacené objednávky (po zaplacení je provize zapsána na kontě tiskárny).');
  if (upd.total !== undefined && b.commission_pct === undefined) upd.commission_amount = util.round2((upd.total + o.discount_platform) * o.commission_pct / 100);
  if (upd.commission_pct !== undefined) upd.commission_amount = util.round2(((upd.total ?? o.total) + o.discount_platform) * upd.commission_pct / 100);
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
      (SELECT email FROM users u WHERE u.printer_id = p.id ORDER BY id LIMIT 1) AS login_email,
      (SELECT ROUND(COALESCE(SUM(amount),0),2) FROM ledger l WHERE l.printer_id = p.id) AS balance,
      (SELECT ROUND(AVG(stars),2) FROM reviews r WHERE r.printer_id = p.id AND r.status = 'published') AS rating
    FROM printers p ORDER BY p.id DESC`).all());
});

router.get('/printers/:id', (req, res) => {
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(req.params.id);
  if (!p) throw new HttpError(404, 'Tiskárna nenalezena.');
  res.json({
    ...p,
    users: db.prepare('SELECT id, email, name, active, last_login_at, printer_role FROM users WHERE printer_id = ?').all(p.id),
    locations: db.prepare('SELECT * FROM locations WHERE printer_id = ?').all(p.id),
    prices: db.prepare('SELECT * FROM price_items WHERE printer_id = ?').all(p.id),
    bindings: db.prepare('SELECT * FROM binding_items WHERE printer_id = ?').all(p.id),
    invoices: db.prepare('SELECT * FROM invoices WHERE printer_id = ? ORDER BY period DESC').all(p.id),
    balance: ledger.balance(p.id),
    boosts: db.prepare('SELECT * FROM boosts WHERE printer_id = ? ORDER BY id DESC').all(p.id),
    promotions: db.prepare('SELECT * FROM promotions WHERE printer_id = ? ORDER BY id DESC').all(p.id),
    extras: db.prepare('SELECT * FROM extra_items WHERE printer_id = ?').all(p.id),
    closures: db.prepare('SELECT * FROM closures WHERE printer_id = ? ORDER BY date_from DESC').all(p.id),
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
  c.credit = customers.creditBalance(c.id);
  c.credit_entries = db.prepare('SELECT ts, type, amount, note FROM customer_credit WHERE customer_id = ? ORDER BY id DESC').all(c.id);
  c.referred_count = db.prepare('SELECT COUNT(*) n FROM customers WHERE referred_by = ?').get(c.id).n;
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
// číselná nastavení: [min, max, celé číslo?]
const NUM_SETTINGS = {
  commission_pct: [0, 100, false, 'Provize musí být číslo v rozmezí 0–100 %.'],
  commission_min: [0, 1000, false, 'Minimální provize musí být 0–1000 Kč.'],
  invoice_due_days: [1, 90, true, 'Splatnost musí být celé číslo 1–90 dní.'],
  settlement_threshold: [0, 100000, false, 'Práh vyúčtování musí být 0–100 000 Kč.'],
  credit_limit: [0, 1000000, false, 'Limit dluhu musí být 0–1 000 000 Kč.'],
  boost_top_price: [0, 100000, false, 'Neplatná cena TOP pozice.'],
  boost_highlight_price: [0, 100000, false, 'Neplatná cena zvýraznění.'],
  boost_top_slots: [1, 20, true, 'Počet TOP pozic ve městě musí být 1–20.'],
  boost_days: [1, 365, true, 'Délka propagace musí být 1–365 dní.'],
  loyalty_pct: [0, 20, false, 'Věrnostní kredit musí být 0–20 %.'],
  referral_bonus: [0, 1000, false, 'Odměna za doporučení musí být 0–1000 Kč.'],
  referral_welcome: [0, 1000, false, 'Uvítací sleva musí být 0–1000 Kč.'],
  credit_max_pct: [0, 100, false, 'Max. podíl kreditu musí být 0–100 %.'],
  retention_days: [1, 3650, true, 'Doba uchování souborů musí být 1–3650 dní.'],
  pending_cancel_hours: [0, 720, true, 'Lhůta pro zaplacení musí být 0–720 hodin (0 = nerušit).'],
};
router.put('/settings', (req, res) => {
  const b = req.body || {};
  const next = {};
  for (const [k, [min, max, int, msg]] of Object.entries(NUM_SETTINGS)) {
    if (b[k] === undefined) continue;
    const n = finite(b[k]);
    if (!(n >= min && n <= max) || (int && !Number.isInteger(n))) throw new HttpError(400, msg);
    next[k] = String(n);
  }
  if (b.platform_account !== undefined) {
    const acc = str(b.platform_account, 40);
    if (acc) {
      const iban = /^[A-Z]{2}\d{2}/i.test(acc) ? acc.replace(/\s+/g, '').toUpperCase() : util.czAccountToIban(acc);
      if (!iban || !util.validIban(iban)) throw new HttpError(400, 'Účet provozovatele není platný.');
      next.platform_account = acc; next.platform_iban = iban;
    } else { next.platform_account = ''; next.platform_iban = ''; }
  }
  if (b.reminder_hours !== undefined) {
    const list = String(b.reminder_hours).split(',').map(x => x.trim()).filter(Boolean);
    if (!list.length || list.length > 5 || list.some(x => !/^\d{1,4}$/.test(x) || +x < 1)) throw new HttpError(400, 'Připomínky zadejte jako hodiny oddělené čárkou, např. 24,72.');
    next.reminder_hours = list.join(',');
  }
  if (b.student_domains !== undefined) {
    const list = String(b.student_domains).split(/[,\s]+/).map(x => x.trim().toLowerCase()).filter(Boolean);
    if (list.some(d => !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))) throw new HttpError(400, 'Neplatná doména v seznamu studentských domén.');
    next.student_domains = list.join(',');
  }
  const changed = {};
  for (const [k, v] of Object.entries(next)) if (getSetting(k) !== v) changed[k] = { from: getSetting(k), to: v };
  tx(() => { for (const [k, c] of Object.entries(changed)) setSetting(k, c.to); });
  if (Object.keys(changed).length) audit(req, 'admin.settings_update', 'settings', null, changed);
  res.json({ ok: true });
});

// ---------- provize, konto tiskáren a měsíční vyúčtování ----------
router.get('/commissions', (req, res) => {
  const period = /^\d{4}-\d{2}$/.test(req.query.period || '') ? req.query.period : new Date().toISOString().slice(0, 7);
  const rows = db.prepare(`SELECT p.id AS printer_id, COALESCE(p.brand,p.name) AS printer_name, p.name AS legal_name, p.ico,
      (SELECT COUNT(*) FROM orders o WHERE o.printer_id = p.id AND o.payment_status = 'paid' AND substr(o.paid_at,1,7) = ?) AS orders_count,
      (SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.printer_id = p.id AND o.payment_status = 'paid' AND substr(o.paid_at,1,7) = ?) AS base_amount,
      (SELECT COALESCE(SUM(commission_amount),0) FROM orders o WHERE o.printer_id = p.id AND o.payment_status = 'paid' AND substr(o.paid_at,1,7) = ?) AS commission_amount,
      (SELECT COALESCE(SUM(amount),0) FROM ledger l WHERE l.printer_id = p.id AND l.type IN ('split_withheld','split_refund') AND substr(l.ts,1,7) = ?) AS withheld_amount,
      (SELECT COALESCE(SUM(amount),0) FROM ledger l WHERE l.printer_id = p.id) AS balance,
      (SELECT COUNT(*) FROM ledger l WHERE l.printer_id = p.id AND l.statement_id IS NULL AND substr(l.ts,1,7) <= ?) AS uninvoiced,
      (SELECT i.id FROM invoices i WHERE i.printer_id = p.id AND i.period = ? AND i.status <> 'cancelled') AS invoice_id,
      (SELECT i.number FROM invoices i WHERE i.printer_id = p.id AND i.period = ? AND i.status <> 'cancelled') AS invoice_number,
      (SELECT i.status FROM invoices i WHERE i.printer_id = p.id AND i.period = ? AND i.status <> 'cancelled') AS invoice_status,
      (SELECT i.amount_due FROM invoices i WHERE i.printer_id = p.id AND i.period = ? AND i.status <> 'cancelled') AS amount_due
    FROM printers p ORDER BY commission_amount DESC, p.id`).all(period, period, period, period, period, period, period, period, period)
    .filter(r => r.orders_count || r.uninvoiced || r.invoice_id || Math.abs(r.balance) > 0.004)
    .map(r => ({ ...r, balance: util.round2(r.balance) }));
  res.json({ period, rows, threshold: Number(getSetting('settlement_threshold') || 0) });
});

function issueStatement(req, printerId, period) {
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(printerId);
  if (!p) throw new HttpError(404, 'Tiskárna nenalezena.');
  if (db.prepare(`SELECT 1 FROM invoices WHERE printer_id = ? AND period = ? AND status <> 'cancelled'`).get(printerId, period)) throw new HttpError(409, 'Vyúčtování za toto období již existuje.');
  const entries = db.prepare(`SELECT * FROM ledger WHERE printer_id = ? AND statement_id IS NULL AND substr(ts,1,7) <= ?`).all(printerId, period);
  if (!entries.length) throw new HttpError(400, 'Za období nejsou žádné nevyúčtované pohyby na kontě tiskárny.');
  const sum = types => util.round2(entries.filter(e => types.includes(e.type)).reduce((a, e) => a + e.amount, 0));
  const commission = -sum(['commission', 'commission_reversal']);
  const withheld = sum(['split_withheld', 'split_refund']);
  const boosts = -sum(['boost', 'boost_refund']);
  const platDisc = sum(['platform_discount', 'platform_discount_reversal']);
  const other = sum(['topup', 'settlement_payment', 'payout', 'adjustment']);
  const balanceAfter = util.round2(db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE printer_id = ? AND substr(ts,1,7) <= ?`).get(printerId, period).s);
  const threshold = Number(getSetting('settlement_threshold') || 0);
  const due = balanceAfter < 0 && -balanceAfter >= threshold ? -balanceAfter : 0;
  const orderIds = [...new Set(entries.filter(e => e.order_id && e.type === 'commission').map(e => e.order_id))];
  // obrat a počet objednávek bez zrušených (vrácených) objednávek – jejich provize je v deníku stornována
  const countedIds = orderIds.length ? db.prepare(`SELECT id FROM orders WHERE status <> 'cancelled' AND id IN (${orderIds.map(() => '?').join(',')})`).all(...orderIds).map(r => r.id) : [];
  const gmv = countedIds.length ? db.prepare(`SELECT COALESCE(SUM(total),0) s FROM orders WHERE id IN (${countedIds.map(() => '?').join(',')})`).get(...countedIds).s : 0;
  return tx(() => {
    const seq = db.prepare(`SELECT COUNT(*) c FROM invoices WHERE substr(number,1,6) = ?`).get(period.replace('-', '')).c + 1;
    const number = period.replace('-', '') + String(seq).padStart(4, '0');
    const dueAt = new Date(Date.now() + Number(getSetting('invoice_due_days') || 14) * 864e5).toISOString().slice(0, 10);
    const r = db.prepare(`INSERT INTO invoices(number, printer_id, period, orders_count, base_amount, commission_amount, due_at, status, kind,
        withheld_amount, boost_amount, platform_discount_amount, other_amount, balance_after, amount_due) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'statement', ?, ?, ?, ?, ?, ?)`)
      .run(number, printerId, period, countedIds.length, util.round2(gmv), commission, due ? dueAt : null, due ? 'issued' : 'settled',
        withheld, boosts, platDisc, other, balanceAfter, util.round2(due));
    const id = Number(r.lastInsertRowid);
    db.prepare(`UPDATE ledger SET statement_id = ? WHERE id IN (${entries.map(() => '?').join(',')})`).run(id, ...entries.map(e => e.id));
    for (const oid of orderIds) db.prepare('UPDATE orders SET invoice_id = ? WHERE id = ? AND invoice_id IS NULL').run(id, oid);
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
    const plat = ledger.platformAccount();
    const f = n => n.toFixed(2).replace('.', ',') + ' Kč';
    sendMail({ to: p.email, printerId: p.id, subject: `Vyúčtování CMYK.cz č. ${inv.number} za ${period}${due ? ' – k úhradě ' + f(due) : ' – vyrovnáno'}`,
      body: `Dobrý den,\n\nzasíláme měsíční vyúčtování (souhrnný daňový doklad) č. ${inv.number} za období ${period}.\n\n`
        + `Objednávek: ${inv.orders_count}, obrat ${f(inv.base_amount)}\nProvize: ${f(commission)}\nPropagace: ${f(boosts)}\n`
        + `Slevy hrazené CMYK.cz (ve Váš prospěch): ${f(platDisc)}\nJiž strženo platební bránou z plateb kartou: ${f(withheld)}\nPředplatné a úhrady: ${f(other)}\n`
        + `Zůstatek konta ke konci období: ${f(balanceAfter)}\n\n`
        + (due ? `K úhradě: ${f(due)} do ${dueAt} na účet ${plat.account || plat.iban}, VS ${inv.number}.\nPlatbu lze také započíst s předplaceným kreditem.`
          : (balanceAfter < 0 ? `Dluh ${f(-balanceAfter)} je nižší než práh ${threshold} Kč – nefakturujeme, převádí se do dalšího období a započte se s platbami kartou.` : 'Nic nedoplácíte.'))
        + '\n\nCMYK.cz' });
    for (const oid of orderIds) audit(req, 'order.invoiced', 'order', db.prepare('SELECT code FROM orders WHERE id = ?').get(oid).code, { invoice: inv.number });
    audit(req, 'invoice.issue', 'invoice', inv.number, { printer_id: printerId, period, commission, amount_due: inv.amount_due });
    return inv;
  });
}
const periodOk = (req, period) => {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new HttpError(400, 'Neplatné období.');
  if (period >= new Date().toISOString().slice(0, 7) && !req.body.force) throw new HttpError(400, 'Období ještě neskončilo. Vyúčtovat lze až uplynulý měsíc (v demu lze vynutit).');
};
router.post('/invoices', (req, res) => {
  const period = String(req.body.period || '');
  periodOk(req, period);
  res.json(issueStatement(req, Number(req.body.printer_id), period));
});
router.post('/invoices/bulk', (req, res) => {
  const period = String(req.body.period || '');
  periodOk(req, period);
  const ids = db.prepare(`SELECT DISTINCT printer_id FROM ledger WHERE statement_id IS NULL AND substr(ts,1,7) <= ?`).all(period).map(r => r.printer_id);
  const out = [];
  for (const id of ids) {
    if (db.prepare(`SELECT 1 FROM invoices WHERE printer_id = ? AND period = ? AND status <> 'cancelled'`).get(id, period)) continue;
    out.push(issueStatement(req, id, period));
  }
  res.json({ issued: out.length, invoices: out });
});

router.get('/invoices', (_req, res) => {
  res.json(db.prepare(`SELECT i.*, COALESCE(p.brand,p.name) AS printer_name, p.ico FROM invoices i JOIN printers p ON p.id = i.printer_id ORDER BY i.id DESC`).all());
});

router.get('/invoices/:id', (req, res) => {
  const inv = db.prepare(`SELECT i.*, p.name AS legal_name, p.ico, p.dic, p.legal_address FROM invoices i JOIN printers p ON p.id = i.printer_id WHERE i.id = ?`).get(req.params.id);
  if (!inv) throw new HttpError(404, 'Vyúčtování nenalezeno.');
  inv.orders = db.prepare(`SELECT code, paid_at, total, commission_pct, commission_amount, payment_method, withheld_amount FROM orders WHERE invoice_id = ? AND status <> 'cancelled' ORDER BY paid_at`).all(inv.id);
  inv.entries = db.prepare(`SELECT l.*, o.code AS order_code FROM ledger l LEFT JOIN orders o ON o.id = l.order_id WHERE l.statement_id = ? ORDER BY l.id`).all(inv.id)
    .map(e => ({ ...e, label: ledger.LEDGER_TYPES[e.type] || e.type }));
  res.json(inv);
});

router.put('/invoices/:id', (req, res) => {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(req.params.id);
  if (!inv) throw new HttpError(404, 'Vyúčtování nenalezeno.');
  const status = req.body.status;
  if (!['issued', 'paid', 'cancelled', 'settled'].includes(status)) throw new HttpError(400, 'Neplatný stav vyúčtování.');
  const allowed = { issued: ['paid', 'cancelled'], settled: ['cancelled'] }[inv.status] || [];
  if (!allowed.includes(status)) throw new HttpError(409, 'Změnit lze jen vystavené vyúčtování (na „uhrazeno“ nebo „stornováno“) nebo vyrovnané (na „stornováno“).');
  if (status === 'cancelled') for (const o of db.prepare('SELECT code FROM orders WHERE invoice_id = ?').all(inv.id)) audit(req, 'order.invoice_released', 'order', o.code, { invoice: inv.number });
  tx(() => {
    db.prepare(`UPDATE invoices SET status = ?, paid_at = ? WHERE id = ?`).run(status, status === 'paid' ? new Date().toISOString() : null, inv.id);
    if (status === 'cancelled') {
      db.prepare('UPDATE orders SET invoice_id = NULL WHERE invoice_id = ?').run(inv.id);
      db.prepare('UPDATE ledger SET statement_id = NULL WHERE statement_id = ?').run(inv.id);
    }
    if (status === 'paid' && inv.amount_due > 0) ledger.post(inv.printer_id, 'settlement_payment', inv.amount_due, { ref: inv.number, note: 'Úhrada vyúčtování' });
  });
  audit(req, 'invoice.status', 'invoice', inv.number, { from: inv.status, to: status });
  res.json({ ok: true });
});

// konto tiskáren
router.get('/ledger', (req, res) => {
  if (req.query.printer_id) {
    const id = Number(req.query.printer_id);
    return res.json({ balance: ledger.balance(id), entries: db.prepare(`SELECT l.*, o.code AS order_code FROM ledger l LEFT JOIN orders o ON o.id = l.order_id WHERE l.printer_id = ? ORDER BY l.id DESC LIMIT 1000`).all(id)
      .map(e => ({ ...e, label: ledger.LEDGER_TYPES[e.type] || e.type })) });
  }
  res.json(db.prepare(`SELECT p.id AS printer_id, COALESCE(p.brand,p.name) AS printer_name, ROUND(COALESCE(SUM(l.amount),0),2) AS balance, COUNT(l.id) AS entries, MAX(l.ts) AS last_ts
    FROM printers p LEFT JOIN ledger l ON l.printer_id = p.id GROUP BY p.id ORDER BY balance`).all());
});
router.post('/ledger', (req, res) => {
  const b = req.body || {};
  const p = db.prepare('SELECT id FROM printers WHERE id = ?').get(b.printer_id);
  if (!p) throw new HttpError(404, 'Tiskárna nenalezena.');
  if (!['adjustment', 'topup', 'payout'].includes(b.type)) throw new HttpError(400, 'Ručně lze zapsat jen úpravu, přijaté předplatné nebo výplatu přeplatku.');
  const amount = finite(b.amount);
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1e6) throw new HttpError(400, 'Neplatná částka.');
  const note = str(b.note, 300);
  if (!note) throw new HttpError(400, 'Uveďte důvod zápisu.');
  const signed = b.type === 'payout' ? -Math.abs(amount) : b.type === 'topup' ? Math.abs(amount) : amount;
  if (b.type === 'payout' && ledger.balance(p.id) < Math.abs(amount)) throw new HttpError(400, 'Vyplatit lze nejvýše kladný zůstatek konta.');
  ledger.post(p.id, b.type, signed, { note });
  audit(req, 'ledger.' + b.type, 'printer', p.id, { amount: signed, note });
  res.json({ ok: true, balance: ledger.balance(p.id) });
});

// propagace
router.get('/boosts', (_req, res) => {
  res.json(db.prepare(`SELECT b.*, COALESCE(p.brand,p.name) AS printer_name FROM boosts b JOIN printers p ON p.id = b.printer_id ORDER BY b.id DESC`).all());
});
router.put('/boosts/:id', (req, res) => {
  const bo = db.prepare('SELECT * FROM boosts WHERE id = ?').get(req.params.id);
  if (!bo) throw new HttpError(404, 'Propagace nenalezena.');
  if (req.body.status !== 'cancelled' || bo.status !== 'active') throw new HttpError(409, 'Zrušit lze jen aktivní propagaci.');
  const now = new Date();
  const refund = toBool(req.body.refund) && new Date(bo.ends_at) > now
    ? util.round2(bo.price * (new Date(bo.ends_at) - now) / (new Date(bo.ends_at) - new Date(bo.starts_at))) : 0;
  tx(() => {
    db.prepare(`UPDATE boosts SET status = 'cancelled', ends_at = ? WHERE id = ?`).run(now.toISOString(), bo.id);
    if (refund > 0) ledger.post(bo.printer_id, 'boost_refund', refund, { ref: 'boost-' + bo.id, note: 'Poměrné vrácení za nevyčerpané dny' });
  });
  audit(req, 'boost.cancel', 'boost', bo.id, { refund });
  res.json({ ok: true, refund });
});

// akce hrazené platformou (kupóny, uvítací slevy)
router.get('/promotions', (_req, res) => {
  res.json(db.prepare(`SELECT pr.*, COALESCE(p.brand,p.name) AS printer_name FROM promotions pr LEFT JOIN printers p ON p.id = pr.printer_id ORDER BY pr.id DESC`).all());
});
router.post('/promotions', (req, res) => {
  const b = req.body || {};
  const v = {
    name: str(b.name, 120), kind: b.kind === 'fixed' ? 'fixed' : 'percent', value: finite(b.value), code: str(b.code, 30) ? str(b.code, 30).toUpperCase() : null,
    min_total: Number(b.min_total || 0), valid_from: str(b.valid_from), valid_to: str(b.valid_to),
    student_only: toBool(b.student_only) ? 1 : 0, first_order_only: toBool(b.first_order_only) ? 1 : 0,
    max_uses: b.max_uses === '' || b.max_uses == null ? null : Number(b.max_uses),
  };
  if (!v.name) throw new HttpError(400, 'Zadejte název akce.');
  if (!(v.value > 0) || (v.kind === 'percent' && v.value > 90)) throw new HttpError(400, 'Sleva musí být kladná (procentní nejvýše 90 %).');
  if (v.code && !/^[A-Z0-9_-]{3,30}$/.test(v.code)) throw new HttpError(400, 'Slevový kód smí obsahovat jen písmena bez diakritiky, číslice, - a _ (3–30 znaků).');
  if (v.code && db.prepare('SELECT 1 FROM promotions WHERE upper(code) = ? AND active = 1').get(v.code)) throw new HttpError(409, 'Tento slevový kód již existuje.');
  if (v.max_uses != null && !(Number.isInteger(v.max_uses) && v.max_uses > 0)) throw new HttpError(400, 'Neplatný počet použití.');
  const cols = Object.keys(v);
  const r = db.prepare(`INSERT INTO promotions(printer_id, ${cols.join(', ')}) VALUES (NULL, ${cols.map(() => '?').join(', ')})`).run(...Object.values(v));
  audit(req, 'promotion.create', 'promotion', r.lastInsertRowid, { ...v, funded_by: 'platform' });
  res.json({ id: Number(r.lastInsertRowid) });
});
router.put('/promotions/:id', (req, res) => {
  const pr = db.prepare('SELECT * FROM promotions WHERE id = ?').get(req.params.id);
  if (!pr) throw new HttpError(404, 'Akce nenalezena.');
  const active = req.body.active !== undefined ? (toBool(req.body.active) ? 1 : 0) : pr.active;
  db.prepare('UPDATE promotions SET active = ? WHERE id = ?').run(active, pr.id);
  audit(req, 'promotion.admin_update', 'promotion', pr.id, { active });
  res.json({ ok: true });
});

// ---------- reklamace ----------
router.get('/disputes', (req, res) => {
  const st = String(req.query.status || '');
  res.json(db.prepare(`SELECT d.*, o.code, o.total, o.refunded_amount, o.contact_email, COALESCE(p.brand,p.name) AS printer_name FROM disputes d JOIN orders o ON o.id = d.order_id JOIN printers p ON p.id = o.printer_id
    WHERE (? = '' OR d.status = ?) ORDER BY d.status = 'open' DESC, d.id DESC`).all(st, st));
});
router.put('/disputes/:id', (req, res) => {
  const d = db.prepare('SELECT * FROM disputes WHERE id = ?').get(req.params.id);
  if (!d) throw new HttpError(404, 'Reklamace nenalezena.');
  if (d.status !== 'open') throw new HttpError(409, 'Reklamace je již uzavřena.');
  const status = req.body.status;
  if (!['resolved', 'rejected'].includes(status)) throw new HttpError(400, 'Zvolte „uznáno“ nebo „zamítnuto“.');
  const resolution = str(req.body.resolution, 2000);
  if (!resolution) throw new HttpError(400, 'Popište způsob vyřízení (bude zasláno zákazníkovi i tiskárně).');
  const o = orders.getOrder(d.order_id);
  const refund = status === 'resolved' ? finite(req.body.refund_amount || 0) : 0;
  if (!(refund >= 0) || refund > o.total - o.refunded_amount + 0.001) throw new HttpError(400, 'Částka k vrácení nesmí přesáhnout zaplacenou cenu.');
  let back = 0;
  tx(() => {
    db.prepare(`UPDATE disputes SET status = ?, resolution = ?, refund_amount = ?, resolved_at = datetime('now') WHERE id = ?`).run(status, resolution, refund, d.id);
    if (refund > 0) {
      db.prepare('UPDATE orders SET refunded_amount = refunded_amount + ? WHERE id = ?').run(refund, o.id);
      back = ledger.onPartialRefund(o, refund);
    }
    db.prepare('INSERT INTO order_messages(order_id, sender, body) VALUES (?, ?, ?)').run(o.id, 'admin', `Reklamace ${status === 'resolved' ? 'uznána' : 'zamítnuta'}: ${resolution}${refund ? ` Vrácená částka: ${refund.toFixed(2)} Kč.` : ''}`);
  });
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(o.printer_id);
  const text = `Reklamace objednávky ${o.code} byla ${status === 'resolved' ? 'uznána' : 'zamítnuta'}.\n\n${resolution}${refund ? `\n\nZákazníkovi bude vrácena částka ${refund.toFixed(2)} Kč (vrací tiskárna; provize se poměrně snižuje o ${back.toFixed(2)} Kč).` : ''}`;
  sendMail({ to: o.contact_email, orderId: o.id, subject: `Vyřízení reklamace objednávky ${o.code}`, body: text });
  sendMail({ to: p.email, orderId: o.id, printerId: p.id, subject: `Vyřízení reklamace objednávky ${o.code}`, body: text });
  audit(req, 'dispute.' + status, 'order', o.code, { dispute_id: d.id, refund, commission_back: back });
  res.json({ ok: true, commission_back: back });
});

// ---------- hodnocení a nahlášený obsah (DSA) ----------
router.get('/reviews', (req, res) => {
  const f = String(req.query.filter || '');
  res.json(db.prepare(`SELECT r.*, o.code AS order_code, COALESCE(p.brand,p.name) AS printer_name FROM reviews r JOIN orders o ON o.id = r.order_id JOIN printers p ON p.id = r.printer_id
    WHERE (? = '' OR (? = 'reported' AND r.reported = 1) OR (? = 'hidden' AND r.status = 'hidden')) ORDER BY r.reported DESC, r.id DESC LIMIT 500`).all(f, f, f));
});
router.put('/reviews/:id', (req, res) => {
  const r = db.prepare('SELECT * FROM reviews WHERE id = ?').get(req.params.id);
  if (!r) throw new HttpError(404, 'Hodnocení nenalezeno.');
  const status = req.body.status;
  if (!['published', 'hidden'].includes(status)) throw new HttpError(400, 'Neplatný stav hodnocení.');
  const reason = str(req.body.reason, 500);
  if (status === 'hidden' && !reason) throw new HttpError(400, 'Uveďte důvod skrytí (odůvodnění dle DSA).');
  db.prepare('UPDATE reviews SET status = ?, reported = 0 WHERE id = ?').run(status, r.id);
  db.prepare(`UPDATE content_reports SET status = 'closed', resolution = ? WHERE entity = 'review' AND entity_id = ? AND status = 'open'`).run(reason || 'ponecháno', r.id);
  audit(req, 'review.moderate', 'review', r.id, { status, reason });
  res.json({ ok: true });
});
router.get('/reports', (_req, res) => {
  res.json(db.prepare(`SELECT * FROM content_reports ORDER BY status = 'open' DESC, id DESC LIMIT 500`).all());
});
router.put('/reports/:id', (req, res) => {
  const r = db.prepare('SELECT * FROM content_reports WHERE id = ?').get(req.params.id);
  if (!r) throw new HttpError(404, 'Hlášení nenalezeno.');
  const resolution = str(req.body.resolution, 1000);
  if (!resolution) throw new HttpError(400, 'Uveďte způsob vyřízení.');
  db.prepare(`UPDATE content_reports SET status = 'closed', resolution = ? WHERE id = ?`).run(resolution, r.id);
  if (r.email) sendMail({ to: r.email, subject: 'Vyřízení Vašeho hlášení obsahu na CMYK.cz', body: `Děkujeme za hlášení. Způsob vyřízení: ${resolution}` });
  audit(req, 'report.close', 'report', r.id, { resolution });
  res.json({ ok: true });
});

// ---------- ověření tiskárny ----------
router.post('/printers/:id/verify', (req, res) => {
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(req.params.id);
  if (!p) throw new HttpError(404, 'Tiskárna nenalezena.');
  const verified = toBool(req.body.verified) ? 1 : 0;
  const note = str(req.body.note, 1000);
  if (verified && !note) throw new HttpError(400, 'Popište, co bylo ověřeno (IČO v ARES, bankovní účet, oprávnění, provozovna).');
  db.prepare(`UPDATE printers SET verified = ?, verified_at = CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END, verification_note = ? WHERE id = ?`).run(verified, verified, note, p.id);
  audit(req, verified ? 'printer.verify' : 'printer.unverify', 'printer', p.id, { note });
  res.json({ ok: true });
});
router.post('/printers/:id/ares-check', async (req, res) => {
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(req.params.id);
  if (!p) throw new HttpError(404, 'Tiskárna nenalezena.');
  if (!p.ico) throw new HttpError(400, 'Tiskárna nemá IČO (fiktivní demo subjekt).');
  const r = await lookupIco(p.ico);
  if (r.ok) {
    db.prepare(`UPDATE printers SET ares_verified = 1, name = ?, dic = COALESCE(?, dic), legal_address = COALESCE(?, legal_address) WHERE id = ?`).run(r.name, r.dic || null, r.legal_address || null, p.id);
    audit(req, 'printer.ares_check', 'printer', p.id, { ok: true, name: r.name });
  } else audit(req, 'printer.ares_check', 'printer', p.id, { ok: false, error: r.error || 'nedostupné' });
  res.json(r);
});

// ---------- hromadné sdělení tiskárnám ----------
router.post('/broadcast', (req, res) => {
  const b = req.body || {};
  const subject = str(b.subject, 200), body = str(b.body, 10000);
  if (!subject || !body) throw new HttpError(400, 'Vyplňte předmět i text sdělení.');
  const status = ['active', 'draft', 'all'].includes(b.status) ? b.status : 'active';
  const city = str(b.city, 80);
  const list = db.prepare(`SELECT DISTINCT p.id, p.email FROM printers p LEFT JOIN locations l ON l.printer_id = p.id
    WHERE p.email IS NOT NULL AND (? = 'all' OR p.status = ?) AND (? IS NULL OR lower(l.city) = lower(?))`).all(status, status, city, city);
  for (const p of list) sendMail({ to: p.email, printerId: p.id, subject, body });
  audit(req, 'admin.broadcast', 'printer', null, { subject, recipients: list.length, status, city });
  res.json({ ok: true, recipients: list.length });
});

// ---------- údržba (plánovač) ----------
router.post('/maintenance/run', (req, res) => {
  const out = scheduler.run();
  audit(req, 'admin.maintenance_run', null, null, out);
  res.json(out);
});

// ---------- přehledy a exporty ----------
router.get('/reports/revenue', (req, res) => {
  const group = ['month', 'city', 'printer'].includes(req.query.group) ? req.query.group : 'month';
  const from = /^\d{4}-\d{2}$/.test(req.query.from || '') ? req.query.from : '0000-00';
  const to = /^\d{4}-\d{2}$/.test(req.query.to || '') ? req.query.to : '9999-99';
  const key = { month: `substr(o.paid_at,1,7)`, city: `COALESCE(l.city,'–')`, printer: `COALESCE(p.brand,p.name)` }[group];
  res.json(db.prepare(`SELECT ${key} AS k, COUNT(*) AS orders, ROUND(SUM(o.total),2) AS gmv, ROUND(SUM(o.commission_amount),2) AS commission,
      ROUND(SUM(o.discount_printer),2) AS discount_printer, ROUND(SUM(o.discount_platform),2) AS discount_platform, ROUND(AVG(o.total),2) AS avg_order,
      SUM(CASE WHEN o.payment_method = 'card' THEN 1 ELSE 0 END) AS card, SUM(CASE WHEN o.payment_method = 'qr' THEN 1 ELSE 0 END) AS qr
    FROM orders o JOIN printers p ON p.id = o.printer_id LEFT JOIN locations l ON l.id = o.location_id
    WHERE o.payment_status = 'paid' AND substr(o.paid_at,1,7) BETWEEN ? AND ? GROUP BY k ORDER BY ${group === 'month' ? 'k' : 'gmv DESC'}`).all(from, to));
});
const csvCell = v => { const s = v == null ? '' : String(v); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function sendCsv(res, name, rows, cols) {
  res.type('text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send('﻿' + [cols.join(';'), ...rows.map(r => cols.map(c => csvCell(typeof r[c] === 'number' ? String(r[c]).replace('.', ',') : r[c])).join(';'))].join('\r\n'));
}
router.get('/export/orders.csv', (req, res) => {
  const period = /^\d{4}-\d{2}$/.test(req.query.period || '') ? req.query.period : null;
  const rows = db.prepare(`SELECT o.code, o.created_at, o.paid_at, o.status, COALESCE(p.brand,p.name) AS printer, p.ico, l.city, o.pages, o.sheets, o.copies,
      o.subtotal, o.discount_printer, o.discount_platform, o.total, o.commission_pct, o.commission_amount, o.payment_method, o.withheld_amount, o.coupon_code
    FROM orders o JOIN printers p ON p.id = o.printer_id LEFT JOIN locations l ON l.id = o.location_id
    WHERE (? IS NULL OR substr(o.created_at,1,7) = ?) ORDER BY o.id`).all(period, period);
  audit(req, 'admin.export', 'orders', null, { period, rows: rows.length });
  sendCsv(res, `objednavky_${period || 'vse'}.csv`, rows, Object.keys(rows[0] || { code: 1 }));
});
router.get('/export/commissions.csv', (req, res) => {
  const period = /^\d{4}-\d{2}$/.test(req.query.period || '') ? req.query.period : new Date().toISOString().slice(0, 7);
  const rows = db.prepare(`SELECT COALESCE(p.brand,p.name) AS printer, p.name AS legal_name, p.ico, COUNT(o.id) AS orders, ROUND(SUM(o.total),2) AS gmv,
      ROUND(SUM(o.commission_amount),2) AS commission, ROUND(SUM(o.withheld_amount),2) AS withheld_by_gateway
    FROM orders o JOIN printers p ON p.id = o.printer_id WHERE o.payment_status = 'paid' AND substr(o.paid_at,1,7) = ? GROUP BY p.id ORDER BY commission DESC`).all(period);
  audit(req, 'admin.export', 'commissions', null, { period, rows: rows.length });
  sendCsv(res, `provize_${period}.csv`, rows, ['printer', 'legal_name', 'ico', 'orders', 'gmv', 'commission', 'withheld_by_gateway']);
});

// zákaznický kredit – ruční připsání (kompenzace)
router.post('/customers/:id/credit', (req, res) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!c) throw new HttpError(404, 'Zákazník nenalezen.');
  const amount = finite(req.body.amount);
  const note = str(req.body.note, 300);
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10000) throw new HttpError(400, 'Neplatná částka.');
  if (!note) throw new HttpError(400, 'Uveďte důvod.');
  if (customers.creditBalance(c.id) + amount < 0) throw new HttpError(400, 'Kredit zákazníka nesmí být záporný.');
  customers.addCredit(c.id, 'admin', amount, null, note);
  audit(req, 'admin.customer_credit', 'customer', c.id, { amount, note });
  res.json({ ok: true, balance: customers.creditBalance(c.id) });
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
