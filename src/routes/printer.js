'use strict';
// Administrace tiskárny
const express = require('express');
const fs = require('node:fs');
const { db, tx } = require('../db');
const { audit } = require('../audit');
const { requireRole } = require('../auth');
const pricing = require('../pricing');
const orders = require('../orders');
const util = require('../util');
const { HttpError } = util;

const router = express.Router();
router.use(requireRole('printer'));

const me = req => db.prepare('SELECT * FROM printers WHERE id = ?').get(req.user.printer_id);
const str = (v, max = 300) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };

function readiness(p) {
  const missing = [];
  if (!p.iban) missing.push('bankovní účet');
  if (!db.prepare('SELECT 1 FROM locations WHERE printer_id = ? AND active = 1 AND lat IS NOT NULL').get(p.id)) missing.push('alespoň jedna provozovna s polohou na mapě');
  if (!db.prepare('SELECT 1 FROM price_items WHERE printer_id = ?').get(p.id)) missing.push('alespoň jedna položka ceníku');
  if (!p.email) missing.push('kontaktní e-mail');
  return missing;
}

/** Zveřejněná tiskárna, které chybí povinné údaje, se vrací do stavu „nezveřejněno“. */
function enforceReadiness(req, printerId) {
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(printerId);
  if (p.status !== 'active') return null;
  const missing = readiness(p);
  if (!missing.length) return null;
  db.prepare(`UPDATE printers SET status = 'draft', updated_at = datetime('now') WHERE id = ?`).run(p.id);
  audit(req, 'printer.auto_unpublish', 'printer', p.id, { missing });
  return 'Profil byl skryt z katalogu, protože chybí: ' + missing.join(', ') + '.';
}

// ---------- profil ----------
router.get('/profile', (req, res) => {
  const p = me(req);
  res.json({ ...p, missing: readiness(p) });
});

router.put('/profile', (req, res) => {
  const p = me(req);
  const b = req.body || {};
  let iban = p.iban, bank = p.bank_account;
  if (b.bank_account !== undefined) {
    bank = str(b.bank_account, 40);
    if (bank) {
      iban = /^[A-Z]{2}\d{2}/i.test(bank.replace(/\s+/g, '')) ? bank.replace(/\s+/g, '').toUpperCase() : util.czAccountToIban(bank);
      if (!iban || !util.validIban(iban)) throw new HttpError(400, 'Číslo bankovního účtu není platné (formát 123456789/0800 nebo IBAN).');
      if (!iban.startsWith('CZ')) throw new HttpError(400, 'Pro QR platby v Kč je nutný účet vedený v ČR (IBAN CZ…).');
    } else iban = null;
  }
  if (b.email !== undefined && b.email && !util.isEmail(b.email)) throw new HttpError(400, 'Neplatný e-mail.');
  const num = (v, def, min, max) => {
    if (v === undefined) return def;
    const n = (v === '' || v === null) ? NaN : Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `Hodnota „${v}“ musí být číslo v rozmezí ${min}–${max}.`);
    return n;
  };
  const upd = {
    brand: b.brand !== undefined ? str(b.brand, 120) : p.brand,
    email: b.email !== undefined ? str(b.email, 120) : p.email,
    phone: b.phone !== undefined ? str(b.phone, 40) : p.phone,
    web: b.web !== undefined ? str(b.web, 200) : p.web,
    description: b.description !== undefined ? str(b.description, 2000) : p.description,
    bank_account: bank, iban,
    standard_hours: num(b.standard_hours, p.standard_hours, 1, 240),
    express_hours: num(b.express_hours, p.express_hours, 1, 48),
    express_enabled: b.express_enabled !== undefined ? ([true, 1, '1', 'true'].includes(b.express_enabled) ? 1 : 0) : p.express_enabled,
    express_surcharge_pct: num(b.express_surcharge_pct, p.express_surcharge_pct, 0, 500),
    min_order: num(b.min_order, p.min_order, 0, 10000),
  };
  if (!p.ares_verified && b.name !== undefined && str(b.name)) upd.name = str(b.name, 200);
  const changed = Object.fromEntries(Object.entries(upd).filter(([k, v]) => String(p[k] ?? '') !== String(v ?? '')));
  if (Object.keys(changed).length) {
    const sets = Object.keys(changed).map(k => `${k} = ?`).join(', ');
    db.prepare(`UPDATE printers SET ${sets}, updated_at = datetime('now') WHERE id = ?`).run(...Object.values(changed), p.id);
    audit(req, 'printer.profile_update', 'printer', p.id, { changed: Object.keys(changed) });
  }
  const notice = enforceReadiness(req, p.id);
  const fresh = me(req);
  res.json({ ...fresh, missing: readiness(fresh), notice });
});

router.post('/publish', (req, res) => {
  const p = me(req);
  if (p.status === 'suspended') throw new HttpError(403, 'Profil je pozastaven administrátorem. Kontaktujte provozovatele.');
  const missing = readiness(p);
  if (missing.length) throw new HttpError(400, 'Před zveřejněním doplňte: ' + missing.join(', ') + '.');
  db.prepare(`UPDATE printers SET status = 'active', updated_at = datetime('now') WHERE id = ?`).run(p.id);
  audit(req, 'printer.publish', 'printer', p.id);
  res.json({ ok: true });
});

router.post('/unpublish', (req, res) => {
  const p = me(req);
  if (p.status !== 'active') throw new HttpError(400, 'Profil není zveřejněn.');
  db.prepare(`UPDATE printers SET status = 'draft', updated_at = datetime('now') WHERE id = ?`).run(p.id);
  audit(req, 'printer.unpublish', 'printer', p.id);
  res.json({ ok: true });
});

// ---------- provozovny ----------
function validateLocation(b) {
  const l = {
    name: str(b.name, 120), street: str(b.street, 200), city: str(b.city, 80), zip: str(b.zip, 10),
    phone: str(b.phone, 40), email: str(b.email, 120),
    lat: b.lat === '' || b.lat == null ? null : Number(b.lat), lng: b.lng === '' || b.lng == null ? null : Number(b.lng),
    active: b.active === undefined ? 1 : (b.active ? 1 : 0),
  };
  if (!l.name || !l.street || !l.city) throw new HttpError(400, 'Vyplňte název, ulici a město provozovny.');
  if (l.email && !util.isEmail(l.email)) throw new HttpError(400, 'Neplatný e-mail provozovny.');
  if ((l.lat == null) !== (l.lng == null)) throw new HttpError(400, 'Zadejte obě souřadnice polohy (zeměpisnou šířku i délku).');
  if ((l.lat != null && !(l.lat >= 48 && l.lat <= 51.2)) || (l.lng != null && !(l.lng >= 12 && l.lng <= 19))) throw new HttpError(400, 'Poloha musí ležet na území ČR.');
  const hours = {};
  for (let d = 0; d < 7; d++) {
    const v = String((b.hours || {})[d] || '').trim();
    if (v) {
      const m = v.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
      if (!m) throw new HttpError(400, `Otevírací doba „${v}“ nemá formát HH:MM-HH:MM.`);
      const open = +m[1] * 60 + +m[2], close = +m[3] * 60 + +m[4];
      if (+m[1] > 23 || +m[2] > 59 || +m[4] > 59 || close > 24 * 60 || close <= open)
        throw new HttpError(400, `Otevírací doba „${v}“ má neplatný formát nebo čas (hodiny 0–23, zavírací čas musí být po otevíracím, nejpozději 24:00).`);
    }
    hours[d] = v.replace(/\s+/g, '');
  }
  l.hours_json = JSON.stringify(hours);
  return l;
}

router.get('/locations', (req, res) => {
  res.json(db.prepare('SELECT * FROM locations WHERE printer_id = ? ORDER BY id').all(req.user.printer_id));
});
router.post('/locations', (req, res) => {
  const l = validateLocation(req.body || {});
  const r = db.prepare(`INSERT INTO locations(printer_id, name, street, city, zip, lat, lng, phone, email, hours_json, active)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(req.user.printer_id, l.name, l.street, l.city, l.zip, l.lat, l.lng, l.phone, l.email, l.hours_json, l.active);
  audit(req, 'location.create', 'location', r.lastInsertRowid, { name: l.name, city: l.city });
  res.json({ id: Number(r.lastInsertRowid) });
});
router.put('/locations/:id', (req, res) => {
  const old = db.prepare('SELECT * FROM locations WHERE id = ? AND printer_id = ?').get(req.params.id, req.user.printer_id);
  if (!old) throw new HttpError(404, 'Provozovna nenalezena.');
  const l = validateLocation(req.body || {});
  db.prepare(`UPDATE locations SET name=?, street=?, city=?, zip=?, lat=?, lng=?, phone=?, email=?, hours_json=?, active=? WHERE id = ?`)
    .run(l.name, l.street, l.city, l.zip, l.lat, l.lng, l.phone, l.email, l.hours_json, l.active, old.id);
  audit(req, 'location.update', 'location', old.id, { name: l.name });
  res.json({ ok: true, notice: enforceReadiness(req, req.user.printer_id) });
});
router.delete('/locations/:id', (req, res) => {
  const old = db.prepare('SELECT * FROM locations WHERE id = ? AND printer_id = ?').get(req.params.id, req.user.printer_id);
  if (!old) throw new HttpError(404, 'Provozovna nenalezena.');
  const used = db.prepare('SELECT 1 FROM orders WHERE location_id = ?').get(old.id);
  if (used) db.prepare('UPDATE locations SET active = 0 WHERE id = ?').run(old.id);
  else db.prepare('DELETE FROM locations WHERE id = ?').run(old.id);
  audit(req, used ? 'location.deactivate' : 'location.delete', 'location', old.id, { name: old.name });
  res.json({ ok: true, deactivated: !!used, notice: enforceReadiness(req, req.user.printer_id) });
});

// ---------- ceník ----------
router.get('/prices', (req, res) => {
  const p = me(req);
  res.json({
    items: db.prepare('SELECT paper_size, paper_weight, color, sides, price FROM price_items WHERE printer_id = ? ORDER BY paper_size, paper_weight').all(p.id),
    bindings: db.prepare('SELECT type, price FROM binding_items WHERE printer_id = ?').all(p.id),
  });
});

router.put('/prices', (req, res) => {
  const p = me(req);
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  const bindings = Array.isArray(req.body.bindings) ? req.body.bindings : [];
  const clean = [];
  const seen = new Set();
  for (const it of items) {
    if (it.price === '' || it.price == null) continue;
    const raw = String(it.price).trim().replace(',', '.');
    const price = /^\d+(\.\d{1,2})?$/.test(raw) ? Number(raw) : NaN;
    if (!pricing.PAPER_SIZES.includes(it.paper_size) || !pricing.PAPER_WEIGHTS.includes(Number(it.paper_weight))
      || !pricing.COLORS[it.color] || !pricing.SIDES[it.sides]) throw new HttpError(400, 'Neplatná položka ceníku.');
    if (!(price >= 0.01 && price < 1000)) throw new HttpError(400, `Neplatná cena „${it.price}“ (kladné číslo, nejvýše 2 desetinná místa, min. 0,01 Kč).`);
    const k = [it.paper_size, it.paper_weight, it.color, it.sides].join('|');
    if (seen.has(k)) throw new HttpError(400, `Duplicitní položka ceníku (${it.paper_size} ${it.paper_weight} g).`);
    seen.add(k);
    clean.push([it.paper_size, Number(it.paper_weight), it.color, it.sides, util.round2(price)]);
  }
  const cleanB = [];
  for (const b of bindings) {
    if (b.price === '' || b.price == null) continue;
    const rawB = String(b.price).trim().replace(',', '.');
    const price = /^\d+(\.\d{1,2})?$/.test(rawB) ? Number(rawB) : NaN;
    if (!pricing.BINDINGS[b.type] || b.type === 'none') throw new HttpError(400, 'Neplatný typ vazby.');
    if (!(price >= 0 && price < 10000)) throw new HttpError(400, 'Neplatná cena vazby.');
    cleanB.push([b.type, util.round2(price)]);
  }
  tx(() => {
    db.prepare('DELETE FROM price_items WHERE printer_id = ?').run(p.id);
    db.prepare('DELETE FROM binding_items WHERE printer_id = ?').run(p.id);
    for (const c of clean) db.prepare('INSERT INTO price_items(printer_id, paper_size, paper_weight, color, sides, price) VALUES (?, ?, ?, ?, ?, ?)').run(p.id, ...c);
    for (const c of cleanB) db.prepare('INSERT INTO binding_items(printer_id, type, price) VALUES (?, ?, ?)').run(p.id, ...c);
  });
  audit(req, 'printer.prices_update', 'printer', p.id, { items: clean.length, bindings: cleanB.length });
  res.json({ ok: true, items: clean.length, bindings: cleanB.length, notice: enforceReadiness(req, p.id) });
});

// ---------- objednávky ----------
const myOrder = req => {
  const o = db.prepare('SELECT * FROM orders WHERE code = ? AND printer_id = ?').get(String(req.params.code).toUpperCase(), req.user.printer_id);
  if (!o) throw new HttpError(404, 'Objednávka nenalezena.');
  return o;
};

router.get('/orders', (req, res) => {
  const scope = req.query.scope || 'active';
  const where = {
    active: `status IN ('paid','accepted','done','ready')`,
    pending: `status = 'pending_payment'`,
    history: `status IN ('picked_up','cancelled')`,
    all: '1=1',
  }[scope] || '1=1';
  const rows = db.prepare(`SELECT o.*, l.name AS location_name,
      (SELECT COUNT(*) FROM order_messages m WHERE m.order_id = o.id AND m.sender = 'customer' AND m.read_at IS NULL) AS unread
    FROM orders o LEFT JOIN locations l ON l.id = o.location_id
    WHERE o.printer_id = ? AND ${where} ORDER BY o.express DESC, o.created_at DESC LIMIT 500`).all(req.user.printer_id);
  res.json(rows.map(o => ({ ...o, access_token: undefined, status_label: orders.STATUS_LABELS[o.status], summary: orders.orderSummary(o) })));
});

router.get('/orders/:code', (req, res) => {
  const o = myOrder(req);
  db.prepare(`UPDATE order_messages SET read_at = datetime('now') WHERE order_id = ? AND sender = 'customer' AND read_at IS NULL`).run(o.id);
  const out = orders.publicOrder(o);
  delete out.access_token;
  out.history = db.prepare(`SELECT ts, actor_type, actor_label, action, details FROM audit_log WHERE entity = 'order' AND entity_id = ? ORDER BY id`).all(o.code);
  res.json(out);
});

router.post('/orders/:code/action', (req, res) => {
  const o = myOrder(req);
  const action = String(req.body.action || '');
  if (!Object.hasOwn(orders.PRINTER_TRANSITIONS, action)) throw new HttpError(400, 'Neznámá akce.');
  const t = orders.PRINTER_TRANSITIONS[action];
  if (action === 'confirm_payment' && o.payment_method !== 'qr') throw new HttpError(409, 'Ručně lze potvrdit jen QR platbu převodem. Platbu kartou potvrzuje platební brána.');
  if (!t.from.includes(o.status)) throw new HttpError(409, `Akci nelze provést ve stavu „${orders.STATUS_LABELS[o.status]}“.`);
  if (action === 'cancel' && o.invoice_id) throw new HttpError(409, 'Objednávka je již vyfakturována. Zrušení řeší provozovatel.');
  if (action === 'cancel' && !str(req.body.reason)) throw new HttpError(400, 'Uveďte důvod zrušení – bude sdělen zákazníkovi.');
  if (action === 'confirm_payment') audit(req, 'payment.qr_confirmed_by_printer', 'order', o.code, { amount: o.total });
  const fresh = orders.setStatus(req, o, t.to, { reason: str(req.body.reason, 500) });
  res.json({ ok: true, status: fresh.status });
});

router.post('/orders/:code/messages', (req, res) => {
  const o = myOrder(req);
  orders.addMessage(req, o, 'printer', req.body.body);
  res.json({ ok: true });
});

router.get('/orders/:code/files/:id', (req, res) => {
  const o = myOrder(req);
  const f = db.prepare('SELECT * FROM files WHERE id = ? AND order_id = ?').get(req.params.id, o.id);
  if (!f) throw new HttpError(404, 'Soubor nenalezen.');
  audit(req, 'order.file_download', 'order', o.code, { file: f.original_name });
  res.type('application/pdf');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(o.code + '_' + f.original_name.replace(/\.[^.]+$/, '') + '.pdf')}`);
  fs.createReadStream(f.pdf_path).pipe(res);
});

// ---------- statistiky a vyúčtování ----------
router.get('/stats', (req, res) => {
  const id = req.user.printer_id;
  const month = new Date().toISOString().slice(0, 7);
  res.json({
    new_orders: db.prepare(`SELECT COUNT(*) c FROM orders WHERE printer_id = ? AND status = 'paid'`).get(id).c,
    in_progress: db.prepare(`SELECT COUNT(*) c FROM orders WHERE printer_id = ? AND status IN ('accepted','done')`).get(id).c,
    ready: db.prepare(`SELECT COUNT(*) c FROM orders WHERE printer_id = ? AND status = 'ready'`).get(id).c,
    month_revenue: db.prepare(`SELECT COALESCE(SUM(total),0) s FROM orders WHERE printer_id = ? AND payment_status = 'paid' AND substr(paid_at,1,7) = ?`).get(id, month).s,
    month_commission: db.prepare(`SELECT COALESCE(SUM(commission_amount),0) s FROM orders WHERE printer_id = ? AND payment_status = 'paid' AND substr(paid_at,1,7) = ?`).get(id, month).s,
  });
});

router.get('/invoices', (req, res) => {
  res.json(db.prepare('SELECT * FROM invoices WHERE printer_id = ? ORDER BY period DESC').all(req.user.printer_id));
});

module.exports = router;
