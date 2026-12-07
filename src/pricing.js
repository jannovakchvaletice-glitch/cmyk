'use strict';
// Výpočet ceny a nabídek tiskáren.
const { db, getSetting } = require('./db');
const { round2, haversineKm, snapToOpening, isOpenAt, parseHours } = require('./util');

const PAPER_SIZES = ['A4', 'A3'];
const PAPER_WEIGHTS = [80, 100, 120, 160, 200, 250];
const BINDINGS = { none: 'Bez vazby', ring: 'Kroužková vazba' };
const COLORS = { bw: 'Černobíle', color: 'Barevně' };
const SIDES = { simplex: 'Jednostranně', duplex: 'Oboustranně' };

/** Normalizuje a ověří specifikaci tisku od zákazníka. */
function normalizeSpec(input) {
  const filePages = (Array.isArray(input.filePages) ? input.filePages : [])
    .map(n => parseInt(n, 10)).filter(n => n > 0 && n < 5000);
  const spec = {
    filePages,
    pages: filePages.reduce((a, b) => a + b, 0),
    copies: Math.min(Math.max(parseInt(input.copies, 10) || 1, 1), 500),
    color: input.color === 'color' ? 'color' : 'bw',
    sides: input.sides === 'duplex' ? 'duplex' : 'simplex',
    paper_size: PAPER_SIZES.includes(input.paper_size) ? input.paper_size : 'A4',
    paper_weight: PAPER_WEIGHTS.includes(Number(input.paper_weight)) ? Number(input.paper_weight) : 80,
    binding: BINDINGS[input.binding] ? input.binding : 'none',
    express: !!input.express && input.express !== 'false' && input.express !== '0',
  };
  return spec;
}

function sheetsPerCopy(spec) {
  // každý soubor se tiskne samostatně – u oboustranného tisku se zaokrouhluje na celé listy po souborech
  return spec.sides === 'duplex'
    ? spec.filePages.reduce((s, p) => s + Math.ceil(p / 2), 0)
    : spec.pages;
}

function commissionPctFor(printer) {
  return printer.commission_pct != null ? Number(printer.commission_pct) : Number(getSetting('commission_pct') || 5);
}

/** Spočítá cenu pro konkrétní tiskárnu; vrací null, pokud kombinaci nenabízí. */
function quote(printer, spec) {
  if (!spec.pages) return null;
  const item = db.prepare(`SELECT price FROM price_items WHERE printer_id = ? AND paper_size = ? AND paper_weight = ? AND color = ? AND sides = ?`)
    .get(printer.id, spec.paper_size, spec.paper_weight, spec.color, spec.sides);
  if (!item) return null;
  let bindingPrice = 0;
  if (spec.binding !== 'none') {
    const b = db.prepare('SELECT price FROM binding_items WHERE printer_id = ? AND type = ?').get(printer.id, spec.binding);
    if (!b) return null;
    bindingPrice = b.price;
  }
  if (spec.express && !printer.express_enabled) return null;
  const sheets = sheetsPerCopy(spec) * spec.copies;
  const price_print = round2(sheets * item.price);
  const price_binding = round2(bindingPrice * spec.copies);
  const subtotal = price_print + price_binding;
  const price_express = spec.express ? round2(subtotal * printer.express_surcharge_pct / 100) : 0;
  const before = round2(subtotal + price_express);
  const price_min_fill = before < printer.min_order ? round2(printer.min_order - before) : 0;
  const total = round2(before + price_min_fill);
  return {
    sheets, unit_price: item.price, binding_unit_price: bindingPrice,
    price_print, price_binding, price_express, price_min_fill, total,
    hours: spec.express ? printer.express_hours : printer.standard_hours,
  };
}

/** Nabídky všech aktivních tiskáren (po provozovnách) pro danou specifikaci a polohu zákazníka. */
function offers(spec, { lat, lng } = {}, now = new Date()) {
  const printers = db.prepare(`SELECT * FROM printers WHERE status = 'active'`).all();
  const result = [];
  for (const p of printers) {
    const q = quote(p, spec);
    if (!q) continue;
    const locs = db.prepare('SELECT * FROM locations WHERE printer_id = ? AND active = 1 AND lat IS NOT NULL').all(p.id);
    for (const l of locs) {
      const raw = new Date(now.getTime() + q.hours * 3600 * 1000);
      const ready = snapToOpening(l.hours_json, raw);
      const distance = (lat != null && lng != null) ? round2(haversineKm(+lat, +lng, l.lat, l.lng)) : null;
      result.push({
        printer_id: p.id, printer_name: p.brand || p.name, location_id: l.id, location_name: l.name,
        address: `${l.street}, ${l.city}`, city: l.city, lat: l.lat, lng: l.lng,
        distance_km: distance, open_now: isOpenAt(l.hours_json, now),
        hours: parseHours(l.hours_json),
        ready_at: ready ? ready.toISOString() : null,
        ...q,
      });
    }
  }
  return result;
}

module.exports = { normalizeSpec, quote, offers, commissionPctFor, sheetsPerCopy, PAPER_SIZES, PAPER_WEIGHTS, BINDINGS, COLORS, SIDES };
