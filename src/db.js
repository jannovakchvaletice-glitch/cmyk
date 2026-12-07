'use strict';
// Databázová vrstva – SQLite (vestavěný modul node:sqlite, Node >= 22.5).
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'cmyk.sqlite');

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS printers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ico TEXT,
  dic TEXT,
  name TEXT NOT NULL,              -- obchodní firma dle ARES
  brand TEXT,                      -- obchodní název pro zákazníky
  legal_address TEXT,
  email TEXT,
  phone TEXT,
  web TEXT,
  description TEXT,
  bank_account TEXT,               -- tuzemský formát 123456789/0800
  iban TEXT,
  status TEXT NOT NULL DEFAULT 'draft',   -- draft | active | suspended
  standard_hours INTEGER NOT NULL DEFAULT 24,
  express_hours INTEGER NOT NULL DEFAULT 2,
  express_enabled INTEGER NOT NULL DEFAULT 1,
  express_surcharge_pct REAL NOT NULL DEFAULT 50,
  min_order REAL NOT NULL DEFAULT 0,
  commission_pct REAL,             -- individuální provize; NULL = výchozí z nastavení
  ares_verified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  name TEXT,
  role TEXT NOT NULL,              -- admin | printer
  printer_id INTEGER REFERENCES printers(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id INTEGER NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  street TEXT NOT NULL,
  city TEXT NOT NULL,
  zip TEXT,
  lat REAL,
  lng REAL,
  phone TEXT,
  email TEXT,
  hours_json TEXT NOT NULL DEFAULT '{}',  -- {"1":"08:00-18:00",...,"0":""}  (0 = neděle)
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS price_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id INTEGER NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  paper_size TEXT NOT NULL,        -- A4 | A3
  paper_weight INTEGER NOT NULL,   -- g/m2
  color TEXT NOT NULL,             -- bw | color
  sides TEXT NOT NULL,             -- simplex | duplex
  price REAL NOT NULL,             -- Kč za list (arch)
  UNIQUE (printer_id, paper_size, paper_weight, color, sides)
);

CREATE TABLE IF NOT EXISTS binding_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id INTEGER NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  type TEXT NOT NULL,              -- ring
  price REAL NOT NULL,             -- Kč za 1 vazbu (1 výtisk)
  UNIQUE (printer_id, type)
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT,
  name TEXT,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number TEXT NOT NULL UNIQUE,
  printer_id INTEGER NOT NULL REFERENCES printers(id),
  period TEXT NOT NULL,            -- YYYY-MM
  orders_count INTEGER NOT NULL,
  base_amount REAL NOT NULL,       -- obrat objednávek
  commission_amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued', -- issued | paid | cancelled
  issued_at TEXT NOT NULL DEFAULT (datetime('now')),
  due_at TEXT,
  paid_at TEXT
);
-- stornovaná faktura nebrání vystavení nové za stejné období
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_period ON invoices(printer_id, period) WHERE status <> 'cancelled';

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  access_token TEXT NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  printer_id INTEGER NOT NULL REFERENCES printers(id),
  location_id INTEGER REFERENCES locations(id),
  status TEXT NOT NULL,            -- pending_payment | paid | accepted | done | ready | picked_up | cancelled
  pages INTEGER NOT NULL,
  sheets INTEGER NOT NULL,
  copies INTEGER NOT NULL,
  paper_size TEXT NOT NULL,
  paper_weight INTEGER NOT NULL,
  color TEXT NOT NULL,
  sides TEXT NOT NULL,
  binding TEXT NOT NULL,
  express INTEGER NOT NULL DEFAULT 0,
  customer_note TEXT,
  contact_email TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  contact_name TEXT,
  price_print REAL NOT NULL,
  price_binding REAL NOT NULL,
  price_express REAL NOT NULL,
  price_min_fill REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL,
  commission_pct REAL NOT NULL,
  commission_amount REAL NOT NULL,
  payment_method TEXT NOT NULL,    -- card | qr
  payment_status TEXT NOT NULL DEFAULT 'unpaid', -- unpaid | paid | refunded
  variable_symbol TEXT NOT NULL,
  due_at TEXT,                     -- předpokládané vyhotovení (ISO, UTC)
  invoice_id INTEGER REFERENCES invoices(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  accepted_at TEXT,
  done_at TEXT,
  ready_at TEXT,
  picked_up_at TEXT,
  cancelled_at TEXT,
  cancel_reason TEXT
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  upload_key TEXT NOT NULL UNIQUE,
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  original_name TEXT NOT NULL,
  stored_path TEXT NOT NULL,
  pdf_path TEXT,
  pages INTEGER,
  size INTEGER,
  status TEXT NOT NULL,            -- ok | error
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  sender TEXT NOT NULL,            -- printer | customer | admin | system
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  read_at TEXT
);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  order_id INTEGER,
  printer_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor_type TEXT NOT NULL,        -- admin | printer | customer | system
  actor_id INTEGER,
  actor_label TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  details TEXT,
  ip TEXT
);

CREATE INDEX IF NOT EXISTS idx_orders_printer ON orders(printer_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_locations_printer ON locations(printer_id);
`);

const defaults = { commission_pct: '5', invoice_due_days: '14', platform_name: 'CMYK.cz' };
for (const [k, v] of Object.entries(defaults)) {
  db.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)').run(k, v);
}

function getSetting(key) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : null;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

module.exports = { db, DATA_DIR, getSetting, setSetting, tx };
