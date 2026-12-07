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
CREATE INDEX IF NOT EXISTS idx_orders_vs ON orders(variable_symbol);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_locations_printer ON locations(printer_id);
`);

// ---------- rozšíření v2 (migrace existující databáze) ----------
function addColumn(table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
for (const [col, def] of [
  ['super_enabled', 'INTEGER NOT NULL DEFAULT 0'], ['super_hours', 'INTEGER NOT NULL DEFAULT 1'], ['super_surcharge_pct', 'REAL NOT NULL DEFAULT 100'],
  ['auto_accept', 'INTEGER NOT NULL DEFAULT 0'], ['paused', 'INTEGER NOT NULL DEFAULT 0'], ['daily_capacity_sheets', 'INTEGER NOT NULL DEFAULT 0'],
  ['verified', 'INTEGER NOT NULL DEFAULT 0'], ['verified_at', 'TEXT'], ['verification_note', 'TEXT'], ['services_text', 'TEXT'],
]) addColumn('printers', col, def);
addColumn('users', 'printer_role', "TEXT NOT NULL DEFAULT 'owner'");   // owner | staff
for (const [col, def] of [
  ['color_sheets', 'INTEGER NOT NULL DEFAULT 0'], ['bw_sheets', 'INTEGER NOT NULL DEFAULT 0'],
  ['price_extras', 'REAL NOT NULL DEFAULT 0'], ['extras_json', 'TEXT'], ['subtotal', 'REAL'],
  ['discount_printer', 'REAL NOT NULL DEFAULT 0'], ['discount_platform', 'REAL NOT NULL DEFAULT 0'], ['discount_note', 'TEXT'],
  ['coupon_code', 'TEXT'], ['credit_used', 'REAL NOT NULL DEFAULT 0'], ['referral_bonus', 'REAL NOT NULL DEFAULT 0'],
  ['thesis', 'INTEGER NOT NULL DEFAULT 0'], ['deadline_at', 'TEXT'], ['group_id', 'INTEGER'], ['sms_notify', 'INTEGER NOT NULL DEFAULT 0'],
  ['reminders_sent', 'INTEGER NOT NULL DEFAULT 0'], ['last_reminder_at', 'TEXT'],
  ['ledger_posted', 'INTEGER NOT NULL DEFAULT 0'], ['withheld_amount', 'REAL NOT NULL DEFAULT 0'], ['payout_amount', 'REAL'],
  ['refunded_amount', 'REAL NOT NULL DEFAULT 0'], ['bind_per_file', 'INTEGER NOT NULL DEFAULT 0'],
]) addColumn('orders', col, def);
for (const [col, def] of [
  ['page_range', 'TEXT'], ['pages_selected', 'INTEGER'], ['color_pages_json', 'TEXT'], ['color_count', 'INTEGER'],
  ['copies', 'INTEGER'], ['deleted_at', 'TEXT'], ['group_id', 'INTEGER'], ['participant', 'TEXT'],
]) addColumn('files', col, def);
for (const [col, def] of [
  ['referral_code', 'TEXT'], ['referred_by', 'INTEGER'], ['student_verified', 'INTEGER NOT NULL DEFAULT 0'],
  ['notify_sms', 'INTEGER NOT NULL DEFAULT 0'], ['verified_at', 'TEXT'], ['last_login_at', 'TEXT'],
]) addColumn('customers', col, def);
addColumn('outbox', 'channel', "TEXT NOT NULL DEFAULT 'email'");          // email | sms
for (const [col, def] of [
  ['kind', "TEXT NOT NULL DEFAULT 'statement'"], ['withheld_amount', 'REAL NOT NULL DEFAULT 0'], ['boost_amount', 'REAL NOT NULL DEFAULT 0'],
  ['platform_discount_amount', 'REAL NOT NULL DEFAULT 0'], ['other_amount', 'REAL NOT NULL DEFAULT 0'],
  ['balance_after', 'REAL NOT NULL DEFAULT 0'], ['amount_due', 'REAL NOT NULL DEFAULT 0'],
]) addColumn('invoices', col, def);

db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_ref ON customers(referral_code) WHERE referral_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS customer_sessions (
  token TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_tokens (
  token TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
-- kredit zákazníka (věrnostní program, doporučení, kompenzace); kladné = připsáno, záporné = čerpáno
CREATE TABLE IF NOT EXISTS customer_credit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  type TEXT NOT NULL,              -- loyalty | referral | welcome | used | returned | admin
  amount REAL NOT NULL,
  order_id INTEGER REFERENCES orders(id),
  note TEXT
);
CREATE TABLE IF NOT EXISTS favorites (
  customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  printer_id INTEGER NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (customer_id, printer_id)
);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
  printer_id INTEGER NOT NULL REFERENCES printers(id),
  customer_id INTEGER REFERENCES customers(id),
  stars INTEGER NOT NULL,
  comment TEXT,
  author TEXT,
  status TEXT NOT NULL DEFAULT 'published',   -- published | hidden
  reported INTEGER NOT NULL DEFAULT 0,
  report_reason TEXT,
  reply TEXT,
  replied_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- akce a slevy: printer_id NULL = akce hrazená platformou
CREATE TABLE IF NOT EXISTS promotions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id INTEGER REFERENCES printers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,              -- percent | fixed
  value REAL NOT NULL,
  code TEXT,                       -- NULL = uplatní se automaticky
  min_total REAL NOT NULL DEFAULT 0,
  valid_from TEXT,                 -- YYYY-MM-DD
  valid_to TEXT,
  weekdays TEXT,                   -- např. "1,2,3" (0 = neděle); NULL = všechny dny
  hour_from INTEGER,               -- "happy hours" (pražský čas)
  hour_to INTEGER,
  student_only INTEGER NOT NULL DEFAULT 0,
  first_order_only INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS extra_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id INTEGER NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  price REAL NOT NULL,
  UNIQUE (printer_id, type)
);
CREATE TABLE IF NOT EXISTS closures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id INTEGER NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  location_id INTEGER REFERENCES locations(id) ON DELETE CASCADE,   -- NULL = všechny provozovny
  date_from TEXT NOT NULL,
  date_to TEXT NOT NULL,
  note TEXT
);
-- předplacené propagace (vyšší pozice, zvýraznění)
CREATE TABLE IF NOT EXISTS boosts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id INTEGER NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
  plan TEXT NOT NULL,              -- top | highlight
  city TEXT,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  price REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',   -- active | cancelled
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- konto tiskárny: kladná částka = v její prospěch, záporná = dluží platformě
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  printer_id INTEGER NOT NULL REFERENCES printers(id),
  ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  type TEXT NOT NULL,
  amount REAL NOT NULL,
  order_id INTEGER REFERENCES orders(id),
  ref TEXT,
  note TEXT,
  statement_id INTEGER REFERENCES invoices(id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_printer ON ledger(printer_id, ts);
CREATE TABLE IF NOT EXISTS disputes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  status TEXT NOT NULL DEFAULT 'open',     -- open | resolved | rejected
  reason TEXT NOT NULL,
  resolution TEXT,
  refund_amount REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS content_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL,            -- review | printer
  entity_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  email TEXT,
  status TEXT NOT NULL DEFAULT 'open',     -- open | closed
  resolution TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  admin_token TEXT NOT NULL,
  name TEXT NOT NULL,
  organizer_email TEXT NOT NULL,
  deadline TEXT,
  status TEXT NOT NULL DEFAULT 'open',     -- open | ordered
  order_id INTEGER REFERENCES orders(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

const defaults = {
  commission_pct: '10', commission_min: '0', invoice_due_days: '14', platform_name: 'CMYK.cz',
  settlement_threshold: '300',   // dluh tiskárny nižší než tato částka se nefakturuje a převádí se do dalšího měsíce
  credit_limit: '1000',          // do jaké výše může tiskárna dlužit (QR provize, nákup propagace)
  boost_top_price: '490', boost_highlight_price: '190', boost_top_slots: '2', boost_days: '30',
  platform_iban: '', platform_account: '',
  loyalty_pct: '2', referral_bonus: '30', referral_welcome: '30', credit_max_pct: '50',
  retention_days: '30', pending_cancel_hours: '48', reminder_hours: '24,72',
  student_domains: 'cuni.cz,muni.cz,cvut.cz,vutbr.cz,vut.cz,upol.cz,vsb.cz,vse.cz,czu.cz,mendelu.cz,utb.cz,upce.cz,tul.cz,zcu.cz,jcu.cz,osu.cz,uhk.cz,slu.cz,ujep.cz,vscht.cz,ujak.cz,amu.cz,vfu.cz,demo-univerzita.cz',
};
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

module.exports = { db, DATA_DIR, getSetting, setSetting, tx, addColumn };
