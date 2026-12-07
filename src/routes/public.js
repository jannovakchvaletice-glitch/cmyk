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
    cities: CITIES, status_labels: orders.STATUS_LABELS, allowed_ext: ALLOWED_EXT,
    commission_pct: Number(getSetting('commission_pct')),
  });
});

// ---------- katalog ----------
function publicPrinter(p, withDetail = false) {
  const locations = db.prepare('SELECT id, name, street, city, zip, lat, lng, phone, email, hours_json FROM locations WHERE printer_id = ? AND active = 1').all(p.id)
    .map(l => ({ ...l, open_now: util.isOpenAt(l.hours_json), hours: util.parseHours(l.hours_json) }));
  const prices = db.prepare('SELECT paper_size, paper_weight, color, sides, price FROM price_items WHERE printer_id = ? ORDER BY paper_size, paper_weight, color, sides').all(p.id);
  const bindings = db.prepare('SELECT type, price FROM binding_items WHERE printer_id = ?').all(p.id);
  const minBw = prices.filter(x => x.paper_size === 'A4' && x.color === 'bw').map(x => x.price);
  const out = {
    id: p.id, name: p.brand || p.name, legal_name: p.name, ico: p.ico, description: p.description,
    email: p.email, phone: p.phone, web: p.web, locations,
    express_enabled: !!p.express_enabled, express_hours: p.express_hours, standard_hours: p.standard_hours,
    from_price_a4_bw: minBw.length ? Math.min(...minBw) : null,
    services: {
      color: prices.some(x => x.color === 'color'), duplex: prices.some(x => x.sides === 'duplex'),
      a3: prices.some(x => x.paper_size === 'A3'), ring: bindings.some(b => b.type === 'ring'),
    },
  };
  if (withDetail) Object.assign(out, { prices, bindings, express_surcharge_pct: p.express_surcharge_pct, min_order: p.min_order });
  return out;
}

router.get('/printers', (req, res) => {
  const city = String(req.query.city || '').trim();
  let list = db.prepare(`SELECT * FROM printers WHERE status = 'active' ORDER BY COALESCE(brand, name)`).all().map(p => publicPrinter(p));
  if (city) list = list.filter(p => p.locations.some(l => l.city.toLocaleLowerCase('cs') === city.toLocaleLowerCase('cs')));
  res.json(list);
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
      const { pdfPath, pages } = await processUpload(f.path, f.originalname, UPLOAD_DIR);
      db.prepare(`INSERT INTO files(upload_key, original_name, stored_path, pdf_path, pages, size, status) VALUES (?, ?, ?, ?, ?, ?, 'ok')`)
        .run(key, f.originalname, f.path, pdfPath, pages, f.size);
      out.push({ key, name: f.originalname, pages, ok: true });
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
  const f = db.prepare(`SELECT * FROM files WHERE upload_key = ? AND status = 'ok'`).get(req.params.key);
  if (!f) throw new HttpError(404, 'Soubor nenalezen.');
  res.type('application/pdf');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.original_name.replace(/\.[^.]+$/, '') + '.pdf')}`);
  fs.createReadStream(f.pdf_path).pipe(res);
});

function specFromKeys(body) {
  const keys = Array.isArray(body.files) ? body.files.slice(0, 10) : [];
  const files = keys.map(k => db.prepare(`SELECT * FROM files WHERE upload_key = ? AND status = 'ok' AND order_id IS NULL`).get(String(k))).filter(Boolean);
  if (!files.length) throw new HttpError(400, 'Nahrajte alespoň jeden dokument.');
  const spec = pricing.normalizeSpec({ ...body, filePages: files.map(f => f.pages) });
  if (spec.copies > 500) throw new HttpError(400, 'Maximální počet kopií v jedné objednávce je 500.');
  return { spec, files };
}

// ---------- nabídky ----------
router.post('/offers', (req, res) => {
  const { spec } = specFromKeys(req.body);
  const list = pricing.offers(spec, { lat: req.body.lat, lng: req.body.lng });
  res.json({ spec, offers: list });
});

// ---------- objednávky ----------
router.post('/orders', (req, res) => {
  const b = req.body || {};
  const { spec, files } = specFromKeys(b);
  const email = String(b.email || '').trim();
  const phone = String(b.phone || '').trim();
  if (!util.isEmail(email)) throw new HttpError(400, 'Zadejte platný e-mail.');
  if (!util.isPhone(phone)) throw new HttpError(400, 'Zadejte platné telefonní číslo.');
  if (!b.consent) throw new HttpError(400, 'Je třeba souhlasit s obchodními podmínkami a zpracováním osobních údajů.');
  const method = b.payment_method === 'qr' ? 'qr' : (b.payment_method === 'card' ? 'card' : null);
  if (!method) throw new HttpError(400, 'Zvolte způsob platby (karta nebo QR platba).');
  const loc = db.prepare('SELECT * FROM locations WHERE id = ? AND active = 1').get(b.location_id);
  if (!loc) throw new HttpError(400, 'Zvolená provozovna neexistuje.');
  const printer = db.prepare(`SELECT * FROM printers WHERE id = ? AND status = 'active'`).get(loc.printer_id);
  if (!printer) throw new HttpError(400, 'Tiskárna momentálně nepřijímá objednávky.');
  if (method === 'qr' && !printer.iban) throw new HttpError(400, 'Tato tiskárna nemá nastaven účet pro QR platbu. Zvolte platbu kartou.');
  const q = pricing.quote(printer, spec);
  if (!q) throw new HttpError(400, 'Tiskárna zvolenou kombinaci služeb nenabízí.');
  const ready = util.snapToOpening(loc.hours_json, new Date(Date.now() + q.hours * 3600e3));
  const pct = pricing.commissionPctFor(printer);

  const order = tx(() => {
    db.prepare(`INSERT INTO customers(email, phone, name) VALUES (?, ?, ?)
                ON CONFLICT(email) DO UPDATE SET phone = excluded.phone, name = COALESCE(excluded.name, customers.name)`)
      .run(email, phone, String(b.name || '').trim() || null);
    const customer = db.prepare('SELECT id FROM customers WHERE email = ?').get(email);
    const code = util.uniqueOrderCode();
    const vs = String(Date.now()).slice(-10);
    const r = db.prepare(`INSERT INTO orders(code, access_token, customer_id, printer_id, location_id, status, pages, sheets, copies,
        paper_size, paper_weight, color, sides, binding, express, customer_note, contact_email, contact_phone, contact_name,
        price_print, price_binding, price_express, price_min_fill, total, commission_pct, commission_amount, payment_method, variable_symbol, due_at)
      VALUES (?, ?, ?, ?, ?, 'pending_payment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      code, util.token(16), customer.id, printer.id, loc.id, spec.pages, q.sheets, spec.copies,
      spec.paper_size, spec.paper_weight, spec.color, spec.sides, spec.binding, spec.express ? 1 : 0,
      String(b.note || '').slice(0, 1000) || null, email, phone, String(b.name || '').trim() || null,
      q.price_print, q.price_binding, q.price_express, q.price_min_fill, q.total, pct, util.round2(q.total * pct / 100),
      method, vs, ready ? ready.toISOString() : null);
    const id = Number(r.lastInsertRowid);
    for (const f of files) db.prepare('UPDATE files SET order_id = ? WHERE id = ?').run(id, f.id);
    return orders.getOrder(id);
  });
  audit(req, 'order.create', 'order', order.code, { printer_id: printer.id, total: order.total, method }, { type: 'customer', id: order.customer_id, label: email });
  orders.notify(order, 'created');
  res.json({ code: order.code, token: order.access_token });
});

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

module.exports = router;
