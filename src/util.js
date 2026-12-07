'use strict';
const crypto = require('node:crypto');
const { db } = require('./db');

// ---------- hesla ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}

// ---------- kódy ----------
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // bez 0/O, 1/I
function randomCode(len = 6) {
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return s;
}
function uniqueOrderCode() {
  for (;;) {
    const c = randomCode(6);
    if (!db.prepare('SELECT 1 FROM orders WHERE code = ?').get(c)) return c;
  }
}
function token(n = 24) { return crypto.randomBytes(n).toString('hex'); }

// ---------- IČO ----------
function validIco(ico) {
  if (!/^\d{8}$/.test(ico)) return false;
  let sum = 0;
  for (let i = 0; i < 7; i++) sum += Number(ico[i]) * (8 - i);
  const check = (11 - (sum % 11)) % 10;
  return check === Number(ico[7]);
}

// ---------- bankovní účet -> IBAN ----------
function mod97(numStr) {
  let r = 0;
  for (const ch of numStr) r = (r * 10 + Number(ch)) % 97;
  return r;
}
function validCzAccountPart(part, weights) {
  const digits = part.padStart(weights.length, '0').split('').map(Number);
  return digits.reduce((s, d, i) => s + d * weights[i], 0) % 11 === 0;
}
/** Převede "19-123457/0800" nebo "123457/0800" na IBAN CZ. Vrací null, pokud formát nesedí. */
function czAccountToIban(acc) {
  const m = String(acc || '').replace(/\s+/g, '').match(/^(?:(\d{1,6})-)?(\d{2,10})\/(\d{4})$/);
  if (!m) return null;
  const prefix = (m[1] || '').padStart(6, '0');
  const number = m[2].padStart(10, '0');
  const bank = m[3];
  if (!validCzAccountPart(prefix, [10, 5, 8, 4, 2, 1])) return null;
  if (!validCzAccountPart(number, [6, 3, 7, 9, 10, 5, 8, 4, 2, 1])) return null;
  const bban = bank + prefix + number;
  const check = 98 - mod97(bban + '1235' + '00'); // C=12, Z=35
  return 'CZ' + String(check).padStart(2, '0') + bban;
}
function validIban(iban) {
  const s = String(iban || '').replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const re = s.slice(4) + s.slice(0, 4);
  const num = re.replace(/[A-Z]/g, ch => String(ch.charCodeAt(0) - 55));
  return mod97(num) === 1;
}

// ---------- čas (Europe/Prague) ----------
const TZ = 'Europe/Prague';
/** Vrátí "naivní" Date, jehož UTC složky odpovídají pražskému místnímu času. */
function toPrague(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).reduce((a, p) => (a[p.type] = p.value, a), {});
  return new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second));
}
/** Převod naivního pražského času zpět na skutečný okamžik. */
function fromPrague(naive) {
  const guess = new Date(naive.getTime());
  const offset = toPrague(guess).getTime() - guess.getTime();
  return new Date(naive.getTime() - offset);
}

function parseHours(hoursJson) {
  let h; try { h = JSON.parse(hoursJson || '{}'); } catch { h = {}; }
  const out = {};
  for (let d = 0; d < 7; d++) {
    const v = String(h[d] || '').trim();
    const m = v.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    out[d] = m ? { open: +m[1] * 60 + +m[2], close: +m[3] * 60 + +m[4], text: v } : null;
  }
  return out;
}
const ymd = p => p.toISOString().slice(0, 10);
/** closed = [{ date_from:'YYYY-MM-DD', date_to:'YYYY-MM-DD' }] – dny mimořádného uzavření (dovolená, svátky) */
const isClosedDay = (p, closed) => (closed || []).some(c => ymd(p) >= c.date_from && ymd(p) <= c.date_to);
function isOpenAt(hoursJson, date = new Date(), closed = []) {
  const h = parseHours(hoursJson);
  const p = toPrague(date);
  if (isClosedDay(p, closed)) return false;
  const d = h[p.getUTCDay()];
  const mins = p.getUTCHours() * 60 + p.getUTCMinutes();
  return !!(d && mins >= d.open && mins < d.close);
}
/** Posune okamžik na nejbližší otevírací dobu (pokud je mimo ni). Vrací skutečný Date, nebo null. */
function snapToOpening(hoursJson, date, closed = []) {
  const h = parseHours(hoursJson);
  if (!Object.values(h).some(Boolean)) return date; // bez zadané otevírací doby
  let p = toPrague(date);
  for (let i = 0; i < 90; i++) {
    const d = isClosedDay(p, closed) ? null : h[p.getUTCDay()];
    const mins = p.getUTCHours() * 60 + p.getUTCMinutes();
    if (d) {
      if (mins < d.open) { p.setUTCHours(0, d.open, 0, 0); return fromPrague(p); }
      if (mins < d.close) return fromPrague(p);
    }
    p = new Date(Date.UTC(p.getUTCFullYear(), p.getUTCMonth(), p.getUTCDate() + 1, 0, 0, 0));
  }
  return null;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, toRad = x => x * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// obchodní zaokrouhlení na haléře (polovina od nuly); toPrecision odstraní chybu binární reprezentace (21.75 * 0.1 = 2.17499…)
const round2 = x => { const n = Number(Number(x).toPrecision(12)) * 100; return Math.sign(n) * Math.round(Math.abs(n) + 1e-9) / 100 || 0; };
const isEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s || ''));
const isPhone = s => /^\+?\d{9,15}$/.test(String(s || '').replace(/[\s\-().\/]/g, ''));

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

module.exports = {
  hashPassword, verifyPassword, randomCode, uniqueOrderCode, token, validIco,
  czAccountToIban, validIban, toPrague, fromPrague, parseHours, isOpenAt, snapToOpening,
  haversineKm, round2, isEmail, isPhone, HttpError, TZ, isClosedDay,
};
