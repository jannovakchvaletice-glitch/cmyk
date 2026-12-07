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
