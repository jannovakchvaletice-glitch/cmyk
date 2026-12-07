# CMYK.cz – přepočet obchodního modelu

> Interní podklad. Veškerá čísla níže jsou **modelové předpoklady**, nikoli zjištěná tržní data. Hodnoty označené „ověřit“ je nutné před rozhodnutím potvrdit (nabídky platebních bran, statistiky MŠMT, ceníky tiskáren).

## 1. Zadání

Provozovatel platformy zprostředkovává objednávky tisku k vyzvednutí mezi zákazníky (primárně studenty ve velkých městech) a tiskárnami. Platba probíhá výhradně kartou nebo QR převodem **přímo na účet tiskárny**; provozovatel tiskárnám **měsíčně fakturuje provizi 5 %** z realizovaného tisku. Otázka: je model ekonomicky životaschopný a jak jej upravit.

## 2. Jednotková ekonomika jedné objednávky

Studentské zakázky jsou malé. Modelové průměrné hodnoty objednávky (AOV):

| Scénář | Příklad zakázky | AOV | Provize 5 % |
|---|---|---:|---:|
| A – drobný tisk | podklady na seminář, ~25 listů ČB | 80 Kč | **4,00 Kč** |
| B – typický | skripta/seminárka s kroužkovou vazbou | 150 Kč | **7,50 Kč** |
| C – větší | barevná prezentace, diplomová práce | 300 Kč | **15,00 Kč** |

**Poplatky za karetní platbu** nese v zadaném modelu tiskárna (peníze jdou na její účet). Při ilustrativním sazebníku 1,2 % + 2 Kč za transakci (ověřit u konkrétních bran) činí poplatek 2,96 Kč u scénáře A, 3,80 Kč u B a 5,60 Kč u C – tedy **74 %, 51 % resp. 37 % výše provize**. Pevná složka poplatku malé zakázky výrazně prodražuje; tiskárny budou zákazníky tlačit k QR platbě, která je bezplatná, ale pomalejší (čekání na připsání) a vyžaduje párování plateb.

## 3. Fixní náklady a bod zvratu

Modelové měsíční fixní náklady provozovatele (ilustrativní):

| Položka | Úsporná varianta | Růstová varianta |
|---|---:|---:|
| Hosting, zálohy, e-mailová služba, doména | 2 000 Kč | 5 000 Kč |
| Účetnictví, právní služby (rozpočteno) | 3 000 Kč | 10 000 Kč |
| Marketing (studentské kanály, univerzity) | 10 000 Kč | 40 000 Kč |
| Podpora a vývoj (částečný úvazek) | – | 50 000 Kč |
| **Celkem** | **15 000 Kč** | **105 000 Kč** |

Potřebný počet objednávek měsíčně k pokrytí fixních nákladů (fixní náklady ÷ výnos na objednávku):

| Výnos na objednávku | Úsporná varianta | Růstová varianta |
|---|---:|---:|
| 4,00 Kč (5 % z 80 Kč) | 3 750 | 26 250 |
| 7,50 Kč (5 % z 150 Kč) | 2 000 | 14 000 |
| 15,00 Kč (5 % z 300 Kč) | 1 000 | 7 000 |
| 12,50 Kč (5 % ze 150 Kč + servisní poplatek 5 Kč) | 1 200 | 8 400 |
| 16,50 Kč (5 % ze 150 Kč + servisní poplatek 9 Kč) | 909 | 6 364 |

## 4. Velikost trhu (hrubý odhad)

Předpoklad: cca 300 000 studentů vysokých škol v ČR (**ověřit** v aktuálních datech MŠMT), koncentrovaných v Praze, Brně, Ostravě, Olomouci, Plzni, Hradci Králové, Liberci a Českých Budějovicích. Sezónnost: zkouškové období a odevzdávání prací (prosinec–leden, duben–červen) silné, léto téměř nulové – počítáno s 9 aktivními měsíci.

| Podíl studentů objednávajících v daném měsíci | Objednávky/měsíc (1 obj./uživatele) | Provize/měsíc při AOV 150 Kč | Provize/rok (9 měsíců) | S poplatkem 9 Kč/rok |
|---|---:|---:|---:|---:|
| 2 % | 6 000 | 45 000 Kč | 405 000 Kč | 891 000 Kč |
| 5 % | 15 000 | 112 500 Kč | 1 012 500 Kč | 2 227 500 Kč |
| 10 % | 30 000 | 225 000 Kč | 2 025 000 Kč | 4 455 000 Kč |

**Závěr k samotné 5% provizi:** i při velmi úspěšné penetraci (5 % všech studentů každý měsíc) dosahuje roční výnos řádově 1 mil. Kč. Pokryje úsporný provoz, nikoli tým s mzdami. Model „5 % a nic víc“ je **na hraně životaschopnosti**.

## 5. Slabá místa zadaného modelu

1. **Měsíční fakturace provize** – u menší tiskárny (např. 60 objednávek × 7,50 Kč = 450 Kč/měsíc) převýší náklady na fakturaci, párování a upomínání samotnou částku. Vzniká úvěrové riziko vůči tiskárnám a nutnost vymáhání.
2. **Platba „na účet tiskárny“ kartou** předpokládá, že každá tiskárna má vlastní smlouvu s platební bránou – zásadní bariéra při náboru tiskáren. Zprostředkování plateb přes účet provozovatele by naopak mohlo být poskytováním platebních služeb (viz bod 7).
3. **Pevné poplatky za kartu** u malých zakázek (bod 2).
4. **Problém „slepice a vejce“** – katalog bez tiskáren nepřitáhne studenty a naopak; nutné soustředit se nejdříve na 1–2 města.
5. **Sezónnost** – cash-flow v létě.

## 6. Doporučené úpravy modelu

| Opatření | Dopad | Poznámka |
|---|---|---|
| **Rozdělená platba (split payment) přes platební bránu s marketplace režimem** – peníze jdou tiskárně, provize se strhává automaticky | odpadá měsíční fakturace a vymáhání; tiskárna nepotřebuje vlastní bránu | vhodnost konkrétních poskytovatelů (např. Stripe Connect, GoPay, Comgate) **ověřit** – dostupnost split plateb pro CZ, ceník, onboarding (KYC) tiskáren |
| **Servisní poplatek zákazníka** 5–9 Kč za objednávku | při AOV 150 Kč zvyšuje výnos na objednávku z 7,50 na 12,50–16,50 Kč (+67 až +120 %) | celková cena včetně poplatku musí být zákazníkovi sdělena před odesláním objednávky |
| **Minimální provize** např. max(5 %; 3 Kč) | chrání před nulovou marží u drobných zakázek | |
| **Vyšší provize u expres zakázek** (např. 8 %) | expres má vyšší marži tiskárny | |
| **Prémiové služby pro tiskárny** (zvýraznění v nabídkách, statistiky) – paušál | stabilní výnos mimo sezónu | pozor na transparentnost řazení (bod 7) |
| **Vazby závěrečných prací** (pevná/termovazba, potisk desek) | AOV v řádu stovek Kč, silná sezóna | rozšířit katalog služeb – technicky připraveno |
| **Partnerství s univerzitami a studentskými spolky** | levnější akvizice | |

**Doporučená výchozí konfigurace pro pilot:** provize 5 % (min. 3 Kč) + servisní poplatek zákazníka 5 Kč, platby přes marketplace bránu s automatickým stržením provize, pilot v Praze a Brně, 10–15 tiskáren v okolí fakult.

## 7. Právní rizika k samostatnému posouzení

Následující body jsou pouze identifikací otázek; vyžadují samostatnou analýzu.

- **Platební služby:** pokud by platby zákazníků procházely účtem provozovatele, je nutné posoudit, zda nejde o poskytování platební služby podle zákona č. 370/2017 Sb., o platebním styku, a zda lze využít výjimku obchodního zástupce. Zadaný model (platba přímo tiskárně) a split payment přes licencovanou bránu toto riziko minimalizují.
- **Nařízení Evropského parlamentu a Rady (EU) 2019/1150 (P2B)** – podmínky pro tiskárny musí mimo jiné popsat hlavní parametry řazení nabídek (nejbližší / nejlevnější / nejrychlejší) a případné placené zvýhodnění.
- **Nařízení Evropského parlamentu a Rady (EU) 2022/2065 (DSA)** – povinnosti online platforem umožňujících uzavírání smluv se spotřebiteli na dálku, včetně ověření obchodníků; je třeba ověřit rozsah výjimek pro mikro a malé podniky. Registrace přes IČO s ověřením v ARES je v tomto směru vhodným základem.
- **Spotřebitelské smlouvy** – smluvní stranou tisku je tiskárna; platforma jako zprostředkovatel musí tuto skutečnost zákazníkovi jasně sdělit. Posoudit výluku z práva na odstoupení u plnění upraveného podle přání spotřebitele (§ 1837 zákona č. 89/2012 Sb., občanský zákoník).
- **GDPR** – nahrávané dokumenty (zejména závěrečné práce) obsahují osobní údaje; nutné vymezit role provozovatele a tiskárny (správce / zpracovatel / samostatní správci) a lhůtu automatického mazání souborů.
- **DPH** – vymezit, zda je provize 5 % počítána z ceny včetně DPH a zda se k ní DPH připočítává; sledovat obrat provozovatele vůči limitu pro povinnou registraci k DPH (aktuální výši ověřit).

## 8. Shrnutí

1. Samotná provize 5 % z malých studentských zakázek generuje 4–15 Kč na objednávku; pro úsporný provoz je třeba ~2 000 objednávek měsíčně, pro provoz s týmem ~14 000.
2. Měsíční fakturace provize je při těchto částkách administrativně neefektivní – doporučuji automatické strhávání provize platební bránou.
3. Kombinace provize a malého servisního poplatku zákazníka zhruba zdvojnásobuje výnos na objednávku a snižuje bod zvratu na polovinu.
4. Demo aplikace má sazbu provize nastavitelnou administrátorem globálně i individuálně pro každou tiskárnu; sazba se fixuje v okamžiku objednávky a měsíční fakturace je v konzoli připravena.
