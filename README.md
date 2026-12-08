# CMYK.cz – tisk k vyzvednutí (demo)

Webová aplikace, přes kterou zákazník (typicky student) nahraje soubory, zvolí parametry tisku,
vybere tiskárnu podle vzdálenosti, ceny nebo rychlosti, zaplatí kartou či QR platbou
a do tiskárny přijde až pro hotový tisk.

## Spuštění

Požadavky: Node.js ≥ 22.5 (vestavěné SQLite), LibreOffice (`soffice`) pro převod DOC/DOCX/PPT/XLS do PDF, poppler-utils (`pdftoppm`) pro rozpoznání barevných stran (bez něj se barevnost nerozpozná, aplikace funguje dál).

```bash
npm install
npm run seed     # založí čistou databázi s demo daty
npm start        # http://localhost:3000
```

Demo účty:
- `admin@cmyk.cz` / `admin1234` – provozovatel,
- `tiskarna1@demo.cmyk.cz` … `tiskarna8@demo.cmyk.cz` / `demo1234` – tiskárny (vlastník),
- zákazník `student@demo-univerzita.cz` – přihlášení odkazem na `/ucet.html`; v demu se odkaz zobrazí přímo na stránce. Účet je ověřený jako studentský a má historii objednávek, hodnocení a věrnostní kredit.

Slevové kódy v demu:
- `VITEJ30` – hradí platforma, první objednávka od 150 Kč,
- `BRNO50` – Demo Tiskárna Veveří, od 300 Kč.

Demo Tisk Karlovo náměstí má zakoupenou TOP pozici v Praze a automatické přijímání objednávek.

Platební karta (demo): `4111 1111 1111 1111` = úspěch, `4000 …` = zamítnuto. QR platba: tlačítko „DEMO: simulovat připsání platby“.
E-maily se neodesílají – ukládají se v konzoli provozovatele (záložka *Odeslané e-maily*).

## Části aplikace

| Adresa | Kdo | Účel |
|---|---|---|
| `/` | všichni | úvod, mapa tiskáren |
| `/objednat.html` | zákazník | nahrání souborů (náhled, rozsah stran, barevné strany) → parametry (vazby, doplňky, expres/super expres, závěrečná práce s termínem) → nabídky (doporučené/propagované, hodnocení, akce) → kontakt, kupón, kredit, platba |
| `/objednavka.html?kod=…&t=…` | zákazník | stav objednávky, platba, zprávy, opakování objednávky, hodnocení, reklamace, oznámení v prohlížeči |
| `/ucet.html` | zákazník | účet bez hesla: historie, opakování, kredit a doporučení, oblíbené tiskárny, SMS |
| `/skupina.html` | zákazníci | skupinová objednávka (spolužáci nahrají soubory, organizátor zaplatí) |
| `/katalog.html`, `/tiskarna.html?id=` | všichni | katalog tiskáren dle města, profil |
| `/registrace.html` | tiskárna | registrace přes IČO (ARES) |
| `/tiskar/` | tiskárna | nástěnka zakázek, štítky, tiskový balík, párování plateb z výpisu, provoz (automatické přijímání, kapacita, dovolené), ceník se šablonami, akce a slevy, propagace, konto a vyúčtování, statistiky, hodnocení, uživatelé |
| `/admin/` | provozovatel | přehled, objednávky, tiskárny (ověření), zákazníci (kredit), provize a vyúčtování, konta tiskáren, propagace, akce a kupóny, reklamace, moderace, hromadná sdělení, přehledy a exporty CSV, nastavení, plánovač, auditní log, e-maily a SMS |

Dokumentace:
- [architektura](docs/architektura.md),
- [API](docs/api.md),
- [obchodní model](docs/obchodni-model.md),
- [dělení platby a vyúčtování provize](docs/vyuctovani-provize.md),
- [další produkty a udržení zákazníka](docs/produkty-a-zakaznici.md),
- [převod do PDF (Python a alternativy)](docs/prevod-pdf.md),
- [návrh rozvoje a hostingu](docs/navrh-rozvoje.md).

## Testy

Tři sady end-to-end testů (Playwright) v `tests/e2e/` – zákazník, tiskárna, konzole provozovatele. Každou spouštějte proti čerstvě založené databázi:

```bash
DATA_DIR=/tmp/cmyk-test node src/seed.js --reset
PORT=3101 DATA_DIR=/tmp/cmyk-test node server.js &
BASE_URL=http://localhost:3101 node tests/e2e/customer.e2e.js   # obdobně printer.e2e.js, admin.e2e.js
```

Poslední ověřený stav (čerstvá databáze, `SCHEDULER=0`): zákazník 326/326, tiskárna 452 PASS / 2 WARN (známé omezení kontroly polohy v ČR), provozovatel 490/490. Každou sadu spouštějte na nově spuštěném serveru – limit přihlašovacích odkazů se drží v paměti serveru a testy spotřebovávají demo data (TOP pozice, vyúčtování za aktuální měsíc). Volba `NO_UI=1` vynechá prohlížeč, `SKIP_POLL=1` zkrátí test zákazníka.

## Ladicí nasazení zdarma

Aplikaci lze zpřístupnit na veřejné adrese bez nákladů z vlastního počítače přes dočasný tunel Cloudflare (`docker-compose.ladeni.yml`, chráněno heslem `BASIC_AUTH`). Postup a srovnání variant: `docs/ladici-nasazeni.md`.

## Proměnné prostředí

- `PORT` (3000),
- `DATA_DIR` (./data),
- `BASE_URL` (odkazy v e-mailech),
- `COOKIE_SECURE=1` (za HTTPS),
- `TRUST_PROXY=loopback` (za reverzní proxy na stejném stroji),
- `BASIC_AUTH=uzivatel:heslo` (heslo pro celý web – ladicí nasazení), `NOINDEX=1` (skrýt před vyhledávači),
- `SOFFICE_BIN`, `PDFTOPPM_BIN`, `COLOR_DETECT=0` (vypne rozpoznání barevných stran),
- `SEED_ON_START=0`,
- `SCHEDULER=0` (vypne plánovač),
- `DEMO_LINKS=0` (přihlašovací odkaz zákazníka se nevrací v odpovědi; nastavit v ostrém provozu).
