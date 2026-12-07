#!/usr/bin/env node
'use strict';
/*
 * E2E test – strana TISKÁRNY, verze 2 (API + Playwright UI).
 *
 * Pokrývá: registraci, profil (vč. super expresu a toho, že uložení nesouvisejícího pole nespouští kontrolu expresu),
 * provozovny, ceník (šablony, vazby, doplňkové služby, hromadná úprava), zveřejnění, provoz (pozastavení, automatické
 * přijímání, denní kapacita, mimořádné uzavření), konto tiskárny (provize, stržení bránou při platbě kartou, dluh z QR
 * plateb, storno), měsíční vyúčtování pod prahem, propagaci (limit dluhu), předplacení kreditu (QR + simulace),
 * akce a slevy, hodnocení (odpověď, nahlášení), uživatele (obsluha nesmí na endpointy vlastníka), nástěnku a zpracování
 * objednávek (štítek, QR štítku, tiskový balík, párování plateb z výpisu), izolaci tiskáren, CSRF a escapování (XSS).
 *
 * Spuštění (vlastní server nad čerstvou DB – při prázdném DATA_DIR server sám naseeduje demo data):
 *   DATA_DIR=/tmp/qa-printer PORT=3102 SCHEDULER=0 node --no-warnings server.js &
 *   BASE_URL=http://localhost:3102 NODE_PATH=$(npm root -g) node tests/e2e/printer.e2e.js
 * (případně předem vyčistit: DATA_DIR=/tmp/qa-printer node --no-warnings src/seed.js --reset)
 *
 * Volby: HEADLESS=0 (viditelný prohlížeč), VERBOSE=1 (vypíše i úspěšné kontroly).
 * Test předpokládá čerstvě naseedovaná demo data (tiskarna1 = automatické přijímání, tiskarna3 = bez něj,
 * admin@cmyk.cz / admin1234 pro vystavení vyúčtování). Většina kontrol běží nad nově zaregistrovanou tiskárnou
 * (náhodné IČO/e-maily), nastavení demo tiskáren se nemění (přibývají jen objednávky u tiskarna1–3).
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
  async req(method, url, body, { raw = false, headers: extra = {} } = {}) {
    const headers = { cookie: this.cookie, ...extra };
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
  raw(u) { return this.req('GET', u, undefined, { raw: true }); }
  post(u, b = {}) { return this.req('POST', u, b); }
  put(u, b = {}) { return this.req('PUT', u, b); }
  // pozn.: posíláme content-type JSON – CSRF middleware jinak DELETE odmítne (415); UI to nedělá, viz test „UI smazání“
  del(u) { return this.req('DELETE', u, {}); }
  async login(email, password) { const r = await this.post('/api/auth/login', { email, password }); if (r.status !== 200) throw new Error('login ' + email + ': ' + JSON.stringify(r.data)); return this; }
}

// ---------------------------------------------------------------- pomocné
const round2 = n => Math.round(n * 100) / 100;
const cz = n => Number(n).toFixed(2).replace('.', ',');                     // 29.4 → „29,40“ (výpis z banky)
const money = n => Number(n).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' Kč';
const norm = s => String(s || '').replace(/[\s  ]+/g, ' ');       // nezlomitelné mezery z toLocaleString
const pragueDate = (plusDays = 0) => new Date(Date.now() + plusDays * 864e5).toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
const isPng = buf => buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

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
const BASE_SPEC = { copies: 1, color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, binding: 'none', speed: 'standard' };
/** Nabídky pro danou specifikaci (nahraje nový soubor). */
async function offersFor(spec = {}, { pages = 2, coupon } = {}) {
  const key = await upload(pages);
  const r = await new Client().post('/api/offers', { files: [key], ...BASE_SPEC, ...spec, coupon });
  return r.data.offers || [];
}
/**
 * Vytvoří objednávku u dané tiskárny přes veřejné API (/api/uploads → /api/offers → /api/orders) a volitelně zaplatí
 * (karta: pay-card, QR: simulate-transfer při transfer=true). Vrací {code, token, location_id, total, key, offer}.
 */
async function createOrder(printerId, { method = 'card', pay = method === 'card', transfer = false, note, name = 'QA Zákazník', spec = {}, locationId, pages = 2, range, coupon } = {}) {
  const key = await upload(pages);
  const c = new Client();
  const s = { files: [key], ...BASE_SPEC, ...spec };
  if (range) s.ranges = { [key]: range };
  const off = await c.post('/api/offers', { ...s, coupon });
  const offer = off.data.offers && off.data.offers.find(o => o.printer_id === printerId && (!locationId || o.location_id === locationId));
  if (!offer) throw new Error(`žádná nabídka tiskárny ${printerId}: ` + JSON.stringify(off.data).slice(0, 300));
  const r = await c.post('/api/orders', { ...s, location_id: offer.location_id, email: `zakaznik.${RUN}@example.com`, phone: '+420 777 123 456',
    name, consent: true, payment_method: method, note, coupon });
  if (r.status !== 200) throw new Error('order create ' + JSON.stringify(r.data));
  if (pay && method === 'card') {
    const p = await c.post(`/api/orders/${r.data.code}/pay-card`, { t: r.data.token, card_number: '4111 1111 1111 1111' });
    if (p.status !== 200) throw new Error('pay-card ' + JSON.stringify(p.data));
  }
  if (transfer) {
    const p = await c.post(`/api/orders/${r.data.code}/simulate-transfer`, { t: r.data.token });
    if (p.status !== 200) throw new Error('simulate-transfer ' + JSON.stringify(p.data));
  }
  return { code: r.data.code, token: r.data.token, location_id: offer.location_id, total: r.data.total, key, offer };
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
  await page.waitForSelector('#nav button');
  await page.waitForTimeout(300);
}
async function tab(page, name) {
  await page.click(`#nav button[data-tab="${name}"]`);
  await page.waitForFunction(() => !document.querySelector('#content > .card.muted') || !/Načítám/.test(document.querySelector('#content').textContent), null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(350);
}
const text = async (page, sel = '#content') => norm(await page.textContent(sel).catch(() => ''));
async function orderRow(page, code) { return page.$(`tr[data-code="${code}"]`); }
async function openOrderUi(page, code, scope = 'active') {
  await tab(page, 'orders');
  await page.click(`[data-scope="${scope}"]`);
  await page.waitForSelector(`tr[data-code="${code}"]`, { timeout: 5000 });
  await page.click(`tr[data-code="${code}"]`);
  await page.waitForSelector('#dlg[open] .dlg-body');
}
async function closeDlg(page) { await page.click('#dlg[open] [data-close]').catch(() => {}); await page.waitForTimeout(150); }
async function dlgStatus(page) { return page.$eval('#dlg .dlg-body .badge', e => e.textContent); }
async function act(page, action, dialogAnswer) {
  if (dialogAnswer !== undefined) page._dialogAnswers.push(dialogAnswer);
  const before = await page.$eval('#dlg .dlg-body', e => e.innerHTML);
  await page.click(`#dlg [data-act="${action}"]`);
  await page.waitForFunction(b => { const d = document.querySelector('#dlg .dlg-body'); return d && d.innerHTML !== b; }, before, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(200);
}
/** Kód objednávky ve sloupci nástěnky (st-<stav>), nebo null. */
async function boardColumnOf(page, code) {
  return page.evaluate(c => { const el = document.querySelector(`#board .kb-card[data-code="${c}"]`); const col = el && el.closest('.kb-col'); return col ? [...col.classList].find(x => x.startsWith('st-')).slice(3) : null; }, code);
}
async function boardQuick(page, code, action) {
  await page.click(`#board .kb-card[data-code="${code}"] [data-qa="${action}"]`);
  await page.waitForFunction(([c, a]) => !document.querySelector(`#board .kb-card[data-code="${c}"] [data-qa="${a}"]`), [code, action], { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(200);
}

// ================================================================ TESTY
const NEW = { ico: randomIco(), email: `qa.tiskarna.${RUN}@example.com`, password: 'Heslo-QA-1', name: `QA Tisk ${RUN} s.r.o.`, brand: `QA Copy ${RUN}` };
const ACC = { cz: '19-2000145399/0800', iban: 'CZ6508000000192000145399' };
const ADMIN = { email: 'admin@cmyk.cz', password: 'admin1234' };
const owner = () => new Client().login(NEW.email, NEW.password);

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
  await page.waitForSelector('#pf', { timeout: 5000 }).catch(() => {});
  const banner = await page.textContent('#banner');
  check('po registraci: uvítací hláška', /Vítejte/.test(banner));
  check('po registraci: otevřen Profil firmy', await page.$eval('#nav button[data-tab=profile]', b => b.classList.contains('active')));
  check('po registraci: banner vypisuje chybějící položky', /bankovní účet/.test(banner) && /provozovna/.test(banner) && /ceníku/.test(banner), banner);
  check('po registraci: tlačítko Zveřejnit je neaktivní', await page.$eval('#pub', b => b.disabled));
  check('po registraci: info o neověřeném IČO', /nebylo ověřeno v ARES/.test(banner));
  check('po registraci: navigace vlastníka obsahuje Konto, Propagaci, Akce, Uživatele, Provoz',
    (await page.$$eval('#nav button[data-tab]', bs => bs.map(b => b.dataset.tab))).join(',').match(/provoz.*promos.*boosts.*account.*users/) != null);

  // duplicitní IČO (API – formulář je stejný)
  const dupIco = await new Client().post('/api/auth/register-printer', { ico: NEW.ico, name: 'Dup', email: 'dup.' + NEW.email, password: 'Heslo1234', consent: true });
  check('API registrace: duplicitní IČO → 409', dupIco.status === 409, JSON.stringify(dupIco.data));
  const badIco = await new Client().post('/api/auth/register-printer', { ico: '12345678', name: 'X', email: 'bad.' + NEW.email, password: 'Heslo1234', consent: true });
  check('API registrace: neplatné IČO → 400', badIco.status === 400);
  const noConsent = await new Client().post('/api/auth/register-printer', { ico: randomIco(), name: 'X', email: 'nc.' + NEW.email, password: 'Heslo1234' });
  check('API registrace: bez souhlasu → 400', noConsent.status === 400);
  const prof = await owner().then(c => c.get('/api/printer/profile'));
  check('nová tiskárna: stav draft, ares_verified=0', prof.data.status === 'draft' && prof.data.ares_verified === 0, JSON.stringify([prof.data.status, prof.data.ares_verified]));
  check('nová tiskárna: my_role=owner, zůstatek konta 0, auto_accept/paused vypnuto', prof.data.my_role === 'owner' && prof.data.balance === 0 && !prof.data.auto_accept && !prof.data.paused,
    JSON.stringify([prof.data.my_role, prof.data.balance, prof.data.auto_accept, prof.data.paused]));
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
  await page.fill('#services_text', 'Vizitky, plakáty <script>window.__xss=9</script>');
  await clearToasts(page);
  await page.click('#pf button');
  check('profil: uložení OK', /uložen/.test(await lastToast(page) || ''));
  await page.waitForTimeout(500);
  const iban = await page.$eval('#pf input[readonly]:not([id])', i => i.value).catch(() => '');
  check('profil: IBAN vypočten ' + ACC.iban, iban === ACC.iban, iban);
  check('profil: kontaktní údaje uloženy', (await page.inputValue('#phone')) === '+420 600 999 888' && (await page.inputValue('#web')) === 'https://qa.example.com'
    && (await page.inputValue('#description')) === 'Popis <b>QA</b> – tisk & vazba');
  check('profil: „Další služby a produkty“ (services_text) uloženy', (await page.inputValue('#services_text')) === 'Vizitky, plakáty <script>window.__xss=9</script>');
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

  const c = await owner();
  const foreign = await c.put('/api/printer/profile', { bank_account: 'DE89370400440532013000' });
  check('API profil: zahraniční IBAN (DE…) → 400 (QR platby jen v Kč na účet v ČR)', foreign.status === 400 && /ČR/.test(foreign.data.error || ''), JSON.stringify(foreign.data));
  const emptyNum = await c.put('/api/printer/profile', { express_hours: '' });
  check('API profil: prázdné „Expres – doba vyhotovení“ → 400 (ne tiché uložení)', emptyNum.status === 400, `${emptyNum.status} ${JSON.stringify(emptyNum.data).slice(0, 150)}`);
  const badCap = await c.put('/api/printer/profile', { daily_capacity_sheets: -5 });
  check('API profil: záporná denní kapacita → 400', badCap.status === 400);

  // super expres – validace a to, že uložení nesouvisejícího pole kontrolu nespouští
  const sx = await c.put('/api/printer/profile', { express_enabled: 1, express_hours: 3, super_enabled: 1, super_hours: 3 });
  check('API profil: super expres stejně rychlý jako expres → 400', sx.status === 400 && /Super expres musí být rychlejší/.test(sx.data.error || ''), JSON.stringify(sx.data));
  const sx2 = await c.put('/api/printer/profile', { super_hours: 30 });
  check('API profil: super expres 30 h (mimo 1–24) → 400', sx2.status === 400);
  const prev = (await c.get('/api/printer/profile')).data;
  check('API profil: po odmítnutí se nic neuložilo', prev.super_enabled === 0 && prev.super_hours !== 30, JSON.stringify([prev.super_enabled, prev.super_hours]));
  // platný stav: expres vypnut, super 5 h (pomalejší než nastavený, ale vypnutý expres 3 h)
  const st = await c.put('/api/printer/profile', { express_enabled: 0, express_hours: 3, super_enabled: 1, super_hours: 5 });
  check('API profil: super 5 h při vypnutém expresu (3 h) → 200', st.status === 200, JSON.stringify(st.data).slice(0, 200));
  await page.fill('#phone', '+420 600 999 777');
  await clearToasts(page);
  await page.click('#pf button');
  const t1 = await lastToast(page);
  check('profil (UI): uložení telefonu nespouští kontrolu super expresu', /Profil uložen/.test(t1 || ''), t1);
  const unrel = await c.put('/api/printer/profile', { web: 'https://qa2.example.com', paused: false, auto_accept: false, daily_capacity_sheets: 0 });
  check('API profil: uložení nesouvisejících polí (web, provoz) → 200', unrel.status === 200, JSON.stringify(unrel.data).slice(0, 200));
  const en = await c.put('/api/printer/profile', { express_enabled: 1 });
  check('API profil: zapnutí expresu (3 h) při super expresu 5 h → 400', en.status === 400 && /Super expres/.test(en.data.error || ''), JSON.stringify(en.data));
  await c.put('/api/printer/profile', { super_enabled: 0, super_hours: 1, web: 'https://qa.example.com' });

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
  const c = await owner();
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

  // úprava B: přidat polohu (Brno) – klik do mapy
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
  // Brno: poloha z kliknutí do mapy ČR leží „někde“ – pro nabídky stačí; město zůstává Brno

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
  const c = await owner();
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
  await page.fill('#b_ring', '25,5');
  await page.fill('#b_thermal', '40');
  await page.fill('#e_emboss', '60');
  await page.fill('#e_laminate', '15,5');
  await page.fill('#min_order', '30');
  await page.check('#express_enabled');
  await page.fill('#express_hours', '3');
  await page.fill('#express_surcharge_pct', '40');
  await clearToasts(page);
  await page.click('#prf button.primary');
  check('ceník: neplatná cena „abc“ → chyba', /Neplatná cena/.test(await lastToast(page, { err: true }) || ''));
  await page.fill('tr[data-row="A3|120"] [data-col="color_duplex"]', '12,75');
  // super expres stejně rychlý jako expres → chyba
  await page.check('#super_enabled');
  await page.fill('#super_hours', '3');
  await page.fill('#super_surcharge_pct', '100');
  await clearToasts(page);
  await page.click('#prf button.primary');
  const supErr = await lastToast(page, { err: true });
  check('ceník (UI): super expres 3 h při expresu 3 h → chyba „musí být rychlejší“', /Super expres musí být rychlejší/.test(supErr || ''), supErr);
  await page.fill('#super_hours', '1');
  // smazání řádku a znovu přidání
  await page.selectOption('#newSize', 'A3'); await page.selectOption('#newWeight', '250');
  await page.click('#addRow');
  await page.click('tr[data-row="A3|250"] [data-rmrow]');
  check('ceník: odebrání řádku', !(await page.$('tr[data-row="A3|250"]')));
  await clearToasts(page);
  await page.click('#prf button.primary');
  check('ceník: uložení OK', /uložen/.test(await lastToast(page) || ''));
  await page.waitForTimeout(500);
  check('ceník: po uložení zobrazení s desetinnou čárkou (1,5 / 2,4 / 12,75 / vazba 25,5 / laminace 15,5)',
    (await page.inputValue('tr[data-row="A4|80"] [data-col="bw_simplex"]')) === '1,5'
    && (await page.inputValue('tr[data-row="A4|80"] [data-col="bw_duplex"]')) === '2,4'
    && (await page.inputValue('tr[data-row="A3|120"] [data-col="color_duplex"]')) === '12,75'
    && (await page.inputValue('#b_ring')) === '25,5' && (await page.inputValue('#e_laminate')) === '15,5');
  const pr = (await c.get('/api/printer/prices')).data;
  const pf = (await c.get('/api/printer/profile')).data;
  const bnd = t => (pr.bindings.find(b => b.type === t) || {}).price;
  const ext = t => (pr.extras.find(b => b.type === t) || {}).price;
  check('ceník: API – 4 položky, vazby kroužková 25.5 / termo 40, bez pevné', pr.items.length === 4 && bnd('ring') === 25.5 && bnd('thermal') === 40 && bnd('hard') === undefined, JSON.stringify(pr));
  check('ceník: API – doplňkové služby ražba 60, laminace 15.5', ext('emboss') === 60 && ext('laminate') === 15.5 && pr.extras.length === 2, JSON.stringify(pr.extras));
  check('ceník: min. objednávka 30, expres 3 h / 40 %', pf.min_order === 30 && pf.express_enabled === 1 && pf.express_hours === 3 && pf.express_surcharge_pct === 40,
    JSON.stringify([pf.min_order, pf.express_enabled, pf.express_hours, pf.express_surcharge_pct]));
  check('ceník: super expres zapnut 1 h / 100 %', pf.super_enabled === 1 && pf.super_hours === 1 && pf.super_surcharge_pct === 100, JSON.stringify([pf.super_enabled, pf.super_hours, pf.super_surcharge_pct]));

  // API validace
  const items = pr.items;
  const put = (extra, bindings = pr.bindings, extras) => c.put('/api/printer/prices', { items: [...items, ...extra], bindings, extras });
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
  const a0 = await put([{ paper_size: 'A0', paper_weight: 120, color: 'color', sides: 'simplex', price: '250' }], pr.bindings, pr.extras);
  check('API ceník: velkoformát A0 120 g přijat (v2: A4–A0)', a0.status === 200, JSON.stringify(a0.data));
  const badBind = await put([], [{ type: 'none', price: '5' }]);
  check('API ceník: neplatný typ vazby → 400', badBind.status === 400);
  const dupBind = await put([], [{ type: 'ring', price: '5' }, { type: 'ring', price: '6' }]);
  check('API ceník: duplicitní vazba → 400', dupBind.status === 400);
  for (const [label, extras] of [['neznámá služba „glitter“', [{ type: 'glitter', price: '5' }]], ['služba „__proto__“', [{ type: '__proto__', price: '5' }]],
    ['cena služby „abc“', [{ type: 'emboss', price: 'abc' }]], ['duplicitní služba', [{ type: 'emboss', price: '5' }, { type: 'emboss', price: '6' }]]]) {
    const r = await put([], pr.bindings, extras);
    check(`API ceník: ${label} → 400`, r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
  }
  // bez pole extras se doplňkové služby nemažou
  await c.put('/api/printer/prices', { items, bindings: pr.bindings });
  const keep = (await c.get('/api/printer/prices')).data;
  check('API ceník: PUT bez „extras“ ponechá doplňkové služby', keep.extras.length === 2 && keep.items.length === 4, JSON.stringify(keep.extras));

  // šablony ceníku
  const tpl = (await c.get('/api/printer/price-templates')).data;
  const prem = Array.isArray(tpl) && tpl.find(t => t.key === 'premium');
  check('API šablony ceníku: student / copy / premium', Array.isArray(tpl) && ['student', 'copy', 'premium'].every(k => tpl.some(t => t.key === k)), JSON.stringify(tpl).slice(0, 200));
  check('API šablona premium: A0 120 g (4 ceny), pevná vazba 350, barevná obálka 50',
    prem && prem.items.filter(i => i.paper_size === 'A0' && i.paper_weight === 120).length === 4 && prem.bindings.some(b => b.type === 'hard' && b.price === 350)
    && prem.extras.some(e => e.type === 'cover_color' && e.price === 50));
  await tab(page, 'prices');
  await page.waitForFunction(() => document.querySelectorAll('#tplSel option').length >= 4, null, { timeout: 5000 }).catch(() => {});
  await page.selectOption('#tplSel', 'premium');
  page._dialogAnswers.push(false);
  await page.click('#tplBtn');
  await page.waitForTimeout(200);
  check('ceník (UI): zrušené potvrzení šablony → formulář beze změny', !(await page.$('tr[data-row="A0|120"]')) && (await page.inputValue('#b_ring')) === '25,5');
  page._dialogAnswers.push(true);
  await clearToasts(page);
  await page.click('#tplBtn');
  check('ceník (UI): šablona načtena (toast)', /Šablona načtena/.test(await lastToast(page) || ''));
  check('ceník (UI): šablona premium vyplní A0 120 g, pevnou vazbu 350 a barevnou obálku 50',
    !!(await page.$('tr[data-row="A0|120"]')) && (await page.inputValue('#b_hard')) === '350' && (await page.inputValue('#e_cover_color')) === '50'
    && (await page.inputValue('tr[data-row="A4|80"] [data-col="bw_simplex"]')) === '2,5');
  await tab(page, 'profile'); await tab(page, 'prices');
  check('ceník (UI): neuložená šablona se po přepnutí zahodí', (await page.inputValue('#b_hard')) === '' && (await page.inputValue('tr[data-row="A4|80"] [data-col="bw_simplex"]')) === '1,5');
  const after = (await c.get('/api/printer/prices')).data;
  check('ceník: načtení šablony bez uložení nemění uložený ceník', after.items.length === 4 && after.bindings.length === 2);
  // hromadná úprava o 10 %
  await page.fill('#bulkPct', '10');
  await clearToasts(page);
  await page.click('#bulkBtn');
  check('ceník (UI): hromadná úprava +10 % → 1,5 → 1,7 (zaokr. 0,10), vazba 25,5 → 28,1', (await page.inputValue('tr[data-row="A4|80"] [data-col="bw_simplex"]')) === '1,7'
    && (await page.inputValue('#b_ring')) === '28,1', await page.inputValue('#b_ring'));
  check('ceník (UI): hromadná úprava bez uložení nemění API', (await c.get('/api/printer/prices')).data.items.find(i => i.paper_size === 'A4' && i.color === 'bw' && i.sides === 'simplex').price === 1.5);
  await tab(page, 'profile');
}

async function testPublish(page) {
  const c = await owner();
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
  check('/api/printers: od ceny A4 ČB 1.5, služby barva/oboustranně/A3/kroužková/super', mine && mine.from_price_a4_bw === 1.5 && mine.services.color && mine.services.duplex && mine.services.a3 && mine.services.ring && mine.services.super, JSON.stringify(mine && mine.services));
  check('/api/printers: neaktivní/odstraněné provozovny nejsou zveřejněny, 2 aktivní', mine && mine.locations.length === 2);
  check('/api/printers: nová tiskárna není ověřená ani propagovaná', mine && mine.verified === false && !mine.promoted, JSON.stringify(mine && [mine.verified, mine.promoted]));
  const det = (await new Client().get('/api/printers/' + NEW.id)).data;
  const dBind = t => (det.bindings || []).find(b => b.type === t) || {};
  check('/api/printers/:id: min_order 30, expres 40 %, vazba 25.5, super 1 h / 100 %, doplňkové služby',
    det.min_order === 30 && det.express_surcharge_pct === 40 && dBind('ring').price === 25.5 && det.super_hours === 1 && det.super_surcharge_pct === 100
    && Array.isArray(det.extras) && det.extras.some(e => e.type === 'emboss' && e.price === 60), JSON.stringify([det.min_order, det.express_surcharge_pct, det.bindings, det.super_hours, det.extras]));
  check('/api/printers/:id: services_text', det.services_text === 'Vizitky, plakáty <script>window.__xss=9</script>', det.services_text);

  // veřejný profil
  const pp = await newPage();
  await pp.goto(`${BASE}/tiskarna.html?id=${NEW.id}`);
  await pp.waitForFunction(n => document.body.textContent.includes(n), NEW.brand, { timeout: 5000 }).catch(() => {});
  const txt = norm(await pp.textContent('body'));
  check('veřejný profil: název', txt.includes(NEW.brand));
  check('veřejný profil: ceny 1,50 Kč / 2,40 Kč / 12,75 Kč', /1,50\s*Kč/.test(txt) && /2,40\s*Kč/.test(txt) && /12,75\s*Kč/.test(txt));
  check('veřejný profil: kroužková vazba 25,50 Kč', /Kroužková vazba: 25,50\s*Kč/.test(txt), txt.match(/Vazba.{0,120}/) + '');
  check('veřejný profil: expres 3 h (40 %) a super expres 1 h (100 %)', /Expres: do 3 h \(příplatek 40 %\)/.test(txt) && /Super expres: do 1 h \(příplatek 100 %\)/.test(txt));
  check('veřejný profil: minimální objednávka 30,00 Kč', /Minimální objednávka: 30,00\s*Kč/.test(txt));
  check('veřejný profil: doplňkové služby (laminace 15,50 Kč)', /15,50\s*Kč/.test(txt));
  check('veřejný profil: provozovna a otevírací doba', txt.includes('QA Pobočka A') && txt.includes('8:00-17:30'));
  check('veřejný profil: „Další služby“ escapovány (bez XSS)', txt.includes('<script>window.__xss=9</script>') && (await pp.evaluate(() => window.__xss)) === undefined);
  await pp.goto(`${BASE}/katalog.html`);
  await pp.waitForFunction(n => document.body.textContent.includes(n), NEW.brand, { timeout: 5000 }).catch(() => {});
  const ktxt = norm(await pp.textContent('body'));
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
  const boostDraft = await c.post('/api/printer/boosts', { plan: 'highlight' });
  check('propagace: nezveřejněný profil nemůže koupit propagaci → 400', boostDraft.status === 400 && /zveřejněný/.test(boostDraft.data.error || ''), JSON.stringify(boostDraft.data));
  const un2 = await c.post('/api/printer/unpublish');
  check('API unpublish nezveřejněné → 400', un2.status === 400);
  const re = await c.post('/api/printer/publish');
  check('opětovné zveřejnění OK', re.status === 200);

  // nabídky + objednávka u nové tiskárny
  const key = await upload(3);
  const off = (await new Client().post('/api/offers', { files: [key], color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, lat: 50.08, lng: 14.42 })).data;
  const o = off.offers.filter(x => x.printer_id === NEW.id);
  check('nabídky: nová tiskárna nabízí obě provozovny', o.length === 2, JSON.stringify(o.map(x => x.location_name)));
  check('nabídky: cena 3 listy × 1,5 = 4,5 → doplněno na min. 30 Kč, provize 10 % = 3 Kč', o[0] && o[0].price_print === 4.5 && o[0].price_min_fill === 25.5 && o[0].total === 30
    && o[0].commission_pct === 10 && o[0].commission_amount === 3, JSON.stringify(o[0] && [o[0].price_print, o[0].price_min_fill, o[0].total, o[0].commission_pct, o[0].commission_amount]));
  check('nabídky: auto_accept=false, nepropagováno', o[0] && o[0].auto_accept === false && o[0].promoted === false && o[0].highlighted === false);
  const offE = (await new Client().post('/api/offers', { files: [key], color: 'color', sides: 'duplex', paper_size: 'A3', paper_weight: 120, binding: 'ring', copies: 2, express: true })).data;
  const e = offE.offers.find(x => x.printer_id === NEW.id);
  // A3 120 barva oboustranně: 3 str → 2 listy/kopie × 2 = 4 listy × 12.75 = 51; vazba 2 × 25.5 = 51; expres 40 % ze 102 = 40.8; celkem 142.8
  check('nabídky: expres (staré express:true) A3 barva duplex + vazba = 142,80 Kč, 3 h', e && e.total === 142.8 && e.hours === 3 && e.express_pct === 40, JSON.stringify(e && [e.price_print, e.price_binding, e.price_express, e.total, e.hours]));
  const offS = (await new Client().post('/api/offers', { files: [key], color: 'color', sides: 'duplex', paper_size: 'A3', paper_weight: 120, binding: 'ring', copies: 2, speed: 'super' })).data;
  const s = offS.offers.find(x => x.printer_id === NEW.id);
  check('nabídky: super expres – 1 h, příplatek 100 % (102 → 204 Kč)', s && s.hours === 1 && s.express_pct === 100 && s.price_express === 102 && s.total === 204, JSON.stringify(s && [s.hours, s.express_pct, s.price_express, s.total]));
  const offX = (await new Client().post('/api/offers', { files: [key], ...BASE_SPEC, binding: 'thermal', extras: { emboss: 1, laminate: 2 } })).data;
  const x = offX.offers.find(y => y.printer_id === NEW.id);
  // 3 listy × 1.5 = 4.5; termovazba 40; ražba 60 + 2 × laminace 15.5 = 91 → 135.5
  check('nabídky: termovazba 40 + doplňky (ražba 60, 2× laminace 15,50) = 135,50 Kč', x && x.price_binding === 40 && x.price_extras === 91 && x.total === 135.5,
    JSON.stringify(x && [x.price_print, x.price_binding, x.price_extras, x.extras, x.total]));
  const offHard = (await new Client().post('/api/offers', { files: [key], ...BASE_SPEC, binding: 'hard' })).data;
  check('nabídky: pevnou vazbu tiskárna nenabízí → bez nabídky', !offHard.offers.some(y => y.printer_id === NEW.id));
  const ord = await createOrder(NEW.id, { locationId: NEW.locA });
  NEW.order = ord;
  check('objednávka u nové tiskárny vytvořena a zaplacena (bez automatického přijetí)', (await custGet(ord)).data.status === 'paid');
  const myOrders = (await c.get('/api/printer/orders')).data;
  check('nová tiskárna vidí objednávku v Aktivních', myOrders.some(y => y.code === ord.code));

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
  const off2 = (await new Client().post('/api/offers', { files: [await upload(1)] })).data.offers.filter(y => y.printer_id === NEW.id);
  check('deaktivovaná provozovna není v nabídkách', off2.length === 1 && off2[0].location_id === NEW.locB);
  const ordState = await c.get('/api/printer/orders/' + ord.code);
  check('objednávka na deaktivované provozovně je stále dostupná', ordState.status === 200 && ordState.data.location && ordState.data.location.id === NEW.locA);

  // zveřejněná tiskárna smí odebrat povinné údaje? (readiness se kontroluje i při změně profilu)
  const clr = await c.put('/api/printer/profile', { bank_account: '', email: '' });
  const st = (await c.get('/api/printer/profile')).data;
  check('zveřejněná tiskárna nesmí zůstat aktivní bez bankovního účtu / e-mailu (nebo je změna odmítnuta)',
    clr.status === 400 || st.status !== 'active', `status=${st.status}, missing=${JSON.stringify(st.missing)}`);
  await c.put('/api/printer/profile', { bank_account: ACC.cz, email: NEW.email });
  if ((await c.get('/api/printer/profile')).data.status !== 'active') await c.post('/api/printer/publish');
  check('tiskárna je opět zveřejněna', (await c.get('/api/printer/profile')).data.status === 'active');
  await page.context().close();
}

// ---------------------------------------------------------------- v2: provoz a dostupnost
async function testProvoz(page) {
  const c = await owner();
  await tab(page, 'provoz');
  await page.waitForSelector('#opf');
  check('provoz (UI): formulář s pozastavením, automatickým přijímáním a kapacitou',
    !!(await page.$('#paused')) && !!(await page.$('#auto_accept')) && !!(await page.$('#daily_capacity_sheets')) && !!(await page.$('#clf')));

  // automatické přijímání
  await page.check('#auto_accept');
  await clearToasts(page);
  await page.click('#opf button.primary');
  check('provoz (UI): uložení automatického přijímání → toast', /Nastavení uloženo/.test(await lastToast(page) || ''));
  check('provoz: auto_accept=1 v profilu', (await c.get('/api/printer/profile')).data.auto_accept === 1);
  const oa = await createOrder(NEW.id, { locationId: NEW.locB });
  check('auto_accept: nabídka hlásí auto_accept=true', oa.offer.auto_accept === true);
  check('auto_accept: zaplacená objednávka přejde rovnou do „Přijato – tiskne se“', (await custGet(oa)).data.status === 'accepted', (await custGet(oa)).data.status);
  const oaH = (await c.get('/api/printer/orders/' + oa.code)).data.history || [];
  check('auto_accept: v historii je přechod paid → accepted od „automatické přijetí“', oaH.some(h => h.action === 'order.status' && /automatické přijetí/.test(h.actor_label || '') && /"to":"accepted"/.test(h.details || '')),
    JSON.stringify(oaH.map(h => [h.action, h.actor_label])));
  await tab(page, 'provoz');
  await page.uncheck('#auto_accept');
  await page.click('#opf button.primary');
  await page.waitForTimeout(400);
  check('provoz: auto_accept vypnuto', (await c.get('/api/printer/profile')).data.auto_accept === 0);
  const ob = await createOrder(NEW.id, { locationId: NEW.locB });
  check('bez auto_accept: zaplacená objednávka zůstává „Zaplaceno“', (await custGet(ob)).data.status === 'paid');
  NEW.paidOrder = ob;

  // denní kapacita
  await tab(page, 'provoz');
  await page.fill('#daily_capacity_sheets', '3');
  await page.click('#opf button.primary');
  await page.waitForTimeout(400);
  const prof = (await c.get('/api/printer/profile')).data;
  check('provoz: denní kapacita 3 listy uložena', prof.daily_capacity_sheets === 3);
  // ve frontě (paid + accepted) jsou už 4 listy → kapacita překročena
  const capStd = (await offersFor({})).find(x => x.printer_id === NEW.id);
  check('kapacita: plná fronta → standardní termín +24 h, capacity_full', capStd && capStd.capacity_full === true && capStd.hours === prof.standard_hours + 24,
    JSON.stringify(capStd && [capStd.capacity_full, capStd.hours, prof.standard_hours]));
  const capEx = (await offersFor({ speed: 'express' })).find(x => x.printer_id === NEW.id);
  check('kapacita: plná fronta → expres se nenabízí', !capEx);
  await tab(page, 'provoz');
  await page.fill('#daily_capacity_sheets', '0');
  await page.click('#opf button.primary');
  await page.waitForTimeout(400);
  const noCap = (await offersFor({ speed: 'express' })).find(x => x.printer_id === NEW.id);
  check('kapacita 0 = bez omezení → expres znovu nabízen, capacity_full=false', noCap && noCap.capacity_full === false && noCap.hours === 3, JSON.stringify(noCap && [noCap.capacity_full, noCap.hours]));

  // pozastavení příjmu objednávek
  await tab(page, 'provoz');
  await page.check('#paused');
  await page.click('#opf button.primary');
  await page.waitForSelector('#unpause', { timeout: 4000 }).catch(() => {});
  check('pozastavení (UI): banner „Dočasně nepřijímáte nové objednávky“ s tlačítkem', /Dočasně nepřijímáte nové objednávky/.test(await page.textContent('#banner')) && !!(await page.$('#unpause')));
  check('pozastavení: tiskárna není v nabídkách', !(await offersFor({})).some(x => x.printer_id === NEW.id));
  const pubP = (await new Client().get('/api/printers/' + NEW.id)).data;
  check('pozastavení: veřejný detail hlásí paused=true (zůstává v katalogu)', pubP.paused === true);
  const keyP = await upload(1);
  const ordP = await new Client().post('/api/orders', { files: [keyP], ...BASE_SPEC, location_id: NEW.locB, email: `p.${RUN}@example.com`, phone: '+420 777 123 456', consent: true, payment_method: 'card' });
  check('pozastavení: POST /api/orders u pozastavené tiskárny → 400', ordP.status === 400 && /nepřijímá/.test(ordP.data.error || ''), JSON.stringify(ordP.data));
  await clearToasts(page);
  await page.click('#unpause');
  check('pozastavení (UI): „Znovu přijímat objednávky“ → toast', /Opět přijímáte/.test(await lastToast(page) || ''));
  await page.waitForTimeout(300);
  check('pozastavení zrušeno: paused=0, tiskárna znovu v nabídkách', (await c.get('/api/printer/profile')).data.paused === 0 && (await offersFor({})).some(x => x.printer_id === NEW.id));

  // mimořádné uzavření
  await tab(page, 'provoz');
  const d0 = pragueDate(0), d2 = pragueDate(2);
  await page.fill('#c_from', d0);
  await page.fill('#c_to', d2);
  await page.selectOption('#c_loc', String(NEW.locB));
  await page.fill('#c_note', 'QA dovolená <img src=x onerror="window.__xss=4">');
  await clearToasts(page);
  await page.click('#clf button');
  check('uzavření (UI): uloženo', /Uzavření uloženo/.test(await lastToast(page) || ''));
  await page.waitForTimeout(400);
  const cl = (await c.get('/api/printer/closures')).data.find(x => x.date_from === d0 && x.date_to === d2);
  check('uzavření: API – datum od/do, provozovna B', cl && cl.location_id === NEW.locB, JSON.stringify(cl));
  const ptxt = await text(page);
  check('uzavření (UI): v tabulce „právě teď“, poznámka escapována (bez XSS)', /právě teď/.test(ptxt) && ptxt.includes('<img src=x') && (await page.evaluate(() => window.__xss)) === undefined);
  const pubC = (await new Client().get('/api/printers/' + NEW.id)).data;
  check('uzavření: veřejný detail tiskárny obsahuje uzavření', (pubC.closures || []).some(x => x.date_from === d0 && x.date_to === d2 && x.location_id === NEW.locB));
  const offC = (await offersFor({})).find(x => x.printer_id === NEW.id && x.location_id === NEW.locB);
  const readyDay = offC && offC.ready_at && new Date(offC.ready_at).toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
  check('uzavření: termín vyhotovení se posune za konec uzavření', !!readyDay && readyDay > d2, `${readyDay} vs ${d2}`);
  const badC = [
    ['do před od', { date_from: d2, date_to: d0 }], ['neplatné datum', { date_from: '2026-13-40', date_to: '2026-13-41' }],
    ['chybí datum', { date_from: '', date_to: d2 }], ['cizí provozovna', { date_from: d0, date_to: d2, location_id: 1 }]];
  for (const [label, body] of badC) {
    const r = await c.post('/api/printer/closures', body);
    if (r.status === 200) await c.del('/api/printer/closures/' + r.data.id);
    check(`API uzavření: ${label} → 400`, r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
  }
  const t2 = await new Client().login('tiskarna2@demo.cmyk.cz', 'demo1234');
  check('API uzavření: cizí tiskárna nemůže smazat → 404', (await t2.del('/api/printer/closures/' + cl.id)).status === 404);
  check('API uzavření: cizí tiskárna jej nevidí', !(await t2.get('/api/printer/closures')).data.some(x => x.id === cl.id));
  page._dialogAnswers.push(true);
  await clearToasts(page);
  await page.click(`[data-delc="${cl.id}"]`);
  check('uzavření (UI): smazání → „Smazáno.“', /Smazáno/.test(await lastToast(page) || ''));
  check('uzavření: po smazání není v API', !(await c.get('/api/printer/closures')).data.some(x => x.id === cl.id));
}

// ---------------------------------------------------------------- v2: konto tiskárny (provize, brána, QR dluh)
async function testLedger(page) {
  const c = await owner();
  const acc0 = (await c.get('/api/printer/account')).data;
  check('konto: po samých platbách kartou je zůstatek 0 (provize stržena bránou)', acc0.balance === 0, JSON.stringify(acc0.entries && acc0.entries.slice(0, 6)));
  check('konto: limit dluhu 1000 Kč, práh vyúčtování 300 Kč, VS předplatného 9 + ID', acc0.credit_limit === 1000 && acc0.settlement_threshold === 300 && acc0.topup && acc0.topup.vs === '9' + String(NEW.id).padStart(9, '0') && !!acc0.topup.iban,
    JSON.stringify([acc0.credit_limit, acc0.settlement_threshold, acc0.topup]));
  const o0 = (await c.get('/api/printer/orders/' + NEW.order.code)).data;
  check('karta bez dluhu (příklad A): provize 10 %, brána strhne jen provizi, zbytek tiskárně',
    o0.commission_amount === round2(o0.total * 0.1) && o0.withheld_amount === o0.commission_amount && o0.payout_amount === round2(o0.total - o0.commission_amount),
    JSON.stringify([o0.total, o0.commission_amount, o0.withheld_amount, o0.payout_amount]));
  const e0 = acc0.entries.filter(e => e.order_code === NEW.order.code);
  check('konto: zápisy objednávky kartou = provize (−) a strženo bránou (+)', e0.some(e => e.type === 'commission' && e.amount === -o0.commission_amount)
    && e0.some(e => e.type === 'split_withheld' && e.amount === o0.commission_amount && /Strženo platební bránou/.test(e.label)), JSON.stringify(e0));

  // QR platba – provize zůstává jako dluh
  const q1 = await createOrder(NEW.id, { method: 'qr', transfer: true, locationId: NEW.locB });
  const q1o = (await c.get('/api/printer/orders/' + q1.code)).data;
  check('QR objednávka: zaplacena převodem, nic nestrženo, celá částka tiskárně', q1o.status === 'paid' && q1o.payment_method === 'qr' && q1o.withheld_amount === 0 && q1o.payout_amount === q1o.total,
    JSON.stringify([q1o.status, q1o.payment_method, q1o.withheld_amount, q1o.payout_amount]));
  const acc1 = (await c.get('/api/printer/account')).data;
  check('konto po QR objednávce: zůstatek = −provize (dluh)', acc1.balance === -q1o.commission_amount, `${acc1.balance} vs −${q1o.commission_amount}`);
  check('konto po QR objednávce: jen zápis provize, žádné stržení', acc1.entries.filter(e => e.order_code === q1.code).map(e => e.type).join() === 'commission');
  check('profil: balance odpovídá kontu', (await c.get('/api/printer/profile')).data.balance === acc1.balance);

  // karta: brána strhne provizi + starší dluh (příklad B)
  const k1 = await createOrder(NEW.id, { locationId: NEW.locB });
  const k1o = (await c.get('/api/printer/orders/' + k1.code)).data;
  check('karta se starším dluhem: strženo = provize + dluh z QR, zbytek tiskárně',
    k1o.withheld_amount === round2(k1o.commission_amount + q1o.commission_amount) && k1o.payout_amount === round2(k1o.total - k1o.withheld_amount),
    JSON.stringify([k1o.total, k1o.commission_amount, k1o.withheld_amount, k1o.payout_amount]));
  check('konto po platbě kartou: zůstatek opět 0', (await c.get('/api/printer/account')).data.balance === 0);
  NEW.k1 = k1;
  // UI – detail objednávky vysvětluje stržení
  await tab(page, 'orders');
  await page.click('[data-scope="all"]');
  await page.waitForSelector(`tr[data-code="${k1.code}"]`, { timeout: 5000 });
  await page.click(`tr[data-code="${k1.code}"]`);
  await page.waitForSelector('#dlg[open] .dlg-body');
  const dk = await text(page, '#dlg');
  check('detail (UI): „brána strhla … (provize této objednávky a starší dluh z konta)“ a vyplacená částka',
    dk.includes('strhla ' + norm(money(k1o.withheld_amount))) && /a starší dluh z konta/.test(dk) && dk.includes(norm(money(k1o.payout_amount))), dk.slice(dk.indexOf('Platba a výplata'), dk.indexOf('Platba a výplata') + 300));
  check('detail (UI): rozpis ceny s provizí CMYK.cz (10 %)', /Provize CMYK\.cz \(10 %\)/.test(dk) && /Doplatek do minimální ceny objednávky/.test(dk));
  await closeDlg(page);
  await page.click(`tr[data-code="${q1.code}"]`);
  await page.waitForSelector('#dlg[open] .dlg-body');
  check('detail QR (UI): „Celá částka přišla přímo na váš účet … zůstává na kontě jako dluh“', /Celá částka přišla přímo na váš účet/.test(await text(page, '#dlg')) && /zůstává na kontě jako dluh/.test(await text(page, '#dlg')));
  await closeDlg(page);

  // storno zaplacené objednávky kartou – vrácení provize i strženého
  const k2 = await createOrder(NEW.id, { locationId: NEW.locB });
  const cn = await c.post(`/api/printer/orders/${k2.code}/action`, { action: 'cancel', reason: 'QA storno' });
  const accS = (await c.get('/api/printer/account')).data;
  const eS = accS.entries.filter(e => e.order_code === k2.code).map(e => `${e.type}:${e.amount}`).sort();
  check('storno platby kartou: vrácení provize (+) a vrácení strženého zákazníkovi (−), zůstatek 0',
    cn.status === 200 && accS.balance === 0 && eS.includes('commission_reversal:3') && eS.includes('split_refund:-3') && eS.includes('commission:-3') && eS.includes('split_withheld:3'), JSON.stringify([cn.data, accS.balance, eS]));

  // QR potvrzená tiskárnou → dluh zůstává (podklad pro vyúčtování pod prahem)
  const q2 = await createOrder(NEW.id, { method: 'qr', locationId: NEW.locB });
  const cardConfirm = await createOrder(NEW.id, { method: 'card', pay: false, locationId: NEW.locB });
  const ccr = await c.post(`/api/printer/orders/${cardConfirm.code}/action`, { action: 'confirm_payment' });
  check('confirm_payment u nezaplacené objednávky KARTOU → 409', ccr.status === 409, JSON.stringify(ccr.data));
  await c.post(`/api/printer/orders/${cardConfirm.code}/action`, { action: 'cancel', reason: 'QA úklid' });
  const conf = await c.post(`/api/printer/orders/${q2.code}/action`, { action: 'confirm_payment' });
  const q2o = (await c.get('/api/printer/orders/' + q2.code)).data;
  const acc2 = (await c.get('/api/printer/account')).data;
  check('QR potvrzená tiskárnou: stav Zaplaceno, dluh = provize', conf.status === 200 && q2o.status === 'paid' && acc2.balance === -q2o.commission_amount, JSON.stringify([conf.data, acc2.balance]));
  NEW.debt = -acc2.balance;

  // UI – konto
  await tab(page, 'account');
  await page.waitForSelector('.balance-big', { timeout: 5000 }).catch(() => {});
  const at = await text(page);
  check('konto (UI): zůstatek se znaménkem a „Dluh vůči CMYK.cz – pod prahem vyúčtování“',
    norm(await page.textContent('.balance-big').catch(() => '')).includes(norm(money(acc2.balance))) && /Dluh vůči CMYK\.cz/.test(at) && /pod prahem vyúčtování/.test(at),
    norm(await page.textContent('.balance-big').catch(() => '')));
  check('konto (UI): limit dluhu 1 000 Kč a práh 300 Kč', at.includes(norm(money(1000))) && at.includes(norm(money(300))));
  check('konto (UI): pohyby obsahují provize, stržení bránou, vrácení i odkazy na objednávky',
    /Provize z objednávky/.test(at) && /Strženo platební bránou z platby kartou/.test(at) && /Vrácení provize/.test(at) && !!(await page.$(`#content [data-open="${q2.code}"]`)));
  check('konto (UI): „Tento měsíc“ – změna zůstatku za měsíc', /Změna zůstatku za měsíc/.test(at));
  const qrImg = await page.$eval('#tuQr', i => i.getAttribute('src')).catch(() => '');
  check('konto (UI): QR pro předplacení s částkou', /topup-qr\.png\?amount=\d+/.test(qrImg), qrImg);
  await page.click(`#content [data-open="${q2.code}"]`);
  await page.waitForSelector('#dlg[open] .dlg-body', { timeout: 4000 }).catch(() => {});
  check('konto (UI): klik na kód objednávky otevře detail', (await text(page, '#dlg')).includes(q2.code));
  await closeDlg(page);
}

// ---------------------------------------------------------------- v2: měsíční vyúčtování (pod prahem)
async function testStatements(page) {
  const c = await owner();
  const admin = await new Client().login(ADMIN.email, ADMIN.password);
  const period = new Date().toISOString().slice(0, 7);
  const acc = (await c.get('/api/printer/account')).data;
  const sum = types => round2(acc.entries.filter(e => types.includes(e.type)).reduce((a, e) => a + e.amount, 0));
  const noForce = await admin.post('/api/admin/invoices', { printer_id: NEW.id, period });
  check('vyúčtování: běžící měsíc bez force → 400', noForce.status === 400);
  const r = await admin.post('/api/admin/invoices', { printer_id: NEW.id, period, force: true });
  const inv = r.data;
  check('vyúčtování: dluh pod prahem 300 Kč → stav settled, nic k úhradě, zůstatek po < 0', r.status === 200 && inv.status === 'settled' && inv.amount_due === 0 && inv.balance_after === acc.balance && acc.balance < 0,
    JSON.stringify(inv).slice(0, 300));
  check('vyúčtování: provize a stržené částky odpovídají kontu', inv.commission_amount === -sum(['commission', 'commission_reversal']) && inv.withheld_amount === sum(['split_withheld', 'split_refund']),
    JSON.stringify([inv.commission_amount, -sum(['commission', 'commission_reversal']), inv.withheld_amount, sum(['split_withheld', 'split_refund'])]));
  const mine = (await c.get('/api/printer/invoices')).data;
  check('tiskárna vidí své vyúčtování (GET /invoices)', Array.isArray(mine) && mine.some(i => i.id === inv.id && i.status === 'settled' && i.balance_after < 0));
  const t2 = await new Client().login('tiskarna2@demo.cmyk.cz', 'demo1234');
  check('cizí tiskárna vyúčtování nevidí', !(await t2.get('/api/printer/invoices')).data.some(i => i.id === inv.id));
  await tab(page, 'profile'); await tab(page, 'account');
  await page.waitForSelector('.balance-big', { timeout: 5000 }).catch(() => {});
  const at = await text(page);
  check('konto (UI): vyúčtování s dluhem pod prahem → „pod prahem – převedeno do dalšího měsíce“', at.includes(inv.number) && /pod prahem – převedeno do dalšího měsíce/.test(at), at.slice(at.indexOf('Měsíční vyúčtování'), at.indexOf('Měsíční vyúčtování') + 400));
  check('konto (UI): pohyby zahrnuté do vyúčtování mají štítek „vyúčtováno“', /vyúčtováno/.test(at));
  check('konto (UI): žádná výzva k úhradě', !/Úhradu pošlete na účet/.test(at));
  NEW.invoice = inv;
}

// ---------------------------------------------------------------- v2: propagace + předplacení kreditu
async function testBoostsAndTopup(page) {
  const c = await owner();
  const b0 = (await c.get('/api/printer/boosts')).data;
  check('propagace: ceny TOP 490 / zvýraznění 190 Kč, 30 dní, limit dluhu 1000', b0.prices && b0.prices.top === 490 && b0.prices.highlight === 190 && b0.days === 30 && b0.credit_limit === 1000, JSON.stringify(b0.prices));
  check('propagace: města jen s aktivní provozovnou (Brno, 0/2 obsazeno)', b0.cities.length === 1 && b0.cities[0].city === 'Brno' && b0.cities[0].taken === 0 && b0.cities[0].slots === 2, JSON.stringify(b0.cities));
  const start = b0.balance;
  await tab(page, 'boosts');
  await page.waitForSelector('#buyHl', { timeout: 5000 });
  check('propagace (UI): zůstatek a „Můžete utratit“', (await text(page)).includes(norm(money(start))) && (await text(page)).includes(norm(money(1000 + start))));
  await page.selectOption('#topCity', 'Brno');
  await page.click('#buyTop');
  await page.waitForSelector('#dlg[open] #buyOk');
  const dt1 = await text(page, '#dlg');
  check('propagace (UI): potvrzení s cenou, zůstatkem po nákupu a označením „Propagováno“', dt1.includes('TOP pozici ve městě Brno') && dt1.includes(norm(money(start - 490))) && /Propagováno/.test(dt1));
  await clearToasts(page);
  await page.click('#buyOk');
  check('propagace (UI): TOP Brno zakoupena', /Propagace zakoupena/.test(await lastToast(page) || ''));
  const b1 = (await c.get('/api/printer/boosts')).data;
  check('propagace: TOP Brno aktivní, zůstatek −490, zápis na kontě', b1.balance === round2(start - 490) && b1.boosts.some(x => x.plan === 'top' && x.city === 'Brno' && x.status === 'active')
    && (await c.get('/api/printer/account')).data.entries.some(e => e.type === 'boost' && e.amount === -490), JSON.stringify([b1.balance, b1.boosts]));
  const offB = (await offersFor({})).find(x => x.printer_id === NEW.id);
  check('propagace: nabídka v Brně má promoted=true', offB && offB.promoted === true);
  const dupTop = await c.post('/api/printer/boosts', { plan: 'top', city: 'brno' });
  check('propagace: druhá TOP pozice ve stejném městě → 409', dupTop.status === 409, JSON.stringify(dupTop.data));
  await page.waitForTimeout(300);
  check('propagace (UI): Brno v nabídce měst jako „již máte“', /Brno – již máte/.test(await text(page)));
  await page.click('#buyHl');
  await page.waitForSelector('#dlg[open] #buyOk');
  await clearToasts(page);
  await page.click('#buyOk');
  check('propagace (UI): zvýraznění zakoupeno', /Propagace zakoupena/.test(await lastToast(page) || ''));
  const b2 = (await c.get('/api/printer/boosts')).data;
  check('propagace: zvýraznění −190', b2.balance === round2(start - 680), String(b2.balance));
  check('propagace: nabídky mají highlighted=true', ((await offersFor({})).find(x => x.printer_id === NEW.id) || {}).highlighted === true);
  check('propagace: druhé zvýraznění → 409', (await c.post('/api/printer/boosts', { plan: 'highlight' })).status === 409);
  check('propagace: neplatný typ → 400', (await c.post('/api/printer/boosts', { plan: 'gold' })).status === 400);
  check('propagace: TOP ve městě bez provozovny (Plzeň) → 400', (await c.post('/api/printer/boosts', { plan: 'top', city: 'Plzeň' })).status === 400);

  // nová provozovna v Olomouci → TOP by překročila limit dluhu
  const lo = await c.post('/api/printer/locations', { name: 'QA Olomouc', street: 'Horní náměstí 1', city: 'Olomouc', lat: 49.5938, lng: 17.2509, hours: { 1: '08:00-17:00' } });
  NEW.locO = lo.data.id;
  await tab(page, 'account'); await tab(page, 'boosts');
  await page.waitForSelector('#topCity');
  await page.selectOption('#topCity', 'Olomouc');
  await page.click('#buyTop');
  await page.waitForSelector('#dlg[open] #buyOk');
  check('propagace (UI): upozornění „Překročili byste limit dluhu“', /Překročili byste limit dluhu/.test(await text(page, '#dlg')));
  await clearToasts(page);
  await page.click('#buyOk');
  const limErr = await lastToast(page, { err: true });
  check('propagace (UI): nákup nad limit dluhu → chyba „není dostatek prostředků“', /není dostatek prostředků/.test(limErr || ''), limErr);
  await closeDlg(page);
  const lim = await c.post('/api/printer/boosts', { plan: 'top', city: 'Olomouc' });
  check('API propagace: nad limit dluhu → 402', lim.status === 402, JSON.stringify(lim.data));
  check('propagace: zamítnutý nákup nemění zůstatek', (await c.get('/api/printer/account')).data.balance === round2(start - 680));

  // předplacení kreditu
  const qr = await c.raw('/api/printer/account/topup-qr.png?amount=500');
  check('předplatné: topup-qr.png → PNG', qr.status === 200 && /image\/png/.test(qr.headers.get('content-type') || '') && isPng(qr.buf), `${qr.status} ${qr.headers.get('content-type')}`);
  for (const v of [50, 200000, 'abc']) {
    const r = await c.post('/api/printer/account/topup-simulate', { amount: v });
    check(`předplatné: simulace částky ${v} → 400`, r.status === 400);
  }
  await tab(page, 'account');
  await page.waitForSelector('#tuAmount');
  await page.fill('#tuAmount', '500');
  await page.waitForFunction(() => /amount=500$/.test(document.querySelector('#tuQr').getAttribute('src')), null, { timeout: 3000 }).catch(() => {});
  check('předplatné (UI): QR se přepočítá na zadanou částku', /amount=500$/.test(await page.$eval('#tuQr', i => i.getAttribute('src'))));
  check('předplatné (UI): QR obrázek se načte', await page.$eval('#tuQr', i => i.complete && i.naturalWidth > 0).catch(() => false));
  page._dialogAnswers.push(true);
  await clearToasts(page);
  await page.click('#tuSim');
  const tt = await lastToast(page);
  check('předplatné (UI): DEMO připsání 500 Kč → toast se zůstatkem', /Připsáno 500,00/.test(norm(tt)) && norm(tt).includes(norm(money(start - 180))), tt);
  const accT = (await c.get('/api/printer/account')).data;
  check('předplatné: zůstatek +500, zápis „Předplacení kreditu“ s VS', accT.balance === round2(start - 180) && accT.entries.some(e => e.type === 'topup' && e.amount === 500 && e.ref === 'VS ' + accT.topup.vs));
  const ok = await c.post('/api/printer/boosts', { plan: 'top', city: 'Olomouc' });
  check('propagace: po předplacení lze TOP Olomouc koupit', ok.status === 200 && ok.data.balance === round2(start - 670), JSON.stringify(ok.data));
}

// ---------------------------------------------------------------- v2: akce a slevy
async function testPromotions(page) {
  const c = await owner();
  await tab(page, 'promos');
  await page.click('#addPromo');
  await page.waitForSelector('#dlg[open] #pmf');
  await page.fill('#pm_name', 'QA Sleva 10 % <img src=x onerror="window.__xss=5">');
  await page.fill('#pm_value', '10');
  await page.selectOption('#pm_kind', 'percent');
  await clearToasts(page);
  await page.click('#pmf button.primary');
  check('akce (UI): uložena', /Akce uložena/.test(await lastToast(page) || ''));
  await page.waitForTimeout(400);
  const list = (await c.get('/api/printer/promotions')).data;
  const auto = list.find(p => p.name.startsWith('QA Sleva 10 %'));
  check('akce: API – 10 %, bez kódu, aktivní', auto && auto.kind === 'percent' && auto.value === 10 && auto.code === null && auto.active === 1, JSON.stringify(auto));
  const pt = await text(page);
  check('akce (UI): v tabulce „automaticky“, stav aktivní, název escapován', /automaticky/.test(pt) && pt.includes('<img src=x') && (await page.evaluate(() => window.__xss)) === undefined);
  const oa = (await offersFor({})).find(x => x.printer_id === NEW.id);
  check('akce: automatická sleva 10 % z 30 Kč → 27 Kč, provize ze zlevněné ceny 2,70', oa && oa.discount_printer === 3 && oa.total === 27 && oa.commission_amount === 2.7, JSON.stringify(oa && [oa.discount_printer, oa.total, oa.commission_amount]));
  const pubP = (await new Client().get('/api/printers/' + NEW.id)).data;
  check('akce: zveřejněna v detailu tiskárny', (pubP.promotions || []).some(p => /QA Sleva 10 %/.test(p.name || p.label || JSON.stringify(p))), JSON.stringify(pubP.promotions).slice(0, 200));
  // deaktivace přes UI
  await page.click(`[data-toggle="${auto.id}"]`);
  await page.waitForTimeout(500);
  check('akce (UI): deaktivace', (await c.get('/api/printer/promotions')).data.find(p => p.id === auto.id).active === 0);
  check('akce: neaktivní akce se neuplatní', ((await offersFor({})).find(x => x.printer_id === NEW.id) || {}).discount_printer === 0);

  // akce s kódem
  const code = ('QA' + RUN).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const pc = await c.post('/api/printer/promotions', { name: 'QA kód −5 Kč', kind: 'fixed', value: '5', code: code.toLowerCase(), min_total: 20 });
  check('akce s kódem: vytvořena (kód převeden na velká písmena)', pc.status === 200 && (await c.get('/api/printer/promotions')).data.some(p => p.id === pc.data.id && p.code === code), JSON.stringify(pc.data));
  const noCoupon = (await offersFor({})).find(x => x.printer_id === NEW.id);
  check('akce s kódem: bez kódu se neuplatní', noCoupon && noCoupon.discount_printer === 0);
  const withCoupon = (await offersFor({}, { coupon: code })).find(x => x.printer_id === NEW.id);
  check('akce s kódem: s kódem −5 Kč (30 → 25)', withCoupon && withCoupon.discount_printer === 5 && withCoupon.total === 25, JSON.stringify(withCoupon && [withCoupon.discount_printer, withCoupon.total]));
  const used = await createOrder(NEW.id, { locationId: NEW.locB, coupon: code });
  check('akce s kódem: objednávka 25 Kč, použito 1×', used.total === 25 && (await c.get('/api/printer/promotions')).data.find(p => p.id === pc.data.id).used_count === 1);
  // validace
  const bad = async (label, body, status = 400) => {
    const r = await c.post('/api/printer/promotions', { name: 'QA V', kind: 'percent', value: 5, ...body });
    if (r.status === 200) await c.del('/api/printer/promotions/' + r.data.id);
    check(`API akce: ${label} → ${status}`, r.status === status, `${r.status} ${JSON.stringify(r.data)}`);
  };
  await bad('chybí název', { name: '' });
  await bad('sleva 95 %', { value: 95 });
  await bad('sleva 0', { value: 0 });
  await bad('kód s diakritikou „SLEVAČ“', { code: 'SLEVAČ' });
  await bad('kód kratší než 3 znaky', { code: 'AB' });
  await bad('jen hodina od bez do', { hour_from: 8 });
  await bad('hodiny 10–8', { hour_from: 10, hour_to: 8 });
  await bad('platnost do před od', { valid_from: '2026-12-20', valid_to: '2026-12-10' });
  await bad('max. použití 0', { max_uses: 0 });
  await bad('kód již existuje (BRNO50 jiné tiskárny)', { code: 'BRNO50' }, 409);
  const t2 = await new Client().login('tiskarna2@demo.cmyk.cz', 'demo1234');
  check('API akce: cizí tiskárna nemůže upravit → 404', (await t2.put('/api/printer/promotions/' + pc.data.id, { active: false })).status === 404);
  check('API akce: cizí tiskárna nemůže smazat → 404', (await t2.del('/api/printer/promotions/' + pc.data.id)).status === 404);
  const upd = await c.put('/api/printer/promotions/' + pc.data.id, { value: 7, weekdays: [1, 2, 3], hour_from: 0, hour_to: 24 });
  const pAfter = (await c.get('/api/printer/promotions')).data.find(p => p.id === pc.data.id);
  check('API akce: úprava hodnoty, dnů v týdnu a hodin', upd.status === 200 && pAfter.value === 7 && pAfter.weekdays === '1,2,3' && pAfter.hour_from === 0 && pAfter.hour_to === 24 && pAfter.code === code, JSON.stringify(pAfter));
  // smazání: použitá → deaktivace, nepoužitá → smazání (UI)
  const dUsed = await c.del('/api/printer/promotions/' + pc.data.id);
  check('API akce: smazání použité akce → deaktivace', dUsed.status === 200 && dUsed.data.deactivated === true && (await c.get('/api/printer/promotions')).data.find(p => p.id === pc.data.id).active === 0);
  await tab(page, 'promos');
  page._dialogAnswers.push(true);
  await clearToasts(page);
  await page.click(`[data-del="${auto.id}"]`);
  check('akce (UI): smazání nepoužité akce → „Akce smazána.“', /Akce smazána/.test(await lastToast(page) || ''));
  check('akce: nepoužitá akce zmizela z API', !(await c.get('/api/printer/promotions')).data.some(p => p.id === auto.id));
}

// ---------------------------------------------------------------- v2: hodnocení
async function testReviews(page) {
  const c = await owner();
  const k1 = NEW.k1;
  for (const a of ['accept', 'ready', 'picked_up']) await c.post(`/api/printer/orders/${k1.code}/action`, { action: a });
  const rv = await new Client().post(`/api/orders/${k1.code}/review`, { t: k1.token, stars: 2, comment: 'Pomalé <img src=x onerror="window.__xss=6">' });
  check('hodnocení: zákazník ohodnotil po vyzvednutí', rv.status === 200, JSON.stringify(rv.data));
  const mine = (await c.get('/api/printer/reviews')).data;
  const r = mine.find(x => x.order_code === k1.code);
  check('hodnocení: tiskárna je vidí v GET /reviews', !!r && r.stars === 2);
  await tab(page, 'reviews');
  await page.waitForSelector(`[data-rid="${r.id}"]`);
  const rt = await text(page);
  check('hodnocení (UI): komentář escapován (bez XSS)', rt.includes('Pomalé <img src=x') && (await page.evaluate(() => window.__xss)) === undefined);
  await page.click(`[data-rid="${r.id}"] summary`);
  await page.fill(`[data-rid="${r.id}"] [data-reply]`, 'Omlouváme se, <b>zlepšíme se</b>.');
  await clearToasts(page);
  await page.click(`[data-rid="${r.id}"] [data-save]`);
  check('hodnocení (UI): odpověď uložena', /Odpověď uložena/.test(await lastToast(page) || ''));
  await page.waitForTimeout(400);
  const pubR = (await new Client().get(`/api/printers/${NEW.id}/reviews`)).data;
  check('hodnocení: odpověď je veřejně u hodnocení', Array.isArray(pubR) && pubR.some(x => x.reply === 'Omlouváme se, <b>zlepšíme se</b>.'), JSON.stringify(pubR).slice(0, 300));
  check('hodnocení (UI): odpověď zobrazena escapovaně', (await text(page)).includes('Odpověď tiskárny') && (await text(page)).includes('<b>zlepšíme se</b>'));
  const t2 = await new Client().login('tiskarna2@demo.cmyk.cz', 'demo1234');
  check('API hodnocení: cizí tiskárna nemůže odpovědět → 404', (await t2.post(`/api/printer/reviews/${r.id}/reply`, { reply: 'x' })).status === 404);
  check('API hodnocení: cizí tiskárna nemůže nahlásit → 404', (await t2.post(`/api/printer/reviews/${r.id}/report`, { reason: 'x' })).status === 404);
  check('API hodnocení: nahlášení bez důvodu → 400', (await c.post(`/api/printer/reviews/${r.id}/report`, { reason: '  ' })).status === 400);
  // nahlášení přes UI
  await page.click(`[data-rid="${r.id}"] [data-report]`);
  await page.waitForSelector('#dlg[open] #repReason');
  await page.fill('#repReason', 'Zákazník zakázku převzal bez výhrad, hodnocení je nepravdivé.');
  await clearToasts(page);
  await page.click('#repf button');
  check('hodnocení (UI): nahlášeno provozovateli', /nahlášeno/.test(await lastToast(page) || ''));
  await page.waitForTimeout(400);
  const r2 = (await c.get('/api/printer/reviews')).data.find(x => x.id === r.id);
  check('hodnocení: reported=1 s důvodem, tlačítko Nahlásit zmizí', r2.reported === 1 && /nepravdivé/.test(r2.report_reason) && !(await page.$(`[data-rid="${r.id}"] [data-report]`)) && /nahlášeno/.test(await text(page)));
  const admin = await new Client().login(ADMIN.email, ADMIN.password);
  const ar = (await admin.get('/api/admin/reviews?filter=reported')).data;
  check('hodnocení: provozovatel vidí nahlášené hodnocení', JSON.stringify(ar).includes(String(r.id)) && /nepravdivé/.test(JSON.stringify(ar)));
  // smazání odpovědi
  await page.click(`[data-rid="${r.id}"] summary`);
  page._dialogAnswers.push(true);
  await clearToasts(page);
  await page.click(`[data-rid="${r.id}"] [data-delreply]`);
  check('hodnocení (UI): odpověď smazána', /Odpověď smazána/.test(await lastToast(page) || ''));
  check('hodnocení: odpověď odstraněna', (await c.get('/api/printer/reviews')).data.find(x => x.id === r.id).reply === null);
  NEW.review = r;
}

// ---------------------------------------------------------------- v2: uživatelé a obsluha (staff)
async function testUsers(page) {
  const c = await owner();
  const STAFF = { email: `qa.obsluha.${RUN}@example.com`, password: 'Obsluha-QA-1' };
  await tab(page, 'users');
  await page.waitForSelector('#uf');
  check('uživatelé (UI): vlastník je v seznamu s označením „vy“', (await text(page)).includes(NEW.email) && /vy/.test(await text(page)));
  await page.fill('#u_name', 'QA Obsluha');
  await page.fill('#u_email', STAFF.email);
  await page.fill('#u_pw', STAFF.password);
  await page.selectOption('#u_role', 'staff');
  await clearToasts(page);
  await page.click('#uf button.primary');
  check('uživatelé (UI): obsluha vytvořena', /Uživatel vytvořen/.test(await lastToast(page) || ''));
  await page.waitForTimeout(400);
  const users = (await c.get('/api/printer/users')).data;
  const su = users.find(u => u.email === STAFF.email);
  check('uživatelé: API – role staff, aktivní', su && su.printer_role === 'staff' && su.active === 1, JSON.stringify(su));
  check('uživatelé: duplicitní e-mail → 409', (await c.post('/api/printer/users', { email: STAFF.email, password: 'Heslo12345' })).status === 409);
  check('uživatelé: krátké heslo → 400', (await c.post('/api/printer/users', { email: 'x.' + STAFF.email, password: 'kratke' })).status === 400);
  check('uživatelé: neplatný e-mail → 400', (await c.post('/api/printer/users', { email: 'x@', password: 'Heslo12345' })).status === 400);
  const meId = users.find(u => u.email === NEW.email).id;
  check('uživatelé: vlastník nemůže zablokovat sám sebe → 400', (await c.put('/api/printer/users/' + meId, { active: false })).status === 400);
  check('uživatelé: vlastník si nemůže odebrat roli vlastníka → 400', (await c.put('/api/printer/users/' + meId, { printer_role: 'staff' })).status === 400);
  const t2 = await new Client().login('tiskarna2@demo.cmyk.cz', 'demo1234');
  check('uživatelé: cizí tiskárna nemůže měnit mého uživatele → 404', (await t2.put('/api/printer/users/' + su.id, { active: false })).status === 404);
  check('uživatelé: cizí tiskárna jej nevidí', !(await t2.get('/api/printer/users')).data.some(u => u.id === su.id));

  const s = await new Client().login(STAFF.email, STAFF.password);
  const sp = (await s.get('/api/printer/profile')).data;
  check('obsluha: profil s my_role=staff a stejnou tiskárnou', sp.my_role === 'staff' && sp.id === NEW.id);
  const forbidden = [
    ['PUT', '/api/printer/profile', { phone: '+420 600 000 000' }], ['POST', '/api/printer/publish', {}], ['POST', '/api/printer/unpublish', {}],
    ['POST', '/api/printer/locations', { name: 'X', street: 'X', city: 'Praha' }], ['PUT', '/api/printer/prices', { items: [] }],
    ['POST', '/api/printer/closures', { date_from: pragueDate(5), date_to: pragueDate(6) }], ['POST', '/api/printer/promotions', { name: 'X', value: 5 }],
    ['POST', '/api/printer/boosts', { plan: 'highlight' }], ['GET', '/api/printer/account'], ['GET', '/api/printer/account/topup-qr.png?amount=500'],
    ['POST', '/api/printer/account/topup-simulate', { amount: 1000 }], ['GET', '/api/printer/invoices'], ['GET', '/api/printer/users'],
    ['POST', '/api/printer/users', { email: 'y.' + STAFF.email, password: 'Heslo12345', printer_role: 'owner' }], ['PUT', `/api/printer/users/${meId}`, { active: false }],
    ['POST', `/api/printer/reviews/${NEW.review ? NEW.review.id : 0}/reply`, { reply: 'x' }],
    ['GET', '/api/printer/boosts'],
  ];
  const balBefore = (await c.get('/api/printer/account')).data.balance;
  const boostsBefore = (await c.get('/api/printer/boosts')).data.boosts.length;
  for (const [m, u, b] of forbidden) {
    const r = await s.req(m, u, b);
    check(`obsluha: ${m} ${u.replace(/\?.*/, '')} → 403`, r.status === 403, `${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
  }
  check('obsluha: odmítnuté finanční akce nic nezměnily (zůstatek, propagace)', (await c.get('/api/printer/account')).data.balance === balBefore
    && (await c.get('/api/printer/boosts')).data.boosts.length === boostsBefore);
  // obsluha smí zpracovávat zakázky
  check('obsluha: GET /orders?scope=board → 200', (await s.get('/api/printer/orders?scope=board')).status === 200);
  const pa = NEW.paidOrder;
  const acc = await s.post(`/api/printer/orders/${pa.code}/action`, { action: 'accept' });
  check('obsluha: přijetí objednávky → 200', acc.status === 200 && acc.data.status === 'accepted', JSON.stringify(acc.data));
  check('obsluha: zpráva zákazníkovi → 200', (await s.post(`/api/printer/orders/${pa.code}/messages`, { body: 'Dobrý den, tiskneme.' })).status === 200);
  check('obsluha: štítek → 200', (await s.get(`/api/printer/orders/${pa.code}/label`)).status === 200);
  check('obsluha: párování výpisu → 200', (await s.post('/api/printer/bank-import', { csv: '2026-12-07;10,00;1999999999;X' })).status === 200);
  check('obsluha: statistiky → 200', (await s.get('/api/printer/stats/detail')).status === 200);
  // UI obsluhy
  const sPage = await newPage();
  await loginUi(sPage, STAFF.email, STAFF.password);
  const tabs = await sPage.$$eval('#nav button[data-tab]', bs => bs.map(b => b.dataset.tab));
  check('obsluha (UI): navigace jen Nástěnka, Seznam, Platby, Statistiky, Hodnocení', tabs.join(',') === 'board,orders,bank,stats,reviews', tabs.join(','));
  check('obsluha (UI): poznámka o roli „obsluha“', /přihlášeni jako obsluha/.test(norm(await sPage.textContent('#nav'))));
  check('obsluha (UI): v banneru není Zveřejnit/Skrýt', !(await sPage.$('#pub')) && !(await sPage.$('#unpub')));
  await sPage.goto(BASE + '/tiskar/#account');
  await sPage.waitForSelector('#nav button.active', { timeout: 5000 }).catch(() => {});
  await sPage.waitForTimeout(400);
  check('obsluha (UI): #account → přesměrováno na Nástěnku', (await sPage.$eval('#nav button.active', b => b.dataset.tab).catch(() => '')) === 'board' && !!(await sPage.$('#board')));
  await sPage.click('#nav button[data-tab="reviews"]'); await sPage.waitForTimeout(500);
  check('obsluha (UI): hodnocení bez formuláře odpovědi', !(await sPage.$('[data-save]')) && /Odpovídat na hodnocení může vlastník účtu/.test(await text(sPage)));
  await sPage.context().close();
  // zablokování obsluhy
  await tab(page, 'users');
  page._dialogAnswers.push(true);
  await clearToasts(page);
  await page.click(`tr[data-uid="${su.id}"] [data-active="0"]`);
  check('uživatelé (UI): obsluha zablokována', /Uživatel zablokován/.test(await lastToast(page) || ''));
  check('zablokovaná obsluha: stávající přihlášení zneplatněno → 401', (await s.get('/api/printer/orders')).status === 401);
  check('zablokovaná obsluha: nové přihlášení odmítnuto', (await new Client().post('/api/auth/login', STAFF)).status !== 200);
}

// ---------------------------------------------------------------- zpracování objednávek (tiskarna3 – bez automatického přijímání)
async function testOrderProcessing() {
  const T = { email: 'tiskarna3@demo.cmyk.cz', password: 'demo1234' };
  const api = await new Client().login(T.email, T.password);
  const prof = (await api.get('/api/printer/profile')).data;
  T.id = prof.id;
  check('tiskarna3: bez automatického přijímání (předpoklad testu)', prof.auto_accept === 0);
  const xss = '<img src=x onerror="window.__xss=1">';
  const o1 = await createOrder(T.id, { note: 'Prosím sešít ' + xss, pages: 4, range: '2-3' });
  const oBoard = await createOrder(T.id, { name: 'Jan ' + xss });
  const oQr = await createOrder(T.id, { method: 'qr' });
  const oCancel = await createOrder(T.id);
  const oInv = await createOrder(T.id);
  const oBank1 = await createOrder(T.id, { method: 'qr', pages: 20 });
  const oBank2 = await createOrder(T.id, { method: 'qr', pages: 10 });
  const oBank3 = await createOrder(T.id, { method: 'qr', pages: 6 });
  const oCardPending = await createOrder(T.id, { method: 'card', pay: false });

  const page = await newPage();
  await loginUi(page, T.email, T.password);
  check('tiskarna3: přihlášení → /tiskar/, výchozí záložka Nástěnka', page.url().includes('/tiskar/') && (await page.$eval('#nav button.active', b => b.dataset.tab).catch(() => '')) === 'board');
  await page.waitForSelector('#board .kanban', { timeout: 5000 });
  check('nástěnka: sloupce Čeká na platbu / Nové / Tiskne se / Hotovo / K vyzvednutí',
    (await page.$$eval('#board .kb-col h3', hs => hs.map(h => h.firstChild.textContent.trim()))).join('|') === 'Čeká na platbu|Nové|Tiskne se|Hotovo|K vyzvednutí');
  check('nástěnka: zaplacená objednávka ve sloupci „Nové“', (await boardColumnOf(page, o1.code)) === 'paid');
  check('nástěnka: QR objednávka ve sloupci „Čeká na platbu“ s VS', (await boardColumnOf(page, oQr.code)) === 'pending_payment'
    && /QR, VS \d{10}/.test(norm(await page.textContent(`#board .kb-card[data-code="${oQr.code}"]`))));
  check('nástěnka: nedokončená platba kartou – bez tlačítka „Platba přišla“', (await boardColumnOf(page, oCardPending.code)) === 'pending_payment'
    && !(await page.$(`#board .kb-card[data-code="${oCardPending.code}"] [data-qa]`)));
  const badge = await page.textContent('#newCount');
  check('nástěnka: badge nových (zaplacených) objednávek ≥ 4', Number(badge) >= 4, badge);
  check('nástěnka: jméno zákazníka escapováno (bez XSS)', (await page.evaluate(() => window.__xss)) === undefined
    && norm(await page.textContent(`#board .kb-card[data-code="${oBoard.code}"] .kb-who`)).includes('<img src=x'));
  // rychlé akce na kartě
  await clearToasts(page);
  await boardQuick(page, oBoard.code, 'accept');
  check('nástěnka: „Přijmout“ → sloupec Tiskne se', (await boardColumnOf(page, oBoard.code)) === 'accepted');
  check('nástěnka: toast „Objednávka přijata.“', /Objednávka přijata/.test(await lastToast(page) || ''));
  await boardQuick(page, oBoard.code, 'done');
  check('nástěnka: „Vytištěno“ → sloupec Hotovo', (await boardColumnOf(page, oBoard.code)) === 'done');
  await boardQuick(page, oBoard.code, 'ready');
  check('nástěnka: „K vyzvednutí“ → sloupec K vyzvednutí', (await boardColumnOf(page, oBoard.code)) === 'ready');
  await boardQuick(page, oBoard.code, 'picked_up');
  check('nástěnka: „Vydáno“ → zmizí ze sloupců, uvedeno ve „Vydáno za posledních 24 hodin“', (await boardColumnOf(page, oBoard.code)) === null
    && !!(await page.$(`#board .kb-foot [data-open="${oBoard.code}"]`)));
  const cb = (await custGet(oBoard)).data;
  check('nástěnka: zákazník vidí stav Vyzvednuto s časovými razítky', cb.status === 'picked_up' && cb.accepted_at && cb.done_at && cb.ready_at && cb.picked_up_at);
  // filtr podle kódu
  await page.fill('#codeQ', oQr.code.toLowerCase());
  await page.waitForTimeout(200);
  check('nástěnka: filtr podle kódu (malými písmeny) zobrazí jen danou objednávku', (await page.$$('#board .kb-card')).length === 1 && (await boardColumnOf(page, oQr.code)) === 'pending_payment');
  await page.fill('#codeQ', '');
  await page.waitForTimeout(200);
  // hledání neexistujícího kódu
  await page.fill('#codeQ', 'ZZZZZZ');
  await clearToasts(page);
  await page.press('#codeQ', 'Enter');
  check('nástěnka: neexistující kód → hláška „nebyla nalezena“', /nebyla nalezena/.test(await lastToast(page, { err: true }) || ''));
  await page.fill('#codeQ', '');
  await page.waitForTimeout(200);

  // detail z nástěnky (klik na kartu)
  await page.click(`#board .kb-card[data-code="${o1.code}"] .kb-sum`);
  await page.waitForSelector('#dlg[open] .dlg-body');
  check('detail: poznámka zákazníka je escapována (bez XSS)', (await page.evaluate(() => window.__xss)) === undefined && (await page.textContent('#dlg')).includes('<img src=x'));
  check('detail: stav Zaplaceno', /Zaplaceno/.test(await dlgStatus(page)));
  const d1 = await text(page, '#dlg');
  check('detail: zvolené strany „2-3 (2 strany z 4)“', /2-3 \(2 strany z 4\)/.test(d1), d1.slice(d1.indexOf('Soubor'), d1.indexOf('Soubor') + 200));
  check('detail: platba kartou – brána strhla provizi', /Platba kartou/.test(d1) && /strhla/.test(d1));
  // stažení souboru
  const href = await page.$eval('#dlg a[href*="/files/"]', a => a.getAttribute('href'));
  const fr = await page.request.get(BASE + href);
  const fbody = await fr.body();
  check('detail: stažení souboru → PDF', fr.status() === 200 && /pdf/.test(fr.headers()['content-type']) && fbody.slice(0, 4).toString() === '%PDF', `${fr.status()} ${fr.headers()['content-type']}`);
  check('detail: Content-Disposition s kódem objednávky', (fr.headers()['content-disposition'] || '').includes(o1.code));
  // tiskový balík
  const pkHref = await page.$eval('#dlg a[href$="package.pdf"]', a => a.getAttribute('href')).catch(() => '');
  const pk = await page.request.get(BASE + pkHref);
  const pkBuf = await pk.body();
  let pkPages = -1; try { pkPages = (await PDFDocument.load(pkBuf)).getPageCount(); } catch { /* */ }
  check('tiskový balík: odkaz v detailu → PDF', /\/package\.pdf$/.test(pkHref) && pk.status() === 200 && /pdf/.test(pk.headers()['content-type']) && pkBuf.slice(0, 4).toString() === '%PDF', `${pkHref} ${pk.status()}`);
  check('tiskový balík: obsahuje jen zvolené strany (2 ze 4)', pkPages === 2, String(pkPages));
  check('tiskový balík: název souboru s kódem', (pk.headers()['content-disposition'] || '').includes(o1.code + '_tiskovy_balik.pdf'));
  // štítek
  const [popup] = await Promise.all([page.waitForEvent('popup', { timeout: 5000 }).catch(() => null), page.click('#labelBtn')]);
  check('štítek: tlačítko otevře /tiskar/stitek.html?kod=…', !!popup && popup.url().includes('/tiskar/stitek.html?kod=' + o1.code), popup && popup.url());
  if (popup) await popup.close().catch(() => {});
  const lp = await page.context().newPage();
  await lp.goto(`${BASE}/tiskar/stitek.html?kod=${o1.code}`);
  await lp.waitForSelector('.l-code', { timeout: 5000 }).catch(() => {});
  await lp.waitForFunction(() => { const i = document.querySelector('#qr'); return i && i.complete; }, null, { timeout: 5000 }).catch(() => {});
  const lt = norm(await lp.textContent('#label').catch(() => ''));
  check('štítek (UI): kód, ZAPLACENO, zákazník, telefon, strany 2-3', (await lp.textContent('.l-code').catch(() => '')) === o1.code && /ZAPLACENO/.test(lt) && lt.includes('QA Zákazník') && lt.includes('+420 777 123 456') && /2-3 \(2 str\.\)/.test(lt), lt.slice(0, 300));
  check('štítek (UI): QR kód se načetl', await lp.$eval('#qr', i => i.naturalWidth > 0).catch(() => false));
  check('štítek (UI): tlačítko Vytisknout aktivní', await lp.$eval('#printBtn', b => !b.disabled).catch(() => false));
  await lp.goto(`${BASE}/tiskar/stitek.html?kod=${'<b>'}`);
  await lp.waitForTimeout(300);
  check('štítek (UI): neplatný kód → chyba', /neplatný kód/.test(norm(await lp.textContent('#label'))));
  await lp.close();
  const lab = await api.get(`/api/printer/orders/${o1.code}/label`);
  check('API štítek: JSON s kódem, souhrnem, kontaktem, provozovnou a soubory', lab.status === 200 && lab.data.code === o1.code && lab.data.payment_status === 'paid' && lab.data.contact_name === 'QA Zákazník'
    && !!lab.data.location && lab.data.files.length === 1 && lab.data.files[0].range === '2-3' && lab.data.files[0].pages === 2 && /str\./.test(lab.data.summary), JSON.stringify(lab.data).slice(0, 300));
  check('API štítek: neobsahuje přístupový token', !JSON.stringify(lab.data).includes(o1.token));
  const lq = await api.raw(`/api/printer/orders/${o1.code}/label-qr.png`);
  check('API label-qr.png → PNG', lq.status === 200 && /image\/png/.test(lq.headers.get('content-type') || '') && isPng(lq.buf));

  // dotaz na zákazníka
  await clearToasts(page);
  await page.click('#sendMsg');
  check('zpráva: prázdná → chyba', /Napište text zprávy|prázdná/.test(await lastToast(page, { err: true }) || ''));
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
  check('historie obsahuje změny stavu (≥ 5× „Změna stavu“)', ((await page.textContent('#dlg')).match(/Změna stavu/g) || []).length >= 5);
  check('historie: stažení tiskového balíku zaznamenáno', /Stažen tiskový balík/.test(await page.textContent('#dlg')));
  const c1 = (await custGet(o1)).data;
  check('zákazník vidí stav picked_up s časovými razítky', c1.status === 'picked_up' && c1.accepted_at && c1.done_at && c1.ready_at && c1.picked_up_at);
  await closeDlg(page);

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
  await closeDlg(page);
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
  check('QR potvrzené tiskárnou: v historii „Platba potvrzena tiskárnou“', /Platba potvrzena tiskárnou/.test(await page.textContent('#dlg')));
  await closeDlg(page);
  await openOrderUi(page, oCardPending.code, 'pending');
  check('nezaplacená karta: detail nenabízí ruční potvrzení platby', !(await page.$('#dlg [data-act=confirm_payment]')));
  await closeDlg(page);

  // zrušení s důvodem
  await openOrderUi(page, oCancel.code, 'active');
  await act(page, 'cancel', ''); // prázdný důvod → nic
  check('zrušení: prázdný důvod → beze změny', /Zaplaceno/.test(await dlgStatus(page)));
  await act(page, 'cancel', 'Tiskárna je mimo provoz');
  check('zrušení s důvodem → Zrušeno', /Zrušeno/.test(await dlgStatus(page)));
  const cc = (await custGet(oCancel)).data;
  check('zrušení: zákazník vidí důvod a refundaci', cc.status === 'cancelled' && cc.cancel_reason === 'Tiskárna je mimo provoz' && cc.payment_status === 'refunded');
  await closeDlg(page);

  // párování plateb z výpisu (UI)
  const ord = async o => (await api.get('/api/printer/orders/' + o.code)).data;
  const b1 = await ord(oBank1), b2 = await ord(oBank2), b3 = await ord(oBank3), paidCard = await ord(oInv);
  await tab(page, 'bank');
  await page.waitForSelector('#bankForm');
  check('platby z banky (UI): tabulka čekajících obsahuje VS QR objednávky', (await text(page)).includes(b1.variable_symbol) && /karta \(nedokončeno\)/.test(await text(page)));
  const csv = [
    `2026-12-07;${cz(b1.total)};${b1.variable_symbol};Platba za tisk`,
    `20261207;${cz(b2.total - 1)};${b2.variable_symbol};Nedoplatek`,
    `2026-12-07;100,00;1999999999;Neznámá platba`,
    `2026-12-07;${cz(paidCard.total)};${paidCard.variable_symbol};Duplicitní`,
    'Datum;Popis',
  ].join('\n');
  await page.fill('#csv', csv);
  await clearToasts(page);
  await page.click('#bankForm button.primary');
  await page.waitForSelector('#bankRes table', { timeout: 5000 }).catch(() => {});
  const br = await text(page, '#bankRes');
  check('platby z banky (UI): souhrn „spárováno 1 platba, nedoplatky: 1, nenalezeno: 1, přeskočeno: 1“', /spárováno 1 platba/.test(br) && /nedoplatky: 1/.test(br) && /nenalezeno: 1/.test(br) && /přeskočeno: 1/.test(br), br.slice(0, 200));
  check('platby z banky (UI): výsledky Spárováno / Nedoplatek / Nenalezena / Již vyřízeno', ['Spárováno – zaplaceno', 'Nedoplatek', 'Nenalezena objednávka', 'Již vyřízeno dříve'].every(s => br.includes(s)));
  check('platby z banky (UI): toast „Spárováno: 1 platba.“', /Spárováno: 1 platba/.test(await lastToast(page) || ''));
  check('platby z banky: spárovaná objednávka zaplacena, nedoplatek zůstává nezaplacen', (await ord(oBank1)).status === 'paid' && (await ord(oBank2)).status === 'pending_payment');
  check('platby z banky (UI): spárovaná objednávka zmizí z čekajících', !(await page.$(`#content tr[data-code="${oBank1.code}"]`)) && !!(await page.$(`#content tr[data-code="${oBank2.code}"]`)));
  // API – česká desetinná čárka, datum 20261207 před VS
  const imp = await api.post('/api/printer/bank-import', { csv: [
    `20261207;${cz(b3.total)};${b3.variable_symbol};Platba`,
    `20261207;${cz(b2.total - 0.5)};${b2.variable_symbol};Nedoplatek`,
    `20261207;100,00;1888888888;Cizí platba`,
    `20261207;${cz(b1.total)};${b1.variable_symbol};Znovu`,
  ].join('\r\n') });
  const R = imp.data.results || [];
  check('API výpis: středník + desetinná čárka „x,yz“ + datum 20261207 před VS → spárováno', imp.status === 200 && R[0] && R[0].result === 'paid' && R[0].vs === b3.variable_symbol && R[0].amount === b3.total && R[0].code === oBank3.code && imp.data.paid === 1, JSON.stringify(R[0]));
  check('API výpis: nedoplatek o 0,50 Kč → underpaid s poznámkou', R[1] && R[1].result === 'underpaid' && R[1].amount === round2(b2.total - 0.5) && /nižší než cena/.test(R[1].note || ''), JSON.stringify(R[1]));
  check('API výpis: neznámý VS → unmatched', R[2] && R[2].result === 'unmatched', JSON.stringify(R[2]));
  check('API výpis: u nespárované platby se datum 20261207 nezamění za VS (VS = 1888888888)', R[2] && R[2].vs === '1888888888', JSON.stringify(R[2]));
  check('API výpis: opakovaný import již zaplacené → already', R[3] && R[3].result === 'already' && R[3].code === oBank1.code, JSON.stringify(R[3]));
  check('API výpis: spárovaná objednávka zaplacena', (await ord(oBank3)).status === 'paid' && (await ord(oBank3)).payment_status === 'paid');
  const hist3 = (await ord(oBank3)).history || [];
  check('API výpis: v historii „payment.qr_matched“ s VS a změna stavu „(import výpisu)“', hist3.some(h => h.action === 'payment.qr_matched' && (h.details || '').includes(b3.variable_symbol))
    && hist3.some(h => h.action === 'order.status' && /import výpisu/.test(h.actor_label || '') && /"to":"paid"/.test(h.details || '')), JSON.stringify(hist3.map(h => [h.action, h.actor_label])));
  check('API výpis: prázdný výpis → 400', (await api.post('/api/printer/bank-import', { csv: '  ' })).status === 400);
  const t2api = await new Client().login('tiskarna2@demo.cmyk.cz', 'demo1234');
  const foreignImp = await t2api.post('/api/printer/bank-import', { csv: `2026-12-07;${cz(b2.total)};${b2.variable_symbol};X` });
  check('izolace: cizí tiskárna nespáruje platbu k mé objednávce (unmatched)', foreignImp.data.results && foreignImp.data.results[0].result === 'unmatched' && (await ord(oBank2)).status === 'pending_payment', JSON.stringify(foreignImp.data));

  // automatické přijímání u tiskarna1 (seed)
  const t1 = await new Client().login('tiskarna1@demo.cmyk.cz', 'demo1234');
  const t1p = (await t1.get('/api/printer/profile')).data;
  check('tiskarna1: automatické přijímání zapnuto (seed)', t1p.auto_accept === 1);
  const oAuto = await createOrder(t1p.id, {});
  check('tiskarna1: zaplacená objednávka automaticky přijata (Přijato – tiskne se)', (await custGet(oAuto)).data.status === 'accepted');
  const oAutoQr = await createOrder(t1p.id, { method: 'qr', transfer: true });
  check('tiskarna1: i QR platba (bankovní notifikace) se automaticky přijme', (await custGet(oAutoQr)).data.status === 'accepted');
  const oAutoPending = await createOrder(t1p.id, { method: 'qr' });
  check('tiskarna1: nezaplacená objednávka se nepřijímá', (await custGet(oAutoPending)).data.status === 'pending_payment');
  await t1.post(`/api/printer/orders/${oAutoPending.code}/action`, { action: 'cancel', reason: 'QA úklid' });

  // neplatné přechody přes API
  const A = (code, action, extra = {}) => api.post(`/api/printer/orders/${code}/action`, { action, ...extra });
  check('API: picked_up z paid → 409', (await A(oInv.code, 'picked_up')).status === 409);
  check('API: done z paid → 409', (await A(oInv.code, 'done')).status === 409);
  check('API: confirm_payment z paid (karta) → 409', (await A(oInv.code, 'confirm_payment')).status === 409);
  check('API: accept na vyzvednuté → 409', (await A(o1.code, 'accept')).status === 409);
  check('API: cancel na vyzvednuté → 409', (await A(o1.code, 'cancel', { reason: 'x' })).status === 409);
  check('API: accept na zrušené → 409', (await A(oCancel.code, 'accept')).status === 409);
  check('API: neznámá akce → 400', (await A(oInv.code, 'teleport')).status === 400);
  for (const a of ['__proto__', 'constructor', 'toString']) { const r = await A(oInv.code, a); check(`API: akce „${a}“ → 400 (ne 500)`, r.status === 400, `${r.status} ${JSON.stringify(r.data)}`); }
  check('API: cancel bez důvodu → 400', (await A(oInv.code, 'cancel')).status === 400);
  check('API: cancel s důvodem jen z mezer → 400', (await A(oInv.code, 'cancel', { reason: '   ' })).status === 400);
  check('API: ready z paid (bez přijetí) → 409', (await A(oInv.code, 'ready')).status === 409);
  const cp = await A(oCardPending.code, 'confirm_payment');
  check('API: confirm_payment u nezaplacené platby KARTOU → 409', cp.status === 409, JSON.stringify(cp.data));
  await A(oCardPending.code, 'cancel', { reason: 'QA úklid' });
  check('API: kód objednávky malými písmeny funguje', (await api.get('/api/printer/orders/' + oInv.code.toLowerCase())).status === 200);
  check('API: zákazník nemůže platit kartou znovu (409)', (await new Client().post(`/api/orders/${oInv.code}/pay-card`, { t: oInv.token, card_number: '4111111111111111' })).status === 409);
  check('API: detail objednávky pro tiskárnu neobsahuje access_token', !('access_token' in (await api.get('/api/printer/orders/' + oInv.code)).data));
  check('API: seznam objednávek neobsahuje access_token', (await api.get('/api/printer/orders?scope=all')).data.every(o => o.access_token === undefined));
  const boardApi = (await api.get('/api/printer/orders?scope=board')).data;
  check('API scope=board: čekající, aktivní a vydané za 24 h; ne zrušené', boardApi.some(o => o.code === oBank2.code) && boardApi.some(o => o.code === oBoard.code) && !boardApi.some(o => o.code === oCancel.code));

  // izolace tiskáren
  const api2 = t2api;
  const fileId = (await api.get('/api/printer/orders/' + o1.code)).data.files[0].id;
  check('izolace: cizí objednávka → 404', (await api2.get('/api/printer/orders/' + o1.code)).status === 404);
  check('izolace: cizí soubor → 404', (await api2.raw(`/api/printer/orders/${o1.code}/files/${fileId}`)).status === 404);
  check('izolace: cizí štítek → 404', (await api2.get(`/api/printer/orders/${o1.code}/label`)).status === 404);
  check('izolace: QR cizího štítku → 404', (await api2.raw(`/api/printer/orders/${o1.code}/label-qr.png`)).status === 404);
  check('izolace: cizí tiskový balík → 404', (await api2.raw(`/api/printer/orders/${o1.code}/package.pdf`)).status === 404);
  check('izolace: akce na cizí objednávce → 404', (await api2.post(`/api/printer/orders/${oInv.code}/action`, { action: 'accept' })).status === 404);
  check('izolace: zpráva do cizí objednávky → 404', (await api2.post(`/api/printer/orders/${oInv.code}/messages`, { body: 'x' })).status === 404);
  check('izolace: cizí objednávka není v seznamu (scope=all ani board)', !(await api2.get('/api/printer/orders?scope=all')).data.some(o => o.code === oInv.code)
    && !(await api2.get('/api/printer/orders?scope=board')).data.some(o => o.code === oInv.code));
  const t2id = (await api2.get('/api/printer/profile')).data.id;
  const other2 = await createOrder(t2id);
  const otherFile = (await api2.get('/api/printer/orders/' + other2.code)).data.files[0].id;
  check('izolace: soubor jiné objednávky přes vlastní kód → 404', (await api.raw(`/api/printer/orders/${o1.code}/files/${otherFile}`)).status === 404);
  for (const u of ['/api/admin/dashboard', '/api/admin/orders', '/api/admin/printers', '/api/admin/outbox', '/api/admin/settings', '/api/admin/users', '/api/admin/ledger', '/api/admin/invoices']) {
    check(`izolace: tiskárna → ${u} = 403`, (await api.get(u)).status === 403);
  }
  check('izolace: tiskárna → PUT /api/admin/printers/1 = 403', (await api.put('/api/admin/printers/1', { status: 'active' })).status === 403);
  check('izolace: tiskárna → POST /api/admin/ledger = 403', (await api.post('/api/admin/ledger', { printer_id: T.id, type: 'topup', amount: 1000, note: 'x' })).status === 403);
  check('anonym: /api/printer/profile = 401', (await new Client().get('/api/printer/profile')).status === 401);
  check('anonym: /api/printer/account = 401', (await new Client().get('/api/printer/account')).status === 401);
  check('anonym: /api/printer/orders/:code/label = 401', (await new Client().get(`/api/printer/orders/${o1.code}/label`)).status === 401);
  const cust = new Client(); const cl = await cust.post('/api/customer/login', { email: `zakaznik.${RUN}@example.com` });
  if (cl.data && cl.data.demo_link) {
    const tok = new URL(cl.data.demo_link, BASE).searchParams.get('token') || String(cl.data.demo_link).split('token=')[1];
    await cust.post('/api/customer/verify', { token: tok });
    check('zákazník (přihlášený) → /api/printer/orders = 401/403', [401, 403].includes((await cust.get('/api/printer/orders')).status));
  }
  check('anonym: /tiskar/ přesměruje na přihlášení', await (async () => { const p = await newPage(); await p.goto(BASE + '/tiskar/'); await p.waitForURL(/prihlaseni/, { timeout: 5000 }).catch(() => {}); const ok = /prihlaseni/.test(p.url()); await p.context().close(); return ok; })());
  check('anonym: štítek /tiskar/stitek.html → „Nejste přihlášeni“', await (async () => { const p = await newPage(); await p.goto(`${BASE}/tiskar/stitek.html?kod=${o1.code}`); await p.waitForTimeout(600); const ok = /Nejste přihlášeni/.test(await p.textContent('#label')); await p.context().close(); return ok; })());
  // CSRF
  const csrf = await fetch(BASE + '/api/printer/orders/' + oInv.code + '/action', { method: 'POST', headers: { cookie: api.cookie, 'content-type': 'text/plain' }, body: 'action=accept' });
  check('CSRF: text/plain POST → 415', csrf.status === 415);
  const csrfForm = await fetch(BASE + '/api/printer/bank-import', { method: 'POST', headers: { cookie: api.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'csv=x' });
  check('CSRF: formulářový POST (urlencoded) → 415', csrfForm.status === 415);
  const evil = { cookie: api.cookie, 'content-type': 'application/json', origin: 'https://evil.example' };
  const csrf2 = await fetch(BASE + '/api/printer/orders/' + oInv.code + '/action', { method: 'POST', headers: evil, body: '{"action":"accept"}' });
  check('CSRF: cizí Origin → 403', csrf2.status === 403);
  const csrf3 = await fetch(BASE + '/api/printer/profile', { method: 'PUT', headers: evil, body: '{"phone":"+420 600 000 001"}' });
  check('CSRF: cizí Origin na PUT /profile → 403', csrf3.status === 403);
  const csrf4 = await fetch(BASE + '/api/printer/account/topup-simulate', { method: 'POST', headers: evil, body: '{"amount":1000}' });
  check('CSRF: cizí Origin na topup-simulate → 403', csrf4.status === 403);
  check('CSRF: po odmítnutých požadavcích je objednávka stále Zaplaceno', (await custGet(oInv)).data.status === 'paid');

  // statistiky
  const sd = (await api.get('/api/printer/stats/detail?days=30')).data;
  check('statistiky: by_day, heat 7×24, totals, mix, customers, rating', Array.isArray(sd.by_day) && sd.heat.length === 7 && sd.heat.every(r => r.length === 24) && sd.totals && sd.totals.orders >= 4
    && Array.isArray(sd.mix) && sd.customers && 'avg_hours_to_ready' in sd && sd.rating, JSON.stringify(sd.totals));
  check('statistiky: days ořezáno na 7–365', (await api.get('/api/printer/stats/detail?days=5000')).data.days === 365 && (await api.get('/api/printer/stats/detail?days=1')).data.days === 7);
  await tab(page, 'stats');
  await page.waitForSelector('.kpis', { timeout: 5000 }).catch(() => {});
  check('statistiky (UI): KPI, tabulka podle dnů a heatmapa', !!(await page.$('.kpis')) && !!(await page.$('table.heat')) && /Podle dnů/.test(await text(page)));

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
  let regPage, ownerPage;
  await section('1. Registrace', async () => { regPage = await testRegistration(); });
  await section('2. Profil, super expres a heslo', async () => testProfile(regPage));
  await section('3. Provozovny', async () => testLocations(regPage));
  await section('4. Ceník, šablony, vazby a doplňkové služby', async () => testPrices(regPage));
  await section('5. Zveřejnění a nabídky', async () => testPublish(regPage));
  await section('6. Provoz – automatické přijímání, kapacita, pozastavení, uzavření', async () => {
    ownerPage = await newPage();
    await loginUi(ownerPage, NEW.email, NEW.password);
    await testProvoz(ownerPage);
  });
  await section('7. Konto tiskárny – provize, stržení bránou, QR dluh, storno', async () => testLedger(ownerPage));
  await section('8. Měsíční vyúčtování pod prahem', async () => testStatements(ownerPage));
  await section('9. Propagace, limit dluhu a předplacení kreditu', async () => testBoostsAndTopup(ownerPage));
  await section('10. Akce a slevy', async () => testPromotions(ownerPage));
  await section('11. Hodnocení – odpověď a nahlášení', async () => testReviews(ownerPage));
  await section('12. Uživatelé a obsluha', async () => testUsers(ownerPage));
  await section('13. Nástěnka a zpracování objednávek, štítek, balík, výpis, izolace, CSRF', testOrderProcessing);
  await section('14. Chyby v konzoli', async () => {
    check('žádné JS pageerror / console.error', pageErrors.length === 0, pageErrors.slice(0, 5).join(' || '));
  });
  await browser.close();
  const n = s => results.filter(r => r.status === s).length;
  console.log(`\nVýsledek: ${n('PASS')} PASS, ${n('FAIL')} FAIL, ${n('WARN')} WARN`);
  if (n('FAIL')) { console.log('\nSelhané kontroly:'); for (const r of results.filter(r => r.status === 'FAIL')) console.log(` - ${r.name}${r.detail ? ' — ' + r.detail : ''}`); }
  process.exit(n('FAIL') ? 1 : 0);
})().catch(async e => { console.error(e); try { await browser.close(); } catch { /* */ } process.exit(1); });
