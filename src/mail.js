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

function orderLink(order) {
  return `${BASE_URL}/objednavka.html?kod=${order.code}&t=${order.access_token}`;
}

module.exports = { sendMail, orderLink, BASE_URL };
