# CMYK.cz – přehled API (verze 2)

Všechny změnové požadavky: `content-type: application/json` (nebo multipart u nahrávání), stejný původ.
Chyby: `{ error: "česká zpráva" }` se stavovým kódem.

## Veřejné (`/api`)

| Metoda a cesta | Popis |
|---|---|
| `GET /meta` | číselníky: `paper_sizes` (A4–A0), `paper_weights`, `bindings` (none, ring, thermal, hard), `colors` (bw, color, auto), `sides`, `speeds` {0 Standard,1 Expres,2 Super expres}, `extras` {emboss, cd_pocket, laminate, cover_color: {label, unit}}, `cities`, `status_labels`, nastavení `commission_pct`, `loyalty_pct`, `referral_bonus`, `referral_welcome`, `credit_max_pct`, `boost_*`, `settlement_threshold` |
| `GET /printers?city=` | katalog; u tiskárny `rating {count, avg}`, `verified`, `promoted` (TOP ve zvoleném městě – první v seznamu, nutno označit „Propagováno“), `highlighted`, `promotions[]`, `services_text`, `favorite` (přihlášený zákazník), `services {color,duplex,a3,ring,large,thesis,super}` |
| `GET /printers/:id` | detail + `prices`, `bindings`, `extras`, `closures`, `super_hours`, `super_surcharge_pct` |
| `GET /printers/:id/reviews` | zveřejněná hodnocení (`stars, comment, author, reply, created_at`) |
| `POST /reports` | nahlášení obsahu (DSA) `{entity: 'review'|'printer', entity_id, reason, email?}` |
| `POST /uploads` (multipart `files`) | → `[{key, name, pages, ok, color_pages: [čísla barevných stran] | null, error?}]` |
| `GET /uploads/:key/pdf` | náhled převedeného PDF |
| `POST /offers` | spec (viz níže) + `lat, lng, coupon?, referral?, email?` → `{offers: [...]}`; nabídka: `printer_id, printer_name, location_id, location_name, address, city, lat, lng, distance_km, open_now, ready_at, meets_deadline, promoted, highlighted, verified, rating_avg, rating_count, favorite, auto_accept, sheets, bw_sheets, color_sheets, bw_unit_price, color_unit_price, unit_price, binding_unit_price, binding_count, price_print, price_binding, price_extras, extras[], price_express, express_pct, price_min_fill, subtotal, discount_printer, discount_platform, discount_note, base, total, commission_pct, commission_amount, hours, capacity_full` |
| `POST /quote` | spec + `location_id, email?, coupon?, referral?, use_credit?` → přesná cena (jako nabídka) + `coupon_valid`, `credit_available` |
| `POST /orders` | spec + `location_id, email, phone, name?, note?, payment_method: card|qr, consent, coupon?, referral?, use_credit?, sms?, group_code?, group_token?, require_deadline?` → `{code, token, total}` |
| `GET /orders/:code?t=` | detail; navíc `extras[], review, dispute, speed_label, discount_*`, `files[]` (`page_range, pages_selected, copies, participant, deleted_at`) |
| `POST /orders/:code/pay-card` / `simulate-transfer` / `messages` / `cancel` | beze změny (tělo vždy s `t`) |
| `POST /orders/:code/reorder` `{t}` | → `{files:[{key,name,pages,ok,color_pages}], spec:{color,sides,paper_size,paper_weight,binding,copies,speed,extras,thesis,ranges,file_copies,location_id,printer_id}}` (410 = soubory již smazány) |
| `POST /orders/:code/review` `{t, stars 1–5, comment?}` | jen po vyzvednutí, jednou |
| `POST /orders/:code/dispute` `{t, reason ≥10 znaků}` | reklamace (stav done/ready/picked_up) |
| `POST /groups` `{name, email, deadline?}` | → `{code, token}` skupinová objednávka |
| `GET /groups/:code?t=` | `{name, deadline, status, is_organizer, order, items[{original_name,pages,copies,participant, key (jen organizátor)}]}` |
| `POST /groups/:code/items` `{files:[upload keys], participant, copies}` | účastník přidá své soubory |
| `DELETE /groups/:code/items/:key?t=` | organizátor odebere soubor |

**Specifikace tisku (spec):** `files: [upload keys]`, `color: bw|color|auto`, `sides: simplex|duplex`, `paper_size`, `paper_weight`, `binding`, `copies`, `speed: standard|express|super` (nebo 0/1/2; staré `express: true` = 1), `ranges: {key: "1-3,5"}`, `file_copies: {key: n}` (kopie po souborech; pak se váže každý soubor zvlášť), `extras: {emboss: n, cd_pocket: n, laminate: n, cover_color: n}`, `thesis: bool`, `deadline: ISO datum`.

## Zákaznický účet (`/api/customer`)

`POST /login {email}` → `{ok, demo_link}` (demo vrací odkaz; v produkci jen e-mail) · `POST /verify {token}` → nastaví cookie, `{student}` · `POST /logout` · `GET /me` → `{customer: {id,email,name,phone,notify_sms,student_verified,referral_code,credit,has_orders} | null}` · `PUT /me {name, phone, notify_sms}` · `GET /orders` → seznam s `link` · `GET /credit` → `{balance, entries, referral_code, referral_link, referred_count, loyalty_pct, referral_bonus}` · `GET/POST/DELETE /favorites/:printerId`.

## Tiskárna (`/api/printer`, role printer; `my_role` owner|staff – staff nesmí nastavení, ceník, finance, uživatele → 403)

Profil `GET/PUT /profile` (nová pole `super_enabled, super_hours, super_surcharge_pct, auto_accept, paused, daily_capacity_sheets, services_text`; GET navíc `my_role, balance`) · `GET/PUT /prices` (`items`, `bindings [{type: ring|thermal|hard, price}]`, `extras [{type, price}]`) · `GET /price-templates` · `GET/POST/DELETE /closures` `{date_from, date_to, location_id?, note?}` · `GET/POST/PUT/DELETE /promotions` `{name, kind: percent|fixed, value, code?, min_total, valid_from?, valid_to?, weekdays?: [0–6], hour_from?, hour_to?, student_only, first_order_only, max_uses?, active}` · `GET /boosts` → `{boosts, cities[{city,taken,slots}], prices{top,highlight}, days, balance, credit_limit}` · `POST /boosts {plan: top|highlight, city?}` · `GET /account` → `{balance, credit_limit, settlement_threshold, entries[{ts,type,label,amount,order_code,note}], topup{iban,account,vs}, month[]}` · `GET /account/topup-qr.png?amount=` · `POST /account/topup-simulate {amount}` (demo) · `GET /invoices` (měsíční vyúčtování: `commission_amount, withheld_amount, boost_amount, platform_discount_amount, other_amount, balance_after, amount_due, status: settled|issued|paid|cancelled`) · `GET /orders?scope=board|active|pending|history|all` (navíc `dispute_status`) · `GET /orders/:code` · `POST /orders/:code/action` · `GET /orders/:code/package.pdf` (tiskový balík se zvolenými stranami) · `GET /orders/:code/label` + `label-qr.png` · `POST /bank-import {csv}` → `{results[{result: paid|unmatched|already|underpaid|skipped, code?, note?}], paid}` · `GET /stats/detail?days=` → `{by_day[], heat[7][24], totals, mix[], customers{total,repeat}, avg_hours_to_ready, rating}` · `GET /reviews`, `POST /reviews/:id/reply {reply}`, `POST /reviews/:id/report {reason}` · `GET/POST/PUT /users` (`printer_role: owner|staff`).

## Provozovatel (`/api/admin`)

Dashboard (nově `month_boosts, month_platform_discounts, month_withheld, receivables, payables, open_disputes, open_reports, unverified_printers`) · `GET /commissions?period` (řádky s `balance, withheld_amount, amount_due`) · `POST /invoices {printer_id, period, force?}` · `POST /invoices/bulk {period, force?}` · `GET /invoices`, `GET /invoices/:id` (s `entries`) · `PUT /invoices/:id {status}` (issued→paid|cancelled, settled→cancelled) · `GET /ledger`, `GET /ledger?printer_id=`, `POST /ledger {printer_id, type: adjustment|topup|payout, amount, note}` · `GET /boosts`, `PUT /boosts/:id {status:'cancelled', refund}` · `GET/POST /promotions`, `PUT /promotions/:id {active}` (akce hrazené platformou) · `GET /disputes?status`, `PUT /disputes/:id {status: resolved|rejected, resolution, refund_amount}` · `GET /reviews?filter=reported|hidden`, `PUT /reviews/:id {status: published|hidden, reason}` · `GET /reports`, `PUT /reports/:id {resolution}` · `POST /printers/:id/verify {verified, note}`, `POST /printers/:id/ares-check` · `POST /broadcast {subject, body, status: active|draft|all, city?}` · `POST /maintenance/run` · `GET /reports/revenue?group=month|city|printer&from&to` · `GET /export/orders.csv?period`, `GET /export/commissions.csv?period` · `POST /customers/:id/credit {amount, note}` · `PUT /settings` (nově `commission_min, settlement_threshold, credit_limit, boost_top_price, boost_highlight_price, boost_top_slots, boost_days, platform_account, loyalty_pct, referral_bonus, referral_welcome, credit_max_pct, retention_days, pending_cancel_hours, reminder_hours, student_domains`).
