'use strict';
// Výpočet ceny, slev a nabídek tiskáren.
const { db, getSetting } = require('./db');
const { round2, haversineKm, snapToOpening, isOpenAt, parseHours, toPrague, HttpError } = require('./util');

const PAPER_SIZES = ['A4', 'A3', 'A2', 'A1', 'A0'];
const PAPER_WEIGHTS = [80, 100, 120, 160, 200, 250];
const BINDINGS = { none: 'Bez vazby', ring: 'Kroužková vazba', thermal: 'Termovazba (lepená)', hard: 'Pevná vazba do desek' };
const COLORS = { bw: 'Černobíle', color: 'Barevně', auto: 'Barevně jen barevné strany' };
const SIDES = { simplex: 'Jednostranně', duplex: 'Oboustranně' };
const SPEEDS = { 0: 'Standard', 1: 'Expres', 2: 'Super expres' };
const EXTRAS = {
  emboss: { label: 'Ražba písma na desky', unit: 'výtisk' },
  cd_pocket: { label: 'Kapsa na CD/USB v deskách', unit: 'výtisk' },
  laminate: { label: 'Laminace listu', unit: 'list' },
  cover_color: { label: 'Barevné desky / obálka na přání', unit: 'výtisk' },
};

/** "1-3, 5, 8-10" → [1,2,3,5,8,9,10]; prázdné = všechny strany. */
function parseRange(str, max) {
  const s = String(str ?? '').replace(/\s+/g, '');
  if (!s) return Array.from({ length: max }, (_, i) => i + 1);
  const set = new Set();
  for (const part of s.split(/[,;]/)) {
    if (!part) continue;
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) throw new HttpError(400, `Rozsah stran „${str}“ má neplatný formát (příklad: 1-3, 5, 8-10).`);
    const a = +m[1], b = m[2] ? +m[2] : a;
    if (a < 1 || b < a || b > max) throw new HttpError(400, `Rozsah stran „${part}“ je mimo dokument (strany 1–${max}).`);
    for (let i = a; i <= b; i++) set.add(i);
  }
  if (!set.size) throw new HttpError(400, 'Rozsah stran je prázdný.');
  return [...set].sort((x, y) => x - y);
}

function parseSpeed(input) {
  if (input.speed !== undefined && input.speed !== null && input.speed !== '') {
    const m = { standard: 0, express: 1, super: 2, 0: 0, 1: 1, 2: 2 }[input.speed];
    return m ?? 0;
  }
  return (!!input.express && input.express !== 'false' && input.express !== '0') ? 1 : 0;
}

/**
 * Normalizuje a ověří specifikaci tisku.
 * files: [{ key, name, pages, color_pages: [..]|null }]; input.ranges / input.file_copies: { [key]: … }
 */
function normalizeSpec(input, files = null) {
  const copies = Math.max(parseInt(input.copies, 10) || 1, 1);
  const ranges = input.ranges && typeof input.ranges === 'object' ? input.ranges : {};
  const fileCopies = input.file_copies && typeof input.file_copies === 'object' ? input.file_copies : {};
  // zpětná kompatibilita: pouze počty stran
  const src = files || (Array.isArray(input.filePages) ? input.filePages : [])
    .map((n, i) => ({ key: 'f' + i, pages: parseInt(n, 10) })).filter(f => f.pages > 0 && f.pages < 5000);
  const items = src.map(f => {
    const pages = parseRange(ranges[f.key], f.pages);
    const c = fileCopies[f.key] !== undefined && fileCopies[f.key] !== '' ? parseInt(fileCopies[f.key], 10) : null;
    if (c !== null && !(c >= 1 && c <= 500)) throw new HttpError(400, 'Počet kopií souboru musí být 1–500.');
    return {
      key: f.key, name: f.name, total_pages: f.pages, pages, range: String(ranges[f.key] || '').trim() || null,
      copies: c ?? (f.copies || null), colorPages: Array.isArray(f.color_pages) ? new Set(f.color_pages) : null,
    };
  });
  const extras = {};
  if (input.extras && typeof input.extras === 'object') {
    for (const [k, v] of Object.entries(input.extras)) {
      if (!Object.hasOwn(EXTRAS, k)) continue;
      const q = parseInt(v, 10);
      if (q > 0) { if (q > 5000) throw new HttpError(400, 'Neplatné množství doplňkové služby.'); extras[k] = q; }
    }
  }
  let deadline = null;
  if (input.deadline) {
    const d = new Date(input.deadline);
    if (Number.isNaN(d.getTime())) throw new HttpError(400, 'Neplatný termín odevzdání.');
    deadline = d.toISOString();
  }
  const speed = parseSpeed(input);
  const spec = {
    items,
    filePages: items.map(i => i.pages.length),
    pages: items.reduce((a, i) => a + i.pages.length, 0),
    copies,
    color: Object.hasOwn(COLORS, input.color) ? input.color : 'bw',
    sides: input.sides === 'duplex' ? 'duplex' : 'simplex',
    paper_size: PAPER_SIZES.includes(input.paper_size) ? input.paper_size : 'A4',
    paper_weight: PAPER_WEIGHTS.includes(Number(input.paper_weight)) ? Number(input.paper_weight) : 80,
    binding: Object.hasOwn(BINDINGS, input.binding) ? input.binding : 'none',
    speed, express: speed > 0,
    extras,
    bindPerFile: !!input.bind_per_file || items.some(i => i.copies),
    thesis: !!input.thesis && input.thesis !== 'false',
    deadline,
  };
  return spec;
}

/** Počet listů (bez kopií / s kopiemi) a jejich rozdělení na ČB a barevné. */
function sheetsBreakdown(spec) {
  let bw = 0, color = 0, perSet = 0;
  for (const it of spec.items) {
    const n = it.copies || spec.copies;
    let s = 0, c = 0;
    const isColor = p => spec.color === 'color' || (spec.color === 'auto' && (!it.colorPages || it.colorPages.has(p)));
    if (spec.sides === 'duplex') {
      for (let i = 0; i < it.pages.length; i += 2) { s++; if (isColor(it.pages[i]) || (i + 1 < it.pages.length && isColor(it.pages[i + 1]))) c++; }
    } else {
      for (const p of it.pages) { s++; if (isColor(p)) c++; }
    }
    if (spec.color === 'bw') c = 0;
    perSet += s;
    color += c * n; bw += (s - c) * n;
  }
  return { bw, color, total: bw + color, perSet };
}
const sheetsPerCopy = spec => sheetsBreakdown({ ...spec, items: spec.items.map(i => ({ ...i, copies: 1 })), copies: 1 }).total;
const bindingCount = spec => spec.bindPerFile ? spec.items.reduce((a, i) => a + (i.copies || spec.copies), 0) : spec.copies;

function commissionPctFor(printer) {
  return printer.commission_pct != null ? Number(printer.commission_pct) : Number(getSetting('commission_pct') || 10);
}
function commissionFor(printer, base) {
  const pct = commissionPctFor(printer);
  const min = Number(getSetting('commission_min') || 0);
  return { pct, amount: round2(Math.min(base, Math.max(base * pct / 100, base > 0 ? min : 0))) };
}

// ---------- akce a slevy ----------
function promoApplies(pr, ctx, amount) {
  const now = ctx.now || new Date();
  const p = toPrague(now);
  const day = p.toISOString().slice(0, 10);
  if (!pr.active) return false;
  if (pr.valid_from && day < pr.valid_from) return false;
  if (pr.valid_to && day > pr.valid_to) return false;
  if (pr.weekdays && !String(pr.weekdays).split(',').map(Number).includes(p.getUTCDay())) return false;
  if (pr.hour_from != null && pr.hour_to != null) { const h = p.getUTCHours(); if (h < pr.hour_from || h >= pr.hour_to) return false; }
  if (pr.min_total && amount < pr.min_total) return false;
  if (pr.max_uses != null && pr.used_count >= pr.max_uses) return false;
  if (pr.student_only && !(ctx.customer && ctx.customer.student_verified)) return false;
  if (pr.first_order_only && ctx.customer && ctx.customer.has_orders) return false;
  if (pr.code && String(pr.code).toUpperCase() !== String(ctx.coupon || '').trim().toUpperCase()) return false;
  return true;
}
const promoValue = (pr, amount) => round2(Math.min(amount, pr.kind === 'percent' ? amount * pr.value / 100 : pr.value));
/** Nejvýhodnější použitelná akce (nesčítají se); printerId = null → akce platformy. */
function bestPromo(printerId, ctx, amount) {
  const rows = printerId == null
    ? db.prepare('SELECT * FROM promotions WHERE printer_id IS NULL AND active = 1').all()
    : db.prepare('SELECT * FROM promotions WHERE printer_id = ? AND active = 1').all(printerId);
  let best = null;
  for (const pr of rows) {
    if (!promoApplies(pr, ctx, amount)) continue;
    const v = promoValue(pr, amount);
    if (v > 0 && (!best || v > best.discount)) best = { id: pr.id, name: pr.name, code: pr.code, discount: v };
  }
  return best;
}

/**
 * Stav zadaného slevového kódu: 'applied' (použit), 'not_better' (platný, ale výhodnější je jiná akce –
 * akce se nesčítají), 'invalid' (neexistuje, vypršel nebo nesplňuje podmínky).
 */
function couponStatus(printerId, ctx, q) {
  const code = String(ctx.coupon || '').trim().toUpperCase();
  if (!code) return null;
  if ([q.printer_promo, q.platform_promo].some(p => p && p.code && p.code.toUpperCase() === code)) return 'applied';
  const rows = db.prepare('SELECT * FROM promotions WHERE upper(code) = ? AND active = 1 AND (printer_id = ? OR printer_id IS NULL)').all(code, printerId);
  return rows.some(pr => promoApplies(pr, ctx, pr.printer_id == null ? q.base : q.subtotal)) ? 'not_better' : 'invalid';
}

function queueLoad(printerId) {
  return db.prepare(`SELECT COALESCE(SUM(sheets),0) s FROM orders WHERE printer_id = ? AND status IN ('paid','accepted')`).get(printerId).s;
}

/**
 * Spočítá cenu pro konkrétní tiskárnu; vrací null, pokud kombinaci nenabízí.
 * ctx: { now, customer: {id, student_verified, has_orders}, coupon, welcome (Kč), credit (Kč k čerpání) }
 */
function quote(printer, spec, ctx = {}) {
  if (!spec.pages) return null;
  const sh = sheetsBreakdown(spec);
  const priceOf = color => db.prepare(`SELECT price FROM price_items WHERE printer_id = ? AND paper_size = ? AND paper_weight = ? AND color = ? AND sides = ?`)
    .get(printer.id, spec.paper_size, spec.paper_weight, color, spec.sides);
  const bwItem = sh.bw > 0 ? priceOf('bw') : null;
  const colorItem = sh.color > 0 ? priceOf('color') : null;
  if ((sh.bw > 0 && !bwItem) || (sh.color > 0 && !colorItem)) return null;
  let bindingPrice = 0;
  if (spec.binding !== 'none') {
    const b = db.prepare('SELECT price FROM binding_items WHERE printer_id = ? AND type = ?').get(printer.id, spec.binding);
    if (!b) return null;
    bindingPrice = b.price;
  }
  let priceExtras = 0;
  const extrasDetail = [];
  for (const [type, qty] of Object.entries(spec.extras || {})) {
    const e = db.prepare('SELECT price FROM extra_items WHERE printer_id = ? AND type = ?').get(printer.id, type);
    if (!e) return null;
    priceExtras += e.price * qty;
    extrasDetail.push({ type, label: EXTRAS[type].label, qty, unit_price: e.price, price: round2(e.price * qty) });
  }
  if (spec.speed === 1 && !printer.express_enabled) return null;
  if (spec.speed === 2 && !printer.super_enabled) return null;
  // kapacita tiskárny: při naplnění se standardní termín posouvá o den, expres není k dispozici
  let capacityDelay = 0;
  if (printer.daily_capacity_sheets > 0 && queueLoad(printer.id) + sh.total > printer.daily_capacity_sheets) {
    if (spec.speed > 0) return null;
    capacityDelay = 24;
  }
  const price_print = round2(sh.bw * (bwItem ? bwItem.price : 0) + sh.color * (colorItem ? colorItem.price : 0));
  const price_binding = round2(bindingPrice * bindingCount(spec));
  const price_extras_r = round2(priceExtras);
  const work = price_print + price_binding + price_extras_r;
  const surchargePct = spec.speed === 2 ? printer.super_surcharge_pct : spec.speed === 1 ? printer.express_surcharge_pct : 0;
  const price_express = round2(work * surchargePct / 100);
  const before = round2(work + price_express);
  const price_min_fill = before < printer.min_order ? round2(printer.min_order - before) : 0;
  const subtotal = round2(before + price_min_fill);

  const pPromo = bestPromo(printer.id, ctx, subtotal);
  const discount_printer = pPromo ? pPromo.discount : 0;
  const base = round2(subtotal - discount_printer);
  const platPromo = bestPromo(null, ctx, base);
  let discount_platform = platPromo ? platPromo.discount : 0;
  const welcome = Math.max(0, Number(ctx.welcome) || 0);
  discount_platform += welcome;
  const cap = Math.max(0, round2(base - 1));             // zákazník vždy zaplatí alespoň 1 Kč
  discount_platform = round2(Math.min(discount_platform, cap));
  // rozdělení skutečně uplatněné slevy platformy (po omezení stropem) na akci a slevu za doporučení
  const platPromoApplied = platPromo ? round2(Math.min(platPromo.discount, discount_platform)) : 0;
  const welcomeApplied = round2(Math.max(0, discount_platform - platPromoApplied));
  let credit_used = 0;
  if (ctx.credit > 0) {
    const maxPct = Number(getSetting('credit_max_pct') || 50) / 100;
    credit_used = round2(Math.max(0, Math.min(ctx.credit, base * maxPct, cap - discount_platform)));
    discount_platform = round2(discount_platform + credit_used);
  }
  const total = round2(base - discount_platform);
  const comm = commissionFor(printer, base);
  const notes = [];
  const kc = v => `${Number(v).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kč`;
  if (pPromo) notes.push(`${pPromo.name} (−${kc(pPromo.discount)}, sleva tiskárny)`);
  if (platPromoApplied) notes.push(`${platPromo.name} (−${kc(platPromoApplied)}, sleva CMYK.cz)`);
  if (welcomeApplied) notes.push(`Sleva za doporučení (−${kc(welcomeApplied)})`);
  if (credit_used) notes.push(`Kredit CMYK.cz (−${kc(credit_used)})`);
  return {
    sheets: sh.total, bw_sheets: sh.bw, color_sheets: sh.color,
    unit_price: (colorItem || bwItem).price, bw_unit_price: bwItem ? bwItem.price : null, color_unit_price: colorItem ? colorItem.price : null,
    binding_unit_price: bindingPrice, binding_count: spec.binding !== 'none' ? bindingCount(spec) : 0,
    price_print, price_binding, price_extras: price_extras_r, extras: extrasDetail, price_express, express_pct: surchargePct, price_min_fill,
    subtotal, discount_printer, discount_platform, credit_used, welcome_used: welcomeApplied,
    printer_promo: pPromo, platform_promo: platPromo, discount_note: notes.join('; ') || null,
    base, total, commission_pct: comm.pct, commission_amount: comm.amount,
    hours: (spec.speed === 2 ? printer.super_hours : spec.speed === 1 ? printer.express_hours : printer.standard_hours) + capacityDelay,
    capacity_full: capacityDelay > 0,
  };
}

function closuresFor(printerId, locationId) {
  return db.prepare('SELECT date_from, date_to FROM closures WHERE printer_id = ? AND (location_id IS NULL OR location_id = ?)').all(printerId, locationId);
}

function activeBoosts(printerId, now = new Date()) {
  const iso = now.toISOString();
  return db.prepare(`SELECT plan, city, ends_at FROM boosts WHERE printer_id = ? AND status = 'active' AND starts_at <= ? AND ends_at > ?`).all(printerId, iso, iso);
}
function ratingOf(printerId) {
  const r = db.prepare(`SELECT COUNT(*) c, AVG(stars) a FROM reviews WHERE printer_id = ? AND status = 'published'`).get(printerId);
  return { count: r.c, avg: r.c ? round2(r.a) : null };
}

/** Nabídky všech aktivních tiskáren (po provozovnách) pro danou specifikaci a polohu zákazníka. */
function offers(spec, { lat, lng } = {}, now = new Date(), ctx = {}) {
  const printers = db.prepare(`SELECT * FROM printers WHERE status = 'active' AND paused = 0`).all();
  const favs = ctx.customer ? new Set(db.prepare('SELECT printer_id FROM favorites WHERE customer_id = ?').all(ctx.customer.id).map(r => r.printer_id)) : new Set();
  const result = [];
  for (const p of printers) {
    const q = quote(p, spec, { ...ctx, now, credit: 0 });
    if (!q) continue;
    const boosts = activeBoosts(p.id, now);
    const rating = ratingOf(p.id);
    const locs = db.prepare('SELECT * FROM locations WHERE printer_id = ? AND active = 1 AND lat IS NOT NULL').all(p.id);
    for (const l of locs) {
      const closed = closuresFor(p.id, l.id);
      const raw = new Date(now.getTime() + q.hours * 3600 * 1000);
      const ready = snapToOpening(l.hours_json, raw, closed);
      const distance = (lat != null && lng != null) ? round2(haversineKm(+lat, +lng, l.lat, l.lng)) : null;
      const cityKey = s => String(s || '').toLocaleLowerCase('cs');
      result.push({
        printer_id: p.id, printer_name: p.brand || p.name, location_id: l.id, location_name: l.name,
        address: `${l.street}, ${l.city}`, city: l.city, lat: l.lat, lng: l.lng,
        distance_km: distance, open_now: isOpenAt(l.hours_json, now, closed),
        hours: parseHours(l.hours_json),
        ready_at: ready ? ready.toISOString() : null,
        meets_deadline: spec.deadline ? !!(ready && ready.toISOString() <= spec.deadline) : null,
        promoted: boosts.some(b => b.plan === 'top' && cityKey(b.city) === cityKey(l.city)),
        highlighted: boosts.some(b => b.plan === 'highlight'),
        verified: !!p.verified, rating_avg: rating.avg, rating_count: rating.count, favorite: favs.has(p.id),
        auto_accept: !!p.auto_accept,
        ...q,
      });
    }
  }
  return result;
}

module.exports = {
  normalizeSpec, parseRange, quote, offers, commissionPctFor, commissionFor, sheetsPerCopy, sheetsBreakdown, bindingCount,
  bestPromo, promoApplies, couponStatus, closuresFor, activeBoosts, ratingOf, queueLoad,
  PAPER_SIZES, PAPER_WEIGHTS, BINDINGS, COLORS, SIDES, SPEEDS, EXTRAS,
};
