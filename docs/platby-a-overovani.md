# Ověřování plateb („zaplaceno“) a platby ve velkém objemu

Interní analýza k otázce: jak spolehlivě zjistit, že objednávka placená QR platbou na účet tiskárny je skutečně zaplacena, a jak navrhnout platby pro tisíce transakcí denně.

> Upozornění: dokument obsahuje technický a obchodní rozbor. Údaje o konkrétních bankovních API, lhůtách a licencích je třeba před spuštěním ověřit u poskytovatelů a v aktuálním znění předpisů; místa, kde si nejsem jistý, jsou výslovně označena „ověřit“.

---

## 1. Zadání

1. Při QR platbě jdou peníze **přímo na účet tiskárny**. Platforma je nevidí. Kdo a jak potvrdí stav „zaplaceno“ a jak zabránit tomu, aby tiskárna platbu zatajila a vyhnula se provizi?
2. Jak navrhnout platební část tak, aby zvládla **tisíce plateb** (denně) bez ruční práce.

---

## 2. Relevantní právní rámec (přehled, k ověření)

- **Zákon č. 370/2017 Sb., o platebním styku** – kdo smí přijímat a převádět cizí peníze. Pokud by platforma přijímala platby zákazníků na svůj účet a následně je přeposílala tiskárnám, šlo by s vysokou pravděpodobností o poskytování platební služby (převod peněžních prostředků), k němuž je nutné oprávnění ČNB. Zákon obsahuje výjimku pro obchodní zástupce jednající jménem jen jedné strany – její použitelnost na model tržiště je sporná a v praxi ji ČNB vykládá úzce (**ověřit**, ideálně předběžným dotazem u ČNB).
  - **Důsledek pro návrh:** platforma peníze zákazníků **nedrží**. Buď jdou přímo tiskárně (QR), nebo přes **licencovanou platební bránu** s funkcí rozdělení platby (split / marketplace), kde peníze drží a rozděluje licencovaná instituce.
- **Služba informování o platebním účtu (AIS)** a **služba nepřímého dání platebního příkazu (PIS)** podle téhož zákona (transpozice směrnice PSD2). Čtení pohybů na účtu tiskárny přes cizí aplikaci smí provádět jen oprávněný poskytovatel AIS – platforma tedy využije licencovaného agregátora, nebo bankovní API, ke kterému tiskárna sama vydá přístupový token ke svému účtu.
- **Nařízení Evropského parlamentu a Rady (EU) 2024/886** o okamžitých úhradách v eurech – pro ČR (měna CZK) se týká především eurových plateb a lhůty pro státy mimo eurozónu jsou posunuté (**ověřit**). Okamžité platby v CZK jsou v ČR dostupné již nyní v systému CERTIS, avšak ne každá banka je provádí za všech okolností okamžitě.
- **Zákon č. 89/2012 Sb., občanský zákoník** – smluvní vztah s tiskárnou (obchodní podmínky pro tiskárny): povinnost evidovat platby v systému, smluvní pokuta za obcházení provize (§ 2048 a násl. zákona č. 89/2012 Sb., občanský zákoník), právo na audit.
- **Zákon č. 110/2019 Sb., o zpracování osobních údajů**, a **nařízení (EU) 2016/679 (GDPR)** – výpisy z účtu obsahují osobní údaje plátců; platforma smí zpracovat jen pohyby potřebné k párování (VS, částka, datum) a zbytek nesmí ukládat.

---

## 3. Jak dnes funguje „zaplaceno“ v testovací verzi

| Cesta | Kdo potvrzuje | Spolehlivost |
|---|---|---|
| Platba kartou (simulace brány) | brána → webhook | vysoká (brána je zdroj pravdy) |
| QR → tiskárna klikne „Platba přijata“ | tiskárna | nízká – závisí na poctivosti tiskárny |
| QR → import CSV výpisu (`/api/printer/bank-import`) | tiskárna nahraje výpis, systém páruje podle VS a částky | střední – tiskárna může výpis neodeslat |
| QR → simulace bankovní notifikace (demo) | systém | jen pro testování |

Variabilní symbol je nově **jednoznačný v celé platformě** (`1` + ID objednávky doplněné na 9 číslic; dobití konta tiskárny má prefix `9`). Předchozí generování z času mohlo při souběžných objednávkách vytvořit duplicitu.

---

## 4. Možnosti ověření QR platby na účet tiskárny

### 4.1 Varianta A – ruční potvrzení tiskárnou (stávající)
- **Výhody:** nulové náklady, funguje s jakoukoli bankou.
- **Nevýhody:** tiskárna může platbu nepotvrdit, objednávku „zrušit“ a vyřídit zákazníka mimo systém → provize se nevyúčtuje. Zákazník čeká na ruční akci.
- **Použití:** jen jako záložní cesta a pro malé tiskárny v začátku.

### 4.2 Varianta B – automatický import výpisů přímo z banky tiskárny
- Tiskárna v administraci zadá **token pro čtení účtu** (např. Fio banka nabízí API s tokenem jen pro čtení, vydaným samotným majitelem účtu; jiné banky obdobná firemní API – dostupnost, cena a limity dotazů **ověřit** u jednotlivých bank).
- Plánovač každých několik minut stáhne nové pohyby a páruje: **VS + částka (± tolerance 0 Kč) + měna**; neshoda částky → stav „částečně zaplaceno / přeplatek“ k ručnímu řešení.
- **Výhody:** levné, téměř v reálném čase, bez zásahu tiskárny.
- **Nevýhody:** různé API každé banky; tiskárna může token zneplatnit (→ systém to pozná a upozorní provozovatele); právní otázka, zda takové stahování provádí platforma „jménem“ majitele účtu na základě jeho tokenu, nebo již jde o AIS vyžadující licenci (**ověřit** – bezpečnější je varianta C).

### 4.3 Varianta C – licencovaný agregátor (AIS dle zákona č. 370/2017 Sb.)
- Tiskárna jednou udělí souhlas ve své bance přes licencovaného poskytovatele AIS; platforma dostává pohyby přes jednotné API pro většinu českých bank.
- Souhlas je třeba periodicky obnovovat (v praxi zpravidla po 180 dnech – **ověřit** u zvoleného poskytovatele); systém tiskárnu včas upozorní.
- **Výhody:** jedna integrace pro všechny banky, právně čisté.
- **Nevýhody:** měsíční poplatek / poplatek za účet; závislost na třetí straně.

### 4.4 Varianta D – platba přes bankovní tlačítko (PIS / „pay by bank“) s rozdělením
- Zákazník zaplatí z internetového bankovnictví přes licencovanou bránu (PIS), brána vrátí potvrzení **okamžitě webhookem**. Pokud brána umí rozdělit platbu, odvede provizi platformě a zbytek tiskárně.
- **Výhody:** stav „zaplaceno“ je spolehlivý okamžitě; levnější než karta; řeší i provizi (není co vymáhat).
- **Nevýhody:** poplatek brány; ne všechny brány umí split pro tržiště v CZK (**ověřit** nabídky).

### 4.5 Ochrana proti obcházení provize (platí pro všechny varianty s QR)
1. **Tlačítko pro zákazníka „Zaplatil(a) jsem“** – zákazník po odeslání QR platby potvrdí úhradu. Pokud tiskárna objednávku zruší nebo nechá propadnout, přestože zákazník tvrdí úhradu, vznikne automaticky **případ k prověření** (spor) u provozovatele.
2. **Výdej přes kód** – výdej se potvrzuje kódem z e-mailu/štítku zákazníka. Stav „vyzvednuto“ bez stavu „zaplaceno“ systém nesmí připustit (nutno ověřit ve stavovém automatu a případně doplnit); „vyzvednuto“ tedy implikuje platbu a provize se zaúčtuje vždy.
3. **Hodnocení jen po vyzvednutí** – tiskárna, která vyřizuje mimo systém, přichází o hodnocení a o pozici v nabídkách.
4. **Detekce anomálií** – podíl zrušených objednávek po přijetí, rozdíl mezi QR a kartou, objednávky stejného zákazníka zrušené a opakované; výstup do konzole provozovatele.
5. **Kontrolní objednávky** a **smluvní pokuta** v obchodních podmínkách pro tiskárny (§ 2048 zákona č. 89/2012 Sb., občanský zákoník), s právem platformy požadovat výpis z účtu k vybraným VS.
6. **Ekonomická motivace:** u karty/PIS se provize strhává automaticky; u QR vzniká dluh na kontě. Doporučuji u QR nabídnout tiskárnám *nižší* minimum pro vyúčtování jen tehdy, mají-li zapnutý automatický import (B nebo C) – tím se vyplatí poctivost.

### 4.6 Doporučení
- **Fáze pilotu (desítky objednávek denně):** A + CSV import + „Zaplatil(a) jsem“ + výdejní kód.
- **Fáze růstu:** C (agregátor) jako standard pro QR; B jako levnější volba pro tiskárny s bankou, která má API pro majitele účtu.
- **Cílový stav:** D (pay-by-bank se split) jako hlavní metoda, karta jako druhá, QR na účet tiskárny jen jako doplněk pro tiskárny bez brány.

---

## 5. Platby ve velkém objemu (tisíce denně)

### 5.1 Datový model
Dnes jsou údaje o platbě součástí tabulky `orders`. Pro objem a audit je nutné oddělit:

- `payments` – každý **pokus** o platbu (metoda, poskytovatel, externí ID, částka, stav: `created → pending → succeeded | failed | expired`, časy).
- `payment_events` – každá přijatá notifikace (webhook, řádek výpisu) v **nezměněné podobě** s jedinečným klíčem `(poskytovatel, externí_id_události)` → zpracování je **idempotentní** (opakované doručení nic nezdvojí).
- `refunds`, `chargebacks` – vratky a reklamace karetních plateb samostatně, s vazbou na účetní deník (konto tiskárny).
- `bank_transactions` – importované pohyby z účtů tiskáren (jen VS, částka, datum, protiúčet zkráceně / hash), stav párování `matched | unmatched | ambiguous | ignored`.

### 5.2 Zpracování
1. **Webhook přijmout a hned potvrdit** (zápis do `payment_events`, odpověď 200), vlastní zpracování až **ve frontě** (worker) – brána neopakuje doručení kvůli pomalé odpovědi.
2. **Ověření podpisu** každé notifikace (HMAC/podpis brány) a kontrola částky a měny proti objednávce.
3. **Párování** řádků výpisu: přesná shoda VS → objednávka; pak kontrola částky; neshody do fronty „k ručnímu řešení“ v konzoli provozovatele.
4. **Denní odsouhlasení** (rekonciliace): součet úspěšných plateb dle brány vs. součet v systému; rozdíly jako úkol provozovateli.
5. **Vypršení:** neuhrazené objednávky se po `pending_cancel_hours` zruší (již implementováno); platba došlá po zrušení → automaticky stav „přijato po zrušení“ a nabídka obnovení objednávky nebo vrácení.
6. **Účetní export** (ISDOC / CSV pro účetní program) – měsíční vyúčtování provize již existuje; doplnit export pohybů konta.

### 5.3 Infrastruktura
- Přechod z SQLite na **PostgreSQL** (souběžné zápisy, transakce přes více instancí, zálohy s obnovou k okamžiku).
- Aplikační server ve **více instancích** za vyvažovačem; plánovač a workery fronty jako samostatné procesy (jediná instance plánovače, nebo zámek v databázi).
- **Monitoring:** počet nespárovaných plateb, zpoždění fronty, chybovost webhooků, rozdíly rekonciliace – s upozorněním.
- Klíče k bankovním API a bráně v trezoru tajemství, nikdy v databázi v čitelné podobě.

### 5.4 Řádový odhad objemu
Při 5 000 objednávkách denně jde o přibližně 5 000–10 000 zápisů plateb a událostí denně, tj. jednotky událostí za minutu v průměru a desítky ve špičce. To PostgreSQL na jednom středně silném serveru zvládne s velkou rezervou; úzkým místem bude spíše převod dokumentů do PDF (řeší samostatný dokument `prevod-pdf.md`), nikoli platby.

---

## 6. Rizika
- **Licence:** jakékoli držení peněz zákazníků platformou bez oprávnění ČNB je zásadní regulatorní riziko – proto model „peníze nikdy přes účet platformy“ (kromě vlastní provize a dobití konta tiskárny, což je platba za služby platformy).
- **AIS bez licence:** stahování výpisů tiskáren tokenem bez licencovaného prostředníka může být posouzeno jako poskytování AIS – před spuštěním varianty B ověřit.
- **Ochrana osobních údajů:** výpisy obsahují jména plátců a čísla účtů – ukládat jen nezbytné údaje, ostatní hned zahodit.
- **Spory a chargebacky:** u karet může zákazník platbu reklamovat až po měsících; konto tiskárny musí umět jít do záporu a provize se musí vracet (implementováno jako `refund`, `partial refund`).
- **Závislost na bráně:** mít připravenou druhou bránu nebo alespoň QR jako nouzový režim.

## 7. Co je v testovací verzi upraveno
- Jednoznačný variabilní symbol objednávky odvozený z ID (`src/routes/public.js`, funkce `orderVs`), index nad VS (`src/db.js`).
- Ostatní body (tabulka `payments`, fronta webhooků, tlačítko „Zaplatil(a) jsem“, výdejní kód, agregátor) jsou navrženy, implementace po rozhodnutí o variantě.
