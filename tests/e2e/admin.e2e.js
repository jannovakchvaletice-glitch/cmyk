#!/usr/bin/env node
'use strict';
/*
 * E2E / API test konzole provozovatele (/admin/) – verze 2:
 * provize 10 %, konto tiskárny (ledger) se započtením, měsíční vyúčtování (statements) s prahem,
 * propagace, akce hrazené platformou, reklamace s částečným vrácením, moderace (DSA), ověření tiskáren,
 * zákaznický kredit, hromadná sdělení, přehledy, exporty CSV, plánovač, auditní log a bezpečnost API.
 *
 * Spuštění (proti běžícímu serveru; čerstvá demo DB nebo DB po předchozích bězích):
 *   BASE_URL=http://localhost:3313 NODE_PATH=$(npm root -g) node tests/e2e/admin.e2e.js
 *
 * Volby (env):
 *   BASE_URL   adresa serveru (výchozí http://localhost:3313)
 *   NO_UI=1    přeskočí Playwright (jen API testy)
 *   HEADFUL=1  spustí prohlížeč viditelně
 *
 * Opakovatelnost: skript si vytváří vlastní data (objednávky, zákazníky, akce, admin účet s unikátním e-mailem).
 * Vyúčtování, která vystaví, na konci stornuje – kromě jednoho UHRAZENÉHO vyúčtování (uhrazené nelze stornovat),
 * takže každý běh „spotřebuje“ jednu tiskárnu pro aktuální měsíc (demo DB má 7 vhodných → cca 6 běhů za měsíc).
 * Na konci vrací globální nastavení, individuální provize, ověření a pozastavení tiskáren do původního stavu.
 * Každá kontrola popisuje SPRÁVNÉ chování; selhání = nalezená chyba. Exit code 1 při jakémkoli selhání.
 */

const BASE = (process.env.BASE_URL || 'http://localhost:3313').replace(/\/$/, '');
const HOST = new URL(BASE).host;
const RUN = Date.now().toString(36);
const XSS = '<img src=x onerror=alert(1)>';
const ADMIN = { email: 'admin@cmyk.cz', password: 'admin1234' };
const PRINTER_PW = 'demo1234';
const DEFAULT_PCT = 10; // výchozí provize platformy (docs/vyuctovani-provize.md)
const month = new Date().toISOString().slice(0, 7);

// ---------------------------------------------------------------- mini test framework
const results = [];
let section = '';
function sec(name) { section = name; console.log(`\n=== ${name}`); }
function check(name, cond, info) {
  const ok = !!cond;
  results.push({ section, name, ok, info });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${!ok && info !== undefined ? '  -> ' + (typeof info === 'string' ? info : JSON.stringify(info)).slice(0, 500) : ''}`);
  return ok;
}
const eq = (name, actual, expected) => check(name, actual === expected, { actual, expected });
const near = (a, b, eps = 0.005) => Math.abs(Number(a) - Number(b)) < eps;
const r2 = n => Math.round(n * 100) / 100;
const sum = (arr, f = x => x) => r2(arr.reduce((s, x) => s + Number(f(x) || 0), 0));

// ---------------------------------------------------------------- HTTP client with cookie jar
class Client {
  constructor(label) { this.label = label; this.jar = {}; }
  get sid() { return this.jar.cmyk_sid; }
  async req(method, path, { body, json = true, headers = {}, raw = false } = {}) {
    const h = { ...headers };
    const ck = Object.entries(this.jar).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) h.cookie = ck;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      if (json) { h['content-type'] = h['content-type'] || 'application/json'; payload = typeof body === 'string' ? body : JSON.stringify(body); } else payload = body;
    }
    const res = await fetch(BASE + path, { method, headers: h, body: payload, redirect: 'manual' });
    const scs = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    for (const sc of scs) {
      const m = /^([^=;\s]+)=([^;]*)/.exec(sc);
      if (m) { this.jar[m[1]] = m[2] || null; if (m[1] === 'cmyk_sid') this.lastSetCookie = sc; }
    }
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
  login(email, password) { return this.post('/api/auth/login', { email, password }); }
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
const SPEC = { copies: 1, color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, binding: 'none' };
async function createOrder({ location_id, email, name, note, method = 'card', fileName, copies = 1, coupon }) {
  const key = await upload(fileName);
  const r = await new Client().post('/api/orders', {
    ...SPEC, files: [key], copies, location_id, email, phone: '+420 777 123 456', name, note, consent: true, payment_method: method, coupon,
  });
  if (r.status !== 200) throw new Error('order create failed: ' + JSON.stringify(r.data));
  return { code: r.data.code, t: r.data.token, email, total: r.data.total };
}
const payCard = o => new Client().post(`/api/orders/${o.code}/pay-card`, { t: o.t, card_number: '4111111111111111' });
const payTransfer = o => new Client().post(`/api/orders/${o.code}/simulate-transfer`, { t: o.t });

// ---------------------------------------------------------------- main
async function main() {
  PDF = await makePdf();
  const admin = new Client('admin');
  const anon = new Client('anon');
  let r;

  sec('0. Přihlášení a příprava dat');
  r = await admin.login(ADMIN.email, ADMIN.password);
  if (!eq('admin login 200', r.status, 200)) throw new Error('Cannot login as admin – aborting');
  check('session cookie HttpOnly + SameSite', /HttpOnly/i.test(admin.lastSetCookie) && /SameSite=Lax|SameSite=Strict/i.test(admin.lastSetCookie), admin.lastSetCookie);
  const adminMe = (await admin.get('/api/auth/me')).data.user;
  const META = (await anon.get('/api/meta')).data;

  const settings0 = (await admin.get('/api/admin/settings')).data;
  if (Number(settings0.commission_pct) !== DEFAULT_PCT) await admin.put('/api/admin/settings', { commission_pct: DEFAULT_PCT }); // předchozí běh mohl skončit předčasně
  const THRESHOLD = Number(settings0.settlement_threshold);
  check('settlement_threshold setting present (> 0)', THRESHOLD > 0, settings0.settlement_threshold);

  const users0 = (await admin.get('/api/admin/users')).data;
  const statements0 = (await admin.get('/api/admin/invoices')).data;
  const printers0 = (await admin.get('/api/admin/printers')).data;
  const hasStatement = pid => statements0.some(i => i.printer_id === pid && i.period === month && i.status !== 'cancelled');
  const loginOf = pid => { const u = users0.find(x => x.printer_id === pid && x.role === 'printer' && x.active); return u && u.email; };
  const candidates = [];
  for (const p of printers0.filter(p => p.status === 'active' && p.iban && p.locations_count > 0 && p.commission_pct == null && !p.auto_accept && !p.paused).sort((a, b) => a.id - b.id)) {
    const det = (await admin.get('/api/admin/printers/' + p.id)).data;
    const loc = det.locations.find(l => l.active);
    const hasA4bw80 = det.prices.some(x => x.paper_size === 'A4' && x.paper_weight === 80 && x.color === 'bw' && x.sides === 'simplex');
    if (loc && hasA4bw80 && loginOf(p.id)) candidates.push({ id: p.id, loc: loc.id, city: loc.city, email: loginOf(p.id), stmt: hasStatement(p.id), brand: p.brand, name: p.name, verified: !!p.verified });
  }
  const free = candidates.filter(c => !c.stmt);
  if (free.length < 2 || candidates.length < 5) throw new Error('Not enough suitable printers in DB (reset the demo DB or wait for next month): ' + JSON.stringify(candidates));
  const PA = free[0];                                   // hlavní tiskárna: vyúčtování k úhradě → uhrazeno
  const PB = free[1];                                   // vyúčtování „vyrovnáno“ → storno → znovu
  const rest = candidates.filter(c => c !== PA && c !== PB);
  const PC = rest[0];                                   // reklamace, hodnocení, propagace, ruční zápisy
  const PS = rest[1];                                   // pozastavení, ověření
  const PR = rest[2] || rest[0];                        // reset hesla
  console.log('  printers:', { PA: PA.id, PB: PB.id, PC: PC.id, PS: PS.id, PR: PR.id });

  const ledgerOf = async pid => (await admin.get('/api/admin/ledger?printer_id=' + pid)).data;
  const balanceOf = async pid => (await ledgerOf(pid)).balance;
  const ord = async o => (await admin.get('/api/admin/orders/' + o.code)).data;

  const dash0 = (await admin.get('/api/admin/dashboard')).data;
  eq('dashboard commission_pct = 10 % (v2 default)', dash0.commission_pct, DEFAULT_PCT);
  const custEmail = n => `qa-${RUN}-${n}@example.com`;

  // O1 PA card paid (XSS name/note/file), O2 PA QR paid, O3 PA QR unpaid, O4 PB card paid, O5 PA card paid then cancelled by printer, O6 PB card unpaid
  const O1 = await createOrder({ location_id: PA.loc, email: custEmail(1), name: XSS, note: 'Pozn. ' + XSS, fileName: `${XSS}.pdf` });
  const O2 = await createOrder({ location_id: PA.loc, email: custEmail(2), name: 'Jan Novák', method: 'qr' });
  const O3 = await createOrder({ location_id: PA.loc, email: custEmail(3), name: 'Petr Neplatič', method: 'qr' });
  const O4 = await createOrder({ location_id: PB.loc, email: custEmail(4), name: "O'Brien \"quote\"" });
  const O5 = await createOrder({ location_id: PA.loc, email: custEmail(5), name: 'Storno Zákazník' });
  const O6 = await createOrder({ location_id: PB.loc, email: custEmail(6), name: 'Nezaplaceno' });
  const balPA0 = await balanceOf(PA.id);
  eq('pay O1 by card', (await payCard(O1)).status, 200);
  eq('pay O2 via simulate-transfer', (await payTransfer(O2)).status, 200);
  eq('pay O4 by card', (await payCard(O4)).status, 200);
  eq('pay O5 by card', (await payCard(O5)).status, 200);
  r = await payCard(O1);
  eq('paying an already paid order -> 409', r.status, 409);
  r = await new Client().post(`/api/orders/${O1.code}/messages`, { t: O1.t, body: 'Zpráva ' + XSS });
  eq('customer message with XSS payload accepted', r.status, 200);

  const pa = new Client('printerA');
  eq('printer A login', (await pa.login(PA.email, PRINTER_PW)).status, 200);
  r = await pa.post(`/api/printer/orders/${O5.code}/action`, { action: 'cancel', reason: 'QA zrušení ' + XSS });
  eq('printer cancels paid O5', r.status, 200);
  r = await pa.post(`/api/printer/orders/${O1.code}/messages`, { body: 'Tiskárna ' + XSS });
  eq('printer message with XSS', r.status, 200);

  const o1 = await ord(O1), o2 = await ord(O2), o4 = await ord(O4), o5 = await ord(O5);
  eq('O5 status cancelled', o5.status, 'cancelled');
  eq('O5 payment_status refunded after cancelling paid order', o5.payment_status, 'refunded');
  eq('O1 commission_pct = default 10 %', o1.commission_pct, DEFAULT_PCT);
  check('O1 commission_amount = 10 % of total', near(o1.commission_amount, r2(o1.total * DEFAULT_PCT / 100)), { total: o1.total, ca: o1.commission_amount });
  const expWithheld1 = r2(Math.max(0, Math.min(-(balPA0 - o1.commission_amount), o1.total)));
  check('O1 card split: gateway withheld = owed debt incl. commission (max. total)', near(o1.withheld_amount, expWithheld1), { balPA0, withheld: o1.withheld_amount, expected: expWithheld1 });
  check('O1 payout = total − withheld', near(o1.payout_amount, o1.total - o1.withheld_amount), { payout: o1.payout_amount });
  eq('O2 (QR) nothing withheld by gateway', o2.withheld_amount, 0);
  const l5 = (await ledgerOf(PA.id)).entries.filter(e => e.order_code === O5.code);
  check('O5 ledger: commission and its reversal net to 0, split withheld refunded', near(sum(l5, e => e.amount), 0) && l5.some(e => e.type === 'commission_reversal'),
    l5.map(e => [e.type, e.amount]));

  // ------------------------------------------------------------------ 1. dashboard
  sec('1. Přehled (dashboard)');
  const dash1 = (await admin.get('/api/admin/dashboard')).data;
  eq('orders_total +6', dash1.orders_total - dash0.orders_total, 6);
  eq('orders_pending_payment +2', dash1.orders_pending_payment - dash0.orders_pending_payment, 2);
  eq('orders_open +3', dash1.orders_open - dash0.orders_open, 3);
  check('month_gmv delta = paid (non-refunded) totals', near(dash1.month_gmv - dash0.month_gmv, o1.total + o2.total + o4.total), { delta: dash1.month_gmv - dash0.month_gmv });
  check('month_commission delta = sum of 10 % commissions', near(dash1.month_commission - dash0.month_commission, o1.commission_amount + o2.commission_amount + o4.commission_amount));
  check('month_withheld delta = gateway withholdings of O1+O4 (O5 refunded)', near(dash1.month_withheld - dash0.month_withheld, o1.withheld_amount + o4.withheld_amount),
    { delta: r2(dash1.month_withheld - dash0.month_withheld), exp: r2(o1.withheld_amount + o4.withheld_amount) });
  eq('customers +6', dash1.customers - dash0.customers, 6);
  const ledgerList1 = (await admin.get('/api/admin/ledger')).data;
  check('receivables = sum of negative printer balances', near(dash1.receivables, -sum(ledgerList1.filter(x => x.balance < 0), x => x.balance), 0.02), { dash: dash1.receivables });
  check('payables = sum of positive printer balances', near(dash1.payables, sum(ledgerList1.filter(x => x.balance > 0), x => x.balance), 0.02), { dash: dash1.payables });
  eq('open_disputes = /disputes?status=open', dash1.open_disputes, (await admin.get('/api/admin/disputes?status=open')).data.length);
  eq('open_reports = open content reports', dash1.open_reports, (await admin.get('/api/admin/reports')).data.filter(x => x.status === 'open').length);
  eq('unverified_printers = unverified non-suspended printers', dash1.unverified_printers, (await admin.get('/api/admin/printers')).data.filter(p => !p.verified && p.status !== 'suspended').length);
  eq('unpaid_invoices = sum amount_due of issued statements', dash1.unpaid_invoices, sum((await admin.get('/api/admin/invoices')).data.filter(i => i.status === 'issued'), i => i.amount_due));
  for (const k of ['month_boosts', 'month_platform_discounts', 'uninvoiced_commission']) check(`dashboard has numeric ${k}`, typeof dash1[k] === 'number', dash1[k]);

  // ------------------------------------------------------------------ 2. orders
  sec('2. Objednávky');
  let list = (await admin.get('/api/admin/orders?q=' + O1.code)).data;
  check('search by code returns exactly O1', list.length === 1 && list[0].code === O1.code, list.map(x => x.code));
  check('order list row has dispute_status field (null without dispute)', list[0] && 'dispute_status' in list[0] && list[0].dispute_status === null, list[0] && list[0].dispute_status);
  list = (await admin.get('/api/admin/orders?q=' + encodeURIComponent(custEmail(2)))).data;
  check('search by e-mail', list.length === 1 && list[0].code === O2.code);
  list = (await admin.get('/api/admin/orders?status=cancelled')).data;
  check('status filter cancelled contains O5 and only cancelled', list.some(x => x.code === O5.code) && list.every(x => x.status === 'cancelled'));
  list = (await admin.get('/api/admin/orders?status=pending_payment&q=' + RUN)).data;
  check('status + query combined -> O3, O6', list.length === 2 && list.every(x => [O3.code, O6.code].includes(x.code)), list.map(x => x.code));
  list = (await admin.get('/api/admin/orders?q=' + encodeURIComponent('Petr Neplatič'))).data;
  check('search by customer name finds order', list.some(x => x.code === O3.code));
  for (const q of ["' OR 1=1 --", '"; DROP TABLE orders; --', "%' UNION SELECT * FROM users --"]) {
    r = await admin.get('/api/admin/orders?q=' + encodeURIComponent(q));
    check(`SQL-ish search "${q}" -> 200, no rows`, r.status === 200 && Array.isArray(r.data) && r.data.length === 0, r.status);
  }
  r = await admin.get('/api/admin/customers?q=' + encodeURIComponent("' OR '1'='1"));
  check('SQL-ish customer search -> 200, no rows', r.status === 200 && r.data.length === 0);
  r = await admin.get('/api/admin/orders?q=%25');
  check('LIKE wildcard "%" is treated literally', r.status === 200 && r.data.length === 0, `returned ${r.data.length} rows`);

  check('detail has history, emails, files, access_token, dispute key', Array.isArray(o1.history) && o1.history.length >= 3 && o1.emails.length >= 2 && o1.files.length === 1 && !!o1.access_token && 'dispute' in o1);
  check('detail history contains order.create, order.status', ['order.create', 'order.status'].every(a => o1.history.some(h => h.action === a)));

  // contact edit
  r = await admin.put('/api/admin/orders/' + O2.code, { contact_name: 'Jan Upravený', contact_phone: '+420 600 000 001' });
  eq('edit contact -> 200', r.status, 200);
  let o2b = await ord(O2);
  check('contact persisted', o2b.contact_name === 'Jan Upravený' && o2b.contact_phone === '+420 600 000 001');
  eq('invalid e-mail -> 400', (await admin.put('/api/admin/orders/' + O2.code, { contact_email: 'nope' })).status, 400);

  // price / commission: editable only while pending_payment
  const o3a = await ord(O3);
  eq('O3 is pending_payment', o3a.status, 'pending_payment');
  eq('pending: negative price -> 400', (await admin.put('/api/admin/orders/' + O3.code, { total: -5 })).status, 400);
  eq('pending: price "abc" -> 400', (await admin.put('/api/admin/orders/' + O3.code, { total: 'abc' })).status, 400);
  eq('pending: commission 150 % -> 400', (await admin.put('/api/admin/orders/' + O3.code, { commission_pct: 150 })).status, 400);
  r = await admin.put('/api/admin/orders/' + O3.code, { total: 200 });
  let o3b = await ord(O3);
  check('pending: price 200 -> 200, commission recomputed 20.00 (10 %)', r.status === 200 && o3b.total === 200 && near(o3b.commission_amount, 20), { status: r.status, total: o3b.total, ca: o3b.commission_amount });
  r = await admin.put('/api/admin/orders/' + O3.code, { total: 300, commission_pct: 12 });
  o3b = await ord(O3);
  check('pending: price 300 + 12 % -> commission 36.00', o3b.total === 300 && o3b.commission_pct === 12 && near(o3b.commission_amount, 36), { total: o3b.total, pct: o3b.commission_pct, ca: o3b.commission_amount });
  r = await admin.put('/api/admin/orders/' + O3.code, { total: '' });
  o3b = await ord(O3);
  check('pending: empty price "" rejected (not silently 0)', r.status === 400 && o3b.total === 300, { status: r.status, total: o3b.total });
  r = await admin.put('/api/admin/orders/' + O3.code, { commission_pct: '' });
  o3b = await ord(O3);
  check('pending: empty commission "" rejected (not silently 0 %)', r.status === 400 && o3b.commission_pct === 12, { status: r.status, pct: o3b.commission_pct });
  for (const [label, o, body] of [['paid card O1 price', O1, { total: 1 }], ['paid card O1 commission', O1, { commission_pct: 1 }], ['paid QR O2 price', O2, { total: 1 }], ['cancelled O5 price', O5, { total: 1 }]]) {
    const before = await ord(o);
    r = await admin.put('/api/admin/orders/' + o.code, body);
    const after = await ord(o);
    check(`${label} -> 409, unchanged`, r.status === 409 && after.total === before.total && after.commission_pct === before.commission_pct && after.commission_amount === before.commission_amount, { status: r.status });
  }
  r = await admin.put('/api/admin/orders/' + O1.code, { contact_name: 'Partial ' + RUN, total: 1 });
  check('paid order: contact + price in one request -> 409 and contact not saved (atomic)', r.status === 409 && (await ord(O1)).contact_name === XSS, { status: r.status });
  r = await admin.put('/api/admin/orders/' + O2.code, { contact_name: 'Partial ' + RUN, status: 'bogus' });
  check('unknown status -> 400 and nothing else changed', r.status === 400 && (await ord(O2)).contact_name === 'Jan Upravený', { status: r.status });
  // status transitions
  eq('pending -> paid without reason -> 400', (await admin.put('/api/admin/orders/' + O3.code, { status: 'paid' })).status, 400);
  eq('pending -> picked_up (not allowed) -> 409', (await admin.put('/api/admin/orders/' + O3.code, { status: 'picked_up', reason: 'x' })).status, 409);
  r = await admin.put('/api/admin/orders/' + O2.code, { status: 'accepted', reason: 'QA přijetí' });
  o2b = await ord(O2);
  check('status -> accepted, accepted_at set', r.status === 200 && o2b.status === 'accepted' && !!o2b.accepted_at);
  const stEntry = o2b.history.filter(h => h.action === 'order.status').pop();
  check('order.status audit by admin with reason', stEntry && stEntry.actor_type === 'admin' && stEntry.actor_label === ADMIN.email && JSON.parse(stEntry.details).reason === 'QA přijetí', stEntry);
  const balPA_beforeCancel = await balanceOf(PA.id);
  r = await admin.put('/api/admin/orders/' + O2.code, { status: 'cancelled', reason: 'QA admin storno' });
  o2b = await ord(O2);
  check('admin cancel of paid order -> cancelled, refunded, cancelled_at, reason', o2b.status === 'cancelled' && o2b.payment_status === 'refunded' && !!o2b.cancelled_at && o2b.cancel_reason === 'QA admin storno', { s: o2b.status, ps: o2b.payment_status });
  check('admin cancel of paid QR order returns commission to printer ledger', near(await balanceOf(PA.id), balPA_beforeCancel + o2.commission_amount), { before: balPA_beforeCancel, comm: o2.commission_amount });
  check('customer + printer got cancellation e-mail', o2b.emails.filter(e => /zrušena/.test(e.subject)).length >= 2);
  r = await admin.put('/api/admin/orders/' + O2.code, { status: 'paid', reason: 'QA reopen' });
  check('cancelled order cannot be set back to "paid" (409)', r.status === 409 && (await ord(O2)).payment_status === 'refunded', r.status);
  // admin message
  eq('admin message -> 200', (await admin.post(`/api/admin/orders/${O4.code}/messages`, { body: 'Dotaz podpory ' + RUN })).status, 200);
  eq('empty admin message -> 400', (await admin.post(`/api/admin/orders/${O4.code}/messages`, { body: '  ' })).status, 400);
  const o4b = await ord(O4);
  check('message stored with sender admin', o4b.messages.some(m => m.sender === 'admin' && m.body.includes(RUN)));
  const amail = o4b.emails.find(e => e.body.includes(RUN));
  check('customer e-mail sent for admin message (from CMYK.cz support, not printer)', amail && amail.to_email === O4.email && !/^Tiskárna/.test(amail.body), amail && amail.body.split('\n')[0]);
  check('customer sees admin message', (await new Client().get(`/api/orders/${O4.code}?t=${O4.t}`)).data.messages.some(m => m.sender === 'admin'));
  r = await admin.get(`/api/admin/orders/${O1.code}/files/${o1.files[0].id}`, { raw: true });
  check('admin file download -> PDF', r.status === 200 && r.ct.includes('pdf') && r.data.slice(0, 4).toString() === '%PDF', r.status);
  eq('file of another order -> 404', (await admin.get(`/api/admin/orders/${O4.code}/files/${o1.files[0].id}`)).status, 404);
  eq('unknown order -> 404', (await admin.get('/api/admin/orders/NOPE' + RUN)).status, 404);
  r = await new Client().get(`/api/orders/${O1.code}?t=${o1.access_token}`);
  check('"Zákaznický pohled" token works', r.status === 200 && r.data.code === O1.code && r.data.access_token === undefined);

  // ------------------------------------------------------------------ 3. printers
  sec('3. Tiskárny, ověření, ARES');
  const pr0 = (await admin.get('/api/admin/printers')).data.find(p => p.id === PA.id);
  check('printer list has balance, rating, login_email, gmv', pr0 && 'balance' in pr0 && 'rating' in pr0 && pr0.login_email === PA.email && typeof pr0.gmv === 'number', pr0);
  const pbBank = (await admin.get('/api/admin/printers/' + PB.id)).data.bank_account;
  eq('edit printer brand/phone -> 200', (await admin.put('/api/admin/printers/' + PB.id, { brand: 'QA ' + XSS, phone: '+420 111 222 333' })).status, 200);
  let pbDet = (await admin.get('/api/admin/printers/' + PB.id)).data;
  check('printer edit persisted', pbDet.brand === 'QA ' + XSS && pbDet.phone === '+420 111 222 333');
  check('printer detail has balance, boosts, promotions, invoices', typeof pbDet.balance === 'number' && Array.isArray(pbDet.boosts) && Array.isArray(pbDet.promotions) && Array.isArray(pbDet.invoices));
  eq('invalid printer status -> 400', (await admin.put('/api/admin/printers/' + PB.id, { status: 'deleted' })).status, 400);
  eq('invalid printer commission 101 -> 400', (await admin.put('/api/admin/printers/' + PB.id, { commission_pct: 101 })).status, 400);
  eq('invalid bank account (checksum) -> 400', (await admin.put('/api/admin/printers/' + PB.id, { bank_account: '12345/0100' })).status, 400);
  eq('bank account unchanged', (await admin.get('/api/admin/printers/' + PB.id)).data.bank_account, pbBank);
  eq('clearing required "Obchodní firma" -> 400', (await admin.put('/api/admin/printers/' + PB.id, { name: '' })).status, 400);
  // suspend
  eq('suspend printer -> 200', (await admin.put('/api/admin/printers/' + PS.id, { status: 'suspended' })).status, 200);
  check('suspended printer not in /api/printers', !(await anon.get('/api/printers')).data.some(p => p.id === PS.id));
  eq('suspended printer profile -> 404', (await anon.get('/api/printers/' + PS.id)).status, 404);
  const key = await upload();
  r = await anon.post('/api/orders', { ...SPEC, files: [key], location_id: PS.loc, email: custEmail('s'), phone: '777123456', consent: true, payment_method: 'card' });
  eq('order to suspended printer -> 400', r.status, 400);
  await admin.put('/api/admin/printers/' + PS.id, { status: 'active' });
  check('re-activated printer back in /api/printers', (await anon.get('/api/printers')).data.some(p => p.id === PS.id));
  // verification
  r = await admin.post(`/api/admin/printers/${PS.id}/verify`, { verified: true, note: '' });
  eq('verify without note -> 400', r.status, 400);
  r = await admin.post(`/api/admin/printers/${PS.id}/verify`, { verified: true, note: 'QA: IČO v ARES, účet ' + RUN });
  let psDet = (await admin.get('/api/admin/printers/' + PS.id)).data;
  check('verify -> verified=1, verified_at, note', r.status === 200 && psDet.verified === 1 && !!psDet.verified_at && psDet.verification_note.includes(RUN), psDet);
  check('verified badge public (/api/printers/:id verified=true)', (await anon.get('/api/printers/' + PS.id)).data.verified === true);
  const unv1 = (await admin.get('/api/admin/dashboard')).data.unverified_printers;
  r = await admin.post(`/api/admin/printers/${PS.id}/verify`, { verified: false });
  psDet = (await admin.get('/api/admin/printers/' + PS.id)).data;
  check('unverify -> verified=0, verified_at cleared', r.status === 200 && psDet.verified === 0 && !psDet.verified_at, psDet);
  eq('dashboard unverified_printers +1 after unverify', (await admin.get('/api/admin/dashboard')).data.unverified_printers - unv1, 1);
  if (PS.verified) await admin.post(`/api/admin/printers/${PS.id}/verify`, { verified: true, note: 'Demo: ověřeno (fiktivní subjekt)' });
  // ARES check without IČO (demo printers are fictional – no IČO)
  const psIco = (await admin.get('/api/admin/printers/' + PS.id)).data.ico;
  if (!psIco) {
    r = await admin.post(`/api/admin/printers/${PS.id}/ares-check`, {});
    check('ARES check on printer without IČO -> 400 with message about IČO', r.status === 400 && /IČO/.test(r.data.error || ''), { status: r.status, body: r.data });
  } else console.log('  SKIP  ARES check without IČO (printer has IČO)');
  eq('ARES check unknown printer -> 404', (await admin.post('/api/admin/printers/999999/ares-check', {})).status, 404);
  eq('verify unknown printer -> 404', (await admin.post('/api/admin/printers/999999/verify', { verified: true, note: 'x' })).status, 404);
  // commission override
  eq('override PA commission 15 % -> 200', (await admin.put('/api/admin/printers/' + PA.id, { commission_pct: 15 })).status, 200);
  const O7 = await createOrder({ location_id: PA.loc, email: custEmail(7), name: 'Override Test' });
  await payCard(O7);
  const o7 = await ord(O7);
  eq('new order on PA uses override 15 %', o7.commission_pct, 15);
  check('new order commission amount 15 %', near(o7.commission_amount, r2(o7.total * 0.15)));
  eq('old order O1 keeps 10 %', (await ord(O1)).commission_pct, DEFAULT_PCT);
  // reset password
  const prc = new Client('printerR');
  eq('printer R login with old password', (await prc.login(PR.email, PRINTER_PW)).status, 200);
  r = await admin.post(`/api/admin/printers/${PR.id}/reset-password`, {});
  check('reset password -> 200 with e-mail', r.status === 200 && r.data.email === PR.email, r.data);
  eq('old printer session invalidated (401)', (await prc.get('/api/printer/profile')).status, 401);
  eq('old password no longer works', (await new Client().login(PR.email, PRINTER_PW)).status, 401);
  const pwMail = (await admin.get('/api/admin/outbox')).data.find(m => m.to_email === PR.email && /nové heslo/.test(m.subject));
  const newPw = pwMail && (/heslo: (\S+)/.exec(pwMail.body) || [])[1];
  check('reset e-mail in outbox with new password', !!newPw);
  if (newPw) {
    const pr2 = new Client();
    eq('login with new password', (await pr2.login(PR.email, newPw)).status, 200);
    await pr2.post('/api/auth/change-password', { old_password: newPw, new_password: PRINTER_PW }); // obnovit pro další běhy
  }

  // ------------------------------------------------------------------ 4. customers + credit
  sec('4. Zákazníci a kredit');
  let custs = (await admin.get('/api/admin/customers?q=' + RUN)).data;
  eq('customer search by run id finds our 7 customers', custs.length, 7);
  const c1 = custs.find(c => c.email === custEmail(1)), c2 = custs.find(c => c.email === custEmail(2));
  check('customer row has orders_count and spent', c1 && c1.orders_count === 1 && near(c1.spent, o1.total), c1);
  check('customer search by name', (await admin.get('/api/admin/customers?q=' + encodeURIComponent('Storno Zák'))).data.some(c => c.email === custEmail(5)));
  r = await admin.get('/api/admin/customers/' + c1.id);
  check('customer detail has orders, credit, credit_entries', r.status === 200 && r.data.orders.length === 1 && r.data.orders[0].code === O1.code && r.data.credit === 0 && Array.isArray(r.data.credit_entries));
  eq('edit customer -> 200', (await admin.put('/api/admin/customers/' + c2.id, { name: 'Jan Novák ' + XSS, note: 'VIP ' + XSS, phone: '+420 600 600 600' })).status, 200);
  r = await admin.get('/api/admin/customers/' + c2.id);
  check('customer edit persisted', r.data.name === 'Jan Novák ' + XSS && r.data.note === 'VIP ' + XSS);
  eq('duplicate e-mail -> 409', (await admin.put('/api/admin/customers/' + c2.id, { email: custEmail(1) })).status, 409);
  eq('invalid customer e-mail -> 400', (await admin.put('/api/admin/customers/' + c2.id, { email: 'x@' })).status, 400);
  eq('unknown customer -> 404', (await admin.get('/api/admin/customers/999999')).status, 404);
  // credit
  eq('credit without note -> 400', (await admin.post(`/api/admin/customers/${c1.id}/credit`, { amount: 50 })).status, 400);
  eq('credit amount 0 -> 400', (await admin.post(`/api/admin/customers/${c1.id}/credit`, { amount: 0, note: 'x' })).status, 400);
  eq('credit amount "abc" -> 400', (await admin.post(`/api/admin/customers/${c1.id}/credit`, { amount: 'abc', note: 'x' })).status, 400);
  eq('credit amount 20000 (over limit) -> 400', (await admin.post(`/api/admin/customers/${c1.id}/credit`, { amount: 20000, note: 'x' })).status, 400);
  eq('deduct below zero -> 400', (await admin.post(`/api/admin/customers/${c1.id}/credit`, { amount: -1, note: 'x' })).status, 400);
  r = await admin.post(`/api/admin/customers/${c1.id}/credit`, { amount: 50, note: 'QA kompenzace ' + RUN });
  check('add credit 50 -> 200, balance 50', r.status === 200 && near(r.data.balance, 50), r.data);
  r = await admin.post(`/api/admin/customers/${c1.id}/credit`, { amount: -20, note: 'QA odečet' });
  check('deduct credit 20 -> balance 30', r.status === 200 && near(r.data.balance, 30), r.data);
  eq('deduct more than balance (31) -> 400', (await admin.post(`/api/admin/customers/${c1.id}/credit`, { amount: -31, note: 'x' })).status, 400);
  const c1d = (await admin.get('/api/admin/customers/' + c1.id)).data;
  check('customer detail credit 30 with 2 admin entries', near(c1d.credit, 30) && c1d.credit_entries.filter(e => e.type === 'admin').length === 2 && c1d.credit_entries.some(e => e.note === 'QA kompenzace ' + RUN), c1d.credit_entries);
  eq('credit for unknown customer -> 404', (await admin.post('/api/admin/customers/999999/credit', { amount: 5, note: 'x' })).status, 404);

  // ------------------------------------------------------------------ 5. settings
  sec('5. Nastavení');
  eq('set default commission 12 % -> 200', (await admin.put('/api/admin/settings', { commission_pct: 12 })).status, 200);
  eq('/api/meta reflects 12 %', (await anon.get('/api/meta')).data.commission_pct, 12);
  const O8 = await createOrder({ location_id: PB.loc, email: custEmail(8), name: 'Dvanáct procent' });
  await payCard(O8);
  const o8 = await ord(O8);
  eq('new order on printer without override uses 12 %', o8.commission_pct, 12);
  eq('existing order O4 unchanged (10 %)', (await ord(O4)).commission_pct, DEFAULT_PCT);
  eq('PA override (15 %) wins over default 12 %', (await ord(await createOrder({ location_id: PA.loc, email: custEmail(9) }))).commission_pct, 15);
  for (const bad of [-1, 101, 'abc', '', null]) {
    r = await admin.put('/api/admin/settings', { commission_pct: bad });
    const now = (await admin.get('/api/admin/settings')).data.commission_pct;
    check(`invalid commission ${JSON.stringify(bad)} -> 400, setting unchanged`, r.status === 400 && now === '12', { status: r.status, now });
    if (now !== '12') await admin.put('/api/admin/settings', { commission_pct: 12 });
  }
  const badSettings = [
    ['invoice_due_days', 0], ['invoice_due_days', 2.5], ['settlement_threshold', -1], ['credit_limit', 'x'], ['boost_top_slots', 0], ['boost_days', 1.5],
    ['loyalty_pct', 50], ['retention_days', 0], ['pending_cancel_hours', -1], ['platform_account', '12345/0100'], ['reminder_hours', 'abc'],
    ['reminder_hours', '1,2,3,4,5,6'], ['student_domains', 'not a domain!'], ['commission_min', 5000],
  ];
  for (const [k, v] of badSettings) {
    r = await admin.put('/api/admin/settings', { [k]: v });
    check(`invalid ${k}=${JSON.stringify(v)} -> 400`, r.status === 400 && typeof (r.data && r.data.error) === 'string', { status: r.status, body: r.data });
  }
  eq('settings unchanged after invalid attempts (threshold)', (await admin.get('/api/admin/settings')).data.settlement_threshold, settings0.settlement_threshold);
  r = await admin.put('/api/admin/settings', { commission_pct: 8, invoice_due_days: 500 });
  let sNow = (await admin.get('/api/admin/settings')).data;
  check('mixed valid+invalid settings -> 400 and nothing saved (atomic)', r.status === 400 && sNow.commission_pct === '12', { status: r.status, commission_pct: sNow.commission_pct });
  r = await admin.put('/api/admin/settings', { reminder_hours: ' 24 , 72 ', student_domains: 'VSE.cz, muni.cz', boost_days: 30 });
  sNow = (await admin.get('/api/admin/settings')).data;
  check('valid list settings normalised (reminder_hours "24,72", domains lowercase)', r.status === 200 && sNow.reminder_hours === '24,72' && sNow.student_domains === 'vse.cz,muni.cz', { status: r.status, rh: sNow.reminder_hours, sd: sNow.student_domains });
  await admin.put('/api/admin/settings', { reminder_hours: settings0.reminder_hours, student_domains: settings0.student_domains || '' });
  r = await admin.put('/api/admin/settings', {});
  const emptyAudit = (await admin.get('/api/admin/audit?limit=1')).data[0];
  check('no-op settings save does not create empty audit record', !(emptyAudit.action === 'admin.settings_update' && emptyAudit.details === '{}'), emptyAudit);
  await admin.put('/api/admin/settings', { commission_pct: DEFAULT_PCT });

  // ------------------------------------------------------------------ 6. ledger (manual entries)
  sec('6. Konta tiskáren – ruční zápisy');
  const ledgerList = (await admin.get('/api/admin/ledger')).data;
  check('ledger list: every printer with balance, sorted ascending', ledgerList.length >= candidates.length && ledgerList.every((x, i) => i === 0 || ledgerList[i - 1].balance <= x.balance), ledgerList.slice(0, 3));
  const lpa = await ledgerOf(PA.id);
  check('ledger list balance = detail balance (PA)', near(ledgerList.find(x => x.printer_id === PA.id).balance, lpa.balance));
  check('ledger detail balance = sum of entries', near(lpa.balance, sum(lpa.entries, e => e.amount)), { bal: lpa.balance, sum: sum(lpa.entries, e => e.amount) });
  check('ledger entries have Czech label and order_code', lpa.entries.some(e => e.type === 'commission' && e.label === 'Provize z objednávky' && e.order_code === O1.code));
  const balC0 = await balanceOf(PC.id);
  const L = body => admin.post('/api/admin/ledger', { printer_id: PC.id, ...body });
  eq('manual entry without note -> 400', (await L({ type: 'topup', amount: 100 })).status, 400);
  eq('manual entry with blank note -> 400', (await L({ type: 'topup', amount: 100, note: '   ' })).status, 400);
  eq('manual entry type "commission" -> 400', (await L({ type: 'commission', amount: 100, note: 'x' })).status, 400);
  eq('manual entry amount 0 -> 400', (await L({ type: 'adjustment', amount: 0, note: 'x' })).status, 400);
  eq('manual entry amount "abc" -> 400', (await L({ type: 'adjustment', amount: 'abc', note: 'x' })).status, 400);
  eq('manual entry unknown printer -> 404', (await admin.post('/api/admin/ledger', { printer_id: 999999, type: 'topup', amount: 1, note: 'x' })).status, 404);
  eq('balance unchanged by rejected entries', await balanceOf(PC.id), balC0);
  r = await L({ type: 'topup', amount: -1000, note: 'QA předplatné ' + RUN });
  check('topup is always credited (+1000 even if sent negative)', r.status === 200 && near(r.data.balance, balC0 + 1000), r.data);
  r = await L({ type: 'payout', amount: r2(balC0 + 1000) + 1, note: 'QA výplata' });
  eq('payout more than positive balance -> 400', r.status, 400);
  r = await L({ type: 'payout', amount: 100, note: 'QA výplata ' + RUN });
  check('payout 100 -> balance −100', r.status === 200 && near(r.data.balance, balC0 + 900), r.data);
  r = await L({ type: 'adjustment', amount: -25.5, note: 'QA úprava ' + RUN });
  check('adjustment −25.50 keeps sign', r.status === 200 && near(r.data.balance, balC0 + 874.5), r.data);
  const lc = (await ledgerOf(PC.id)).entries;
  check('manual entries recorded with type, signed amount, note, unsettled', ['topup', 'payout', 'adjustment'].every(t => lc.some(e => e.type === t && (e.note || '').includes('QA') && e.statement_id == null))
    && lc.find(e => e.type === 'payout' && (e.note || '').includes(RUN)).amount === -100, lc.slice(0, 3));

  // ------------------------------------------------------------------ 7. boosts
  sec('7. Propagace');
  const pc = new Client('printerC');
  eq('printer C login', (await pc.login(PC.email, PRINTER_PW)).status, 200);
  const settingsNow = (await admin.get('/api/admin/settings')).data;
  const HL_PRICE = Number(settingsNow.boost_highlight_price);
  for (const b of (await admin.get('/api/admin/boosts')).data.filter(b => b.printer_id === PC.id && b.status === 'active' && b.plan === 'highlight')) await admin.put('/api/admin/boosts/' + b.id, { status: 'cancelled', refund: false }); // zbytek po přerušeném běhu
  const dashB0 = (await admin.get('/api/admin/dashboard')).data;
  r = await pc.post('/api/printer/boosts', { plan: 'highlight' });
  eq('printer buys highlight boost', r.status, 200);
  const boost1 = r.data.id;
  let boostsAll = (await admin.get('/api/admin/boosts')).data;
  let b1 = boostsAll.find(b => b.id === boost1);
  check('admin boosts list contains it (active, price, printer_name)', b1 && b1.status === 'active' && near(b1.price, HL_PRICE) && !!b1.printer_name, b1);
  check('public catalog: printer highlighted', (await anon.get('/api/printers')).data.find(p => p.id === PC.id).highlighted === true);
  eq('cancel boost with other status -> 409', (await admin.put('/api/admin/boosts/' + boost1, { status: 'active' })).status, 409);
  eq('cancel unknown boost -> 404', (await admin.put('/api/admin/boosts/999999', { status: 'cancelled' })).status, 404);
  const balCb = await balanceOf(PC.id);
  r = await admin.put('/api/admin/boosts/' + boost1, { status: 'cancelled', refund: true });
  const s1 = new Date(b1.starts_at), e1 = new Date(b1.ends_at);
  const expRefund = r2(b1.price * (e1 - Date.now()) / (e1 - s1));
  check('cancel with refund -> pro-rata refund (0 < refund ≤ price, ≈ remaining share)', r.status === 200 && r.data.refund > 0 && r.data.refund <= b1.price && Math.abs(r.data.refund - expRefund) < 1, { body: r.data, expRefund });
  const refund1 = r.data.refund;
  b1 = (await admin.get('/api/admin/boosts')).data.find(b => b.id === boost1);
  check('boost cancelled and ended now', b1.status === 'cancelled' && new Date(b1.ends_at) <= new Date(), b1);
  check('ledger boost_refund entry +refund with ref boost-id', (await ledgerOf(PC.id)).entries.some(e => e.type === 'boost_refund' && near(e.amount, refund1) && e.ref === 'boost-' + boost1));
  check('printer balance +refund', near(await balanceOf(PC.id), balCb + refund1));
  check('public catalog: printer no longer highlighted', (await anon.get('/api/printers')).data.find(p => p.id === PC.id).highlighted === false);
  eq('cancel already cancelled boost -> 409', (await admin.put('/api/admin/boosts/' + boost1, { status: 'cancelled', refund: true })).status, 409);
  r = await pc.post('/api/printer/boosts', { plan: 'highlight' });
  const boost2 = r.data.id;
  r = await admin.put('/api/admin/boosts/' + boost2, { status: 'cancelled', refund: false });
  check('cancel without refund -> refund 0, no boost_refund entry', r.status === 200 && r.data.refund === 0 && !(await ledgerOf(PC.id)).entries.some(e => e.type === 'boost_refund' && e.ref === 'boost-' + boost2), r.data);
  const dashB1 = (await admin.get('/api/admin/dashboard')).data;
  check('dashboard month_boosts delta = 2× price − refund', near(dashB1.month_boosts - dashB0.month_boosts, 2 * HL_PRICE - refund1), { delta: r2(dashB1.month_boosts - dashB0.month_boosts), exp: r2(2 * HL_PRICE - refund1) });
  r = await pc.post('/api/printer/boosts', { plan: 'highlight' });
  const boostUi = r.data.id; // zruší se v UI testu
  check('third boost bought for UI test', r.status === 200 && !!boostUi, r.data);

  // ------------------------------------------------------------------ 8. platform promotions
  sec('8. Akce a kupóny hrazené platformou');
  const P = body => admin.post('/api/admin/promotions', body);
  const code = ('QA' + RUN).toUpperCase().slice(0, 20);
  eq('promotion without name -> 400', (await P({ kind: 'fixed', value: 20 })).status, 400);
  eq('percent 95 -> 400', (await P({ name: 'x', kind: 'percent', value: 95 })).status, 400);
  eq('value 0 -> 400', (await P({ name: 'x', kind: 'fixed', value: 0 })).status, 400);
  eq('code too short -> 400', (await P({ name: 'x', kind: 'fixed', value: 5, code: 'ab' })).status, 400);
  eq('code with diacritics -> 400', (await P({ name: 'x', kind: 'fixed', value: 5, code: 'ŽLUŤ123' })).status, 400);
  eq('max_uses 0 -> 400', (await P({ name: 'x', kind: 'fixed', value: 5, code: code + 'Z', max_uses: 0 })).status, 400);
  r = await P({ name: 'QA kupón ' + XSS, kind: 'fixed', value: 20, code: code.toLowerCase(), min_total: 0, max_uses: 50 });
  eq('create platform coupon -> 200', r.status, 200);
  const promoId = r.data.id;
  let promo = (await admin.get('/api/admin/promotions')).data.find(p => p.id === promoId);
  check('coupon stored: platform-funded (printer_id null), active, code upper-case', promo && promo.printer_id === null && promo.active === 1 && promo.code === code && promo.max_uses === 50, promo);
  eq('duplicate active code -> 409', (await P({ name: 'dup', kind: 'fixed', value: 5, code })).status, 409);
  const keyQ = await upload();
  r = await anon.post('/api/quote', { ...SPEC, copies: 20, files: [keyQ], location_id: PC.loc, email: custEmail('q'), coupon: code });
  check('quote with coupon: applied, discount_platform 20', r.status === 200 && r.data.coupon_status === 'applied' && near(r.data.discount_platform, 20), { status: r.status, cs: r.data.coupon_status, dp: r.data.discount_platform, total: r.data.total });
  check('commission computed from base before platform discount', r.status === 200 && near(r.data.commission_amount, r2((r.data.total + r.data.discount_platform) * r.data.commission_pct / 100)), { total: r.data.total, ca: r.data.commission_amount, pct: r.data.commission_pct });
  const dashP0 = (await admin.get('/api/admin/dashboard')).data;
  const O10 = await createOrder({ location_id: PC.loc, email: custEmail(10), name: 'Kupón', copies: 20, coupon: code });
  await payCard(O10);
  const o10 = await ord(O10);
  check('order with coupon: discount_platform 20, coupon_code stored', near(o10.discount_platform, 20) && o10.coupon_code === code, { dp: o10.discount_platform, cc: o10.coupon_code });
  check('ledger: platform_discount +20 credited to printer', (await ledgerOf(PC.id)).entries.some(e => e.type === 'platform_discount' && e.order_code === O10.code && near(e.amount, 20)));
  check('dashboard month_platform_discounts +20', near((await admin.get('/api/admin/dashboard')).data.month_platform_discounts - dashP0.month_platform_discounts, 20));
  eq('coupon used_count 1', (await admin.get('/api/admin/promotions')).data.find(p => p.id === promoId).used_count, 1);
  r = await admin.put('/api/admin/promotions/' + promoId, { active: false });
  promo = (await admin.get('/api/admin/promotions')).data.find(p => p.id === promoId);
  check('deactivate coupon -> active 0', r.status === 200 && promo.active === 0);
  r = await anon.post('/api/quote', { ...SPEC, copies: 20, files: [keyQ], location_id: PC.loc, email: custEmail('q'), coupon: code });
  check('deactivated coupon no longer valid', r.status === 200 && r.data.coupon_valid === false && !(r.data.discount_platform > 0), { cs: r.data.coupon_status, dp: r.data.discount_platform });
  eq('unknown promotion -> 404', (await admin.put('/api/admin/promotions/999999', { active: true })).status, 404);

  // ------------------------------------------------------------------ 9. disputes
  sec('9. Reklamace');
  const pcAct = (o, action) => pc.post(`/api/printer/orders/${o.code}/action`, { action });
  const O11 = await createOrder({ location_id: PC.loc, email: custEmail(11), name: 'Reklamující ' + XSS, copies: 10 });
  const O12 = await createOrder({ location_id: PC.loc, email: custEmail(12), name: 'Zamítnutý' });
  const O13 = await createOrder({ location_id: PC.loc, email: custEmail(13), name: 'UI reklamace', copies: 10 });
  for (const o of [O11, O12, O13]) await payCard(o);
  r = await new Client().post(`/api/orders/${O11.code}/dispute`, { t: O11.t, reason: 'Vytištěno nakřivo, chybí strany.' });
  eq('dispute on paid (not yet printed) order -> 409', r.status, 409);
  for (const a of ['accept', 'done', 'ready', 'picked_up']) eq(`printer C ${a} O11`, (await pcAct(O11, a)).status, 200);
  for (const a of ['accept', 'done']) { await pcAct(O12, a); await pcAct(O13, a); }
  eq('customer short reason -> 400', (await new Client().post(`/api/orders/${O11.code}/dispute`, { t: O11.t, reason: 'krátké' })).status, 400);
  const dashD0 = (await admin.get('/api/admin/dashboard')).data;
  eq('customer files dispute O11', (await new Client().post(`/api/orders/${O11.code}/dispute`, { t: O11.t, reason: 'Vytištěno nakřivo ' + XSS })).status, 200);
  eq('second open dispute on same order -> 409', (await new Client().post(`/api/orders/${O11.code}/dispute`, { t: O11.t, reason: 'Ještě jednou prosím.' })).status, 409);
  eq('customer files dispute O12', (await new Client().post(`/api/orders/${O12.code}/dispute`, { t: O12.t, reason: 'Špatný papír, chtěl jsem 100 g.' })).status, 200);
  eq('customer files dispute O13', (await new Client().post(`/api/orders/${O13.code}/dispute`, { t: O13.t, reason: 'Barvy neodpovídají náhledu.' })).status, 200);
  eq('dashboard open_disputes +3', (await admin.get('/api/admin/dashboard')).data.open_disputes - dashD0.open_disputes, 3);
  let disp = (await admin.get('/api/admin/disputes?status=open')).data;
  const d11 = disp.find(d => d.code === O11.code), d12 = disp.find(d => d.code === O12.code);
  check('/disputes?status=open lists O11 with total, refunded_amount 0, contact_email, printer_name', d11 && d11.total > 0 && d11.refunded_amount === 0 && d11.contact_email === O11.email && !!d11.printer_name, d11);
  check('/disputes?status=open contains only open', disp.every(d => d.status === 'open'));
  eq('order list dispute_status = open', (await admin.get('/api/admin/orders?q=' + O11.code)).data[0].dispute_status, 'open');
  const o11 = await ord(O11);
  eq('order detail dispute.status open', o11.dispute && o11.dispute.status, 'open');
  const D = (id, body) => admin.put('/api/admin/disputes/' + id, body);
  eq('resolve with invalid status -> 400', (await D(d11.id, { status: 'foo', resolution: 'x' })).status, 400);
  eq('resolve without resolution -> 400', (await D(d11.id, { status: 'resolved', refund_amount: 5 })).status, 400);
  eq('over-refund (> total) rejected -> 400', (await D(d11.id, { status: 'resolved', resolution: 'x', refund_amount: o11.total + 1 })).status, 400);
  eq('negative refund rejected -> 400', (await D(d11.id, { status: 'resolved', resolution: 'x', refund_amount: -5 })).status, 400);
  eq('dispute still open after rejected attempts', (await admin.get('/api/admin/disputes?status=open')).data.some(d => d.id === d11.id), true);
  const refund11 = r2(o11.total * 0.4);
  const balC1 = await balanceOf(PC.id);
  r = await D(d11.id, { status: 'resolved', resolution: 'Uznáno, část vrácena. ' + XSS, refund_amount: refund11 });
  const expBack = r2(o11.commission_amount * refund11 / (o11.total + o11.discount_platform));
  check('partial refund resolve -> 200, commission_back pro-rata', r.status === 200 && near(r.data.commission_back, expBack), { body: r.data, expBack });
  disp = (await admin.get('/api/admin/disputes')).data;
  const d11b = disp.find(d => d.id === d11.id);
  check('/disputes shows resolved, refund_amount and order refunded_amount', d11b.status === 'resolved' && near(d11b.refund_amount, refund11) && near(d11b.refunded_amount, refund11) && !!d11b.resolved_at, d11b);
  check('ledger: commission_reversal +commission_back (note reklamace)', (await ledgerOf(PC.id)).entries.some(e => e.type === 'commission_reversal' && e.order_code === O11.code && near(e.amount, expBack) && e.note === 'reklamace'));
  check('printer balance +commission_back', near(await balanceOf(PC.id), balC1 + expBack));
  const o11b = await ord(O11);
  check('order refunded_amount, admin message, e-mails to customer and printer', near(o11b.refunded_amount, refund11) && o11b.messages.some(m => m.sender === 'admin' && /Reklamace uznána/.test(m.body))
    && o11b.emails.filter(e => /Vyřízení reklamace/.test(e.subject)).length === 2, { ra: o11b.refunded_amount });
  eq('order list dispute_status = resolved', (await admin.get('/api/admin/orders?q=' + O11.code)).data[0].dispute_status, 'resolved');
  eq('resolving closed dispute -> 409', (await D(d11.id, { status: 'rejected', resolution: 'x' })).status, 409);
  // second dispute on same order: refund limited to the not yet refunded part
  eq('customer files second dispute on O11', (await new Client().post(`/api/orders/${O11.code}/dispute`, { t: O11.t, reason: 'Druhá vada – chybí obálka.' })).status, 200);
  const d11c = (await admin.get('/api/admin/disputes?status=open')).data.find(d => d.code === O11.code);
  eq('/disputes refunded_amount reflects earlier refund', d11c && d11c.refunded_amount, refund11);
  r = await D(d11c.id, { status: 'resolved', resolution: 'x', refund_amount: r2(o11.total - refund11 + 1) });
  eq('over-refund incl. previous refunds rejected -> 400', r.status, 400);
  r = await D(d11c.id, { status: 'resolved', resolution: 'Vráceno zbytek.', refund_amount: r2(o11.total - refund11) });
  eq('refund of the remaining amount -> 200', r.status, 200);
  const rev11 = (await ledgerOf(PC.id)).entries.filter(e => e.order_code === O11.code && e.type === 'commission_reversal');
  check('total commission reversed for O11 = full commission (never more)', near(sum(rev11, e => e.amount), o11.commission_amount), { reversed: sum(rev11, e => e.amount), comm: o11.commission_amount });
  // rejection
  const balC2 = await balanceOf(PC.id);
  r = await D(d12.id, { status: 'rejected', resolution: 'Neodpovídá zadání – zamítnuto.', refund_amount: 50 });
  const d12b = (await admin.get('/api/admin/disputes?status=rejected')).data.find(d => d.id === d12.id);
  check('reject -> 200, status rejected, no refund', r.status === 200 && d12b && d12b.refund_amount === 0 && d12b.refunded_amount === 0, d12b);
  eq('reject does not touch ledger', await balanceOf(PC.id), balC2);
  eq('unknown dispute -> 404', (await D(999999, { status: 'rejected', resolution: 'x' })).status, 404);
  const d13 = (await admin.get('/api/admin/disputes?status=open')).data.find(d => d.code === O13.code); // vyřídí UI test

  // ------------------------------------------------------------------ 10. reviews & reports
  sec('10. Hodnocení a nahlášený obsah (DSA)');
  eq('customer reviews picked-up O11', (await new Client().post(`/api/orders/${O11.code}/review`, { t: O11.t, stars: 1, comment: 'Hrůza ' + RUN + ' ' + XSS })).status, 200);
  let revs = (await admin.get('/api/admin/reviews')).data;
  const rv = revs.find(x => x.order_code === O11.code);
  check('admin reviews list has review with order_code, printer_name', rv && rv.status === 'published' && rv.reported === 0 && !!rv.printer_name, rv);
  check('public review visible', (await anon.get(`/api/printers/${PC.id}/reviews`)).data.some(x => x.id === rv.id));
  eq('report with short reason -> 400', (await anon.post('/api/reports', { entity: 'review', entity_id: rv.id, reason: 'x' })).status, 400);
  const dashR0 = (await admin.get('/api/admin/dashboard')).data;
  eq('anonymous user reports review', (await anon.post('/api/reports', { entity: 'review', entity_id: rv.id, reason: 'Urážlivé ' + RUN, email: custEmail('rep') })).status, 200);
  eq('anonymous user reports printer profile', (await anon.post('/api/reports', { entity: 'printer', entity_id: PC.id, reason: 'Podezřelý profil ' + RUN + ' ' + XSS, email: custEmail('rep2') })).status, 200);
  eq('dashboard open_reports +2', (await admin.get('/api/admin/dashboard')).data.open_reports - dashR0.open_reports, 2);
  revs = (await admin.get('/api/admin/reviews?filter=reported')).data;
  check('filter=reported contains the review (reported=1, reason)', revs.some(x => x.id === rv.id && x.reported === 1 && (x.report_reason || '').includes(RUN)) && revs.every(x => x.reported === 1));
  let reps = (await admin.get('/api/admin/reports')).data;
  const repRev = reps.find(x => x.entity === 'review' && x.entity_id === rv.id && x.status === 'open');
  const repPr = reps.find(x => x.entity === 'printer' && x.entity_id === PC.id && x.status === 'open' && x.reason.includes(RUN));
  check('/reports lists both open reports', !!repRev && !!repPr);
  const M = (id, body) => admin.put('/api/admin/reviews/' + id, body);
  eq('hide without reason -> 400', (await M(rv.id, { status: 'hidden' })).status, 400);
  eq('invalid review status -> 400', (await M(rv.id, { status: 'deleted', reason: 'x' })).status, 400);
  eq('unknown review -> 404', (await M(999999, { status: 'hidden', reason: 'x' })).status, 404);
  r = await M(rv.id, { status: 'hidden', reason: 'Urážlivý obsah – skryto ' + RUN });
  let rvb = (await admin.get('/api/admin/reviews?filter=hidden')).data.find(x => x.id === rv.id);
  check('hide -> status hidden, reported cleared', r.status === 200 && rvb && rvb.status === 'hidden' && rvb.reported === 0, rvb);
  check('hidden review not public', !(await anon.get(`/api/printers/${PC.id}/reviews`)).data.some(x => x.id === rv.id));
  const repRevB = (await admin.get('/api/admin/reports')).data.find(x => x.id === repRev.id);
  check('related report closed with the moderation reason', repRevB.status === 'closed' && repRevB.resolution.includes(RUN), repRevB);
  r = await M(rv.id, { status: 'published' });
  check('re-publish -> visible again', r.status === 200 && (await anon.get(`/api/printers/${PC.id}/reviews`)).data.some(x => x.id === rv.id));
  eq('close report without resolution -> 400', (await admin.put('/api/admin/reports/' + repPr.id, { resolution: ' ' })).status, 400);
  eq('close unknown report -> 404', (await admin.put('/api/admin/reports/999999', { resolution: 'x' })).status, 404);
  r = await admin.put('/api/admin/reports/' + repPr.id, { resolution: 'Profil prověřen ' + RUN });
  check('close report -> closed with resolution', r.status === 200 && (await admin.get('/api/admin/reports')).data.find(x => x.id === repPr.id).status === 'closed');
  check('reporter notified by e-mail', (await admin.get('/api/admin/outbox')).data.some(m => m.to_email === custEmail('rep2') && m.body.includes('Profil prověřen ' + RUN)));
  // open report kept for UI (moderation tab)
  await anon.post('/api/reports', { entity: 'review', entity_id: rv.id, reason: 'UI hlášení ' + RUN + ' ' + XSS });

  // ------------------------------------------------------------------ 11. commissions & statements
  sec('11. Provize a měsíční vyúčtování');
  const allOrders = (await admin.get('/api/admin/orders')).data;
  const paidThisMonth = pid => allOrders.filter(o => o.printer_id === pid && o.payment_status === 'paid' && (o.paid_at || '').slice(0, 7) === month);
  let com = (await admin.get('/api/admin/commissions?period=' + month)).data;
  check('commissions response: period, rows, threshold', com.period === month && Array.isArray(com.rows) && com.threshold === THRESHOLD, { period: com.period, threshold: com.threshold });
  let rowA = com.rows.find(x => x.printer_id === PA.id);
  const pA = paidThisMonth(PA.id);
  check('PA row: orders_count/base/commission = paid orders this month (refunded excluded)', rowA && rowA.orders_count === pA.length && near(rowA.base_amount, sum(pA, o => o.total)) && near(rowA.commission_amount, sum(pA, o => o.commission_amount)),
    { rowA, exp: { n: pA.length, base: sum(pA, o => o.total), comm: sum(pA, o => o.commission_amount) } });
  let lA = await ledgerOf(PA.id);
  check('PA row: withheld_amount = gateway entries this month, balance = ledger balance', near(rowA.withheld_amount, sum(lA.entries.filter(e => ['split_withheld', 'split_refund'].includes(e.type) && e.ts.slice(0, 7) === month), e => e.amount)) && near(rowA.balance, lA.balance), rowA);
  eq('PA row: uninvoiced = count of unsettled entries', rowA.uninvoiced, lA.entries.filter(e => e.statement_id == null && e.ts.slice(0, 7) <= month).length);
  eq('commissions with bogus period falls back to current month', (await admin.get('/api/admin/commissions?period=' + encodeURIComponent("2024-01' OR 1=1"))).data.period, month);
  eq('issue for unfinished period without force -> 400', (await admin.post('/api/admin/invoices', { printer_id: PA.id, period: month })).status, 400);
  eq('issue with bad period -> 400', (await admin.post('/api/admin/invoices', { printer_id: PA.id, period: '2026-13x' })).status, 400);
  eq('issue for unknown printer -> 404', (await admin.post('/api/admin/invoices', { printer_id: 999999, period: month, force: true })).status, 404);
  eq('bulk without force for current month -> 400', (await admin.post('/api/admin/invoices/bulk', { period: month })).status, 400);
  // PA: debt above threshold -> "issued" with amount_due
  let bA = lA.balance;
  if (bA > -THRESHOLD - 1) {
    r = await admin.post('/api/admin/ledger', { printer_id: PA.id, type: 'adjustment', amount: -r2(bA + THRESHOLD + 50), note: 'QA dluh nad prahem ' + RUN });
    eq('adjustment to create debt above threshold', r.status, 200);
  }
  lA = await ledgerOf(PA.id);
  const unsA = lA.entries.filter(e => e.statement_id == null && e.ts.slice(0, 7) <= month);
  const S = (types, sign = 1) => r2(sign * sum(unsA.filter(e => types.includes(e.type)), e => e.amount));
  const expA = {
    commission_amount: S(['commission', 'commission_reversal'], -1), withheld_amount: S(['split_withheld', 'split_refund']), boost_amount: S(['boost', 'boost_refund'], -1),
    platform_discount_amount: S(['platform_discount', 'platform_discount_reversal']), other_amount: S(['topup', 'settlement_payment', 'payout', 'adjustment']),
    balance_after: lA.balance, orders_count: new Set(unsA.filter(e => e.type === 'commission').map(e => e.order_id)).size,
  };
  const dashS0 = (await admin.get('/api/admin/dashboard')).data;
  r = await admin.post('/api/admin/invoices', { printer_id: PA.id, period: month, force: true });
  eq('issue statement PA (force) -> 200', r.status, 200);
  const stA = r.data;
  check('statement kind "statement", period, number, issued (debt ≥ threshold)', stA.kind === 'statement' && stA.period === month && /^\d{10}$/.test(stA.number) && stA.status === 'issued', stA);
  check('amount_due = −balance_after, due_at set', near(stA.amount_due, -expA.balance_after) && near(stA.balance_after, expA.balance_after) && !!stA.due_at, { due: stA.amount_due, bal: stA.balance_after, due_at: stA.due_at });
  for (const k of ['commission_amount', 'withheld_amount', 'boost_amount', 'platform_discount_amount', 'other_amount']) check(`statement ${k} = ledger aggregation`, near(stA[k], expA[k]), { got: stA[k], exp: expA[k] });
  check('statement components sum to the net of its entries', near(-stA.commission_amount + stA.withheld_amount - stA.boost_amount + stA.platform_discount_amount + stA.other_amount, sum(unsA, e => e.amount)));
  // obrat a počet objednávek vyúčtování: objednávky s provizí v zahrnutých pohybech, které nebyly stornovány (vráceny)
  const byCode = Object.fromEntries(allOrders.map(o => [o.code, o]));
  const stOrders = [...new Set(unsA.filter(e => e.type === 'commission').map(e => e.order_code))].map(c => byCode[c]).filter(Boolean);
  const stPaid = stOrders.filter(o => o.payment_status === 'paid');
  check('[logic] statement turnover/orders_count exclude refunded (cancelled) orders', stA.orders_count === stPaid.length && near(stA.base_amount, sum(stPaid, o => o.total)),
    { statement: { n: stA.orders_count, base: stA.base_amount }, expected: { n: stPaid.length, base: sum(stPaid, o => o.total) }, refundedCounted: stOrders.filter(o => o.payment_status !== 'paid').map(o => [o.code, o.total]) });
  eq('issue twice -> 409', (await admin.post('/api/admin/invoices', { printer_id: PA.id, period: month, force: true })).status, 409);
  const stADet = (await admin.get('/api/admin/invoices/' + stA.id)).data;
  check('statement detail: entries = all previously unsettled entries, labelled', stADet.entries.length === unsA.length && stADet.entries.every(e => e.statement_id === stA.id && e.label) && near(sum(stADet.entries, e => e.amount), sum(unsA, e => e.amount)), { n: stADet.entries.length, exp: unsA.length });
  check('statement detail: printer legal data + orders incl. O1, O7', stADet.legal_name && stADet.orders.some(o => o.code === O1.code) && stADet.orders.some(o => o.code === O7.code));
  check('O1 got invoice_id', (await ord(O1)).invoice_id === stA.id);
  check('ledger entries marked with statement_id', (await ledgerOf(PA.id)).entries.filter(e => e.statement_id == null && e.ts.slice(0, 7) <= month).length === 0);
  check('statement e-mail to printer with number and "k úhradě"', (await admin.get('/api/admin/outbox')).data.some(m => m.subject.includes(stA.number) && /k úhradě/.test(m.subject)));
  rowA = (await admin.get('/api/admin/commissions?period=' + month)).data.rows.find(x => x.printer_id === PA.id);
  check('commissions row: invoice_id/number/status/amount_due, uninvoiced 0', rowA.invoice_id === stA.id && rowA.invoice_number === stA.number && rowA.invoice_status === 'issued' && near(rowA.amount_due, stA.amount_due) && rowA.uninvoiced === 0, rowA);
  check('dashboard unpaid_invoices +amount_due', near((await admin.get('/api/admin/dashboard')).data.unpaid_invoices - dashS0.unpaid_invoices, stA.amount_due));
  r = await pa.get('/api/printer/invoices');
  check('printer sees own statement', r.status === 200 && r.data.some(i => i.id === stA.id && i.status === 'issued'));
  // transitions
  const T = (id, status) => admin.put('/api/admin/invoices/' + id, { status });
  eq('invalid statement status -> 400', (await T(stA.id, 'foo')).status, 400);
  eq('issued -> settled not allowed (409)', (await T(stA.id, 'settled')).status, 409);
  eq('unknown statement -> 404', (await T(999999, 'paid')).status, 404);
  const balA1 = await balanceOf(PA.id);
  eq('issued -> paid -> 200', (await T(stA.id, 'paid')).status, 200);
  let stAp = (await admin.get('/api/admin/invoices')).data.find(i => i.id === stA.id);
  check('statement paid + paid_at', stAp.status === 'paid' && !!stAp.paid_at);
  check('ledger: settlement_payment +amount_due, balance raised', near(await balanceOf(PA.id), balA1 + stA.amount_due) && (await ledgerOf(PA.id)).entries.some(e => e.type === 'settlement_payment' && e.ref === stA.number && near(e.amount, stA.amount_due)));
  check('dashboard unpaid_invoices back to previous', near((await admin.get('/api/admin/dashboard')).data.unpaid_invoices, dashS0.unpaid_invoices));
  eq('paid -> issued not allowed (409)', (await T(stA.id, 'issued')).status, 409);
  eq('paid -> cancelled not allowed (409)', (await T(stA.id, 'cancelled')).status, 409);
  // PB: debt below threshold -> "settled"
  let bB = await balanceOf(PB.id);
  if (bB <= -THRESHOLD) await admin.post('/api/admin/ledger', { printer_id: PB.id, type: 'topup', amount: r2(-bB), note: 'QA vyrovnání ' + RUN });
  bB = await balanceOf(PB.id);
  r = await admin.post('/api/admin/invoices', { printer_id: PB.id, period: month, force: true });
  const stB = r.data;
  check('PB statement (debt below threshold) -> settled, amount_due 0, no due date', r.status === 200 && stB.status === 'settled' && stB.amount_due === 0 && !stB.due_at && near(stB.balance_after, bB), stB);
  check('settled statement e-mail says "vyrovnáno"', (await admin.get('/api/admin/outbox')).data.some(m => m.subject.includes(stB.number) && /vyrovnáno/.test(m.subject)));
  eq('settled -> paid not allowed (409)', (await T(stB.id, 'paid')).status, 409);
  eq('settled -> cancelled -> 200', (await T(stB.id, 'cancelled')).status, 200);
  check('storno released orders (O4, O8 invoice_id NULL)', (await ord(O4)).invoice_id === null && (await ord(O8)).invoice_id === null);
  check('storno released ledger entries (statement_id NULL)', !(await ledgerOf(PB.id)).entries.some(e => e.statement_id === stB.id));
  const rowB = (await admin.get('/api/admin/commissions?period=' + month)).data.rows.find(x => x.printer_id === PB.id);
  check('after storno: commissions row without statement, uninvoiced > 0', rowB && rowB.invoice_id === null && rowB.uninvoiced > 0, rowB);
  eq('cancelled -> issued not allowed (409)', (await T(stB.id, 'issued')).status, 409);
  r = await admin.post('/api/admin/invoices', { printer_id: PB.id, period: month, force: true });
  check('re-issue after storno for same period -> 200, new number', r.status === 200 && r.data.number !== stB.number, { status: r.status, body: r.data });
  const stB2 = r.data;
  if (stB2 && stB2.id) eq('cancel re-issued (issued/settled -> cancelled)', (await T(stB2.id, 'cancelled')).status, 200);
  // bulk
  const stmNow = (await admin.get('/api/admin/invoices')).data;
  const expBulk = [];
  for (const p of (await admin.get('/api/admin/printers')).data) {
    if (stmNow.some(i => i.printer_id === p.id && i.period === month && i.status !== 'cancelled')) continue;
    if ((await ledgerOf(p.id)).entries.some(e => e.statement_id == null && e.ts.slice(0, 7) <= month)) expBulk.push(p.id);
  }
  r = await admin.post('/api/admin/invoices/bulk', { period: month, force: true });
  const bulk = r.data;
  check('bulk (force) -> statements for exactly the printers with unsettled entries and no statement', r.status === 200 && bulk.issued === expBulk.length && bulk.invoices.map(i => i.printer_id).sort().join() === expBulk.sort().join(),
    { status: r.status, issued: bulk.issued, got: (bulk.invoices || []).map(i => i.printer_id), exp: expBulk });
  check('bulk skipped PA (already has paid statement)', !(bulk.invoices || []).some(i => i.printer_id === PA.id));
  check('bulk statements follow threshold rule (issued iff debt ≥ threshold)', (bulk.invoices || []).every(i => i.kind === 'statement' && (i.balance_after < 0 && -i.balance_after >= THRESHOLD
    ? i.status === 'issued' && near(i.amount_due, -i.balance_after) : i.status === 'settled' && i.amount_due === 0)), (bulk.invoices || []).map(i => [i.printer_id, i.status, i.balance_after, i.amount_due]));
  r = await admin.post('/api/admin/invoices/bulk', { period: month, force: true });
  check('second bulk -> nothing to issue', r.status === 200 && r.data.issued === 0, r.data);
  let cancelOk = true;
  for (const i of bulk.invoices || []) if ((await T(i.id, 'cancelled')).status !== 200) cancelOk = false;
  check('all bulk statements can be cancelled (issued/settled -> cancelled)', cancelOk);
  eq('statements require auth (401)', (await new Client().get('/api/admin/invoices')).status, 401);

  // ------------------------------------------------------------------ 12. broadcast, maintenance, revenue, exports
  sec('12. Hromadné sdělení, plánovač, přehledy, exporty');
  eq('broadcast without subject -> 400', (await admin.post('/api/admin/broadcast', { body: 'x' })).status, 400);
  eq('broadcast without body -> 400', (await admin.post('/api/admin/broadcast', { subject: 'x' })).status, 400);
  const subj = 'QA sdělení ' + RUN;
  r = await admin.post('/api/admin/broadcast', { subject: subj, body: 'Text ' + XSS, status: 'active', city: PA.city });
  const activeInCity = [];
  for (const p of (await admin.get('/api/admin/printers')).data.filter(p => p.status === 'active' && p.email)) {
    if ((await admin.get('/api/admin/printers/' + p.id)).data.locations.some(l => l.city.toLowerCase() === PA.city.toLowerCase())) activeInCity.push(p.id);
  }
  check('broadcast to active printers in city -> recipients count', r.status === 200 && r.data.recipients === activeInCity.length && r.data.recipients > 0, { body: r.data, exp: activeInCity.length });
  eq('broadcast e-mails stored in outbox', (await admin.get('/api/admin/outbox')).data.filter(m => m.subject === subj).length, activeInCity.length);
  r = await admin.post('/api/admin/broadcast', { subject: subj + ' nikdo', body: 'x', status: 'active', city: 'Neexistující Město' });
  check('broadcast to city without printers -> 0 recipients', r.status === 200 && r.data.recipients === 0, r.data);

  r = await admin.post('/api/admin/maintenance/run', {});
  check('maintenance/run -> counts', r.status === 200 && ['reminders', 'auto_cancelled', 'files_deleted', 'uploads_deleted'].every(k => Number.isInteger(r.data[k])), r.data);
  eq('fresh unpaid order O6 not auto-cancelled', (await ord(O6)).status, 'pending_payment');

  const paidAll = (await admin.get('/api/admin/orders')).data.filter(o => o.payment_status === 'paid' && (o.paid_at || '').slice(0, 7) === month);
  r = await admin.get(`/api/admin/reports/revenue?group=month&from=${month}&to=${month}`);
  const rm = r.data.find(x => x.k === month);
  check('revenue by month = paid orders of the month', r.status === 200 && r.data.length === 1 && rm && rm.orders === paidAll.length && near(rm.gmv, sum(paidAll, o => o.total), 0.02) && near(rm.commission, sum(paidAll, o => o.commission_amount), 0.02) && rm.card + rm.qr === rm.orders,
    { rm, exp: { n: paidAll.length, gmv: sum(paidAll, o => o.total) } });
  r = await admin.get(`/api/admin/reports/revenue?group=printer&from=${month}&to=${month}`);
  check('revenue by printer: totals equal month totals, sorted by GMV', r.status === 200 && near(sum(r.data, x => x.gmv), rm.gmv, 0.05) && r.data.every((x, i) => i === 0 || r.data[i - 1].gmv >= x.gmv));
  r = await admin.get(`/api/admin/reports/revenue?group=city&from=${month}&to=${month}`);
  check('revenue by city contains PA city', r.status === 200 && r.data.some(x => x.k === PA.city));
  r = await admin.get('/api/admin/reports/revenue?group=evil&from=bad');
  check('revenue: invalid group/from fall back (month, all time)', r.status === 200 && r.data.every(x => /^\d{4}-\d{2}$/.test(x.k)));

  r = await admin.get(`/api/admin/export/orders.csv?period=${month}`, { raw: true });
  const csvO = r.data.toString('utf8');
  check('orders.csv: text/csv, attachment filename, UTF-8 BOM, header', r.status === 200 && r.ct.includes('text/csv') && /attachment; filename="objednavky_\d{4}-\d{2}\.csv"/.test(r.headers.get('content-disposition'))
    && r.data.slice(0, 3).equals(Buffer.from([0xEF, 0xBB, 0xBF])) && csvO.slice(1).startsWith('code;'), { status: r.status, ct: r.ct, cd: r.headers.get('content-disposition'), head: csvO.slice(0, 40) });
  check('orders.csv contains our orders with decimal comma', csvO.includes(O1.code) && csvO.includes(O11.code) && new RegExp(`${O1.code};[^\\r\\n]*;${String(o1.total).replace('.', ',')};`).test(csvO));
  r = await admin.get(`/api/admin/export/commissions.csv?period=${month}`, { raw: true });
  const csvC = r.data.toString('utf8');
  check('commissions.csv header + PA row with paid order count', r.status === 200 && csvC.slice(1).startsWith('printer;legal_name;ico;orders;gmv;commission;withheld_by_gateway') && csvC.split('\r\n').some(l => l.includes(PA.name) && l.split(';')[3] === String(pA.length)),
    csvC.slice(0, 300));
  eq('CSV export requires auth (401)', (await new Client().get('/api/admin/export/orders.csv')).status, 401);
  eq('CSV export refused for printer role (403)', (await pa.get('/api/admin/export/commissions.csv')).status, 403);

  // ------------------------------------------------------------------ 13. users
  sec('13. Uživatelé');
  const qaEmail = `qa-admin-${RUN}@cmyk.cz`;
  eq('create admin -> 200', (await admin.post('/api/admin/users', { email: qaEmail, name: 'QA ' + XSS, password: 'qapassword1' })).status, 200);
  eq('duplicate admin e-mail -> 409', (await admin.post('/api/admin/users', { email: qaEmail, password: 'qapassword1' })).status, 409);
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
  eq('cannot block yourself -> 400', (await admin.put('/api/admin/users/' + adminMe.id, { active: false })).status, 400);
  eq('cannot block yourself with "false" either -> 400', (await qa.put('/api/admin/users/' + qaUser.id, { active: 'false' })).status, 400);

  // ------------------------------------------------------------------ 14. audit
  sec('14. Auditní log');
  const auditAll = (await admin.get('/api/admin/audit?limit=2000')).data;
  const expectAudit = [
    ['admin.order_update', 'order', O3.code], ['order.status', 'order', O2.code], ['order.message', 'order', O4.code], ['order.file_download', 'order', O1.code],
    ['admin.printer_update', 'printer', String(PB.id)], ['admin.printer_update', 'printer', String(PS.id)], ['admin.printer_update', 'printer', String(PA.id)],
    ['admin.printer_password_reset', 'user', null], ['printer.verify', 'printer', String(PS.id)], ['printer.unverify', 'printer', String(PS.id)],
    ['admin.customer_update', 'customer', String(c2.id)], ['admin.customer_credit', 'customer', String(c1.id)], ['admin.settings_update', 'settings', null],
    ['ledger.topup', 'printer', String(PC.id)], ['ledger.payout', 'printer', String(PC.id)], ['ledger.adjustment', 'printer', String(PC.id)],
    ['boost.cancel', 'boost', String(boost1)], ['promotion.create', 'promotion', String(promoId)], ['promotion.admin_update', 'promotion', String(promoId)],
    ['dispute.resolved', 'order', O11.code], ['dispute.rejected', 'order', O12.code], ['review.moderate', 'review', String(rv.id)], ['report.close', 'report', String(repPr.id)],
    ['invoice.issue', 'invoice', stA.number], ['invoice.status', 'invoice', stA.number], ['invoice.status', 'invoice', stB.number],
    ['admin.broadcast', 'printer', null], ['admin.maintenance_run', null, null], ['admin.export', 'orders', null], ['admin.export', 'commissions', null],
    ['admin.user_create', 'user', String(qaUser.id)], ['admin.user_update', 'user', String(qaUser.id)],
  ];
  for (const [action, entity, id] of expectAudit) {
    const e = auditAll.find(a => a.action === action && (entity == null || a.entity === entity) && (id == null || a.entity_id === id) && a.actor_type === 'admin');
    check(`audit ${action} ${entity ?? ''} ${id ?? ''} (actor admin, label, ip, details)`, e && e.actor_label === ADMIN.email && e.ip && e.details, e || 'missing');
  }
  const aresNoIco = auditAll.find(a => a.action === 'printer.ares_check' && a.entity_id === String(PS.id));
  if (!psIco) check('[minor] rejected ARES check (no IČO) is not audited as a check', !aresNoIco || JSON.parse(aresNoIco.details).ok === false, aresNoIco);
  check('suspension recorded with from/to in details', auditAll.some(a => a.action === 'admin.printer_update' && a.entity_id === String(PS.id) && (a.details || '').includes('suspended')));
  check('printer cancel recorded with actor printer', auditAll.some(a => a.action === 'order.status' && a.entity_id === O5.code && a.actor_type === 'printer'));
  check('customer dispute recorded with actor customer', auditAll.some(a => a.action === 'dispute.create' && a.entity_id === O11.code && a.actor_type === 'customer'));
  check('statement release recorded per order on storno', auditAll.some(a => a.action === 'order.invoice_released' && a.entity_id === O4.code));
  const filt = (await admin.get('/api/admin/audit?q=invoice.issue')).data;
  check('audit filter works', filt.length >= 1 && filt.every(a => JSON.stringify(a).includes('invoice.issue')));
  const filt2 = (await admin.get('/api/admin/audit?q=' + O5.code)).data;
  check('audit filter by order code', filt2.length >= 3 && filt2.every(a => JSON.stringify(a).includes(O5.code)));
  await admin.put('/api/admin/customers/' + c2.id, { note: 'ip test ' + RUN }, { headers: { 'x-forwarded-for': '6.6.6.6' } });
  const ipEntry = (await admin.get('/api/admin/audit?q=' + encodeURIComponent('ip test ' + RUN))).data[0];
  check('[security] audit IP cannot be spoofed via X-Forwarded-For from a direct client', ipEntry && ipEntry.ip !== '6.6.6.6', ipEntry && ipEntry.ip);

  // ------------------------------------------------------------------ 15. security
  sec('15. Bezpečnost API (autorizace, CSRF)');
  const cust = new Client('customer');
  r = await cust.post('/api/customer/login', { email: custEmail('acct') });
  const tok = r.data && r.data.demo_link && new URL(r.data.demo_link, BASE).searchParams.get('prihlaseni');
  r = await cust.post('/api/customer/verify', { token: tok });
  check('customer logged in (customer cookie)', r.status === 200 && (await cust.get('/api/customer/me')).data.customer, r.data);
  const adminGets = ['/api/admin/dashboard', '/api/admin/orders', `/api/admin/orders/${O1.code}`, `/api/admin/orders/${O1.code}/files/${o1.files[0].id}`, '/api/admin/printers', `/api/admin/printers/${PA.id}`,
    '/api/admin/customers', `/api/admin/customers/${c1.id}`, '/api/admin/users', '/api/admin/settings', '/api/admin/commissions', '/api/admin/invoices', `/api/admin/invoices/${stA.id}`,
    '/api/admin/ledger', `/api/admin/ledger?printer_id=${PA.id}`, '/api/admin/boosts', '/api/admin/promotions', '/api/admin/disputes', '/api/admin/reviews', '/api/admin/reports',
    '/api/admin/reports/revenue', '/api/admin/export/orders.csv', '/api/admin/export/commissions.csv', '/api/admin/audit', '/api/admin/outbox'];
  const adminMut = [['PUT', `/api/admin/orders/${O3.code}`, { total: 1 }], ['POST', `/api/admin/orders/${O1.code}/messages`, { body: 'hack' }], ['PUT', `/api/admin/printers/${PA.id}`, { status: 'suspended' }],
    ['POST', `/api/admin/printers/${PA.id}/reset-password`, {}], ['POST', `/api/admin/printers/${PA.id}/verify`, { verified: true, note: 'hack' }], ['POST', `/api/admin/printers/${PA.id}/ares-check`, {}],
    ['PUT', `/api/admin/customers/${c1.id}`, { name: 'hack' }], ['POST', `/api/admin/customers/${c1.id}/credit`, { amount: 5000, note: 'hack' }], ['POST', '/api/admin/users', { email: 'h@h.cz', password: 'hackhack1' }],
    ['PUT', '/api/admin/users/1', { active: false }], ['PUT', '/api/admin/settings', { commission_pct: 0 }], ['POST', '/api/admin/invoices', { printer_id: PB.id, period: month, force: true }],
    ['POST', '/api/admin/invoices/bulk', { period: month, force: true }], ['PUT', `/api/admin/invoices/${stA.id}`, { status: 'cancelled' }],
    ['POST', '/api/admin/ledger', { printer_id: PA.id, type: 'topup', amount: 99999, note: 'hack' }], ['PUT', `/api/admin/boosts/${boostUi}`, { status: 'cancelled', refund: true }],
    ['POST', '/api/admin/promotions', { name: 'hack', kind: 'percent', value: 90 }], ['PUT', `/api/admin/promotions/${promoId}`, { active: true }],
    ['PUT', `/api/admin/disputes/${d13.id}`, { status: 'resolved', resolution: 'hack', refund_amount: 1 }], ['PUT', `/api/admin/reviews/${rv.id}`, { status: 'hidden', reason: 'hack' }],
    ['PUT', `/api/admin/reports/${repRev.id}`, { resolution: 'hack' }], ['POST', '/api/admin/broadcast', { subject: 'hack', body: 'hack', status: 'all' }], ['POST', '/api/admin/maintenance/run', {}]];
  const bad = [];
  for (const p of adminGets) {
    const a = await anon.get(p); if (a.status !== 401) bad.push(['anon', p, a.status]);
    const b = await pa.get(p); if (b.status !== 403) bad.push(['printer', p, b.status]);
    const c = await cust.get(p); if (![401, 403].includes(c.status)) bad.push(['customer', p, c.status]);
  }
  for (const [m, p, body] of adminMut) {
    const a = await anon.req(m, p, { body }); if (a.status !== 401) bad.push(['anon', m, p, a.status]);
    const b = await pa.req(m, p, { body }); if (b.status !== 403) bad.push(['printer', m, p, b.status]);
    const c = await cust.req(m, p, { body }); if (![401, 403].includes(c.status)) bad.push(['customer', m, p, c.status]);
  }
  check('all /api/admin/* refuse unauthenticated (401)', !bad.some(x => x[0] === 'anon'), bad.filter(x => x[0] === 'anon'));
  check('all /api/admin/* refuse printer role (403)', !bad.some(x => x[0] === 'printer'), bad.filter(x => x[0] === 'printer'));
  check('all /api/admin/* refuse customer session (401/403)', !bad.some(x => x[0] === 'customer'), bad.filter(x => x[0] === 'customer'));
  const pbAfter = (await admin.get('/api/admin/invoices')).data.filter(i => i.printer_id === PB.id && i.period === month && i.status !== 'cancelled');
  check('nothing changed by refused requests', (await ord(O1)).contact_name === XSS && (await ord(O3)).total !== 1 && (await admin.get('/api/admin/settings')).data.commission_pct === String(DEFAULT_PCT)
    && (await admin.get('/api/admin/invoices')).data.find(i => i.id === stA.id).status === 'paid' && pbAfter.length === 0
    && (await admin.get('/api/admin/boosts')).data.find(b => b.id === boostUi).status === 'active' && (await admin.get('/api/admin/disputes?status=open')).data.some(d => d.id === d13.id)
    && near((await admin.get('/api/admin/customers/' + c1.id)).data.credit, 30));
  for (const [m, p, body] of [['GET', `/api/orders/${O3.code}`], ['GET', `/api/orders/${O3.code}?t=wrong`], ['POST', `/api/orders/${O3.code}/pay-card`, { card_number: '4111111111111111' }],
    ['POST', `/api/orders/${O11.code}/dispute`, { reason: 'bez tokenu, nemělo by projít' }], ['POST', `/api/orders/${O11.code}/review`, { stars: 5 }]]) {
    r = await new Client().req(m, p, { body });
    eq(`customer ${m} ${p.replace(/\?.*/, '')} without valid token -> 404`, r.status, 404);
  }
  // CSRF
  r = await admin.req('PUT', '/api/admin/settings', { body: JSON.stringify({ commission_pct: 1 }), headers: { 'content-type': 'text/plain' } });
  eq('CSRF: text/plain -> 415', r.status, 415);
  r = await admin.req('POST', '/api/admin/ledger', { body: `printer_id=${PA.id}&type=topup&amount=5000&note=x`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  eq('CSRF: form-urlencoded ledger entry -> 415', r.status, 415);
  r = await admin.req('POST', '/api/admin/broadcast', { body: { subject: 'csrf', body: 'csrf', status: 'all' }, headers: { origin: 'https://evil.example' } });
  eq('CSRF: foreign Origin on broadcast -> 403', r.status, 403);
  r = await admin.req('PUT', '/api/admin/settings', { body: { commission_pct: 1 }, headers: { origin: 'null' } });
  eq('CSRF: Origin "null" -> 403', r.status, 403);
  r = await admin.req('POST', `/api/admin/customers/${c1.id}/credit`, { body: { amount: 1000, note: 'csrf' }, headers: { origin: 'http://' + HOST.split(':')[0] + '.evil.example:' + (HOST.split(':')[1] || '80') } });
  eq('CSRF: look-alike origin host -> 403', r.status, 403);
  r = await admin.req('POST', '/api/admin/users', { body: '{"email":"a@b.cz"}', headers: { 'content-type': 'application/json', origin: 'http://' + HOST + '.evil' } });
  check('CSRF: malformed Origin -> 403/400, not 500', r.status === 403 || r.status === 400, r.status);
  r = await admin.req('PUT', '/api/admin/settings', { body: { commission_pct: DEFAULT_PCT }, headers: { origin: BASE } });
  eq('same Origin -> 200', r.status, 200);
  check('nothing changed by CSRF attempts', (await admin.get('/api/admin/settings')).data.commission_pct === String(DEFAULT_PCT) && near((await admin.get('/api/admin/customers/' + c1.id)).data.credit, 30));
  eq('malformed JSON -> 400', (await admin.req('PUT', '/api/admin/settings', { body: '{bad json', headers: { 'content-type': 'application/json' } })).status, 400);
  check('XSS payload stored verbatim in API (UI must escape)', (await admin.get('/api/admin/customers/' + c1.id)).data.name === XSS);
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await new Client().login('brute-force@example.cz', 'wrong' + i)).status); // samostatný účet – nezablokuje admina
  check('[security] repeated failed logins are throttled (429)', codes.some(s => s === 429), codes.join(','));

  // ------------------------------------------------------------------ UI
  if (!process.env.NO_UI) await uiTests({ META, O1, O3, O4, O5, O11, PA, PB, PC, stA, qaEmail, boostUi, d13, c1 });

  // ------------------------------------------------------------------ cleanup
  sec('Úklid');
  await admin.put('/api/admin/settings', { commission_pct: DEFAULT_PCT });
  await admin.put('/api/admin/printers/' + PA.id, { commission_pct: '' });
  await admin.put('/api/admin/printers/' + PB.id, { brand: PB.brand || '', phone: printers0.find(p => p.id === PB.id).phone || '' });
  await admin.put('/api/admin/printers/' + PS.id, { status: 'active' });
  for (const pr of [PS, PC]) {
    const now = (await admin.get('/api/admin/printers/' + pr.id)).data;
    if (!!now.verified !== pr.verified) await admin.post(`/api/admin/printers/${pr.id}/verify`, { verified: pr.verified, note: 'Demo: ověřeno (fiktivní subjekt)' });
  }
  for (const i of (await admin.get('/api/admin/invoices')).data.filter(i => i.period === month && ['issued', 'settled'].includes(i.status) && i.printer_id !== PA.id && !statements0.some(s => s.id === i.id))) {
    await admin.put('/api/admin/invoices/' + i.id, { status: 'cancelled' });
  }
  for (const b of (await admin.get('/api/admin/boosts')).data.filter(b => b.printer_id === PC.id && b.status === 'active' && b.plan === 'highlight')) await admin.put('/api/admin/boosts/' + b.id, { status: 'cancelled', refund: true });
  check('settings restored to 10 %', (await admin.get('/api/admin/settings')).data.commission_pct === String(DEFAULT_PCT));
}

// ---------------------------------------------------------------- Playwright UI tests
function loadPlaywright() {
  try { return require('playwright'); } catch { /* fallthrough */ }
  const root = require('node:child_process').execSync('npm root -g').toString().trim();
  return require(require('node:path').join(root, 'playwright'));
}

async function uiTests({ META, O1, O3, O4, O5, O11, PA, PB, PC, stA, qaEmail, boostUi, d13, c1 }) {
  sec('16. UI (Playwright) – konzole, XSS, chyby JS');
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: !process.env.HEADFUL });
  const errors = [];
  const dialogs = [];
  const watch = (page, label) => {
    page.on('pageerror', e => errors.push(`[${label}] pageerror ${page.url()}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/tile\.openstreetmap|ERR_FAILED|net::|status of 4\d\d/.test(m.text() + (m.location().url || ''))) errors.push(`[${label}] console ${page.url()}: ${m.text()}`); }); // 4xx = záměrně odmítnuté vstupy
    page.on('dialog', async d => {
      if (d.type() === 'alert') dialogs.push(`[${label}] ALERT on ${page.url()}: ${d.message()}`);
      await d.accept();
    });
  };
  const mkCtx = async label => {
    const ctx = await browser.newContext({ locale: 'cs-CZ', timezoneId: 'Europe/Prague' });
    await ctx.route(/tile\.openstreetmap\.org/, r => r.abort());
    ctx.on('page', p => watch(p, label));
    return ctx;
  };
  const noInjectedImg = async (page, where) => {
    await page.waitForTimeout(250);
    const n = await page.evaluate(() => [...document.querySelectorAll('img')].filter(i => i.getAttribute('src') === 'x' || i.hasAttribute('onerror')).length);
    check(`no injected <img onerror> in ${where}`, n === 0, `${n} injected`);
  };
  // čeká na splnění podmínky; vrací true/false místo výjimky (selhání se pak zapíše jako FAIL)
  const until = async (page, fn, arg, timeout = 6000) => { try { await page.waitForFunction(fn, arg, { timeout }); return true; } catch { return false; } };
  const toastHas = (page, text, timeout) => until(page, t => [...document.querySelectorAll('#toast div')].some(d => d.textContent.includes(t)), text, timeout);
  const login = async (page, email, pw) => {
    await page.goto(BASE + '/prihlaseni.html');
    await page.fill('#email', email); await page.fill('#password', pw);
    await Promise.all([page.waitForURL(/\/(admin|tiskar)\//), page.click('#f button[type=submit], #f button')]);
  };
  const apiGet = async (page, p) => (await page.request.get(BASE + p)).json();
  const closeDlg = async page => { if (await page.$('#dlg[open]')) await page.click('#dlg[open] [data-close]'); };
  const tab = async (page, t) => { await closeDlg(page); await page.click(`#nav button[data-tab=${t}]`); await until(page, t => location.hash === '#' + t, t); };

  const actx = await mkCtx('admin');
  const page = await actx.newPage();
  await login(page, ADMIN.email, ADMIN.password);
  await page.waitForSelector('.stat');

  // --- dashboard
  const dApi = await apiGet(page, '/api/admin/dashboard');
  const dashText = await page.textContent('#content');
  check('UI dashboard: open/pending counts from API', dashText.includes(`${dApi.orders_pending_payment} čeká na platbu`) && dashText.includes(String(dApi.orders_open)));
  check('UI dashboard: default rate 10 %', dashText.includes(`výchozí sazba ${DEFAULT_PCT} %`), dashText.slice(0, 200));
  check('UI dashboard: v2 KPI groups (K vyřízení, Vypořádání s tiskárnami)', dashText.includes('K vyřízení') && dashText.includes('Vypořádání s tiskárnami') && dashText.includes('otevřených reklamací'));
  const nbDisp = await page.$eval('[data-nb="disputes"]', e => ({ text: e.textContent, hidden: e.classList.contains('hidden') }));
  check('UI nav badge shows open disputes count', dApi.open_disputes > 0 ? (!nbDisp.hidden && nbDisp.text === String(dApi.open_disputes)) : nbDisp.hidden, { nbDisp, api: dApi.open_disputes });
  await page.click('.stat[data-go="disputes"]');
  check('UI dashboard KPI card navigates to disputes (open)', await until(page, () => location.hash === '#disputes' && !!document.querySelector('.seg button[data-st="open"].active')));

  // --- orders: search, filter (wait for the filtered result), detail
  await tab(page, 'orders');
  await page.waitForSelector('#list table');
  await noInjectedImg(page, 'admin orders list');
  await page.fill('#q', O1.code);
  check('UI order search narrows to 1 row', await until(page, c => { const r = document.querySelectorAll('tr[data-code]'); return r.length === 1 && r[0].dataset.code === c; }, O1.code));
  await page.fill('#q', '');
  const cancelledApi = (await apiGet(page, '/api/admin/orders?status=cancelled')).length;
  const lblCancelled = META.status_labels.cancelled;
  await page.selectOption('#st', 'cancelled');
  const filtered = await until(page, ([lbl, n]) => {
    const rows = [...document.querySelectorAll('tr[data-code]')];
    return rows.length === n && rows.every(tr => (tr.querySelector('td:nth-child(3) .badge') || {}).textContent === lbl);
  }, [lblCancelled, cancelledApi]);
  const badgeTexts = await page.$$eval('tr[data-code] td:nth-child(3) .badge', bs => bs.map(b => b.textContent));
  check('UI status filter shows exactly the cancelled orders', filtered, { rows: badgeTexts.length, api: cancelledApi, sample: [...new Set(badgeTexts)].slice(0, 5) });
  await page.selectOption('#st', '');
  await page.fill('#q', O11.code);
  await until(page, c => document.querySelectorAll('tr[data-code]').length === 1 && document.querySelector('tr[data-code]').dataset.code === c, O11.code);
  check('UI order list shows dispute badge (reklamace uznána)', await until(page, () => /reklamace uznána/.test(document.querySelector('tr[data-code] td:first-child').textContent)));
  await page.fill('#q', O1.code);
  await until(page, c => document.querySelectorAll('tr[data-code]').length === 1 && document.querySelector('tr[data-code]').dataset.code === c, O1.code);
  await page.click(`tr[data-code="${O1.code}"]`);
  await page.waitForSelector('#dlg[open] #of');
  await noInjectedImg(page, 'admin order detail (name, note, messages, file name, audit)');
  eq('UI order detail name input holds raw payload text', await page.inputValue('#o_name'), XSS);
  const href = await page.getAttribute('#dlg a.btn[href*="objednavka.html"]', 'href');
  check('UI "Zákaznický pohled" link has code + token', href && href.includes(O1.code) && /t=[0-9a-f]{16,}/.test(href), href);
  check('UI paid order: price and commission read-only', await page.$eval('#o_total', e => e.readOnly) && await page.$eval('#o_pct', e => e.readOnly));
  check('UI paid order: explains price is locked after payment', /jen u nezaplacené objednávky/.test(await page.textContent('#of')));
  await page.fill('#o_phone', '+420 700 700 700');
  await page.click('#of button.primary');
  check('UI save shows toast "Uloženo."', await toastHas(page, 'Uloženo'));
  eq('UI edit persisted (phone)', (await apiGet(page, '/api/admin/orders/' + O1.code)).contact_phone, '+420 700 700 700');
  const [custPage] = await Promise.all([actx.waitForEvent('page'), page.click('#dlg a.btn[href*="objednavka.html"]')]);
  await custPage.waitForLoadState('networkidle');
  check('customer view opens order', (await custPage.textContent('body')).includes(O1.code));
  await noInjectedImg(custPage, 'customer order page (note, messages)');
  await custPage.close();
  await closeDlg(page);
  // pending order: price editable
  await page.fill('#q', O3.code);
  await until(page, c => document.querySelectorAll('tr[data-code]').length === 1 && document.querySelector('tr[data-code]').dataset.code === c, O3.code);
  await page.click(`tr[data-code="${O3.code}"]`);
  await page.waitForSelector('#dlg[open] #o_total');
  check('UI pending order: price editable', !(await page.$eval('#o_total', e => e.readOnly)));
  const o3Before = await apiGet(page, '/api/admin/orders/' + O3.code);
  await page.fill('#o_total', '250');
  await page.click('#of button.primary');
  await toastHas(page, 'Uloženo');
  await until(page, c => true, null, 300);
  let o3Api = await apiGet(page, '/api/admin/orders/' + O3.code);
  check('UI pending order: price 250 saved, commission recomputed', o3Api.total === 250 && near(o3Api.commission_amount, r2(250 * o3Before.commission_pct / 100)), { total: o3Api.total, ca: o3Api.commission_amount });
  await page.waitForSelector('#dlg[open] #o_total');
  await page.fill('#o_total', '');
  await page.click('#of button.primary');
  await page.waitForTimeout(600);
  o3Api = await apiGet(page, '/api/admin/orders/' + O3.code);
  check('UI: clearing price field does not set order total to 0 Kč', o3Api.total === 250, { after: o3Api.total });
  await closeDlg(page);

  // --- disputes: resolve via UI (partial refund)
  await tab(page, 'disputes');
  await page.waitForSelector(`[data-res="${d13.id}"]`);
  await noInjectedImg(page, 'admin disputes list');
  await page.click(`[data-res="${d13.id}"]`);
  await page.waitForSelector('#dlg[open] #drf');
  const uiRefund = Math.min(1, r2(d13.total / 2));
  await page.fill('#d_refund', String(uiRefund));
  await page.fill('#d_res', 'UI: uznáno, část vrácena ' + RUN);
  await page.click('#drf button.primary');
  check('UI dispute resolve toast', await toastHas(page, 'Reklamace uznána'));
  const d13b = (await apiGet(page, '/api/admin/disputes')).find(d => d.id === d13.id);
  check('UI dispute resolved with partial refund (API)', d13b && d13b.status === 'resolved' && near(d13b.refund_amount, uiRefund) && near(d13b.refunded_amount, uiRefund), d13b);

  // --- commissions: issue & storno via UI, paid statement dialog
  await tab(page, 'commissions');
  await page.waitForSelector(`[data-inv="${PB.id}"]`);
  await noInjectedImg(page, 'commissions tab');
  check('UI commissions: threshold explained', (await page.textContent('#content')).includes('prahem'));
  await page.click(`[data-inv="${PB.id}"]`);
  check('UI issue statement toast', await toastHas(page, 'vystaveno'));
  const stPB = (await apiGet(page, '/api/admin/invoices')).find(i => i.printer_id === PB.id && i.period === month && i.status !== 'cancelled');
  check('UI-issued statement exists for PB', !!stPB && ['issued', 'settled'].includes(stPB.status), stPB);
  if (stPB) {
    await page.waitForSelector(`[data-storno="${stPB.id}"]`);
    await page.click(`[data-storno="${stPB.id}"]`);
    check('UI storno toast', await toastHas(page, 'stornováno'));
    eq('UI storno -> API cancelled', (await apiGet(page, '/api/admin/invoices')).find(i => i.id === stPB.id).status, 'cancelled');
  }
  await page.waitForSelector(`[data-show="${stA.id}"]`);
  await page.click(`[data-show="${stA.id}"] >> nth=0`);
  await page.waitForSelector('#dlg[open] table');
  const stText = await page.textContent('#dlg');
  check('UI statement dialog: number, entries, O1, status "uhrazeno"', stText.includes(stA.number) && stText.includes(O1.code) && stText.includes('uhrazeno') && stText.includes('Pohyby na kontě'));
  check('UI paid statement has no Paid/Storno buttons', !(await page.$('#dlg #iPaid')) && !(await page.$('#dlg #iStorno')));
  await noInjectedImg(page, 'statement dialog');
  await closeDlg(page);

  // --- ledger: manual entry via UI
  await tab(page, 'ledger');
  await page.waitForSelector(`tr[data-id="${PC.id}"]`);
  await page.click(`tr[data-id="${PC.id}"]`);
  await page.waitForSelector('#dlg[open] #lf');
  const balUi0 = (await apiGet(page, '/api/admin/ledger?printer_id=' + PC.id)).balance;
  await page.selectOption('#l_type', 'topup');
  await page.fill('#l_amt', '10');
  await page.click('#lf button.primary'); // bez poznámky – prohlížeč nesmí odeslat (povinné pole)
  await page.waitForTimeout(400);
  eq('UI ledger entry without note not saved', (await apiGet(page, '/api/admin/ledger?printer_id=' + PC.id)).balance, balUi0);
  await page.fill('#l_note', 'UI předplatné ' + RUN);
  await page.click('#lf button.primary');
  check('UI ledger entry toast', await toastHas(page, 'Zapsáno'));
  check('UI ledger topup +10 persisted', near((await apiGet(page, '/api/admin/ledger?printer_id=' + PC.id)).balance, balUi0 + 10));
  await noInjectedImg(page, 'ledger detail');
  await closeDlg(page);

  // --- boosts: cancel via UI
  await tab(page, 'boosts');
  await page.waitForSelector(`[data-cancel="${boostUi}"]`);
  await page.click(`[data-cancel="${boostUi}"]`);
  await page.waitForSelector('#dlg[open] #bf');
  check('UI boost cancel dialog pre-checks refund', await page.$eval('#b_refund', e => e.checked));
  await page.click('#bf button');
  check('UI boost cancel toast with refund', await toastHas(page, 'vráceno'));
  const bUi = (await apiGet(page, '/api/admin/boosts')).find(b => b.id === boostUi);
  check('UI boost cancelled + refund entry', bUi.status === 'cancelled' && (await apiGet(page, '/api/admin/ledger?printer_id=' + PC.id)).entries.some(e => e.type === 'boost_refund' && e.ref === 'boost-' + boostUi));

  // --- promotions: create + deactivate via UI
  await tab(page, 'promotions');
  await page.waitForSelector('#prf');
  const uiCode = ('UI' + RUN).toUpperCase().slice(0, 20);
  await page.fill('#pr_name', 'UI akce ' + XSS);
  await page.selectOption('#pr_kind', 'percent');
  await page.fill('#pr_value', '10');
  await page.fill('#pr_code', uiCode);
  await page.click('#prf button.primary');
  check('UI promotion create toast', await toastHas(page, 'Akce vytvořena'));
  const uiPromo = (await apiGet(page, '/api/admin/promotions')).find(p => p.code === uiCode);
  check('UI promotion persisted (platform, 10 %, active)', uiPromo && uiPromo.printer_id === null && uiPromo.kind === 'percent' && uiPromo.value === 10 && uiPromo.active === 1, uiPromo);
  await noInjectedImg(page, 'promotions tab');
  if (uiPromo) {
    await page.waitForSelector(`[data-toggle="${uiPromo.id}"]`);
    await page.click(`[data-toggle="${uiPromo.id}"]`);
    await toastHas(page, 'deaktivována');
    eq('UI promotion deactivated (API)', (await apiGet(page, '/api/admin/promotions')).find(p => p.id === uiPromo.id).active, 0);
  }

  // --- moderation
  await tab(page, 'moderation');
  await page.waitForSelector('[data-close-rep]');
  await noInjectedImg(page, 'moderation (reports, review comments)');
  check('UI moderation shows open report', (await page.textContent('#content')).includes('UI hlášení ' + RUN));

  // --- printers: detail, ARES without IČO, verify
  await tab(page, 'printers');
  await page.waitForSelector(`tr[data-id="${PC.id}"]`);
  await noInjectedImg(page, 'printers list');
  await page.click(`tr[data-id="${PC.id}"]`);
  await page.waitForSelector('#dlg[open] #pf');
  await noInjectedImg(page, 'admin printer detail');
  const pcDet = await apiGet(page, '/api/admin/printers/' + PC.id);
  if (!pcDet.ico) {
    await page.click('#aresBtn');
    check('UI ARES check without IČO shows error message', await until(page, () => { const a = document.querySelector('#aresOut .alert'); return a && /IČO/.test(a.textContent); }));
  }
  await page.fill('#v_note', 'UI ověření ' + RUN);
  await page.click('#vYes');
  check('UI verify toast', await toastHas(page, 'ověřena'));
  const pcDet2 = await apiGet(page, '/api/admin/printers/' + PC.id);
  check('UI verify persisted', pcDet2.verified === 1 && pcDet2.verification_note === 'UI ověření ' + RUN, pcDet2.verification_note);
  await closeDlg(page);

  // --- customers: detail + credit
  await tab(page, 'customers');
  await page.fill('#q', c1.email);
  await until(page, id => document.querySelectorAll('tr[data-id]').length === 1 && document.querySelector('tr[data-id]').dataset.id === String(id), c1.id);
  await page.click(`tr[data-id="${c1.id}"]`);
  await page.waitForSelector('#dlg[open] #crf');
  await noInjectedImg(page, 'admin customer detail');
  const cr0 = (await apiGet(page, '/api/admin/customers/' + c1.id)).credit;
  await page.fill('#cr_amt', '15');
  await page.fill('#cr_note', 'UI kompenzace ' + RUN);
  await page.click('#crf button.primary');
  check('UI credit toast', await toastHas(page, 'Kredit upraven'));
  check('UI credit +15 persisted', near((await apiGet(page, '/api/admin/customers/' + c1.id)).credit, cr0 + 15));
  await closeDlg(page);

  // --- broadcast
  await tab(page, 'broadcast');
  await page.waitForSelector('#bcf');
  await page.selectOption('#bc_city', PA.city);
  await page.fill('#bc_subject', 'UI sdělení ' + RUN);
  await page.fill('#bc_body', 'Text ' + XSS);
  await page.click('#bcf button.primary');
  check('UI broadcast result shown', await until(page, () => /Sdělení odesláno \d+/.test((document.querySelector('#bc_out') || {}).textContent || '')));
  check('UI broadcast e-mails in outbox', (await apiGet(page, '/api/admin/outbox')).some(m => m.subject === 'UI sdělení ' + RUN));

  // --- revenue
  await tab(page, 'revenue');
  await page.waitForSelector('#rlist table');
  await page.click('#grp button[data-g=printer]');
  check('UI revenue grouped by printer', await until(page, () => (document.querySelector('#rlist th') || {}).textContent === 'Tiskárna' && document.querySelectorAll('#rlist tr').length > 2));
  await noInjectedImg(page, 'revenue by printer');

  // --- settings + maintenance
  await tab(page, 'settings');
  await page.waitForSelector('#s_pct');
  check('UI settings shows v2 fields (threshold, credit limit, boost prices)', !!(await page.$('#s_thr')) && !!(await page.$('#s_climit')) && !!(await page.$('#s_btop')));
  await page.fill('#s_pct', '');
  await page.click('#sf button.primary');
  await page.waitForTimeout(500);
  eq('UI: saving settings with empty commission keeps 10 %', (await apiGet(page, '/api/admin/settings')).commission_pct, String(DEFAULT_PCT));
  await tab(page, 'settings');
  await page.waitForSelector('#runMaint');
  await page.click('#runMaint');
  check('UI maintenance run result shown', await until(page, () => /Plánovač doběhl/.test((document.querySelector('#maintOut') || {}).textContent || '')));

  // --- audit, users, outbox
  await tab(page, 'audit');
  await page.waitForSelector('#q');
  await page.fill('#q', 'admin.customer_credit');
  check('UI audit filter', await until(page, () => { const rows = [...document.querySelectorAll('#list tr')].slice(1); return rows.length > 0 && rows.every(r => r.textContent.includes('admin.customer_credit')); }));
  await noInjectedImg(page, 'audit tab');
  await tab(page, 'users');
  await page.waitForSelector('[data-toggle]');
  check('UI users list shows new admin', (await page.textContent('#content')).includes(qaEmail));
  await noInjectedImg(page, 'users tab');
  await tab(page, 'outbox');
  await page.waitForTimeout(400);
  await noInjectedImg(page, 'outbox tab');

  const p2 = await actx.newPage();
  await p2.goto(BASE + '/admin/#constructor');
  check('/admin/#constructor falls back to dashboard', await until(p2, () => !!document.querySelector('.stat')));
  await p2.close();

  // --- printer view: account & statements
  const pctx = await mkCtx('printer');
  const pp = await pctx.newPage();
  await login(pp, PA.email, PRINTER_PW);
  await pp.waitForSelector('#nav button[data-tab=account]');
  await pp.waitForTimeout(400);
  await noInjectedImg(pp, 'printer orders');
  await pp.click('#nav button[data-tab=account]');
  check('printer "Konto a vyúčtování" shows paid statement', await until(pp, n => { const c = document.querySelector('#content'); return c && c.textContent.includes('Konto a vyúčtování') && c.textContent.includes(n); }, stA.number));
  await noInjectedImg(pp, 'printer account');

  // --- public pages
  const uctx = await mkCtx('public');
  const up = await uctx.newPage();
  for (const path of ['/', '/katalog.html', `/tiskarna.html?id=${PC.id}`, `/objednavka.html?kod=${O4.code}&t=${O4.t}`, `/objednavka.html?kod=${O5.code}&t=${O5.t}`, `/objednavka.html?kod=${O11.code}&t=${O11.t}`]) {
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
