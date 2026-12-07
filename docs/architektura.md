# CMYK.cz – architektura a cesta k ostrému provozu

## Technologie demo verze

- **Backend:** Node.js 22 + Express 5, databáze SQLite (vestavěný modul `node:sqlite`), jeden proces.
- **Frontend:** statické HTML + JavaScript bez build kroku, mapy Leaflet + OpenStreetMap.
- **Převod souborů:** LibreOffice v režimu headless (DOC/DOCX/ODT/PPT/XLS/TXT → PDF), obrázky přes `pdf-lib`; počet stran z PDF.
- **ARES:** REST API v3 (`ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/{ico}`); při nedostupnosti ruční vyplnění s příznakem „neověřeno“.
- **QR platba:** formát SPAYD (Short Payment Descriptor) na IBAN tiskárny, variabilní symbol objednávky.

## Datový model (zkráceně)

`printers` (tiskárny, IČO, účet, nastavení expresu, individuální provize) → `locations` (provozovny, GPS, otevírací doba) → `price_items` (cena za list pro kombinaci formát × gramáž × barevnost × strany) a `binding_items`.
`orders` (kód objednávky, cenové složky, **sazba a výše provize zafixované při objednání**, stav, časová razítka) → `files`, `order_messages`.
`customers`, `users` (admin / tiskárna), `invoices` (měsíční faktury provizí), `outbox` (e-maily), `audit_log`.

## Stavy objednávky

`pending_payment` → `paid` → `accepted` → `done` → `ready` → `picked_up`; ze stavů do `accepted` včetně lze `cancelled` (zaplacená objednávka → `payment_status = refunded`).
Každá změna se zapisuje do auditního logu a vyvolá e-mail (zaplaceno → tiskárně i zákazníkovi; k vyzvednutí → zákazníkovi; dotaz tiskárny → zákazníkovi; odpověď → tiskárně).

## Auditní log

Zaznamenává se: čas, typ aktéra (admin / printer / customer / system), identita, akce, objekt, změněné hodnoty (před/po) a IP adresa. Pokrývá přihlášení (i neúspěšná), registrace, změny profilu, provozoven, ceníku, stavů objednávek, plateb, zpráv, stahování souborů, fakturace a nastavení.

## Co chybí do ostrého provozu

1. **Platební brána** – nahradit demo bránu (`/api/orders/:code/pay-card`) skutečnou integrací s webhooky; preferovat marketplace režim s automatickým stržením provize (viz `obchodni-model.md`). QR platby párovat automaticky (API banky / Fio API apod.) místo ručního potvrzení.
2. **E-maily** – napojit transakční e-mailovou službu (SPF, DKIM, DMARC pro doménu cmyk.cz); `src/mail.js`.
3. **Hosting** – VPS nebo kontejner (Docker) s LibreOffice, reverzní proxy s HTTPS (Let's Encrypt), doména `www.cmyk.cz` (DNS A/AAAA záznam), `COOKIE_SECURE=1`, `BASE_URL=https://www.cmyk.cz`. Pro vyšší zátěž přejít na PostgreSQL a úložiště souborů S3.
4. **Zálohování** databáze a souborů; **automatické mazání** nahraných dokumentů po stanovené lhůtě.
5. **Bezpečnost** – rate limiting přihlášení a nahrávání, antivirová kontrola souborů, ověření e-mailu tiskárny, reset hesla odkazem, 2FA pro administrátory.
6. **Fakturace** – generování PDF daňových dokladů nebo export do účetního systému.
7. **Právní dokumenty** – obchodní podmínky, podmínky pro tiskárny, informace o zpracování osobních údajů (stránka `/podminky.html` obsahuje jen osnovu).
8. **Geokódování adres** – v demu přes veřejný Nominatim z prohlížeče; pro produkci vlastní/placená služba (např. Mapy.cz API) s dodržením podmínek užití.
9. **Známá omezení dema** – kontrola, že provozovna leží v ČR, je v demu obdélník souřadnic; v produkci nahradit geokódováním adresy proti RÚIAN. Kód banky se ověřuje jen kontrolním součtem čísla účtu.
