'use strict';
// Plánované úlohy: připomínky vyzvednutí, rušení nezaplacených objednávek, mazání souborů po době uchování.
const fs = require('node:fs');
const { db, getSetting } = require('./db');
const orders = require('./orders');
const { audit } = require('./audit');

const SYSTEM = { type: 'system', label: 'plánovač' };

function run(now = new Date()) {
  const out = { reminders: 0, auto_cancelled: 0, files_deleted: 0, uploads_deleted: 0 };
  const hours = String(getSetting('reminder_hours') || '24,72').split(',').map(Number).filter(n => n > 0).sort((a, b) => a - b);
  // 1) připomínky vyzvednutí
  for (const o of db.prepare(`SELECT * FROM orders WHERE status = 'ready' AND ready_at IS NOT NULL`).all()) {
    const next = hours[o.reminders_sent];
    if (next == null) continue;
    if (now.getTime() - new Date(o.ready_at).getTime() >= next * 3600e3) {
      db.prepare(`UPDATE orders SET reminders_sent = reminders_sent + 1, last_reminder_at = ? WHERE id = ?`).run(now.toISOString(), o.id);
      orders.notify(orders.getOrder(o.id), 'reminder');
      audit(null, 'order.pickup_reminder', 'order', o.code, { n: o.reminders_sent + 1 }, SYSTEM);
      out.reminders++;
    }
  }
  // 2) nezaplacené objednávky
  const pch = Number(getSetting('pending_cancel_hours') || 0);
  if (pch > 0) {
    const limit = new Date(now.getTime() - pch * 3600e3).toISOString().replace('T', ' ').slice(0, 19);
    for (const o of db.prepare(`SELECT * FROM orders WHERE status = 'pending_payment' AND created_at < ?`).all(limit)) {
      orders.setStatus(null, o, 'cancelled', { reason: `Objednávka nebyla zaplacena do ${pch} hodin`, actor: SYSTEM });
      out.auto_cancelled++;
    }
  }
  // 3) mazání souborů po době uchování (GDPR – minimalizace)
  const days = Number(getSetting('retention_days') || 0);
  if (days > 0) {
    const limit = new Date(now.getTime() - days * 864e5).toISOString();
    const rows = db.prepare(`SELECT f.* FROM files f JOIN orders o ON o.id = f.order_id
      WHERE f.deleted_at IS NULL AND o.status IN ('picked_up','cancelled') AND COALESCE(o.picked_up_at, o.cancelled_at, o.updated_at) < ?
      AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.order_id = o.id AND d.status = 'open')`).all(limit);
    for (const f of rows) { removeFile(f, now); out.files_deleted++; }
  }
  // nahrané, ale neobjednané soubory po 48 hodinách (kromě rozpracovaných skupin)
  const upLimit = new Date(now.getTime() - 48 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);
  for (const f of db.prepare(`SELECT f.* FROM files f LEFT JOIN groups g ON g.id = f.group_id
      WHERE f.order_id IS NULL AND f.deleted_at IS NULL AND f.created_at < ? AND (f.group_id IS NULL OR g.status <> 'open')`).all(upLimit)) {
    removeFile(f, now); out.uploads_deleted++;
  }
  if (out.reminders || out.auto_cancelled || out.files_deleted || out.uploads_deleted) audit(null, 'system.maintenance', null, null, out, SYSTEM);
  return out;
}

function removeFile(f, now) {
  // stejný fyzický soubor může sdílet více záznamů (opakovaná objednávka) – mažeme až poslední
  const others = db.prepare(`SELECT COUNT(*) c FROM files WHERE id <> ? AND deleted_at IS NULL AND (stored_path = ? OR pdf_path = ?)`).get(f.id, f.stored_path, f.pdf_path).c;
  if (!others) for (const p of new Set([f.stored_path, f.pdf_path])) if (p) fs.rmSync(p, { force: true });
  db.prepare('UPDATE files SET deleted_at = ? WHERE id = ?').run(now.toISOString(), f.id);
}

let timer = null;
function start() {
  if (timer) return;
  timer = setInterval(() => { try { run(); } catch (e) { console.error('[plánovač]', e); } }, 10 * 60e3);
  timer.unref();
  setTimeout(() => { try { run(); } catch (e) { console.error('[plánovač]', e); } }, 5000).unref();
}

module.exports = { run, start };
