'use strict';
// Demo data. Spuštění: npm run seed  (smaže databázi a založí ji znovu)
const fs = require('node:fs');
const path = require('node:path');

if (require.main === module && process.argv.includes('--reset')) {
  const { DATA_DIR } = { DATA_DIR: process.env.DATA_DIR || path.join(__dirname, '..', 'data') };
  for (const f of ['cmyk.sqlite', 'cmyk.sqlite-wal', 'cmyk.sqlite-shm']) fs.rmSync(path.join(DATA_DIR, f), { force: true });
  fs.rmSync(path.join(DATA_DIR, 'uploads'), { recursive: true, force: true });
}

const { db, tx } = require('./db');
const util = require('./util');

/** Najde fiktivní, formálně platné číslo účtu pro demo (kontrolní součet dle vyhl. ČNB). */
function demoAccount(seed, bank) {
  for (let n = seed; ; n++) {
    const acc = `${n}/${bank}`;
    if (util.czAccountToIban(acc)) return acc;
  }
}

const WEEK = (wd, sat = '', sun = '') => ({ 1: wd, 2: wd, 3: wd, 4: wd, 5: wd, 6: sat, 0: sun });

const PRINTERS = [
  { brand: 'Demo Tisk Karlovo náměstí', city: 'Praha', express: 1, std: 24, exh: 1, surcharge: 50, min: 20,
    locs: [
      { name: 'Pobočka Karlovo nám.', street: 'Karlovo náměstí 10', city: 'Praha', zip: '120 00', lat: 50.0755, lng: 14.4189, hours: WEEK('08:00-19:00', '10:00-14:00') },
      { name: 'Pobočka Dejvice', street: 'Jugoslávských partyzánů 3', city: 'Praha', zip: '160 00', lat: 50.1027, lng: 14.3920, hours: WEEK('08:00-18:00') },
    ],
    prices: { A4: { 80: [2, 3, 8, 14], 100: [2.5, 4, 9, 16], 160: [5, 8, 12, 20] }, A3: { 80: [4, 6, 16, 28] } }, ring: 45 },
  { brand: 'Demo Copy Centrum Smíchov', city: 'Praha', express: 1, std: 12, exh: 2, surcharge: 30, min: 0,
    locs: [{ name: 'Smíchov', street: 'Štefánikova 20', city: 'Praha', zip: '150 00', lat: 50.0730, lng: 14.4040, hours: WEEK('07:30-20:00', '09:00-17:00', '10:00-16:00') }],
    prices: { A4: { 80: [1.8, 2.8, 7, 12], 120: [3, 5, 10, 18] } }, ring: 39 },
  { brand: 'Demo Studentský tisk Albertov', city: 'Praha', express: 0, std: 48, exh: 2, surcharge: 0, min: 0,
    locs: [{ name: 'Albertov', street: 'Albertov 6', city: 'Praha', zip: '128 00', lat: 50.0680, lng: 14.4240, hours: WEEK('09:00-17:00') }],
    prices: { A4: { 80: [1.5, 2.4, 6, 11] } }, ring: null },
  { brand: 'Demo Tiskárna Veveří', city: 'Brno', express: 1, std: 24, exh: 2, surcharge: 40, min: 15,
    locs: [{ name: 'Veveří', street: 'Veveří 50', city: 'Brno', zip: '602 00', lat: 49.2035, lng: 16.5960, hours: WEEK('08:00-18:00', '09:00-12:00') }],
    prices: { A4: { 80: [1.9, 3, 7.5, 13], 100: [2.4, 3.8, 8.5, 15], 200: [8, 12, 15, 24] }, A3: { 80: [3.8, 6, 15, 26] } }, ring: 40 },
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
    prices: { A4: { 80: [2, 3, 8, 14] }, A3: { 80: [4, 6, 16, 28] } }, ring: 50 },
];

function seed() {
  tx(() => {
    db.prepare(`INSERT INTO users(email, password_hash, name, role) VALUES (?, ?, ?, 'admin')`)
      .run('admin@cmyk.cz', util.hashPassword('admin1234'), 'Provozovatel');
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
    });
    db.prepare(`INSERT INTO audit_log(actor_type, actor_label, action, details) VALUES ('system', 'seed', 'system.seed', ?)`)
      .run(JSON.stringify({ printers: PRINTERS.length }));
  });
  console.log('Demo data založena: admin@cmyk.cz / admin1234, tiskarna1..8@demo.cmyk.cz / demo1234');
}

function seedIfEmpty() {
  if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) seed();
}

if (require.main === module) seedIfEmpty();
module.exports = { seedIfEmpty };
