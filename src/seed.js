'use strict';
// Demo data. Spuštění: npm run seed  (smaže databázi a založí ji znovu)
const fs = require('node:fs');
const path = require('node:path');

if (require.main === module && process.argv.includes('--reset')) {
  const { DATA_DIR } = { DATA_DIR: process.env.DATA_DIR || path.join(__dirname, '..', 'data') };
  for (const f of ['cmyk.sqlite', 'cmyk.sqlite-wal', 'cmyk.sqlite-shm']) fs.rmSync(path.join(DATA_DIR, f), { force: true });
  fs.rmSync(path.join(DATA_DIR, 'uploads'), { recursive: true, force: true });
}

const { db, tx, setSetting } = require('./db');
const util = require('./util');
const ledger = require('./ledger');
const customers = require('./customers');

/** Najde fiktivní, formálně platné číslo účtu pro demo (kontrolní součet dle vyhl. ČNB). */
function demoAccount(seed, bank) {
  for (let n = seed; ; n++) {
    const acc = `${n}/${bank}`;
    if (util.czAccountToIban(acc)) return acc;
  }
}

const WEEK = (wd, sat = '', sun = '') => ({ 1: wd, 2: wd, 3: wd, 4: wd, 5: wd, 6: sat, 0: sun });

const PRINTERS = [
  { brand: 'Demo Tisk Karlovo náměstí', city: 'Praha', express: 1, std: 24, exh: 3, surcharge: 50, min: 20,
    locs: [
      { name: 'Pobočka Karlovo nám.', street: 'Karlovo náměstí 10', city: 'Praha', zip: '120 00', lat: 50.0755, lng: 14.4189, hours: WEEK('08:00-19:00', '10:00-14:00') },
      { name: 'Pobočka Dejvice', street: 'Jugoslávských partyzánů 3', city: 'Praha', zip: '160 00', lat: 50.1027, lng: 14.3920, hours: WEEK('08:00-18:00') },
    ],
    prices: { A4: { 80: [2, 3, 8, 14], 100: [2.5, 4, 9, 16], 160: [5, 8, 12, 20] }, A3: { 80: [4, 6, 16, 28] }, A1: { 120: [70, 110, 150, 230] }, A0: { 120: [120, 190, 260, 400] } }, ring: 45,
    thermal: 60, hard: 320, extras: { emboss: 70, cd_pocket: 20, laminate: 15 }, superEx: [1, 100], verified: 1, autoAccept: 1,
    services: 'Vizitky, plakáty, velkoformátový tisk plánů, laminace, skenování, pevná vazba závěrečných prací s ražbou.' },
  { brand: 'Demo Copy Centrum Smíchov', city: 'Praha', express: 1, std: 12, exh: 2, surcharge: 30, min: 0,
    locs: [{ name: 'Smíchov', street: 'Štefánikova 20', city: 'Praha', zip: '150 00', lat: 50.0730, lng: 14.4040, hours: WEEK('07:30-20:00', '09:00-17:00', '10:00-16:00') }],
    prices: { A4: { 80: [1.8, 2.8, 7, 12], 120: [3, 5, 10, 18] } }, ring: 39, thermal: 49, verified: 1,
    services: 'Fotografie, kalendáře, potisk triček na zakázku.' },
  { brand: 'Demo Studentský tisk Albertov', city: 'Praha', express: 0, std: 48, exh: 2, surcharge: 0, min: 0,
    locs: [{ name: 'Albertov', street: 'Albertov 6', city: 'Praha', zip: '128 00', lat: 50.0680, lng: 14.4240, hours: WEEK('09:00-17:00') }],
    prices: { A4: { 80: [1.5, 2.4, 6, 11] } }, ring: null },
  { brand: 'Demo Tiskárna Veveří', city: 'Brno', express: 1, std: 24, exh: 2, surcharge: 40, min: 15,
    locs: [{ name: 'Veveří', street: 'Veveří 50', city: 'Brno', zip: '602 00', lat: 49.2035, lng: 16.5960, hours: WEEK('08:00-18:00', '09:00-12:00') }],
    prices: { A4: { 80: [1.9, 3, 7.5, 13], 100: [2.4, 3.8, 8.5, 15], 200: [8, 12, 15, 24] }, A3: { 80: [3.8, 6, 15, 26] }, A2: { 120: [40, 60, 90, 140] } }, ring: 40,
    thermal: 55, hard: 290, extras: { emboss: 60, cd_pocket: 20 }, superEx: [1, 80], verified: 1 },
  { brand: 'Demo Print Kounicova', city: 'Brno', express: 1, std: 6, exh: 1, surcharge: 60, min: 30,
    locs: [{ name: 'Kounicova', street: 'Kounicova 30', city: 'Brno', zip: '602 00', lat: 49.2070, lng: 16.6000, hours: WEEK('07:00-21:00', '09:00-18:00', '12:00-18:00') }],
    prices: { A4: { 80: [2.5, 3.5, 9, 15], 120: [3.5, 5.5, 11, 19] } }, ring: 55 },
  { brand: 'Demo Copy Olomouc', city: 'Olomouc', express: 1, std: 24, exh: 2, surcharge: 50, min: 0,
    locs: [{ name: 'Centrum', street: 'Křížkovského 8', city: 'Olomouc', zip: '779 00', lat: 49.5950, lng: 17.2590, hours: WEEK('08:00-17:00') }],
    prices: { A4: { 80: [1.7, 2.7, 7, 12] } }, ring: 35 },
  { brand: 'Demo Tisk Poruba', city: 'Ostrava', express: 1, std: 24, exh: 2, surcharge: 50, min: 0,
    locs: [{ name: 'Poruba – VŠB', street: '17. listopadu 15', city: 'Ostrava', zip: '708 00', lat: 49.8310, lng: 18.1630, hours: WEEK('08:00-18:00') }],
    prices: { A4: { 80: [1.6, 2.6, 6.5, 11.5], 100: [2, 3.2, 7.5, 13] } }, ring: 38 },
  { brand: 'Demo Kopírka Kutná Hora', city: 'Kutná Hora', express: 1, std: 24, exh: 2, surcharge: 50, min: 10,
    locs: [{ name: 'Palackého náměstí', street: 'Palackého náměstí 5', city: 'Kutná Hora', zip: '284 01', lat: 49.9490, lng: 15.2680, hours: WEEK('08:00-17:00', '08:00-11:00') }],
    prices: { A4: { 80: [2, 3, 8, 14], 100: [2.5, 4, 9, 16] }, A3: { 80: [4, 6, 16, 28] } }, ring: 50, thermal: 60, hard: 300,
    extras: { emboss: 60, cd_pocket: 25, laminate: 15 }, verified: 1 },
];

function seed() {
  tx(() => {
    db.prepare(`INSERT INTO users(email, password_hash, name, role) VALUES (?, ?, ?, 'admin')`)
      .run('admin@cmyk.cz', util.hashPassword('admin1234'), 'Provozovatel');
    const ids = [];
    PRINTERS.forEach((d, i) => {
      const acc = demoAccount(1000000 + i * 1111, '0800');
      const r = db.prepare(`INSERT INTO printers(ico, name, brand, legal_address, email, phone, description, bank_account, iban, status,
          standard_hours, express_hours, express_enabled, express_surcharge_pct, min_order, ares_verified)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 0)`).run(
        null, `${d.brand} s.r.o. (fiktivní demo subjekt)`, d.brand, `${d.locs[0].street}, ${d.locs[0].zip} ${d.city}`,
        `tiskarna${i + 1}@demo.cmyk.cz`, `+420 600 000 00${i + 1}`,
        'Fiktivní tiskárna pro demonstraci aplikace. Tisk z PDF, Word, PowerPoint, obrázků.',
        acc, util.czAccountToIban(acc), d.std, d.exh, d.express, d.surcharge, d.min);
      const pid = Number(r.lastInsertRowid);
      db.prepare(`INSERT INTO users(email, password_hash, name, role, printer_id) VALUES (?, ?, ?, 'printer', ?)`)
        .run(`tiskarna${i + 1}@demo.cmyk.cz`, util.hashPassword('demo1234'), 'Obsluha ' + d.brand, pid);
      for (const l of d.locs) {
        db.prepare(`INSERT INTO locations(printer_id, name, street, city, zip, lat, lng, phone, email, hours_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(pid, l.name, l.street, l.city, l.zip, l.lat, l.lng, `+420 600 000 00${i + 1}`, `tiskarna${i + 1}@demo.cmyk.cz`, JSON.stringify(l.hours));
      }
      for (const [size, weights] of Object.entries(d.prices)) {
        for (const [w, [bwS, bwD, cS, cD]] of Object.entries(weights)) {
          const ins = db.prepare('INSERT INTO price_items(printer_id, paper_size, paper_weight, color, sides, price) VALUES (?, ?, ?, ?, ?, ?)');
          ins.run(pid, size, +w, 'bw', 'simplex', bwS); ins.run(pid, size, +w, 'bw', 'duplex', bwD);
          ins.run(pid, size, +w, 'color', 'simplex', cS); ins.run(pid, size, +w, 'color', 'duplex', cD);
        }
      }
      if (d.ring != null) db.prepare(`INSERT INTO binding_items(printer_id, type, price) VALUES (?, 'ring', ?)`).run(pid, d.ring);
      if (d.thermal) db.prepare(`INSERT INTO binding_items(printer_id, type, price) VALUES (?, 'thermal', ?)`).run(pid, d.thermal);
      if (d.hard) db.prepare(`INSERT INTO binding_items(printer_id, type, price) VALUES (?, 'hard', ?)`).run(pid, d.hard);
      for (const [type, price] of Object.entries(d.extras || {})) db.prepare('INSERT INTO extra_items(printer_id, type, price) VALUES (?, ?, ?)').run(pid, type, price);
      db.prepare(`UPDATE printers SET super_enabled = ?, super_hours = ?, super_surcharge_pct = ?, verified = ?, verified_at = CASE WHEN ? = 1 THEN datetime('now') END,
        verification_note = ?, auto_accept = ?, services_text = ? WHERE id = ?`).run(d.superEx ? 1 : 0, d.superEx ? d.superEx[0] : 1, d.superEx ? d.superEx[1] : 100,
        d.verified ? 1 : 0, d.verified ? 1 : 0, d.verified ? 'Demo: ověřeno (fiktivní subjekt)' : null, d.autoAccept ? 1 : 0, d.services || null, pid);
      ids.push(pid);
    });
    // účet provozovatele pro předplatné a úhradu vyúčtování (fiktivní, formálně platný)
    const plat = demoAccount(2000000, '2010');
    setSetting('platform_account', plat); setSetting('platform_iban', util.czAccountToIban(plat));
    // akce a slevy
    const promo = db.prepare(`INSERT INTO promotions(printer_id, name, kind, value, code, min_total, weekdays, hour_from, hour_to, student_only, first_order_only, max_uses)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    promo.run(ids[1], 'Happy hours 7:00–10:00: −15 %', 'percent', 15, null, 0, '1,2,3,4,5', 7, 10, 0, 0, null);
    promo.run(ids[0], 'Studentská sleva 10 %', 'percent', 10, null, 0, null, null, null, 1, 0, null);
    promo.run(ids[3], 'Kód BRNO50: −50 Kč od 300 Kč', 'fixed', 50, 'BRNO50', 300, null, null, null, 0, 0, 100);
    promo.run(ids[7], 'První objednávka −20 %', 'percent', 20, null, 0, null, null, null, 0, 1, null);
    promo.run(null, 'Uvítací kód CMYK: −30 Kč od 150 Kč (hradí CMYK.cz)', 'fixed', 30, 'VITEJ30', 150, null, null, null, 0, 1, 1000);
    // propagace: TOP pozice v Praze pro první tiskárnu
    const now = new Date();
    const r = db.prepare('INSERT INTO boosts(printer_id, plan, city, starts_at, ends_at, price) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ids[0], 'top', 'Praha', now.toISOString(), new Date(now.getTime() + 30 * 864e5).toISOString(), 490);
    ledger.post(ids[0], 'topup', 1000, { ref: 'VS ' + ledger.topupVs(ids[0]), note: 'Demo předplatné' });
    ledger.post(ids[0], 'boost', -490, { ref: 'boost-' + r.lastInsertRowid, note: 'TOP pozice Praha, 30 dní' });
    seedHistory(ids);
    db.prepare(`INSERT INTO audit_log(actor_type, actor_label, action, details) VALUES ('system', 'seed', 'system.seed', ?)`)
      .run(JSON.stringify({ printers: PRINTERS.length }));
  });
  console.log('Demo data založena: admin@cmyk.cz / admin1234, tiskarna1..8@demo.cmyk.cz / demo1234, zákazník student@demo-univerzita.cz (přihlášení odkazem)');
}

/** Několik vyřízených objednávek fiktivního studenta – pro ukázku hodnocení, konta a statistik. */
function seedHistory(ids) {
  const c = customers.ensureCustomer('student@demo-univerzita.cz');
  db.prepare(`UPDATE customers SET name = 'Demo Student', phone = '+420600111222', student_verified = 1, verified_at = datetime('now') WHERE id = ?`).run(c.id);
  const samples = [
    { p: 0, loc: 0, pages: 64, sheets: 64, color: 'bw', binding: 'hard', total: 448, method: 'card', stars: 5, comment: 'Diplomka svázaná do druhého dne, ražba bez chyby.' },
    { p: 0, loc: 0, pages: 12, sheets: 12, color: 'color', binding: 'none', total: 96, method: 'qr', stars: 4, comment: 'Barvy v pořádku, jen chvíli trvalo potvrzení platby.' },
    { p: 3, loc: 0, pages: 40, sheets: 20, color: 'bw', binding: 'ring', total: 100, method: 'card', stars: 5, comment: null },
    { p: 1, loc: 0, pages: 8, sheets: 8, color: 'bw', binding: 'none', total: 14.4, method: 'qr', stars: 3, comment: 'Levné, ale musel jsem čekat ve frontě.' },
    { p: 1, loc: 0, pages: 20, sheets: 20, color: 'bw', binding: 'none', total: 36, method: 'card', stars: null, comment: null }, // bez hodnocení – ukázka tlačítka „Ohodnotit“
  ];
  samples.forEach((x, i) => {
    const pid = ids[x.p];
    const loc = db.prepare('SELECT id FROM locations WHERE printer_id = ? ORDER BY id').all(pid)[x.loc];
    const when = new Date(Date.now() - (20 - i * 4) * 864e5).toISOString();
    const comm = util.round2(x.total * 0.10);
    const r = db.prepare(`INSERT INTO orders(code, access_token, customer_id, printer_id, location_id, status, pages, sheets, copies, paper_size, paper_weight, color, sides, binding,
        contact_email, contact_phone, contact_name, price_print, price_binding, price_express, total, subtotal, commission_pct, commission_amount, payment_method, payment_status,
        variable_symbol, created_at, paid_at, accepted_at, ready_at, picked_up_at, bw_sheets, color_sheets)
      VALUES (?, ?, ?, ?, ?, 'picked_up', ?, ?, 1, 'A4', 80, ?, 'simplex', ?, ?, '+420600111222', 'Demo Student', ?, 0, 0, ?, ?, 10, ?, ?, 'paid', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(util.uniqueOrderCode(), util.token(16), c.id, pid, loc.id, x.pages, x.sheets, x.color, x.binding, c.email, x.total, x.total, x.total, comm, x.method,
        String(1000000000 + i), when.replace('T', ' ').slice(0, 19), when, when, when, when, x.color === 'bw' ? x.sheets : 0, x.color === 'color' ? x.sheets : 0);
    db.prepare('UPDATE orders SET variable_symbol = ? WHERE id = ?').run('1' + String(Number(r.lastInsertRowid)).padStart(9, '0'), Number(r.lastInsertRowid));
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(r.lastInsertRowid));
    ledger.onPaid(o);
    db.prepare('UPDATE ledger SET ts = ? WHERE order_id = ?').run(when, o.id);
    customers.onPickedUp(db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id));
    if (x.stars) db.prepare('INSERT INTO reviews(order_id, printer_id, customer_id, stars, comment, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(o.id, pid, c.id, x.stars, x.comment, 'Demo', when.replace('T', ' ').slice(0, 19));
  });
}

function seedIfEmpty() {
  if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) seed();
}

if (require.main === module) seedIfEmpty();
module.exports = { seedIfEmpty };
