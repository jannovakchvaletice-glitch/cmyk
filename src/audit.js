'use strict';
const { db } = require('./db');

/**
 * Zapíše záznam do auditního logu.
 * actor: { type, id, label } – pokud chybí, odvodí se z req.user.
 */
function audit(req, action, entity, entityId, details, actor) {
  const u = req && req.user;
  const a = actor || (u
    ? { type: u.role, id: u.id, label: u.email }
    : { type: 'customer', id: null, label: null });
  db.prepare(`INSERT INTO audit_log(actor_type, actor_id, actor_label, action, entity, entity_id, details, ip)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    a.type, a.id ?? null, a.label ?? null, action, entity ?? null,
    entityId == null ? null : String(entityId),
    details == null ? null : JSON.stringify(details),
    req ? (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || null) : null,
  );
}

module.exports = { audit };
