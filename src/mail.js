'use strict';
// Odesílání e-mailů. V demo verzi se zprávy ukládají do tabulky "outbox"
// (viditelné v administraci) a vypisují do konzole. V produkci zde napojit SMTP / transakční službu.
const { db } = require('./db');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';

function sendMail({ to, subject, body, orderId = null, printerId = null }) {
  if (!to) return;
  db.prepare('INSERT INTO outbox(to_email, subject, body, order_id, printer_id) VALUES (?, ?, ?, ?, ?)')
    .run(to, subject, body, orderId, printerId);
  if (process.env.MAIL_LOG !== '0') console.log(`[mail] -> ${to}: ${subject}`);
}

/** SMS (demo): ukládá se do stejné fronty s kanálem „sms“. V produkci napojit SMS bránu. */
function sendSms({ to, body, orderId = null, printerId = null }) {
  if (!to) return;
  db.prepare(`INSERT INTO outbox(to_email, subject, body, order_id, printer_id, channel) VALUES (?, 'SMS', ?, ?, ?, 'sms')`)
    .run(to, body.slice(0, 320), orderId, printerId);
  if (process.env.MAIL_LOG !== '0') console.log(`[sms] -> ${to}: ${body.slice(0, 60)}`);
}

function orderLink(order) {
  return `${BASE_URL}/objednavka.html?kod=${order.code}&t=${order.access_token}`;
}

module.exports = { sendMail, sendSms, orderLink, BASE_URL };
