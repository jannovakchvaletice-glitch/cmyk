# Bezplatné ladicí nasazení

## 1. Zadání
Zpřístupnit testovací verzi na veřejné adrese **bez nákladů**, za účelem ladění a předvedení (nikoli ostrý provoz).

## 2. Omezující podmínky aplikace
Aplikace není statický web. Ke svému běhu potřebuje:
- trvale běžící proces Node.js 22 (Express) s místní databází SQLite (`node:sqlite`),
- **LibreOffice** (převod Word/Excel/PowerPoint do PDF) a **poppler** (`pdftoppm`, rozpoznání barevných stran),
- trvalé úložiště pro nahrané soubory a databázi,
- plánovač úloh (připomínky, rušení neuhrazených objednávek, mazání po době uchování).

Z toho plyne, že **Cloudflare Workers / Pages ani Netlify aplikaci bez přepsání neprovozují** – jde o prostředí pro statické stránky a krátké funkce bez LibreOffice a bez místního disku. Cloudflare nabízí i kontejnery, ty však (dle dostupných informací) nejsou zdarma – **ověřit**.

## 3. Varianty

| Varianta | Cena | Výhody | Nevýhody |
|---|---|---|---|
| **A. Vlastní počítač + Cloudflare Quick Tunnel** (doporučeno pro ladění) | 0 Kč, bez účtu, bez domény | spuštění během minut, HTTPS, plný výkon počítače, data zůstávají u Vás | běží jen při zapnutém počítači; adresa `*.trycloudflare.com` je náhodná a mění se po restartu tunelu; Cloudflare ji určuje jen pro testování |
| **B. Oracle Cloud Always Free + tunel Cloudflare** | 0 Kč (registrace vyžaduje platební kartu – **ověřit**) | běží nepřetržitě; ARM server 2 OCPU / 12 GB RAM v rámci Always Free (limit snížen v roce 2026) | složitější nastavení; Oracle může nečinné či nadlimitní instance zastavit; pro trvalou adresu je třeba vlastní doména v Cloudflare |
| **C. Render (bezplatná webová služba)** | 0 Kč | jednoduché nasazení z GitHubu přes Dockerfile | **nevhodné**: souborový systém je dočasný – databáze SQLite i nahrané soubory se smažou při každém restartu, uspání (po 15 min nečinnosti) i nasazení; probuzení trvá až minutu |

### Doporučení
- **Nyní (ladění):** varianta A – nejrychlejší a bez rizika ztráty dat.
- **Po výběru názvu a domény:** varianta B nebo malý placený server (viz návrh hostingu v `docs/navrh-rozvoje.md`) s pojmenovaným tunelem Cloudflare na vlastní doméně.

## 4. Postup – varianta A (Windows, Docker Desktop)

1. Nainstalujte **Docker Desktop** (zdarma pro malé organizace – licenční podmínky **ověřit**) a **Git**.
2. Stáhněte repozitář (větev `claude/relaxed-ramanujan-aua682`):
   ```
   git clone -b claude/relaxed-ramanujan-aua682 https://github.com/jannovakchvaletice-glitch/cmyk.git
   cd cmyk
   ```
3. Zvolte heslo pro testery a spusťte (PowerShell):
   ```
   $env:BASIC_AUTH="tester:Zvolte-Silne-Heslo"
   docker compose -f docker-compose.ladeni.yml up --build
   ```
   První sestavení trvá několik minut (stahuje se LibreOffice).
4. V logu služby `tunnel` vyhledejte řádek s adresou `https://….trycloudflare.com` – to je veřejná adresa. Prohlížeč se zeptá na jméno a heslo z kroku 3.
5. Místně je aplikace dostupná i na `http://localhost:3000`.
6. Ukončení: `Ctrl+C`, případně `docker compose -f docker-compose.ladeni.yml down`. Data zůstávají ve svazku `cmyk-data`; úplné smazání včetně dat: `docker compose -f docker-compose.ladeni.yml down -v`.

Demo účty (admin, tiskárny, studentský zákazník) se založí automaticky při prvním spuštění – viz `README.md`.

## 5. Zabezpečení ladicí verze
- **Heslo pro celý web** (`BASIC_AUTH=uzivatel:heslo`): bez něj by kdokoli s adresou mohl vstoupit, a protože testovací verze zobrazuje přihlašovací odkazy přímo na obrazovce (e-maily se neodesílají), mohl by se přihlásit jako libovolný zákazník. Soubor `docker-compose.ladeni.yml` bez nastaveného hesla nespustí.
- **Skrytí před vyhledávači** (`NOINDEX=1`, hlavička `X-Robots-Tag`).
- **Žádné skutečné e-maily, SMS ani platby** – vše se jen zapisuje do „Odeslaných zpráv“ v konzoli provozovatele; platby jsou simulované.
- Výchozí hesla demo účtů (`admin1234`, `demo1234`) jsou veřejně v README – za heslem `BASIC_AUTH` to pro ladění postačí; před jakýmkoli širším zpřístupněním je změňte.
- **Nenahrávejte skutečné osobní údaje ani dokumenty klientů** – jde o testovací prostředí bez smluvního zajištění zpracování (čl. 28 nařízení (EU) 2016/679, obecné nařízení o ochraně osobních údajů).
- Cloudflare v roce 2026 zavedl i ochranu Quick Tunnelu ověřením e-mailem; přesnou syntaxi a podmínky je třeba **ověřit** v dokumentaci Cloudflare. Heslo v aplikaci funguje nezávisle na tom.

## 6. Technické poznámky
- Za tunelem nastavuje compose `TRUST_PROXY=loopback,uniquelocal` (požadavky přicházejí z kontejneru tunelu v interní síti Dockeru) a `COOKIE_SECURE=1`.
- Ochrana proti CSRF nyní za důvěryhodnou proxy přijímá i veřejný název hostitele z hlavičky `X-Forwarded-Host`.
- Aplikace nepoužívá Server-Sent Events (stav objednávky se dotazuje periodicky), takže omezení Quick Tunnelu na SSE se jí netýká. Limit 200 souběžných požadavků je pro ladění dostatečný.
- `BASE_URL` není u Quick Tunnelu předem známa (adresa je náhodná) – odkazy v **simulovaných** e-mailech proto vedou na `http://localhost:3000`. Odkazy zobrazované přímo v aplikaci (přihlášení, skupinové objednávky, doporučení) jsou relativní nebo se skládají z adresy v prohlížeči a fungují.
