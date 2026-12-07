# CMYK.cz – tisk k vyzvednutí (demo)

Webová aplikace, přes kterou zákazník (typicky student) nahraje soubory, zvolí parametry tisku,
vybere tiskárnu podle vzdálenosti, ceny nebo rychlosti, zaplatí kartou či QR platbou
a do tiskárny přijde až pro hotový tisk.

## Spuštění

Požadavky: Node.js ≥ 22.5 (vestavěné SQLite), LibreOffice (`soffice`) pro převod DOC/DOCX/PPT/XLS do PDF.

```bash
npm install
npm run seed     # založí čistou databázi s demo daty
npm start        # http://localhost:3000
```

Demo účty: `admin@cmyk.cz` / `admin1234` (provozovatel), `tiskarna1@demo.cmyk.cz` … `tiskarna8@demo.cmyk.cz` / `demo1234`.

Platební karta (demo): `4111 1111 1111 1111` = úspěch, `4000 …` = zamítnuto. QR platba: tlačítko „DEMO: simulovat připsání platby“.
E-maily se neodesílají – ukládají se v konzoli provozovatele (záložka *Odeslané e-maily*).

## Části aplikace

| Adresa | Kdo | Účel |
|---|---|---|
| `/` | všichni | úvod, mapa tiskáren |
| `/objednat.html` | zákazník | nahrání souborů → parametry → nabídky → kontakt a platba |
| `/objednavka.html?kod=…&t=…` | zákazník | stav objednávky, platba, zprávy s tiskárnou |
| `/katalog.html`, `/tiskarna.html?id=` | všichni | katalog tiskáren dle města, profil |
| `/registrace.html` | tiskárna | registrace přes IČO (ARES) |
| `/tiskar/` | tiskárna | objednávky, profil, provozovny, ceník, vyúčtování provizí |
| `/admin/` | provozovatel | přehled, objednávky, tiskárny, zákazníci, provize a faktury, uživatelé, nastavení, auditní log, e-maily |

Podrobnosti: [docs/architektura.md](docs/architektura.md), obchodní model: [docs/obchodni-model.md](docs/obchodni-model.md).

## Testy

Tři sady end-to-end testů (Playwright) v `tests/e2e/` – zákazník, tiskárna, konzole provozovatele. Každou spouštějte proti čerstvě založené databázi:

```bash
DATA_DIR=/tmp/cmyk-test node src/seed.js --reset
PORT=3101 DATA_DIR=/tmp/cmyk-test node server.js &
BASE_URL=http://localhost:3101 node tests/e2e/customer.e2e.js   # obdobně printer.e2e.js, admin.e2e.js
```

## Proměnné prostředí

`PORT` (3000), `DATA_DIR` (./data), `BASE_URL` (odkazy v e-mailech), `COOKIE_SECURE=1` (za HTTPS), `TRUST_PROXY=loopback` (za reverzní proxy na stejném stroji), `SOFFICE_BIN`, `SEED_ON_START=0`.
