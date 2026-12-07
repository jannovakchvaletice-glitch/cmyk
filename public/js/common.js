// Sdílené pomocné funkce frontendu CMYK.cz
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (Number(n) || 0).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' Kč';
const num = n => (Number(n) || 0).toLocaleString('cs-CZ', { maximumFractionDigits: 2 });
function parseTs(s) { if (!s) return null; return new Date(/Z$|[+-]\d\d:\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z'); }
const dt = s => { const d = parseTs(s); return d ? d.toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–'; };
const dShort = s => { const d = parseTs(s); return d ? d.toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–'; };
const DAYS = ['Ne', 'Po', 'Út', 'St', 'Čt', 'Pá', 'So'];
const STATUS_BADGE = { pending_payment: 'warn', paid: 'mag', accepted: 'cyan', done: 'cyan', ready: 'ok', picked_up: '', cancelled: 'err' };

async function api(url, opts = {}) {
  const o = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
  if (opts.body instanceof FormData) o.body = opts.body;
  else if (opts.body !== undefined || o.method !== 'GET') { o.headers['content-type'] = 'application/json'; o.body = JSON.stringify(opts.body ?? {}); }
  const res = await fetch(url, o);
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) { const e = new Error((data && data.error) || 'Chyba ' + res.status); e.status = res.status; throw e; }
  return data;
}

function toast(msg, isErr = false) {
  // jediný kontejner; při otevřeném modálním dialogu se přesune do něj (top layer), jinak zpět do body
  const host = $('dialog[open]') || document.body;
  let t = document.getElementById('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; }
  if (t.parentNode !== host) host.appendChild(t);
  const d = document.createElement('div');
  if (isErr) d.className = 'err';
  d.textContent = msg;
  t.appendChild(d);
  setTimeout(() => d.remove(), isErr ? 6000 : 3500);
}
const fail = e => toast(e.message || String(e), true);

function hoursTable(hours) {
  const order = [1, 2, 3, 4, 5, 6, 0];
  return '<table class="small">' + order.map(d => `<tr><td style="padding-right:10px">${DAYS[d]}</td><td>${hours && hours[d] ? esc(hours[d].text) : '<span class="muted">zavřeno</span>'}</td></tr>`).join('') + '</table>';
}

async function renderChrome() {
  let me = { user: null };
  try { me = await api('/api/auth/me'); } catch { /* nepřihlášen */ }
  window.ME = me;
  const header = document.createElement('header');
  header.className = 'site';
  const right = me.user
    ? `<a href="${me.user.role === 'admin' ? '/admin/' : '/tiskar/'}" class="btn small">${me.user.role === 'admin' ? 'Konzole' : 'Moje tiskárna'}</a>
       <button class="btn small" id="logoutBtn">Odhlásit</button>`
    : `<a href="/prihlaseni.html">Přihlášení</a><a href="/registrace.html" class="btn small">Jsem tiskárna</a>`;
  header.innerHTML = `<div class="cmyk-bar"></div><div class="container">
      <a class="logo" href="/"><span class="dots"><i style="background:var(--c)"></i><i style="background:var(--m)"></i><i style="background:var(--y)"></i><i style="background:var(--k)"></i></span>CMYK.cz</a>
      <nav class="main"><a href="/objednat.html">Objednat tisk</a><a href="/katalog.html">Tiskárny</a><a href="/#jak-to-funguje">Jak to funguje</a><a href="/registrace.html">Pro tiskárny</a></nav>
      <div class="nav-right">${right}</div></div>`;
  document.body.prepend(header);
  const ribbon = document.createElement('div');
  ribbon.className = 'demo-ribbon';
  ribbon.innerHTML = 'DEMO verze – fiktivní tiskárny, simulované platby a e-maily. Neodesílejte skutečné osobní údaje.';
  document.body.prepend(ribbon);
  const lb = $('#logoutBtn');
  if (lb) lb.onclick = async () => { await api('/api/auth/logout', { method: 'POST', body: {} }); location.href = '/'; };
  if (!document.body.dataset.nofooter) {
    const f = document.createElement('footer');
    f.className = 'site';
    f.innerHTML = `<div class="container row"><div>© CMYK.cz – tisk k vyzvednutí bez čekání. Platforma zprostředkovává objednávky; smluvní stranou tisku je vybraná tiskárna.</div>
      <div class="spacer"></div><a href="/podminky.html">Obchodní podmínky a GDPR</a></div>`;
    document.body.appendChild(f);
  }
  return me;
}

// Mapa (Leaflet + OpenStreetMap)
function makeMap(el, center = [49.8, 15.5], zoom = 7) {
  const map = L.map(el).setView(center, zoom);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; přispěvatelé <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  return map;
}
function pin(color = '#e6007e') {
  return L.divIcon({ className: '', iconSize: [22, 22], iconAnchor: [11, 22], popupAnchor: [0, -20],
    html: `<div style="width:22px;height:22px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:${color};border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4)"></div>` });
}

function statusBadge(status, label) { return `<span class="badge ${STATUS_BADGE[status] || ''}">${esc(label || status)}</span>`; }

function openDialog(title, html, { wide } = {}) {
  let d = $('#dlg');
  if (!d) {
    d = document.createElement('dialog'); d.id = 'dlg'; document.body.appendChild(d);
    // po zavření dialogu vrátit hlášky zpět do stránky, aby zůstaly viditelné
    d.addEventListener('close', () => { const t = document.getElementById('toast'); if (t && d.contains(t)) document.body.appendChild(t); });
  }
  if (wide) d.style.width = 'min(1100px, 96vw)'; else d.style.width = '';
  const tc = document.getElementById('toast');
  if (tc && d.contains(tc)) document.body.appendChild(tc); // nepřijít o hlášky při překreslení dialogu
  d.innerHTML = `<div class="dlg-head"><h3 style="margin:0">${esc(title)}</h3><div class="spacer"></div><button class="btn small" data-close>Zavřít</button></div><div class="dlg-body">${html}</div>`;
  $('[data-close]', d).onclick = () => d.close();
  if (!d.open) d.showModal();
  if (tc && tc.childElementCount) d.appendChild(tc);
  return d;
}
