#!/usr/bin/env node
'use strict';
/*
 * E2E / API test konzole provozovatele (/admin/), provizí a fakturace, auditního logu a bezpečnosti API.
 *
 * Spuštění (proti běžícímu serveru s čerstvou nebo již použitou demo databází):
 *   BASE_URL=http://localhost:3103 NODE_PATH=$(npm root -g) node tests/e2e/admin.e2e.js
 *
 * Volby (env):
 *   BASE_URL   adresa serveru (výchozí http://localhost:3103)
 *   NO_UI=1    přeskočí Playwright (jen API testy)
 *   HEADFUL=1  spustí prohlížeč viditelně
 *
 * Každý běh spotřebuje 2 tiskárny bez faktury za aktuální měsíc (demo DB má 8) – po ~3 bězích DB resetujte.
 * Skript vytváří vlastní data (objednávky, faktury, admin účet s unikátním e-mailem) a na konci vrací
 * globální nastavení (výchozí provize, pozastavené tiskárny, individuální provize) do původního stavu.
 * Každá kontrola popisuje SPRÁVNÉ chování; selhání = nalezená chyba. Exit code 1 při jakémkoli selhání.
 */

const BASE = (process.env.BASE_URL || 'http://localhost:3103').replace(/\/$/, '');
const HOST = new URL(BASE).host;
const RUN = Date.now().toString(36);
const XSS = '<img src=x onerror=alert(1)>';
const ADMIN = { email: 'admin@cmyk.cz', password: 'admin1234' };
const PRINTER_PW = 'demo1234';
const month = new Date().toISOString().slice(0, 7);

// ---------------------------------------------------------------- mini test framework
const results = [];
let section = '';
function sec(name) { section = name; console.log(`\n=== ${name}`); }
function check(name, cond, info) {
  const ok = !!cond;
  results.push({ section, name, ok, info });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${!ok && info !== undefined ? '  -> ' + (typeof info === 'string' ? info : JSON.stringify(info)).slice(0, 400) : ''}`);
  return ok;
}
const eq = (name, actual, expected) => check(name, actual === expected, { actual, expected });
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const r2 = n => Math.round(n * 100) / 100;

// ---------------------------------------------------------------- HTTP client with cookie jar
class Client {
  constructor(label) { this.label = label; this.sid = null; }
  async req(method, path, { body, json = true, headers = {}, raw = false } = {}) {
    const h = { ...headers };
    if (this.sid) h.cookie = `cmyk_sid=${this.sid}`;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      if (json) { h['content-type'] = h['content-type'] || 'application/json'; payload = typeof body === 'string' ? body : JSON.stringify(body); } else payload = body;
    }
    const res = await fetch(BASE + path, { method, headers: h, body: payload, redirect: 'manual' });
    const sc = res.headers.get('set-cookie');
    if (sc) { const m = /cmyk_sid=([^;]*)/.exec(sc); if (m) this.sid = m[1] || null; this.lastSetCookie = sc; }
    const ct = res.headers.get('content-type') || '';
    let data;
    if (raw) data = Buffer.from(await res.arrayBuffer());
    else if (ct.includes('json')) data = await res.json();
    else data = await res.text();
    return { status: res.status, data, ct, headers: res.headers };
  }
  get(p, o) { return this.req('GET', p, o); }
  post(p, body, o = {}) { return this.req('POST', p, { ...o, body }); }
  put(p, body, o = {}) { return this.req('PUT', p, { ...o, body }); }
  async login(email, password) {
    const r = await this.post('/api/auth/login', { email, password });
    return r;
  }
}

// ---------------------------------------------------------------- data helpers
let PDF;
async function makePdf() {
  const { PDFDocument, StandardFonts } = require('pdf-lib');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 2; i++) doc.addPage([595, 842]).drawText('QA admin test page ' + (i + 1), { x: 50, y: 780, size: 18, font });
  return Buffer.from(await doc.save());
}
async function upload(name = 'qa-test.pdf') {
  const fd = new FormData();
  fd.append('files', new Blob([PDF], { type: 'application/pdf' }), name);
  const r = await new Client().post('/api/uploads', fd);
  if (r.status !== 200 || !r.data[0] || !r.data[0].ok) throw new Error('upload failed: ' + JSON.stringify(r.data));
  return r.data[0].key;
}
async function createOrder({ location_id, email, name, note, method = 'card', fileName }) {
  const key = await upload(fileName);
  const r = await new Client().post('/api/orders', {
    files: [key], copies: 1, color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, binding: 'none',
    location_id, email, phone: '+420 777 123 456', name, note, consent: true, payment_method: method,
  });
  if (r.status !== 200) throw new Error('order create failed: ' + JSON.stringify(r.data));
  return { code: r.data.code, t: r.data.token, email };
}
const payCard = o => new Client().post(`/api/orders/${o.code}/pay-card`, { t: o.t, card_number: '4111111111111111' });
const payTransfer = o => new Client().post(`/api/orders/${o.code}/simulate-transfer`, { t: o.t });

// ---------------------------------------------------------------- main
async function main() {
  PDF = await makePdf();
  const admin = new Client('admin');
  const anon = new Client('anon');

  sec('0. Přihlášení a příprava dat');
  let r = await admin.login(ADMIN.email, ADMIN.password);
  if (!eq('admin login 200', r.status, 200)) throw new Error('Cannot login as admin – aborting');
  check('session cookie HttpOnly + SameSite', /HttpOnly/i.test(admin.lastSetCookie) && /SameSite=Lax|SameSite=Strict/i.test(admin.lastSetCookie), admin.lastSetCookie);
  const adminMe = (await admin.get('/api/auth/me')).data.user;

  const users0 = (await admin.get('/api/admin/users')).data;
  const invoices0 = (await admin.get('/api/admin/invoices')).data;
  const printers0 = (await admin.get('/api/admin/printers')).data;
  const settings0 = (await admin.get('/api/admin/settings')).data;
  const defaultPct = Number(settings0.commission_pct);
  // restore baseline in case a previous run aborted
  if (defaultPct !== 5) await admin.put('/api/admin/settings', { commission_pct: 5 });

  // any invoice for the period (even a cancelled one) blocks a new one – see re-issue check in section 6
  const hasInvoice = pid => invoices0.some(i => i.printer_id === pid && i.period === month);
  const loginOf = pid => { const u = users0.find(x => x.printer_id === pid && x.role === 'printer'); return u && u.email; };
  const candidates = [];
  for (const p of printers0.filter(p => p.status === 'active' && p.iban && p.locations_count > 0 && p.commission_pct == null).sort((a, b) => a.id - b.id)) {
    const det = (await admin.get('/api/admin/printers/' + p.id)).data;
    const loc = det.locations.find(l => l.active);
    const hasA4bw80 = det.prices.some(x => x.paper_size === 'A4' && x.paper_weight === 80 && x.color === 'bw' && x.sides === 'simplex');
    if (loc && hasA4bw80 && loginOf(p.id)) candidates.push({ id: p.id, loc: loc.id, email: loginOf(p.id), invoiced: hasInvoice(p.id), brand: p.brand, name: p.name });
  }
  const freeForInvoice = candidates.filter(c => !c.invoiced);
  if (freeForInvoice.length < 2 || candidates.length < 4) throw new Error('Not enough suitable printers in DB (reset the demo DB): ' + JSON.stringify(candidates));
  const PA = freeForInvoice[0];             // hlavní tiskárna (faktura, override provize)
  const PB = freeForInvoice[1];             // druhá tiskárna (storno faktury, výchozí provize 7 %)
  const rest = candidates.filter(c => c !== PA && c !== PB);
  const PS = rest[0];                       // pozastavení
  const PR = rest[1];                       // reset hesla
  console.log('  printers:', { PA: PA.id, PB: PB.id, PS: PS.id, PR: PR.id });

  const dash0 = (await admin.get('/api/admin/dashboard')).data;
  const custEmail = n => `qa-${RUN}-${n}@example.com`;

  // O1 card paid (XSS name/note), O2 transfer paid, O3 unpaid (qr), O4 PB card paid, O5 PA card paid then cancelled by printer, O6 PB unpaid card
  const O1 = await createOrder({ location_id: PA.loc, email: custEmail(1), name: XSS, note: 'Pozn. ' + XSS, fileName: `${XSS}.pdf` });
  const O2 = await createOrder({ location_id: PA.loc, email: custEmail(2), name: 'Jan Novák', method: 'qr' });
  const O3 = await createOrder({ location_id: PA.loc, email: custEmail(3), name: 'Petr Neplatič', method: 'qr' });
  const O4 = await createOrder({ location_id: PB.loc, email: custEmail(4), name: "O'Brien \"quote\"" });
  const O5 = await createOrder({ location_id: PA.loc, email: custEmail(5), name: 'Storno Zákazník' });
  const O6 = await createOrder({ location_id: PB.loc, email: custEmail(6), name: 'Nezaplaceno' });
  eq('pay O1 by card', (await payCard(O1)).status, 200);
  eq('pay O2 via simulate-transfer', (await payTransfer(O2)).status, 200);
  eq('pay O4 by card', (await payCard(O4)).status, 200);
  eq('pay O5 by card', (await payCard(O5)).status, 200);
  r = await new Client().post(`/api/orders/${O1.code}/pay-card`, { t: O1.t, card_number: '4111111111111111' });
  eq('paying an already paid order -> 409', r.status, 409);
  r = await new Client().post(`/api/orders/${O1.code}/messages`, { t: O1.t, body: 'Zpráva ' + XSS });
  eq('customer message with XSS payload accepted', r.status, 200);

  const pa = new Client('printerA');
  eq('printer A login', (await pa.login(PA.email, PRINTER_PW)).status, 200);
  r = await pa.post(`/api/printer/orders/${O5.code}/action`, { action: 'cancel', reason: 'QA zrušení ' + XSS });
  eq('printer cancels paid O5', r.status, 200);
  r = await pa.post(`/api/printer/orders/${O1.code}/messages`, { body: 'Tiskárna ' + XSS });
  eq('printer message with XSS', r.status, 200);

  const ord = async o => (await admin.get('/api/admin/orders/' + o.code)).data;
  const o1 = await ord(O1), o2 = await ord(O2), o4 = await ord(O4), o5 = await ord(O5);
  eq('O5 status cancelled', o5.status, 'cancelled');
  eq('O5 payment_status refunded after cancelling paid order', o5.payment_status, 'refunded');
  check('O5 cancelled_at set', !!o5.cancelled_at);
  eq('O1 commission_pct = default 5 %', o1.commission_pct, 5);
  check('O1 commission_amount = 5 % of total', near(o1.commission_amount, r2(o1.total * 0.05)), o1);

  // ------------------------------------------------------------------ 1. dashboard
  sec('1. Přehled (dashboard)');
  const dash1 = (await admin.get('/api/admin/dashboard')).data;
  eq('orders_total +6', dash1.orders_total - dash0.orders_total, 6);
  eq('orders_pending_payment +2', dash1.orders_pending_payment - dash0.orders_pending_payment, 2);
  eq('orders_open +3', dash1.orders_open - dash0.orders_open, 3);
  const gmvDelta = o1.total + o2.total + o4.total;
  check('month_gmv delta = paid (non-refunded) totals', near(dash1.month_gmv - dash0.month_gmv, gmvDelta), { delta: dash1.month_gmv - dash0.month_gmv, gmvDelta });
  check('month_commission delta = sum of 5 % commissions', near(dash1.month_commission - dash0.month_commission, o1.commission_amount + o2.commission_amount + o4.commission_amount));
  eq('commission_pct shown = 5', dash1.commission_pct, 5);
  check('customers count increased by 6', dash1.customers - dash0.customers === 6, { d0: dash0.customers, d1: dash1.customers });

  // ------------------------------------------------------------------ 2. orders
  sec('2. Objednávky');
  let list = (await admin.get('/api/admin/orders?q=' + O1.code)).data;
  check('search by code returns exactly O1', list.length === 1 && list[0].code === O1.code, list.map(x => x.code));
  list = (await admin.get('/api/admin/orders?q=' + encodeURIComponent(custEmail(2)))).data;
  check('search by e-mail', list.length === 1 && list[0].code === O2.code);
  list = (await admin.get('/api/admin/orders?status=cancelled')).data;
  check('status filter cancelled contains O5 and only cancelled', list.some(x => x.code === O5.code) && list.every(x => x.status === 'cancelled'));
  list = (await admin.get('/api/admin/orders?status=pending_payment&q=' + RUN)).data;
  check('status + query combined -> O3, O6', list.length === 2 && list.every(x => [O3.code, O6.code].includes(x.code)), list.map(x => x.code));
  list = (await admin.get('/api/admin/orders?q=' + encodeURIComponent('Petr Neplatič'))).data;
  check('[UX] search by customer name finds order', list.some(x => x.code === O3.code), 'search does not cover contact_name');
  for (const q of ["' OR 1=1 --", '"; DROP TABLE orders; --', "%' UNION SELECT * FROM users --"]) {
    r = await admin.get('/api/admin/orders?q=' + encodeURIComponent(q));
    check(`SQL-ish search "${q}" -> 200, no rows`, r.status === 200 && Array.isArray(r.data) && r.data.length === 0, r.status);
  }
  r = await admin.get('/api/admin/customers?q=' + encodeURIComponent("' OR '1'='1"));
  check('SQL-ish customer search -> 200, no rows', r.status === 200 && r.data.length === 0);
  r = await admin.get('/api/admin/audit?q=' + encodeURIComponent("') OR 1=1 --"));
  check('SQL-ish audit search -> 200', r.status === 200 && Array.isArray(r.data));
  r = await admin.get('/api/admin/orders?q=%25');
  check('[minor] LIKE wildcard "%" is treated literally', r.data.length === 0, `returned ${r.data.length} rows (wildcards not escaped)`);

  check('detail has history, emails, files, access_token', Array.isArray(o1.history) && o1.history.length >= 3 && o1.emails.length >= 2 && o1.files.length === 1 && !!o1.access_token);
  check('detail history contains order.create, payment.card, order.status', ['order.create', 'payment.card', 'order.status'].every(a => o1.history.some(h => h.action === a)));

  // contact edit
  r = await admin.put('/api/admin/orders/' + O2.code, { contact_name: 'Jan Upravený', contact_phone: '+420 600 000 001' });
  eq('edit contact -> 200', r.status, 200);
  let o2b = await ord(O2);
  check('contact persisted', o2b.contact_name === 'Jan Upravený' && o2b.contact_phone === '+420 600 000 001');
  eq('invalid e-mail -> 400', (await admin.put('/api/admin/orders/' + O2.code, { contact_email: 'nope' })).status, 400);
  eq('negative price -> 400', (await admin.put('/api/admin/orders/' + O2.code, { total: -5 })).status, 400);
  eq('commission 150 % -> 400', (await admin.put('/api/admin/orders/' + O2.code, { commission_pct: 150 })).status, 400);
  eq('price "abc" -> 400', (await admin.put('/api/admin/orders/' + O2.code, { total: 'abc' })).status, 400);
  // price/commission recompute
  r = await admin.put('/api/admin/orders/' + O2.code, { total: 200 });
  o2b = await ord(O2);
  check('price 200 -> commission recomputed 10.00 (5 %)', o2b.total === 200 && near(o2b.commission_amount, 10), { total: o2b.total, ca: o2b.commission_amount });
  r = await admin.put('/api/admin/orders/' + O2.code, { total: 300, commission_pct: 10 });
  o2b = await ord(O2);
  check('price 300 + 10 % -> commission 30.00', o2b.total === 300 && o2b.commission_pct === 10 && near(o2b.commission_amount, 30), { total: o2b.total, pct: o2b.commission_pct, ca: o2b.commission_amount });
  // empty string (UI sends "" when the field is cleared)
  r = await admin.put('/api/admin/orders/' + O2.code, { total: '' });
  o2b = await ord(O2);
  check('empty price "" is rejected (not silently set to 0)', r.status === 400 && o2b.total === 300, { status: r.status, total: o2b.total });
  if (o2b.total !== 300) await admin.put('/api/admin/orders/' + O2.code, { total: 300 });
  r = await admin.put('/api/admin/orders/' + O2.code, { commission_pct: '' });
  o2b = await ord(O2);
  check('empty commission "" is rejected (not silently 0 %)', r.status === 400 && o2b.commission_pct === 10, { status: r.status, pct: o2b.commission_pct });
  if (o2b.commission_pct !== 10) await admin.put('/api/admin/orders/' + O2.code, { commission_pct: 10 });
  // atomicity: unknown status must not leave partial update
  r = await admin.put('/api/admin/orders/' + O2.code, { contact_name: 'Partial ' + RUN, status: 'bogus' });
  o2b = await ord(O2);
  check('unknown status -> 400 and nothing else changed', r.status === 400 && o2b.contact_name === 'Jan Upravený', { status: r.status, name: o2b.contact_name });
  if (o2b.contact_name !== 'Jan Upravený') await admin.put('/api/admin/orders/' + O2.code, { contact_name: 'Jan Upravený' });
  // status change
  r = await admin.put('/api/admin/orders/' + O2.code, { status: 'accepted', reason: 'QA přijetí' });
  o2b = await ord(O2);
  check('status -> accepted, accepted_at set', o2b.status === 'accepted' && !!o2b.accepted_at);
  const stEntry = o2b.history.filter(h => h.action === 'order.status').pop();
  check('order.status audit by admin with reason', stEntry && stEntry.actor_type === 'admin' && stEntry.actor_label === ADMIN.email && JSON.parse(stEntry.details).reason === 'QA přijetí', stEntry);
  r = await admin.put('/api/admin/orders/' + O2.code, { status: 'cancelled', reason: 'QA admin storno' });
  o2b = await ord(O2);
  check('admin cancel of paid order -> cancelled, refunded, cancelled_at, reason', o2b.status === 'cancelled' && o2b.payment_status === 'refunded' && !!o2b.cancelled_at && o2b.cancel_reason === 'QA admin storno', { s: o2b.status, ps: o2b.payment_status });
  check('customer + printer got cancellation e-mail', o2b.emails.filter(e => /zrušena/.test(e.subject)).length >= 2);
  // admin re-opening a cancelled+refunded order
  r = await admin.put('/api/admin/orders/' + O2.code, { status: 'paid', reason: 'QA reopen' });
  o2b = await ord(O2);
  check('[logic] cancelled/refunded order cannot be silently set back to "paid" without a payment (or transition is validated)', r.status >= 400 || o2b.payment_status !== 'paid',
    { status: r.status, payment_status: o2b.payment_status, note: 'admin can move order to any status; paid_at is overwritten to now and payment_status flips refunded->paid' });
  if (o2b.status !== 'cancelled') await admin.put('/api/admin/orders/' + O2.code, { status: 'cancelled', reason: 'QA restore' });
  // admin message
  r = await admin.post(`/api/admin/orders/${O4.code}/messages`, { body: 'Dotaz podpory ' + RUN });
  eq('admin message -> 200', r.status, 200);
  eq('empty admin message -> 400', (await admin.post(`/api/admin/orders/${O4.code}/messages`, { body: '  ' })).status, 400);
  const o4b = await ord(O4);
  check('message stored with sender admin', o4b.messages.some(m => m.sender === 'admin' && m.body.includes(RUN)));
  const amail = o4b.emails.find(e => e.body.includes(RUN));
  check('customer e-mail sent for admin message', amail && amail.to_email === O4.email);
  check('[UX] admin message e-mail does not claim it is from the printer', amail && !/^Tiskárna/.test(amail.body), amail && amail.body.split('\n')[0]);
  const cust4 = await new Client().get(`/api/orders/${O4.code}?t=${O4.t}`);
  check('customer sees admin message', cust4.data.messages.some(m => m.sender === 'admin'));
  // file download
  r = await admin.get(`/api/admin/orders/${O1.code}/files/${o1.files[0].id}`, { raw: true });
  check('admin file download -> PDF', r.status === 200 && r.ct.includes('pdf') && r.data.slice(0, 4).toString() === '%PDF', r.status);
  r = await admin.get(`/api/admin/orders/${O4.code}/files/${o1.files[0].id}`);
  eq('file of another order -> 404', r.status, 404);
  // customer view link token
  r = await new Client().get(`/api/orders/${O1.code}?t=${o1.access_token}`);
  check('"Zákaznický pohled" token works', r.status === 200 && r.data.code === O1.code && r.data.access_token === undefined);

  // ------------------------------------------------------------------ 3. printers
  sec('3. Tiskárny');
  const pbBank = (await admin.get('/api/admin/printers/' + PB.id)).data.bank_account;
  r = await admin.put('/api/admin/printers/' + PB.id, { brand: 'QA ' + XSS, phone: '+420 111 222 333' });
  eq('edit printer brand/phone -> 200', r.status, 200);
  let pbDet = (await admin.get('/api/admin/printers/' + PB.id)).data;
  check('printer edit persisted', pbDet.brand === 'QA ' + XSS && pbDet.phone === '+420 111 222 333');
  eq('invalid printer status -> 400', (await admin.put('/api/admin/printers/' + PB.id, { status: 'deleted' })).status, 400);
  eq('invalid printer commission 101 -> 400', (await admin.put('/api/admin/printers/' + PB.id, { commission_pct: 101 })).status, 400);
  eq('invalid bank account (checksum) -> 400', (await admin.put('/api/admin/printers/' + PB.id, { bank_account: '12345/0100' })).status, 400);
  r = await admin.put('/api/admin/printers/' + PB.id, { bank_account: '123/0000' });
  if (r.status !== 400) console.log('  WARN  [minor] neexistující kód banky 0000 přijat – kontroluje se jen kontrolní součet (známé omezení)');
  if (r.status === 200) await admin.put('/api/admin/printers/' + PB.id, { bank_account: pbBank });
  r = await admin.put('/api/admin/printers/' + PB.id, { name: '' });
  check('clearing required "Obchodní firma" -> 400 (not 500)', r.status === 400, { status: r.status, body: r.data });
  // suspend
  r = await admin.put('/api/admin/printers/' + PS.id, { status: 'suspended' });
  eq('suspend printer -> 200', r.status, 200);
  const pub = (await anon.get('/api/printers')).data;
  check('suspended printer not in /api/printers', !pub.some(p => p.id === PS.id));
  eq('suspended printer profile /api/printers/:id -> 404', (await anon.get('/api/printers/' + PS.id)).status, 404);
  const key = await upload();
  r = await anon.post('/api/offers', { files: [key], copies: 1, color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, binding: 'none' });
  check('suspended printer not in offers', r.status === 200 && !r.data.offers.some(o => o.printer_id === PS.id || o.location_id === PS.loc), r.status);
  r = await anon.post('/api/orders', { files: [key], location_id: PS.loc, email: custEmail('s'), phone: '777123456', consent: true, payment_method: 'card' });
  eq('order to suspended printer -> 400', r.status, 400);
  const ps = new Client('printerS');
  r = await ps.login(PS.email, PRINTER_PW);
  if (r.status === 200) {
    eq('suspended printer cannot publish (403)', (await ps.post('/api/printer/publish', {})).status, 403);
  } else check('suspended printer can still log in to see orders', false, r.status);
  await admin.put('/api/admin/printers/' + PS.id, { status: 'active' });
  check('re-activated printer back in /api/printers', (await anon.get('/api/printers')).data.some(p => p.id === PS.id));
  // commission override
  eq('override PA commission 10 % -> 200', (await admin.put('/api/admin/printers/' + PA.id, { commission_pct: 10 })).status, 200);
  const O7 = await createOrder({ location_id: PA.loc, email: custEmail(7), name: 'Override Test' });
  await payCard(O7);
  const o7 = await ord(O7);
  eq('new order on PA uses override 10 %', o7.commission_pct, 10);
  check('new order commission amount 10 %', near(o7.commission_amount, r2(o7.total * 0.10)));
  eq('old order O1 keeps 5 %', (await ord(O1)).commission_pct, 5);
  // reset password
  const pr = new Client('printerR');
  eq('printer R login with old password', (await pr.login(PR.email, PRINTER_PW)).status, 200);
  r = await admin.post(`/api/admin/printers/${PR.id}/reset-password`, {});
  check('reset password -> 200 with e-mail', r.status === 200 && r.data.email === PR.email, r.data);
  eq('old printer session invalidated (401)', (await pr.get('/api/printer/profile')).status, 401);
  eq('old password no longer works', (await new Client().login(PR.email, PRINTER_PW)).status, 401);
  const outbox = (await admin.get('/api/admin/outbox')).data;
  const pwMail = outbox.find(m => m.to_email === PR.email && /nové heslo/.test(m.subject));
  const newPw = pwMail && (/heslo: (\S+)/.exec(pwMail.body) || [])[1];
  check('reset e-mail in outbox with new password', !!newPw);
  if (newPw) {
    const pr2 = new Client();
    eq('login with new password', (await pr2.login(PR.email, newPw)).status, 200);
    await pr2.post('/api/auth/change-password', { old_password: newPw, new_password: PRINTER_PW }); // restore for reruns
  }

  // ------------------------------------------------------------------ 4. customers
  sec('4. Zákazníci');
  let custs = (await admin.get('/api/admin/customers?q=' + RUN)).data;
  eq('customer search by run id finds our 7 customers', custs.length, 7);
  const c1 = custs.find(c => c.email === custEmail(1)), c2 = custs.find(c => c.email === custEmail(2));
  check('customer row has orders_count and spent', c1 && c1.orders_count === 1 && near(c1.spent, o1.total), c1);
  custs = (await admin.get('/api/admin/customers?q=' + encodeURIComponent('Storno Zák'))).data;
  check('customer search by name', custs.some(c => c.email === custEmail(5)));
  r = await admin.get('/api/admin/customers/' + c1.id);
  check('customer detail has orders', r.status === 200 && r.data.orders.length === 1 && r.data.orders[0].code === O1.code);
  r = await admin.put('/api/admin/customers/' + c2.id, { name: 'Jan Novák ' + XSS, note: 'VIP ' + XSS, phone: '+420 600 600 600' });
  eq('edit customer -> 200', r.status, 200);
  r = await admin.get('/api/admin/customers/' + c2.id);
  check('customer edit persisted', r.data.name === 'Jan Novák ' + XSS && r.data.note === 'VIP ' + XSS);
  eq('duplicate e-mail -> 409', (await admin.put('/api/admin/customers/' + c2.id, { email: custEmail(1) })).status, 409);
  eq('duplicate e-mail different case -> 409', (await admin.put('/api/admin/customers/' + c2.id, { email: custEmail(1).toUpperCase() })).status, 409);
  eq('invalid customer e-mail -> 400', (await admin.put('/api/admin/customers/' + c2.id, { email: 'x@' })).status, 400);
  eq('unknown customer -> 404', (await admin.get('/api/admin/customers/999999')).status, 404);

  // ------------------------------------------------------------------ 5. settings
  sec('5. Nastavení');
  eq('set default commission 7 % -> 200', (await admin.put('/api/admin/settings', { commission_pct: 7 })).status, 200);
  eq('/api/meta reflects 7 %', (await anon.get('/api/meta')).data.commission_pct, 7);
  const O8 = await createOrder({ location_id: PB.loc, email: custEmail(8), name: 'Sedm procent' });
  await payCard(O8);
  const o8 = await ord(O8);
  eq('new order on printer without override uses 7 %', o8.commission_pct, 7);
  eq('existing order O4 unchanged (5 %)', (await ord(O4)).commission_pct, 5);
  eq('PA override (10 %) wins over default 7 %', (await ord(await createOrder({ location_id: PA.loc, email: custEmail(9) }))).commission_pct, 10);
  for (const bad of [-1, 101, 'abc', '', null]) {
    r = await admin.put('/api/admin/settings', { commission_pct: bad });
    const now = (await admin.get('/api/admin/settings')).data.commission_pct;
    check(`invalid commission ${JSON.stringify(bad)} -> 400, setting unchanged`, r.status === 400 && now === '7', { status: r.status, now });
    if (now !== '7') await admin.put('/api/admin/settings', { commission_pct: 7 });
  }
  eq('invalid due days 0 -> 400', (await admin.put('/api/admin/settings', { invoice_due_days: 0 })).status, 400);
  r = await admin.put('/api/admin/settings', { commission_pct: 8, invoice_due_days: 500 });
  let sNow = (await admin.get('/api/admin/settings')).data;
  check('mixed valid+invalid settings -> 400 and nothing saved (atomic)', r.status === 400 && sNow.commission_pct === '7', { status: r.status, commission_pct: sNow.commission_pct });
  const lastSettingsAudit = (await admin.get('/api/admin/audit?q=admin.settings_update')).data[0];
  check('…and if anything was saved it is audited', sNow.commission_pct === '7' || (lastSettingsAudit && JSON.parse(lastSettingsAudit.details).commission_pct && JSON.parse(lastSettingsAudit.details).commission_pct.to === '8'),
    'commission changed to 8 without an audit record');
  await admin.put('/api/admin/settings', { commission_pct: 7 });
  r = await admin.put('/api/admin/settings', {});
  const emptyAudit = (await admin.get('/api/admin/audit?limit=1')).data[0];
  check('[minor] no-op settings save does not create empty audit record', !(emptyAudit.action === 'admin.settings_update' && emptyAudit.details === '{}'), emptyAudit);

  // ------------------------------------------------------------------ 6. commissions & invoices
  sec('6. Provize a fakturace');
  const allOrders = (await admin.get('/api/admin/orders')).data;
  const expectFor = pid => {
    const os = allOrders.filter(o => o.printer_id === pid && o.payment_status === 'paid' && (o.paid_at || '').slice(0, 7) === month);
    return { count: os.length, base: r2(os.reduce((s, o) => s + o.total, 0)), comm: r2(os.reduce((s, o) => s + o.commission_amount, 0)) };
  };
  let com = (await admin.get('/api/admin/commissions?period=' + month)).data;
  let rowA = com.rows.find(x => x.printer_id === PA.id);
  const expA = expectFor(PA.id);
  check('PA monthly aggregation = paid orders (cancelled/refunded excluded)', rowA && rowA.orders_count === expA.count && near(rowA.base_amount, expA.base) && near(rowA.commission_amount, expA.comm), { rowA, expA });
  check('refunded O5 not counted', !allOrders.some(o => o.code === O5.code && o.payment_status === 'paid'));
  eq('commissions with bogus period falls back to current month', (await admin.get('/api/admin/commissions?period=' + encodeURIComponent("2024-01' OR 1=1"))).data.period, month);
  eq('issue invoice for unfinished period without force -> 400', (await admin.post('/api/admin/invoices', { printer_id: PA.id, period: month })).status, 400);
  eq('issue invoice bad period -> 400', (await admin.post('/api/admin/invoices', { printer_id: PA.id, period: '2026-13x' })).status, 400);
  r = await admin.post('/api/admin/invoices', { printer_id: PA.id, period: month, force: true });
  eq('issue invoice PA (force) -> 200', r.status, 200);
  const invA = r.data;
  check('invoice totals match aggregation', invA.orders_count === expA.count && near(invA.commission_amount, expA.comm) && invA.status === 'issued', invA);
  eq('issue twice -> 409', (await admin.post('/api/admin/invoices', { printer_id: PA.id, period: month, force: true })).status, 409);
  const invDet = (await admin.get('/api/admin/invoices/' + invA.id)).data;
  check('invoice detail lists orders incl. O1, O7; excludes O5', invDet.orders.some(o => o.code === O1.code) && invDet.orders.some(o => o.code === O7.code) && !invDet.orders.some(o => o.code === O5.code));
  check('O1 got invoice_id', (await ord(O1)).invoice_id === invA.id);
  eq('edit price of invoiced order -> 409', (await admin.put('/api/admin/orders/' + O1.code, { total: 1 })).status, 409);
  eq('edit commission of invoiced order -> 409', (await admin.put('/api/admin/orders/' + O1.code, { commission_pct: 1 })).status, 409);
  check('invoice e-mail to printer', (await admin.get('/api/admin/outbox')).data.some(m => m.subject.includes(invA.number)));
  // cancelling an invoiced order
  r = await admin.put('/api/admin/orders/' + O7.code, { status: 'cancelled', reason: 'QA storno vyfakturované' });
  const o7b = await ord(O7);
  const invDet2 = (await admin.get('/api/admin/invoices/' + invA.id)).data;
  check('[logic] cancelling an invoiced order is blocked or invoice corrected (refunded order must not stay billed)',
    r.status === 409 || !invDet2.orders.some(o => o.code === O7.code) || !near(invDet2.commission_amount, invA.commission_amount),
    { status: r.status, order_payment_status: o7b.payment_status, invoice_still_contains_O7: invDet2.orders.some(o => o.code === O7.code), invoice_amount: invDet2.commission_amount });
  // printer A sees invoice
  r = await pa.get('/api/printer/invoices');
  check('printer sees own invoice', r.status === 200 && r.data.some(i => i.id === invA.id));
  // mark paid
  eq('mark invoice paid -> 200', (await admin.put('/api/admin/invoices/' + invA.id, { status: 'paid' })).status, 200);
  let invs = (await admin.get('/api/admin/invoices')).data;
  let ia = invs.find(i => i.id === invA.id);
  check('invoice status paid + paid_at', ia.status === 'paid' && !!ia.paid_at);
  eq('invalid invoice status -> 400', (await admin.put('/api/admin/invoices/' + invA.id, { status: 'foo' })).status, 400);
  r = await admin.put('/api/admin/invoices/' + invA.id, { status: 'issued' });
  check('[logic] paid invoice cannot be moved back to "issued" (transition validation)', r.status >= 400, r.status);
  if (r.status < 400) await admin.put('/api/admin/invoices/' + invA.id, { status: 'paid' });
  // storno on PB
  r = await admin.post('/api/admin/invoices', { printer_id: PB.id, period: month, force: true });
  eq('issue invoice PB -> 200', r.status, 200);
  const invB = r.data;
  check('O4 + O8 (5 % and 7 %) on invoice PB', invB.orders_count === expectFor(PB.id).count && near(invB.commission_amount, expectFor(PB.id).comm), { invB, exp: expectFor(PB.id) });
  eq('storno PB invoice -> 200', (await admin.put('/api/admin/invoices/' + invB.id, { status: 'cancelled' })).status, 200);
  check('storno released orders (invoice_id NULL)', (await ord(O4)).invoice_id === null && (await ord(O8)).invoice_id === null);
  com = (await admin.get('/api/admin/commissions?period=' + month)).data;
  const rowB = com.rows.find(x => x.printer_id === PB.id);
  check('after storno, commissions row shows uninvoiced orders again', rowB && rowB.uninvoiced === invB.orders_count, rowB);
  r = await admin.post('/api/admin/invoices', { printer_id: PB.id, period: month, force: true });
  check('re-issue invoice after storno for same period is possible', r.status === 200, { status: r.status, body: r.data });
  r = await admin.put('/api/admin/invoices/' + invB.id, { status: 'issued' });
  check('[logic] cancelled invoice cannot be revived to "issued"/"paid"', r.status >= 400, r.status);
  if (r.status < 400) await admin.put('/api/admin/invoices/' + invB.id, { status: 'cancelled' });
  r = await new Client().get('/api/admin/invoices');
  eq('invoices require auth', r.status, 401);

  // ------------------------------------------------------------------ 7. users
  sec('7. Uživatelé');
  const qaEmail = `qa-admin-${RUN}@cmyk.cz`;
  eq('create admin -> 200', (await admin.post('/api/admin/users', { email: qaEmail, name: 'QA ' + XSS, password: 'qapassword1' })).status, 200);
  eq('duplicate admin e-mail -> 409', (await admin.post('/api/admin/users', { email: qaEmail.toUpperCase(), password: 'qapassword1' })).status, 409);
  eq('short password -> 400', (await admin.post('/api/admin/users', { email: 'x' + qaEmail, password: 'short' })).status, 400);
  eq('invalid e-mail -> 400', (await admin.post('/api/admin/users', { email: 'nope', password: 'qapassword1' })).status, 400);
  const qa = new Client('qaAdmin');
  eq('new admin can log in', (await qa.login(qaEmail, 'qapassword1')).status, 200);
  eq('new admin can access console', (await qa.get('/api/admin/dashboard')).status, 200);
  const qaUser = (await admin.get('/api/admin/users')).data.find(u => u.email === qaEmail);
  eq('block user -> 200', (await admin.put('/api/admin/users/' + qaUser.id, { active: false })).status, 200);
  eq('blocked user session stops working (401)', (await qa.get('/api/admin/dashboard')).status, 401);
  eq('blocked user cannot log in', (await new Client().login(qaEmail, 'qapassword1')).status, 401);
  eq('unblock -> 200', (await admin.put('/api/admin/users/' + qaUser.id, { active: true })).status, 200);
  eq('unblocked user can log in', (await qa.login(qaEmail, 'qapassword1')).status, 200);
  eq('cannot block yourself (active:false) -> 400', (await admin.put('/api/admin/users/' + adminMe.id, { active: false })).status, 400);
  r = await qa.put('/api/admin/users/' + qaUser.id, { active: 0 });
  check('cannot block yourself with active:0 / "false" either', r.status === 400, { status: r.status });
  await admin.put('/api/admin/users/' + qaUser.id, { active: true });
  // printer user block
  const pb = new Client('printerB');
  eq('printer B login', (await pb.login(PB.email, PRINTER_PW)).status, 200);
  const pbUser = (await admin.get('/api/admin/users')).data.find(u => u.email === PB.email);
  await admin.put('/api/admin/users/' + pbUser.id, { active: false });
  eq('blocked printer session -> 401', (await pb.get('/api/printer/orders')).status, 401);
  await admin.put('/api/admin/users/' + pbUser.id, { active: true });

  // ------------------------------------------------------------------ 8. audit
  sec('8. Auditní log');
  const auditAll = (await admin.get('/api/admin/audit?limit=2000')).data;
  const expectAudit = [
    ['admin.order_update', 'order', O2.code], ['order.status', 'order', O2.code], ['order.message', 'order', O4.code],
    ['order.file_download', 'order', O1.code], ['admin.printer_update', 'printer', String(PB.id)], ['admin.printer_update', 'printer', String(PS.id)],
    ['admin.printer_update', 'printer', String(PA.id)], ['admin.printer_password_reset', 'user', null], ['admin.customer_update', 'customer', String(c2.id)],
    ['admin.settings_update', 'settings', null], ['invoice.issue', 'invoice', invA.number], ['invoice.status', 'invoice', invA.number],
    ['invoice.status', 'invoice', invB.number], ['admin.user_create', 'user', String(qaUser.id)], ['admin.user_update', 'user', String(qaUser.id)],
  ];
  for (const [action, entity, id] of expectAudit) {
    const e = auditAll.find(a => a.action === action && a.entity === entity && (id == null || a.entity_id === id) && a.actor_type === 'admin');
    check(`audit ${action} ${entity} ${id ?? ''} (actor admin, label, ip, details)`, e && e.actor_label && e.ip && (action === 'admin.settings_update' || e.details), e || 'missing');
  }
  const susp = auditAll.find(a => a.action === 'admin.printer_update' && a.entity_id === String(PS.id) && a.details && a.details.includes('suspended'));
  check('suspension recorded with from/to in details', !!susp);
  const pr7 = auditAll.find(a => a.action === 'admin.printer_update' && a.entity_id === String(PA.id) && a.details.includes('commission_pct'));
  check('commission override recorded', !!pr7);
  check('printer cancel recorded with actor printer', auditAll.some(a => a.action === 'order.status' && a.entity_id === O5.code && a.actor_type === 'printer'));
  check('payment by system actor recorded', auditAll.some(a => a.action === 'order.status' && a.entity_id === O1.code && a.actor_type === 'system'));
  const filt = (await admin.get('/api/admin/audit?q=invoice.issue')).data;
  check('audit filter works', filt.length >= 1 && filt.every(a => JSON.stringify(a).includes('invoice.issue')));
  const filt2 = (await admin.get('/api/admin/audit?q=' + O5.code)).data;
  check('audit filter by order code', filt2.length >= 3 && filt2.every(a => JSON.stringify(a).includes(O5.code)));
  // IP spoofing
  await admin.put('/api/admin/customers/' + c2.id, { note: 'ip test ' + RUN }, { headers: { 'x-forwarded-for': '6.6.6.6' } });
  const ipEntry = (await admin.get('/api/admin/audit?q=' + encodeURIComponent('ip test ' + RUN))).data[0];
  check('[security] audit IP cannot be spoofed via X-Forwarded-For from a direct client', ipEntry && ipEntry.ip !== '6.6.6.6', ipEntry && ipEntry.ip);
  // mutating actions that are not audited
  r = await admin.post('/api/auth/logout', {}); // logout is audited, then re-login
  await admin.login(ADMIN.email, ADMIN.password);

  // ------------------------------------------------------------------ 9. security
  sec('9. Bezpečnost API');
  const adminGets = ['/api/admin/dashboard', '/api/admin/orders', `/api/admin/orders/${O1.code}`, `/api/admin/orders/${O1.code}/files/${o1.files[0].id}`, '/api/admin/printers', `/api/admin/printers/${PA.id}`,
    '/api/admin/customers', '/api/admin/users', '/api/admin/settings', '/api/admin/commissions', '/api/admin/invoices', `/api/admin/invoices/${invA.id}`, '/api/admin/audit', '/api/admin/outbox'];
  const adminMut = [['PUT', `/api/admin/orders/${O1.code}`, { contact_name: 'hack' }], ['POST', `/api/admin/orders/${O1.code}/messages`, { body: 'hack' }], ['PUT', `/api/admin/printers/${PA.id}`, { status: 'suspended' }],
    ['POST', `/api/admin/printers/${PA.id}/reset-password`, {}], ['PUT', `/api/admin/customers/${c1.id}`, { name: 'hack' }], ['POST', '/api/admin/users', { email: 'h@h.cz', password: 'hackhack1' }],
    ['PUT', `/api/admin/users/1`, { active: false }], ['PUT', '/api/admin/settings', { commission_pct: 0 }], ['POST', '/api/admin/invoices', { printer_id: PA.id, period: '2020-01' }], ['PUT', `/api/admin/invoices/${invA.id}`, { status: 'cancelled' }]];
  let unauthOk = true, printerOk = true; const bad = [];
  for (const p of adminGets) {
    const a = await anon.get(p); if (a.status !== 401) { unauthOk = false; bad.push(['anon', p, a.status]); }
    const b = await pa.get(p); if (b.status !== 403) { printerOk = false; bad.push(['printer', p, b.status]); }
  }
  for (const [m, p, body] of adminMut) {
    const a = await anon.req(m, p, { body }); if (a.status !== 401) { unauthOk = false; bad.push(['anon', m, p, a.status]); }
    const b = await pa.req(m, p, { body }); if (b.status !== 403) { printerOk = false; bad.push(['printer', m, p, b.status]); }
  }
  check('all /api/admin/* refuse unauthenticated (401)', unauthOk, bad);
  check('all /api/admin/* refuse printer role (403)', printerOk, bad);
  check('nothing changed by refused requests', (await ord(O1)).contact_name === XSS && (await admin.get('/api/admin/settings')).data.commission_pct === '7');
  // customer endpoints need token
  const c = new Client();
  for (const [m, p, body] of [['GET', `/api/orders/${O3.code}`], ['GET', `/api/orders/${O3.code}?t=wrong`], ['GET', `/api/orders/${O3.code}/qr.png`], ['GET', `/api/orders/${O1.code}/files/${o1.files[0].id}`],
    ['POST', `/api/orders/${O3.code}/pay-card`, { card_number: '4111111111111111' }], ['POST', `/api/orders/${O3.code}/simulate-transfer`, {}], ['POST', `/api/orders/${O3.code}/messages`, { body: 'x' }],
    ['POST', `/api/orders/${O3.code}/cancel`, { t: 'wrong' }]]) {
    r = await c.req(m, p, { body });
    eq(`customer ${m} ${p.replace(/\?.*/, '')} without valid token -> 404`, r.status, 404);
  }
  eq('O3 still pending after token-less attempts', (await ord(O3)).status, 'pending_payment');
  eq('customer endpoint with token works', (await c.get(`/api/orders/${O3.code}?t=${O3.t}`)).status, 200);
  check('customer API does not leak access_token', !('access_token' in (await c.get(`/api/orders/${O3.code}?t=${O3.t}`)).data));
  // CSRF
  r = await admin.req('PUT', '/api/admin/settings', { body: JSON.stringify({ commission_pct: 1 }), headers: { 'content-type': 'text/plain' } });
  eq('CSRF: text/plain -> 415', r.status, 415);
  r = await admin.req('POST', '/api/admin/users', { body: 'email=a@b.cz&password=12345678', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  eq('CSRF: form-urlencoded -> 415', r.status, 415);
  r = await admin.req('PUT', '/api/admin/settings', { body: { commission_pct: 1 }, headers: { origin: 'https://evil.example' } });
  eq('CSRF: foreign Origin -> 403', r.status, 403);
  r = await admin.req('PUT', '/api/admin/settings', { body: { commission_pct: 1 }, headers: { origin: 'null' } });
  check('CSRF: Origin "null" (sandboxed iframe) -> 403, not 500', r.status === 403, r.status);
  r = await admin.req('PUT', '/api/admin/settings', { body: { commission_pct: 7 }, headers: { origin: BASE } });
  eq('same Origin -> 200', r.status, 200);
  eq('commission still 7 after CSRF attempts', (await admin.get('/api/admin/settings')).data.commission_pct, '7');
  r = await admin.req('PUT', '/api/admin/settings', { body: '{bad json', headers: { 'content-type': 'application/json' } });
  eq('malformed JSON -> 400', r.status, 400);
  r = await admin.req('POST', '/api/admin/users', { body: '{"email":"a@b.cz"}', headers: { 'content-type': 'application/json', origin: 'http://' + HOST.split(':')[0] + '.evil.example:' + (HOST.split(':')[1] || '80') } });
  eq('CSRF: look-alike origin host -> 403', r.status, 403);
  r = await admin.req('POST', '/api/admin/users', { body: '{"email":"a@b.cz"}', headers: { 'content-type': 'application/json', origin: 'http://' + HOST + '.evil' } });
  check('CSRF: malformed Origin -> 403/400, not 500', r.status === 403 || r.status === 400, r.status);
  // stored XSS payloads returned as raw text (escaping is done in UI)
  r = await admin.get('/api/admin/customers/' + c1.id);
  check('XSS payload stored verbatim (UI must escape)', r.data.name === XSS);
  // login brute force
  let codes = [];
  // samostatný účet, aby uzamčení nezablokovalo přihlášení admina v dalších UI testech
  for (let i = 0; i < 12; i++) codes.push((await new Client().login('brute-force@example.cz', 'wrong' + i)).status);
  check('[security] repeated failed logins are throttled (429/lockout)', codes.some(s => s === 429), codes.join(','));

  // ------------------------------------------------------------------ UI
  if (!process.env.NO_UI) await uiTests({ O1, O3, O4, O5, PA, PB, invA, qaEmail });

  // ------------------------------------------------------------------ cleanup
  sec('Úklid');
  await admin.put('/api/admin/settings', { commission_pct: 5 });
  await admin.put('/api/admin/printers/' + PA.id, { commission_pct: '' });
  await admin.put('/api/admin/printers/' + PB.id, { brand: PB.brand || '' });
  await admin.put('/api/admin/printers/' + PS.id, { status: 'active' });
  check('settings restored to 5 %', (await admin.get('/api/admin/settings')).data.commission_pct === '5');
}

// ---------------------------------------------------------------- Playwright UI tests
function loadPlaywright() {
  try { return require('playwright'); } catch { /* fallthrough */ }
  const root = require('node:child_process').execSync('npm root -g').toString().trim();
  return require(require('node:path').join(root, 'playwright'));
}

async function uiTests({ O1, O3, O4, O5, PA, invA, qaEmail }) {
  sec('10. UI (Playwright) – XSS, konzole, chyby JS');
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: !process.env.HEADFUL });
  const errors = [];
  const dialogs = [];
  const mkCtx = async label => {
    const ctx = await browser.newContext({ locale: 'cs-CZ', timezoneId: 'Europe/Prague' });
    await ctx.route(/tile\.openstreetmap\.org/, r => r.abort());
    ctx.on('page', p => watch(p, label));
    return ctx;
  };
  const watch = (page, label) => {
    page.on('pageerror', e => errors.push(`[${label}] pageerror ${page.url()}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/tile\.openstreetmap|ERR_FAILED|net::|status of 4\d\d/.test(m.text() + (m.location().url || ''))) errors.push(`[${label}] console ${page.url()}: ${m.text()}`); }); // 4xx = záměrně odmítnuté neplatné vstupy (negativní testy)
    page.on('dialog', async d => {
      if (d.type() === 'alert') dialogs.push(`[${label}] ALERT on ${page.url()}: ${d.message()}`);
      await d.accept();
    });
  };
  const noInjectedImg = async (page, where) => {
    await page.waitForTimeout(300);
    const n = await page.evaluate(() => [...document.querySelectorAll('img')].filter(i => i.getAttribute('src') === 'x' || i.hasAttribute('onerror')).length);
    check(`no injected <img onerror> in ${where}`, n === 0, `${n} injected`);
  };
  const login = async (page, email, pw) => {
    await page.goto(BASE + '/prihlaseni.html');
    await page.fill('#email', email); await page.fill('#password', pw);
    await Promise.all([page.waitForURL(/\/(admin|tiskar)\//), page.click('#f button[type=submit], #f button')]);
  };

  // --- admin
  const actx = await mkCtx('admin');
  const page = await actx.newPage();
  await login(page, ADMIN.email, ADMIN.password);
  await page.waitForSelector('.stat');
  const dashText = await page.textContent('#content');
  const dApi = await (await page.request.get(BASE + '/api/admin/dashboard')).json();
  check('UI dashboard shows open/pending counts from API', dashText.includes(String(dApi.orders_open)) && dashText.includes(`${dApi.orders_pending_payment} čeká na platbu`));
  check('UI dashboard shows default rate', dashText.includes(`výchozí sazba ${dApi.commission_pct}`));

  // orders tab, search, filter, detail
  await page.click('#nav button[data-tab=orders]');
  await page.waitForSelector('#list table');
  await noInjectedImg(page, 'admin orders list');
  await page.fill('#q', O1.code);
  await page.waitForFunction(c => document.querySelectorAll('tr[data-code]').length === 1 && document.querySelector('tr[data-code]').dataset.code === c, O1.code);
  check('UI order search narrows to 1 row', true);
  await page.fill('#q', '');
  await page.selectOption('#st', 'cancelled');
  await page.waitForFunction(() => [...document.querySelectorAll('tr[data-code]')].length > 0);
  const badgeTexts = await page.$$eval('tr[data-code] td:nth-child(3) .badge', bs => bs.map(b => b.textContent));
  check('UI status filter shows only cancelled', badgeTexts.length > 0 && badgeTexts.every(t => t === 'Zrušeno'), badgeTexts.slice(0, 5));
  await page.selectOption('#st', '');
  await page.fill('#q', O1.code);
  await page.waitForFunction(() => document.querySelectorAll('tr[data-code]').length === 1);
  await page.click(`tr[data-code="${O1.code}"]`);
  await page.waitForSelector('#dlg[open] #of');
  await noInjectedImg(page, 'admin order detail (name, note, messages, file name, audit)');
  const nameVal = await page.inputValue('#o_name');
  eq('UI order detail name input holds raw payload text', nameVal, XSS);
  const href = await page.getAttribute('#dlg a.btn[href*="objednavka.html"]', 'href');
  check('UI "Zákaznický pohled" link has code + token', href && href.includes(O1.code) && /t=[0-9a-f]{16,}/.test(href), href);
  check('UI invoiced order: price fields read-only', await page.$eval('#o_total', e => e.readOnly), 'O1 invoiced');
  // edit phone through UI
  await page.fill('#o_phone', '+420 700 700 700');
  await page.click('#of button.primary');
  await page.waitForSelector('#toast div');
  const t1 = await page.textContent('#toast');
  check('UI save shows toast "Uloženo."', t1.includes('Uloženo'), t1);
  const o1Api = await (await page.request.get(BASE + '/api/admin/orders/' + O1.code)).json();
  eq('UI edit persisted (phone)', o1Api.contact_phone, '+420 700 700 700');
  // customer view
  const [cust] = await Promise.all([actx.waitForEvent('page'), page.click('#dlg a.btn[href*="objednavka.html"]')]);
  await cust.waitForLoadState('networkidle');
  check('customer view opens order', (await cust.textContent('body')).includes(O1.code));
  await noInjectedImg(cust, 'customer order page (note, messages)');
  await cust.close();
  await page.click('#dlg [data-close]');

  // non-invoiced order: clear price in UI -> should not set total 0
  await page.fill('#q', O3.code);
  await page.waitForFunction(() => document.querySelectorAll('tr[data-code]').length === 1);
  await page.click(`tr[data-code="${O3.code}"]`);
  await page.waitForSelector('#dlg[open] #o_total');
  const before = await page.inputValue('#o_total');
  await page.fill('#o_total', '');
  await page.click('#of button.primary');
  await page.waitForTimeout(600);
  const o3Api = await (await page.request.get(BASE + '/api/admin/orders/' + O3.code)).json();
  check('UI: clearing price field does not set order total to 0 Kč', Number(o3Api.total) === Number(before), { before, after: o3Api.total });
  if (Number(o3Api.total) !== Number(before)) await page.request.put(BASE + '/api/admin/orders/' + O3.code, { data: { total: Number(before) } });
  await page.click('#dlg [data-close]');

  for (const tab of ['printers', 'customers', 'commissions', 'users', 'settings', 'audit', 'outbox', 'dashboard']) {
    await page.click(`#nav button[data-tab=${tab}]`);
    await page.waitForTimeout(500);
    await noInjectedImg(page, 'admin tab ' + tab);
  }
  // printer detail with XSS brand
  await page.click('#nav button[data-tab=printers]');
  await page.waitForSelector('tr[data-id]');
  await page.click('tr[data-id] >> nth=0');
  await page.waitForSelector('#dlg[open] #pf');
  await noInjectedImg(page, 'admin printer detail');
  await page.click('#dlg [data-close]');
  // customer detail
  await page.click('#nav button[data-tab=customers]');
  await page.fill('#q', 'qa-');
  await page.waitForTimeout(400);
  await page.click('tr[data-id] >> nth=0');
  await page.waitForSelector('#dlg[open] #cf');
  await noInjectedImg(page, 'admin customer detail');
  await page.click('#dlg [data-close]');
  // invoice dialog
  await page.click('#nav button[data-tab=commissions]');
  await page.waitForSelector(`[data-show="${invA.id}"]`);
  await page.click(`[data-show="${invA.id}"]`);
  await page.waitForSelector('#dlg[open] table');
  check('UI invoice dialog lists O1', (await page.textContent('#dlg')).includes(O1.code));
  await noInjectedImg(page, 'invoice dialog');
  await page.click('#dlg [data-close]');
  // users tab: block button exists for qa admin
  await page.click('#nav button[data-tab=users]');
  await page.waitForSelector('[data-toggle]');
  check('UI users list shows new admin', (await page.textContent('#content')).includes(qaEmail));
  // settings UI invalid value
  await page.click('#nav button[data-tab=settings]');
  await page.waitForSelector('#s_pct');
  await page.fill('#s_pct', '');
  await page.click('#sf button.primary');
  await page.waitForTimeout(500);
  const sAfter = await (await page.request.get(BASE + '/api/admin/settings')).json();
  check('UI: saving settings with empty commission does not set 0 %', sAfter.commission_pct !== '0', sAfter.commission_pct);
  if (sAfter.commission_pct === '0') await page.request.put(BASE + '/api/admin/settings', { data: { commission_pct: 7 } });
  // weird hash
  const p2 = await actx.newPage();
  await p2.goto(BASE + '/admin/#constructor');
  await p2.waitForTimeout(800);
  check('[minor] /admin/#constructor falls back to dashboard', (await p2.$('.stat')) !== null, 'unknown hash resolved via prototype -> TypeError');
  await p2.close();

  // --- printer view
  const pctx = await mkCtx('printer');
  const pp = await pctx.newPage();
  await login(pp, PA.email, PRINTER_PW);
  await pp.waitForSelector('#content');
  await pp.waitForTimeout(500);
  await pp.click('.tabs button[data-scope=all]').catch(() => {});
  await pp.waitForTimeout(500);
  await noInjectedImg(pp, 'printer orders list');
  await pp.click(`tr[data-code="${O1.code}"]`).catch(() => {});
  await pp.waitForSelector('#dlg[open]', { timeout: 3000 }).catch(() => {});
  await noInjectedImg(pp, 'printer order detail (name, note, messages)');
  check('printer order detail visible', (await pp.textContent('body')).includes(O1.code));
  await pp.goto(BASE + '/tiskar/');
  await pp.waitForSelector('#nav button[data-tab=billing]');
  await pp.click('#nav button[data-tab=billing]');
  await pp.waitForTimeout(800);
  await noInjectedImg(pp, 'printer billing');
  check('printer "Vyúčtování provizí" shows issued invoice', (await pp.textContent('#content')).includes(invA.number));

  // --- public pages with XSS brand
  const uctx = await mkCtx('public');
  const up = await uctx.newPage();
  for (const path of ['/', '/katalog.html', `/objednavka.html?kod=${O4.code}&t=${O4.t}`, `/objednavka.html?kod=${O5.code}&t=${O5.t}`]) {
    await up.goto(BASE + path); await up.waitForLoadState('networkidle').catch(() => {});
    await noInjectedImg(up, 'public ' + path.replace(/t=.*/, 't=…'));
  }

  check('no alert() dialogs fired (XSS)', dialogs.length === 0, dialogs);
  check('no JS pageerrors / console errors', errors.length === 0, errors);
  await browser.close();
}

main()
  .catch(e => { console.error('\nFATAL', e); results.push({ section, name: 'fatal: ' + e.message, ok: false }); })
  .finally(() => {
    const failed = results.filter(r => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
    if (failed.length) {
      console.log('\nFAILED:');
      for (const f of failed) console.log(` - [${f.section}] ${f.name}`);
    }
    process.exitCode = failed.length ? 1 : 0;
  });
