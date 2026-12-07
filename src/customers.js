'use strict';
// Zákaznické účty (přihlášení odkazem z e-mailu), kredit, věrnostní program a doporučení.
const { db, getSetting } = require('./db');
const { token, randomCode, round2, HttpError } = require('./util');

const COOKIE = 'cmyk_cust';
const TTL_DAYS = 30;

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function loadCustomer(req, _res, next) {
  const t = parseCookies(req.headers.cookie)[COOKIE];
  if (t) {
    const c = db.prepare(`SELECT c.* FROM customer_sessions s JOIN customers c ON c.id = s.customer_id WHERE s.token = ? AND s.expires_at > ?`)
      .get(t, new Date().toISOString());
    if (c) req.customer = c;
  }
  next();
}
function requireCustomer(req, _res, next) {
  if (!req.customer) return next(new HttpError(401, 'Pro tuto akci se přihlaste ke svému zákaznickému účtu.'));
  next();
}
function createCustomerSession(res, customerId) {
  const t = token(32);
  db.prepare('INSERT INTO customer_sessions(token, customer_id, expires_at) VALUES (?, ?, ?)').run(t, customerId, new Date(Date.now() + TTL_DAYS * 864e5).toISOString());
  const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
  res.append('Set-Cookie', `${COOKIE}=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TTL_DAYS * 86400}${secure}`);
}
function destroyCustomerSession(req, res) {
  const t = parseCookies(req.headers.cookie)[COOKIE];
  if (t) db.prepare('DELETE FROM customer_sessions WHERE token = ?').run(t);
  res.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function isStudentEmail(email) {
  const dom = String(email || '').toLowerCase().split('@')[1] || '';
  return String(getSetting('student_domains') || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    .some(d => dom === d || dom.endsWith('.' + d));
}

function ensureCustomer(email) {
  db.prepare('INSERT INTO customers(email) VALUES (?) ON CONFLICT(email) DO NOTHING').run(email);
  return db.prepare('SELECT * FROM customers WHERE email = ?').get(email);
}

function referralCode(customer) {
  if (customer.referral_code) return customer.referral_code;
  for (;;) {
    const code = randomCode(6);
    if (!db.prepare('SELECT 1 FROM customers WHERE referral_code = ?').get(code)) {
      db.prepare('UPDATE customers SET referral_code = ? WHERE id = ?').run(code, customer.id);
      return code;
    }
  }
}

function creditBalance(customerId) {
  return round2(db.prepare('SELECT COALESCE(SUM(amount),0) s FROM customer_credit WHERE customer_id = ?').get(customerId).s);
}
function addCredit(customerId, type, amount, orderId = null, note = null) {
  amount = round2(amount);
  if (!amount) return;
  db.prepare('INSERT INTO customer_credit(customer_id, type, amount, order_id, note) VALUES (?, ?, ?, ?, ?)').run(customerId, type, amount, orderId, note);
}
// „již objednával“: jakákoli nezrušená nebo zaplacená objednávka (brání opakovanému čerpání slev pro první objednávku)
const hasPaidOrders = customerId => !!db.prepare(`SELECT 1 FROM orders WHERE customer_id = ? AND (status <> 'cancelled' OR payment_status <> 'unpaid') LIMIT 1`).get(customerId);

/** Po vydání objednávky: věrnostní kredit a odměna za doporučení (jen jednou na objednávku). */
function onPickedUp(order) {
  if (db.prepare(`SELECT 1 FROM customer_credit WHERE order_id = ? AND type = 'loyalty'`).get(order.id)) return;
  const pct = Number(getSetting('loyalty_pct') || 0);
  addCredit(order.customer_id, 'loyalty', order.total * pct / 100, order.id, `Věrnostní kredit ${pct} % z objednávky ${order.code}`);
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(order.customer_id);
  if (c && c.referred_by && order.referral_bonus > 0 && !db.prepare(`SELECT 1 FROM customer_credit WHERE type = 'referral' AND note LIKE ?`).get(`%#${c.id}#%`)) {
    addCredit(c.referred_by, 'referral', Number(getSetting('referral_bonus') || 0), order.id, `Odměna za doporučení nového zákazníka #${c.id}#`);
  }
}
/** Storno objednávky: vrátit čerpaný kredit. */
function onCancelled(order) {
  if (order.credit_used > 0 && !db.prepare(`SELECT 1 FROM customer_credit WHERE order_id = ? AND type = 'returned'`).get(order.id)) {
    addCredit(order.customer_id, 'returned', order.credit_used, order.id, `Vrácení kreditu ze zrušené objednávky ${order.code}`);
  }
}

function publicCustomer(c) {
  return {
    id: c.id, email: c.email, name: c.name, phone: c.phone, notify_sms: !!c.notify_sms,
    student_verified: !!c.student_verified, referral_code: referralCode(c),
    credit: creditBalance(c.id), has_orders: hasPaidOrders(c.id),
  };
}

module.exports = {
  loadCustomer, requireCustomer, createCustomerSession, destroyCustomerSession, isStudentEmail, ensureCustomer,
  referralCode, creditBalance, addCredit, hasPaidOrders, onPickedUp, onCancelled, publicCustomer,
};
