'use strict';
// Stavový automat objednávky a notifikace.
const { db } = require('./db');
const { audit } = require('./audit');
const { sendMail, sendSms, orderLink, BASE_URL } = require('./mail');
const { HttpError, round2 } = require('./util');
const { COLORS, SIDES, BINDINGS, SPEEDS, EXTRAS } = require('./pricing');
const ledger = require('./ledger');
const customers = require('./customers');

const STATUS_LABELS = {
  pending_payment: 'Čeká na platbu',
  paid: 'Zaplaceno – čeká na přijetí tiskárnou',
  accepted: 'Přijato – tiskne se',
  done: 'Vytištěno',
  ready: 'Připraveno k vyzvednutí',
  picked_up: 'Vyzvednuto',
  cancelled: 'Zrušeno',
};

// povolené přechody pro tiskárnu
const PRINTER_TRANSITIONS = {
  confirm_payment: { from: ['pending_payment'], to: 'paid' },   // ruční potvrzení přijaté QR platby
  accept: { from: ['paid'], to: 'accepted' },
  done: { from: ['accepted'], to: 'done' },
  ready: { from: ['accepted', 'done'], to: 'ready' },
  picked_up: { from: ['ready'], to: 'picked_up' },
  cancel: { from: ['pending_payment', 'paid', 'accepted'], to: 'cancelled' },
};

const TS_FIELD = { paid: 'paid_at', accepted: 'accepted_at', done: 'done_at', ready: 'ready_at', picked_up: 'picked_up_at', cancelled: 'cancelled_at' };

function getOrder(id) { return db.prepare('SELECT * FROM orders WHERE id = ?').get(id); }

function orderSummary(o) {
  let extras = '';
  try { extras = (JSON.parse(o.extras_json || '[]') || []).map(e => `, ${EXTRAS[e.type] ? EXTRAS[e.type].label : e.type} ${e.qty}×`).join(''); } catch { /* */ }
  const copies = o.bind_per_file ? 'kopie dle souborů' : `${o.copies} ks`;
  const color = o.color === 'auto' ? `barevně jen barevné listy (${o.color_sheets} barevných / ${o.bw_sheets} ČB listů)` : COLORS[o.color];
  return `${o.pages} str. × ${copies}, ${o.paper_size} ${o.paper_weight} g/m², ${color}, ${SIDES[o.sides]}, ${BINDINGS[o.binding] || o.binding}${extras}${o.express ? ', ' + SPEEDS[o.express].toUpperCase() : ''}${o.thesis ? ', ZÁVĚREČNÁ PRÁCE' : ''}`;
}

function printerAndLocation(o) {
  const p = db.prepare('SELECT * FROM printers WHERE id = ?').get(o.printer_id);
  const l = o.location_id ? db.prepare('SELECT * FROM locations WHERE id = ?').get(o.location_id) : null;
  return { p, l };
}

/** Provede změnu stavu, zapíše časové razítko, audit a pošle notifikace. */
function setStatus(req, order, to, { reason, actor } = {}) {
  const now = new Date().toISOString();
  const fields = ['status = ?', 'updated_at = ?'];
  const vals = [to, now];
  if (TS_FIELD[to]) { fields.push(`${TS_FIELD[to]} = ?`); vals.push(now); }
  if (to === 'paid') { fields.push(`payment_status = 'paid'`); }
  if (to === 'cancelled') {
    fields.push('cancel_reason = ?'); vals.push(reason || null);
    if (order.payment_status === 'paid') fields.push(`payment_status = 'refunded'`);
  }
  db.prepare(`UPDATE orders SET ${fields.join(', ')} WHERE id = ?`).run(...vals, order.id);
  audit(req, 'order.status', 'order', order.code, { from: order.status, to, reason: reason || undefined }, actor);
  let fresh = getOrder(order.id);
  if (to === 'paid') {
    ledger.onPaid(fresh);
    fresh = getOrder(order.id);
    if (fresh.withheld_amount > 0) audit(req, 'ledger.split_withheld', 'order', fresh.code, { withheld: fresh.withheld_amount, payout: fresh.payout_amount }, { type: 'system', label: 'platební brána (demo)' });
  }
  if (to === 'cancelled') {
    if (order.payment_status === 'paid') ledger.onRefund(fresh);
    customers.onCancelled(fresh);
    fresh = getOrder(order.id);
  }
  if (to === 'picked_up') customers.onPickedUp(fresh);
  notify(fresh, to, reason);
  // automatické přijetí zaplacené objednávky (nastavení tiskárny)
  if (to === 'paid' && order.status === 'pending_payment') {
    const p = db.prepare('SELECT auto_accept FROM printers WHERE id = ?').get(fresh.printer_id);
    if (p && p.auto_accept) fresh = setStatus(req, fresh, 'accepted', { actor: { type: 'system', label: 'automatické přijetí' } });
  }
  return fresh;
}

function notify(o, event, reason) {
  const { p, l } = printerAndLocation(o);
  const place = l ? `${l.name}, ${l.street}, ${l.city}` : (p.brand || p.name);
  const link = orderLink(o);
  const sum = orderSummary(o);
  const total = `${o.total.toFixed(2).replace('.', ',')} Kč`;
  const printerMail = (l && l.email) || p.email;
  switch (event) {
    case 'created':
      sendMail({ to: o.contact_email, orderId: o.id, subject: `Objednávka ${o.code} přijata – čeká na platbu`,
        body: `Dobrý den,\n\nevidujeme Vaši objednávku tisku č. ${o.code} (${sum}) v tiskárně ${place}.\nCena: ${total}.\n\nStav a platbu najdete zde: ${link}\n\nCMYK.cz` });
      break;
    case 'paid':
      sendMail({ to: o.contact_email, orderId: o.id, subject: `Objednávka ${o.code} zaplacena`,
        body: `Platba ${total} byla přijata. Tiskárna ${place} nyní objednávku zpracuje.\nO vyhotovení Vás budeme informovat e-mailem.\n\nSledování objednávky: ${link}` });
      sendMail({ to: printerMail, orderId: o.id, printerId: p.id, subject: `Nová objednávka ${o.code} (${total})`,
        body: `Máte novou zaplacenou objednávku ${o.code}: ${sum}.\nVyzvednutí: ${place}.\n${o.payment_method === 'card'
          ? `Platba kartou ${total}: platební brána strhla ${o.withheld_amount.toFixed(2).replace('.', ',')} Kč (provize a případný starší dluh), na Váš účet bude poukázáno ${(o.payout_amount ?? o.total).toFixed(2).replace('.', ',')} Kč.`
          : `Platba převodem ${total} byla připsána přímo na Váš účet; provize ${o.commission_amount.toFixed(2).replace('.', ',')} Kč se zapsala na Vaše konto CMYK.cz.`}\nPotvrďte přijetí v administraci: ${BASE_URL}/tiskar/` });
      break;
    case 'accepted':
      sendMail({ to: o.contact_email, orderId: o.id, subject: `Objednávka ${o.code} přijata tiskárnou`,
        body: `Tiskárna ${place} potvrdila přijetí objednávky ${o.code} a připravuje tisk.\n\n${link}` });
      break;
    case 'ready':
      sendMail({ to: o.contact_email, orderId: o.id, subject: `Objednávka ${o.code} je připravena k vyzvednutí`,
        body: `Dobrý den,\n\nVaše objednávka ${o.code} je připravena k vyzvednutí.\nMísto: ${place}\nPři vyzvednutí uveďte kód objednávky: ${o.code}\n\n${link}\n\nCMYK.cz` });
      if (o.sms_notify) sendSms({ to: o.contact_phone, orderId: o.id, body: `CMYK.cz: objednavka ${o.code} je pripravena k vyzvednuti – ${place.normalize('NFD').replace(/[\u0300-\u036f]/g, '')}.` });
      break;
    case 'reminder':
      sendMail({ to: o.contact_email, orderId: o.id, subject: `Připomínka: objednávka ${o.code} čeká na vyzvednutí`,
        body: `Dobrý den,\n\nVaše objednávka ${o.code} stále čeká na vyzvednutí.\nMísto: ${place}\nKód pro vyzvednutí: ${o.code}\n\n${link}\n\nCMYK.cz` });
      if (o.sms_notify) sendSms({ to: o.contact_phone, orderId: o.id, body: `CMYK.cz: objednavka ${o.code} stale ceka na vyzvednuti.` });
      break;
    case 'picked_up':
      sendMail({ to: o.contact_email, orderId: o.id, subject: `Objednávka ${o.code} vyzvednuta`,
        body: `Děkujeme, objednávka ${o.code} byla vydána. Daňový doklad Vám vystaví tiskárna ${p.name}.` });
      break;
    case 'cancelled':
      sendMail({ to: o.contact_email, orderId: o.id, subject: `Objednávka ${o.code} zrušena`,
        body: `Objednávka ${o.code} byla zrušena.${reason ? ' Důvod: ' + reason : ''}${o.payment_status === 'refunded' ? '\nPřijatá platba bude vrácena na Váš účet / kartu.' : ''}\n\n${link}` });
      sendMail({ to: printerMail, orderId: o.id, printerId: p.id, subject: `Objednávka ${o.code} zrušena`,
        body: `Objednávka ${o.code} byla zrušena.${reason ? ' Důvod: ' + reason : ''}` });
      break;
  }
}

function addMessage(req, order, sender, body, actor) {
  body = String(body || '').trim().slice(0, 2000);
  if (!body) throw new HttpError(400, 'Zpráva je prázdná.');
  db.prepare('INSERT INTO order_messages(order_id, sender, body) VALUES (?, ?, ?)').run(order.id, sender, body);
  audit(req, 'order.message', 'order', order.code, { sender, length: body.length }, actor);
  const { p, l } = printerAndLocation(order);
  if (sender === 'admin') {
    sendMail({ to: order.contact_email, orderId: order.id, subject: `Zpráva k objednávce ${order.code}`,
      body: `Podpora CMYK.cz Vám k objednávce ${order.code} píše:\n\n"${body}"\n\nOdpovědět můžete zde: ${orderLink(order)}` });
  } else if (sender === 'printer') {
    sendMail({ to: order.contact_email, orderId: order.id, subject: `Dotaz k objednávce ${order.code}`,
      body: `Tiskárna ${p.brand || p.name} má k Vaší objednávce ${order.code} dotaz:\n\n"${body}"\n\nOdpovědět můžete zde: ${orderLink(order)}` });
  } else {
    sendMail({ to: (l && l.email) || p.email, orderId: order.id, printerId: p.id, subject: `Odpověď zákazníka k objednávce ${order.code}`,
      body: `Zákazník odpověděl k objednávce ${order.code}:\n\n"${body}"\n\n${BASE_URL}/tiskar/` });
  }
}

function publicOrder(o) {
  const { p, l } = printerAndLocation(o);
  const files = db.prepare('SELECT id, original_name, pages, page_range, pages_selected, copies, participant, color_count, deleted_at FROM files WHERE order_id = ?').all(o.id);
  const messages = db.prepare('SELECT sender, body, created_at FROM order_messages WHERE order_id = ? ORDER BY id').all(o.id);
  const review = db.prepare('SELECT stars, comment, reply, status, created_at FROM reviews WHERE order_id = ?').get(o.id) || null;
  const dispute = db.prepare('SELECT id, status, reason, resolution, refund_amount, created_at, resolved_at FROM disputes WHERE order_id = ? ORDER BY id DESC').get(o.id) || null;
  let extras = []; try { extras = JSON.parse(o.extras_json || '[]') || []; } catch { /* */ }
  return {
    ...o, extras, review, dispute, speed_label: SPEEDS[o.express] || '',
    status_label: STATUS_LABELS[o.status],
    summary: orderSummary(o),
    printer: { id: p.id, name: p.brand || p.name, legal_name: p.name, ico: p.ico, email: p.email, phone: p.phone, iban: p.iban, bank_account: p.bank_account },
    location: l ? { id: l.id, name: l.name, street: l.street, city: l.city, zip: l.zip, lat: l.lat, lng: l.lng, phone: l.phone, hours_json: l.hours_json } : null,
    files, messages,
  };
}

module.exports = { STATUS_LABELS, PRINTER_TRANSITIONS, setStatus, notify, addMessage, getOrder, publicOrder, orderSummary, round2 };
