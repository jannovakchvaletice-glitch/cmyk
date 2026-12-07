'use strict';
const { db } = require('./db');
const { token, HttpError } = require('./util');

const COOKIE = 'cmyk_sid';
const TTL_DAYS = 14;

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function createSession(res, userId) {
  const t = token(32);
  const exp = new Date(Date.now() + TTL_DAYS * 864e5);
  db.prepare('INSERT INTO sessions(token, user_id, expires_at) VALUES (?, ?, ?)').run(t, userId, exp.toISOString());
  const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TTL_DAYS * 86400}${secure}`);
}

function destroySession(req, res) {
  const t = parseCookies(req.headers.cookie)[COOKIE];
  if (t) db.prepare('DELETE FROM sessions WHERE token = ?').run(t);
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function loadUser(req, _res, next) {
  const t = parseCookies(req.headers.cookie)[COOKIE];
  if (t) {
    const row = db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
                            WHERE s.token = ? AND s.expires_at > ? AND u.active = 1`).get(t, new Date().toISOString());
    if (row) { delete row.password_hash; req.user = row; }
  }
  next();
}

const requireRole = (...roles) => (req, _res, next) => {
  if (!req.user) return next(new HttpError(401, 'Nejste přihlášen(a).'));
  if (!roles.includes(req.user.role)) return next(new HttpError(403, 'K této akci nemáte oprávnění.'));
  if (req.user.role === 'printer' && !req.user.printer_id) return next(new HttpError(403, 'Účet není spojen s tiskárnou.'));
  next();
};

module.exports = { loadUser, requireRole, createSession, destroySession };
