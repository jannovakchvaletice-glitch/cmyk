# CMYK.cz – architektura a cesta k ostrému provozu

## Technologie demo verze

- **Backend:** Node.js 22 + Express 5, databáze SQLite (vestavěný modul `node:sqlite`), jeden proces.
- **Frontend:** statické HTML + JavaScript bez build kroku, mapy Leaflet + OpenStreetMap.
- **Převod souborů:** LibreOffice v režimu headless (DOC/DOCX/ODT/PPT/XLS/TXT → PDF), obrázky přes `pdf-lib`; počet stran z PDF; rozpoznání barevných stran přes `pdftoppm` (poppler). Srovnání alternativ včetně Pythonu: `prevod-pdf.md`.
- **Plánovač** (`src/scheduler.js`, každých 10 minut): připomínky vyzvednutí, rušení nezaplacených objednávek, mazání souborů po době uchování.
- **ARES:** REST API v3 (`ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/{ico}`); při nedostupnosti ruční vyplnění s příznakem „neověřeno“.
- **QR platba:** formát SPAYD (Short Payment Descriptor) na IBAN tiskárny, variabilní symbol objednávky.

## Datový model (zkráceně)

`printers` (tiskárny, IČO, účet, nastavení expresu, individuální provize) → `locations` (provozovny, GPS, otevírací doba) → `price_items` (cena za list pro kombinaci formát × gramáž × barevnost × strany) a `binding_items`.
`orders` (kód objednávky, cenové složky, **sazba a výše provize zafixované při objednání**, stav, časová razítka) → `files`, `order_messages`.
`customers`, `users` (admin / tiskárna s rolí vlastník nebo obsluha), `invoices` (měsíční vyúčtování), `outbox` (e-maily a SMS), `audit_log`.

Verze 2 přidává:
- `ledger` – konto tiskárny (provize, stržení branou, slevy platformy, předplatné, propagace, úhrady; viz `vyuctovani-provize.md`),
- `promotions` – akce tiskáren a platformy,
- `boosts` – předplacená propagace,
- `extra_items` – doplňkové služby,
- `closures` – dovolené a svátky,
- `reviews`, `disputes`, `content_reports`,
- `groups` – skupinové objednávky,
- `customer_sessions`, `login_tokens`, `customer_credit`, `favorites`.

Přehled rozhraní: `api.md`.

## Stavy objednávky

`pending_payment` → `paid` → `accepted` → `done` → `ready` → `picked_up`; ze stavů do `accepted` včetně lze `cancelled` (zaplacená objednávka → `payment_status = refunded`).
Každá změna se zapisuje do auditního logu a vyvolá e-mail (zaplaceno → tiskárně i zákazníkovi; k vyzvednutí → zákazníkovi; dotaz tiskárny → zákazníkovi; odpověď → tiskárně).

## Auditní log

Zaznamenává se: čas, typ aktéra (admin / printer / customer / system), identita, akce, objekt, změněné hodnoty (před/po) a IP adresa. Pokrývá přihlášení (i neúspěšná), registrace, změny profilu, provozoven, ceníku, stavů objednávek, plateb, zpráv, stahování souborů, fakturace a nastavení.

## Co chybí do ostrého provozu

1. **Platební brána** – nahradit demo bránu (`/api/orders/:code/pay-card`) skutečnou integrací s webhooky v režimu rozdělené platby. Výše stržené částky se počítá v `src/ledger.js` (`onPaid`) a předá se bráně. QR platby párovat automaticky přes API banky; import výpisu CSV je již implementován.
1a. **SMS a webová push oznámení** – v demu se SMS ukládají do fronty `outbox` (kanál „sms“) a oznámení v prohlížeči fungují jen při otevřené stránce. Pro ostrý provoz napojit SMS bránu a Web Push (service worker, klíče VAPID).
2. **E-maily** – napojit transakční e-mailovou službu (SPF, DKIM, DMARC pro doménu cmyk.cz); `src/mail.js`.
3. **Hosting** – VPS nebo kontejner (Docker) s LibreOffice, reverzní proxy s HTTPS (Let's Encrypt), doména `www.cmyk.cz` (DNS A/AAAA záznam), `COOKIE_SECURE=1`, `BASE_URL=https://www.cmyk.cz`. Pro vyšší zátěž přejít na PostgreSQL a úložiště souborů S3.
4. **Zálohování** databáze a souborů. Automatické mazání dokumentů po době uchování je již implementováno v plánovači.
5. **Bezpečnost** – rate limiting přihlášení a nahrávání, antivirová kontrola souborů, ověření e-mailu tiskárny, reset hesla odkazem, 2FA pro administrátory.
6. **Fakturace** – generování PDF daňových dokladů nebo export do účetního systému.
7. **Právní dokumenty** – obchodní podmínky, podmínky pro tiskárny, informace o zpracování osobních údajů (stránka `/podminky.html` obsahuje jen osnovu).
8. **Geokódování adres** – v demu přes veřejný Nominatim z prohlížeče; pro produkci vlastní/placená služba (např. Mapy.cz API) s dodržením podmínek užití.
9. **Známá omezení dema** – kontrola, že provozovna leží v ČR, je v demu obdélník souřadnic; v produkci nahradit geokódováním adresy proti RÚIAN. Kód banky se ověřuje jen kontrolním součtem čísla účtu.
