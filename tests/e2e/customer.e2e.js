#!/usr/bin/env node
'use strict';
/*
 * E2E test zákaznické části CMYK.cz – verze 2 (Playwright + Chromium + přímá volání API).
 *
 * Pokrývá: katalog a propagované tiskárny, nahrání souborů s rozpoznáním barevných stran, rozsahy stran,
 * barevnost „auto“, rychlosti 0/1/2, doplňkové služby, závěrečnou práci s termínem, kopie po souborech,
 * cenovou matici proti ceníkům, řazení nabídek, slevové kódy (applied / not_better / invalid), studentskou
 * a první-objednávkovou akci, české formátování částek v discount_note, doporučení (uvítací sleva a odměna),
 * přihlášení odkazem (demo_link, limit 5 odkazů / 15 min), čerpání kreditu (max. 50 %), platbu kartou,
 * QR platbu se simulovaným převodem, variabilní symbol, stránku objednávky, hodnocení, reklamaci,
 * opakování objednávky, oblíbené tiskárny, skupinovou objednávku, nahlášení obsahu (DSA), escapování (XSS),
 * ochranu profilu existujícího zákazníka před anonymní objednávkou a mobilní zobrazení.
 *
 * Spuštění – server musí běžet nad ČERSTVĚ založenou databází (seed proběhne sám při prázdné DB)
 * a bez plánovače; každý běh proti novému DATA_DIR a nově spuštěnému serveru:
 *   DATA_DIR=$(mktemp -d) PORT=3311 SCHEDULER=0 node --no-warnings server.js &
 *   NODE_PATH=$(npm root -g) BASE_URL=http://localhost:3311 node tests/e2e/customer.e2e.js
 * Test kontroluje i data ze seedu (hodnocení, kredit demo studenta), proto opakovaný běh proti stejné DB
 * hlásí rozdíly. Přihlašovací odkazy zákazníka jsou omezené na 5 za 15 minut na e-mail a limit se drží
 * v paměti serveru – i proto server mezi běhy restartujte (e-maily nových zákazníků jsou unikátní za běh).
 *
 * Proměnné: BASE_URL, HEADED=1, SHOTS_DIR (adresář pro screenshoty),
 *   KNOWN_BUGS=warn  – známé chyby (označené [BUG]) hlásí jen jako varování a neshazují běh,
 *   SKIP_POLL=1      – přeskočí ~32s čekání na automatické obnovení stránky objednávky.
 * Ukončí se nenulovým kódem, pokud některá kontrola selže.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function req(name) {
  try { return require(name); } catch { /* fallback na node_modules repozitáře */ }
  return require(path.join(__dirname, '..', '..', 'node_modules', name));
}
const { chromium, devices, request: pwRequest } = req('playwright');
const { PDFDocument, rgb } = req('pdf-lib');

const BASE = (process.env.BASE_URL || 'http://localhost:3311').replace(/\/$/, '');
const KNOWN_WARN = process.env.KNOWN_BUGS === 'warn';
const SHOTS = process.env.SHOTS_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'cmyk-shots-'));
fs.mkdirSync(SHOTS, { recursive: true });
const RUN = Date.now().toString(36); // unikátní e-maily nových zákazníků v rámci běhu
const STUDENT = 'student@demo-univerzita.cz';
const XSS = '<img src=x onerror="window.__xss=1">';

// ---------------------------------------------------------------- reporting
const results = [];
let section = '';
function check(name, ok, detail = '', { knownBug = false } = {}) {
  ok = !!ok;
  const status = ok ? 'PASS' : (knownBug && KNOWN_WARN ? 'WARN' : 'FAIL');
  results.push({ section, name, status, detail });
  const tag = knownBug ? ' [BUG]' : '';
  console.log(`  ${status === 'PASS' ? '✓' : status === 'WARN' ? '!' : '✗'} ${name}${tag}${ok ? '' : ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))}`);
  return ok;
}
const bug = (name, ok, detail) => check(name, ok, detail, { knownBug: true });
function start(s) { section = s; console.log(`\n## ${s}`); }
const near = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < 0.006;
const round2 = x => Math.round((x + Number.EPSILON) * 100) / 100;
/** p % z částky přesně v haléřích, zaokrouhleno obchodně (2,175 → 2,18) */
const pctOf = (amount, p) => Math.round(Math.round(amount * 100) * p / 100) / 100;
/** "1 234,50 Kč" -> 1234.5 */
const parseMoney = s => Number(String(s).replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.'));
/** 30 -> "30,00 Kč" (stejně jako server: cs-CZ, 2 desetinná místa) */
const kc = v => `${Number(v).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kč`;
const vsOf = id => '1' + String(id).padStart(9, '0');
const short = o => JSON.stringify(o).slice(0, 400);

// ---------------------------------------------------------------- fixtures
async function makeFixtures(dir, page) {
  const pdf = async (name, n, colorPages = []) => {
    const d = await PDFDocument.create();
    for (let i = 1; i <= n; i++) {
      const p = d.addPage([595.28, 841.89]);
      p.drawText(`Strana ${i} / ${n}`, { x: 60, y: 760, size: 24 });
      // šedá plocha na ČB stranách (nesmí být rozpoznána jako barva), sytá barva na barevných
      p.drawRectangle({ x: 80, y: 200, width: 400, height: 300, color: colorPages.includes(i) ? (i % 2 ? rgb(0, 0.6, 0.9) : rgb(0.9, 0, 0.5)) : rgb(0.4, 0.4, 0.4) });
    }
    fs.writeFileSync(path.join(dir, name), await d.save());
  };
  await pdf('barvy.pdf', 5, [2, 4]); await pdf('tri.pdf', 3); await pdf('pet.pdf', 5); await pdf('jedna.pdf', 1); await pdf('Diplomová práce.pdf', 2);
  fs.writeFileSync(path.join(dir, 'poskozeny.pdf'), Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >>\ngarbage – not a pdf\n'));
  fs.writeFileSync(path.join(dir, 'poznamky.txt'), 'Ahoj, tohle je testovací text s diakritikou: ěščřžýáíé.\n'.repeat(5));
  fs.writeFileSync(path.join(dir, 'program.exe'), Buffer.from('MZ\x90\x00\x03\x00\x00\x00'));
  const imgs = await page.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 400; c.height = 300;
    const g = c.getContext('2d'); g.fillStyle = '#e6007e'; g.fillRect(0, 0, 400, 300); g.fillStyle = '#fff'; g.fillText('CMYK test', 20, 40);
    return { png: c.toDataURL('image/png'), jpg: c.toDataURL('image/jpeg', 0.9) };
  });
  fs.writeFileSync(path.join(dir, 'obrazek.png'), Buffer.from(imgs.png.split(',')[1], 'base64'));
  fs.writeFileSync(path.join(dir, 'foto.jpg'), Buffer.from(imgs.jpg.split(',')[1], 'base64'));
  let docx = null;
  try {
    execFileSync('python3', ['-I', '-c', `
import docx, sys
d = docx.Document()
d.add_paragraph('Strana 1')
d.add_page_break(); d.add_paragraph('Strana 2')
d.add_page_break(); d.add_paragraph('Strana 3')
d.save(sys.argv[1])`, path.join(dir, 'esej.docx')], { stdio: 'pipe' });
    docx = path.join(dir, 'esej.docx');
  } catch { console.log('  (python-docx není k dispozici – DOCX test přeskočen)'); }
  const f = n => path.join(dir, n);
  return {
    barvy: f('barvy.pdf'), tri: f('tri.pdf'), pet: f('pet.pdf'), jedna: f('jedna.pdf'), diakritika: f('Diplomová práce.pdf'), bad: f('poskozeny.pdf'),
    txt: f('poznamky.txt'), exe: f('program.exe'), png: f('obrazek.png'), jpg: f('foto.jpg'), docx,
  };
}

// ---------------------------------------------------------------- API helpers
async function call(rq, method, url, data) {
  const r = await rq.fetch(BASE + url, { method, ...(data !== undefined ? { data } : {}) });
  let body = null;
  try { body = await r.json(); } catch { /* ne-JSON */ }
  return { status: r.status(), ok: r.ok(), body };
}
/** Nahrání souborů přes API (nativní fetch + FormData, anonymně). */
async function uploadApi(files) {
  const fd = new FormData();
  for (const f of files) fd.append('files', new Blob([fs.readFileSync(f)]), path.basename(f));
  const r = await fetch(BASE + '/api/uploads', { method: 'POST', body: fd });
  return { status: r.status, body: await r.json() };
}
async function uploadKeys(files) { return (await uploadApi(files)).body.map(x => x.key); }

// ---------------------------------------------------------------- browser helpers
const pageErrors = [];
async function newPage(ctx, label) {
  const page = await ctx.newPage();
  // 4xx odpovědi API jsou v negativních testech očekávané (validace); hlídáme JS chyby a 5xx
  page.on('console', m => { if (m.type() === 'error' && !/tile\.openstreetmap|nominatim|ERR_FAILED|net::ERR|status of 4\d\d/i.test(m.text())) pageErrors.push(`[${label}] console: ${m.text()}`); });
  page.on('response', r => { if (r.status() >= 500) pageErrors.push(`[${label}] HTTP ${r.status()} ${r.url()}`); });
  page.on('pageerror', e => pageErrors.push(`[${label}] pageerror: ${e.message}`));
  return page;
}
async function blockExternal(ctx) {
  await ctx.route(/tile\.openstreetmap\.org|nominatim\.openstreetmap\.org/, r => r.abort());
}
async function lastToast(page, { err = null, timeout = 6000 } = {}) {
  const sel = err === true ? '#toast > div.err' : err === false ? '#toast > div:not(.err)' : '#toast > div';
  const loc = page.locator(sel).last();
  try { await loc.waitFor({ state: 'visible', timeout }); return (await loc.textContent()).trim(); } catch { return null; }
}
async function clearToasts(page) { await page.evaluate(() => { const t = document.getElementById('toast'); if (t) t.innerHTML = ''; }); }
async function noHorizontalOverflow(page) {
  return page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    const offenders = [...document.querySelectorAll('body *')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.right > w + 1 && getComputedStyle(e).position !== 'fixed'; })
      .slice(0, 5).map(e => `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}${e.className && typeof e.className === 'string' ? '.' + e.className.split(' ').join('.') : ''}`);
    return { ok: document.documentElement.scrollWidth <= w + 1, scrollWidth: document.documentElement.scrollWidth, w, offenders };
  });
}
const xssFired = page => page.evaluate(() => !!window.__xss);

// průvodce objednávkou
async function openWizard(page, url = '/objednat.html') {
  await page.goto(BASE + url);
  await page.waitForSelector('#weights input', { state: 'attached' });
}
async function uploadVia(page, files) {
  await page.setInputFiles('#fileInput', files);
  await page.waitForFunction(() => document.querySelector('#uploading').classList.contains('hidden'), null, { timeout: 120000 });
}
async function readFiles(page) {
  return page.$$eval('#fileList > div', els => els.map(e => ({
    ok: !e.classList.contains('bad'),
    name: e.classList.contains('bad') ? e.querySelector('.name').childNodes[0].textContent.trim() : e.querySelector('.name strong').textContent.trim(),
    text: e.textContent.replace(/\s+/g, ' '),
  })));
}
async function setParams(page, p) {
  for (const k of ['color', 'sides', 'paper_size', 'paper_weight', 'binding', 'speed']) {
    // radia jsou skrytá (display:none), kliká se na <span> v labelu
    if (p[k] != null) await page.locator(`input[name=${k}][value="${p[k]}"] + span`).click();
  }
  if (p.copies != null) await page.fill('#copies', String(p.copies));
}
async function waitOffers(page) {
  await page.waitForFunction(() => !/Hledám nabídky/.test(document.querySelector('#offers').textContent), null, { timeout: 15000 });
}
async function readOffers(page) {
  return page.$$eval('#offers .offer', els => els.map(e => ({
    loc: +e.dataset.loc, name: e.querySelector('strong').textContent, text: e.textContent.replace(/\s+/g, ' '),
    price: e.querySelector('.price').textContent, selected: e.classList.contains('selected'), promoted: !!e.querySelector('.promo-label'),
  })));
}
async function waitSummary(page) {
  await page.waitForTimeout(450); // debounce přepočtu (350 ms)
  await page.waitForFunction(() => { const s = document.querySelector('#finalSummary'); return s && !s.classList.contains('loading') && (s.querySelector('.total') || s.querySelector('.alert')); }, null, { timeout: 10000 });
  return (await page.textContent('#finalSummary')).replace(/\s+/g, ' ');
}

// ---------------------------------------------------------------- price oracle (z veřejného katalogu = data ze seedu)
async function loadOracle(rq) {
  const list = (await call(rq, 'GET', '/api/printers')).body;
  const out = [];
  for (const p of list) out.push((await call(rq, 'GET', `/api/printers/${p.id}`)).body);
  return out;
}
/**
 * Očekávaná cena před slevami. files: [{pages: [čísla tištěných stran], color: [barevné strany] | null, copies: n | null}]
 * spec: {color, sides, paper_size, paper_weight, binding, copies, speed (0|1|2), extras {typ: množství}}
 */
function expectedQuote(p, spec, files) {
  const color = spec.color || 'bw', sides = spec.sides || 'simplex', size = spec.paper_size || 'A4', weight = spec.paper_weight || 80;
  const binding = spec.binding || 'none', speed = spec.speed || 0, copies = spec.copies || 1;
  let bw = 0, col = 0;
  for (const f of files) {
    const n = f.copies || copies;
    const isC = pg => color === 'color' || (color === 'auto' && (!f.color || f.color.includes(pg)));
    let s = 0, c = 0;
    if (sides === 'duplex') {
      for (let i = 0; i < f.pages.length; i += 2) { s++; if (isC(f.pages[i]) || (i + 1 < f.pages.length && isC(f.pages[i + 1]))) c++; }
    } else for (const pg of f.pages) { s++; if (isC(pg)) c++; }
    if (color === 'bw') c = 0;
    bw += (s - c) * n; col += c * n;
  }
  const item = c => p.prices.find(x => x.paper_size === size && x.paper_weight === weight && x.color === c && x.sides === sides);
  const bwItem = bw ? item('bw') : null, colItem = col ? item('color') : null;
  if ((bw && !bwItem) || (col && !colItem)) return null;
  let bindUnit = 0;
  if (binding !== 'none') { const b = p.bindings.find(x => x.type === binding); if (!b) return null; bindUnit = b.price; }
  const bindCount = files.some(f => f.copies) ? files.reduce((a, f) => a + (f.copies || copies), 0) : copies;
  let extras = 0;
  for (const [t, q] of Object.entries(spec.extras || {})) { const e = (p.extras || []).find(x => x.type === t); if (!e) return null; extras += e.price * q; }
  if (speed === 1 && !p.express_enabled) return null;
  if (speed === 2 && !p.services.super) return null;
  const print = round2(bw * (bwItem ? bwItem.price : 0) + col * (colItem ? colItem.price : 0));
  const bind = round2(bindUnit * bindCount);
  const ext = round2(extras);
  const work = print + bind + ext;
  const pct = speed === 2 ? p.super_surcharge_pct : speed === 1 ? p.express_surcharge_pct : 0;
  const express = pctOf(work, pct);
  const before = round2(work + express);
  const fill = before < p.min_order ? round2(p.min_order - before) : 0;
  return { bw_sheets: bw, color_sheets: col, sheets: bw + col, print, binding: bind, binding_count: binding !== 'none' ? bindCount : 0, extras: ext, express, express_pct: pct, fill,
    subtotal: round2(before + fill), hours: speed === 2 ? p.super_hours : speed === 1 ? p.express_hours : p.standard_hours };
}
function pragueNow(d = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Prague', weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));
  return { wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday), h: Number(parts.hour) };
}
/** Sleva tiskárny podle akcí ze seedu (src/seed.js). */
function expectedPrinterDiscount(p, subtotal, { student = false, firstOrder = true, coupon = null } = {}) {
  const { wd, h } = pragueNow();
  switch (p.name) {
    case 'Demo Copy Centrum Smíchov': return wd >= 1 && wd <= 5 && h >= 7 && h < 10 ? pctOf(subtotal, 15) : 0;
    case 'Demo Tisk Karlovo náměstí': return student ? pctOf(subtotal, 10) : 0;
    case 'Demo Tiskárna Veveří': return coupon === 'BRNO50' && subtotal >= 300 ? 50 : 0;
    case 'Demo Kopírka Kutná Hora': return firstOrder ? pctOf(subtotal, 20) : 0;
    default: return 0;
  }
}
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// ---------------------------------------------------------------- tests
async function main() {
  const browser = await chromium.launch({ headless: !process.env.HEADED });
  const ctxOpts = { viewport: { width: 1360, height: 900 }, locale: 'cs-CZ', timezoneId: 'Europe/Prague', geolocation: { latitude: 49.1951, longitude: 16.6068 }, permissions: ['geolocation'] };
  const ctx = await browser.newContext(ctxOpts);
  await blockExternal(ctx);
  const anon = await pwRequest.newContext(); // anonymní API klient bez cookies
  const page = await newPage(ctx, 'objednat');
  page.on('dialog', d => { if (d.type() === 'alert') { pageErrors.push('[objednat] alert(): ' + d.message()); d.dismiss(); } });
  await page.goto(`${BASE}/`);
  const fxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmyk-fx-'));
  const FX = await makeFixtures(fxDir, page);
  const oracle = await loadOracle(anon);
  const P = name => oracle.find(p => p.name === name);
  const KARLOVO = P('Demo Tisk Karlovo náměstí'), SMICHOV = P('Demo Copy Centrum Smíchov'), ALBERTOV = P('Demo Studentský tisk Albertov');
  const VEVERI = P('Demo Tiskárna Veveří'), KOUNICOVA = P('Demo Print Kounicova'), KH = P('Demo Kopírka Kutná Hora');
  const locOf = (p, name) => (name ? p.locations.find(l => l.name === name) : p.locations[0]).id;
  const printerLogin = async n => { const c = await pwRequest.newContext(); const r = await call(c, 'POST', '/api/auth/login', { email: `tiskarna${n}@demo.cmyk.cz`, password: 'demo1234' }); if (!r.ok) throw new Error('login tiskarna' + n + ' ' + r.status); return c; };
  const printerOf = p => p.email.match(/tiskarna(\d+)@/)[1];
  const pctx = {}; // přihlášené tiskárny podle id
  const printerAct = async (p, code, action, extra = {}) => {
    if (!pctx[p.id]) pctx[p.id] = await printerLogin(printerOf(p));
    return call(pctx[p.id], 'POST', `/api/printer/orders/${code}/action`, { action, ...extra });
  };
  const getOrder = async (code, t) => (await call(anon, 'GET', `/api/orders/${code}?t=${t}`)).body;
  const checkVs = (label, o) => check(`${label}: variabilní symbol = '1' + ID objednávky na 9 míst`, o && o.variable_symbol === vsOf(o.id), o && `${o.variable_symbol} (id ${o.id})`);

  // ------------------------------------------------ 0. číselníky a katalog
  start('0. Číselníky, katalog, propagace');
  const meta = (await call(anon, 'GET', '/api/meta')).body;
  check('meta: barevnost bw/color/auto', meta.colors && meta.colors.auto && meta.colors.bw && meta.colors.color, short(meta.colors));
  check('meta: rychlosti 0 Standard / 1 Expres / 2 Super expres', meta.speeds && meta.speeds[0] === 'Standard' && meta.speeds[1] === 'Expres' && meta.speeds[2] === 'Super expres', short(meta.speeds));
  check('meta: doplňky emboss, cd_pocket, laminate, cover_color s jednotkou', ['emboss', 'cd_pocket', 'laminate', 'cover_color'].every(k => meta.extras[k] && meta.extras[k].label && meta.extras[k].unit), short(meta.extras));
  check('meta: vazby none/ring/thermal/hard, formáty A4–A0', ['none', 'ring', 'thermal', 'hard'].every(k => meta.bindings[k]) && meta.paper_sizes.join() === 'A4,A3,A2,A1,A0');
  check('meta: provize 10 %, kredit max. 50 %, uvítací sleva 30 Kč, odměna 30 Kč, věrnost 2 %',
    meta.commission_pct === 10 && meta.credit_max_pct === 50 && meta.referral_welcome === 30 && meta.referral_bonus === 30 && meta.loyalty_pct === 2, short(meta));
  const catPraha = (await call(anon, 'GET', '/api/printers?city=Praha')).body;
  check('katalog Praha: propagovaná tiskárna (TOP) je první a jediná označená', catPraha[0].name === KARLOVO.name && catPraha[0].promoted === true && catPraha.filter(p => p.promoted).length === 1,
    catPraha.map(p => `${p.name}${p.promoted ? ' [P]' : ''}`).join(', '));
  check('katalog Praha: jen pražské tiskárny', catPraha.length === 3 && catPraha.every(p => p.locations.some(l => l.city === 'Praha')), catPraha.map(p => p.name).join(', '));
  const catAll = (await call(anon, 'GET', '/api/printers')).body;
  check('katalog bez města: nikdo není „propagovaný“', catAll.every(p => !p.promoted), catAll.filter(p => p.promoted).map(p => p.name).join());
  const catBrno = (await call(anon, 'GET', '/api/printers?city=Brno')).body;
  check('katalog Brno: TOP pozice z Prahy se neuplatní', catBrno.length === 2 && catBrno.every(p => !p.promoted));
  const kCat = catAll.find(p => p.id === KARLOVO.id);
  check('katalog: hodnocení Karlovo nám. (2×, průměr 4,5), ověřená, služby', kCat.rating.count === 2 && near(kCat.rating.avg, 4.5) && kCat.verified && kCat.services.thesis && kCat.services.super && kCat.services.large, short({ r: kCat.rating, v: kCat.verified, s: kCat.services }));
  check('katalog: akce tiskárny jsou veřejné (studentská sleva Karlovo, BRNO50 bez prozrazení kódu)',
    kCat.promotions.some(x => x.student_only) && catAll.find(p => p.id === VEVERI.id).promotions.some(x => x.has_code === true && x.code === undefined), short(kCat.promotions));
  check('detail tiskárny: ceník, vazby, doplňky, super expres', KARLOVO.prices.length > 0 && KARLOVO.bindings.some(b => b.type === 'hard') && KARLOVO.extras.some(e => e.type === 'laminate') && KARLOVO.super_hours === 1 && KARLOVO.super_surcharge_pct === 100);
  const revs1 = (await call(anon, 'GET', `/api/printers/${KARLOVO.id}/reviews`)).body;
  check('veřejná hodnocení tiskárny (stars, author, created_at)', revs1.length === 2 && revs1.every(r => r.stars >= 1 && r.author && r.created_at), short(revs1));
  check('neexistující tiskárna → 404', (await call(anon, 'GET', '/api/printers/99999')).status === 404);

  // ------------------------------------------------ 1. upload
  start('1. Nahrání souborů a rozpoznání barevných stran');
  let up = await uploadApi([FX.barvy, FX.tri]);
  const bUp = up.body.find(x => x.name === 'barvy.pdf'), tUp = up.body.find(x => x.name === 'tri.pdf');
  check('API: PDF s barevnými stranami 2 a 4 → color_pages [2,4]', bUp && bUp.ok && bUp.pages === 5 && JSON.stringify(bUp.color_pages) === '[2,4]', short(bUp));
  check('API: ČB PDF (šedá plocha) → color_pages []', tUp && tUp.ok && tUp.pages === 3 && Array.isArray(tUp.color_pages) && tUp.color_pages.length === 0, short(tUp));
  up = await uploadApi([FX.bad, FX.exe]);
  check('API: poškozené PDF → ok:false s českou chybou', up.body[0].ok === false && /nepodařilo přečíst/.test(up.body[0].error), short(up.body[0]));
  check('API: .exe → ok:false „Nepodporovaný typ“', up.body[1].ok === false && /Nepodporovaný typ/.test(up.body[1].error), short(up.body[1]));
  up = await uploadApi(Array.from({ length: 11 }, () => FX.jedna));
  check('API: 11 souborů najednou → 400', up.status === 400 && /nejvýše 10/.test(up.body.error), short(up));
  const prevR = await fetch(`${BASE}/api/uploads/${bUp.key}/pdf`);
  check('náhled nahraného PDF (/api/uploads/:key/pdf)', prevR.ok && /application\/pdf/.test(prevR.headers.get('content-type')) && Buffer.from(await prevR.arrayBuffer()).slice(0, 4).toString() === '%PDF');
  check('náhled neexistujícího souboru → 404', (await fetch(`${BASE}/api/uploads/neexistuje/pdf`)).status === 404);

  await openWizard(page);
  check('krok 1 aktivní, Pokračovat zakázáno', await page.locator('#to2').isDisabled());
  await uploadVia(page, [FX.exe]);
  let t = await lastToast(page, { err: true });
  check('UI: upload .exe → chybová hláška', !!t && /Nepodporovaný/i.test(t), `toast: ${t}`);
  check('UI: .exe je v seznamu jako chybný a Pokračovat zakázáno', (await readFiles(page)).some(f => !f.ok && f.name === 'program.exe') && await page.locator('#to2').isDisabled());
  await clearToasts(page);
  const mixed = [FX.barvy, FX.tri, FX.txt, FX.png, FX.jpg, FX.bad];
  if (FX.docx) mixed.push(FX.docx);
  await uploadVia(page, mixed);
  let items = await readFiles(page);
  const byName = n => items.find(i => i.name === n);
  const pagesOf = n => { const m = (byName(n) || {}).text?.match(/(\d+)\s+str/); return m ? +m[1] : null; };
  check('UI: předchozí chybný soubor (.exe) nahrazen novým výsledkem', !byName('program.exe'), items.map(i => i.name).join(', '));
  check('UI: barvy.pdf 5 stran, „barevné strany: 2, 4“', pagesOf('barvy.pdf') === 5 && /barevné strany: 2, 4/.test(byName('barvy.pdf').text), byName('barvy.pdf')?.text);
  check('UI: tri.pdf 3 strany, „bez barevných stran“', pagesOf('tri.pdf') === 3 && /bez barevných stran/.test(byName('tri.pdf').text), byName('tri.pdf')?.text);
  check('UI: TXT převeden (1 strana)', pagesOf('poznamky.txt') === 1, byName('poznamky.txt')?.text);
  check('UI: PNG → 1 strana (barevná)', pagesOf('obrazek.png') === 1 && /barevné strany: 1/.test(byName('obrazek.png').text), byName('obrazek.png')?.text);
  check('UI: malý JPG → 1 strana', pagesOf('foto.jpg') === 1, byName('foto.jpg')?.text);
  if (FX.docx) check('UI: DOCX převeden (3 strany)', pagesOf('esej.docx') === 3, byName('esej.docx')?.text);
  check('UI: poškozené PDF → chybová hláška u souboru', /nepodařilo přečíst/.test(byName('poskozeny.pdf')?.text || ''), byName('poskozeny.pdf')?.text);
  const okN = items.filter(i => i.ok).length, okPages = items.filter(i => i.ok).reduce((s, i) => s + +i.text.match(/(\d+)\s+str/)[1], 0);
  const plural = n => n === 1 ? 'strana' : (n >= 2 && n <= 4 ? 'strany' : 'stran');
  check('UI: souhrn „K tisku N stran v M souborech.“', (await page.textContent('#pageTotal')).trim() === `K tisku ${okPages} ${plural(okPages)} v ${okN} souborech.`, await page.textContent('#pageTotal'));
  // náhled v dialogu
  await page.locator('.file-card', { hasText: 'barvy.pdf' }).locator('[data-preview]').click();
  await page.waitForSelector('dialog[open] iframe.pdf-frame');
  check('UI: náhled souboru v dialogu (iframe s PDF, barevné strany)', /barevné strany: 2, 4/.test(await page.textContent('dialog[open]')) && /\/api\/uploads\/[0-9a-f]+\/pdf/.test(await page.getAttribute('dialog[open] iframe', 'src')));
  await page.click('dialog[open] [data-close]');
  // limit 10 souborů (klient)
  await clearToasts(page);
  await uploadVia(page, Array.from({ length: 11 - okN }, () => FX.jedna));
  t = await lastToast(page, { err: true });
  check('UI: součet nahraných + nových > 10 → hláška', !!t && /nejvýše 10/.test(t), `toast: ${t}`);
  // ponecháme jen barvy.pdf a tri.pdf
  for (;;) {
    const names = (await readFiles(page)).map(f => f.name);
    const idx = names.findIndex(n => n !== 'barvy.pdf' && n !== 'tri.pdf');
    if (idx < 0) break;
    await page.locator('#fileList > div').nth(idx).locator('[data-rm]').click();
  }
  check('UI: odebrání souborů – zůstaly barvy.pdf a tri.pdf', (await page.textContent('#pageTotal')).trim() === 'K tisku 8 stran v 2 souborech.', await page.textContent('#pageTotal'));
  // rozsah stran
  await page.fill('.file-card:has-text("barvy.pdf") [data-range]', '7');
  await page.locator('.file-card:has-text("barvy.pdf") [data-range]').press('Tab');
  check('UI: rozsah mimo dokument → chyba u souboru, Pokračovat zakázáno',
    /Mimo dokument \(strany 1–5\)/.test(await page.textContent('.file-card:has-text("barvy.pdf")')) && await page.locator('#to2').isDisabled());
  await page.fill('.file-card:has-text("barvy.pdf") [data-range]', '1-3');
  await page.locator('.file-card:has-text("barvy.pdf") [data-range]').press('Tab');
  check('UI: rozsah 1-3 → „tiskne se 3 strany“, souhrn 6 stran', /tiskne se 3 strany/.test(await page.textContent('.file-card:has-text("barvy.pdf")')) && (await page.textContent('#pageTotal')).trim() === 'K tisku 6 stran v 2 souborech.', await page.textContent('#pageTotal'));
  check('UI: Pokračovat povoleno', await page.locator('#to2').isEnabled());
  // diakritika v názvu (setInputFiles s ne-ASCII cestou nevyvolá change – posíláme jako buffer)
  const p1 = await newPage(ctx, 'objednat-diakritika');
  await openWizard(p1);
  await uploadVia(p1, [{ name: 'Diplomová práce.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(FX.diakritika) }]);
  check('UI: název souboru s diakritikou, 1 soubor → „v 1 souboru“', (await readFiles(p1)).some(f => f.name === 'Diplomová práce.pdf') && (await p1.textContent('#pageTotal')).trim() === 'K tisku 2 strany v 1 souboru.', await p1.textContent('#pageTotal'));
  await p1.close();

  // ------------------------------------------------ 2. cenová matice (API) proti ceníkům
  start('2. Cenová matice, barevnost auto, rozsahy, rychlosti, doplňky');
  const [kB, kT] = await uploadKeys([FX.barvy, FX.tri]);
  const filesSpec = [{ pages: [1, 2, 3], color: [2, 4] }, { pages: [1, 2, 3], color: [] }];
  let combos = 0; const mism = [], commMism = [];
  const compareOffers = (label, spec, files, offers, opts = {}) => {
    const exp = oracle.map(p => ({ p, e: expectedQuote(p, spec, files) })).filter(x => x.e);
    const gotIds = new Set(offers.map(o => o.printer_id));
    if (exp.length !== gotIds.size || exp.some(x => !gotIds.has(x.p.id))) mism.push(`${label}: tiskárny ${[...gotIds]} vs ${exp.map(x => x.p.id)}`);
    for (const o of offers) {
      const x = exp.find(y => y.p.id === o.printer_id);
      if (!x) continue;
      const e = x.e;
      const dp = expectedPrinterDiscount(x.p, e.subtotal, opts);
      const bad = ['bw_sheets', 'color_sheets', 'sheets', 'binding_count', 'hours'].filter(k => o[k] !== e[k])
        .concat([['price_print', 'print'], ['price_binding', 'binding'], ['price_extras', 'extras'], ['price_express', 'express'], ['price_min_fill', 'fill'], ['subtotal', 'subtotal']].filter(([a, b]) => !near(o[a], e[b])).map(([a]) => a));
      if (!near(o.discount_printer, dp)) bad.push(`discount_printer ${o.discount_printer}≠${dp}`);
      if (!near(o.total, round2(o.subtotal - o.discount_printer - o.discount_platform))) bad.push('total');
      if (!near(o.commission_amount, pctOf(o.subtotal - o.discount_printer, 10)) || o.commission_pct !== 10) commMism.push(`${label} ${x.p.name}: provize ${o.commission_amount} ≠ ${pctOf(o.subtotal - o.discount_printer, 10)} (10 % z ${round2(o.subtotal - o.discount_printer)})`);
      if (bad.length) mism.push(`${label} ${x.p.name}: ${bad.join(',')} | exp ${JSON.stringify(e)} | got ${JSON.stringify({ s: o.sheets, bw: o.bw_sheets, c: o.color_sheets, pp: o.price_print, sub: o.subtotal, h: o.hours, bc: o.binding_count })}`);
    }
  };
  for (const color of ['bw', 'color', 'auto']) for (const sides of ['simplex', 'duplex']) for (const paper_size of ['A4', 'A3'])
    for (const paper_weight of [80, 100]) for (const binding of ['none', 'ring', 'hard']) for (const speed of [0, 1, 2]) for (const copies of [1, 3]) {
      const spec = { color, sides, paper_size, paper_weight, binding, speed, copies };
      const r = await call(anon, 'POST', '/api/offers', { files: [kB, kT], ranges: { [kB]: '1-3' }, ...spec, lat: 50.0755, lng: 14.4378 });
      combos++;
      if (!r.ok) { mism.push(`${JSON.stringify(spec)}: HTTP ${r.status}`); continue; }
      compareOffers(JSON.stringify(spec), spec, filesSpec, r.body.offers);
    }
  check(`cenová matice (${combos} kombinací × všechny tiskárny; rozsah 1-3, barevné strany, rychlosti) odpovídá ceníkům`, mism.length === 0, mism.slice(0, 3).join('\n'));
  bug('provize 10 % zaokrouhlená obchodně na haléře (např. 10 % z 21,75 = 2,175 → 2,18 Kč)', commMism.length === 0,
    `${commMism.length}×, např. ${commMism.slice(0, 2).join(' | ')} – src/util.js round2(): x + Number.EPSILON nestačí na binární chybu 2,175 → 2,17`);
  // velkoformát, doplňky, kopie po souborech, celý dokument
  const extraSpecs = [
    { spec: { color: 'auto', paper_size: 'A4', paper_weight: 80, binding: 'thermal', extras: { laminate: 2 }, copies: 2 }, ranges: {}, files: [{ pages: range(1, 5), color: [2, 4] }, { pages: [1, 2, 3], color: [] }] },
    { spec: { color: 'color', paper_size: 'A1', paper_weight: 120, binding: 'none', copies: 1 }, ranges: {}, files: [{ pages: range(1, 5), color: [2, 4] }, { pages: [1, 2, 3], color: [] }] },
    { spec: { color: 'bw', binding: 'hard', extras: { emboss: 1, cd_pocket: 1 }, speed: 1, copies: 1 }, ranges: { [kB]: '2, 4-5' }, files: [{ pages: [2, 4, 5], color: [2, 4] }, { pages: [1, 2, 3], color: [] }] },
    { spec: { color: 'auto', sides: 'duplex', binding: 'ring', copies: 1 }, ranges: { [kB]: '2-5' }, fileCopies: { [kB]: 2, [kT]: 4 }, files: [{ pages: [2, 3, 4, 5], color: [2, 4], copies: 2 }, { pages: [1, 2, 3], color: [], copies: 4 }] },
    { spec: { color: 'bw', binding: 'none', extras: { cover_color: 1 }, copies: 1 }, ranges: {}, files: [{ pages: range(1, 5), color: [2, 4] }, { pages: [1, 2, 3], color: [] }] },
  ];
  for (const x of extraSpecs) {
    mism.length = 0;
    const r = await call(anon, 'POST', '/api/offers', { files: [kB, kT], ranges: x.ranges, file_copies: x.fileCopies, ...x.spec });
    if (r.ok) compareOffers(JSON.stringify(x.spec), x.spec, x.files, r.body.offers); else mism.push(`HTTP ${r.status} ${short(r.body)}`);
    const label = `nabídky ${JSON.stringify(x.spec)}${x.fileCopies ? ' + kopie po souborech' : ''}${Object.keys(x.ranges).length ? ' + rozsah' : ''}`;
    check(`${label} (${r.body?.offers?.length ?? 0} nabídek)`, mism.length === 0 && (x.spec.extras?.cover_color ? r.body.offers.length === 0 : r.body.offers.length > 0), mism.slice(0, 2).join('\n'));
  }
  // ručně spočítané kontrolní body (src/seed.js)
  const vLoc = locOf(VEVERI);
  let q = (await call(anon, 'POST', '/api/quote', { files: [kB], ranges: { [kB]: '1-3' }, color: 'auto', sides: 'duplex', copies: 2, binding: 'ring', speed: 2, location_id: vLoc })).body;
  // Veveří duplex: list (1,2) barevný 13 Kč, list (3) ČB 3 Kč → (13+3)×2 = 32; vazba 2×40 = 80; super expres +80 % ze 112 = 89,6 → 201,6
  check('Veveří: auto + duplex + rozsah 1-3, 2 ks, kroužková, super expres = 201,60 Kč', q.color_sheets === 2 && q.bw_sheets === 2 && near(q.price_print, 32) && near(q.price_binding, 80) && near(q.price_express, 89.6) && q.express_pct === 80 && near(q.total, 201.6) && q.hours === 1, short(q));
  q = (await call(anon, 'POST', '/api/quote', { files: [kT], copies: 1, location_id: locOf(KARLOVO, 'Pobočka Karlovo nám.') })).body;
  check('Karlovo nám.: 3 listy × 2 Kč = 6 Kč < min. 20 Kč → doplatek 14 Kč', near(q.price_print, 6) && near(q.price_min_fill, 14) && near(q.total, 20), short(q));
  q = (await call(anon, 'POST', '/api/quote', { files: [kT], copies: 1, express: true, location_id: locOf(KOUNICOVA) })).body;
  check('staré „express: true“ = rychlost 1 (Kounicova +60 %, 1 h)', q.express_pct === 60 && q.hours === 1, short(q));
  let r = await call(anon, 'POST', '/api/quote', { files: [kT], speed: 'super', location_id: locOf(KOUNICOVA) });
  check('super expres u tiskárny bez super expresu → 400', r.status === 400 && /nenabízí/.test(r.body.error), short(r));
  r = await call(anon, 'POST', '/api/offers', { files: [kT], speed: 2 });
  check('nabídky se super expresem jen od tiskáren, které ho mají', r.ok && r.body.offers.length > 0 && r.body.offers.every(o => oracle.find(p => p.id === o.printer_id).services.super), [...new Set(r.body.offers.map(o => o.printer_name))].join(', '));
  r = await call(anon, 'POST', '/api/quote', { files: [kB], ranges: { [kB]: '9' }, location_id: vLoc });
  check('rozsah mimo dokument → 400 česky', r.status === 400 && /mimo dokument/.test(r.body.error), short(r));
  r = await call(anon, 'POST', '/api/quote', { files: [kB], ranges: { [kB]: 'a-b' }, location_id: vLoc });
  check('rozsah v neplatném formátu → 400', r.status === 400 && /neplatný formát/.test(r.body.error), short(r));
  r = await call(anon, 'POST', '/api/quote', { files: [kB], file_copies: { [kB]: 0 }, location_id: vLoc });
  check('kopie souboru 0 → 400', r.status === 400 && /1–500/.test(r.body.error), short(r));
  r = await call(anon, 'POST', '/api/offers', { files: [kB], copies: 600 });
  check('600 kopií → 400 (max. 500)', r.status === 400 && /500/.test(r.body.error), short(r));
  r = await call(anon, 'POST', '/api/offers', { files: [] });
  check('nabídky bez souborů → 400', r.status === 400 && /alespoň jeden/.test(r.body.error), short(r));
  r = await call(anon, 'POST', '/api/quote', { files: [kT], location_id: 99999 });
  check('quote s neexistující provozovnou → 400', r.status === 400, short(r));
  r = await call(anon, 'POST', '/api/offers', { files: [kB], extras: { emboss: 6000 } });
  check('nesmyslné množství doplňku → 400', r.status === 400, short(r));

  // závěrečná práce + termín
  const farDl = new Date(Date.now() + 30 * 864e5).toISOString(), nearDl = new Date(Date.now() + 30 * 60e3).toISOString();
  r = await call(anon, 'POST', '/api/offers', { files: [kB, kT], thesis: true, binding: 'hard', extras: { emboss: 1 }, deadline: farDl, lat: 50.0755, lng: 14.4378 });
  check('závěrečná práce: pevná vazba + ražba jen u tiskáren, které je nabízejí', r.ok && r.body.offers.length > 0 && r.body.offers.every(o => [KARLOVO.id, VEVERI.id, KH.id].includes(o.printer_id)), r.ok ? [...new Set(r.body.offers.map(o => o.printer_name))].join(', ') : short(r));
  check('termín za 30 dní → meets_deadline true u všech', r.ok && r.body.offers.every(o => o.meets_deadline === true));
  r = await call(anon, 'POST', '/api/offers', { files: [kB, kT], thesis: true, binding: 'hard', deadline: nearDl });
  check('termín za 30 min → meets_deadline = (ready_at ≤ termín), standardní tisk nestihne', r.ok && r.body.offers.every(o => o.meets_deadline === (o.ready_at != null && o.ready_at <= nearDl)) && r.body.offers.some(o => o.meets_deadline === false),
    r.ok ? r.body.offers.map(o => `${o.printer_name}:${o.meets_deadline}`).join(', ') : short(r));
  r = await call(anon, 'POST', '/api/offers', { files: [kT] });
  check('bez termínu → meets_deadline null', r.ok && r.body.offers.every(o => o.meets_deadline === null));
  r = await call(anon, 'POST', '/api/offers', { files: [kT], deadline: 'zítra' });
  check('neplatný termín → 400', r.status === 400 && /termín/.test(r.body.error), short(r));

  // ------------------------------------------------ 3. nabídky: řazení, propagace, mapa
  start('3. Nabídky: propagace, řazení, filtry (API + UI)');
  const offersPraha = (await call(anon, 'POST', '/api/offers', { files: [kB, kT], ranges: { [kB]: '1-3' }, color: 'auto', binding: 'ring', copies: 3, speed: 1, lat: 50.0755, lng: 14.4378 })).body.offers;
  check('API: promoted jen u provozoven Karlovo nám. (TOP Praha)', offersPraha.filter(o => o.promoted).length === KARLOVO.locations.length && offersPraha.filter(o => o.promoted).every(o => o.printer_id === KARLOVO.id), offersPraha.filter(o => o.promoted).map(o => o.location_name).join());
  check('API: nabídka nese hodnocení, ověření, auto_accept, vzdálenost, ready_at', offersPraha.every(o => 'rating_avg' in o && 'verified' in o && typeof o.distance_km === 'number' && o.ready_at)
    && offersPraha.find(o => o.printer_id === KARLOVO.id).auto_accept === true && near(offersPraha.find(o => o.printer_id === KARLOVO.id).rating_avg, 4.5));
  const offersBrno = (await call(anon, 'POST', '/api/offers', { files: [kT], lat: 49.1951, lng: 16.6068 })).body.offers;
  check('API: TOP pozice platí jen pro provozovny v Praze (brněnské nabídky nejsou propagované)', offersBrno.filter(o => o.city === 'Brno').length > 0 && offersBrno.every(o => o.promoted === (o.printer_id === KARLOVO.id && o.city === 'Praha')));

  await page.click('#to2');
  await page.waitForSelector('section[data-step="2"]:not(.hidden)');
  check('krok 2: volba „Barevně jen barevné strany“ je dostupná', await page.locator('input[name=color][value=auto]').isEnabled());
  check('krok 2: nápověda „Rozpoznáno 1 barevná strana ve vybraném rozsahu“', /Rozpoznáno 1 barevná strana ve vybraném rozsahu/.test(await page.textContent('#colorHint')), await page.textContent('#colorHint'));
  check('krok 2: 6 gramáží, 5 formátů, 4 vazby, 3 rychlosti, 4 doplňky', await page.locator('input[name=paper_weight]').count() === 6 && await page.locator('input[name=paper_size]').count() === 5
    && await page.locator('input[name=binding]').count() === 4 && await page.locator('input[name=speed]').count() === 3 && await page.locator('[data-extra]').count() === 4);
  check('krok 2: souhrn specifikace při vstupu', /^6 stran × 1 kopie · A4 80 g\/m² · Černobíle · Jednostranně · Bez vazby$/.test((await page.textContent('#specSummary')).trim()), await page.textContent('#specSummary'));
  // závěrečná práce předvybere pevnou vazbu a ukáže termín
  await page.locator('#thesis').check();
  check('závěrečná práce → pevná vazba předvybrána, pole termínu viditelné', await page.locator('input[name=binding][value=hard]').isChecked() && await page.locator('#deadline').isVisible());
  await page.locator('#xc_emboss').check();
  check('ražba předvyplní množství = počet kopií a je v souhrnu', await page.inputValue('#xq_emboss') === '1' && /Ražba písma na desky 1×/.test(await page.textContent('#specSummary')) && /závěrečná práce/.test(await page.textContent('#specSummary')), await page.textContent('#specSummary'));
  await page.locator('#xc_emboss').uncheck();
  await page.locator('#thesis').uncheck();
  await setParams(page, { color: 'auto', binding: 'ring', speed: 'express', copies: 3 });
  check('souhrn: auto, kroužková, expres, 3 kopie', /6 stran × 3 kopie · A4 80 g\/m² · Barevně jen barevné strany · Jednostranně · Kroužková vazba · EXPRES/.test(await page.textContent('#specSummary')), await page.textContent('#specSummary'));
  await page.fill('#copies', '1000');
  await page.locator('#copies').dispatchEvent('input');
  check('kopie nad 500 → omezeno na 500 s hláškou', await page.inputValue('#copies') === '500' && /500/.test(await lastToast(page, { err: true }) || ''));
  await page.fill('#copies', '3'); await page.locator('#copies').dispatchEvent('input');
  await page.click('#to3'); await waitOffers(page);
  check('výchozí město Praha, řazení „Doporučené“', await page.inputValue('#city') === 'Praha' && /active/.test(await page.getAttribute('#sortTabs [data-sort=recommended]', 'class')));
  let cards = await readOffers(page);
  const within = (list, rr) => list.filter(x => x.distance_km <= rr);
  check('okruh 30 km (Praha) → jen pražské provozovny', cards.length === within(offersPraha, 30).length && cards.length > 0, `${cards.length} vs ${within(offersPraha, 30).length}`);
  check('Doporučené: propagované nabídky první a označené „Propagováno“', cards[0].promoted && cards[0].name === KARLOVO.name && cards.filter(c => c.promoted).every(c => c.name === KARLOVO.name)
    && cards.findIndex(c => !c.promoted) === cards.filter(c => c.promoted).length, cards.map(c => `${c.name}${c.promoted ? '[P]' : ''}`).join(', '));
  check('vysvětlení pořadí „Doporučené“ zobrazeno', await page.locator('#rankInfo').isVisible());
  const apiByLoc = Object.fromEntries(offersPraha.map(o => [o.location_id, o]));
  check('ceny v kartách = API nabídky', cards.every(c => near(parseMoney(c.price), apiByLoc[c.loc].total)), cards.map(c => `${c.name} ${c.price} vs ${apiByLoc[c.loc]?.total}`).join('; '));
  check('karty: hodnocení, ověřená, auto přijetí, rozpis listů ČB + barevně', cards.some(c => /4,5/.test(c.text) && /Ověřená tiskárna/.test(c.text) && /přijímá automaticky/.test(c.text))
    && cards.every(c => /ČB × [\d,]+ Kč \+ \d+ list\S* barevně × [\d,]+ Kč/.test(c.text)), cards[0].text);
  check('markery na mapě = počet nabídek', await page.locator('#offerMap .leaflet-marker-icon').count() === cards.length);
  await page.click('#sortTabs [data-sort=distance]');
  cards = await readOffers(page);
  const dists = cards.map(c => apiByLoc[c.loc].distance_km);
  check('řazení Nejbližší', dists.every((d, i) => !i || dists[i - 1] <= d) && /nejblíže/.test(cards[0].text), dists.join(', '));
  check('mimo „Doporučené“ je vysvětlení pořadí skryté', !(await page.locator('#rankInfo').isVisible()));
  await page.click('#sortTabs [data-sort=price]');
  cards = await readOffers(page);
  const prices = cards.map(c => parseMoney(c.price));
  check('řazení Nejlevnější', prices.every((p, i) => !i || prices[i - 1] <= p) && /nejlevnější/.test(cards[0].text), prices.join(', '));
  await page.click('#sortTabs [data-sort=speed]');
  cards = await readOffers(page);
  const readyOrder = cards.map(c => apiByLoc[c.loc].ready_at);
  check('řazení Nejrychlejší', readyOrder.every((x, i) => !i || new Date(readyOrder[i - 1]) <= new Date(x)) && /nejrychlejší/.test(cards[0].text), readyOrder.join(', '));
  await page.selectOption('#radius', '');
  cards = await readOffers(page);
  check('celá ČR → všechny provozovny', cards.length === offersPraha.length, `${cards.length} vs ${offersPraha.length}`);
  await page.selectOption('#radius', '30');
  await page.selectOption('#city', 'Brno'); await waitOffers(page);
  cards = await readOffers(page);
  check('město Brno → jen brněnské nabídky, nikdo propagovaný', cards.length === 2 && cards.every(c => /Brno/.test(c.text) && !c.promoted), cards.map(c => c.name).join(', '));
  await page.selectOption('#city', 'Plzeň'); await waitOffers(page);
  check('Plzeň → hláška se vzdáleností nejbližší a výzvou zvětšit okruh', /nejbližší tiskárna je/.test(await page.textContent('#offers')) && /Zvětšete okruh/.test(await page.textContent('#offers')), await page.textContent('#offers'));
  await page.click('#geo'); await waitOffers(page); await page.waitForTimeout(300);
  cards = await readOffers(page);
  check('Moje poloha (Brno) → brněnské nabídky', cards.length >= 1 && cards.every(c => /Brno/.test(c.text)), cards.map(c => c.name).join(', '));
  await page.selectOption('#city', 'Praha'); await waitOffers(page);
  await page.click('#sortTabs [data-sort=recommended]');
  // nenabízená kombinace
  await page.click('section[data-step="3"] [data-back="2"]');
  await setParams(page, { paper_size: 'A3', paper_weight: 250 });
  await page.click('#to3'); await waitOffers(page);
  check('nenabízená kombinace (A3 250 g) → srozumitelná hláška, Pokračovat zakázáno', /nenabízí žádná tiskárna/.test(await page.textContent('#offers')) && await page.locator('#to4').isDisabled(), await page.textContent('#offers'));
  await page.click('section[data-step="3"] [data-back="2"]');
  await setParams(page, { paper_size: 'A4', paper_weight: 80 });
  // termín odevzdání v UI: filtr „jen tiskárny, které stihnou“
  await page.locator('#thesis').check();
  // datetime-local je v časovém pásmu prohlížeče – hodnotu spočítáme v něm
  await page.fill('#deadline', await page.evaluate(() => { const d = new Date(Date.now() + 40 * 60e3), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; }));
  await page.locator('#deadline').dispatchEvent('change');
  await page.click('#to3'); await waitOffers(page);
  cards = await readOffers(page);
  check('termín za 40 min: karty označené „Nestihne termín“, filtr termínu zobrazen', await page.locator('#deadlineFilterWrap').isVisible() && cards.some(c => /Nestihne termín/.test(c.text)), cards.map(c => c.text.slice(0, 60)).join(' | '));
  await page.locator('#deadlineFilter').check();
  const lateLeft = (await readOffers(page)).filter(c => /Nestihne termín/.test(c.text)).length;
  check('filtr „Jen tiskárny, které stihnou termín“ skryje pozdní nabídky', lateLeft === 0);
  await page.locator('#deadlineFilter').uncheck();
  await page.click('section[data-step="3"] [data-back="2"]');
  await page.locator('#thesis').uncheck();
  await setParams(page, { binding: 'ring' });
  await page.click('#to3'); await waitOffers(page);
  // výběr nabídky
  const kLoc = locOf(KARLOVO, 'Pobočka Karlovo nám.');
  await page.locator('#offers .offer').nth(1).click();
  check('výběr nabídky kliknutím', (await readOffers(page))[1].selected && await page.locator('#to4').isEnabled());
  await page.locator('#offerMap .leaflet-marker-icon').first().click({ force: true });
  check('výběr nabídky kliknutím na marker', (await readOffers(page)).some(c => c.selected));
  await page.locator(`#offers .offer[data-loc="${kLoc}"]`).click();
  await page.click('section[data-step="3"] [data-back="2"]'); await page.click('#to3'); await waitOffers(page);
  check('výběr zůstane po návratu z parametrů', (await readOffers(page)).find(c => c.loc === kLoc)?.selected === true);
  await page.screenshot({ path: path.join(SHOTS, 'desktop-offers.png'), fullPage: true });

  // ------------------------------------------------ 4. slevy (API)
  start('4. Slevové kódy, akce tiskáren, doporučení, formát částek');
  const newMail = s => `${s}.${RUN}@example.cz`;
  const [kP1] = await uploadKeys([FX.pet]);
  const albLoc = locOf(ALBERTOV);
  // VITEJ30 (platforma, první objednávka, od 150 Kč): Albertov 5 stran × 20 kopií × 1,5 = 150
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], copies: 20, location_id: albLoc, coupon: 'vitej30', email: newMail('kupon') })).body;
  check('VITEJ30 (malými písmeny) u nového zákazníka → applied, sleva platformy 30 Kč', q.coupon_status === 'applied' && q.coupon_valid === true && near(q.discount_platform, 30) && near(q.discount_printer, 0) && near(q.total, 120), short(q));
  check('VITEJ30: provize se počítá z ceny před slevou platformy (10 % ze 150 = 15 Kč)', near(q.base, 150) && near(q.commission_amount, 15), short({ base: q.base, c: q.commission_amount }));
  check('VITEJ30: discount_note česky „(−30,00 Kč, sleva CMYK.cz)“', /Uvítací kód CMYK.*\(−30,00 Kč, sleva CMYK\.cz\)/.test(q.discount_note || ''), q.discount_note);
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], copies: 19, location_id: albLoc, coupon: 'VITEJ30', email: newMail('kupon') })).body;
  check('VITEJ30 pod 150 Kč (142,50) → invalid s hláškou, bez slevy', q.coupon_status === 'invalid' && q.coupon_valid === false && /není platný/.test(q.coupon_message) && near(q.discount_platform, 0), short(q));
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], copies: 20, location_id: albLoc, coupon: 'VITEJ30', email: STUDENT })).body;
  check('VITEJ30 pro e-mail zákazníka s historií objednávek → invalid (jen první objednávka)', q.coupon_status === 'invalid' && near(q.discount_platform, 0), short(q));
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], copies: 20, location_id: albLoc, coupon: 'NEEXISTUJE' })).body;
  check('neexistující kód → invalid', q.coupon_status === 'invalid' && q.coupon_valid === false, short(q));
  r = await call(anon, 'POST', '/api/orders', { files: [kP1], copies: 19, location_id: albLoc, coupon: 'VITEJ30', email: newMail('kupon'), phone: '777123456', consent: true, payment_method: 'card' });
  check('objednávka s neplatným kódem → 400', r.status === 400 && /Slevový kód není platný/.test(r.body.error), short(r));
  // BRNO50 (Veveří, od 300 Kč): 5 stran barevně × 10 × 7,5 = 375
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], color: 'color', copies: 10, location_id: vLoc, coupon: 'BRNO50' })).body;
  check('BRNO50 u Veveří (375 Kč) → applied, sleva tiskárny 50 Kč, provize z 325 Kč', q.coupon_status === 'applied' && near(q.discount_printer, 50) && near(q.total, 325) && near(q.commission_amount, 32.5) && /\(−50,00 Kč, sleva tiskárny\)/.test(q.discount_note || ''), short(q));
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], color: 'color', copies: 10, location_id: albLoc, coupon: 'BRNO50' })).body;
  check('BRNO50 u jiné tiskárny → invalid', q.coupon_status === 'invalid', short(q));
  // not_better: Veveří dočasně vypíše akci −40 % bez kódu (akce se nesčítají)
  if (!pctx[VEVERI.id]) pctx[VEVERI.id] = await printerLogin(printerOf(VEVERI));
  const tmpPromo = await call(pctx[VEVERI.id], 'POST', '/api/printer/promotions', { name: `Test −40 % ${RUN}`, kind: 'percent', value: 40 });
  check('tiskárna založila dočasnou akci −40 %', tmpPromo.ok, short(tmpPromo));
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], color: 'color', copies: 10, location_id: vLoc, coupon: 'BRNO50' })).body;
  check('BRNO50 při výhodnější akci −40 % → not_better (platný, ale neuplatněn)', q.coupon_status === 'not_better' && q.coupon_valid === true && /výhodnější/.test(q.coupon_message) && near(q.discount_printer, 150) && near(q.total, 225), short(q));
  const offV = (await call(anon, 'POST', '/api/offers', { files: [kP1], color: 'color', copies: 10, coupon: 'BRNO50' })).body.offers.find(o => o.printer_id === VEVERI.id);
  check('nabídka Veveří ukazuje výhodnější akci −40 %', offV && near(offV.discount_printer, 150) && /Test −40 %.*\(−150,00 Kč, sleva tiskárny\)/.test(offV.discount_note || ''), offV && offV.discount_note);
  if (tmpPromo.ok) await call(pctx[VEVERI.id], 'DELETE', `/api/printer/promotions/${tmpPromo.body.id}`);
  // akce na první objednávku (Kutná Hora −20 %) – české desetinné číslo v discount_note
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], paper_weight: 100, location_id: locOf(KH), email: newMail('kh') })).body;
  check('Kutná Hora −20 % první objednávka: 12,50 Kč → sleva 2,50 Kč', near(q.subtotal, 12.5) && near(q.discount_printer, 2.5) && near(q.total, 10), short(q));
  check('discount_note s desetinnou čárkou „−2,50 Kč“ (ne 2.5)', /\(−2,50 Kč, sleva tiskárny\)/.test(q.discount_note || '') && !/\d\.\d/.test(q.discount_note || ''), q.discount_note);
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], paper_weight: 100, location_id: locOf(KH), email: STUDENT })).body;
  check('Kutná Hora: e-mail zákazníka s historií → bez slevy na první objednávku', near(q.discount_printer, 0), short(q));
  // studentská akce Karlovo platí jen pro přihlášeného ověřeného studenta
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], copies: 10, location_id: kLoc, email: STUDENT })).body;
  check('Karlovo studentská sleva: anonymně se studentským e-mailem → neuplatní se', near(q.discount_printer, 0), short(q));
  // doporučení
  r = await call(anon, 'POST', '/api/quote', { files: [kP1], copies: 10, location_id: albLoc, referral: 'XXXXXX' });
  check('neexistující kód doporučení → 400', r.status === 400 && /Kód doporučení neexistuje/.test(r.body.error), short(r));
  r = await call(anon, 'POST', '/api/offers', { files: [kP1], referral: 'XXXXXX' });
  check('neexistující kód doporučení i v nabídkách → 400', r.status === 400, short(r));

  // ------------------------------------------------ 5. zákaznický účet – přihlášení
  start('5. Zákaznický účet: přihlášení odkazem, profil, kredit, oblíbené');
  r = await call(anon, 'POST', '/api/customer/login', { email: 'neplatny' });
  check('login s neplatným e-mailem → 400', r.status === 400, short(r));
  const rlMail = newMail('limit');
  const rl = [];
  for (let i = 0; i < 6; i++) rl.push(await call(anon, 'POST', '/api/customer/login', { email: i % 2 ? rlMail.toUpperCase() : rlMail }));
  check('login: 5 odkazů OK s demo_link', rl.slice(0, 5).every(x => x.ok && x.body.ok && /^\/ucet\.html\?prihlaseni=[0-9a-f]+$/.test(x.body.demo_link)), short(rl[0]));
  check('login: 6. odkaz do 15 min (i s jinou velikostí písmen) → 429', rl[5].status === 429 && /15 minut/.test(rl[5].body.error), short(rl[5]));
  r = await call(anon, 'POST', '/api/customer/verify', { token: 'neplatny' });
  check('verify s neplatným tokenem → 400', r.status === 400 && /neplatný nebo vypršel/.test(r.body.error), short(r));
  check('GET /customer/me bez přihlášení → customer null', (await call(anon, 'GET', '/api/customer/me')).body.customer === null);
  r = await call(anon, 'GET', '/api/customer/orders');
  check('GET /customer/orders bez přihlášení → 401', r.status === 401, short(r));
  r = await call(anon, 'POST', `/api/customer/favorites/${SMICHOV.id}`, {});
  check('oblíbené bez přihlášení → 401', r.status === 401);
  // přihlášení studenta přes UI
  const sctx = await browser.newContext(ctxOpts);
  await blockExternal(sctx);
  const sp = await newPage(sctx, 'ucet');
  await sp.goto(`${BASE}/ucet.html`);
  await sp.waitForSelector('#loginForm');
  await sp.fill('#loginEmail', STUDENT);
  await sp.click('#loginBtn');
  await sp.waitForSelector('#demoLink');
  check('UI: po žádosti o odkaz hláška + DEMO odkaz', /Odkaz pro přihlášení jsme poslali/.test(await sp.textContent('#loginResult')));
  const demoHref = await sp.getAttribute('#demoLink', 'href');
  await Promise.all([sp.waitForURL(/ucet\.html/), sp.click('#demoLink')]);
  await sp.waitForSelector('#orders table, #orders p:not(.muted)', { timeout: 10000 }).catch(() => {});
  await sp.waitForFunction(() => !/Načítám/.test(document.querySelector('#orders')?.textContent || 'Načítám') && !/Načítám/.test(document.querySelector('#credit')?.textContent || 'Načítám'), null, { timeout: 10000 }).catch(() => {});
  check('UI: přihlášen – účet se studentským štítkem a hláškou o ověření', /Studentský účet/.test(await sp.textContent('#app')) && /Studentský účet ověřen/.test(await sp.textContent('#app')), (await sp.textContent('#app')).slice(0, 200));
  check('UI: token odstraněn z adresy', !/prihlaseni=/.test(sp.url()), sp.url());
  check('UI: historie objednávek (5 ze seedu) s tlačítky Objednat znovu a Ohodnotit', await sp.locator('#orders tbody tr').count() >= 5 && await sp.locator('#orders [data-reorder]').count() >= 5 && await sp.locator('#orders a', { hasText: 'Ohodnotit' }).count() >= 1);
  const me0 = (await call(sctx.request, 'GET', '/api/customer/me')).body.customer;
  check('API /me: student, telefon a jméno ze seedu, referral_code, has_orders', me0 && me0.email === STUDENT && me0.student_verified && me0.has_orders && me0.phone === '+420600111222' && me0.name === 'Demo Student' && /^[A-Z0-9]{6}$/.test(me0.referral_code), short(me0));
  const tok = demoHref.split('prihlaseni=')[1];
  r = await call(anon, 'POST', '/api/customer/verify', { token: tok });
  check('přihlašovací odkaz lze použít jen jednou → 400', r.status === 400, short(r));
  const cr0 = (await call(sctx.request, 'GET', '/api/customer/credit')).body;
  check('kredit: zůstatek = součet pohybů, věrnostní kredit 2 % z vyzvednutých objednávek ze seedu (13,89 Kč)', near(cr0.balance, round2(cr0.entries.reduce((s, e) => s + e.amount, 0))) && near(cr0.balance, 13.89) && cr0.entries.filter(e => e.type === 'loyalty').length === 5, short(cr0));
  check('kredit: odkaz pro doporučení s kódem', cr0.referral_code === me0.referral_code && cr0.referral_link.endsWith(`/objednat.html?ref=${cr0.referral_code}`), short(cr0));
  check('UI: kredit zobrazen v účtu i v hlavičce', (await sp.textContent('#credit .credit-big')).replace(/\s/g, ' ').includes(kc(cr0.balance).replace(/\s/g, ' ')) && (await sp.textContent('#cmykCustLink')).replace(/\s/g, ' ').includes(kc(cr0.balance).replace(/\s/g, ' ')), await sp.textContent('#credit .credit-big'));
  check('UI: kód doporučení v účtu', await sp.inputValue('#refCode') === cr0.referral_code);
  // profil
  r = await call(sctx.request, 'PUT', '/api/customer/me', { phone: 'abc' });
  check('profil: neplatný telefon → 400', r.status === 400, short(r));
  await sp.locator('#pSms').check();
  await clearToasts(sp);
  await sp.click('#profileBtn');
  t = await lastToast(sp, { err: false });
  check('UI: uložení profilu (SMS upozornění)', /Profil uložen/.test(t || '') && (await call(sctx.request, 'GET', '/api/customer/me')).body.customer.notify_sms === true, t);
  await call(sctx.request, 'PUT', '/api/customer/me', { notify_sms: false });
  // nový zákazník: první přihlášení založí účet
  const newLogin = await call(anon, 'POST', '/api/customer/login', { email: newMail('novy') });
  const nctx = await pwRequest.newContext();
  r = await call(nctx, 'POST', '/api/customer/verify', { token: newLogin.body.demo_link.split('=')[1] });
  const nme = (await call(nctx, 'GET', '/api/customer/me')).body.customer;
  check('nový zákazník: přihlášení odkazem založí účet (ne-student, bez objednávek, kredit 0)', r.ok && r.body.student === false && nme && nme.email === newMail('novy') && !nme.student_verified && !nme.has_orders && nme.credit === 0, short(nme));
  await call(nctx, 'POST', '/api/customer/logout', {});
  check('odhlášení → /me null', (await call(nctx, 'GET', '/api/customer/me')).body.customer === null);
  // studentská akce a kredit (přihlášený student)
  q = (await call(sctx.request, 'POST', '/api/quote', { files: [kP1], copies: 10, location_id: kLoc })).body;
  check('přihlášený ověřený student: studentská sleva Karlovo 10 % (100 Kč → −10,00 Kč)', near(q.subtotal, 100) && near(q.discount_printer, 10) && /Studentská sleva 10 % \(−10,00 Kč, sleva tiskárny\)/.test(q.discount_note || ''), short(q));
  q = (await call(sctx.request, 'POST', '/api/quote', { files: [kP1], copies: 2, location_id: albLoc, use_credit: true })).body;
  check('kredit max. 50 %: objednávka 15 Kč → čerpáno 7,50 Kč', near(q.credit_used, round2(Math.min(cr0.balance, 7.5))) && near(q.total, 15 - q.credit_used) && q.credit_available === cr0.balance && /Kredit CMYK\.cz \(−7,50 Kč\)/.test(q.discount_note || ''), short(q));
  q = (await call(sctx.request, 'POST', '/api/quote', { files: [kP1], copies: 20, location_id: albLoc, use_credit: true })).body;
  check('kredit: objednávka 150 Kč → čerpán celý zůstatek', near(q.credit_used, cr0.balance) && near(q.total, round2(150 - cr0.balance)) && q.discount_note.includes(`Kredit CMYK.cz (−${kc(cr0.balance)})`), short(q));
  q = (await call(sctx.request, 'POST', '/api/quote', { files: [kP1], copies: 20, location_id: albLoc })).body;
  check('bez use_credit se kredit nečerpá', near(q.credit_used, 0) && near(q.total, 150), short(q));
  q = (await call(anon, 'POST', '/api/quote', { files: [kP1], copies: 20, location_id: albLoc, use_credit: true, email: STUDENT })).body;
  check('anonymně se studentským e-mailem nelze čerpat kredit', near(q.credit_used, 0) && q.credit_available === 0, short(q));
  r = await call(sctx.request, 'POST', '/api/quote', { files: [kP1], copies: 10, location_id: albLoc, referral: cr0.referral_code });
  check('vlastní kód doporučení → 400', r.status === 400 && /Vlastní kód/.test(r.body.error), short(r));
  // oblíbené
  r = await call(sctx.request, 'POST', `/api/customer/favorites/${SMICHOV.id}`, {});
  check('přidání oblíbené tiskárny', r.ok);
  check('neexistující tiskárna do oblíbených → 404', (await call(sctx.request, 'POST', '/api/customer/favorites/99999', {})).status === 404);
  const favOffers = (await call(sctx.request, 'POST', '/api/offers', { files: [kP1] })).body.offers;
  check('nabídky: favorite jen u oblíbené tiskárny', favOffers.filter(o => o.favorite).length > 0 && favOffers.every(o => o.favorite === (o.printer_id === SMICHOV.id)));
  check('katalog: favorite u přihlášeného', (await call(sctx.request, 'GET', '/api/printers')).body.find(p => p.id === SMICHOV.id).favorite === true);
  const kp = await newPage(sctx, 'katalog');
  await kp.goto(`${BASE}/katalog.html?mesto=Praha`);
  await kp.waitForSelector('#list .pcard');
  check('UI katalog: oblíbená tiskárna má plnou hvězdičku', await kp.locator(`button[data-fav="${SMICHOV.id}"].on`).count() === 1);
  check('UI katalog Praha: první karta propagovaná, vysvětlení řazení', /Propagováno/.test(await kp.locator('#list .pcard').first().textContent()) && await kp.locator('#list .pcard.promoted').count() === 1 && /zaplacenou vyšší pozicí/.test(await kp.textContent('#sortNote')));
  await kp.click(`button[data-fav="${KARLOVO.id}"]`);
  t = await lastToast(kp, { err: false });
  check('UI katalog: přidání do oblíbených hvězdičkou', /přidána do oblíbených/.test(t || '') && await kp.locator(`button[data-fav="${KARLOVO.id}"].on`).count() === 1, t);
  await sp.goto(`${BASE}/ucet.html`);
  await sp.waitForSelector('#favs .fav-item');
  check('UI účet: seznam oblíbených (2)', await sp.locator('#favs .fav-item').count() === 2, await sp.textContent('#favs'));
  await sp.locator('#favs .fav-item', { hasText: KARLOVO.name }).locator('[data-unfav]').click();
  await sp.waitForFunction(() => document.querySelectorAll('#favs .fav-item').length === 1);
  check('UI účet: odebrání z oblíbených', (await call(sctx.request, 'GET', '/api/customer/favorites')).body.map(f => f.id).join() === String(SMICHOV.id));
  await kp.close();

  // ------------------------------------------------ 6. objednávka přes UI (anonymně), kupón, platba kartou
  start('6. Kontakt, kupón, objednávka a platba kartou (UI)');
  await page.click('#to4');
  await page.waitForSelector('section[data-step="4"]:not(.hidden)');
  let fin = await waitSummary(page);
  const mainSpec = { color: 'auto', binding: 'ring', speed: 1, copies: 3 };
  const mainFiles = [{ pages: [1, 2, 3], color: [2, 4] }, { pages: [1, 2, 3], color: [] }];
  const kExp = expectedQuote(KARLOVO, mainSpec, mainFiles);
  check('shrnutí: celková cena dle ceníku (Karlovo, auto, kroužková, expres, 3 ks)', near(parseMoney(fin.match(/Celkem k úhradě\s*([\d\s ,]+Kč)/)[1]), kExp.subtotal), `${fin} | očekáváno ${kExp.subtotal}`);
  check('shrnutí: řádky ČB / barevně / vazba / expres', /Tisk ČB \(15 listů × 2 Kč\)/.test(fin) && /Tisk barevně \(3 listy × 8 Kč\)/.test(fin) && /Vazba – Kroužková vazba \(3 × 45 Kč\)/.test(fin) && /Příplatek za rychlost – Expres \(\+50 %\)/.test(fin), fin);
  check('nepřihlášený: nabídka přihlášení, bez kreditu', /Přihlaste se/.test(await page.textContent('#customerBox')) && !(await page.locator('#creditBox').isVisible()));
  const trySubmit = async (fill) => {
    await clearToasts(page);
    for (const [sel, v] of Object.entries(fill)) {
      if (sel === '#consent') await page.locator('#consent').setChecked(v); else await page.fill(sel, v);
    }
    await page.click('#submit');
    return lastToast(page, { err: true, timeout: 4000 });
  };
  t = await trySubmit({ '#email': '', '#phone': '', '#consent': false });
  check('prázdný e-mail → chyba', /platný e-mail/.test(t || ''), t);
  t = await trySubmit({ '#email': 'jan@novak', '#phone': '+420 777 123 456', '#consent': true });
  check('e-mail bez domény → chyba', /platný e-mail/.test(t || ''), t);
  t = await trySubmit({ '#email': newMail('jan'), '#phone': 'abc def ghi', '#consent': true });
  check('telefon s písmeny → chyba', /telefonní/.test(t || ''), t);
  t = await trySubmit({ '#email': newMail('jan'), '#phone': '+420 777 123 456', '#consent': false });
  check('bez souhlasu → chyba', /souhlasit/.test(t || ''), t);
  check('tlačítko Objednat po chybě opět aktivní', await page.locator('#submit').isEnabled());
  // kupón
  await page.fill('#coupon', 'NEPLATNY');
  await page.click('#couponBtn');
  fin = await waitSummary(page);
  check('UI: neplatný kód → chybová hláška u pole', /není platný/.test(await page.textContent('#couponMsg')), await page.textContent('#couponMsg'));
  t = await trySubmit({ '#consent': true });
  check('UI: odeslání s neplatným kódem zablokováno', /Slevový kód není platný/.test(t || ''), t);
  await page.fill('#coupon', 'VITEJ30');
  fin = await waitSummary(page);
  await page.waitForFunction(() => /uplatněn/.test(document.querySelector('#couponMsg').textContent), null, { timeout: 5000 }).catch(() => {});
  check('UI: VITEJ30 → „Kód uplatněn“', /Kód uplatněn: Uvítací kód CMYK/.test(await page.textContent('#couponMsg')), await page.textContent('#couponMsg'));
  check('UI: shrnutí s mezisoučtem a slevou CMYK.cz −30,00 Kč', /Mezisoučet/.test(fin) && /Sleva CMYK\.cz – Uvítací kód CMYK.*−30,00 Kč/.test(fin) && near(parseMoney(fin.match(/Celkem k úhradě\s*([\d\s ,]+Kč)/)[1]), round2(kExp.subtotal - 30)), fin);
  await page.fill('#name', `Jan ${XSS}`);
  await page.fill('#note', `Prosím průhledné desky ${XSS}`);
  await page.locator('#consent').setChecked(true);
  await Promise.all([page.waitForURL(/objednavka\.html\?kod=/, { timeout: 10000 }), page.click('#submit')]);
  const url1 = new URL(page.url());
  const CODE1 = url1.searchParams.get('kod'), T1 = url1.searchParams.get('t');
  check('objednávka vytvořena, přesměrování na stránku objednávky', !!CODE1 && !!T1, page.url());
  await page.waitForSelector('.code-big');
  let o1 = await getOrder(CODE1, T1);
  check('objednávka: částky = ceník − VITEJ30, kód uložen, provize z ceny před slevou platformy', near(o1.subtotal, kExp.subtotal) && near(o1.total, round2(kExp.subtotal - 30)) && o1.coupon_code === 'VITEJ30' && near(o1.discount_platform, 30) && near(o1.commission_amount, pctOf(kExp.subtotal, 10)), short({ s: o1.subtotal, t: o1.total, c: o1.coupon_code, cm: o1.commission_amount }));
  check('objednávka: auto barevnost (3 barevné / 15 ČB listů), rozsah souboru 1-3, expres', o1.color === 'auto' && o1.color_sheets === 3 && o1.bw_sheets === 15 && o1.express === 1 && o1.speed_label === 'Expres'
    && o1.files.find(f => f.original_name === 'barvy.pdf').page_range === '1-3' && o1.files.find(f => f.original_name === 'barvy.pdf').pages_selected === 3, short({ c: o1.color, cs: o1.color_sheets, bs: o1.bw_sheets, f: o1.files }));
  checkVs('UI objednávka', o1);
  let app = await page.textContent('#app');
  check('stránka: stav „Čeká na platbu“, karta výchozí', /Čeká na platbu/.test(app) && await page.locator('[data-pane=card]').isVisible());
  check('stránka: rozpis s ČB + barevně, sleva CMYK.cz (kód VITEJ30), uplatněné akce s „−30,00 Kč“', /Tisk \(15 listů ČB \+ 3 listy barevně\)/.test(app) && /Sleva CMYK\.cz \(kód VITEJ30\)/.test(app) && /Uplatněné akce: .*−30,00 Kč/.test(app), app.slice(0, 600));
  check('stránka: soubor „strany 1-3 (3 strany z 5)“, příplatek Expres', /strany 1-3 \(3 strany z 5\)/.test(app) && /Příplatek – Expres/.test(app));
  check('XSS: poznámka zobrazena jako text, skript se nespustil', app.includes(`Prosím průhledné desky ${XSS}`) && !(await xssFired(page)));
  check('celkem na stránce = objednávka', app.includes(await page.evaluate(n => money(n), o1.total)));
  // platba kartou
  await clearToasts(page);
  await page.fill('#cardNo', '4000 0000 0000 0002');
  await page.click('#payCard');
  t = await lastToast(page, { err: true });
  check('karta 4000… → zamítnuto', /zamítnuta/.test(t || ''), t);
  check('po zamítnutí stále Čeká na platbu, tlačítko aktivní', /Čeká na platbu/.test(await page.textContent('#app')) && await page.locator('#payCard').isEnabled());
  await clearToasts(page);
  await page.fill('#cardNo', '4111 1111');
  await page.click('#payCard');
  t = await lastToast(page, { err: true });
  check('neúplné číslo karty → chyba', /16místné/.test(t || ''), t);
  await clearToasts(page);
  await page.fill('#cardNo', '4111 1111 1111 1111');
  await page.click('#payCard');
  t = await lastToast(page, { err: false });
  check('karta 4111… → úspěch', /úspěšně/.test(t || ''), t);
  await page.waitForFunction(() => /Přijato – tiskne se/.test(document.querySelector('#app').textContent), null, { timeout: 8000 }).catch(() => {});
  o1 = await getOrder(CODE1, T1);
  check('Karlovo přijímá automaticky: po zaplacení stav „Přijato – tiskne se“', o1.status === 'accepted' && o1.payment_status === 'paid' && /Přijato – tiskne se/.test(await page.textContent('#app')), o1.status);
  check('platba kartou: stržená částka + výplata tiskárně = zaplaceno', near(round2(o1.withheld_amount + o1.payout_amount), o1.total) && o1.withheld_amount >= 0, short({ w: o1.withheld_amount, p: o1.payout_amount, t: o1.total, c: o1.commission_amount }));
  check('platební box a Zrušit zmizely, timeline 3 kroky', !(await page.locator('#payCard').count()) && !(await page.locator('#cancelBtn').count()) && await page.locator('.timeline .on').count() === 3);
  check('opakovaná platba → 409', (await call(anon, 'POST', `/api/orders/${CODE1}/pay-card`, { t: T1, card_number: '4111111111111111' })).status === 409);
  check('zrušení zaplacené zákazníkem → 409', (await call(anon, 'POST', `/api/orders/${CODE1}/cancel`, { t: T1 })).status === 409);
  check('platba se špatným tokenem → 404', (await call(anon, 'POST', `/api/orders/${CODE1}/pay-card`, { t: 'x', card_number: '4111111111111111' })).status === 404);
  // zprávy
  await clearToasts(page);
  await page.fill('#msgBody', `Dobrý den, stihnete to do 15:00? <script>window.__xss=1</script>${XSS}`);
  await page.click('#sendMsg');
  t = await lastToast(page, { err: false });
  check('zpráva odeslána', /odeslána/.test(t || ''), t);
  await page.waitForSelector('.msg.mine');
  check('zpráva zobrazena escapovaná, skript se nespustil', (await page.textContent('.msg.mine')).includes('<script>window.__xss=1</script>') && !(await xssFired(page)));
  await clearToasts(page);
  await page.fill('#msgBody', '   ');
  await page.click('#sendMsg');
  check('prázdná zpráva → chyba', /prázdná/.test(await lastToast(page, { err: true }) || ''));

  // ------------------------------------------------ 7. stav od tiskárny, polling, hodnocení, reklamace
  start('7. Změny stavu tiskárnou, polling, hodnocení, reklamace');
  const p1ctx = await printerLogin(printerOf(SMICHOV));
  check('cizí tiskárna nemůže měnit stav objednávky', (await call(p1ctx, 'POST', `/api/printer/orders/${CODE1}/action`, { action: 'done' })).status >= 400);
  r = await call(anon, 'POST', `/api/orders/${CODE1}/dispute`, { t: T1, reason: 'Chybí strany 2 a 3 v souboru.' });
  check('reklamace před vytištěním → 409', r.status === 409, short(r));
  r = await call(anon, 'POST', `/api/orders/${CODE1}/review`, { t: T1, stars: 5 });
  check('hodnocení před vyzvednutím → 409', r.status === 409, short(r));
  if (!pctx[KARLOVO.id]) pctx[KARLOVO.id] = await printerLogin(printerOf(KARLOVO));
  check('tiskárna odpověděla (API)', (await call(pctx[KARLOVO.id], 'POST', `/api/printer/orders/${CODE1}/messages`, { body: 'Ano, stihneme.' })).ok);
  const steps = [['done', 'Vytištěno', 4], ['ready', 'Připraveno k vyzvednutí', 5], ['picked_up', 'Vyzvednuto', 6]];
  for (const [i, [a, label, on]] of steps.entries()) {
    r = await printerAct(KARLOVO, CODE1, a);
    check(`akce tiskárny ${a}`, r.ok, short(r));
    if (i === 0 && !process.env.SKIP_POLL) {
      await page.bringToFront(); // skrytá karta se záměrně neobnovuje (pokud není zapnuté upozornění)
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      // (časová osa obsahuje všechny názvy kroků, proto se čeká na štítek stavu)
      await page.waitForFunction(l => (document.querySelector('.row .badge') || {}).textContent?.includes(l), label, { timeout: 40000 }).catch(() => {});
      check('stránka objednávky se sama obnoví (polling ≤ 30 s)', (await page.textContent('.row .badge')).includes(label));
      check('zpráva tiskárny viditelná po obnovení', /Ano, stihneme/.test(await page.textContent('#msgs')));
    } else {
      await page.reload(); await page.waitForSelector('.code-big');
    }
    check(`stav „${label}“, timeline ${on} kroků`, (await page.textContent('.row .badge')).includes(label) && await page.locator('.timeline .on').count() === on && await page.locator('.timeline .current').count() === 1, await page.textContent('.row .badge'));
    if (a === 'ready') check('hláška „připraven k vyzvednutí“ s kódem', /Tisk je připraven k vyzvednutí/.test(await page.textContent('#app')) && (await page.textContent('.alert.ok')).includes(CODE1));
  }
  check('po vyzvednutí nelze psát zprávy', !(await page.locator('#msgBody').count()));
  check('neplatný přechod (picked_up → accept) → 409', (await printerAct(KARLOVO, CODE1, 'accept')).status === 409);
  // hodnocení (UI)
  check('po vyzvednutí formulář hodnocení', await page.locator('#sendReview').isVisible());
  r = await call(anon, 'POST', `/api/orders/${CODE1}/review`, { t: T1, stars: 0 });
  check('hodnocení 0 hvězdiček → 400', r.status === 400, short(r));
  await page.locator('label[for=st4]').click();
  await page.fill('#revComment', `Rychlé a pečlivé ${XSS}`);
  await clearToasts(page);
  await page.click('#sendReview');
  t = await lastToast(page, { err: false });
  check('UI: hodnocení odesláno', /Děkujeme za hodnocení/.test(t || ''), t);
  await page.waitForSelector('text=Vaše hodnocení');
  check('UI: „Vaše hodnocení“ 4★ s komentářem (escapovaným)', (await page.textContent('#app')).includes(`Rychlé a pečlivé ${XSS}`) && /★★★★☆/.test(await page.textContent('#app')) && !(await xssFired(page)));
  r = await call(anon, 'POST', `/api/orders/${CODE1}/review`, { t: T1, stars: 5 });
  check('druhé hodnocení téže objednávky → 409', r.status === 409, short(r));
  const revs2 = (await call(anon, 'GET', `/api/printers/${KARLOVO.id}/reviews`)).body;
  check('hodnocení zveřejněno u tiskárny pod křestním jménem (ověřený nákup)', revs2.length === 3 && revs2[0].stars === 4 && revs2[0].author === 'Jan' && revs2[0].comment.includes('Rychlé a pečlivé'), short(revs2[0]));
  // reklamace (UI)
  r = await call(anon, 'POST', `/api/orders/${CODE1}/dispute`, { t: T1, reason: 'krátké' });
  check('reklamace s krátkým popisem → 400', r.status === 400 && /10 znaků/.test(r.body.error), short(r));
  await page.click('#disputeCard summary');
  await page.fill('#disputeReason', `Vazba se rozpadá, chybí strana 3. ${XSS}`);
  await clearToasts(page);
  await page.click('#sendDispute');
  t = await lastToast(page, { err: false });
  check('UI: reklamace odeslána', /Reklamace byla odeslána/.test(t || ''), t);
  await page.waitForFunction(() => /řeší se/.test(document.querySelector('#app').textContent), null, { timeout: 5000 }).catch(() => {});
  app = await page.textContent('#app');
  check('UI: karta reklamace „řeší se“, systémová zpráva, nelze podat znovu', /Reklamace\s*řeší se/.test(app) && /Zákazník uplatnil reklamaci/.test(app) && !(await page.locator('#disputeCard').count()) && !(await xssFired(page)), app.slice(0, 300));
  r = await call(anon, 'POST', `/api/orders/${CODE1}/dispute`, { t: T1, reason: 'Ještě jedna reklamace téže věci.' });
  check('druhá otevřená reklamace → 409', r.status === 409, short(r));
  o1 = await getOrder(CODE1, T1);
  check('detail objednávky: review + dispute', o1.review && o1.review.stars === 4 && o1.dispute && o1.dispute.status === 'open', short({ r: o1.review, d: o1.dispute }));
  await page.screenshot({ path: path.join(SHOTS, 'desktop-order-picked.png'), fullPage: true });
  // anonymní zákazník dostal věrnostní kredit (2 % z celkové ceny) – ověří se přihlášením
  const jl = await call(anon, 'POST', '/api/customer/login', { email: newMail('jan') });
  const jctx = await pwRequest.newContext();
  await call(jctx, 'POST', '/api/customer/verify', { token: jl.body.demo_link.split('=')[1] });
  const jcr = (await call(jctx, 'GET', '/api/customer/credit')).body;
  check('věrnostní kredit 2 % po vyzvednutí připsán zákazníkovi z anonymní objednávky', jcr && near(jcr.balance, pctOf(o1.total, 2)) && jcr.entries.some(e => e.type === 'loyalty'), short(jcr));
  const jorders = (await call(jctx, 'GET', '/api/customer/orders')).body;
  check('objednávka je v historii účtu (s odkazem bez tokenu v datech)', jorders.some(x => x.code === CODE1 && /objednavka\.html\?kod=/.test(x.link) && x.access_token === undefined && x.reviewed === true), short(jorders));
  await jctx.dispose();

  // profil tiskárny: XSS v hodnocení + nahlášení
  const tp = await newPage(ctx, 'tiskarna');
  await tp.goto(`${BASE}/tiskarna.html?id=${KARLOVO.id}`);
  await tp.waitForSelector('article.review');
  check('profil: hodnocení s komentářem escapovaným, bez spuštění skriptu', (await tp.textContent('#app')).includes(`Rychlé a pečlivé ${XSS}`) && !(await xssFired(tp)));
  check('profil: ceník, pevná vazba, doplňky, super expres, další služby', /Ceník/.test(await tp.textContent('#app')) && /Pevná vazba do desek/.test(await tp.textContent('#app')) && /Super expres: do 1 h \(příplatek 100 %\)/.test(await tp.textContent('#app')) && /Další služby a produkty/.test(await tp.textContent('#app')));
  check('profil: akce tiskárny (studentská sleva)', /Studentská sleva 10 %/.test(await tp.textContent('#app')));
  await tp.locator('article.review').first().locator('[data-report]').click();
  await tp.waitForSelector('dialog[open] #repForm');
  await tp.fill('dialog[open] #repReason', 'abc');
  await tp.click('dialog[open] #repBtn');
  check('UI nahlášení: krátký důvod → chyba', /alespoň 5 znaků/.test(await lastToast(tp, { err: true }) || ''));
  await tp.fill('dialog[open] #repReason', `Komentář obsahuje podezřelý kód ${RUN}`);
  await tp.fill('dialog[open] #repEmail', newMail('report'));
  await clearToasts(tp);
  await tp.click('dialog[open] #repBtn');
  t = await lastToast(tp, { err: false });
  check('UI nahlášení hodnocení odesláno', /hlášení jsme přijali/.test(t || '') && !(await tp.locator('dialog[open]').count()), t);
  r = await call(anon, 'POST', '/api/reports', { entity: 'review', entity_id: revs2[0].id, reason: 'x' });
  check('API nahlášení: krátký důvod → 400', r.status === 400, short(r));
  r = await call(anon, 'POST', '/api/reports', { entity: 'user', entity_id: 1, reason: 'Nevhodný obsah' });
  check('API nahlášení: neplatný typ → 400', r.status === 400, short(r));
  r = await call(anon, 'POST', '/api/reports', { entity: 'review', entity_id: 999999, reason: 'Nevhodný obsah' });
  check('API nahlášení: neexistující hodnocení → 404', r.status === 404, short(r));
  r = await call(anon, 'POST', '/api/reports', { entity: 'printer', entity_id: KARLOVO.id, reason: 'Nepravdivé údaje v profilu', email: 'spatny' });
  check('API nahlášení: neplatný e-mail → 400', r.status === 400, short(r));
  r = await call(anon, 'POST', '/api/reports', { entity: 'printer', entity_id: KARLOVO.id, reason: `Nepravdivé údaje v profilu ${RUN}` });
  check('API nahlášení profilu tiskárny', r.ok, short(r));
  const actx = await pwRequest.newContext();
  await call(actx, 'POST', '/api/auth/login', { email: 'admin@cmyk.cz', password: 'admin1234' });
  const reps = (await call(actx, 'GET', '/api/admin/reports')).body || [];
  check('nahlášení evidována u provozovatele (hodnocení i profil)', reps.some(x => x.entity === 'review' && x.entity_id === revs2[0].id && x.reason.includes(RUN)) && reps.some(x => x.entity === 'printer' && x.reason.includes(RUN)), short(reps.slice(0, 2)));
  await tp.close();

  // ------------------------------------------------ 8. QR platba přes UI + doporučení, zrušení, neplatné odkazy
  start('8. QR platba, doporučení v UI, zrušení, neplatný odkaz');
  const refCode = cr0.referral_code;
  const qctx = await browser.newContext(ctxOpts);
  await blockExternal(qctx);
  const qp = await newPage(qctx, 'qr-flow');
  await openWizard(qp, `/objednat.html?ref=${refCode}`);
  await uploadVia(qp, [FX.tri]);
  await qp.click('#to2'); await qp.click('#to3'); await waitOffers(qp);
  const smLoc = locOf(SMICHOV);
  await qp.locator(`#offers .offer[data-loc="${smLoc}"]`).click();
  await qp.click('#to4');
  check('odkaz ?ref= předvyplní kód doporučení', await qp.inputValue('#referral') === refCode);
  await qp.fill('#email', newMail('qr')); await qp.fill('#phone', '777 123 456');
  fin = await waitSummary(qp);
  await qp.waitForFunction(() => /uplatněna/.test(document.querySelector('#refMsg').textContent), null, { timeout: 5000 }).catch(() => {});
  check('UI: „Sleva za doporučení uplatněna“, zákazník zaplatí alespoň 1 Kč', /Sleva za doporučení uplatněna/.test(await qp.textContent('#refMsg')) && /Sleva za doporučení/.test(fin) && near(parseMoney(fin.match(/Celkem k úhradě\s*([\d\s ,]+Kč)/)[1]), 1), fin);
  await qp.locator('input[name=pay][value=qr] + span').click();
  await qp.locator('#sms').check();
  await qp.locator('#consent').check();
  await Promise.all([qp.waitForURL(/objednavka\.html/), qp.click('#submit')]);
  await qp.waitForSelector('.code-big');
  const QR_URL = new URL(qp.url());
  const CODEQ = QR_URL.searchParams.get('kod'), TQ = QR_URL.searchParams.get('t');
  let oq = await getOrder(CODEQ, TQ);
  check('QR objednávka: sleva za doporučení omezena tak, aby zbyla 1 Kč', near(oq.total, 1) && oq.referral_bonus > 0 && near(oq.referral_bonus + oq.discount_printer, round2(oq.subtotal - 1)) && oq.sms_notify === 1, short({ t: oq.total, rb: oq.referral_bonus, s: oq.subtotal, dp: oq.discount_printer }));
  checkVs('QR objednávka', oq);
  check('QR: záložka QR platby aktivní', await qp.locator('[data-pane=qr]').isVisible());
  await qp.waitForFunction(() => { const i = document.querySelector('[data-pane=qr] img'); return i && i.complete; });
  check('QR obrázek se načetl', await qp.$eval('[data-pane=qr] img', i => i.naturalWidth > 100));
  const qrTxt = (await qp.textContent('[data-pane=qr]')).replace(/\s+/g, ' ');
  check('QR: IBAN, VS (= 1 + ID na 9 míst), částka a zpráva', /CZ\d{22}/.test(qrTxt) && qrTxt.includes(`VS${vsOf(oq.id)}`) && qrTxt.includes(`CMYK ${CODEQ}`) && /1,00 Kč/.test(qrTxt), qrTxt);
  await qp.click('[data-pay=card]');
  check('přepnutí záložky na kartu', await qp.locator('[data-pane=card]').isVisible() && !(await qp.locator('[data-pane=qr]').isVisible()));
  await qp.click('[data-pay=qr]');
  await clearToasts(qp);
  await qp.click('#simTransfer');
  t = await lastToast(qp, { err: false });
  check('simulace připsání platby', /Platba přijata/.test(t || ''), t);
  await qp.waitForFunction(() => /Zaplaceno/.test(document.querySelector('#app').textContent));
  check('QR: stav zaplaceno, platba QR převodem, SMS upozornění', /QR převodem · zaplaceno/.test(await qp.textContent('#app')) && /pošleme SMS/.test(await qp.textContent('#app')));
  oq = await getOrder(CODEQ, TQ);
  check('QR platba: nic se nestrhává, provize zůstává jako dluh tiskárny', oq.payment_method === 'qr' && oq.payment_status === 'paid' && near(oq.withheld_amount || 0, 0), short({ m: oq.payment_method, w: oq.withheld_amount }));
  check('simulace převodu podruhé → 409', (await call(anon, 'POST', `/api/orders/${CODEQ}/simulate-transfer`, { t: TQ })).status === 409);
  const qrPng = await fetch(`${BASE}/api/orders/${CODEQ}/qr.png?t=${TQ}`);
  check('QR PNG endpoint', qrPng.ok && /image\/png/.test(qrPng.headers.get('content-type')));
  // dokončení objednávky doporučeného → odměna doporučujícímu (studentovi)
  const credBefore = (await call(sctx.request, 'GET', '/api/customer/credit')).body;
  for (const a of ['accept', 'ready', 'picked_up']) await printerAct(SMICHOV, CODEQ, a);
  const credAfter = (await call(sctx.request, 'GET', '/api/customer/credit')).body;
  check('po vyzvednutí první objednávky doporučeného: doporučující dostal 30 Kč kreditu', near(credAfter.balance, round2(credBefore.balance + 30)) && credAfter.entries.some(e => e.type === 'referral' && e.amount === 30) && credAfter.referred_count >= 1, short({ b: credBefore.balance, a: credAfter.balance, n: credAfter.referred_count }));
  const [kP2] = await uploadKeys([FX.pet]);
  q = (await call(anon, 'POST', '/api/quote', { files: [kP2], copies: 10, location_id: albLoc, referral: refCode, email: newMail('qr') })).body;
  check('uvítací sleva jen na první objednávku (podruhé 0)', near(q.welcome_used, 0) && near(q.discount_platform, 0), short(q));
  q = (await call(anon, 'POST', '/api/quote', { files: [kP2], copies: 10, location_id: albLoc, referral: refCode.toLowerCase(), email: newMail('ref2') })).body;
  check('nový zákazník s doporučením: uvítací sleva 30 Kč (kód bez ohledu na velikost písmen), „Sleva za doporučení (−30,00 Kč)“', near(q.welcome_used, 30) && near(q.total, 45) && /Sleva za doporučení \(−30,00 Kč\)/.test(q.discount_note || ''), short(q));
  // zrušení nezaplacené objednávky přes UI
  const [k3] = await uploadKeys([FX.tri]);
  const o3 = (await call(anon, 'POST', '/api/orders', { files: [k3], location_id: smLoc, copies: 1, email: newMail('zrus'), phone: '777123456', consent: true, payment_method: 'card' })).body;
  const c = await newPage(ctx, 'cancel');
  await c.goto(`${BASE}/objednavka.html?kod=${o3.code}&t=${o3.token}`);
  await c.waitForSelector('#cancelBtn');
  c.once('dialog', d => d.dismiss());
  await c.click('#cancelBtn');
  await c.waitForTimeout(300);
  check('zrušení – „Ne“ v potvrzení nic nezmění', /Čeká na platbu/.test(await c.textContent('#app')));
  c.once('dialog', d => d.accept());
  await c.click('#cancelBtn');
  await c.waitForSelector('.alert.err');
  check('zrušeno zákazníkem – hláška s důvodem', /zrušena.*Zrušeno zákazníkem/.test(await c.textContent('.alert.err')));
  check('zrušená: bez platebního boxu a bez zpráv', !(await c.locator('#payCard').count()) && !(await c.locator('#msgBody').count()));
  check('platba zrušené objednávky → 409', (await call(anon, 'POST', `/api/orders/${o3.code}/pay-card`, { t: o3.token, card_number: '4111111111111111' })).status === 409);
  check('soubory použité v objednávce nelze objednat znovu', (await call(anon, 'POST', '/api/orders', { files: [k3], location_id: smLoc, email: newMail('zrus'), phone: '777123456', consent: true, payment_method: 'card' })).status === 400);
  await c.goto(`${BASE}/objednavka.html?kod=${o3.code}&t=spatnytoken`);
  await c.waitForSelector('.alert.err');
  check('neplatný token → hláška', /neplatný odkaz/i.test(await c.textContent('.alert.err')));
  await c.goto(`${BASE}/objednavka.html?kod=NEEXIS&t=abc`);
  await c.waitForSelector('.alert.err');
  check('neexistující kód → hláška', /nenalezena/i.test(await c.textContent('.alert.err')));
  await c.goto(`${BASE}/objednavka.html`);
  await c.waitForSelector('.alert.err');
  check('odkaz bez parametrů → hláška', /Neplatný odkaz/.test(await c.textContent('.alert.err')));
  await c.goto(`${BASE}/objednavka.html?kod=${o3.code.toLowerCase()}&t=${o3.token}`);
  check('kód malými písmeny funguje', await c.waitForSelector('.code-big', { timeout: 5000 }).then(() => true, () => false));
  check('soubor objednávky se špatným tokenem → 404', (await call(anon, 'GET', `/api/orders/${CODE1}/files/1?t=wrong`)).status === 404);
  await c.close();

  // ------------------------------------------------ 9. závěrečná práce, super expres, doplňky (objednávka)
  start('9. Závěrečná práce s termínem, super expres, doplňky');
  const [kTh] = await uploadKeys([FX.barvy]);
  const thesisBody = { files: [kTh], thesis: true, binding: 'hard', color: 'auto', copies: 2, extras: { emboss: 2, cd_pocket: 1 }, location_id: vLoc,
    email: newMail('diplomka'), phone: '+420 777 111 222', name: 'Eva Diplomantka', consent: true, payment_method: 'card' };
  r = await call(anon, 'POST', '/api/orders', { ...thesisBody, deadline: new Date(Date.now() + 2 * 3600e3).toISOString(), require_deadline: true });
  check('require_deadline: standardní tisk termín za 2 h nestihne → 409', r.status === 409 && /nestihne/.test(r.body.error), short(r));
  r = await call(anon, 'POST', '/api/orders', { ...thesisBody, speed: 2, deadline: farDl, require_deadline: true });
  check('závěrečná práce se super expresem a termínem za 30 dní → vytvořena', r.ok, short(r));
  const th = r.body;
  const ot = await getOrder(th.code, th.token);
  const thExp = expectedQuote(VEVERI, { color: 'auto', binding: 'hard', copies: 2, extras: { emboss: 2, cd_pocket: 1 }, speed: 2 }, [{ pages: range(1, 5), color: [2, 4] }]);
  check('závěrečná práce: cena dle ceníku (pevná vazba, ražba, kapsa, super expres +80 %)', near(ot.total, thExp.subtotal) && near(ot.price_extras, thExp.extras) && near(ot.price_express, thExp.express), short({ t: ot.total, e: thExp }));
  check('závěrečná práce: thesis, deadline_at, speed_label, doplňky, souhrn', ot.thesis === 1 && ot.deadline_at === farDl && ot.speed_label === 'Super expres' && ot.extras.length === 2
    && /SUPER EXPRES/.test(ot.summary) && /ZÁVĚREČNÁ PRÁCE/.test(ot.summary) && /Ražba písma na desky 2×/.test(ot.summary), ot.summary);
  checkVs('závěrečná práce', ot);
  const tpg = await newPage(ctx, 'diplomka');
  await tpg.goto(`${BASE}/objednavka.html?kod=${th.code}&t=${th.token}`);
  await tpg.waitForSelector('.code-big');
  app = await tpg.textContent('#app');
  check('stránka: štítek Super expres, Závěrečná práce, termín odevzdání, řádky doplňků', /Super expres/.test(app) && /Závěrečná práce/.test(app) && /Termín odevzdání/.test(app)
    && /Ražba písma na desky \(2 × 60 Kč\)/.test(app) && /Kapsa na CD\/USB v deskách \(1 × 20 Kč\)/.test(app) && /Příplatek – Super expres/.test(app), app.slice(0, 500));
  await tpg.close();
  r = await call(anon, 'POST', '/api/orders', { ...thesisBody, files: (await uploadKeys([FX.tri])), deadline: new Date(Date.now() + 2 * 3600e3).toISOString() });
  check('bez require_deadline lze objednat i pozdní tisk', r.ok, short(r));
  if (r.ok) {
    const late = await getOrder(r.body.code, r.body.token);
    check('pozdní objednávka: vyhotovení (due_at) po termínu', late.due_at > late.deadline_at, short({ due: late.due_at, dl: late.deadline_at }));
    await call(anon, 'POST', `/api/orders/${r.body.code}/cancel`, { t: r.body.token });
  }
  await call(anon, 'POST', `/api/orders/${th.code}/cancel`, { t: th.token });
  r = await call(anon, 'POST', '/api/orders', { files: await uploadKeys([FX.tri]), location_id: locOf(ALBERTOV), email: newMail('x'), phone: '777123456', consent: true, payment_method: 'bitcoin' });
  check('neplatný způsob platby → 400', r.status === 400 && /způsob platby/.test(r.body.error), short(r));

  // ------------------------------------------------ 10. přihlášený student: kredit v UI, ochrana profilu
  start('10. Přihlášený zákazník: kredit v objednávce, ochrana profilu před anonymní objednávkou');
  const meBefore = (await call(sctx.request, 'GET', '/api/customer/me')).body.customer;
  const [kA] = await uploadKeys([FX.tri]);
  r = await call(anon, 'POST', '/api/orders', { files: [kA], location_id: kLoc, copies: 10, email: STUDENT, phone: '+420 777 000 999', name: 'Někdo Cizí', consent: true, payment_method: 'card', use_credit: true });
  check('anonymní objednávka s e-mailem existujícího zákazníka vytvořena', r.ok, short(r));
  const oa = r.ok ? await getOrder(r.body.code, r.body.token) : null;
  const meAfter = (await call(sctx.request, 'GET', '/api/customer/me')).body.customer;
  check('anonymní objednávka NEPŘEPSALA telefon ani jméno zákazníka', meAfter.phone === meBefore.phone && meAfter.name === meBefore.name, short({ before: [meBefore.phone, meBefore.name], after: [meAfter.phone, meAfter.name] }));
  check('kontakt z anonymní objednávky je uložen jen u objednávky', oa && oa.contact_phone === '+420 777 000 999' && oa.contact_name === 'Někdo Cizí', short(oa && [oa.contact_phone, oa.contact_name]));
  check('anonymní objednávka: bez studentské slevy a bez čerpání kreditu cizího účtu', oa && near(oa.discount_printer, 0) && near(oa.credit_used, 0), short(oa && [oa.discount_printer, oa.credit_used]));
  check('kredit zákazníka beze změny', near((await call(sctx.request, 'GET', '/api/customer/credit')).body.balance, credAfter.balance));
  if (r.ok) await call(anon, 'POST', `/api/orders/${r.body.code}/cancel`, { t: r.body.token });
  // UI: přihlášený student, čerpání kreditu
  const bal1 = (await call(sctx.request, 'GET', '/api/customer/credit')).body.balance;
  const so = await newPage(sctx, 'objednat-student');
  await openWizard(so);
  await uploadVia(so, [FX.pet]);
  await so.click('#to2'); await setParams(so, { copies: 2 });
  await so.click('#to3'); await waitOffers(so);
  cards = await readOffers(so);
  check('přihlášený: oblíbená tiskárna označena ♥ v nabídkách', cards.filter(x => /♥/.test(x.text)).length >= 1 && cards.filter(x => /♥/.test(x.text)).every(x => x.name === SMICHOV.name), cards.map(x => x.name + (/♥/.test(x.text) ? '♥' : '')).join());
  await so.locator(`#offers .offer[data-loc="${albLoc}"]`).click();
  await so.click('#to4');
  fin = await waitSummary(so);
  check('přihlášený: údaje předvyplněny, „Přihlášen(a) jako“, ověřený student', await so.inputValue('#email') === STUDENT && await so.inputValue('#phone') === meBefore.phone && /Přihlášen\(a\) jako/.test(await so.textContent('#customerBox')) && /ověřený student/.test(await so.textContent('#customerBox')));
  check('zákazník s historií: pole doporučení skryté', await so.locator('#refField').isHidden());
  check('nabídka čerpání kreditu (max 50 %)', await so.locator('#useCredit').isVisible() && /max 50 %/.test(await so.textContent('#creditBox')));
  await so.locator('#useCredit').check();
  fin = await waitSummary(so);
  const expCredit = round2(Math.min(bal1, 15 * 0.5));
  check(`UI: kredit v shrnutí, celkem ${kc(15 - expCredit)}`, /Kredit CMYK\.cz\s*−/.test(fin) && near(parseMoney(fin.match(/Celkem k úhradě\s*([\d\s ,]+Kč)/)[1]), round2(15 - expCredit)), fin);
  await so.locator('#consent').check();
  await Promise.all([so.waitForURL(/objednavka\.html/), so.click('#submit')]);
  await so.waitForSelector('.code-big');
  const SU = new URL(so.url());
  const os1 = await getOrder(SU.searchParams.get('kod'), SU.searchParams.get('t'));
  check('objednávka s kreditem: credit_used a total', near(os1.credit_used, expCredit) && near(os1.total, round2(15 - expCredit)) && os1.customer_id === me0.id, short({ c: os1.credit_used, t: os1.total }));
  check('stránka objednávky: řádek „Kredit CMYK.cz“', /Kredit CMYK\.cz/.test(await so.textContent('#app')));
  const bal2 = (await call(sctx.request, 'GET', '/api/customer/credit')).body;
  check('kredit snížen o čerpanou částku (pohyb „used“)', near(bal2.balance, round2(bal1 - expCredit)) && bal2.entries.some(e => e.type === 'used' && near(e.amount, -expCredit)), short({ bal1, b: bal2.balance }));
  check('objednávka v historii účtu', (await call(sctx.request, 'GET', '/api/customer/orders')).body.some(x => x.code === os1.code));
  so.once('dialog', d => d.accept());
  await so.click('#cancelBtn');
  await so.waitForSelector('.alert.err');
  const bal3 = (await call(sctx.request, 'GET', '/api/customer/credit')).body;
  check('zrušení objednávky vrátí čerpaný kredit', near(bal3.balance, bal1) && bal3.entries.some(e => e.type === 'returned' && near(e.amount, expCredit)), short({ bal1, b: bal3.balance }));
  await so.close();

  // ------------------------------------------------ 11. opakování objednávky
  start('11. Opakování objednávky (reorder)');
  r = await call(anon, 'POST', `/api/orders/${CODE1}/reorder`, { t: 'spatny' });
  check('reorder se špatným tokenem → 404', r.status === 404);
  r = await call(anon, 'POST', `/api/orders/${CODE1}/reorder`, { t: T1 });
  const ro = r.body;
  const roB = ro && ro.files.find(f => f.name === 'barvy.pdf');
  check('reorder: nové klíče souborů s počty stran a barevnými stranami', r.ok && ro.files.length === 2 && roB && roB.pages === 5 && JSON.stringify(roB.color_pages) === '[2,4]' && /^[0-9a-f]{32}$/.test(roB.key) && roB.key !== kB, short(ro));
  check('reorder: specifikace (auto, kroužková, expres, 3 ks, rozsah, provozovna)', ro && ro.spec.color === 'auto' && ro.spec.binding === 'ring' && ro.spec.speed === 1 && ro.spec.copies === 3 && ro.spec.ranges[roB.key] === '1-3' && ro.spec.location_id === kLoc, short(ro && ro.spec));
  q = (await call(anon, 'POST', '/api/quote', { files: ro.files.map(f => f.key), ...ro.spec, location_id: kLoc })).body;
  check('reorder: přepočet ceny = původní mezisoučet', near(q.subtotal, o1.subtotal), `${q.subtotal} vs ${o1.subtotal}`);
  // UI: tlačítko „Objednat znovu“ na stránce objednávky
  await page.goto(`${BASE}/objednavka.html?kod=${CODE1}&t=${T1}`);
  await page.waitForSelector('#reorderBtn');
  await Promise.all([page.waitForURL(/objednat\.html/), page.click('#reorderBtn')]);
  await page.waitForSelector('section[data-step="2"]:not(.hidden)', { timeout: 10000 });
  check('UI reorder: průvodce otevřen v kroku 2 s parametry původní objednávky', await page.locator('input[name=color][value=auto]').isChecked() && await page.locator('input[name=binding][value=ring]').isChecked()
    && await page.locator('input[name=speed][value=express]').isChecked() && await page.inputValue('#copies') === '3');
  check('UI reorder: souhrn 6 stran × 3 kopie', /^6 stran × 3 kopie/.test((await page.textContent('#specSummary')).trim()), await page.textContent('#specSummary'));
  await page.click('[data-back="1"]');
  check('UI reorder: soubory s rozsahem 1-3', await page.inputValue('.file-card:has-text("barvy.pdf") [data-range]') === '1-3' && (await page.textContent('#pageTotal')).trim() === 'K tisku 6 stran v 2 souborech.');
  await page.click('#to2'); await page.click('#to3'); await waitOffers(page);
  t = await lastToast(page, { err: false, timeout: 4000 });
  check('UI reorder: předvybrána tiskárna z minulé objednávky', /Předvybrána tiskárna/.test(t || '') && (await readOffers(page)).find(x => x.loc === kLoc)?.selected === true && await page.locator('#to4').isEnabled(), t);
  // „Objednat znovu“ z účtu
  await sp.goto(`${BASE}/ucet.html`);
  await sp.waitForSelector('#orders [data-reorder]');
  await Promise.all([sp.waitForURL(/objednat\.html/), sp.locator('#orders [data-reorder]').first().click()]);
  await sp.waitForSelector('section[data-step="2"]:not(.hidden)', { timeout: 10000 }).catch(() => {});
  check('UI účet: Objednat znovu otevře průvodce s předvyplněnými soubory', await sp.locator('section[data-step="2"]:not(.hidden)').count() === 1 && /stran? ×/.test(await sp.textContent('#specSummary')), sp.url());

  // ------------------------------------------------ 12. skupinová objednávka
  start('12. Skupinová objednávka');
  r = await call(anon, 'POST', '/api/groups', { name: '', email: 'org@example.cz' });
  check('skupina bez názvu → 400', r.status === 400, short(r));
  r = await call(anon, 'POST', '/api/groups', { name: 'X', email: 'spatny' });
  check('skupina s neplatným e-mailem → 400', r.status === 400, short(r));
  const gctx = await browser.newContext(ctxOpts);
  await blockExternal(gctx);
  const gp = await newPage(gctx, 'skupina-org');
  gp.on('dialog', d => d.accept());
  await gp.goto(`${BASE}/skupina.html`);
  await gp.waitForSelector('#createForm');
  const GNAME = `Skripta <b>3B</b> ${XSS}`;
  await gp.fill('#gName', GNAME);
  await gp.fill('#gEmail', newMail('org'));
  await gp.click('#createBtn');
  await gp.waitForSelector('#createdCard');
  check('UI: skupina založena, dva odkazy, název escapovaný', (await gp.textContent('#createdCard')).includes(GNAME) && !(await xssFired(gp)) && /skupina\.html\?g=[A-Z0-9]+$/.test(await gp.inputValue('#lPart')) && /&t=[0-9a-f]+$/.test(await gp.inputValue('#lOrg')));
  const partUrl = await gp.inputValue('#lPart'), orgUrl = await gp.inputValue('#lOrg');
  const GCODE = new URL(partUrl).searchParams.get('g'), GT = new URL(orgUrl).searchParams.get('t');
  // účastníci (jiný prohlížeč)
  const uctx = await browser.newContext(ctxOpts);
  const upg = await newPage(uctx, 'skupina-ucastnik');
  await upg.goto(partUrl);
  await upg.waitForSelector('#addForm');
  check('účastník: pohled bez správy a bez tlačítka objednávky', !(await upg.locator('#toOrder').count()) && /Objednávku odešle a zaplatí organizátor/.test(await upg.textContent('#app')));
  const addAs = async (name, copies, files) => {
    await upg.fill('#aName', name); await upg.fill('#aCopies', String(copies));
    await upg.setInputFiles('#aFiles', files);
    await upg.evaluate(() => { const x = document.querySelector('#addResult'); if (x) x.innerHTML = ''; });
    await upg.click('#addBtn');
    await upg.waitForSelector('#addResult .alert', { timeout: 60000 });
    return upg.textContent('#addResult');
  };
  let ar = await addAs('Petr', 2, [FX.barvy]);
  check('účastník Petr přidal barvy.pdf (2 kopie)', /Přidáno: barvy\.pdf \(5 stran\)/.test(ar), ar);
  ar = await addAs(`Eva ${XSS}`, 1, [FX.tri]);
  check('účastnice Eva přidala tri.pdf (jméno escapované)', /Přidáno: tri\.pdf/.test(ar) && (await upg.textContent('#app')).includes(`Eva ${XSS}`) && !(await xssFired(upg)), ar);
  ar = await addAs('Omyl', 1, [FX.jedna]);
  check('účastník přidal soubor navíc', /jedna\.pdf/.test(ar));
  const gPart = (await call(anon, 'GET', `/api/groups/${GCODE}`)).body;
  check('API účastník: 3 položky bez klíčů souborů, není organizátor', gPart.items.length === 3 && gPart.items.every(i => i.key === undefined) && gPart.is_organizer === false && gPart.status === 'open', short(gPart));
  check('API: barevné strany u položky skupiny', JSON.stringify(gPart.items.find(i => i.original_name === 'barvy.pdf').color_pages) === '[2,4]');
  r = await call(anon, 'DELETE', `/api/groups/${GCODE}/items/neco?t=spatny`);
  check('odebrání souboru bez tokenu organizátora → 403', r.status === 403, short(r));
  r = await call(anon, 'POST', `/api/groups/${GCODE}/items`, { files: [], participant: 'X', copies: 1 });
  check('přidání bez souborů → 400', r.status === 400, short(r));
  r = await call(anon, 'POST', `/api/groups/${GCODE}/items`, { files: [], participant: '', copies: 1 });
  check('přidání bez jména → 400', r.status === 400 && /jméno/.test(r.body.error), short(r));
  r = await call(anon, 'POST', `/api/groups/${GCODE}/items`, { files: await uploadKeys([FX.jedna]), participant: 'X', copies: 99 });
  check('kopie 99 (max 50) → 400', r.status === 400, short(r));
  // organizátor
  await gp.goto(orgUrl);
  await gp.waitForSelector('#hItems');
  check('organizátor: štítek, 3 soubory, 3 účastníci, souhrn stran vč. kopií', /organizátor/.test(await gp.textContent('#app')) && await gp.locator('[data-del]').count() === 3
    && /9 stran v souborech/.test(await gp.textContent('.totals')) && /14 stran k tisku celkem/.test(await gp.textContent('.totals')), await gp.textContent('.totals'));
  await gp.locator('tr', { hasText: 'jedna.pdf' }).locator('[data-del]').click();
  await gp.waitForFunction(() => document.querySelectorAll('[data-del]').length === 2);
  check('organizátor odebral soubor', (await call(anon, 'GET', `/api/groups/${GCODE}?t=${GT}`)).body.items.length === 2);
  await Promise.all([gp.waitForURL(/objednat\.html/), gp.click('#toOrder')]);
  await gp.waitForSelector('#groupBanner:not(.hidden)');
  check('průvodce: banner skupinové objednávky, soubory s účastníky, bez odebírání', (await gp.textContent('#groupBanner')).includes('Skupinová objednávka') && !(await xssFired(gp))
    && await gp.locator('.file-card .badge', { hasText: 'Petr' }).count() === 1 && await gp.locator('#fileList [data-rm]').count() === 0);
  await gp.click('[data-back="1"]');
  check('průvodce: kopie dle účastníků (2 a 1)', await gp.inputValue('.file-card:has-text("barvy.pdf") [data-fcopies]') === '2' && await gp.inputValue('.file-card:has-text("tri.pdf") [data-fcopies]') === '1');
  await gp.click('#to2');
  await setParams(gp, { color: 'auto', binding: 'ring' });
  check('souhrn: „kopie dle souborů“', /kopie dle souborů/.test(await gp.textContent('#specSummary')), await gp.textContent('#specSummary'));
  await gp.click('#to3'); await waitOffers(gp);
  await gp.locator(`#offers .offer[data-loc="${smLoc}"]`).click();
  await gp.click('#to4');
  fin = await waitSummary(gp);
  check('shrnutí skupiny: vazba 3× (každý soubor zvlášť)', /Vazba – Kroužková vazba \(3 × 39 Kč\)/.test(fin), fin);
  await gp.fill('#email', newMail('org')); await gp.fill('#phone', '777 555 444');
  await gp.locator('#consent').check();
  await Promise.all([gp.waitForURL(/objednavka\.html/), gp.click('#submit')]);
  await gp.waitForSelector('.code-big');
  const GU = new URL(gp.url());
  const og = await getOrder(GU.searchParams.get('kod'), GU.searchParams.get('t'));
  const gExp = expectedQuote(SMICHOV, { color: 'auto', binding: 'ring', copies: 1 }, [{ pages: range(1, 5), color: [2, 4], copies: 2 }, { pages: [1, 2, 3], color: [], copies: 1 }]);
  check('skupinová objednávka: cena dle ceníku (kopie po souborech, vazba po souborech)', near(og.subtotal, gExp.subtotal) && og.bind_per_file === 1 && og.group_id != null, short({ s: og.subtotal, e: gExp.subtotal }));
  check('skupinová objednávka: soubory s účastníky a kopiemi', og.files.length === 2 && og.files.some(f => f.participant === 'Petr' && f.copies === 2) && og.files.some(f => f.participant === `Eva ${XSS}` && f.copies === 1));
  check('stránka objednávky: účastníci u souborů (escapovaně)', (await gp.textContent('#app')).includes(`Eva ${XSS}`) && /2 kopie/.test(await gp.textContent('#app')) && !(await xssFired(gp)));
  checkVs('skupinová objednávka', og);
  const gAfter = (await call(anon, 'GET', `/api/groups/${GCODE}?t=${GT}`)).body;
  check('skupina: stav ordered s kódem objednávky', gAfter.status === 'ordered' && gAfter.order && gAfter.order.code === og.code, short(gAfter));
  r = await call(anon, 'POST', `/api/groups/${GCODE}/items`, { files: await uploadKeys([FX.jedna]), participant: 'Pozdě', copies: 1 });
  check('po odeslání nelze přidat soubory → 409', r.status === 409, short(r));
  await upg.reload(); await upg.waitForSelector('#app .alert.ok');
  check('účastník: hláška „již byla odeslána“ s kódem objednávky, bez formuláře', /již byla odeslána/.test(await upg.textContent('#app')) && (await upg.textContent('#app')).includes(og.code) && !(await upg.locator('#addForm').count()));
  const g2 = (await call(anon, 'POST', '/api/groups', { name: 'Druhá', email: newMail('org2') })).body;
  const [kG] = await uploadKeys([FX.tri]);
  await call(anon, 'POST', `/api/groups/${g2.code}/items`, { files: [kG], participant: 'Ota', copies: 1 });
  r = await call(anon, 'POST', '/api/orders', { files: [kG], location_id: smLoc, email: newMail('ota'), phone: '777123456', consent: true, payment_method: 'card', group_code: g2.code, group_token: 'spatny' });
  check('objednávku skupiny smí odeslat jen organizátor → 403', r.status === 403, short(r));
  check('neexistující skupina → 404', (await call(anon, 'GET', '/api/groups/NEEXISTU')).status === 404);
  await uctx.close();

  // ------------------------------------------------ 13. mobil
  start('13. Mobilní zobrazení (iPhone 13)');
  const { defaultBrowserType, ...iphone } = devices['iPhone 13']; // eslint-disable-line no-unused-vars
  const mctx = await browser.newContext({ ...iphone, locale: 'cs-CZ', timezoneId: 'Europe/Prague' });
  await blockExternal(mctx);
  const m = await newPage(mctx, 'mobile');
  for (const [name, url] of [['index', '/'], ['objednat', '/objednat.html'], ['objednavka', `/objednavka.html?kod=${CODEQ}&t=${TQ}`], ['objednavka-vyzvednuto', `/objednavka.html?kod=${CODE1}&t=${T1}`],
    ['ucet', '/ucet.html'], ['skupina', '/skupina.html'], ['skupina-detail', orgUrl.replace(/^https?:\/\/[^/]+/, '')], ['katalog', '/katalog.html?mesto=Praha'], ['tiskarna', `/tiskarna.html?id=${KARLOVO.id}`]]) {
    await m.goto(BASE + url); await m.waitForLoadState('networkidle');
    const ov = await noHorizontalOverflow(m);
    check(`mobil ${name}${name === 'skupina-detail' ? ' (název skupiny s dlouhým slovem bez mezer)' : ''}: bez horizontálního posunu`, ov.ok,
      `scrollWidth ${ov.scrollWidth} > ${ov.w}; ${ov.offenders.join(', ')}${name === 'skupina-detail' ? ' – h1 s názvem skupiny se nezalamuje (chybí overflow-wrap)' : ''}`, { knownBug: name === 'skupina-detail' });
    await m.screenshot({ path: path.join(SHOTS, `mobile-${name}.png`), fullPage: true });
  }
  await openWizard(m);
  await uploadVia(m, [FX.barvy]);
  const ovF = await noHorizontalOverflow(m);
  check('mobil krok 1 (karta souboru s rozsahem): bez horizontálního posunu', ovF.ok, `scrollWidth ${ovF.scrollWidth}; ${ovF.offenders.join(', ')}`);
  await m.click('#to2');
  const ov2 = await noHorizontalOverflow(m);
  check('mobil krok 2 (parametry, doplňky): bez horizontálního posunu', ov2.ok, `scrollWidth ${ov2.scrollWidth}; ${ov2.offenders.join(', ')}`);
  await m.click('#to3'); await waitOffers(m);
  const ovOff = await noHorizontalOverflow(m);
  check('mobil krok 3 (nabídky): bez horizontálního posunu', ovOff.ok, `scrollWidth ${ovOff.scrollWidth}; ${ovOff.offenders.join(', ')}`);
  const wsteps = await m.$eval('#wsteps', e => ({ sw: e.scrollWidth, cw: e.clientWidth }));
  check('mobil: kroky průvodce se vejdou', wsteps.sw <= wsteps.cw + 1, JSON.stringify(wsteps));
  const offersBox = await m.locator('#offers .offer').first().boundingBox();
  const mapBox = await m.locator('#offerMap').boundingBox();
  check('mobil: nabídky nad mapou a v šířce displeje', offersBox && mapBox && offersBox.y < mapBox.y && offersBox.width <= 390);
  await m.locator('#offers .offer').first().click();
  await m.click('#to4');
  await waitSummary(m);
  const ov4 = await noHorizontalOverflow(m);
  check('mobil krok 4 (kontakt, slevy, shrnutí): bez horizontálního posunu', ov4.ok, `scrollWidth ${ov4.scrollWidth}; ${ov4.offenders.join(', ')}`);
  await m.screenshot({ path: path.join(SHOTS, 'mobile-step4.png'), fullPage: true });
  await mctx.close();

  // ------------------------------------------------ 14. JS chyby
  start('14. JS chyby v konzoli');
  check('žádné pageerror / console.error / 5xx na stránkách', pageErrors.length === 0, pageErrors.slice(0, 5).join('\n'));

  for (const c2 of Object.values(pctx)) await c2.dispose();
  await p1ctx.dispose(); await actx.dispose(); await anon.dispose();
  await browser.close();
  fs.rmSync(fxDir, { recursive: true, force: true });

  const fails = results.filter(x => x.status === 'FAIL');
  const warns = results.filter(x => x.status === 'WARN');
  console.log(`\n${results.length - fails.length - warns.length} OK, ${warns.length} varování (známé chyby), ${fails.length} selhání. Screenshoty: ${SHOTS}`);
  if (fails.length) { console.log('Selhání:'); for (const f of fails) console.log(` - [${f.section}] ${f.name}: ${typeof f.detail === 'string' ? f.detail : JSON.stringify(f.detail)}`); }
  process.exit(fails.length ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(2); });
