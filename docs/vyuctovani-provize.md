# Dělení platby: provize CMYK.cz a výnos tiskárny

## 1. Zadání

Zákazník platí kartou nebo QR převodem a peníze mají jít tiskárně. Platforma má z každé objednávky provizi 10 % (sazbu nastavuje provozovatel, globálně i pro jednotlivé tiskárny). Cílem je, aby tiskárně **nechodily faktury na drobné částky** (provize z objednávky za 100 Kč je 10 Kč).

## 2. Navržené řešení – „konto tiskárny“ se započtením

Každá tiskárna má u platformy **konto** (účetní evidence vzájemných pohledávek). Kladný zůstatek znamená přeplatek ve prospěch tiskárny, záporný dluh vůči platformě.

| Událost | Zápis na kontě | Tok peněz |
|---|---|---|
| Objednávka zaplacena (karta i QR) | − provize objednávky | – |
| Objednávka se slevou hrazenou platformou (kupón CMYK.cz, uvítací sleva za doporučení, čerpání zákaznického kreditu) | + výše slevy | – (platforma slevu tiskárně dorovná započtením) |
| **Platba kartou** | + částka stržená platební bránou | Brána s rozdělením platby (split payment) z platby zákazníka **ihned strhne vše, co tiskárna dluží** (provize této objednávky a případný starší dluh, nejvýše celou platbu) a zbytek pošle tiskárně. |
| **Platba QR převodem** | – | Celá částka jde na účet tiskárny; provize zůstává na kontě jako dluh. |
| Předplacení kreditu tiskárnou | + předplacená částka | Tiskárna pošle částku na účet platformy (QR s VS tiskárny). |
| Nákup propagace (TOP pozice, zvýraznění) | − cena propagace | hradí se z konta (do výše úvěrového limitu) |
| Storno zaplacené objednávky | + vrácená provize, − vrácená sleva, − částka stržená bránou (vrací se zákazníkovi) | celé zaplacení se vrací zákazníkovi |
| Uznaná reklamace s částečným vrácením | + poměrná část provize | tiskárna vrací zákazníkovi částku dle rozhodnutí |
| Úhrada měsíčního vyúčtování | + uhrazená částka | tiskárna → platforma |
| Výplata přeplatku | − vyplacená částka | platforma → tiskárna |

### Měsíční vyúčtování

Jednou měsíčně provozovatel vystaví každé tiskárně **jedno vyúčtování** (souhrnný doklad za provize a propagaci). Obsahuje provize, propagaci, slevy hrazené platformou, částky již stržené bránou, předplatné a zůstatek konta ke konci měsíce.

- Pokud je dluh **nižší než práh** (výchozí 300 Kč, nastavitelné), nic se nefakturuje k úhradě. Vyúčtování má stav „vyrovnáno“ a dluh se převádí do dalšího měsíce, kde se zpravidla započte s nejbližší platbou kartou.
- Pokud dluh práh **přesáhne**, vyúčtování obsahuje výzvu k úhradě s QR kódem (stav „k úhradě“).
- Tiskárna se může fakturám k úhradě vyhnout úplně: buď má dostatek objednávek placených kartou, nebo si předplatí kredit.

### Proč tento model

1. **Žádné drobné faktury.** Provize z plateb kartou se vybírá automaticky. Provize z QR plateb se sčítá a fakturuje teprve nad prahem.
2. **Platforma nepřijímá peníze zákazníků.** Při QR platbě jdou peníze přímo tiskárně. Při platbě kartou dělí platbu licencovaná platební brána, takže provozovatel nepotřebuje vlastní licenci podle zákona č. 370/2017 Sb., o platebním styku. Tento závěr je nutné ověřit u konkrétního poskytovatele brány a jeho smluvního modelu.
3. **Úvěrové riziko je omezené** limitem dluhu (výchozí 1 000 Kč). Nad limit nelze kupovat propagaci a nesplacené vyúčtování lze řešit pozastavením profilu.
4. **Přehlednost pro tiskárnu.** V administraci vidí každý pohyb, zůstatek a vyúčtování. U každé objednávky placené kartou vidí, kolik brána strhla a kolik přijde na účet.

## 3. Příklady (provize 10 %)

**A – platba kartou, bez dluhu.** Objednávka 150 Kč: provize −15 Kč, brána strhne 15 Kč, tiskárně přijde 135 Kč. Zůstatek konta 0 Kč.

**B – QR platby a pak karta.** Tři QR objednávky po 80 Kč: dluh −24 Kč. Následná platba kartou 200 Kč: provize −20 Kč, brána strhne 44 Kč, tiskárně přijde 156 Kč. Zůstatek 0 Kč.

**C – jen QR platby.** Za měsíc 20 QR objednávek po 100 Kč = dluh 200 Kč. Je to méně než práh 300 Kč, proto vyúčtování „vyrovnáno“ a dluh se převádí. Pokud v dalším měsíci dluh dosáhne 300 Kč a více, vyúčtování vyzve k úhradě.

**D – sleva hrazená platformou.** Kupón CMYK.cz −30 Kč na objednávku 400 Kč: zákazník platí 370 Kč, provize se počítá z 400 Kč (40 Kč). Na kontě: −40 Kč a +30 Kč, tedy čistě −10 Kč. Tiskárna tak o slevu platformy nepřichází.

**E – propagace z předplaceného kreditu.** Předplacení 1 000 Kč, TOP pozice 490 Kč, zůstatek +510 Kč. Následující provize se odečítají z kreditu a brána nestrhává nic, dokud není kredit vyčerpán.

## 4. Implementace v demu

- `src/ledger.js` – zápisy na konto, výpočet stržené částky při platbě kartou, storna, reklamace, limit dluhu.
- `src/routes/admin.js` – měsíční vyúčtování (jednotlivě i hromadně), práh, úhrada, storno, ruční zápisy (úprava, předplatné, výplata), přehled kont.
- `src/routes/printer.js` – konto tiskárny, QR pro předplacení, nákup propagace.
- Platební brána a bankovní výpis jsou v demu simulované.

## 5. Otevřené otázky k ověření (právní a daňové)

1. **Platební brána s rozdělením platby** – dostupnost pro české tiskárny, onboarding (KYC) tiskáren, kdo nese poplatek brány, smluvní model. Je nutné ověřit u konkrétních poskytovatelů, například Stripe Connect, GoPay, Comgate nebo Adyen for Platforms.
2. **DPH** – zda je provize 10 % počítána z ceny včetně DPH a zda se k ní DPH připočítává. Dále vznik daňové povinnosti u předplaceného kreditu: přijetí úplaty před uskutečněním plnění podle § 21 zákona č. 235/2004 Sb., o dani z přidané hodnoty. Dále forma souhrnného daňového dokladu a daňový režim slev hrazených platformou (úplata od třetí osoby). **Doporučuji konzultaci s daňovým poradcem.**
3. **Započtení vzájemných pohledávek** (obecně § 1982 a násl. zákona č. 89/2012 Sb., občanský zákoník) – výslovně jej sjednat ve smlouvě s tiskárnou včetně prahu, limitu dluhu a pravidel pro storna a reklamace.
4. **Předplacený kredit tiskárny** slouží jen k úhradě služeb provozovatele (provize, propagace), nikoli k platbám třetím osobám. Je nutné ověřit, že nejde o vydávání elektronických peněz ani o platební službu ve smyslu zákona č. 370/2017 Sb., o platebním styku.
5. **Kredit zákazníka** (věrnostní program, doporučení) je sleva poskytovaná platformou, nikoli peněžní prostředky zákazníka; v podmínkách uvést, že jej nelze vyplatit v hotovosti, a stanovit pravidla jeho zániku.
