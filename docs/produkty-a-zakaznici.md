# Další produkty tiskáren a udržení zákazníka

## 1. Další produkty tiskáren

Studentský tisk je vstupní produkt s nízkou hodnotou objednávky. Výnos platformy a tiskáren roste u produktů s vyšší cenou a u produktů, kde zákazník oceňuje jistotu termínu.

| Produkt | Typický zákazník | Hodnota zakázky | Stav v demu |
|---|---|---|---|
| **Závěrečné práce** (pevná vazba do desek, ražba písma, kapsa na CD/USB, více výtisků) | studenti před odevzdáním | vysoká (stovky Kč) | **implementováno**: režim „závěrečná práce“, pevná a termovazba, ražba, kapsa, hlídání termínu odevzdání |
| **Velkoformátový tisk** (plakáty, výkresy, plány A2–A0) | studenti architektury a stavebnictví, spolky, firmy | vysoká | **implementováno**: formáty A2–A0 v ceníku |
| **Laminace, barevné desky** | studenti, kanceláře | doplněk | **implementováno**: doplňkové služby s množstvím |
| **Skripta a podklady pro kroužky** (skupinová objednávka) | studijní skupiny, spolky | střední–vysoká | **implementováno**: skupinová objednávka s jednou platbou |
| Vizitky, letáky, pozvánky, svatební oznámení | podnikatelé, OSVČ, spolky, rodiny | střední–vysoká | zatím jako text „Další služby a produkty“ na profilu tiskárny; doporučuji samostatný produktový katalog se šablonami |
| Fotografie, kalendáře, fotoknihy | široká veřejnost, dárky (sezóna listopad–prosinec) | střední | dtto |
| Potisk textilu, samolepky, polepy | spolky, firmy, akce | vysoká | poptávkový formulář s nabídkou tiskárny (doporučeno) |
| Skenování a digitalizace | studenti, senioři, kanceláře | nízká–střední | doplňková služba (doporučeno) |
| 3D tisk | technické obory | střední | poptávkový režim (doporučeno) |
| Firemní účty (fakturace, více uživatelů, měsíční souhrn) | kanceláře, advokátní kanceláře, školy | opakovaná | doporučeno jako další krok (B2B) |

**Doporučení:** rozšířit platformu o dva režimy:
- **katalogový produkt** s pevnou cenou a parametry (vizitky 100 ks, plakát A2),
- **poptávka**, kdy tiskárna odpoví nabídkou ve zprávách a zákazník ji zaplatí (atypické zakázky).

B2B účty zmírňují sezónnost studentského tisku.

## 2. Jak zákazníka udržet

| Nástroj | Princip | Stav v demu |
|---|---|---|
| Zákaznický účet bez hesla | přihlášení odkazem z e-mailu, historie objednávek | implementováno |
| Opakování objednávky jedním klikem | stejné soubory a nastavení, dokud nejsou smazány | implementováno |
| Věrnostní kredit | X % (výchozí 2 %) z každé vyzvednuté objednávky jako sleva na další, čerpání max. 50 % ceny | implementováno |
| Doporuč kamarádovi | nový zákazník dostane slevu (výchozí 30 Kč), doporučující kredit (30 Kč) po vyzvednutí první objednávky | implementováno |
| Studentské akce tiskáren | ověření studenta podle školní e-mailové domény při přihlášení | implementováno |
| Akce tiskáren | „happy hours“ mimo špičku, sleva na první objednávku, slevové kódy, minimální hodnota | implementováno |
| Oblíbené tiskárny | rychlý výběr, označení v nabídkách | implementováno |
| Upozornění | e-mail vždy, SMS volitelně, oznámení v prohlížeči, připomínky vyzvednutí po 24 a 72 h | implementováno (SMS a e-mail v demu simulované) |
| Hodnocení jen z ověřených nákupů | důvěra, motivace tiskáren ke kvalitě | implementováno včetně odpovědi tiskárny a moderace |
| Hlídání termínu odevzdání | nabídky, které termín nestihnou, jsou označeny | implementováno |
| Sezónní připomínky | e-mail před termíny odevzdání prací a před zkouškovým | doporučeno; vyžaduje souhlas se zasíláním obchodních sdělení |
| Partnerství se studentskými spolky a fakultami | kódy pro členy, skupinové objednávky skript | doporučeno (obchodní činnost) |
| Předplatné „studentský balíček“ | např. 300 stran měsíčně za pevnou cenu u vybraných tiskáren | doporučeno k ověření poptávky |

**Pozor na náklady:** věrnostní kredit, uvítací slevy a odměny za doporučení hradí platforma ze své provize. Jejich parametry nastavuje provozovatel v konzoli. Výchozí hodnoty jsou nastavené tak, aby průměrná objednávka zůstala pro platformu zisková; viz `obchodni-model.md`.
