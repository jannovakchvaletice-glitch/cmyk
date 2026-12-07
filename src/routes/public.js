'use strict';
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const multer = require('multer');
const QRCode = require('qrcode');
const { db, DATA_DIR, tx, getSetting } = require('../db');
const { audit } = require('../audit');
const { lookupIco } = require('../ares');
const { processUpload, ALLOWED_EXT } = require('../documents');
const pricing = require('../pricing');
const orders = require('../orders');
const customers = require('../customers');
const { sendMail, BASE_URL } = require('../mail');
const util = require('../util');
const { HttpError } = util;

const router = express.Router();
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 50 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    // multer předává název v latin1 – převedeme na UTF-8 kvůli diakritice
    file.originalname = Buffer.from(file.originalname, 'latin1').toString('utf8');
    cb(null, true); // nepodporované typy odmítne processUpload s českou chybou
  },
});

const CITIES = [
  { name: 'Praha', lat: 50.0755, lng: 14.4378 },
  { name: 'Brno', lat: 49.1951, lng: 16.6068 },
  { name: 'Ostrava', lat: 49.8209, lng: 18.2625 },
  { name: 'Plzeň', lat: 49.7384, lng: 13.3736 },
  { name: 'Olomouc', lat: 49.5938, lng: 17.2509 },
  { name: 'Liberec', lat: 50.7663, lng: 15.0543 },
  { name: 'Hradec Králové', lat: 50.2092, lng: 15.8328 },
  { name: 'České Budějovice', lat: 48.9745, lng: 14.4743 },
  { name: 'Pardubice', lat: 50.0343, lng: 15.7812 },
  { name: 'Zlín', lat: 49.2265, lng: 17.6707 },
  { name: 'Ústí nad Labem', lat: 50.6607, lng: 14.0323 },
  { name: 'Kutná Hora', lat: 49.9484, lng: 15.2682 },
];

router.get('/meta', (_req, res) => {
  res.json({
    paper_sizes: pricing.PAPER_SIZES, paper_weights: pricing.PAPER_WEIGHTS,
    bindings: pricing.BINDINGS, colors: pricing.COLORS, sides: pricing.SIDES,
    speeds: pricing.SPEEDS, extras: pricing.EXTRAS,
    cities: CITIES, status_labels: orders.STATUS_LABELS, allowed_ext: ALLOWED_EXT,
    commission_pct: Number(getSetting('commission_pct')), commission_min: Number(getSetting('commission_min') || 0),
    loyalty_pct: Number(getSetting('loyalty_pct') || 0), referral_bonus: Number(getSetting('referral_bonus') || 0),
    referral_welcome: Number(getSetting('referral_welcome') || 0), credit_max_pct: Number(getSetting('credit_max_pct') || 50),
    boost_top_price: Number(getSetting('boost_top_price')), boost_highlight_price: Number(getSetting('boost_highlight_price')),
    boost_days: Number(getSetting('boost_days') || 30), settlement_threshold: Number(getSetting('settlement_threshold') || 0),
    retention_days: Number(getSetting('retention_days') || 30),
  });
});

// ---------- katalog ----------
function publicPrinter(p, withDetail = false) {
  const locations = db.prepare('SELECT id, name, street, city, zip, lat, lng, phone, email, hours_json FROM locations WHERE printer_id = ? AND active = 1').all(p.id)
    .map(l => ({ ...l, open_now: util.isOpenAt(l.hours_json), hours: util.parseHours(l.hours_json) }));
  const prices = db.prepare('SELECT paper_size, paper_weight, color, sides, price FROM price_items WHERE printer_id = ? ORDER BY paper_size, paper_weight, color, sides').all(p.id);
  const bindings = db.prepare('SELECT type, price FROM binding_items WHERE printer_id = ?').all(p.id);
  const extras = db.prepare('SELECT type, price FROM extra_items WHERE printer_id = ?').all(p.id);
  const boosts = pricing.activeBoosts(p.id);
  const today = new Date().toISOString().slice(0, 10);
  const promos = db.prepare(`SELECT name, kind, value, code IS NOT NULL AS has_code, min_total, valid_to, weekdays, hour_from, hour_to, student_only, first_order_only
    FROM promotions WHERE printer_id = ? AND active = 1 AND (valid_to IS NULL OR valid_to >= ?) AND (max_uses IS NULL OR used_count < max_uses)`).all(p.id, today)
    .map(x => ({ ...x, has_code: !!x.has_code }));
  const minBw = prices.filter(x => x.paper_size === 'A4' && x.color === 'bw').map(x => x.price);
  const out = {
    id: p.id, name: p.brand || p.name, legal_name: p.name, ico: p.ico, description: p.description,
    email: p.email, phone: p.phone, web: p.web, locations,
    express_enabled: !!p.express_enabled, express_hours: p.express_hours, standard_hours: p.standard_hours,
    from_price_a4_bw: minBw.length ? Math.min(...minBw) : null,
    services: {
      color: prices.some(x => x.color === 'color'), duplex: prices.some(x => x.sides === 'duplex'),
      a3: prices.some(x => x.paper_size === 'A3'), ring: bindings.some(b => b.type === 'ring'),
      large: prices.some(x => ['A2', 'A1', 'A0'].includes(x.paper_size)), thesis: bindings.some(b => b.type === 'hard'),
      super: !!p.super_enabled,
    },
    verified: !!p.verified, rating: pricing.ratingOf(p.id), paused: !!p.paused,
    promoted_cities: boosts.filter(b => b.plan === 'top').map(b => b.city), highlighted: boosts.some(b => b.plan === 'highlight'),
    promotions: promos, services_text: p.services_text, auto_accept: !!p.auto_accept,
  };
  if (withDetail) Object.assign(out, { prices, bindings, extras, express_surcharge_pct: p.express_surcharge_pct, min_order: p.min_order,
    super_hours: p.super_hours, super_surcharge_pct: p.super_surcharge_pct,
    closures: db.prepare(`SELECT date_from, date_to, note, location_id FROM closures WHERE printer_id = ? AND date_to >= ? ORDER BY date_from`).all(p.id, today) });
  return out;
}

router.get('/printers', (req, res) => {
  const city = String(req.query.city || '').trim();
  let list = db.prepare(`SELECT * FROM printers WHERE status = 'active' ORDER BY COALESCE(brand, name)`).all().map(p => publicPrinter(p));
  if (city) list = list.filter(p => p.locations.some(l => l.city.toLocaleLowerCase('cs') === city.toLocaleLowerCase('cs')));
  // propagované tiskárny (předplacená vyšší pozice ve zvoleném městě) jsou první a označené
  const ck = city.toLocaleLowerCase('cs');
  for (const p of list) p.promoted = !!ck && p.promoted_cities.some(c => String(c).toLocaleLowerCase('cs') === ck);
  if (req.customer) {
    const favs = new Set(db.prepare('SELECT printer_id FROM favorites WHERE customer_id = ?').all(req.customer.id).map(r => r.printer_id));
    for (const p of list) p.favorite = favs.has(p.id);
  }
  list.sort((a, b) => (b.promoted - a.promoted));
  res.json(list);
});

router.get('/printers/:id/reviews', (req, res) => {
  res.json(db.prepare(`SELECT id, stars, comment, author, reply, replied_at, created_at FROM reviews WHERE printer_id = ? AND status = 'published' ORDER BY id DESC LIMIT 100`).all(req.params.id));
});

// nahlášení obsahu (DSA) – hodnocení nebo profil tiskárny
router.post('/reports', (req, res) => {
  const b = req.body || {};
  if (!['review', 'printer'].includes(b.entity)) throw new HttpError(400, 'Neplatný typ obsahu.');
  const id = Number(b.entity_id);
  const exists = b.entity === 'review' ? db.prepare('SELECT 1 FROM reviews WHERE id = ?').get(id) : db.prepare('SELECT 1 FROM printers WHERE id = ?').get(id);
  if (!exists) throw new HttpError(404, 'Obsah nenalezen.');
  const reason = String(b.reason || '').trim().slice(0, 2000);
  if (reason.length < 5) throw new HttpError(400, 'Popište prosím, proč obsah nahlašujete.');
  if (b.email && !util.isEmail(b.email)) throw new HttpError(400, 'Neplatný e-mail.');
  const r = db.prepare('INSERT INTO content_reports(entity, entity_id, reason, email) VALUES (?, ?, ?, ?)').run(b.entity, id, reason, b.email || null);
  if (b.entity === 'review') db.prepare('UPDATE reviews SET reported = 1, report_reason = COALESCE(report_reason, ?) WHERE id = ?').run(reason, id);
  audit(req, 'content.report', b.entity, id, { report_id: Number(r.lastInsertRowid) }, { type: 'anonymous', label: b.email || null });
  res.json({ ok: true });
});

router.get('/printers/:id', (req, res) => {
  const p = db.prepare(`SELECT * FROM printers WHERE id = ? AND status = 'active'`).get(req.params.id);
  if (!p) throw new HttpError(404, 'Tiskárna nebyla nalezena.');
  res.json(publicPrinter(p, true));
});

router.get('/ares/:ico', async (req, res) => {
  res.json(await lookupIco(req.params.ico));
});

// ---------- nahrávání souborů ----------
router.post('/uploads', upload.array('files', 10), async (req, res) => {
  if (!req.files || !req.files.length) throw new HttpError(400, 'Nebyl nahrán žádný soubor.');
  const out = [];
  for (const f of req.files) {
    const key = util.token(16);
    try {
      const { pdfPath, pages, colorPages } = await processUpload(f.path, f.originalname, UPLOAD_DIR);
      db.prepare(`INSERT INTO files(upload_key, original_name, stored_path, pdf_path, pages, size, status, color_pages_json, color_count) VALUES (?, ?, ?, ?, ?, ?, 'ok', ?, ?)`)
        .run(key, f.originalname, f.path, pdfPath, pages, f.size, colorPages ? JSON.stringify(colorPages) : null, colorPages ? colorPages.length : null);
      out.push({ key, name: f.originalname, pages, ok: true, color_pages: colorPages });
    } catch (e) {
      db.prepare(`INSERT INTO files(upload_key, original_name, stored_path, size, status, error) VALUES (?, ?, ?, ?, 'error', ?)`)
        .run(key, f.originalname, f.path, f.size, e.message);
      out.push({ key, name: f.originalname, ok: false, error: e.message });
    }
  }
  audit(req, 'upload.files', 'upload', null, { count: out.length, ok: out.filter(x => x.ok).length });
  res.json(out);
});

router.get('/uploads/:key/pdf', (req, res) => {
  const f = db.prepare(`SELECT * FROM files WHERE upload_key = ? AND status = 'ok' AND deleted_at IS NULL`).get(req.params.key);
  if (!f) throw new HttpError(404, 'Soubor nenalezen.');
  res.type('application/pdf');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.original_name.replace(/\.[^.]+$/, '') + '.pdf')}`);
  fs.createReadStream(f.pdf_path).pipe(res);
});

function specFromKeys(body) {
  const keys = Array.isArray(body.files) ? body.files.slice(0, 50) : [];
  const files = keys.map(k => db.prepare(`SELECT * FROM files WHERE upload_key = ? AND status = 'ok' AND order_id IS NULL AND deleted_at IS NULL`).get(String(k))).filter(Boolean);
  if (!files.length) throw new HttpError(400, 'Nahrajte alespoň jeden dokument.');
  let colorPages = f => { try { return f.color_pages_json ? JSON.parse(f.color_pages_json) : null; } catch { return null; } };
  const spec = pricing.normalizeSpec(body, files.map(f => ({ key: f.upload_key, name: f.original_name, pages: f.pages, color_pages: colorPages(f), copies: f.copies })));
  if (spec.copies > 500) throw new HttpError(400, 'Maximální počet kopií v jedné objednávce je 500.');
  return { spec, files };
}

/** Kontext pro slevy: zákazník (přihlášený, jinak podle e-mailu), kupón, sleva za doporučení, kredit. */
function pricingCtx(req, b, { email } = {}) {
  let customer = req.customer || null;
  if (!customer && email && util.isEmail(email)) customer = db.prepare('SELECT * FROM customers WHERE email = ?').get(email) || null;
  const ctx = { coupon: String(b.coupon || '').trim() || null };
  if (customer) ctx.customer = { id: customer.id, student_verified: !!(req.customer && req.customer.id === customer.id && customer.student_verified), has_orders: customers.hasPaidOrders(customer.id) };
  // sleva pro nového zákazníka, který přišel přes doporučení
  const refCode = String(b.referral || '').trim().toUpperCase();
  let referrer = null;
  if (refCode) {
    referrer = db.prepare('SELECT * FROM customers WHERE referral_code = ?').get(refCode);
    if (!referrer) throw new HttpError(400, 'Kód doporučení neexistuje.');
    if (customer && referrer.id === customer.id) throw new HttpError(400, 'Vlastní kód doporučení nelze použít.');
  }
  const isNew = !ctx.customer || !ctx.customer.has_orders;
  if (isNew && (referrer || (customer && customer.referred_by))) { ctx.welcome = Number(getSetting('referral_welcome') || 0); ctx.referrer = referrer; }
  if (b.use_credit && req.customer) ctx.credit = customers.creditBalance(req.customer.id);
  return ctx;
}

// ---------- nabídky ----------
router.post('/offers', (req, res) => {
  const { spec } = specFromKeys(req.body);
  const ctx = pricingCtx(req, req.body, { email: req.body.email });
  const list = pricing.offers(spec, { lat: req.body.lat, lng: req.body.lng }, new Date(), ctx);
  res.json({ spec: { ...spec, items: undefined }, offers: list });
});

// přesná cena pro zvolenou provozovnu (krok „kontakt a platba“: kupón, kredit, doporučení)
router.post('/quote', (req, res) => {
  const b = req.body || {};
  const { spec } = specFromKeys(b);
  const loc = db.prepare('SELECT * FROM locations WHERE id = ? AND active = 1').get(b.location_id);
  if (!loc) throw new HttpError(400, 'Zvolená provozovna neexistuje.');
  const printer = db.prepare(`SELECT * FROM printers WHERE id = ? AND status = 'active'`).get(loc.printer_id);
  if (!printer) throw new HttpError(400, 'Tiskárna momentálně nepřijímá objednávky.');
  const q = pricing.quote(printer, spec, pricingCtx(req, b, { email: b.email }));
  if (!q) throw new HttpError(400, 'Tiskárna zvolenou kombinaci služeb nenabízí.');
  const ctx = pricingCtx(req, b, { email: b.email });
  const cs = pricing.couponStatus(printer.id, ctx, q);
  res.json({ ...q, coupon_valid: cs !== 'invalid', coupon_status: cs,
    coupon_message: cs === 'not_better' ? 'Kód je platný, ale výhodnější je jiná akce, která se uplatnila (akce se nesčítají).' : cs === 'invalid' ? 'Slevový kód není platný pro tuto objednávku (neexistuje, vypršel nebo nesplňuje podmínky).' : null,
    credit_available: req.customer ? customers.creditBalance(req.customer.id) : 0 });
});

// ---------- objednávky ----------
router.post('/orders', (req, res) => {
  const b = req.body || {};
  const { spec, files } = specFromKeys(b);
  const email = String(b.email || (req.customer && req.customer.email) || '').trim();
  const phone = String(b.phone || '').trim();
  if (!util.isEmail(email)) throw new HttpError(400, 'Zadejte platný e-mail.');
  if (!util.isPhone(phone)) throw new HttpError(400, 'Zadejte platné telefonní číslo.');
  if (!b.consent) throw new HttpError(400, 'Je třeba souhlasit s obchodními podmínkami a zpracováním osobních údajů.');
  const method = b.payment_method === 'qr' ? 'qr' : (b.payment_method === 'card' ? 'card' : null);
  if (!method) throw new HttpError(400, 'Zvolte způsob platby (karta nebo QR platba).');
  const loc = db.prepare('SELECT * FROM locations WHERE id = ? AND active = 1').get(b.location_id);
  if (!loc) throw new HttpError(400, 'Zvolená provozovna neexistuje.');
  const printer = db.prepare(`SELECT * FROM printers WHERE id = ? AND status = 'active'`).get(loc.printer_id);
  if (!printer || printer.paused) throw new HttpError(400, 'Tiskárna momentálně nepřijímá objednávky.');
  if (method === 'qr' && !printer.iban) throw new HttpError(400, 'Tato tiskárna nemá nastaven účet pro QR platbu. Zvolte platbu kartou.');
  let group = null;
  if (b.group_code) {
    group = db.prepare('SELECT * FROM groups WHERE code = ?').get(String(b.group_code).toUpperCase());
    if (!group || group.admin_token !== b.group_token) throw new HttpError(403, 'Skupinovou objednávku může odeslat jen její organizátor.');
    if (group.status !== 'open') throw new HttpError(409, 'Skupinová objednávka již byla odeslána.');
  }
  const ctx = pricingCtx(req, b, { email });
  const q = pricing.quote(printer, spec, ctx);
  if (!q) throw new HttpError(400, 'Tiskárna zvolenou kombinaci služeb nenabízí.');
  if (b.coupon && pricing.couponStatus(printer.id, ctx, q) === 'invalid')
    throw new HttpError(400, 'Slevový kód není platný pro tuto objednávku (neexistuje, vypršel nebo nesplňuje podmínky).');
  const ready = util.snapToOpening(loc.hours_json, new Date(Date.now() + q.hours * 3600e3), pricing.closuresFor(printer.id, loc.id));
  if (spec.deadline && b.require_deadline && !(ready && ready.toISOString() <= spec.deadline)) throw new HttpError(409, 'Tiskárna termín odevzdání nestihne. Vyberte jinou tiskárnu nebo expres.');

  const order = tx(() => {
    let customerId;
    if (req.customer) {
      customerId = req.customer.id;
      db.prepare('UPDATE customers SET phone = ?, name = COALESCE(?, name) WHERE id = ?').run(phone, String(b.name || '').trim() || null, customerId);
    } else {
      // Nepřihlášený objednatel nesmí měnit profil existujícího zákazníka (kontakt se ukládá jen k objednávce).
      db.prepare(`INSERT INTO customers(email, phone, name) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING`)
        .run(email, phone, String(b.name || '').trim() || null);
      customerId = db.prepare('SELECT id FROM customers WHERE email = ?').get(email).id;
    }
    if (ctx.referrer && ctx.referrer.id !== customerId) db.prepare('UPDATE customers SET referred_by = COALESCE(referred_by, ?) WHERE id = ?').run(ctx.referrer.id, customerId);
    const code = util.uniqueOrderCode();
    const vs = 'tmp-' + code; // nahrazeno níže jednoznačným VS odvozeným z ID objednávky
    const r = db.prepare(`INSERT INTO orders(code, access_token, customer_id, printer_id, location_id, status, pages, sheets, copies,
        paper_size, paper_weight, color, sides, binding, express, customer_note, contact_email, contact_phone, contact_name,
        price_print, price_binding, price_express, price_min_fill, total, commission_pct, commission_amount, payment_method, variable_symbol, due_at,
        color_sheets, bw_sheets, price_extras, extras_json, subtotal, discount_printer, discount_platform, discount_note, coupon_code,
        credit_used, referral_bonus, thesis, deadline_at, group_id, sms_notify, bind_per_file)
      VALUES (?, ?, ?, ?, ?, 'pending_payment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      code, util.token(16), customerId, printer.id, loc.id, spec.pages, q.sheets, spec.copies,
      spec.paper_size, spec.paper_weight, spec.color, spec.sides, spec.binding, spec.speed,
      String(b.note || '').slice(0, 1000) || null, email, phone, String(b.name || '').trim() || null,
      q.price_print, q.price_binding, q.price_express, q.price_min_fill, q.total, q.commission_pct, q.commission_amount,
      method, vs, ready ? ready.toISOString() : null,
      q.color_sheets, q.bw_sheets, q.price_extras, JSON.stringify(q.extras), q.subtotal, q.discount_printer, q.discount_platform, q.discount_note,
      pricing.couponStatus(printer.id, ctx, q) === 'applied' ? String(b.coupon).trim().toUpperCase() : null, q.credit_used, q.welcome_used, spec.thesis ? 1 : 0, spec.deadline,
      group ? group.id : null, b.sms ? 1 : 0, spec.bindPerFile ? 1 : 0);
    const id = Number(r.lastInsertRowid);
    db.prepare('UPDATE orders SET variable_symbol = ? WHERE id = ?').run(orderVs(id), id);
    for (const f of files) {
      const it = spec.items.find(i => i.key === f.upload_key);
      db.prepare('UPDATE files SET order_id = ?, page_range = ?, pages_selected = ?, copies = ? WHERE id = ?')
        .run(id, it.range, it.pages.length, it.copies, f.id);
    }
    for (const p of [q.printer_promo, q.platform_promo]) if (p) db.prepare('UPDATE promotions SET used_count = used_count + 1 WHERE id = ?').run(p.id);
    if (q.credit_used > 0) customers.addCredit(customerId, 'used', -q.credit_used, id, `Čerpání kreditu na objednávku ${code}`);
    if (group) db.prepare(`UPDATE groups SET status = 'ordered', order_id = ? WHERE id = ?`).run(id, group.id);
    return orders.getOrder(id);
  });
  audit(req, 'order.create', 'order', order.code, { printer_id: printer.id, total: order.total, method, discount_printer: order.discount_printer, discount_platform: order.discount_platform, coupon: order.coupon_code || undefined },
    { type: 'customer', id: order.customer_id, label: email });
  orders.notify(order, 'created');
  res.json({ code: order.code, token: order.access_token, total: order.total });
});

// VS objednávky: 10 číslic, prefix 1 (dobití konta tiskárny používá prefix 9), jednoznačný v celé platformě.
function orderVs(id) { return '1' + String(id).padStart(9, '0'); }

function orderByToken(req) {
  const o = db.prepare('SELECT * FROM orders WHERE code = ?').get(String(req.params.code || '').toUpperCase());
  const t = req.query.t || (req.body && req.body.t);
  if (!o || !t || t !== o.access_token) throw new HttpError(404, 'Objednávka nenalezena nebo neplatný odkaz.');
  return o;
}
const customerActor = o => ({ type: 'customer', id: o.customer_id, label: o.contact_email });

router.get('/orders/:code', (req, res) => {
  const o = orderByToken(req);
  const out = orders.publicOrder(o);
  delete out.access_token;
  res.json(out);
});

router.get('/orders/:code/files/:id', (req, res) => {
  const o = orderByToken(req);
  const f = db.prepare('SELECT * FROM files WHERE id = ? AND order_id = ?').get(req.params.id, o.id);
  if (!f) throw new HttpError(404, 'Soubor nenalezen.');
  if (f.deleted_at) throw new HttpError(410, 'Soubor byl po uplynutí doby uchování smazán.');
  res.type('application/pdf');
  fs.createReadStream(f.pdf_path).pipe(res);
});

// QR platba – formát SPAYD (Short Payment Descriptor, ČBA)
function spayd(o) {
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(o.printer_id);
  const msg = `CMYK ${o.code}`.normalize('NFD').replace(/[̀-ͯ*]/g, '');
  return `SPD*1.0*ACC:${p.iban}*AM:${o.total.toFixed(2)}*CC:CZK*X-VS:${o.variable_symbol}*MSG:${msg}*RN:${(p.brand || p.name).normalize('NFD').replace(/[̀-ͯ*]/g, '').slice(0, 35)}`;
}
router.get('/orders/:code/qr.png', async (req, res) => {
  const o = orderByToken(req);
  const p = db.prepare('SELECT iban FROM printers WHERE id = ?').get(o.printer_id);
  if (!p.iban) throw new HttpError(400, 'Tiskárna nemá nastaven účet.');
  res.type('png').send(await QRCode.toBuffer(spayd(o), { width: 280, margin: 2, errorCorrectionLevel: 'M' }));
});

// DEMO platební brána – v produkci nahradit platební bránou (viz docs/architektura.md)
router.post('/orders/:code/pay-card', (req, res) => {
  const o = orderByToken(req);
  if (o.status !== 'pending_payment') throw new HttpError(409, 'Objednávka již není ve stavu čekání na platbu.');
  if (db.prepare('SELECT status FROM printers WHERE id = ?').get(o.printer_id).status !== 'active') throw new HttpError(409, 'Tiskárna momentálně nepřijímá objednávky. Objednávku prosím zrušte a vyberte jinou tiskárnu.');
  const card = String(req.body.card_number || '').replace(/\s+/g, '');
  if (!/^\d{16}$/.test(card)) throw new HttpError(400, 'Zadejte 16místné číslo karty (v demu libovolné, např. 4111 1111 1111 1111).');
  if (card.startsWith('4000')) {
    audit(req, 'payment.card_declined', 'order', o.code, { last4: card.slice(-4) }, customerActor(o));
    throw new HttpError(402, 'Platba byla zamítnuta bankou (demo: karty začínající 4000 jsou zamítnuty).');
  }
  db.prepare(`UPDATE orders SET payment_method = 'card' WHERE id = ?`).run(o.id);
  audit(req, 'payment.card', 'order', o.code, { amount: o.total, last4: card.slice(-4) }, customerActor(o));
  orders.setStatus(req, o, 'paid', { actor: { type: 'system', label: 'platební brána (demo)' } });
  res.json({ ok: true });
});

router.post('/orders/:code/simulate-transfer', (req, res) => {
  const o = orderByToken(req);
  if (o.status !== 'pending_payment') throw new HttpError(409, 'Objednávka již není ve stavu čekání na platbu.');
  db.prepare(`UPDATE orders SET payment_method = 'qr' WHERE id = ?`).run(o.id);
  audit(req, 'payment.qr_received', 'order', o.code, { amount: o.total, vs: o.variable_symbol, simulated: true }, { type: 'system', label: 'bankovní notifikace (demo)' });
  orders.setStatus(req, o, 'paid', { actor: { type: 'system', label: 'bankovní notifikace (demo)' } });
  res.json({ ok: true });
});

router.post('/orders/:code/messages', (req, res) => {
  const o = orderByToken(req);
  orders.addMessage(req, o, 'customer', req.body.body, customerActor(o));
  res.json({ ok: true });
});

router.post('/orders/:code/cancel', (req, res) => {
  const o = orderByToken(req);
  if (o.status !== 'pending_payment') throw new HttpError(409, 'Zaplacenou objednávku může zrušit jen tiskárna. Kontaktujte ji prosím zprávou.');
  orders.setStatus(req, o, 'cancelled', { reason: 'Zrušeno zákazníkem', actor: customerActor(o) });
  res.json({ ok: true });
});

// ---------- opakování objednávky ----------
router.post('/orders/:code/reorder', (req, res) => {
  const o = orderByToken(req);
  const src = db.prepare('SELECT * FROM files WHERE order_id = ? ORDER BY id').all(o.id);
  if (!src.length || src.some(f => f.deleted_at || !f.pdf_path || !fs.existsSync(f.pdf_path)))
    throw new HttpError(410, 'Soubory této objednávky již byly po uplynutí doby uchování smazány. Nahrajte je prosím znovu.');
  const out = [];
  const ranges = {}, fileCopies = {};
  for (const f of src) {
    const key = util.token(16);
    db.prepare(`INSERT INTO files(upload_key, original_name, stored_path, pdf_path, pages, size, status, color_pages_json, color_count, participant)
                VALUES (?, ?, ?, ?, ?, ?, 'ok', ?, ?, ?)`).run(key, f.original_name, f.stored_path, f.pdf_path, f.pages, f.size, f.color_pages_json, f.color_count, f.participant);
    let cp = null; try { cp = f.color_pages_json ? JSON.parse(f.color_pages_json) : null; } catch { /* */ }
    out.push({ key, name: f.original_name, pages: f.pages, ok: true, color_pages: cp, participant: f.participant });
    if (f.page_range) ranges[key] = f.page_range;
    if (f.copies) fileCopies[key] = f.copies;
  }
  let extras = {}; try { for (const e of JSON.parse(o.extras_json || '[]')) extras[e.type] = e.qty; } catch { /* */ }
  audit(req, 'order.reorder', 'order', o.code, { files: out.length }, customerActor(o));
  res.json({
    files: out,
    spec: { color: o.color, sides: o.sides, paper_size: o.paper_size, paper_weight: o.paper_weight, binding: o.binding, copies: o.copies,
      speed: o.express, extras, thesis: !!o.thesis, ranges, file_copies: fileCopies, location_id: o.location_id, printer_id: o.printer_id },
  });
});

// ---------- hodnocení tiskárny (ověřený nákup) ----------
router.post('/orders/:code/review', (req, res) => {
  const o = orderByToken(req);
  if (o.status !== 'picked_up') throw new HttpError(409, 'Hodnotit lze až po vyzvednutí objednávky.');
  if (db.prepare('SELECT 1 FROM reviews WHERE order_id = ?').get(o.id)) throw new HttpError(409, 'Tuto objednávku jste již ohodnotil(a).');
  const stars = parseInt(req.body.stars, 10);
  if (!(stars >= 1 && stars <= 5)) throw new HttpError(400, 'Hodnocení musí být 1 až 5 hvězdiček.');
  const comment = String(req.body.comment || '').trim().slice(0, 1000) || null;
  const author = (o.contact_name || '').trim().split(/\s+/)[0] || 'Zákazník';
  const r = db.prepare('INSERT INTO reviews(order_id, printer_id, customer_id, stars, comment, author) VALUES (?, ?, ?, ?, ?, ?)')
    .run(o.id, o.printer_id, o.customer_id, stars, comment, author);
  audit(req, 'review.create', 'review', r.lastInsertRowid, { order: o.code, stars }, customerActor(o));
  res.json({ ok: true });
});

// ---------- reklamace ----------
router.post('/orders/:code/dispute', (req, res) => {
  const o = orderByToken(req);
  if (!['done', 'ready', 'picked_up'].includes(o.status)) throw new HttpError(409, 'Reklamaci lze uplatnit u vyhotovené nebo vyzvednuté objednávky.');
  if (db.prepare(`SELECT 1 FROM disputes WHERE order_id = ? AND status = 'open'`).get(o.id)) throw new HttpError(409, 'Reklamace této objednávky se již řeší.');
  const reason = String(req.body.reason || '').trim().slice(0, 2000);
  if (reason.length < 10) throw new HttpError(400, 'Popište prosím vadu podrobněji (alespoň 10 znaků).');
  const r = db.prepare('INSERT INTO disputes(order_id, reason) VALUES (?, ?)').run(o.id, reason);
  db.prepare('INSERT INTO order_messages(order_id, sender, body) VALUES (?, ?, ?)').run(o.id, 'system', 'Zákazník uplatnil reklamaci: ' + reason);
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(o.printer_id);
  sendMail({ to: p.email, orderId: o.id, printerId: p.id, subject: `Reklamace objednávky ${o.code}`,
    body: `Zákazník uplatnil reklamaci objednávky ${o.code}:\n\n"${reason}"\n\nVyjádřete se prosím zprávou v administraci: ${BASE_URL}/tiskar/\nReklamaci eviduje i provozovatel CMYK.cz.` });
  sendMail({ to: o.contact_email, orderId: o.id, subject: `Reklamace objednávky ${o.code} přijata`,
    body: `Vaši reklamaci jsme zaevidovali a předali tiskárně. O vyřízení Vás budeme informovat.\n\n${require('../mail').orderLink(o)}` });
  audit(req, 'dispute.create', 'order', o.code, { dispute_id: Number(r.lastInsertRowid) }, customerActor(o));
  res.json({ ok: true });
});

// ---------- skupinové objednávky ----------
router.post('/groups', (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 120);
  const email = String(b.email || '').trim();
  if (!name) throw new HttpError(400, 'Zadejte název skupiny (např. „Skripta – kroužek 3B“).');
  if (!util.isEmail(email)) throw new HttpError(400, 'Zadejte platný e-mail organizátora.');
  let code; do { code = util.randomCode(8); } while (db.prepare('SELECT 1 FROM groups WHERE code = ?').get(code));
  const t = util.token(16);
  const deadline = b.deadline && !Number.isNaN(new Date(b.deadline).getTime()) ? new Date(b.deadline).toISOString() : null;
  db.prepare('INSERT INTO groups(code, admin_token, name, organizer_email, deadline) VALUES (?, ?, ?, ?, ?)').run(code, t, name, email, deadline);
  sendMail({ to: email, subject: `Skupinová objednávka „${name}“ založena`,
    body: `Odkaz pro spolužáky (nahrání souborů): ${BASE_URL}/skupina.html?g=${code}\nOdkaz pro Vás (správa a odeslání objednávky): ${BASE_URL}/skupina.html?g=${code}&t=${t}\n\nCMYK.cz` });
  audit(req, 'group.create', 'group', code, { name }, { type: 'customer', label: email });
  res.json({ code, token: t });
});

function groupView(g, isAdmin) {
  const items = db.prepare(`SELECT upload_key, original_name, pages, copies, participant, created_at, color_pages_json FROM files WHERE group_id = ? AND (order_id IS NULL OR order_id = ?) AND deleted_at IS NULL ORDER BY id`).all(g.id, g.order_id || 0);
  return { code: g.code, name: g.name, deadline: g.deadline, status: g.status, is_organizer: isAdmin,
    order: g.order_id ? db.prepare('SELECT code, status FROM orders WHERE id = ?').get(g.order_id) : null,
    items: items.map(i => {
      let color_pages = null; try { color_pages = i.color_pages_json ? JSON.parse(i.color_pages_json) : null; } catch { /* */ }
      return { ...i, color_pages, color_pages_json: undefined, key: isAdmin ? i.upload_key : undefined, upload_key: undefined };
    }) };
}
const getGroup = req => {
  const g = db.prepare('SELECT * FROM groups WHERE code = ?').get(String(req.params.code || '').toUpperCase());
  if (!g) throw new HttpError(404, 'Skupinová objednávka nenalezena.');
  return g;
};
router.get('/groups/:code', (req, res) => {
  const g = getGroup(req);
  res.json(groupView(g, req.query.t === g.admin_token));
});
router.post('/groups/:code/items', (req, res) => {
  const g = getGroup(req);
  if (g.status !== 'open') throw new HttpError(409, 'Skupinová objednávka již byla odeslána – další soubory nelze přidat.');
  const b = req.body || {};
  const participant = String(b.participant || '').trim().slice(0, 80);
  if (!participant) throw new HttpError(400, 'Zadejte své jméno, aby organizátor věděl, čí soubor je.');
  const copies = parseInt(b.copies, 10) || 1;
  if (!(copies >= 1 && copies <= 50)) throw new HttpError(400, 'Počet kopií musí být 1–50.');
  const keys = Array.isArray(b.files) ? b.files : [];
  const n = tx(() => {
    let added = 0;
    for (const k of keys) {
      const r = db.prepare(`UPDATE files SET group_id = ?, participant = ?, copies = ? WHERE upload_key = ? AND status = 'ok' AND order_id IS NULL AND group_id IS NULL`).run(g.id, participant, copies, String(k));
      added += Number(r.changes);
    }
    if (!added) throw new HttpError(400, 'Nahrajte alespoň jeden platný soubor.');
    if (db.prepare('SELECT COUNT(*) c FROM files WHERE group_id = ? AND order_id IS NULL AND deleted_at IS NULL').get(g.id).c > 50) throw new HttpError(400, 'Skupina může mít nejvýše 50 souborů.');
    return added;
  });
  audit(req, 'group.add', 'group', g.code, { participant, files: n }, { type: 'customer', label: participant });
  res.json({ ok: true, added: n });
});
router.delete('/groups/:code/items/:key', (req, res) => {
  const g = getGroup(req);
  if (req.query.t !== g.admin_token) throw new HttpError(403, 'Soubor může odebrat jen organizátor.');
  if (g.status !== 'open') throw new HttpError(409, 'Skupinová objednávka již byla odeslána.');
  const r = db.prepare('UPDATE files SET group_id = NULL WHERE group_id = ? AND upload_key = ? AND order_id IS NULL').run(g.id, req.params.key);
  if (!r.changes) throw new HttpError(404, 'Soubor nenalezen.');
  audit(req, 'group.remove', 'group', g.code, null, { type: 'customer', label: g.organizer_email });
  res.json({ ok: true });
});

module.exports = router;
