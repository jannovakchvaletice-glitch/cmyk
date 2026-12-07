'use strict';
// Administrace tiskárny
const express = require('express');
const fs = require('node:fs');
const { db, tx } = require('../db');
const { audit } = require('../audit');
const { requireRole } = require('../auth');
const QRCode = require('qrcode');
const pricing = require('../pricing');
const orders = require('../orders');
const ledger = require('../ledger');
const { buildPackage } = require('../documents');
const { sendMail } = require('../mail');
const util = require('../util');
const { getSetting } = require('../db');
const { HttpError } = util;

const router = express.Router();
router.use(requireRole('printer'));
// Obsluha pultu (staff) smí jen zpracovávat zakázky; nastavení firmy, ceník, finance a uživatele spravuje vlastník.
const requireOwner = (req, _res, next) => next(req.user.printer_role === 'staff' ? new HttpError(403, 'Tuto akci může provést jen vlastník účtu tiskárny.') : undefined);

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
  res.json({ ...p, missing: readiness(p), my_role: req.user.printer_role, balance: ledger.balance(p.id) });
});

router.put('/profile', requireOwner, (req, res) => {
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
    super_enabled: b.super_enabled !== undefined ? ([true, 1, '1', 'true'].includes(b.super_enabled) ? 1 : 0) : p.super_enabled,
    super_hours: num(b.super_hours, p.super_hours, 1, 24),
    super_surcharge_pct: num(b.super_surcharge_pct, p.super_surcharge_pct, 0, 500),
    auto_accept: b.auto_accept !== undefined ? ([true, 1, '1', 'true'].includes(b.auto_accept) ? 1 : 0) : p.auto_accept,
    paused: b.paused !== undefined ? ([true, 1, '1', 'true'].includes(b.paused) ? 1 : 0) : p.paused,
    daily_capacity_sheets: num(b.daily_capacity_sheets, p.daily_capacity_sheets, 0, 1000000),
    services_text: b.services_text !== undefined ? str(b.services_text, 2000) : p.services_text,
  };
  const speedTouched = ['super_enabled', 'super_hours', 'express_hours', 'express_enabled'].some(k => b[k] !== undefined);
  if (speedTouched && upd.super_enabled && upd.super_hours >= upd.express_hours && upd.express_enabled) throw new HttpError(400, 'Super expres musí být rychlejší než běžný expres.');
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

router.post('/publish', requireOwner, (req, res) => {
  const p = me(req);
  if (p.status === 'suspended') throw new HttpError(403, 'Profil je pozastaven administrátorem. Kontaktujte provozovatele.');
  const missing = readiness(p);
  if (missing.length) throw new HttpError(400, 'Před zveřejněním doplňte: ' + missing.join(', ') + '.');
  db.prepare(`UPDATE printers SET status = 'active', updated_at = datetime('now') WHERE id = ?`).run(p.id);
  audit(req, 'printer.publish', 'printer', p.id);
  res.json({ ok: true });
});

router.post('/unpublish', requireOwner, (req, res) => {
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
router.post('/locations', requireOwner, (req, res) => {
  const l = validateLocation(req.body || {});
  const r = db.prepare(`INSERT INTO locations(printer_id, name, street, city, zip, lat, lng, phone, email, hours_json, active)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(req.user.printer_id, l.name, l.street, l.city, l.zip, l.lat, l.lng, l.phone, l.email, l.hours_json, l.active);
  audit(req, 'location.create', 'location', r.lastInsertRowid, { name: l.name, city: l.city });
  res.json({ id: Number(r.lastInsertRowid) });
});
router.put('/locations/:id', requireOwner, (req, res) => {
  const old = db.prepare('SELECT * FROM locations WHERE id = ? AND printer_id = ?').get(req.params.id, req.user.printer_id);
  if (!old) throw new HttpError(404, 'Provozovna nenalezena.');
  const l = validateLocation(req.body || {});
  db.prepare(`UPDATE locations SET name=?, street=?, city=?, zip=?, lat=?, lng=?, phone=?, email=?, hours_json=?, active=? WHERE id = ?`)
    .run(l.name, l.street, l.city, l.zip, l.lat, l.lng, l.phone, l.email, l.hours_json, l.active, old.id);
  audit(req, 'location.update', 'location', old.id, { name: l.name });
  res.json({ ok: true, notice: enforceReadiness(req, req.user.printer_id) });
});
router.delete('/locations/:id', requireOwner, (req, res) => {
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
    extras: db.prepare('SELECT type, price FROM extra_items WHERE printer_id = ?').all(p.id),
  });
});

// šablony ceníku – obvyklé ceny pro rychlé vyplnění (tiskárna je následně upraví)
const TEMPLATES = {
  student: { name: 'Studentský – nízké ceny', items: { A4: { 80: [1.5, 2.4, 6, 10] } }, bindings: { ring: 35, thermal: 45 }, extras: {} },
  copy: { name: 'Copy centrum – běžné služby', items: { A4: { 80: [2, 3, 8, 14], 100: [2.5, 4, 9, 16], 160: [5, 8, 12, 20] }, A3: { 80: [4, 6, 16, 28] } },
    bindings: { ring: 45, thermal: 60, hard: 290 }, extras: { emboss: 60, cd_pocket: 20, laminate: 15 } },
  premium: { name: 'Prémiové – závěrečné práce a velkoformát', items: { A4: { 80: [2.5, 3.5, 9, 15], 120: [3.5, 5.5, 11, 19], 200: [8, 12, 15, 24] }, A3: { 80: [5, 7, 18, 30] }, A2: { 120: [40, 60, 90, 140] }, A1: { 120: [70, 110, 150, 230] }, A0: { 120: [120, 190, 260, 400] } },
    bindings: { ring: 55, thermal: 70, hard: 350 }, extras: { emboss: 80, cd_pocket: 25, laminate: 20, cover_color: 50 } },
};
router.get('/price-templates', (_req, res) => {
  res.json(Object.entries(TEMPLATES).map(([key, t]) => ({
    key, name: t.name,
    items: Object.entries(t.items).flatMap(([size, ws]) => Object.entries(ws).flatMap(([w, [a, b, c, d]]) => [
      { paper_size: size, paper_weight: +w, color: 'bw', sides: 'simplex', price: a }, { paper_size: size, paper_weight: +w, color: 'bw', sides: 'duplex', price: b },
      { paper_size: size, paper_weight: +w, color: 'color', sides: 'simplex', price: c }, { paper_size: size, paper_weight: +w, color: 'color', sides: 'duplex', price: d }])),
    bindings: Object.entries(t.bindings).map(([type, price]) => ({ type, price })),
    extras: Object.entries(t.extras).map(([type, price]) => ({ type, price })),
  })));
});

router.put('/prices', requireOwner, (req, res) => {
  const p = me(req);
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  const bindings = Array.isArray(req.body.bindings) ? req.body.bindings : [];
  const extras = Array.isArray(req.body.extras) ? req.body.extras : null;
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
    if (cleanB.some(x => x[0] === b.type)) throw new HttpError(400, 'Duplicitní typ vazby.');
    cleanB.push([b.type, util.round2(price)]);
  }
  const cleanE = [];
  for (const e of extras || []) {
    if (e.price === '' || e.price == null) continue;
    const raw = String(e.price).trim().replace(',', '.');
    const price = /^\d+(\.\d{1,2})?$/.test(raw) ? Number(raw) : NaN;
    if (!Object.hasOwn(pricing.EXTRAS, e.type)) throw new HttpError(400, 'Neplatný typ doplňkové služby.');
    if (!(price >= 0 && price < 10000)) throw new HttpError(400, `Neplatná cena doplňkové služby „${e.price}“.`);
    if (cleanE.some(x => x[0] === e.type)) throw new HttpError(400, 'Duplicitní doplňková služba.');
    cleanE.push([e.type, util.round2(price)]);
  }
  tx(() => {
    db.prepare('DELETE FROM price_items WHERE printer_id = ?').run(p.id);
    db.prepare('DELETE FROM binding_items WHERE printer_id = ?').run(p.id);
    for (const c of clean) db.prepare('INSERT INTO price_items(printer_id, paper_size, paper_weight, color, sides, price) VALUES (?, ?, ?, ?, ?, ?)').run(p.id, ...c);
    for (const c of cleanB) db.prepare('INSERT INTO binding_items(printer_id, type, price) VALUES (?, ?, ?)').run(p.id, ...c);
    if (extras) {
      db.prepare('DELETE FROM extra_items WHERE printer_id = ?').run(p.id);
      for (const c of cleanE) db.prepare('INSERT INTO extra_items(printer_id, type, price) VALUES (?, ?, ?)').run(p.id, ...c);
    }
  });
  audit(req, 'printer.prices_update', 'printer', p.id, { items: clean.length, bindings: cleanB.length, extras: extras ? cleanE.length : undefined });
  res.json({ ok: true, items: clean.length, bindings: cleanB.length, extras: cleanE.length, notice: enforceReadiness(req, p.id) });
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
    board: `(status IN ('pending_payment','paid','accepted','done','ready') OR (status = 'picked_up' AND picked_up_at > datetime('now','-1 day')))`,
    pending: `status = 'pending_payment'`,
    history: `status IN ('picked_up','cancelled')`,
    all: '1=1',
  }[scope] || '1=1';
  const rows = db.prepare(`SELECT o.*, l.name AS location_name,
      (SELECT COUNT(*) FROM order_messages m WHERE m.order_id = o.id AND m.sender = 'customer' AND m.read_at IS NULL) AS unread,
      (SELECT status FROM disputes d WHERE d.order_id = o.id ORDER BY d.id DESC LIMIT 1) AS dispute_status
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
  if (f.deleted_at) throw new HttpError(410, 'Soubor byl po uplynutí doby uchování smazán.');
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

router.get('/invoices', requireOwner, (req, res) => {
  res.json(db.prepare('SELECT * FROM invoices WHERE printer_id = ? ORDER BY period DESC').all(req.user.printer_id));
});

// ---------- podrobné statistiky ----------
router.get('/stats/detail', (req, res) => {
  const id = req.user.printer_id;
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 7), 365);
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const paid = `printer_id = ? AND payment_status = 'paid' AND paid_at >= ?`;
  const byDay = db.prepare(`SELECT substr(paid_at,1,10) AS day, COUNT(*) AS orders, ROUND(SUM(total),2) AS revenue, ROUND(SUM(commission_amount),2) AS commission, SUM(sheets) AS sheets
    FROM orders WHERE ${paid} GROUP BY day ORDER BY day`).all(id, since);
  // vytížení podle dne v týdnu a hodiny (pražský čas)
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const o of db.prepare(`SELECT paid_at FROM orders WHERE ${paid}`).all(id, since)) {
    const p = util.toPrague(new Date(o.paid_at)); heat[p.getUTCDay()][p.getUTCHours()]++;
  }
  const agg = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(total),0) rev, COALESCE(SUM(commission_amount),0) comm, COALESCE(SUM(discount_printer),0) disc,
      COALESCE(AVG(total),0) avg, COALESCE(SUM(sheets),0) sheets FROM orders WHERE ${paid}`).get(id, since);
  const mix = db.prepare(`SELECT color, binding, express, COUNT(*) c FROM orders WHERE ${paid} GROUP BY color, binding, express ORDER BY c DESC LIMIT 10`).all(id, since);
  const repeat = db.prepare(`SELECT COUNT(*) total, SUM(CASE WHEN n > 1 THEN 1 ELSE 0 END) repeaters FROM (SELECT customer_id, COUNT(*) n FROM orders WHERE ${paid} GROUP BY customer_id)`).get(id, since);
  const durations = db.prepare(`SELECT AVG((julianday(ready_at) - julianday(paid_at)) * 24) h FROM orders WHERE ${paid} AND ready_at IS NOT NULL`).get(id, since);
  res.json({
    days, by_day: byDay, heat,
    totals: { orders: agg.c, revenue: util.round2(agg.rev), commission: util.round2(agg.comm), discounts: util.round2(agg.disc), avg_order: util.round2(agg.avg), sheets: agg.sheets },
    mix: mix.map(m => ({ ...m, label: `${pricing.COLORS[m.color]}, ${pricing.BINDINGS[m.binding] || m.binding}${m.express ? ', ' + pricing.SPEEDS[m.express] : ''}` })),
    customers: { total: repeat.total || 0, repeat: repeat.repeaters || 0 },
    avg_hours_to_ready: durations.h != null ? util.round2(durations.h) : null,
    rating: pricing.ratingOf(id),
  });
});

// ---------- tiskový balík, štítek ----------
router.get('/orders/:code/package.pdf', async (req, res) => {
  const o = myOrder(req);
  const files = db.prepare('SELECT * FROM files WHERE order_id = ? ORDER BY id').all(o.id);
  if (files.some(f => f.deleted_at)) throw new HttpError(410, 'Soubory byly po uplynutí doby uchování smazány.');
  const list = files.map(f => ({ ...f, pages_list: f.page_range ? pricing.parseRange(f.page_range, f.pages) : null }));
  const buf = await buildPackage(list);
  audit(req, 'order.package_download', 'order', o.code, { files: files.length });
  res.type('application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${o.code}_tiskovy_balik.pdf"`);
  res.send(buf);
});
router.get('/orders/:code/label', (req, res) => {
  const o = myOrder(req);
  const out = orders.publicOrder(o);
  res.json({ code: o.code, summary: out.summary, contact_name: o.contact_name, contact_phone: o.contact_phone, location: out.location && out.location.name,
    due_at: o.due_at, total: o.total, payment_status: o.payment_status, express: o.express, speed_label: out.speed_label, thesis: !!o.thesis,
    files: out.files.map(f => ({ name: f.original_name, pages: f.pages_selected || f.pages, range: f.page_range, copies: f.copies, participant: f.participant })) });
});
router.get('/orders/:code/label-qr.png', async (req, res) => {
  const o = myOrder(req);
  res.type('png').send(await QRCode.toBuffer(`CMYK:${o.code}`, { width: 220, margin: 1, errorCorrectionLevel: 'M' }));
});

// ---------- párování QR plateb z bankovního výpisu ----------
router.post('/bank-import', (req, res) => {
  const text = String(req.body.csv || '');
  if (!text.trim()) throw new HttpError(400, 'Vložte obsah výpisu (CSV).');
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 2000);
  const results = [];
  for (const line of lines) {
    // oddělovač: středník nebo tabulátor (české výpisy s desetinnou čárkou), jinak čárka
    const sep = /[;\t]/.test(line) ? /[;\t](?=(?:[^"]*"[^"]*")*[^"]*$)/ : /,(?=(?:[^"]*"[^"]*")*[^"]*$)/;
    const cols = line.split(sep).map(c => c.replace(/^"|"$/g, '').trim());
    // VS: přednostně sloupec, který odpovídá objednávce této tiskárny (aby se datum 20261207 nezaměnilo za VS)
    const vsCands = cols.filter(c => /^\d{6,10}$/.test(c));
    const vs = vsCands.find(c => db.prepare('SELECT 1 FROM orders WHERE printer_id = ? AND variable_symbol = ?').get(req.user.printer_id, c)) || vsCands.find(c => c.length === 10) || vsCands.find(c => !/^(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(c)) || vsCands[0];
    const amountCol = cols.find(c => /^-?\d{1,7}([.,]\d{1,2})?$/.test(c.replace(/\s/g, '')) && c !== vs);
    if (!vs || !amountCol) { results.push({ line, result: 'skipped', note: 'Řádek neobsahuje VS nebo částku.' }); continue; }
    const amount = Number(amountCol.replace(/\s/g, '').replace(',', '.'));
    const o = db.prepare(`SELECT * FROM orders WHERE printer_id = ? AND variable_symbol = ?`).get(req.user.printer_id, vs);
    if (!o) { results.push({ line, vs, amount, result: 'unmatched', note: 'Objednávka s tímto VS nenalezena.' }); continue; }
    if (o.status !== 'pending_payment') { results.push({ line, vs, amount, code: o.code, result: 'already', note: 'Objednávka již není ve stavu čekání na platbu.' }); continue; }
    if (amount + 0.005 < o.total) { results.push({ line, vs, amount, code: o.code, result: 'underpaid', note: `Částka ${amount.toLocaleString('cs-CZ', { minimumFractionDigits: 2 })} Kč je nižší než cena ${o.total.toLocaleString('cs-CZ', { minimumFractionDigits: 2 })} Kč.` }); continue; }
    if (o.payment_method !== 'qr') db.prepare(`UPDATE orders SET payment_method = 'qr' WHERE id = ?`).run(o.id);
    audit(req, 'payment.qr_matched', 'order', o.code, { amount, vs });
    orders.setStatus(req, orders.getOrder(o.id), 'paid', { actor: { type: 'printer', id: req.user.id, label: req.user.email + ' (import výpisu)' } });
    results.push({ line, vs, amount, code: o.code, result: 'paid' });
  }
  res.json({ results, paid: results.filter(r => r.result === 'paid').length });
});

// ---------- mimořádné uzavření (dovolená, svátky) ----------
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(new Date(s).getTime());
router.get('/closures', (req, res) => {
  res.json(db.prepare('SELECT * FROM closures WHERE printer_id = ? ORDER BY date_from DESC').all(req.user.printer_id));
});
router.post('/closures', requireOwner, (req, res) => {
  const b = req.body || {};
  if (!isDate(b.date_from) || !isDate(b.date_to) || b.date_to < b.date_from) throw new HttpError(400, 'Zadejte platné datum od–do (do nesmí předcházet od).');
  let loc = null;
  if (b.location_id) { loc = db.prepare('SELECT id FROM locations WHERE id = ? AND printer_id = ?').get(b.location_id, req.user.printer_id); if (!loc) throw new HttpError(400, 'Provozovna nenalezena.'); }
  const r = db.prepare('INSERT INTO closures(printer_id, location_id, date_from, date_to, note) VALUES (?, ?, ?, ?, ?)').run(req.user.printer_id, loc ? loc.id : null, b.date_from, b.date_to, str(b.note, 200));
  audit(req, 'printer.closure_create', 'printer', req.user.printer_id, { from: b.date_from, to: b.date_to });
  res.json({ id: Number(r.lastInsertRowid) });
});
router.delete('/closures/:id', requireOwner, (req, res) => {
  const r = db.prepare('DELETE FROM closures WHERE id = ? AND printer_id = ?').run(req.params.id, req.user.printer_id);
  if (!r.changes) throw new HttpError(404, 'Záznam nenalezen.');
  audit(req, 'printer.closure_delete', 'printer', req.user.printer_id, { id: Number(req.params.id) });
  res.json({ ok: true });
});

// ---------- akce a slevy tiskárny ----------
function validatePromo(b) {
  const out = {
    name: str(b.name, 120), kind: b.kind === 'fixed' ? 'fixed' : 'percent', value: Number(String(b.value ?? '').replace(',', '.')),
    code: str(b.code, 30) ? str(b.code, 30).toUpperCase() : null, min_total: Number(b.min_total || 0),
    valid_from: str(b.valid_from), valid_to: str(b.valid_to), weekdays: null,
    hour_from: b.hour_from === '' || b.hour_from == null ? null : Number(b.hour_from), hour_to: b.hour_to === '' || b.hour_to == null ? null : Number(b.hour_to),
    student_only: [true, 1, '1', 'true'].includes(b.student_only) ? 1 : 0, first_order_only: [true, 1, '1', 'true'].includes(b.first_order_only) ? 1 : 0,
    max_uses: b.max_uses === '' || b.max_uses == null ? null : Number(b.max_uses), active: b.active === undefined ? 1 : ([true, 1, '1', 'true'].includes(b.active) ? 1 : 0),
  };
  if (!out.name) throw new HttpError(400, 'Zadejte název akce (zobrazí se zákazníkům).');
  if (!(out.value > 0) || (out.kind === 'percent' && out.value > 90) || (out.kind === 'fixed' && out.value > 10000)) throw new HttpError(400, 'Sleva musí být kladná (procentní nejvýše 90 %).');
  if (out.code && !/^[A-Z0-9_-]{3,30}$/.test(out.code)) throw new HttpError(400, 'Slevový kód smí obsahovat jen písmena bez diakritiky, číslice, - a _ (3–30 znaků).');
  if (!(out.min_total >= 0)) throw new HttpError(400, 'Neplatná minimální cena objednávky.');
  if ((out.valid_from && !isDate(out.valid_from)) || (out.valid_to && !isDate(out.valid_to)) || (out.valid_from && out.valid_to && out.valid_to < out.valid_from)) throw new HttpError(400, 'Neplatné období platnosti.');
  if ((out.hour_from == null) !== (out.hour_to == null) || (out.hour_from != null && !(Number.isInteger(out.hour_from) && Number.isInteger(out.hour_to) && out.hour_from >= 0 && out.hour_to <= 24 && out.hour_to > out.hour_from)))
    throw new HttpError(400, 'Časové okno akce zadejte jako celé hodiny od–do (0–24).');
  if (Array.isArray(b.weekdays) && b.weekdays.length) {
    const w = [...new Set(b.weekdays.map(Number))].filter(n => Number.isInteger(n) && n >= 0 && n <= 6);
    if (w.length) out.weekdays = w.sort().join(',');
  }
  if (out.max_uses != null && !(Number.isInteger(out.max_uses) && out.max_uses > 0)) throw new HttpError(400, 'Maximální počet použití musí být kladné celé číslo.');
  return out;
}
const PROMO_COLS = ['name', 'kind', 'value', 'code', 'min_total', 'valid_from', 'valid_to', 'weekdays', 'hour_from', 'hour_to', 'student_only', 'first_order_only', 'max_uses', 'active'];
function codeTaken(code, exceptId) {
  return code && db.prepare(`SELECT 1 FROM promotions WHERE upper(code) = ? AND id <> ? AND active = 1`).get(code, exceptId || 0);
}
router.get('/promotions', (req, res) => {
  res.json(db.prepare('SELECT * FROM promotions WHERE printer_id = ? ORDER BY id DESC').all(req.user.printer_id));
});
router.post('/promotions', requireOwner, (req, res) => {
  const v = validatePromo(req.body || {});
  if (codeTaken(v.code)) throw new HttpError(409, 'Tento slevový kód již existuje. Zvolte jiný.');
  const r = db.prepare(`INSERT INTO promotions(printer_id, ${PROMO_COLS.join(', ')}) VALUES (?, ${PROMO_COLS.map(() => '?').join(', ')})`).run(req.user.printer_id, ...PROMO_COLS.map(k => v[k]));
  audit(req, 'promotion.create', 'promotion', r.lastInsertRowid, v);
  res.json({ id: Number(r.lastInsertRowid) });
});
router.put('/promotions/:id', requireOwner, (req, res) => {
  const old = db.prepare('SELECT * FROM promotions WHERE id = ? AND printer_id = ?').get(req.params.id, req.user.printer_id);
  if (!old) throw new HttpError(404, 'Akce nenalezena.');
  const v = validatePromo({ ...old, weekdays: old.weekdays ? old.weekdays.split(',') : [], ...req.body });
  if (codeTaken(v.code, old.id)) throw new HttpError(409, 'Tento slevový kód již existuje. Zvolte jiný.');
  db.prepare(`UPDATE promotions SET ${PROMO_COLS.map(k => k + ' = ?').join(', ')} WHERE id = ?`).run(...PROMO_COLS.map(k => v[k]), old.id);
  audit(req, 'promotion.update', 'promotion', old.id, v);
  res.json({ ok: true });
});
router.delete('/promotions/:id', requireOwner, (req, res) => {
  const old = db.prepare('SELECT * FROM promotions WHERE id = ? AND printer_id = ?').get(req.params.id, req.user.printer_id);
  if (!old) throw new HttpError(404, 'Akce nenalezena.');
  if (old.used_count) db.prepare('UPDATE promotions SET active = 0 WHERE id = ?').run(old.id);
  else db.prepare('DELETE FROM promotions WHERE id = ?').run(old.id);
  audit(req, old.used_count ? 'promotion.deactivate' : 'promotion.delete', 'promotion', old.id);
  res.json({ ok: true, deactivated: !!old.used_count });
});

// ---------- propagace (předplacené vyšší pozice) ----------
router.get('/boosts', requireOwner, (req, res) => {
  const id = req.user.printer_id;
  const now = new Date().toISOString();
  const cities = [...new Set(db.prepare('SELECT city FROM locations WHERE printer_id = ? AND active = 1').all(id).map(r => r.city))];
  const slots = Number(getSetting('boost_top_slots') || 2);
  res.json({
    boosts: db.prepare('SELECT * FROM boosts WHERE printer_id = ? ORDER BY id DESC').all(id),
    cities: cities.map(c => ({ city: c, taken: db.prepare(`SELECT COUNT(*) n FROM boosts WHERE plan = 'top' AND status = 'active' AND lower(city) = lower(?) AND ends_at > ?`).get(c, now).n, slots })),
    prices: { top: Number(getSetting('boost_top_price')), highlight: Number(getSetting('boost_highlight_price')) },
    days: Number(getSetting('boost_days') || 30), balance: ledger.balance(id), credit_limit: Number(getSetting('credit_limit') || 0),
  });
});
router.post('/boosts', requireOwner, (req, res) => {
  const id = req.user.printer_id;
  const p = me(req);
  if (p.status !== 'active') throw new HttpError(400, 'Propagaci lze zakoupit jen pro zveřejněný profil.');
  const plan = req.body.plan;
  if (!['top', 'highlight'].includes(plan)) throw new HttpError(400, 'Neplatný typ propagace.');
  const price = Number(getSetting(plan === 'top' ? 'boost_top_price' : 'boost_highlight_price'));
  const days = Number(getSetting('boost_days') || 30);
  const now = new Date();
  let city = null;
  if (plan === 'top') {
    city = String(req.body.city || '').trim();
    if (!db.prepare('SELECT 1 FROM locations WHERE printer_id = ? AND active = 1 AND lower(city) = lower(?)').get(id, city)) throw new HttpError(400, 'Vyberte město, ve kterém máte aktivní provozovnu.');
    const slots = Number(getSetting('boost_top_slots') || 2);
    const iso = now.toISOString();
    if (db.prepare(`SELECT COUNT(*) n FROM boosts WHERE plan = 'top' AND status = 'active' AND lower(city) = lower(?) AND ends_at > ?`).get(city, iso).n >= slots)
      throw new HttpError(409, `Všechny TOP pozice ve městě ${city} jsou obsazené. Zkuste to po skončení některé z nich.`);
    if (db.prepare(`SELECT 1 FROM boosts WHERE printer_id = ? AND plan = 'top' AND status = 'active' AND lower(city) = lower(?) AND ends_at > ?`).get(id, city, iso))
      throw new HttpError(409, 'V tomto městě již TOP pozici máte.');
  } else if (db.prepare(`SELECT 1 FROM boosts WHERE printer_id = ? AND plan = 'highlight' AND status = 'active' AND ends_at > ?`).get(id, now.toISOString())) {
    throw new HttpError(409, 'Zvýraznění již máte aktivní.');
  }
  ledger.assertCanSpend(id, price);
  const ends = new Date(now.getTime() + days * 864e5);
  const r = tx(() => {
    const r = db.prepare('INSERT INTO boosts(printer_id, plan, city, starts_at, ends_at, price) VALUES (?, ?, ?, ?, ?, ?)').run(id, plan, city, now.toISOString(), ends.toISOString(), price);
    ledger.post(id, 'boost', -price, { ref: 'boost-' + r.lastInsertRowid, note: plan === 'top' ? `TOP pozice ${city}, ${days} dní` : `Zvýraznění, ${days} dní` });
    return r;
  });
  audit(req, 'boost.purchase', 'boost', r.lastInsertRowid, { plan, city, price, days });
  res.json({ id: Number(r.lastInsertRowid), ends_at: ends.toISOString(), balance: ledger.balance(id) });
});

// ---------- konto tiskárny (vypořádání provize) ----------
router.get('/account', requireOwner, (req, res) => {
  const id = req.user.printer_id;
  const plat = ledger.platformAccount();
  res.json({
    balance: ledger.balance(id), credit_limit: Number(getSetting('credit_limit') || 0), settlement_threshold: Number(getSetting('settlement_threshold') || 0),
    entries: db.prepare(`SELECT l.*, o.code AS order_code FROM ledger l LEFT JOIN orders o ON o.id = l.order_id WHERE l.printer_id = ? ORDER BY l.id DESC LIMIT 500`).all(id)
      .map(e => ({ ...e, label: ledger.LEDGER_TYPES[e.type] || e.type })),
    topup: { iban: plat.iban, account: plat.account, vs: ledger.topupVs(id) },
    month: (() => { const m = new Date().toISOString().slice(0, 7); return db.prepare(`SELECT type, ROUND(SUM(amount),2) s FROM ledger WHERE printer_id = ? AND substr(ts,1,7) = ? GROUP BY type`).all(id, m); })(),
  });
});
router.get('/account/topup-qr.png', requireOwner, async (req, res) => {
  const plat = ledger.platformAccount();
  const amount = Number(req.query.amount) || 500;
  if (!plat.iban) throw new HttpError(400, 'Provozovatel nemá nastaven účet pro předplatné.');
  res.type('png').send(await QRCode.toBuffer(`SPD*1.0*ACC:${plat.iban}*AM:${amount.toFixed(2)}*CC:CZK*X-VS:${ledger.topupVs(req.user.printer_id)}*MSG:CMYK predplaceni kreditu`, { width: 240, margin: 2 }));
});
// DEMO: simulace připsání předplatného (v produkci páruje provozovatel podle VS z výpisu)
router.post('/account/topup-simulate', requireOwner, (req, res) => {
  const amount = Number(req.body.amount);
  if (!(amount >= 100 && amount <= 100000)) throw new HttpError(400, 'Částka předplatného musí být 100–100 000 Kč.');
  ledger.post(req.user.printer_id, 'topup', amount, { ref: 'VS ' + ledger.topupVs(req.user.printer_id), note: 'DEMO – simulované připsání' });
  audit(req, 'ledger.topup', 'printer', req.user.printer_id, { amount, simulated: true });
  res.json({ ok: true, balance: ledger.balance(req.user.printer_id) });
});

// ---------- hodnocení ----------
router.get('/reviews', (req, res) => {
  res.json(db.prepare(`SELECT r.*, o.code AS order_code FROM reviews r JOIN orders o ON o.id = r.order_id WHERE r.printer_id = ? ORDER BY r.id DESC`).all(req.user.printer_id));
});
router.post('/reviews/:id/reply', requireOwner, (req, res) => {
  const r = db.prepare('SELECT * FROM reviews WHERE id = ? AND printer_id = ?').get(req.params.id, req.user.printer_id);
  if (!r) throw new HttpError(404, 'Hodnocení nenalezeno.');
  const reply = str(req.body.reply, 1000);
  db.prepare(`UPDATE reviews SET reply = ?, replied_at = CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END WHERE id = ?`).run(reply, reply, r.id);
  audit(req, 'review.reply', 'review', r.id);
  res.json({ ok: true });
});
router.post('/reviews/:id/report', (req, res) => {
  const r = db.prepare('SELECT * FROM reviews WHERE id = ? AND printer_id = ?').get(req.params.id, req.user.printer_id);
  if (!r) throw new HttpError(404, 'Hodnocení nenalezeno.');
  const reason = str(req.body.reason, 1000);
  if (!reason) throw new HttpError(400, 'Uveďte důvod nahlášení.');
  db.prepare('UPDATE reviews SET reported = 1, report_reason = ? WHERE id = ?').run(reason, r.id);
  db.prepare(`INSERT INTO content_reports(entity, entity_id, reason, email) VALUES ('review', ?, ?, ?)`).run(r.id, reason, req.user.email);
  audit(req, 'review.report', 'review', r.id, { reason });
  res.json({ ok: true });
});

// ---------- uživatelé tiskárny (obsluha pultu) ----------
router.get('/users', requireOwner, (req, res) => {
  res.json(db.prepare('SELECT id, email, name, printer_role, active, last_login_at, created_at FROM users WHERE printer_id = ? ORDER BY id').all(req.user.printer_id));
});
router.post('/users', requireOwner, (req, res) => {
  const b = req.body || {};
  if (!util.isEmail(b.email)) throw new HttpError(400, 'Neplatný e-mail.');
  if (String(b.password || '').length < 8) throw new HttpError(400, 'Heslo musí mít alespoň 8 znaků.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(b.email)) throw new HttpError(409, 'Uživatel s tímto e-mailem již existuje.');
  const role = b.printer_role === 'owner' ? 'owner' : 'staff';
  const r = db.prepare(`INSERT INTO users(email, password_hash, name, role, printer_id, printer_role) VALUES (?, ?, ?, 'printer', ?, ?)`)
    .run(String(b.email).trim(), util.hashPassword(b.password), str(b.name), req.user.printer_id, role);
  sendMail({ to: b.email, printerId: req.user.printer_id, subject: 'Přístup do administrace tiskárny na CMYK.cz', body: `Byl Vám zřízen přístup (${role === 'owner' ? 'vlastník' : 'obsluha'}) do administrace tiskárny. Přihlášení: ${require('../mail').BASE_URL}/prihlaseni.html\nHeslo Vám sdělí správce účtu.` });
  audit(req, 'printer.user_create', 'user', r.lastInsertRowid, { email: b.email, printer_role: role });
  res.json({ id: Number(r.lastInsertRowid) });
});
router.put('/users/:id', requireOwner, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND printer_id = ?').get(req.params.id, req.user.printer_id);
  if (!u) throw new HttpError(404, 'Uživatel nenalezen.');
  const b = req.body || {};
  const active = b.active !== undefined ? ([true, 1, '1', 'true'].includes(b.active) ? 1 : 0) : u.active;
  const role = b.printer_role !== undefined ? (b.printer_role === 'owner' ? 'owner' : 'staff') : u.printer_role;
  if (u.id === req.user.id && (!active || role !== 'owner')) throw new HttpError(400, 'Nemůžete zablokovat sám sebe ani si odebrat roli vlastníka.');
  db.prepare('UPDATE users SET active = ?, printer_role = ?, name = COALESCE(?, name) WHERE id = ?').run(active, role, str(b.name), u.id);
  if (!active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  audit(req, 'printer.user_update', 'user', u.id, { active, printer_role: role });
  res.json({ ok: true });
});

module.exports = router;
