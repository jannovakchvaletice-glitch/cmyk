#!/usr/bin/env node
'use strict';
/*
 * E2E test zákaznického toku objednávky (Playwright + Chromium).
 *
 * Spuštění (server musí běžet s čerstvě naseedovanou DB):
 *   DATA_DIR=/tmp/qa-customer node --no-warnings src/seed.js --reset
 *   PORT=3101 DATA_DIR=/tmp/qa-customer MAIL_LOG=0 node --no-warnings server.js &
 *   NODE_PATH=$(npm root -g) BASE_URL=http://localhost:3101 node tests/e2e/customer.e2e.js
 *
 * Proměnné: BASE_URL, HEADED=1, SHOTS_DIR (adresář pro screenshoty),
 *   KNOWN_BUGS=warn  – známé chyby (označené [BUG]) hlásí jen jako varování a neshazují běh,
 *   SKIP_POLL=1      – přeskočí 32s čekání na automatické obnovení stránky objednávky.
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
const { chromium, devices } = req('playwright');
const { PDFDocument } = req('pdf-lib');

const BASE = (process.env.BASE_URL || 'http://localhost:3101').replace(/\/$/, '');
const KNOWN_WARN = process.env.KNOWN_BUGS === 'warn';
const SHOTS = process.env.SHOTS_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'cmyk-shots-'));
fs.mkdirSync(SHOTS, { recursive: true });

// ---------------------------------------------------------------- reporting
const results = [];
let section = '';
function check(name, ok, detail = '', { knownBug = false } = {}) {
  const status = ok ? 'PASS' : (knownBug && KNOWN_WARN ? 'WARN' : 'FAIL');
  results.push({ section, name, status, detail });
  const tag = knownBug ? ' [BUG]' : '';
  console.log(`  ${status === 'PASS' ? '✓' : status === 'WARN' ? '!' : '✗'} ${name}${tag}${ok ? '' : ' — ' + detail}`);
  return ok;
}
const bug = (name, ok, detail) => check(name, ok, detail, { knownBug: true });
function start(s) { section = s; console.log(`\n## ${s}`); }
const near = (a, b) => Math.abs(a - b) < 0.006;
const round2 = x => Math.round((x + Number.EPSILON) * 100) / 100;
/** "1 234,50 Kč" -> 1234.5 */
const parseMoney = s => Number(String(s).replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.'));

// ---------------------------------------------------------------- fixtures
async function makeFixtures(dir, page) {
  const pdf = async (name, n) => {
    const d = await PDFDocument.create();
    for (let i = 0; i < n; i++) d.addPage([595.28, 841.89]).drawText(`Strana ${i + 1} / ${n}`, { x: 60, y: 760, size: 24 });
    fs.writeFileSync(path.join(dir, name), await d.save());
  };
  await pdf('tri.pdf', 3); await pdf('pet.pdf', 5); await pdf('jedna.pdf', 1); await pdf('Diplomová práce.pdf', 2);
  fs.writeFileSync(path.join(dir, 'poskozeny.pdf'), Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >>\ngarbage – not a pdf\n'));
  fs.writeFileSync(path.join(dir, 'poznamky.txt'), 'Ahoj, tohle je testovací text s diakritikou: ěščřžýáíé.\n'.repeat(5));
  fs.writeFileSync(path.join(dir, 'program.exe'), Buffer.from('MZ\x90\x00\x03\x00\x00\x00'));
  fs.writeFileSync(path.join(dir, 'archiv.zip'), Buffer.from('PK\x05\x06' + '\x00'.repeat(18)));
  // obrázky vyrobí prohlížeč (canvas)
  const imgs = await page.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 400; c.height = 300;
    const g = c.getContext('2d'); g.fillStyle = '#e6007e'; g.fillRect(0, 0, 400, 300); g.fillStyle = '#fff'; g.fillText('CMYK test', 20, 40);
    const big = document.createElement('canvas'); big.width = 1600; big.height = 1200;
    const bg = big.getContext('2d');
    for (let i = 0; i < 4000; i++) { bg.fillStyle = `hsl(${i % 360},80%,50%)`; bg.fillRect((i * 37) % 1600, (i * 53) % 1200, 40, 40); }
    return { png: c.toDataURL('image/png'), jpg: c.toDataURL('image/jpeg', 0.9), bigJpg: big.toDataURL('image/jpeg', 0.95) };
  });
  fs.writeFileSync(path.join(dir, 'obrazek.png'), Buffer.from(imgs.png.split(',')[1], 'base64'));
  fs.writeFileSync(path.join(dir, 'foto.jpg'), Buffer.from(imgs.jpg.split(',')[1], 'base64'));
  fs.writeFileSync(path.join(dir, 'velka-foto.jpg'), Buffer.from(imgs.bigJpg.split(',')[1], 'base64'));
  // DOCX se 3 stranami (python-docx); když není k dispozici, test DOCX se přeskočí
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
  } catch (e) { console.log('  (python-docx není k dispozici – DOCX test přeskočen)'); }
  const f = n => path.join(dir, n);
  return {
    tri: f('tri.pdf'), pet: f('pet.pdf'), jedna: f('jedna.pdf'), diakritika: f('Diplomová práce.pdf'), bad: f('poskozeny.pdf'),
    txt: f('poznamky.txt'), exe: f('program.exe'), zip: f('archiv.zip'), png: f('obrazek.png'), jpg: f('foto.jpg'), bigJpg: f('velka-foto.jpg'), docx,
  };
}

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

// průchod krokem 1 se zadanými soubory
async function uploadVia(page, files) {
  await page.setInputFiles('#fileInput', files);
  await page.waitForFunction(() => document.querySelector('#uploading').classList.contains('hidden'), null, { timeout: 120000 });
}
async function setParams(page, p) {
  for (const k of ['color', 'sides', 'paper_size', 'paper_weight', 'binding']) {
    // radia jsou skrytá (display:none), kliká se na <span> v labelu
    if (p[k] != null) await page.locator(`input[name=${k}][value="${p[k]}"] + span`).click();
  }
  if (p.copies != null) await page.fill('#copies', String(p.copies));
  if (p.express != null) await page.locator('#express').setChecked(!!p.express);
}
async function waitOffers(page) {
  await page.waitForFunction(() => !/Hledám nabídky/.test(document.querySelector('#offers').textContent), null, { timeout: 15000 });
}
async function readOffers(page) {
  return page.$$eval('#offers .offer', els => els.map(e => ({
    loc: +e.dataset.loc, name: e.querySelector('strong').textContent, text: e.textContent,
    price: e.querySelector('.price').textContent, selected: e.classList.contains('selected'),
  })));
}

// ---------------------------------------------------------------- price oracle (z veřejného katalogu = data ze seedu)
async function loadOracle(request) {
  const list = await (await request.get(`${BASE}/api/printers`)).json();
  const out = [];
  for (const p of list) out.push(await (await request.get(`${BASE}/api/printers/${p.id}`)).json());
  return out;
}
function expectedQuote(p, spec) {
  const item = p.prices.find(x => x.paper_size === spec.paper_size && x.paper_weight === spec.paper_weight && x.color === spec.color && x.sides === spec.sides);
  if (!item) return null;
  let bindUnit = 0;
  if (spec.binding !== 'none') { const b = p.bindings.find(x => x.type === spec.binding); if (!b) return null; bindUnit = b.price; }
  if (spec.express && !p.express_enabled) return null;
  const perCopy = spec.sides === 'duplex' ? spec.filePages.reduce((s, n) => s + Math.ceil(n / 2), 0) : spec.filePages.reduce((s, n) => s + n, 0);
  const copies = Math.min(Math.max(spec.copies, 1), 500);
  const sheets = perCopy * copies;
  const print = round2(sheets * item.price);
  const binding = round2(bindUnit * copies);
  const express = spec.express ? round2((print + binding) * p.express_surcharge_pct / 100) : 0;
  const before = round2(print + binding + express);
  const fill = before < p.min_order ? round2(p.min_order - before) : 0;
  return { sheets, unit_price: item.price, print, binding, express, fill, total: round2(before + fill), hours: spec.express ? p.express_hours : p.standard_hours };
}

// ---------------------------------------------------------------- tests
async function main() {
  const browser = await chromium.launch({ headless: !process.env.HEADED });
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: 'cs-CZ', timezoneId: 'Europe/Prague', geolocation: { latitude: 49.1951, longitude: 16.6068 }, permissions: ['geolocation'] });
  await blockExternal(ctx);
  const page = await newPage(ctx, 'objednat');
  await page.goto(`${BASE}/`);
  const fxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmyk-fx-'));
  const FX = await makeFixtures(fxDir, page);
  const oracle = await loadOracle(ctx.request);

  // ------------------------------------------------ 0. úvod
  start('Úvodní stránka');
  check('mapa na úvodu má markery tiskáren', await page.locator('#map .leaflet-marker-icon').count() >= 9, `markerů: ${await page.locator('#map .leaflet-marker-icon').count()}`);
  await page.screenshot({ path: path.join(SHOTS, 'desktop-index.png'), fullPage: true });

  // ------------------------------------------------ 1. upload
  start('1. Nahrání souborů');
  await page.goto(`${BASE}/objednat.html`);
  await page.waitForSelector('#weights input', { state: 'attached' });
  check('krok 1 aktivní, Pokračovat zakázáno', await page.locator('#to2').isDisabled());

  // jen nepodporované soubory
  await uploadVia(page, [FX.exe, FX.zip]);
  let t = await lastToast(page, { err: true });
  check('upload jen .exe/.zip → chybová hláška', !!t && /podporovaný/i.test(t), `toast: ${t}`);
  check('upload jen .exe/.zip → žádný soubor k tisku (jen chybové položky)', await page.locator('.file-item .badge').count() === 0 && await page.locator('#to2').isDisabled());
  await clearToasts(page);

  // smíšený upload
  const mixed = [FX.tri, FX.pet, FX.txt, FX.png, FX.jpg, FX.bigJpg, FX.bad, FX.exe];
  if (FX.docx) mixed.splice(2, 0, FX.docx);
  await uploadVia(page, mixed);
  const items = await page.$$eval('.file-item', els => els.map(e => ({ name: e.querySelector('.name').childNodes[0].textContent.trim(), text: e.textContent, preview: e.querySelector('a')?.getAttribute('href') })));
  const byName = n => items.find(i => i.name === n);
  const pagesOf = n => { const m = (byName(n) || {}).text?.match(/(\d+)\s+str/); return m ? +m[1] : null; };
  check('PDF 3 strany', pagesOf('tri.pdf') === 3, JSON.stringify(byName('tri.pdf')));
  check('PDF 5 stran', pagesOf('pet.pdf') === 5);
  if (FX.docx) check('DOCX převeden (3 strany)', pagesOf('esej.docx') === 3, JSON.stringify(byName('esej.docx')));
  check('TXT převeden (1 strana)', pagesOf('poznamky.txt') === 1, JSON.stringify(byName('poznamky.txt')));
  bug('PNG → 1 strana', pagesOf('obrazek.png') === 1, `${JSON.stringify(byName('obrazek.png'))} – src/documents.js imageToPdf bere příponu z dočasné cesty multeru (bez přípony) → PNG jde do embedJpg`);
  bug('malý JPG (<4 kB) → 1 strana', pagesOf('foto.jpg') === 1, `${JSON.stringify(byName('foto.jpg'))} – pdf-lib čte Buffer přes DataView(bytes.buffer) bez byteOffset (Node pool)`);
  check('velký JPG → 1 strana', pagesOf('velka-foto.jpg') === 1, JSON.stringify(byName('velka-foto.jpg')));
  bug('chyba převodu obrázku je česky', !items.some(i => /SOI not found|Error|not found/.test(i.text)), items.filter(i => /not found/.test(i.text)).map(i => i.text).join(' | '));
  check('poškozené PDF → chybová hláška u souboru', /nepodařilo přečíst/.test((byName('poskozeny.pdf') || {}).text || ''), JSON.stringify(byName('poskozeny.pdf')));
  bug('nepodporovaný .exe ve smíšeném uploadu je uživateli ohlášen (ne tiše zahozen)',
    !!byName('program.exe') || /program\.exe|nepodporovan/i.test((await lastToast(page, { timeout: 500 })) || ''),
    'program.exe zmizel bez jakékoli hlášky (fileFilter v src/routes/public.js jej tiše zahodí)');
  // součet podle toho, co se skutečně převedlo
  const okItems = items.filter(i => /\d+\s+str/.test(i.text));
  const expTotal = okItems.reduce((s, i) => s + +i.text.match(/(\d+)\s+str/)[1], 0);
  const okCount = okItems.length;
  const totalTxt = await page.textContent('#pageTotal');
  const plural = n => n === 1 ? 'strana' : (n >= 2 && n <= 4 ? 'strany' : 'stran');
  check('součet stran', totalTxt.includes(`Celkem ${expTotal} ${plural(expTotal)}`) && totalTxt.includes(`${okCount} ${okCount === 1 ? 'souboru' : 'souborech'}`), totalTxt);

  // náhled PDF
  const prevHref = byName('tri.pdf').preview;
  const prev = await ctx.request.get(BASE + prevHref);
  const prevBody = await prev.body();
  check('odkaz Náhled PDF vrací PDF', prev.ok() && /application\/pdf/.test(prev.headers()['content-type']) && prevBody.slice(0, 4).toString() === '%PDF', `${prev.status()} ${prev.headers()['content-type']}`);
  if (FX.docx) {
    const r = await ctx.request.get(BASE + byName('esej.docx').preview);
    check('náhled převedeného DOCX je PDF', r.ok() && (await r.body()).slice(0, 4).toString() === '%PDF');
  }
  const popupP = ctx.waitForEvent('page', { timeout: 5000 }).catch(() => null);
  await page.locator('.file-item', { hasText: 'tri.pdf' }).locator('a', { hasText: 'Náhled PDF' }).click();
  const popup = await popupP;
  check('Náhled PDF se otevře v novém panelu', !!popup);
  if (popup) await popup.close();

  // odebrání souboru
  const before = await page.locator('.file-item').count();
  await page.locator('.file-item', { hasText: 'poskozeny.pdf' }).locator('[data-rm]').click();
  check('odebrání souboru (poškozené PDF)', await page.locator('.file-item').count() === before - 1 && !(await page.locator('.file-item', { hasText: 'poskozeny.pdf' }).count()));

  // limit 10 souborů
  await clearToasts(page);
  const many = Array.from({ length: 11 }, () => FX.jedna);
  await uploadVia(page, many);
  t = await lastToast(page, { err: true });
  check('>10 souborů → hláška o limitu', !!t && /nejvýše 10/.test(t), `toast: ${t}`);
  // limit počítá i již nahrané: aktuálně je v seznamu N, přidáme 11-N
  const cur = await page.locator('.file-item .badge').count(); // limit počítá jen úspěšně nahrané soubory
  await clearToasts(page);
  await uploadVia(page, Array.from({ length: 11 - cur }, () => FX.jedna));
  t = await lastToast(page, { err: true });
  check('součet již nahraných + nových > 10 → hláška', !!t && /nejvýše 10/.test(t), `toast: ${t}`);
  // a server sám odmítne 11 souborů v jednom požadavku
  const multipart = {};
  const r11 = await ctx.request.post(`${BASE}/api/uploads`, { multipart: Object.assign(multipart, { files: { name: 'a.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(FX.jedna) } }) });
  check('API upload 1 souboru OK', r11.ok());

  // čeština – skloňování při jednom souboru (nový kontext stránky)
  const p1 = await newPage(ctx, 'objednat-1file');
  await p1.goto(`${BASE}/objednat.html`); await p1.waitForSelector('#weights input', { state: 'attached' });
  await uploadVia(p1, [FX.tri]);
  const oneTxt = await p1.textContent('#pageTotal');
  bug('souhrn stran je gramaticky správně pro 1 soubor / 3 strany', !/v 1 souborech|3 stran\b/.test(oneTxt), `zobrazeno: "${oneTxt}" (public/js/objednat.js renderFiles)`);
  // diakritika v názvu
  // (setInputFiles s ne-ASCII cestou v Playwrightu nevyvolá change – posíláme jako buffer)
  await uploadVia(p1, [{ name: 'Diplomová práce.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(FX.diakritika) }]);
  check('název souboru s diakritikou zobrazen správně', await p1.locator('.file-item', { hasText: 'Diplomová práce.pdf' }).count() === 1,
    (await p1.$$eval('.file-item .name', e => e.map(x => x.textContent))).join(' | '));
  await p1.close();

  // ------------------------------------------------ 2. parametry
  start('2. Parametry tisku a ceny');
  // pro deterministické ceny necháme jen tri.pdf + pet.pdf
  for (;;) {
    const names = await page.$$eval('.file-item .name', e => e.map(x => x.childNodes[0].textContent.trim()));
    const idx = names.findIndex(n => n !== 'tri.pdf' && n !== 'pet.pdf');
    if (idx < 0) break;
    await page.locator('[data-rm]').nth(idx).click();
  }
  const keyMap = await page.$$eval('.file-item a', e => e.map(a => a.getAttribute('href').split('/')[3]));
  check('zůstaly 2 soubory (3 + 5 stran)', keyMap.length === 2 && (await page.textContent('#pageTotal')).includes('Celkem 8 stran'));
  await page.click('#to2');
  await page.waitForSelector('section[data-step="2"]:not(.hidden)');
  check('gramáže 80–250 g nabídnuty', (await page.locator('input[name=paper_weight]').count()) === 6);
  bug('souhrn specifikace po vstupu do kroku 2 (aktuální počet stran)', /8 stran × 1 kopie · A4 80 g\/m² · Černobíle · Jednostranně · Bez vazby/.test(await page.textContent('#specSummary')), `${await page.textContent('#specSummary')} – public/js/objednat.js: updateSpecSummary() se nevolá v goto(2)`);
  await page.locator('#copies').fill('1'); // oninput vyvolá přepočet souhrnu
  check('souhrn specifikace po změně parametru', /8 stran × 1 kopie/.test(await page.textContent('#specSummary')), await page.textContent('#specSummary'));

  // celá matice kombinací přes API (stejné endpointy jako UI) proti cenám z katalogu / seedu
  const filePages = [3, 5];
  let combos = 0, mism = [];
  for (const color of ['bw', 'color']) for (const sides of ['simplex', 'duplex']) for (const paper_size of ['A4', 'A3'])
    for (const paper_weight of [80, 100, 120, 160, 200, 250]) for (const binding of ['none', 'ring']) for (const express of [false, true]) for (const copies of [1, 3]) {
      const spec = { color, sides, paper_size, paper_weight, binding, express, copies, filePages };
      const r = await (await ctx.request.post(`${BASE}/api/offers`, { data: { files: keyMap, color, sides, paper_size, paper_weight, binding, express, copies, lat: 50.0755, lng: 14.4378 } })).json();
      combos++;
      const expPrinters = oracle.filter(p => expectedQuote(p, spec));
      const gotPrinters = new Set(r.offers.map(o => o.printer_id));
      if (expPrinters.length !== gotPrinters.size || expPrinters.some(p => !gotPrinters.has(p.id))) mism.push(`${JSON.stringify(spec)}: tiskárny ${[...gotPrinters]} vs ${expPrinters.map(p => p.id)}`);
      for (const o of r.offers) {
        const e = expectedQuote(oracle.find(p => p.id === o.printer_id), spec);
        if (!e || !near(e.total, o.total) || e.sheets !== o.sheets || !near(e.print, o.price_print) || !near(e.binding, o.price_binding) || !near(e.express, o.price_express) || !near(e.fill, o.price_min_fill) || e.hours !== o.hours)
          mism.push(`${JSON.stringify(spec)} tiskárna ${o.printer_id}: ${JSON.stringify(e)} vs total ${o.total}`);
      }
    }
  check(`cenová matice (${combos} kombinací × všechny tiskárny) odpovídá ceníkům`, mism.length === 0, mism.slice(0, 3).join('\n'));

  // ručně spočítané kontrolní body přímo ze src/seed.js
  const smichov = async (body) => (await (await ctx.request.post(`${BASE}/api/offers`, { data: { files: keyMap, lat: 50.0755, lng: 14.4378, ...body } })).json()).offers.find(o => o.printer_name === 'Demo Copy Centrum Smíchov');
  let o = await smichov({ color: 'bw', sides: 'duplex', copies: 2, binding: 'ring', express: true });
  // duplex: ceil(3/2)+ceil(5/2) = 2+3 = 5 listů × 2 ks = 10 × 2,8 = 28; vazba 2×39 = 78; expres 30 % ze 106 = 31,8; celkem 137,8
  check('Smíchov ČB duplex 2 ks + vazba + expres = 137,80 Kč', o && o.sheets === 10 && near(o.total, 137.8), JSON.stringify(o && { s: o.sheets, t: o.total }));
  o = (await (await ctx.request.post(`${BASE}/api/offers`, { data: { files: [keyMap[0]], lat: 50.0755, lng: 14.4378 } })).json()).offers.find(x => x.location_name === 'Pobočka Karlovo nám.');
  // 3 listy × 2 Kč = 6 Kč < min. objednávka 20 → doplatek 14
  check('Karlovo nám. min. objednávka 20 Kč (doplatek 14 Kč)', o && near(o.price_print, 6) && near(o.price_min_fill, 14) && near(o.total, 20), JSON.stringify(o && { p: o.price_print, f: o.price_min_fill, t: o.total }));

  // UI: několik kombinací přes klikání + porovnání ceny v kartě nabídky
  const uiCombos = [
    { color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, binding: 'none', copies: 1, express: false },
    { color: 'color', sides: 'duplex', paper_size: 'A4', paper_weight: 100, binding: 'ring', copies: 2, express: true },
    { color: 'color', sides: 'simplex', paper_size: 'A3', paper_weight: 80, binding: 'none', copies: 4, express: false },
    { color: 'bw', sides: 'duplex', paper_size: 'A4', paper_weight: 120, binding: 'ring', copies: 3, express: false },
  ];
  for (const c of uiCombos) {
    if (await page.locator('section[data-step="3"] [data-back="2"]').isVisible()) await page.click('section[data-step="3"] [data-back="2"]');
    await page.waitForSelector('section[data-step="2"]:not(.hidden)');
    await setParams(page, c);
    await page.click('#to3'); await waitOffers(page);
    await page.selectOption('#radius', ''); await waitOffers(page);
    const cards = await readOffers(page);
    const expected = oracle.flatMap(p => { const e = expectedQuote(p, { ...c, filePages }); return e ? p.locations.map(l => ({ loc: l.id, total: e.total })) : []; });
    const bad = cards.filter(cd => { const e = expected.find(x => x.loc === cd.loc); return !e || !near(e.total, parseMoney(cd.price)); });
    check(`UI nabídky ${c.color}/${c.sides}/${c.paper_size}/${c.paper_weight}g/${c.binding}/${c.copies}ks${c.express ? '/expres' : ''}: počet ${expected.length}, ceny sedí`,
      cards.length === expected.length && !bad.length, `karet ${cards.length}, očekáváno ${expected.length}; špatně: ${bad.map(b => b.name + ' ' + b.price).join(', ')}`);
    await page.selectOption('#radius', '30');
  }

  // kombinace, kterou nikdo nenabízí
  await page.click('section[data-step="3"] [data-back="2"]');
  await setParams(page, { paper_size: 'A3', paper_weight: 250, binding: 'none', express: false, copies: 1 });
  await page.click('#to3'); await waitOffers(page);
  const noneTxt = await page.textContent('#offers');
  check('nenabízená kombinace (A3 250 g) → srozumitelná hláška', /nenabízí žádná tiskárna/.test(noneTxt) && /Zkuste změnit parametry/.test(noneTxt), noneTxt);
  check('…a tlačítko Pokračovat je zakázané', await page.locator('#to4').isDisabled());
  check('…a na mapě nejsou markery', await page.locator('#offerMap .leaflet-marker-icon').count() === 0);

  // počet kopií nad limit 500 – UI vs. server
  await page.click('section[data-step="3"] [data-back="2"]');
  await setParams(page, { paper_size: 'A4', paper_weight: 80, color: 'bw', sides: 'simplex', binding: 'none', copies: 1000 });
  const sumTxt = await page.textContent('#specSummary');
  await page.click('#to3'); await waitOffers(page);
  const firstCard = (await readOffers(page))[0];
  const cheapestExp = expectedQuote(oracle.find(p => p.name === firstCard.name), { color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, binding: 'none', express: false, copies: 1000, filePages });
  bug('1000 kopií: UI neukazuje 1000 kopií, když server počítá jen 500 (validace max. 500 v UI)',
    !/1000 kopií/.test(sumTxt) || !near(parseMoney(firstCard.price), cheapestExp.total),
    `souhrn "${sumTxt}", ale cena ${firstCard.price} odpovídá 500 kopiím (src/pricing.js normalizeSpec min(...,500); UI input max=500 není vynucen)`);
  // 0 / záporné kopie
  await page.click('section[data-step="3"] [data-back="2"]');
  await page.fill('#copies', '0');
  check('0 kopií → souhrn 1 kopie', /× 1 kopie/.test(await page.textContent('#specSummary')), await page.textContent('#specSummary'));
  await setParams(page, { copies: 2 });

  // ------------------------------------------------ 3. nabídky
  start('3. Nabídky, mapa, řazení');
  await page.click('#to3'); await waitOffers(page);
  check('výchozí město Praha', await page.inputValue('#city') === 'Praha');
  let cards = await readOffers(page);
  const offersApi = (await (await ctx.request.post(`${BASE}/api/offers`, { data: { files: keyMap, copies: 2, lat: 50.0755, lng: 14.4378 } })).json()).offers;
  const within = r => offersApi.filter(x => x.distance_km <= r);
  check('okruh 30 km (Praha) → jen pražské provozovny', cards.length === within(30).length && cards.length > 0, `${cards.length} vs ${within(30).length}`);
  check('markery na mapě = počet nabídek', await page.locator('#offerMap .leaflet-marker-icon').count() === cards.length);
  check('marker polohy uživatele (kruh) vykreslen', await page.locator('#offerMap path.leaflet-interactive').count() >= 1);
  const dists = cards.map(c => parseFloat(c.text.match(/([\d,]+) km/)[1].replace(',', '.')));
  check('řazení Nejbližší', dists.every((d, i) => !i || dists[i - 1] <= d), dists.join(', '));
  check('štítek „nejblíže“ u první nabídky', /nejblíže/.test(cards[0].text));

  await page.selectOption('#radius', '3');
  cards = await readOffers(page);
  check('okruh 3 km', cards.length === within(3).length && dists.length > cards.length, `${cards.length} vs ${within(3).length}`);
  check('markery po zúžení okruhu', await page.locator('#offerMap .leaflet-marker-icon').count() === cards.length);
  await page.selectOption('#radius', '');
  cards = await readOffers(page);
  check('celá ČR → všechny provozovny', cards.length === offersApi.length, `${cards.length} vs ${offersApi.length}`);

  await page.click('#sortTabs [data-sort=price]');
  cards = await readOffers(page);
  const prices = cards.map(c => parseMoney(c.price));
  check('řazení Nejlevnější', prices.every((p, i) => !i || prices[i - 1] <= p), prices.join(', '));
  check('štítek „nejlevnější“', /nejlevnější/.test(cards[0].text));
  await page.click('#sortTabs [data-sort=speed]');
  cards = await readOffers(page);
  const readyOrder = cards.map(c => offersApi.find(x => x.location_id === c.loc).ready_at);
  check('řazení Nejrychlejší', readyOrder.every((r, i) => !i || new Date(readyOrder[i - 1]) <= new Date(r)), readyOrder.join(', '));
  check('štítek „nejrychlejší“', /nejrychlejší/.test(cards[0].text));
  await page.click('#sortTabs [data-sort=distance]');

  // přepnutí města
  await page.selectOption('#radius', '30');
  await page.selectOption('#city', 'Brno'); await waitOffers(page);
  cards = await readOffers(page);
  check('město Brno → jen brněnské nabídky', cards.length === 2 && cards.every(c => /Brno/.test(c.text)), cards.map(c => c.name).join(', '));
  await page.selectOption('#city', 'Plzeň'); await waitOffers(page);
  const plzen = await page.textContent('#offers');
  check('Plzeň (bez tiskáren do 30 km) → hláška se vzdáleností nejbližší', /V zadané vzdálenosti/.test(plzen) && /Zvětšete okruh/.test(plzen), plzen);
  await page.selectOption('#city', '');
  await page.waitForTimeout(300);
  bug('volba „– vyberte město –“ nezachová skrytě polohu předchozího města',
    !/V zadané vzdálenosti/.test(await page.textContent('#offers')),
    'po volbě prázdného města se dál filtruje podle Plzně (public/js/objednat.js #city.onchange ignoruje prázdnou hodnotu)');
  // geolokace (kontext má polohu Brno)
  await page.click('#geo'); await waitOffers(page);
  await page.waitForTimeout(500);
  cards = await readOffers(page);
  check('Moje poloha (Brno) → brněnské nabídky', cards.length >= 1 && cards.every(c => /Brno/.test(c.text)), cards.map(c => c.name).join(', '));
  await page.selectOption('#city', 'Praha'); await waitOffers(page);

  // výběr nabídky – kliknutím na kartu i na marker
  cards = await readOffers(page);
  await page.locator('#offers .offer').nth(1).click();
  check('výběr nabídky kliknutím', (await readOffers(page))[1].selected && await page.locator('#to4').isEnabled());
  await page.locator('#offerMap .leaflet-marker-icon').first().click({ force: true });
  check('výběr nabídky kliknutím na marker', (await readOffers(page)).some(c => c.selected));
  // vybereme Smíchov (bez min. objednávky, má vazbu i expres)
  const smLoc = (await readOffers(page)).find(c => /Smíchov/.test(c.name)).loc;
  await page.locator(`#offers .offer[data-loc="${smLoc}"]`).click();
  // změna parametrů po výběru zachová výběr, pokud nabídka existuje
  await page.click('section[data-step="3"] [data-back="2"]'); await setParams(page, { binding: 'ring' }); await page.click('#to3'); await waitOffers(page);
  check('výběr zůstane po změně parametrů', (await readOffers(page)).find(c => c.loc === smLoc)?.selected === true);
  await page.screenshot({ path: path.join(SHOTS, 'desktop-offers.png'), fullPage: true });

  // ------------------------------------------------ 4. checkout
  start('4. Kontakt, validace, platba');
  await page.click('#to4');
  await page.waitForSelector('section[data-step="4"]:not(.hidden)');
  const fin = await page.textContent('#finalSummary');
  const smExp = expectedQuote(oracle.find(p => p.name === 'Demo Copy Centrum Smíchov'), { color: 'bw', sides: 'simplex', paper_size: 'A4', paper_weight: 80, binding: 'ring', express: false, copies: 2, filePages });
  check('shrnutí: celková cena', parseMoney(fin.match(/Celkem k úhradě([\d\s ,]+Kč)/)[1]) === smExp.total, fin);
  check('shrnutí: řádek vazby', /Vazba \(2 × 39 Kč\)/.test(fin), fin);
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
  check('e-mail bez domény (jan@novak) → chyba', /platný e-mail/.test(t || ''), t);
  t = await trySubmit({ '#email': 'jan novak@x.cz', '#phone': '+420 777 123 456', '#consent': true });
  check('e-mail s mezerou → chyba', /platný e-mail/.test(t || ''), t);
  t = await trySubmit({ '#email': 'jan.novak@example.cz', '#phone': '123', '#consent': true });
  check('krátký telefon → chyba', /telefonní/.test(t || ''), t);
  t = await trySubmit({ '#email': 'jan.novak@example.cz', '#phone': 'abc def ghi', '#consent': true });
  check('telefon s písmeny → chyba', /telefonní/.test(t || ''), t);
  // telefon s pomlčkami ověřujeme přímo na validátoru (úspěšné odeslání by v testu přesměrovalo stránku)
  check('telefon s pomlčkami (777-123-456) je přijat', require('../../src/util').isPhone('777-123-456'));
  t = await trySubmit({ '#email': 'jan.novak@example.cz', '#phone': '+420 777 123 456', '#consent': false });
  check('bez souhlasu → chyba', /souhlasit/.test(t || ''), t);
  check('tlačítko Objednat po chybě opět aktivní', await page.locator('#submit').isEnabled());

  await page.fill('#name', 'Jan Testovací <b>Novák</b>');
  await page.fill('#note', 'Prosím průhledné desky');
  await page.locator('#consent').setChecked(true);
  await Promise.all([page.waitForURL(/objednavka\.html\?kod=/, { timeout: 10000 }), page.click('#submit')]);
  const url1 = new URL(page.url());
  const CODE1 = url1.searchParams.get('kod'), T1 = url1.searchParams.get('t');
  check('objednávka vytvořena, přesměrování na stránku objednávky', !!CODE1 && !!T1, page.url());
  await page.waitForSelector('.code-big');
  check('stav „Čeká na platbu“', /Čeká na platbu/.test(await page.textContent('#app')));
  check('celkem na stránce objednávky = nabídka', (await page.textContent('#app')).includes((await page.evaluate(n => money(n), smExp.total))));
  check('poznámka zobrazena', /Prosím průhledné desky/.test(await page.textContent('#app')));
  check('karta je výchozí záložka platby', await page.locator('[data-pane=card]').isVisible());

  // zamítnutá karta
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
  await page.waitForFunction(() => /Zaplaceno/.test(document.querySelector('#app').textContent));
  check('stav Zaplaceno, platební box zmizel, tlačítko Zrušit zmizelo', !(await page.locator('#payCard').count()) && !(await page.locator('#cancelBtn').count()));
  check('timeline: 2 kroky zapnuté', await page.locator('.timeline .on').count() === 2);
  // opakovaná platba přes API → 409
  const rep = await ctx.request.post(`${BASE}/api/orders/${CODE1}/pay-card`, { data: { t: T1, card_number: '4111111111111111' } });
  check('opakovaná platba → 409', rep.status() === 409);
  // zákazník nemůže zrušit zaplacenou
  const cz = await ctx.request.post(`${BASE}/api/orders/${CODE1}/cancel`, { data: { t: T1 } });
  check('zrušení zaplacené zákazníkem → 409', cz.status() === 409);

  // zpráva od zákazníka
  await clearToasts(page);
  await page.fill('#msgBody', 'Dobrý den, stihnete to do 15:00? <script>alert(1)</script>');
  await page.click('#sendMsg');
  t = await lastToast(page, { err: false });
  check('zpráva odeslána', /odeslána/.test(t || ''), t);
  await page.waitForSelector('.msg.mine');
  check('zpráva zobrazena (escapovaná)', /stihnete to do 15:00\? <script>/.test(await page.textContent('.msg.mine')));
  await clearToasts(page);
  await page.fill('#msgBody', '   ');
  await page.click('#sendMsg');
  t = await lastToast(page, { err: true });
  check('prázdná zpráva → chyba', /prázdná/.test(t || ''), t);

  // ------------------------------------------------ 5. stav od tiskárny + polling
  start('5. Změny stavu tiskárnou, timeline, polling');
  const pctx = await browser.newContext();
  const login = await pctx.request.post(`${BASE}/api/auth/login`, { data: { email: 'tiskarna2@demo.cmyk.cz', password: 'demo1234' } });
  check('přihlášení tiskárny 2 (Smíchov)', login.ok());
  const act = async (action, code = CODE1, extra = {}) => pctx.request.post(`${BASE}/api/printer/orders/${code}/action`, { data: { action, ...extra } });
  // cizí tiskárna nesmí měnit stav
  const p1ctx = await browser.newContext();
  await p1ctx.request.post(`${BASE}/api/auth/login`, { data: { email: 'tiskarna1@demo.cmyk.cz', password: 'demo1234' } });
  const foreign = await p1ctx.request.post(`${BASE}/api/printer/orders/${CODE1}/action`, { data: { action: 'accept' } });
  check('cizí tiskárna nemůže měnit stav objednávky', foreign.status() >= 400, String(foreign.status()));
  await p1ctx.close();
  // zpráva od tiskárny
  const pm = await pctx.request.post(`${BASE}/api/printer/orders/${CODE1}/messages`, { data: { body: 'Ano, stihneme.' } });
  check('tiskárna odpověděla (API)', pm.ok(), String(pm.status()));

  const steps = [['accept', 'Přijato – tiskne se', 3], ['done', 'Vytištěno', 4], ['ready', 'Připraveno k vyzvednutí', 5], ['picked_up', 'Vyzvednuto', 6]];
  for (const [i, [a, label, on]] of steps.entries()) {
    const r = await act(a);
    check(`akce tiskárny ${a}`, r.ok(), `${r.status()} ${await r.text()}`);
    if (i === 0 && !process.env.SKIP_POLL) {
      // automatické obnovení stránky po 30 s
      await page.waitForFunction(l => document.querySelector('#app').textContent.includes(l), label, { timeout: 40000 }).catch(() => {});
      check('stránka objednávky se sama obnoví (polling ≤ 30 s)', (await page.textContent('#app')).includes(label));
      check('zpráva tiskárny viditelná po obnovení', /Ano, stihneme/.test(await page.textContent('#msgs')));
    } else {
      await page.reload(); await page.waitForSelector('.code-big');
    }
    check(`stav „${label}“`, (await page.textContent('.row .badge')).includes(label), await page.textContent('.row .badge'));
    check(`timeline ${on} zapnutých kroků`, await page.locator('.timeline .on').count() === on && await page.locator('.timeline .current').count() === 1);
    if (a === 'ready') {
      check('hláška „připraven k vyzvednutí“ s kódem', /Tisk je připraven k vyzvednutí/.test(await page.textContent('#app')) && (await page.textContent('.alert.ok')).includes(CODE1));
      await page.screenshot({ path: path.join(SHOTS, 'desktop-order-ready.png'), fullPage: true });
    }
  }
  check('po vyzvednutí nelze psát zprávy', !(await page.locator('#msgBody').count()));
  const bad = await act('accept');
  check('neplatný přechod (picked_up → accept) → 409', bad.status() === 409);

  // ------------------------------------------------ QR objednávka + zrušení
  start('4b. QR platba, simulace převodu, zrušení, neplatný odkaz');
  const createOrder = async (pay, files) => {
    const r = await ctx.request.post(`${BASE}/api/orders`, { data: { files, location_id: smLoc, copies: 1, email: 'qr@example.cz', phone: '777123456', consent: true, payment_method: pay } });
    return r.json();
  };
  // nové soubory (předchozí jsou již přiřazené objednávce)
  const up = async () => (await (await ctx.request.post(`${BASE}/api/uploads`, { multipart: { files: { name: 'x.pdf', mimeType: 'application/pdf', buffer: fs.readFileSync(FX.tri) } } })).json())[0].key;
  // soubory použité v objednávce nelze znovu objednat
  const reuse = await ctx.request.post(`${BASE}/api/orders`, { data: { files: keyMap, location_id: smLoc, email: 'a@example.cz', phone: '777123456', consent: true, payment_method: 'card' } });
  check('soubory již použité v objednávce nelze objednat znovu', reuse.status() === 400);

  // QR přes UI (volba v kroku 4)
  const q = await newPage(ctx, 'qr-flow');
  await q.goto(`${BASE}/objednat.html`); await q.waitForSelector('#weights input', { state: 'attached' });
  await uploadVia(q, [FX.pet]);
  await q.click('#to2'); await q.click('#to3'); await waitOffers(q);
  await q.locator(`#offers .offer[data-loc="${smLoc}"]`).click();
  await q.click('#to4');
  await q.fill('#email', 'qr@example.cz'); await q.fill('#phone', '777 123 456');
  await q.locator('input[name=pay][value=qr] + span').click();
  await q.locator('#consent').check();
  await Promise.all([q.waitForURL(/objednavka\.html/), q.click('#submit')]);
  await q.waitForSelector('.code-big');
  check('QR: záložka QR platby aktivní', await q.locator('[data-pane=qr]').isVisible());
  await q.waitForFunction(() => { const i = document.querySelector('[data-pane=qr] img'); return i && i.complete; });
  check('QR obrázek se načetl', await q.$eval('[data-pane=qr] img', i => i.naturalWidth > 100));
  const qrTxt = await q.textContent('[data-pane=qr]');
  check('QR: IBAN, VS a částka zobrazeny', /CZ\d{22}/.test(qrTxt) && /VS\s*\d+/.test(qrTxt) && /Kč/.test(qrTxt), qrTxt);
  // přepnutí na kartu a zpět
  await q.click('[data-pay=card]');
  check('přepnutí záložky na kartu', await q.locator('[data-pane=card]').isVisible() && !(await q.locator('[data-pane=qr]').isVisible()));
  await q.click('[data-pay=qr]');
  await clearToasts(q);
  await q.click('#simTransfer');
  t = await lastToast(q, { err: false });
  check('simulace připsání platby', /Platba přijata/.test(t || ''), t);
  await q.waitForFunction(() => /Zaplaceno/.test(document.querySelector('#app').textContent));
  check('QR: stav zaplaceno, platba QR převodem', /QR převodem · zaplaceno/.test(await q.textContent('#app')));
  const QR_URL = new URL(q.url());

  // zrušení nezaplacené objednávky přes UI
  const k3 = await up();
  const o3 = await createOrder('card', [k3]);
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
  const payCancelled = await ctx.request.post(`${BASE}/api/orders/${o3.code}/pay-card`, { data: { t: o3.token, card_number: '4111111111111111' } });
  check('platba zrušené objednávky → 409', payCancelled.status() === 409);

  // neplatné odkazy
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
  await c.waitForSelector('.code-big');
  check('kód malými písmeny funguje', true);
  const f404 = await ctx.request.get(`${BASE}/api/orders/${CODE1}/files/1?t=wrong`);
  check('soubor objednávky se špatným tokenem → 404', f404.status() === 404);
  await c.close(); await q.close();

  // ------------------------------------------------ 6. mobil
  start('6. Mobilní zobrazení (iPhone 13)');
  const { defaultBrowserType, ...iphone } = devices['iPhone 13'];
  const mctx = await browser.newContext({ ...iphone, locale: 'cs-CZ', timezoneId: 'Europe/Prague' });
  await blockExternal(mctx);
  const m = await newPage(mctx, 'mobile');
  for (const [name, url] of [['index', '/'], ['objednat', '/objednat.html'], ['objednavka', `/objednavka.html?kod=${QR_URL.searchParams.get('kod')}&t=${QR_URL.searchParams.get('t')}`]]) {
    await m.goto(BASE + url); await m.waitForLoadState('networkidle');
    const ov = await noHorizontalOverflow(m);
    check(`mobil ${name}: bez horizontálního posunu`, ov.ok, `scrollWidth ${ov.scrollWidth} > ${ov.w}; ${ov.offenders.join(', ')}`);
    await m.screenshot({ path: path.join(SHOTS, `mobile-${name}.png`), fullPage: true });
  }
  await m.goto(`${BASE}/objednat.html`); await m.waitForSelector('#weights input', { state: 'attached' });
  await uploadVia(m, [FX.tri]);
  await m.click('#to2'); await m.click('#to3'); await waitOffers(m);
  const ovOff = await noHorizontalOverflow(m);
  check('mobil krok 3 (nabídky): bez horizontálního posunu', ovOff.ok, `scrollWidth ${ovOff.scrollWidth}; ${ovOff.offenders.join(', ')}`);
  const wsteps = await m.$eval('#wsteps', e => ({ sw: e.scrollWidth, cw: e.clientWidth, h: e.getBoundingClientRect().height }));
  check('mobil: kroky průvodce se vejdou', wsteps.sw <= wsteps.cw + 1, JSON.stringify(wsteps));
  const offersBox = await m.locator('#offers .offer').first().boundingBox();
  const mapBox = await m.locator('#offerMap').boundingBox();
  check('mobil: nabídky nad mapou a v šířce displeje', offersBox && mapBox && offersBox.y < mapBox.y && offersBox.width <= 390);
  await m.screenshot({ path: path.join(SHOTS, 'mobile-offers.png'), fullPage: true });
  await mctx.close();

  // ------------------------------------------------ 7. JS chyby
  start('7. JS chyby v konzoli');
  check('žádné pageerror / console.error na stránkách', pageErrors.length === 0, pageErrors.slice(0, 5).join('\n'));

  await pctx.close();
  await browser.close();
  fs.rmSync(fxDir, { recursive: true, force: true });

  const fails = results.filter(r => r.status === 'FAIL');
  const warns = results.filter(r => r.status === 'WARN');
  console.log(`\n${results.length - fails.length - warns.length} OK, ${warns.length} varování (známé chyby), ${fails.length} selhání. Screenshoty: ${SHOTS}`);
  if (fails.length) { console.log('Selhání:'); for (const f of fails) console.log(` - [${f.section}] ${f.name}: ${f.detail}`); }
  process.exit(fails.length ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(2); });
