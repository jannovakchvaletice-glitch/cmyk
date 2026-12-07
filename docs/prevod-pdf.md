# Převod dokumentů do PDF – lze to udělat jednodušeji v Pythonu?

## Stručná odpověď

**Ne podstatně.** Python sám o sobě dokumenty Word, Excel ani PowerPoint vykreslovat neumí. Všechny použitelné „pythonové“ cesty buď volají LibreOffice (stejně jako současné řešení), nebo Microsoft Word, nebo externí placenou službu. Přidat Python by znamenalo druhé běhové prostředí vedle Node.js bez věcného zisku.

U tiskárny navíc záleží na tom, aby PDF **vypadalo stejně jako dokument v programu Word** a mělo **stejný počet stran**, protože z počtu stran se počítá cena. Knihovny, které převádějí jen obsah (pandoc, mammoth + WeasyPrint), mění rozvržení stránek, a proto jsou nepoužitelné.

## Srovnání možností

| Možnost | Jak funguje | Věrnost rozvržení | Provoz | Vhodnost |
|---|---|---|---|---|
| **Současné řešení: LibreOffice headless** (volání z Node.js, fronta) | LibreOffice vykreslí dokument a uloží PDF | dobrá; u složitých DOCX drobné rozdíly (písma, číslování) | potřebuje cca 1–2 GB RAM, start každého převodu 2–5 s | **vhodné pro demo a pilotní provoz** |
| `unoserver` (Python) | trvale běžící LibreOffice, převod přes síťové volání | stejná jako LibreOffice | rychlejší (bez startu na každý soubor) | **doporučené vylepšení pro ostrý provoz**; lze volat i z Node.js příkazem `unoconvert` |
| Gotenberg (Docker kontejner s HTTP API) | LibreOffice a Chromium v samostatné službě | stejná jako LibreOffice | izolace od aplikace, snadné škálování, omezení paměti | **doporučené pro ostrý provoz** (bezpečnost: nedůvěryhodné soubory se zpracovávají mimo aplikaci) |
| `docx2pdf` (Python) | ovládá nainstalovaný Microsoft Word | nejvyšší u DOCX | jen Windows nebo macOS s licencí Word; na linuxovém serveru nefunguje | nevhodné |
| pandoc, mammoth + WeasyPrint | převádí obsah, rozvržení skládá znovu | nízká (jiné zalomení, jiný počet stran) | jednoduchý | **nevhodné** – chybná cena i výsledek tisku |
| Cloudové API (např. CloudConvert, ConvertAPI, Adobe PDF Services, Microsoft Graph) | převod na serverech poskytovatele | vysoká (Microsoft Graph je nejblíže programu Word) | platí se za převod; dokumenty opouštějí platformu | možné jako volitelná „přesná“ cesta; nutná smlouva o zpracování osobních údajů (GDPR) a posouzení předávání dat |

Obrázky (JPG, PNG) a počítání stran PDF jsou v Node.js (pdf-lib) stejně jednoduché jako v Pythonu (Pillow, pypdf), takže ani zde přechod nic nepřináší.

## Doporučení

1. **Ponechat převod přes LibreOffice.** Pro ostrý provoz jej přesunout do samostatné služby: Gotenberg nebo unoserver s omezenou pamětí a časovým limitem. Aplikace pak jen posílá soubor a přijímá PDF.
2. **Náhled pro zákazníka je povinnou součástí objednávky.** Je v aplikaci: náhled PDF, počet stran, výběr rozsahu stran, rozpoznané barevné strany. Zákazník tak vidí přesně to, co se bude tisknout.
3. V nápovědě doporučit nahrávat **PDF** – je to nejspolehlivější formát a převod odpadá.
4. Rozpoznání barevných stran používá nástroj `pdftoppm` (balík poppler-utils). Vykreslí strany v nízkém rozlišení a hledá barevné pixely. Je doplněn v `Dockerfile`.
