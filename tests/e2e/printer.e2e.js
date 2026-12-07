#!/usr/bin/env node
'use strict';
/*
 * E2E test – strana TISKÁRNY (registrace, profil, provozovny, ceník, zveřejnění, zpracování objednávek).
 *
 * Spuštění (server musí běžet nad seedovanými demo daty):
 *   DATA_DIR=/tmp/qa-printer node --no-warnings src/seed.js --reset
 *   PORT=3102 DATA_DIR=/tmp/qa-printer MAIL_LOG=0 node --no-warnings server.js &
 *   BASE_URL=http://localhost:3102 NODE_PATH=$(npm root -g) node tests/e2e/printer.e2e.js
 *
 * Volby: HEADLESS=0 (viditelný prohlížeč), VERBOSE=1.
 * Skript je opakovatelně spustitelný nad stejnou DB (náhodné IČO/e-maily). Nastavení demo tiskáren nemění
 * (vyjma nových objednávek u tiskarna1).
 * Ukončí se kódem 1, pokud selže jakákoli kontrola (FAIL). WARN = UX/návrhová poznámka, na exit code nemá vliv.
 */
const path = require('node:path');
const { execSync } = require('node:child_process');

function load(mod) {
  try { return require(mod); } catch {
    const root = execSync('npm root -g').toString().trim();
    return require(path.join(root, mod));
  }
}
const { chromium } = load('playwright');
const { PDFDocument, StandardFonts } = require(require.resolve('pdf-lib', { paths: [path.join(__dirname, '../..')] }));

const BASE = (process.env.BASE_URL || 'http://localhost:3102').replace(/\/$/, '');
const VERBOSE = process.env.VERBOSE === '1';
const RUN = Date.now().toString(36);

// ---------------------------------------------------------------- výsledky
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, status: ok ? 'PASS' : 'FAIL', detail });
  if (!ok || VERBOSE) console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail && !ok ? ' — ' + detail : ''}`);
  return ok;
}
function warn(name, detail = '') { results.push({ name, status: 'WARN', detail }); console.log(`  WARN ${name}${detail ? ' — ' + detail : ''}`); }
async function section(name, fn) {
  console.log(`\n== ${name}`);
  try { await fn(); } catch (e) { check(`${name}: neočekávaná výjimka`, false, (e && e.stack || String(e)).split('\n').slice(0, 3).join(' | ')); }
}

// ---------------------------------------------------------------- HTTP klient (cookie jar)
class Client {
  constructor() { this.cookie = ''; }
  async req(method, url, body, { raw = false } = {}) {
    const headers = { cookie: this.cookie };
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const r = await fetch(BASE + url, { method, headers, body: payload });
    const sc = r.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    if (raw) return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) };
    const text = await r.text();
    let data = text; try { data = JSON.parse(text); } catch { /* text */ }
    return { status: r.status, data };
  }
  get(u) { return this.req('GET', u); }
  post(u, b = {}) { return this.req('POST', u, b); }
  put(u, b = {}) { return this.req('PUT', u, b); }
  // pozn.: posíláme content-type JSON – CSRF middleware jinak DELETE odmítne (415); UI to nedělá, viz test „UI smazání“
  del(u) { return this.req('DELETE', u, {}); }
  async login(email, password) { const r = await this.post('/api/auth/login', { email, password }); if (r.status !== 200) throw new Error('login ' + email + ': ' + JSON.stringify(r.data)); return this; }
}

// ---------------------------------------------------------------- pomocné
function randomIco() {
  for (;;) {
    const d = Array.from({ length: 7 }, () => Math.floor(Math.random() * 10));
    const sum = d.reduce((s, x, i) => s + x * (8 - i), 0);
    const ico = d.join('') + String((11 - (sum % 11)) % 10);
    if (ico !== '00000000') return ico;
  }
}
async function makePdf(pages = 2) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage([595, 842]).drawText(`QA printer e2e ${RUN} page ${i + 1}`, { x: 50, y: 780, size: 14, font });
  return Buffer.from(await doc.save());
}
async function upload(pages = 2) {
  const fd = new FormData();
  fd.append('files', new Blob([await makePdf(pages)], { type: 'application/pdf' }), `qa-${RUN}.pdf`);
  const r = await new Client().req('POST', '/api/uploads', fd);
  if (r.status !== 200 || !r.data[0] || !r.data[0].ok) throw new Error('upload failed ' + JSON.stringify(r.data));
  return r.data[0].key;
}
/** Vytvoří objednávku u dané tiskárny (přes /api/offers najde provozovnu). Vrací {code, token, location_id, total}. */
async function createOrder(printerId, { method = 'card', pay = method === 'card', note, spec = {}, locationId } = {}) {
  const key = await upload(2);
  const c = new Client();
  const s = { files: [key], copies: 1, color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, binding: 'none', express: false, ...spec };
  const off = await c.post('/api/offers', s);
  const offer = off.data.offers && off.data.offers.find(o => o.printer_id === printerId && (!locationId || o.location_id === locationId));
  if (!offer) throw new Error(`žádná nabídka tiskárny ${printerId}: ` + JSON.stringify(off.data).slice(0, 300));
  const r = await c.post('/api/orders', { ...s, location_id: offer.location_id, email: `zakaznik.${RUN}@example.com`, phone: '+420 777 123 456',
    name: 'QA Zákazník', consent: true, payment_method: method, note });
  if (r.status !== 200) throw new Error('order create ' + JSON.stringify(r.data));
  if (pay) {
    const p = await c.post(`/api/orders/${r.data.code}/pay-card`, { t: r.data.token, card_number: '4111 1111 1111 1111' });
    if (p.status !== 200) throw new Error('pay-card ' + JSON.stringify(p.data));
  }
  return { code: r.data.code, token: r.data.token, location_id: offer.location_id, total: offer.total };
}
const custGet = o => new Client().get(`/api/orders/${o.code}?t=${o.token}`);

// ---------------------------------------------------------------- prohlížeč
let browser;
const pageErrors = [];
async function newPage() {
  const ctx = await browser.newContext({ locale: 'cs-CZ', viewport: { width: 1280, height: 900 } });
  await ctx.route(/ares\.gov\.cz|openstreetmap\.org|nominatim/, r => r.abort());
  const page = await ctx.newPage();
  page.on('pageerror', e => pageErrors.push(`[pageerror] ${page.url()} ${e.message}`));
  page.on('console', m => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (/Failed to load resource/.test(t)) return; // zablokované dlaždice / očekávané 4xx z negativních testů
    pageErrors.push(`[console] ${page.url()} ${t}`);
  });
  // dialogy confirm/prompt – odpovědi z fronty, jinak potvrdit
  page._dialogAnswers = [];
  page.on('dialog', d => {
    const a = page._dialogAnswers.shift();
    if (a === false) return d.dismiss();
    return d.type() === 'prompt' ? d.accept(a == null ? '' : String(a)) : d.accept();
  });
  return page;
}
async function lastToast(page, { err } = {}) {
  const sel = err ? '#toast div.err' : '#toast div';
  try { await page.waitForSelector(sel, { timeout: 4000 }); } catch { return null; }
  const all = await page.$$eval(sel, els => els.map(e => e.textContent));
  return all[all.length - 1];
}
async function clearToasts(page) { await page.evaluate(() => { const t = document.getElementById('toast'); if (t) t.innerHTML = ''; }); }
/** Je poslední toast skutečně vidět (není překrytý modálním <dialog> v top-layer)? */
async function toastVisibleOnTop(page) {
  return page.evaluate(() => {
    const els = document.querySelectorAll('#toast div'); const el = els[els.length - 1];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === el || el.contains(hit));
  });
}
async function loginUi(page, email, password) {
  await page.goto(BASE + '/prihlaseni.html');
  await page.fill('input[type=email], #email', email);
  await page.fill('input[type=password], #password', password);
  await Promise.all([page.waitForURL(/\/tiskar\//, { timeout: 8000 }), page.click('form button[type=submit], form button')]);
  await page.waitForSelector('#content *');
}
async function tab(page, name) {
  await page.click(`#nav button[data-tab="${name}"]`);
  await page.waitForTimeout(300);
}
async function orderRow(page, code) { return page.$(`tr[data-code="${code}"]`); }
async function openOrderUi(page, code, scope = 'active') {
  await tab(page, 'orders');
  await page.click(`[data-scope="${scope}"]`);
  await page.waitForSelector(`tr[data-code="${code}"]`, { timeout: 5000 });
  await page.click(`tr[data-code="${code}"]`);
  await page.waitForSelector('#dlg[open] .dlg-body');
}
async function dlgStatus(page) { return page.$eval('#dlg .dlg-body .badge', e => e.textContent); }
async function act(page, action, dialogAnswer) {
  if (dialogAnswer !== undefined) page._dialogAnswers.push(dialogAnswer);
  const before = await page.$eval('#dlg .dlg-body', e => e.innerHTML);
  await page.click(`#dlg [data-act="${action}"]`);
  await page.waitForFunction(b => { const d = document.querySelector('#dlg .dlg-body'); return d && d.innerHTML !== b; }, before, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(200);
}

// ================================================================ TESTY
const NEW = { ico: randomIco(), email: `qa.tiskarna.${RUN}@example.com`, password: 'Heslo-QA-1', name: `QA Tisk ${RUN} s.r.o.`, brand: `QA Copy ${RUN}` };
const ACC = { cz: '19-2000145399/0800', iban: 'CZ6508000000192000145399' };

async function testRegistration() {
  const page = await newPage();
  await page.goto(BASE + '/registrace.html');

  // neplatné IČO
  await page.fill('#ico', '12345678');
  await page.click('#aresBtn');
  await page.waitForSelector('#aresOut .alert');
  check('registrace: neplatné IČO → chyba', /formát|kontrolní/.test(await page.textContent('#aresOut .alert.err').catch(() => '')));
  check('registrace: neplatné IČO → formulář skrytý', await page.$eval('#regForm', f => f.classList.contains('hidden')));

  // ARES nedostupné → ruční vyplnění
  await page.fill('#ico', NEW.ico);
  await page.press('#ico', 'Enter');
  await page.waitForSelector('#aresOut .alert.warn, #aresOut .alert.ok', { timeout: 10000 });
  check('registrace: ARES nedostupné → varování a ruční vyplnění', !!(await page.$('#aresOut .alert.warn')) && !(await page.$eval('#regForm', f => f.classList.contains('hidden'))));
  check('registrace: název firmy je editovatelný při nedostupném ARES', !(await page.$eval('#name', i => i.readOnly)));

  await page.fill('#name', NEW.name);
  await page.fill('#brand', NEW.brand);
  await page.fill('#legal_address', 'Testovací 1, 110 00 Praha');
  await page.fill('#contact_name', 'QA Tester');
  await page.fill('#phone', '+420 600 111 222');
  await page.fill('#email', NEW.email);

  // krátké heslo – HTML5 validace (minlength) zablokuje odeslání
  await page.fill('#password', 'kratke');
  await page.check('#consent');
  await page.click('#regForm button');
  await page.waitForTimeout(400);
  check('registrace: krátké heslo zablokováno (zůstává na stránce)', page.url().includes('/registrace'));
  check('registrace: krátké heslo – pole je nevalidní', await page.$eval('#password', i => !i.checkValidity()));
  const apiShort = await new Client().post('/api/auth/register-printer', { ico: NEW.ico, name: 'x', email: 'x' + NEW.email, password: 'short', consent: true });
  check('API registrace: krátké heslo → 400', apiShort.status === 400, JSON.stringify(apiShort.data));

  // chybějící souhlas
  await page.fill('#password', NEW.password);
  await page.uncheck('#consent');
  await clearToasts(page);
  await page.click('#regForm button');
  check('registrace: bez souhlasu → chyba', /souhlasit/.test(await lastToast(page, { err: true }) || ''));

  // duplicitní e-mail (i jinou velikostí písmen)
  await page.check('#consent');
  await page.fill('#email', 'TISKARNA1@demo.cmyk.cz');
  await clearToasts(page);
  await page.click('#regForm button');
  check('registrace: duplicitní e-mail (jiná velikost písmen) → chyba', /již existuje/.test(await lastToast(page, { err: true }) || ''));

  // úspěch
  await page.fill('#email', NEW.email);
  await Promise.all([page.waitForURL(/\/tiskar\/\?vitejte=1/, { timeout: 10000 }).catch(() => {}), page.click('#regForm button')]);
  check('registrace: úspěch → /tiskar/?vitejte=1', /\/tiskar\/\?vitejte=1/.test(page.url()), page.url());
  await page.waitForSelector('#banner .alert');
  const banner = await page.textContent('#banner');
  check('po registraci: uvítací hláška', /Vítejte/.test(banner));
  check('po registraci: otevřen Profil firmy', await page.$eval('#nav button[data-tab=profile]', b => b.classList.contains('active')));
  check('po registraci: banner vypisuje chybějící položky', /bankovní účet/.test(banner) && /provozovna/.test(banner) && /ceníku/.test(banner), banner);
  check('po registraci: tlačítko Zveřejnit je neaktivní', await page.$eval('#pub', b => b.disabled));
  check('po registraci: info o neověřeném IČO', /nebylo ověřeno v ARES/.test(banner));

  // duplicitní IČO (API – formulář je stejný)
  const dupIco = await new Client().post('/api/auth/register-printer', { ico: NEW.ico, name: 'Dup', email: 'dup.' + NEW.email, password: 'Heslo1234', consent: true });
  check('API registrace: duplicitní IČO → 409', dupIco.status === 409, JSON.stringify(dupIco.data));
  const badIco = await new Client().post('/api/auth/register-printer', { ico: '12345678', name: 'X', email: 'bad.' + NEW.email, password: 'Heslo1234', consent: true });
  check('API registrace: neplatné IČO → 400', badIco.status === 400);
  const noConsent = await new Client().post('/api/auth/register-printer', { ico: randomIco(), name: 'X', email: 'nc.' + NEW.email, password: 'Heslo1234' });
  check('API registrace: bez souhlasu → 400', noConsent.status === 400);
  const prof = await new Client().login(NEW.email, NEW.password).then(c => c.get('/api/printer/profile'));
  check('nová tiskárna: stav draft, ares_verified=0', prof.data.status === 'draft' && prof.data.ares_verified === 0, JSON.stringify([prof.data.status, prof.data.ares_verified]));
  NEW.id = prof.data.id;
  return page;
}

async function testProfile(page) {
  await tab(page, 'profile');
  await page.waitForSelector('#pf');
  // neplatný účet (checksum)
  await page.fill('#bank_account', '19-2000145398/0800');
  await clearToasts(page);
  await page.click('#pf button');
  check('profil: účet s chybným kontrolním součtem → chyba', /není platné/.test(await lastToast(page, { err: true }) || ''));
  // platný účet → IBAN
  await page.fill('#bank_account', ACC.cz);
  await page.fill('#phone', '+420 600 999 888');
  await page.fill('#web', 'https://qa.example.com');
  await page.fill('#description', 'Popis <b>QA</b> – tisk & vazba');
  await clearToasts(page);
  await page.click('#pf button');
  check('profil: uložení OK', /uložen/.test(await lastToast(page) || ''));
  await page.waitForTimeout(400);
  const iban = await page.$eval('#pf input[readonly]:not([id])', i => i.value).catch(() => '');
  check('profil: IBAN vypočten ' + ACC.iban, iban === ACC.iban, iban);
  check('profil: kontaktní údaje uloženy', (await page.inputValue('#phone')) === '+420 600 999 888' && (await page.inputValue('#web')) === 'https://qa.example.com'
    && (await page.inputValue('#description')) === 'Popis <b>QA</b> – tisk & vazba');
  // IBAN jako vstup (s mezerami)
  await page.fill('#bank_account', 'CZ65 0800 0000 1920 0014 5399');
  await page.click('#pf button'); await page.waitForTimeout(500);
  check('profil: IBAN s mezerami přijat', (await page.$eval('#pf input[readonly]:not([id])', i => i.value)) === ACC.iban);
  // neplatný IBAN
  await page.fill('#bank_account', 'CZ6508000000192000145398');
  await clearToasts(page);
  await page.click('#pf button');
  check('profil: IBAN se špatným kontrolním součtem → chyba', /není platné/.test(await lastToast(page, { err: true }) || ''));
  await page.fill('#bank_account', ACC.cz); await page.click('#pf button'); await page.waitForTimeout(400);
  // neplatný e-mail
  await page.fill('#email', 'neplatny@');
  await clearToasts(page);
  await page.click('#pf button');
  await page.waitForTimeout(300);
  const emailBlocked = page.url().includes('/tiskar/') && (await page.$eval('#email', i => !i.checkValidity()) || /Neplatný e-mail/.test(await lastToast(page, { err: true }) || ''));
  check('profil: neplatný e-mail odmítnut', emailBlocked);
  await page.fill('#email', NEW.email);
  await page.click('#pf button'); await page.waitForTimeout(400);

  const c = await new Client().login(NEW.email, NEW.password);
  const foreign = await c.put('/api/printer/profile', { bank_account: 'DE89370400440532013000' });
  if (foreign.status === 200) warn('profil: přijat zahraniční IBAN (DE…) – QR platba (SPAYD, CZK) a převody mohou selhat', foreign.data.iban);
  await c.put('/api/printer/profile', { bank_account: ACC.cz });
  const neg = await c.put('/api/printer/profile', { express_hours: '' });
  if (neg.data.express_hours === 1) warn('profil: prázdné „Expres – doba vyhotovení“ se uloží jako 1 h (Number("") = 0 → clamp na min.)');

  // změna hesla
  await page.fill('#old_password', 'spatne-heslo');
  await page.fill('#new_password', 'NoveHeslo-QA-2');
  await clearToasts(page);
  await page.click('#pwf button');
  check('heslo: špatné současné heslo → chyba', /nesouhlasí/.test(await lastToast(page, { err: true }) || ''));
  await page.fill('#old_password', NEW.password);
  await page.fill('#new_password', 'kratke');
  await clearToasts(page);
  await page.click('#pwf button');
  check('heslo: krátké nové heslo → chyba', /8 znaků/.test(await lastToast(page, { err: true }) || ''));
  await page.fill('#old_password', NEW.password);
  await page.fill('#new_password', 'NoveHeslo-QA-2');
  await clearToasts(page);
  await page.click('#pwf button');
  check('heslo: změna OK', /změněno/.test(await lastToast(page) || ''));
  const oldLogin = await new Client().post('/api/auth/login', { email: NEW.email, password: NEW.password });
  const newLogin = await new Client().post('/api/auth/login', { email: NEW.email, password: 'NoveHeslo-QA-2' });
  check('heslo: staré heslo už neplatí, nové ano', oldLogin.status === 401 && newLogin.status === 200);
  NEW.password = 'NoveHeslo-QA-2';
}

async function fillLocation(page, { name, street, city, zip, hours = {} }) {
  if (name != null) await page.fill('#l_name', name);
  if (street != null) await page.fill('#l_street', street);
  if (city != null) await page.fill('#l_city', city);
  if (zip != null) await page.fill('#l_zip', zip);
  for (const [d, v] of Object.entries(hours)) await page.fill(`#dlg [data-day="${d}"]`, v);
}

async function testLocations(page) {
  const c = await new Client().login(NEW.email, NEW.password);
  await tab(page, 'locations');
  await page.click('#addLoc');
  await page.waitForSelector('#dlg[open] #lf');
  await fillLocation(page, { name: 'QA Pobočka A', street: 'Vodičkova 1', city: 'Praha', zip: '110 00', hours: { 1: '8-17' } });
  await clearToasts(page);
  await page.click('#lf button.primary');
  const errHours = await lastToast(page, { err: true });
  check('provozovna: neplatný formát otevírací doby „8-17“ → chyba', /nemá formát/.test(errHours || ''), errHours);
  const onTop = await toastVisibleOnTop(page);
  check('provozovna: chybová hláška je vidět nad modálním dialogem', onTop === true, 'toast je pod top-layer <dialog> (překrytý)');
  await page.fill('#dlg [data-day="1"]', '8:00 - 17:30');
  await page.fill('#dlg [data-day="6"]', '09:00-12:00');

  // klik do středu mapy (výchozí pohled 49.8, 15.5)
  // Pozn.: po neúspěšném uložení je tělo dialogu odscrollované; první klik do mapy pak mapu fokusuje a dialog
  // poskočí → marker se umístí jinam, než uživatel klikl. Proto mapu nejdřív zaostříme a posuneme do pohledu.
  await page.$eval('#lmap', e => { e.focus(); e.scrollIntoView({ block: 'center' }); });
  await page.waitForTimeout(200);
  const box = await page.$eval('#lmap', e => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height }; });
  await page.click('#lmap', { position: { x: box.w / 2, y: box.h / 2 } });
  const inCoords = await page.textContent('#coords');
  check('provozovna: klik do mapy nastaví souřadnice ≈ 49.8, 15.5', (() => { const [a, b] = inCoords.split(',').map(Number); return Math.abs(a - 49.8) < 0.3 && Math.abs(b - 15.5) < 0.3; })(), inCoords);
  // klik mimo ČR (odzoomovat a kliknout k levému okraji)
  await page.click('#dlg .leaflet-control-zoom-out'); await page.waitForTimeout(400);
  await page.click('#dlg .leaflet-control-zoom-out'); await page.waitForTimeout(400);
  await page.click('#lmap', { position: { x: 15, y: box.h / 2 + 60 } });
  const outCoords = await page.textContent('#coords');
  await clearToasts(page);
  await page.click('#lf button.primary');
  check('provozovna: poloha mimo ČR (klik do mapy) → chyba', /území ČR/.test(await lastToast(page, { err: true }) || ''), outCoords);
  // zpět dovnitř
  await page.click('#dlg .leaflet-control-zoom-in'); await page.waitForTimeout(400);
  await page.click('#dlg .leaflet-control-zoom-in'); await page.waitForTimeout(400);
  await page.click('#lmap', { position: { x: box.w / 2 + 30, y: box.h / 2 + 30 } });
  const finalCoords = await page.textContent('#coords');
  const [la, ln] = finalCoords.split(',').map(Number);
  check('provozovna: nová poloha v ČR', la > 48.5 && la < 51 && ln > 12.5 && ln < 18.8, finalCoords);
  await clearToasts(page);
  await page.click('#lf button.primary');
  await page.waitForSelector('#dlg:not([open])', { state: 'attached', timeout: 4000 }).catch(() => {});
  const savedToast = await lastToast(page);
  check('provozovna: uložení OK', /uložena/.test(savedToast || ''), savedToast);
  let list = (await c.get('/api/printer/locations')).data;
  const A = list.find(l => l.name === 'QA Pobočka A');
  check('provozovna: uložená poloha a otevírací doba (normalizace mezer)', A && A.lat === la && A.lng === ln && JSON.parse(A.hours_json)[1] === '8:00-17:30', JSON.stringify(A));
  NEW.locA = A && A.id;

  // druhá provozovna bez polohy → badge „chybí poloha“
  await page.click('#addLoc');
  await page.waitForSelector('#dlg[open] #lf');
  await fillLocation(page, { name: 'QA Pobočka B', street: 'Masarykova 2', city: 'Brno' });
  await page.click('#lf button.primary');
  await page.waitForSelector('#dlg:not([open])', { state: 'attached', timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(300);
  check('provozovna bez polohy: badge „chybí poloha“', /chybí poloha/.test(await page.textContent('#content')));
  list = (await c.get('/api/printer/locations')).data;
  const B = list.find(l => l.name === 'QA Pobočka B');
  NEW.locB = B && B.id;

  // úprava B: přidat polohu (Brno) přes API-equivalentní UI – klik do mapy
  await page.click(`[data-edit="${B.id}"]`);
  await page.waitForSelector('#dlg[open] #lf');
  check('úprava provozovny: předvyplněný název', (await page.inputValue('#l_name')) === 'QA Pobočka B');
  await page.fill('#l_name', 'QA Pobočka B (upraveno)');
  await page.fill('#dlg [data-day="5"]', '10:00-14:00');
  const box2 = await page.$eval('#lmap', e => { const r = e.getBoundingClientRect(); return { w: r.width, h: r.height }; });
  await page.click('#lmap', { position: { x: box2.w / 2 + 40, y: box2.h / 2 + 20 } });
  await page.click('#lf button.primary');
  await page.waitForSelector('#dlg:not([open])', { state: 'attached', timeout: 4000 }).catch(() => {});
  const B2 = (await c.get('/api/printer/locations')).data.find(l => l.id === B.id);
  check('úprava provozovny: název, otevírací doba a poloha uloženy', B2.name === 'QA Pobočka B (upraveno)' && JSON.parse(B2.hours_json)[5] === '10:00-14:00' && B2.lat != null, JSON.stringify(B2));

  // smazání provozovny bez objednávek
  const tmp = await c.post('/api/printer/locations', { name: 'QA Dočasná', street: 'X 1', city: 'Praha', lat: 50.08, lng: 14.42, hours: {} });
  await tab(page, 'locations');
  page._dialogAnswers.push(true);
  await clearToasts(page);
  await page.click(`[data-del="${tmp.data.id}"]`);
  const delToast = await lastToast(page);
  check('UI smazání provozovny bez objednávek → „Smazáno“', /Smazáno/.test(delToast || ''), delToast);
  check('UI smazání: provozovna zmizela z API', !(await c.get('/api/printer/locations')).data.some(l => l.id === tmp.data.id));
  const rawDel = await fetch(`${BASE}/api/printer/locations/${tmp.data.id}`, { method: 'DELETE', headers: { cookie: c.cookie } });
  check('API DELETE bez těla (jak jej posílá frontend api()) nesmí skončit 415', rawDel.status !== 415, String(rawDel.status));
  await c.del('/api/printer/locations/' + tmp.data.id); // úklid, pokud UI selhalo
  check('API smazání provozovny bez objednávek → zmizí', !(await c.get('/api/printer/locations')).data.some(l => l.id === tmp.data.id));

  // validace přes API
  const base = { name: 'QA V', street: 'Y 1', city: 'Praha', lat: 50.08, lng: 14.42 };
  const bad = async (label, body, re = /formát|ČR/) => {
    const r = await c.post('/api/printer/locations', { ...base, ...body });
    if (r.status === 200) await c.del('/api/printer/locations/' + r.data.id);
    return check(label, r.status === 400 && re.test(r.data.error || ''), `${r.status} ${JSON.stringify(r.data)}`);
  };
  await bad('API provozovna: otevírací doba „25:99-08:00“ (neexistující čas) → 400', { hours: { 1: '25:99-08:00' } });
  await bad('API provozovna: otevírací doba „17:00-08:00“ (zavření před otevřením) → 400', { hours: { 1: '17:00-08:00' } });
  await bad('API provozovna: otevírací doba s pomlčkou „–“ → 400', { hours: { 1: '8:00–17:00' } });
  // Známé omezení dema: kontrola „v ČR“ je obdélník souřadnic; v produkci geokódování přes RÚIAN (docs/architektura.md)
  for (const [label, lat, lng] of [['Vídeň', 48.21, 16.37], ['Drážďany', 51.05, 13.74]]) {
    const r = await c.post('/api/printer/locations', { ...base, lat, lng });
    if (r.status === 200) { await c.del('/api/printer/locations/' + r.data.id); warn(`provozovna: ${label} přijata (obdélníková kontrola ČR – známé omezení)`); }
  }
  await bad('API provozovna: Berlín (52.5, 13.4) – mimo ČR → 400', { lat: 52.5, lng: 13.4 });
  await bad('API provozovna: jen lat bez lng → 400', { lat: 50.08, lng: null }, /.+/);
  await bad('API provozovna: chybí název → 400', { name: '' }, /Vyplňte/);
  await bad('API provozovna: neplatný e-mail → 400', { email: 'x@' }, /e-mail/);
  const other = await c.put('/api/printer/locations/1', base);
  check('API provozovna: úprava cizí provozovny → 404', other.status === 404);
  const otherDel = await c.del('/api/printer/locations/1');
  check('API provozovna: smazání cizí provozovny → 404', otherDel.status === 404);
}

async function testPrices(page) {
  const c = await new Client().login(NEW.email, NEW.password);
  await tab(page, 'prices');
  await page.waitForSelector('#prf');
  check('ceník: výchozí řádek A4 80 g', !!(await page.$('tr[data-row="A4|80"]')));
  await page.fill('tr[data-row="A4|80"] [data-col="bw_simplex"]', '1,50');
  await page.fill('tr[data-row="A4|80"] [data-col="bw_duplex"]', '2,4');
  await page.fill('tr[data-row="A4|80"] [data-col="color_simplex"]', '7');
  // duplicitní řádek
  await page.selectOption('#newSize', 'A4'); await page.selectOption('#newWeight', '80');
  await clearToasts(page);
  await page.click('#addRow');
  check('ceník: duplicitní řádek A4 80 → hláška', /už v ceníku/.test(await lastToast(page, { err: true }) || ''));
  await page.selectOption('#newSize', 'A3'); await page.selectOption('#newWeight', '120');
  await page.click('#addRow');
  check('ceník: přidán řádek A3 120', !!(await page.$('tr[data-row="A3|120"]')));
  await page.fill('tr[data-row="A3|120"] [data-col="color_duplex"]', 'abc');
  await page.fill('#ring', '25,5');
  await page.fill('#min_order', '30');
  await page.check('#express_enabled');
  await page.fill('#express_hours', '3');
  await page.fill('#express_surcharge_pct', '40');
  await clearToasts(page);
  await page.click('#prf button.primary');
  check('ceník: neplatná cena „abc“ → chyba', /Neplatná cena/.test(await lastToast(page, { err: true }) || ''));
  await page.fill('tr[data-row="A3|120"] [data-col="color_duplex"]', '12,75');
  // smazání řádku a znovu přidání
  await page.selectOption('#newSize', 'A3'); await page.selectOption('#newWeight', '250');
  await page.click('#addRow');
  await page.click('tr[data-row="A3|250"] [data-rmrow]');
  check('ceník: odebrání řádku', !(await page.$('tr[data-row="A3|250"]')));
  await clearToasts(page);
  await page.click('#prf button.primary');
  check('ceník: uložení OK', /uložen/.test(await lastToast(page) || ''));
  await page.waitForTimeout(400);
  check('ceník: po uložení zobrazení s desetinnou čárkou (1,5 / 2,4 / 12,75 / 25,5)',
    (await page.inputValue('tr[data-row="A4|80"] [data-col="bw_simplex"]')) === '1,5'
    && (await page.inputValue('tr[data-row="A4|80"] [data-col="bw_duplex"]')) === '2,4'
    && (await page.inputValue('tr[data-row="A3|120"] [data-col="color_duplex"]')) === '12,75'
    && (await page.inputValue('#ring')) === '25,5');
  const pr = (await c.get('/api/printer/prices')).data;
  const pf = (await c.get('/api/printer/profile')).data;
  check('ceník: API – 4 položky, kroužková vazba 25.5', pr.items.length === 4 && pr.bindings[0] && pr.bindings[0].price === 25.5, JSON.stringify(pr));
  check('ceník: min. objednávka 30, expres 3 h / 40 %', pf.min_order === 30 && pf.express_enabled === 1 && pf.express_hours === 3 && pf.express_surcharge_pct === 40,
    JSON.stringify([pf.min_order, pf.express_enabled, pf.express_hours, pf.express_surcharge_pct]));

  // API validace
  const items = pr.items;
  const put = (extra, bindings = pr.bindings) => c.put('/api/printer/prices', { items: [...items, ...extra], bindings });
  const dup = await put([{ paper_size: 'A4', paper_weight: '80', color: 'bw', sides: 'simplex', price: '2' }]);
  check('API ceník: duplicitní položka → 400', dup.status === 400 && /Duplicitní/.test(dup.data.error));
  for (const v of ['0', '-1', '1000', 'abc']) {
    const r = await put([{ paper_size: 'A4', paper_weight: 100, color: 'bw', sides: 'simplex', price: v }]);
    check(`API ceník: cena „${v}“ → 400`, r.status === 400);
  }
  const tiny = await put([{ paper_size: 'A4', paper_weight: 100, color: 'bw', sides: 'simplex', price: '0,004' }]);
  const tinyStored = (await c.get('/api/printer/prices')).data.items.find(i => i.paper_weight === 100);
  check('API ceník: cena „0,004“ nesmí skončit jako 0 Kč', tiny.status === 400 || (tinyStored && tinyStored.price > 0), `${tiny.status}, uloženo ${JSON.stringify(tinyStored)}`);
  const badSize = await put([{ paper_size: 'A5', paper_weight: 80, color: 'bw', sides: 'simplex', price: '1' }]);
  check('API ceník: neznámý formát A5 → 400', badSize.status === 400);
  const badBind = await put([], [{ type: 'none', price: '5' }]);
  check('API ceník: neplatný typ vazby → 400', badBind.status === 400);
  await c.put('/api/printer/prices', { items, bindings: pr.bindings }); // obnovit
}

async function testPublish(page) {
  const c = await new Client().login(NEW.email, NEW.password);
  // před zveřejněním: nová tiskárna není v katalogu
  const pubBefore = (await new Client().get('/api/printers')).data;
  check('před zveřejněním: tiskárna není v /api/printers', !pubBefore.some(p => p.id === NEW.id));
  // kontrola readiness s chybějícím účtem
  await c.put('/api/printer/profile', { bank_account: '' });
  await page.goto(BASE + '/tiskar/'); await page.waitForSelector('#banner .alert');
  check('banner: chybí bankovní účet → uvedeno + Zveřejnit neaktivní', /bankovní účet/.test(await page.textContent('#banner')) && await page.$eval('#pub', b => b.disabled));
  const pub400 = await c.post('/api/printer/publish');
  check('API publish s chybějícími položkami → 400', pub400.status === 400 && /bankovní účet/.test(pub400.data.error));
  await c.put('/api/printer/profile', { bank_account: ACC.cz });
  await page.reload(); await page.waitForSelector('#banner .alert');
  check('banner: kompletní profil → „Vše je připraveno“', /Vše je připraveno/.test(await page.textContent('#banner')));
  await clearToasts(page);
  await page.click('#pub');
  check('zveřejnění: toast', /zveřejněn/.test(await lastToast(page) || ''));
  await page.waitForSelector('#unpub');
  check('zveřejnění: banner „je zveřejněna“', /je zveřejněna/.test(await page.textContent('#banner')));
  const list = (await new Client().get('/api/printers')).data;
  const mine = list.find(p => p.id === NEW.id);
  check('zveřejnění: tiskárna v /api/printers', !!mine);
  check('/api/printers: od ceny A4 ČB 1.5, služby barva/oboustranně/A3/kroužková', mine && mine.from_price_a4_bw === 1.5 && mine.services.color && mine.services.duplex && mine.services.a3 && mine.services.ring, JSON.stringify(mine && mine.services));
  check('/api/printers: neaktivní/odstraněné provozovny nejsou zveřejněny, 2 aktivní', mine && mine.locations.length === 2);
  const det = (await new Client().get('/api/printers/' + NEW.id)).data;
  check('/api/printers/:id: min_order 30, expres 40 %, vazba 25.5', det.min_order === 30 && det.express_surcharge_pct === 40 && det.bindings[0].price === 25.5);

  // veřejný profil
  const pp = await newPage();
  await pp.goto(`${BASE}/tiskarna.html?id=${NEW.id}`);
  await pp.waitForFunction(n => document.body.textContent.includes(n), NEW.brand, { timeout: 5000 }).catch(() => {});
  const txt = await pp.textContent('body');
  check('veřejný profil: název', txt.includes(NEW.brand));
  check('veřejný profil: ceny 1,50 Kč / 2,40 Kč / 12,75 Kč', /1,50\s*Kč/.test(txt) && /2,40\s*Kč/.test(txt) && /12,75\s*Kč/.test(txt));
  check('veřejný profil: kroužková vazba 25,50 Kč', /Kroužková vazba: 25,50\s*Kč/.test(txt));
  check('veřejný profil: expres 3 h, příplatek 40 %', /Expres: do 3 h \(příplatek 40 %\)/.test(txt));
  check('veřejný profil: minimální objednávka 30,00 Kč', /Minimální objednávka: 30,00\s*Kč/.test(txt));
  check('veřejný profil: provozovna a otevírací doba', txt.includes('QA Pobočka A') && txt.includes('8:00-17:30'));
  await pp.goto(`${BASE}/katalog.html`);
  await pp.waitForFunction(n => document.body.textContent.includes(n), NEW.brand, { timeout: 5000 }).catch(() => {});
  const ktxt = await pp.textContent('body');
  check('katalog: tiskárna uvedena s cenou od 1,50 Kč', ktxt.includes(NEW.brand) && /A4 ČB od 1,50\s*Kč/.test(ktxt));
  await pp.context().close();

  // skrytí z katalogu
  page._dialogAnswers.push(false);
  await page.click('#unpub');
  await page.waitForTimeout(300);
  check('skrytí: zrušení confirm → zůstává zveřejněno', (await c.get('/api/printer/profile')).data.status === 'active');
  page._dialogAnswers.push(true);
  await page.click('#unpub');
  await page.waitForSelector('#pub', { timeout: 4000 }).catch(() => {});
  check('skrytí: stav draft', (await c.get('/api/printer/profile')).data.status === 'draft');
  check('skrytí: není v /api/printers', !(await new Client().get('/api/printers')).data.some(p => p.id === NEW.id));
  check('skrytí: /api/printers/:id → 404', (await new Client().get('/api/printers/' + NEW.id)).status === 404);
  const un2 = await c.post('/api/printer/unpublish');
  check('API unpublish nezveřejněné → 400', un2.status === 400);
  const re = await c.post('/api/printer/publish');
  check('opětovné zveřejnění OK', re.status === 200);

  // nabídky + objednávka u nové tiskárny
  const key = await upload(3);
  const off = (await new Client().post('/api/offers', { files: [key], color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, lat: 50.08, lng: 14.42 })).data;
  const o = off.offers.filter(x => x.printer_id === NEW.id);
  check('nabídky: nová tiskárna nabízí obě provozovny', o.length === 2, JSON.stringify(o.map(x => x.location_name)));
  check('nabídky: cena 3 listy × 1,5 = 4,5 → doplněno na min. 30 Kč', o[0] && o[0].price_print === 4.5 && o[0].price_min_fill === 25.5 && o[0].total === 30, JSON.stringify(o[0] && [o[0].price_print, o[0].price_min_fill, o[0].total]));
  const offE = (await new Client().post('/api/offers', { files: [key], color: 'color', sides: 'duplex', paper_size: 'A3', paper_weight: 120, binding: 'ring', copies: 2, express: true })).data;
  const e = offE.offers.find(x => x.printer_id === NEW.id);
  // A3 120 barva oboustranně: 3 str → 2 listy/kopie × 2 = 4 listy × 12.75 = 51; vazba 2 × 25.5 = 51; expres 40 % ze 102 = 40.8; celkem 142.8
  check('nabídky: expres A3 barva duplex + vazba = 142,80 Kč, 3 h', e && e.total === 142.8 && e.hours === 3, JSON.stringify(e && [e.price_print, e.price_binding, e.price_express, e.total, e.hours]));
  const ord = await createOrder(NEW.id, { locationId: NEW.locA });
  NEW.order = ord;
  check('objednávka u nové tiskárny vytvořena a zaplacena', (await custGet(ord)).data.status === 'paid');
  const myOrders = (await c.get('/api/printer/orders')).data;
  check('nová tiskárna vidí objednávku v Aktivních', myOrders.some(x => x.code === ord.code));

  // smazání provozovny s objednávkou → deaktivace
  await tab(page, 'locations');
  page._dialogAnswers.push(true);
  await clearToasts(page);
  await page.click(`[data-del="${NEW.locA}"]`);
  const deact = await lastToast(page);
  check('UI smazání provozovny s objednávkou → hláška „deaktivována“', /deaktivována/.test(deact || ''), deact);
  if (!/deaktivována/.test(deact || '')) { // UI selhalo – pokračovat přes API, ať jsou další kontroly nezávislé
    const r = await c.del('/api/printer/locations/' + NEW.locA);
    check('API smazání provozovny s objednávkou → deactivated:true', r.status === 200 && r.data.deactivated === true, JSON.stringify(r.data));
    await tab(page, 'locations');
  }
  await page.waitForTimeout(300);
  const la = (await c.get('/api/printer/locations')).data.find(l => l.id === NEW.locA);
  check('provozovna s objednávkou: active=0 a badge „neaktivní“', la && la.active === 0 && /neaktivní/.test(await page.textContent('#content')));
  const off2 = (await new Client().post('/api/offers', { files: [await upload(1)] })).data.offers.filter(x => x.printer_id === NEW.id);
  check('deaktivovaná provozovna není v nabídkách', off2.length === 1 && off2[0].location_id === NEW.locB);
  const ordState = await c.get('/api/printer/orders/' + ord.code);
  check('objednávka na deaktivované provozovně je stále dostupná', ordState.status === 200 && ordState.data.location && ordState.data.location.id === NEW.locA);

  // zveřejněná tiskárna smí odebrat povinné údaje? (readiness se kontroluje jen při publish)
  const clr = await c.put('/api/printer/profile', { bank_account: '', email: '' });
  const st = (await c.get('/api/printer/profile')).data;
  check('zveřejněná tiskárna nesmí zůstat aktivní bez bankovního účtu / e-mailu (nebo je změna odmítnuta)',
    clr.status === 400 || st.status !== 'active', `status=${st.status}, missing=${JSON.stringify(st.missing)}`);
  await c.put('/api/printer/profile', { bank_account: ACC.cz, email: NEW.email });
  await page.context().close();
}

async function testOrderProcessing() {
  const T1 = { email: 'tiskarna1@demo.cmyk.cz', password: 'demo1234', id: 1 };
  const api1 = await new Client().login(T1.email, T1.password);
  T1.id = (await api1.get('/api/printer/profile')).data.id;
  const xss = '<img src=x onerror="window.__xss=1">';
  const o1 = await createOrder(T1.id, { note: 'Prosím sešít ' + xss });
  const oQr = await createOrder(T1.id, { method: 'qr' });
  const oCancel = await createOrder(T1.id);
  const oInv = await createOrder(T1.id);

  const page = await newPage();
  await loginUi(page, T1.email, T1.password);
  check('tiskárna1: přihlášení → /tiskar/', page.url().includes('/tiskar/'));
  await page.waitForSelector('#content table, #content .card');
  check('objednávky: nová objednávka v seznamu Aktivní', !!(await orderRow(page, o1.code)));
  const badge = await page.textContent('#newCount');
  check('objednávky: badge nových objednávek ≥ 3', Number(badge) >= 3, badge);

  // přijetí → hotovo → k vyzvednutí → vydáno
  await openOrderUi(page, o1.code);
  check('detail: poznámka zákazníka je escapována (bez XSS)', (await page.evaluate(() => window.__xss)) === undefined && (await page.textContent('#dlg')).includes('<img src=x'));
  check('detail: stav Zaplaceno', /Zaplaceno/.test(await dlgStatus(page)));
  // stažení souboru
  const href = await page.$eval('#dlg a[href*="/files/"]', a => a.getAttribute('href'));
  const fr = await page.request.get(BASE + href);
  const fbody = await fr.body();
  check('detail: stažení souboru → PDF', fr.status() === 200 && /pdf/.test(fr.headers()['content-type']) && fbody.slice(0, 4).toString() === '%PDF', `${fr.status()} ${fr.headers()['content-type']}`);
  check('detail: Content-Disposition s kódem objednávky', (fr.headers()['content-disposition'] || '').includes(o1.code));
  // dotaz na zákazníka – prázdný
  await clearToasts(page);
  await page.click('#sendMsg');
  check('zpráva: prázdná → chyba', /prázdná/.test(await lastToast(page, { err: true }) || ''));
  check('zpráva: chybová hláška je vidět nad modálním dialogem', (await toastVisibleOnTop(page)) === true, 'toast překryt <dialog>');
  await page.fill('#msgBody', 'Mají se tisknout i prázdné strany?');
  await page.click('#sendMsg');
  await page.waitForFunction(() => document.querySelector('#msgs .msg.mine'), null, { timeout: 4000 }).catch(() => {});
  check('zpráva: zobrazena v konverzaci', (await page.textContent('#msgs')).includes('prázdné strany'));
  const cv = (await custGet(o1)).data;
  check('zpráva: zákazník ji vidí', cv.messages.some(m => m.sender === 'printer' && m.body.includes('prázdné strany')));

  await act(page, 'accept');
  check('akce accept → Přijato – tiskne se', /Přijato/.test(await dlgStatus(page)));
  check('accept: tlačítko Zrušit stále dostupné, akce done/ready', !!(await page.$('#dlg [data-act=done]')) && !!(await page.$('#dlg [data-act=ready]')) && !!(await page.$('#dlg [data-act=cancel]')));
  await act(page, 'done');
  check('akce done → Vytištěno', /Vytištěno/.test(await dlgStatus(page)));
  check('done: zrušení už nelze', !(await page.$('#dlg [data-act=cancel]')));
  await act(page, 'ready');
  check('akce ready → Připraveno k vyzvednutí', /Připraveno/.test(await dlgStatus(page)));
  await act(page, 'picked_up');
  check('akce picked_up → Vyzvednuto', /Vyzvednuto/.test(await dlgStatus(page)));
  check('picked_up: žádné další akce', !(await page.$('#dlg [data-act]')));
  check('historie obsahuje změny stavu', ((await page.textContent('#dlg')).match(/order\.status/g) || []).length >= 5);
  const c1 = (await custGet(o1)).data;
  check('zákazník vidí stav picked_up s časovými razítky', c1.status === 'picked_up' && c1.accepted_at && c1.done_at && c1.ready_at && c1.picked_up_at);
  await page.click('#dlg [data-close]');

  // odpověď zákazníka → nepřečtené
  await new Client().post(`/api/orders/${o1.code}/messages`, { t: o1.token, body: 'Ano, tisknout vše.' });
  await tab(page, 'orders');
  await page.click('[data-scope="history"]');
  await page.waitForSelector(`tr[data-code="${o1.code}"]`);
  const unread = await page.$eval(`tr[data-code="${o1.code}"]`, tr => (tr.querySelector('.badge.mag') || {}).textContent || '');
  check('odpověď zákazníka → badge ✉ 1 v seznamu', /✉\s*1/.test(unread), unread);
  await page.click(`tr[data-code="${o1.code}"]`);
  await page.waitForSelector('#dlg[open]');
  check('detail: odpověď zákazníka zobrazena', (await page.textContent('#msgs')).includes('Ano, tisknout vše.'));
  await page.click('#dlg [data-close]');
  await page.click('#reload'); await page.waitForTimeout(300);
  check('po otevření detailu badge nepřečtených zmizí', !(await page.$eval(`tr[data-code="${o1.code}"]`, tr => !!tr.querySelector('.badge.mag'))));

  // záložky rozsahu
  await page.click('[data-scope="active"]'); await page.waitForTimeout(250);
  check('záložka Aktivní: neobsahuje vyřízenou ani nezaplacenou', !(await orderRow(page, o1.code)) && !(await orderRow(page, oQr.code)) && !!(await orderRow(page, oCancel.code)));
  await page.click('[data-scope="pending"]'); await page.waitForTimeout(250);
  check('záložka Čeká na platbu: QR objednávka', !!(await orderRow(page, oQr.code)) && !(await orderRow(page, oCancel.code)));
  await page.click('[data-scope="all"]'); await page.waitForTimeout(250);
  check('záložka Vše: obsahuje vše', !!(await orderRow(page, oQr.code)) && !!(await orderRow(page, o1.code)) && !!(await orderRow(page, oCancel.code)));

  // potvrzení QR platby
  await openOrderUi(page, oQr.code, 'pending');
  check('QR: upozornění „není zaplacena“ s VS', /není zaplacena.*VS/s.test(await page.textContent('#dlg')));
  await act(page, 'confirm_payment', false);
  check('QR: zrušené potvrzení → beze změny', /Čeká na platbu/.test(await dlgStatus(page)));
  await act(page, 'confirm_payment', true);
  check('QR: confirm_payment → Zaplaceno', /Zaplaceno/.test(await dlgStatus(page)));
  const cq = (await custGet(oQr)).data;
  check('QR: payment_status=paid, paid_at', cq.payment_status === 'paid' && !!cq.paid_at);
  await page.click('#dlg [data-close]');

  // zrušení s důvodem
  await openOrderUi(page, oCancel.code, 'active');
  await act(page, 'cancel', ''); // prázdný důvod → nic
  check('zrušení: prázdný důvod → beze změny', /Zaplaceno/.test(await dlgStatus(page)));
  await act(page, 'cancel', 'Tiskárna je mimo provoz');
  check('zrušení s důvodem → Zrušeno', /Zrušeno/.test(await dlgStatus(page)));
  const cc = (await custGet(oCancel)).data;
  check('zrušení: zákazník vidí důvod a refundaci', cc.status === 'cancelled' && cc.cancel_reason === 'Tiskárna je mimo provoz' && cc.payment_status === 'refunded');
  await page.click('#dlg [data-close]');

  // neplatné přechody přes API
  const A = (code, action, extra = {}) => api1.post(`/api/printer/orders/${code}/action`, { action, ...extra });
  check('API: picked_up z paid → 409', (await A(oInv.code, 'picked_up')).status === 409);
  check('API: done z paid → 409', (await A(oInv.code, 'done')).status === 409);
  check('API: confirm_payment z paid → 409', (await A(oInv.code, 'confirm_payment')).status === 409);
  check('API: accept na vyzvednuté → 409', (await A(o1.code, 'accept')).status === 409);
  check('API: cancel na vyzvednuté → 409', (await A(o1.code, 'cancel', { reason: 'x' })).status === 409);
  check('API: accept na zrušené → 409', (await A(oCancel.code, 'accept')).status === 409);
  check('API: neznámá akce → 400', (await A(oInv.code, 'teleport')).status === 400);
  for (const a of ['__proto__', 'constructor', 'toString']) { const r = await A(oInv.code, a); check(`API: akce „${a}“ → 400 (ne 500)`, r.status === 400, `${r.status} ${JSON.stringify(r.data)}`); }
  check('API: cancel bez důvodu → 400', (await A(oInv.code, 'cancel')).status === 400);
  check('API: cancel s důvodem jen z mezer → 400', (await A(oInv.code, 'cancel', { reason: '   ' })).status === 400);
  check('API: ready z paid (bez přijetí) → 409', (await A(oInv.code, 'ready')).status === 409);
  const unpaidCard = await createOrder(T1.id, { method: 'card', pay: false });
  const cp = await A(unpaidCard.code, 'confirm_payment');
  if (cp.status === 200) warn('confirm_payment povoleno i pro nezaplacenou objednávku s platbou KARTOU (UI nabízí „Potvrdit přijetí platby (QR)“ bez ohledu na payment_method)', unpaidCard.code);
  await A(unpaidCard.code, 'cancel', { reason: 'QA úklid' });
  check('API: kód objednávky malými písmeny funguje', (await api1.get('/api/printer/orders/' + oInv.code.toLowerCase())).status === 200);
  check('API: zákazník nemůže platit kartou znovu (409)', (await new Client().post(`/api/orders/${oInv.code}/pay-card`, { t: oInv.token, card_number: '4111111111111111' })).status === 409);

  // izolace tiskáren
  const api2 = await new Client().login('tiskarna2@demo.cmyk.cz', 'demo1234');
  const fileId = (await api1.get('/api/printer/orders/' + o1.code)).data.files[0].id;
  check('izolace: cizí objednávka → 404', (await api2.get('/api/printer/orders/' + o1.code)).status === 404);
  check('izolace: cizí soubor → 404', (await api2.req('GET', `/api/printer/orders/${o1.code}/files/${fileId}`, undefined, { raw: true })).status === 404);
  check('izolace: akce na cizí objednávce → 404', (await api2.post(`/api/printer/orders/${oInv.code}/action`, { action: 'accept' })).status === 404);
  check('izolace: zpráva do cizí objednávky → 404', (await api2.post(`/api/printer/orders/${oInv.code}/messages`, { body: 'x' })).status === 404);
  check('izolace: cizí objednávka není v seznamu', !(await api2.get('/api/printer/orders?scope=all')).data.some(o => o.code === oInv.code));
  const other2 = await createOrder((await api2.get('/api/printer/profile')).data.id);
  const otherFile = (await api2.get('/api/printer/orders/' + other2.code)).data.files[0].id;
  check('izolace: soubor jiné objednávky přes vlastní kód → 404', (await api1.req('GET', `/api/printer/orders/${o1.code}/files/${otherFile}`, undefined, { raw: true })).status === 404);
  for (const u of ['/api/admin/dashboard', '/api/admin/orders', '/api/admin/printers', '/api/admin/outbox', '/api/admin/settings', '/api/admin/users']) {
    check(`izolace: tiskárna → ${u} = 403`, (await api1.get(u)).status === 403);
  }
  check('izolace: tiskárna → PUT /api/admin/printers/1 = 403', (await api1.put('/api/admin/printers/1', { status: 'active' })).status === 403);
  check('anonym: /api/printer/profile = 401', (await new Client().get('/api/printer/profile')).status === 401);
  check('anonym: /tiskar/ přesměruje na přihlášení', await (async () => { const p = await newPage(); await p.goto(BASE + '/tiskar/'); await p.waitForURL(/prihlaseni/, { timeout: 5000 }).catch(() => {}); const ok = /prihlaseni/.test(p.url()); await p.context().close(); return ok; })());
  const csrf = await fetch(BASE + '/api/printer/orders/' + oInv.code + '/action', { method: 'POST', headers: { cookie: api1.cookie, 'content-type': 'text/plain' }, body: 'action=accept' });
  check('CSRF: text/plain POST → 415', csrf.status === 415);
  const csrf2 = await fetch(BASE + '/api/printer/orders/' + oInv.code + '/action', { method: 'POST', headers: { cookie: api1.cookie, 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{"action":"accept"}' });
  check('CSRF: cizí Origin → 403', csrf2.status === 403);

  // úklid: dokončit oInv, aby nezůstávala v aktivních
  await A(oInv.code, 'cancel', { reason: 'QA úklid' });
  await page.context().close();
}

// ================================================================ main
(async () => {
  console.log(`CMYK printer E2E – ${BASE} (run ${RUN})`);
  const ping = await fetch(BASE + '/api/meta').catch(e => ({ ok: false, e }));
  if (!ping.ok) { console.error('Server neodpovídá na ' + BASE); process.exit(2); }
  browser = await chromium.launch({ headless: process.env.HEADLESS !== '0' });
  let regPage;
  await section('1. Registrace', async () => { regPage = await testRegistration(); });
  await section('2. Profil a heslo', async () => testProfile(regPage));
  await section('3. Provozovny', async () => testLocations(regPage));
  await section('4. Ceník', async () => testPrices(regPage));
  await section('5. Zveřejnění', async () => testPublish(regPage));
  await section('6. Zpracování objednávek', testOrderProcessing);
  await section('7. Chyby v konzoli', async () => {
    check('žádné JS pageerror / console.error', pageErrors.length === 0, pageErrors.slice(0, 5).join(' || '));
  });
  await browser.close();
  const n = s => results.filter(r => r.status === s).length;
  console.log(`\nVýsledek: ${n('PASS')} PASS, ${n('FAIL')} FAIL, ${n('WARN')} WARN`);
  if (n('FAIL')) { console.log('\nSelhané kontroly:'); for (const r of results.filter(r => r.status === 'FAIL')) console.log(` - ${r.name}${r.detail ? ' — ' + r.detail : ''}`); }
  process.exit(n('FAIL') ? 1 : 0);
})().catch(async e => { console.error(e); try { await browser.close(); } catch { /* */ } process.exit(1); });
