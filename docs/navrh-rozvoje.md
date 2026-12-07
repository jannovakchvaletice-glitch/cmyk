# CMYK.cz – návrh provozu, kritické zhodnocení a uživatelské funkce

Dokument navazuje na `docs/obchodni-model.md` (ekonomika) a `docs/architektura.md` (technické řešení). Ceny hostingu jsou **orientační**, převzaté z veřejných ceníků a srovnávačů dostupných v prosinci 2026; před objednávkou je nutné je ověřit přímo u poskytovatele (ceny se mění, uvádějí se různě s DPH a bez DPH).

---

## 1. Veřejný server

### 1.1 Co aplikace od serveru potřebuje

| Požadavek | Důvod | Minimum |
|---|---|---|
| Trvale běžící proces Node.js 22 | Express server, relace, fronta převodů | VPS nebo kontejnerová služba s trvalým během (nikoli „serverless“) |
| LibreOffice (headless) | převod DOCX/XLSX/PPTX do PDF | **2 GB RAM, lépe 4 GB**; převod jednoho souboru krátkodobě spotřebuje stovky MB |
| Trvalý disk | SQLite databáze, nahrané soubory | 20–40 GB SSD, zálohy mimo server |
| HTTPS | přihlašování, platby | reverzní proxy (Caddy / nginx) s certifikátem Let’s Encrypt; `COOKIE_SECURE=1`, `TRUST_PROXY=1` |
| Odesílání e-mailů | notifikace zákazníkům a tiskárnám | externí transakční služba (SMTP/API); z VPS přímo nedoporučuji kvůli doručitelnosti |
| Umístění dat v EU | GDPR, nahrané dokumenty zákazníků | datacentrum v EU |

Demo (SQLite, jedna instance) zvládne pilotní provoz v řádu tisíců objednávek měsíčně. Pro ostrý provoz je současně nutné doplnit body uvedené v `docs/architektura.md` (platební brána, e-mail, mazání souborů, zálohy).

### 1.2 Srovnání variant (orientačně)

| Varianta | Parametry | Cena (orientačně) | Výhody | Nevýhody |
|---|---|---|---|---|
| **Hetzner Cloud CX23** (DE/FI) | 2 vCPU, 4 GB RAM, 40 GB SSD, 20 TB přenosu | cca 5,49 € + 0,50 € za IPv4 měsíčně bez DPH | nejlepší poměr cena/výkon, hodinová fakturace, snímky a zálohy za příplatek | datacentrum mimo ČR (stále EU), podpora v angličtině/němčině, správa serveru vlastními silami |
| **VEDOS VPS ON** (CZ) | skládá se po složkách (vlákno, RAM, disk) | základ cca 55 Kč + cca 42 Kč za 1 GB RAM měsíčně; výsledná cena pro 4 GB **ověřit** | český poskytovatel, data v ČR, česká podpora | sdílené vlákno CPU, výhodné ceny zpravidla při ročním předplatném; výsledný výkon pro LibreOffice nutno vyzkoušet |
| **Forpsi Docker VPS** (CZ) | předinstalovaný Docker | tarify cca 160 / 295 / 500 Kč měsíčně | český poskytovatel, Docker připraven (repozitář obsahuje `Dockerfile`) | parametry jednotlivých tarifů a RAM **ověřit**; dražší než Hetzner |
| **DigitalOcean Droplet** (Frankfurt/Amsterdam) | 2 GB / 4 GB RAM | cca 12 $ / 24 $ měsíčně | kvalitní dokumentace, spravované databáze | dražší než Hetzner při stejném výkonu |
| **Render** (PaaS) | instance 512 MB / 2 GB + trvalý disk | cca 7 $ / 25 $ měsíčně + disk cca 0,25 $/GB | bez správy serveru, nasazení z Gitu | trvalý disk znemožňuje horizontální škálování a nasazení bez výpadku; 512 MB na LibreOffice nestačí |

### 1.3 Doporučení

1. **Pilotní provoz: Hetzner Cloud CX23** (Falkenstein nebo Norimberk, tedy EU) s Dockerem a Caddy jako reverzní proxy. Měsíční náklad cca 6 € bez DPH, s automatickými zálohami (+20 % ceny serveru) cca 7 €. Rezerva výkonu odpovídá potřebě LibreOffice.
2. **Pokud je požadavkem uložení dat v ČR** (marketingový argument „česká služba“, preference škol): **VEDOS VPS ON** s nejméně 4 GB RAM nebo **Forpsi Docker VPS** vyššího tarifu; před rozhodnutím doporučuji týdenní test převodů na zkušebním serveru.
3. **K serveru dále**: transakční e-mail (např. český nebo evropský poskytovatel SMTP), platební brána s rozdělenými platbami (viz `obchodni-model.md`), zálohy databáze a souborů do objektového úložiště jiného poskytovatele, monitoring dostupnosti.
4. **Doména cmyk.cz** – její dostupnost ani vlastníka jsem neověřoval; je nutné ji zkontrolovat v registru CZ.NIC. Krátká čtyřpísmenná doména .cz bude velmi pravděpodobně již registrována, proto doporučuji připravit náhradní název.

Odhad měsíčních provozních nákladů infrastruktury v pilotu: **server 150–250 Kč, e-mail 0–300 Kč, zálohy 50–100 Kč, doména cca 20 Kč** – celkem v řádu stovek korun; rozhodující náklady jsou lidské (vývoj, podpora, akvizice tiskáren), nikoli hosting.

---

## 2. Grafika projektu

Návrh vizuální identity a klíčových obrazovek je zpracován jako plátno (design canvas):

- **Identita** – logo ze čtyř bodů v barvách CMYK, písmo Space Grotesk (nadpisy) a Inter (text), magenta `#E6007E` jako jediná barva hlavních akcí, azurová pro informace, žlutá pro zvýraznění kódu objednávky, motiv ořezových značek.
- **Domovská stránka** – slib „Pošli tisk z mobilu. Přijď jen pro hotové.“, rychlá kalkulačka, mapa, tři kroky, pás tiskáren.
- **Mobilní objednávka** – 1. soubory a parametry, 2. výběr tiskárny (nejblíž / nejlevněji / nejdřív) s mapou, 3. platba kartou nebo QR, 4. stav objednávky s kódem, časovou osou a zprávami.
- **Administrace tiskárny** – nástěnka zakázek po sloupcích (nové, tiskne se, hotovo, k vyzvednutí) s jednou hlavní akcí na kartě.

Hodnoty `[CENA]`, `[SAZBA]`, `[VS]`, `[ÚČET]` jsou zástupné; reálné ceny určují tiskárny. Grafika zatím není přenesena do kódu aplikace (`public/css/style.css`); převod doporučuji provést po schválení návrhu.

---

## 3. Kritické zhodnocení myšlenky

### 3.1 Co je silné

- **Skutečný problém zákazníka**: student s diplomovou prací v posledních dnech před odevzdáním řeší, kde vytisknout a svázat, kolik to stojí a zda to stihne. Srovnání ceny, vzdálenosti a termínu na jednom místě je jasná hodnota.
- **Pro tiskárnu odpadá ruční práce**: soubory v PDF, spočtené strany, zaplaceno předem, žádné dohadování u pultu.
- **Nízké náklady na infrastrukturu** – model není kapitálově náročný.

### 3.2 Hlavní slabiny a rizika

1. **Problém „slepice a vejce“.** Bez tiskáren v okolí nepřijdou zákazníci a naopak. Řešení musí být lokální: nejprve jedno nebo dvě univerzitní města, desítka tiskáren v okolí fakult, aktivní nábor osobně.
2. **Nízká hodnota objednávky.** Při běžné studentské zakázce 80–150 Kč činí provize 5 % jen 4–7,50 Kč, ze které v zadaném modelu navíc nic nehradí platební poplatky (nese je tiskárna). Platforma je životaschopná teprve při tisících objednávek měsíčně (viz `obchodni-model.md`).
3. **Motivace tiskárny obejít platformu.** Po první objednávce zná zákazník tiskárnu osobně; opakované zakázky mohou jít mimo platformu. Proti tomu působí jen pohodlí (nahrání z mobilu, platba předem, sledování stavu) – produkt musí být pohodlnější než e-mail tiskárně.
4. **Silná sezónnost.** Špička kolem zkouškových období a termínů odevzdání závěrečných prací, v létě útlum. Fixní náklady běží celoročně.
5. **Konkurence**: samoobslužné tiskárny na fakultách a v knihovnách (levné, ihned), domácí tiskárny, e-shopy tiskáren s vlastním nahráváním souborů, online tiskárny se zasíláním. Platforma vítězí jen tam, kde zákazník potřebuje vazbu, barevný nebo objemný tisk, nebo rychlost a jistotu termínu.
6. **Měsíční fakturace provize** malým tiskárnám je administrativně drahá a nese riziko neplacení; doporučuji automatické stržení provize platební bránou.
7. **Odpovědnost za kvalitu.** Zákazník bude reklamovat u platformy, i když smlouvu uzavírá s tiskárnou. Je nutné jasně vymezit postavení platformy jako zprostředkovatele a mít proces řešení sporů.

### 3.3 Právní rámec, který je třeba dořešit (k ověření)

- Postavení provozovatele online platformy a informační povinnosti vůči spotřebiteli o tom, kdo je smluvní stranou (§ 1843a a násl. zákona č. 89/2012 Sb., občanský zákoník, ve znění novely provádějící směrnici (EU) 2019/2161 – rozsah a přesné znění ustanovení **ověřit**).
- Vztah k podnikatelským uživatelům podle nařízení (EU) 2019/1150 (P2B) – transparentnost řazení nabídek („nejblíž / nejlevněji / nejdřív“), podmínky pozastavení účtu.
- Nařízení (EU) 2022/2065 (DSA) – oznamování nezákonného obsahu v nahraných souborech, kontaktní místo.
- Výjimka z práva na odstoupení u zboží zhotoveného podle požadavků spotřebitele (§ 1837 písm. d) zákona č. 89/2012 Sb., občanský zákoník) – nutno správně informovat.
- Zákon č. 370/2017 Sb., o platebním styku – platforma nesmí přijímat peníze za tiskárny bez licence; proto platba přímo tiskárně nebo přes licencovanou bránu.
- GDPR – nahrané dokumenty (diplomové práce) obsahují osobní údaje; nutná doba uchování a automatické mazání, smlouva o zpracování s tiskárnou.

### 3.4 Závěr

Myšlenka je **realizovatelná jako lokální služba s nízkými náklady**, nikoli jako rychle škálovatelný byznys založený jen na 5% provizi. Doporučuji: pilot v jednom městě, výnos kombinovat (provize s minimem + malý servisní poplatek zákazníka + placené zvýraznění tiskárny), zaměřit se na **závěrečné práce a vazby**, kde je hodnota objednávky i ochota platit za jistotu nejvyšší.

---

## 4. Návrh uživatelských funkcí

Priorita: **A** = do pilotu, **B** = po ověření poptávky, **C** = později.

### 4.1 Zákazník

| Funkce | Popis | Priorita |
|---|---|---|
| Účet a historie objednávek | přihlášení e-mailovým odkazem bez hesla; přehled objednávek a faktur | A |
| Opakovat objednávku | jedním tlačítkem stejné soubory a nastavení | A |
| Náhled a výběr stran | náhled PDF, tisk jen vybraného rozsahu (např. 3–45) | A |
| Barevně jen některé strany | automatické rozpoznání barevných stran, ČB zbytek; výrazná úspora u diplomových prací | B |
| Upozornění | e-mail vždy, volitelně SMS nebo webové push oznámení při stavu „k vyzvednutí“ | A |
| Připomenutí vyzvednutí | po 24 a 72 hodinách | A |
| Balíček „Diplomka“ | průvodce: počet výtisků, pevná vazba, ražba na desky, CD/kapsa, termín odevzdání; varování, pokud tiskárna termín nestihne | A |
| Oblíbené tiskárny | rychlý výběr, upozornění na otevírací dobu | B |
| Hodnocení tiskáren | po vyzvednutí 1–5 hvězd a krátký komentář; moderace (P2B, DSA) | B |
| Skupinová objednávka | jeden platí, více studentů nahraje (skripta pro kroužek) | C |
| Studentská sleva | ověření ISIC nebo univerzitním e-mailem, sleva hrazená tiskárnou jako marketing | C |

### 4.2 Tiskárna

| Funkce | Popis | Priorita |
|---|---|---|
| Nástěnka zakázek | sloupce podle stavu, zvuková a e-mailová notifikace nové zakázky | A |
| Automatické přijetí | volitelně přijímat zaplacené zakázky bez ručního potvrzení | A |
| Kapacita a dovolená | denní limit stran, zavřeno v konkrétní dny, svátky | A |
| Párování QR plateb | napojení na bankovní API nebo import výpisu, automatické potvrzení podle VS | A |
| Štítek zakázky | tisk štítku s kódem a QR pro rychlé vydání | B |
| Šablony ceníku | předvyplněné obvyklé ceny, hromadná úprava | B |
| Statistiky | tržby, provize, vytíženost podle dnů a hodin | B |
| Více uživatelů tiskárny | obsluha pultu bez přístupu k fakturaci | B |
| Propojení s tiskovou frontou | odeslání PDF přímo na tiskárnu nebo do RIP | C |

### 4.3 Administrátor

| Funkce | Popis | Priorita |
|---|---|---|
| Přehled obratu a provizí | podle měsíců, měst a tiskáren, export CSV | A |
| Řešení sporů | stav „reklamace“, komunikace se všemi stranami, záznam do auditu | A |
| Ověření tiskárny | kontrola IČO, bankovního účtu (seznam zveřejněných účtů), dokladu oprávnění | A |
| Automatické mazání souborů | po X dnech od vyzvednutí, nastavitelné | A |
| Hromadná sdělení | e-mail tiskárnám (změna podmínek s předstihem dle P2B) | B |
| Hodnocení a moderace | správa recenzí, nahlášený obsah (DSA) | B |

---

## 5. Zdroje cen hostingu

- Hetzner – oznámení nových tarifů CX: https://www.hetzner.com/news/new-cx-plans
- Srovnání cen Hetzner Cloud: https://cloudtally.eu/hetzner-cloud-prices, https://eucloudcost.com/providers/hetzner, https://trackvps.com/hetzner-cloud-pricing, https://stackrates.ai/hosting/hetzner
- VEDOS VPS ON: https://vedos.cz/en/vps-on, https://kb.vedos.cz/en/servery-manual, https://najdihosting.cz/vps-hosting-vykon, https://hostingy.net/firmy/vedos-cz
- Forpsi: https://forpsi.com/virtual, https://forpsi.com/virtual/docker, https://hostingy.net/firmy/forpsi-com, https://whtop.com/plans/forpsi.com/144160
- DigitalOcean: https://www.digitalocean.com/pricing/droplets, https://betterstack.com/community/guides/web-servers/digitalocean-review, https://temperstack.com/plans/digitalocean
- Render: https://render.com/pricing.md, https://render.com/docs/compute-plans

Oficiální stránky poskytovatelů nebylo možné z tohoto prostředí přímo načíst; údaje vycházejí z výsledků vyhledávání a srovnávačů a je nutné je ověřit.
