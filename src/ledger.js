'use strict';
// Konto tiskárny a vypořádání provize.
//
// Princip (viz docs/vyuctovani-provize.md):
//  * Každá zaplacená objednávka zapíše do konta tiskárny provizi jako dluh (−) a případnou slevu hrazenou
//    platformou jako pohledávku tiskárny (+).
//  * Platba kartou probíhá přes platební bránu s rozdělením platby: brána z platby zákazníka rovnou strhne
//    vše, co tiskárna platformě dluží (provize této objednávky + starší dluh, nejvýše celou platbu),
//    zbytek pošle tiskárně. Strženou částku zapíšeme jako úhradu (+).
//  * U QR platby jdou peníze celé tiskárně; provize zůstává na kontě jako dluh a započte se
//    s nejbližší platbou kartou, s předplaceným kreditem, nebo se jednou měsíčně vyúčtuje
//    (jen pokud přesáhne nastavený práh – drobné částky se převádějí do dalšího měsíce).
const { db, getSetting } = require('./db');
const { round2, HttpError } = require('./util');

const LEDGER_TYPES = {
  commission: 'Provize z objednávky',
  commission_reversal: 'Vrácení provize (storno/reklamace)',
  platform_discount: 'Sleva hrazená CMYK.cz',
  platform_discount_reversal: 'Storno slevy hrazené CMYK.cz',
  split_withheld: 'Strženo platební bránou z platby kartou',
  split_refund: 'Vrácení strženého zákazníkovi (storno platby kartou)',
  topup: 'Předplacení kreditu',
  boost: 'Propagace',
  boost_refund: 'Vrácení za propagaci',
  settlement_payment: 'Úhrada vyúčtování',
  payout: 'Výplata přeplatku tiskárně',
  adjustment: 'Ruční úprava',
};

function balance(printerId) {
  return round2(db.prepare('SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE printer_id = ?').get(printerId).s);
}

function post(printerId, type, amount, { orderId = null, ref = null, note = null } = {}) {
  if (!LEDGER_TYPES[type]) throw new Error('Neznámý typ pohybu: ' + type);
  amount = round2(amount);
  if (!amount) return null;
  const r = db.prepare('INSERT INTO ledger(printer_id, type, amount, order_id, ref, note) VALUES (?, ?, ?, ?, ?, ?)')
    .run(printerId, type, amount, orderId, ref, note);
  return Number(r.lastInsertRowid);
}

/** Volá se při přechodu objednávky do stavu „zaplaceno“ (jen jednou). */
function onPaid(order) {
  if (order.ledger_posted) return;
  post(order.printer_id, 'commission', -order.commission_amount, { orderId: order.id, ref: order.code });
  if (order.discount_platform > 0) post(order.printer_id, 'platform_discount', order.discount_platform, { orderId: order.id, ref: order.code });
  let withheld = 0;
  if (order.payment_method === 'card') {
    const owed = -balance(order.printer_id);
    withheld = round2(Math.max(0, Math.min(owed, order.total)));
    if (withheld > 0) post(order.printer_id, 'split_withheld', withheld, { orderId: order.id, ref: order.code });
  }
  db.prepare('UPDATE orders SET ledger_posted = 1, withheld_amount = ?, payout_amount = ? WHERE id = ?')
    .run(withheld, round2(order.total - withheld), order.id);
}

/** Storno zaplacené objednávky – vrácení celé platby zákazníkovi. */
function onRefund(order) {
  if (!order.ledger_posted) return;
  const remaining = round2(order.commission_amount - reversedCommission(order.id));
  if (remaining > 0) post(order.printer_id, 'commission_reversal', remaining, { orderId: order.id, ref: order.code });
  if (order.discount_platform > 0) post(order.printer_id, 'platform_discount_reversal', -order.discount_platform, { orderId: order.id, ref: order.code });
  if (order.payment_method === 'card' && order.withheld_amount > 0) post(order.printer_id, 'split_refund', -order.withheld_amount, { orderId: order.id, ref: order.code });
  db.prepare('UPDATE orders SET ledger_posted = 0 WHERE id = ?').run(order.id);
}
function reversedCommission(orderId) {
  return db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE order_id = ? AND type = 'commission_reversal'`).get(orderId).s;
}

/** Částečné vrácení peněz zákazníkovi při uznané reklamaci – provize se poměrně snižuje. */
function onPartialRefund(order, refund) {
  if (!order.ledger_posted || !(refund > 0)) return 0;
  const base = order.total + order.discount_platform;
  const back = round2(Math.min(order.commission_amount - reversedCommission(order.id), order.commission_amount * Math.min(1, refund / base)));
  if (back > 0) post(order.printer_id, 'commission_reversal', back, { orderId: order.id, ref: order.code, note: 'reklamace' });
  return back;
}

/** Ověří, že si tiskárna může dovolit platbu z konta (např. propagaci) v rámci úvěrového limitu. */
function assertCanSpend(printerId, amount) {
  const limit = Number(getSetting('credit_limit') || 0);
  const after = balance(printerId) - amount;
  if (after < -limit) throw new HttpError(402, `Na kontě není dostatek prostředků (zůstatek ${balance(printerId).toFixed(2)} Kč, limit dluhu ${limit} Kč). Předplaťte si kredit.`);
}

function platformAccount() {
  return { iban: getSetting('platform_iban') || '', account: getSetting('platform_account') || '' };
}
const topupVs = printerId => '9' + String(printerId).padStart(9, '0');

module.exports = { LEDGER_TYPES, balance, post, onPaid, onRefund, onPartialRefund, assertCanSpend, platformAccount, topupVs };
