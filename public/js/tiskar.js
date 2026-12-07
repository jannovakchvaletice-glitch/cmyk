'use strict';
// Administrace tiskárny
let META, PROFILE, TAB = 'board', ORDER_SCOPE = 'active', ORDER_FILTER = '';
let LAST_BOARD = [], SEEN = null, AUDIO = null, LAST_UPDATE = null;

// ---------- pomocné funkce ----------
const isOwner = () => !PROFILE || PROFILE.my_role !== 'staff';
const plural = (n, one, few, many) => { n = Math.abs(Number(n) || 0); return n === 1 ? one : (n >= 2 && n <= 4 && Number.isInteger(n)) ? few : many; };
const pn = (n, one, few, many) => `${num(n)} ${plural(n, one, few, many)}`;
const commPct = () => (PROFILE && PROFILE.commission_pct != null ? PROFILE.commission_pct : META.commission_pct);
const fmtDate = s => { if (!s) return '–'; const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/); if (m && String(s).length <= 10) return `${+m[3]}. ${+m[2]}. ${m[1]}`; const d = parseTs(s); return d ? d.toLocaleDateString('cs-CZ', { timeZone: 'Europe/Prague' }) : '–'; };
const fmtPrice = v => (v == null || v === '' ? '' : String(v).replace('.', ','));
const parsePrice = s => { const v = parseFloat(String(s || '').trim().replace(/\s/g, '').replace(',', '.')); return Number.isFinite(v) ? v : null; };
const signed = n => `<span class="${n < 0 ? 'amt-neg' : n > 0 ? 'amt-pos' : ''}">${n > 0 ? '+' : ''}${money(n)}</span>`;
const todayIso = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
const monthName = period => { const [y, m] = String(period).split('-'); return ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'][+m - 1] + ' ' + y; };
const SPEED_BADGE = o => +o.express === 2 ? '<span class="badge err">SUPER EXPRES</span>' : +o.express === 1 ? '<span class="badge warn">EXPRES</span>' : '';
const THESIS_BADGE = o => o.thesis ? '<span class="badge cyan">Závěrečná práce</span>' : '';
const DISPUTE_LABELS = { open: 'Reklamace otevřená', resolved: 'Reklamace uznaná', rejected: 'Reklamace zamítnutá' };
const disputeBadge = s => s ? `<span class="badge ${s === 'open' ? 'err' : ''}">${DISPUTE_LABELS[s] || 'Reklamace'}</span>` : '';
const dialogOpen = () => !!($('#dlg') && $('#dlg').open);
const normCode = s => String(s || '').trim().toUpperCase().replace(/^CMYK:/, '').replace(/\s+/g, '');
const stars = n => `<span class="stars" aria-label="${n} z 5 hvězd">${'★'.repeat(n)}<span class="off">${'★'.repeat(5 - n)}</span></span>`;

// ---------- navigace ----------
const TABS = [
  { sep: 'Zakázky' },
  { key: 'board', label: 'Nástěnka', fn: renderBoard, staff: true },
  { key: 'orders', label: 'Seznam objednávek', fn: renderOrders, staff: true },
  { key: 'bank', label: 'Platby z banky', fn: renderBank, staff: true },
  { sep: 'Přehledy' },
  { key: 'stats', label: 'Statistiky', fn: renderStats, staff: true },
  { key: 'reviews', label: 'Hodnocení', fn: renderReviews, staff: true },
  { sep: 'Firma a nastavení', owner: true },
  { key: 'profile', label: 'Profil firmy', fn: renderProfile },
  { key: 'provoz', label: 'Provoz a dostupnost', fn: renderProvoz },
  { key: 'locations', label: 'Provozovny', fn: renderLocations },
  { key: 'prices', label: 'Ceník a služby', fn: renderPrices },
  { key: 'promos', label: 'Akce a slevy', fn: renderPromos },
  { key: 'boosts', label: 'Propagace', fn: renderBoosts },
  { key: 'account', label: 'Konto a vyúčtování', fn: renderAccount },
  { key: 'users', label: 'Uživatelé', fn: renderUsers },
];
const allowedTab = t => TABS.some(x => x.key === t && (x.staff || isOwner()));

function buildNav() {
  const owner = isOwner();
  $('#nav').innerHTML = TABS.filter(t => t.sep ? (!t.owner || owner) : (t.staff || owner)).map(t => t.sep
    ? `<div class="nav-sep">${esc(t.sep)}</div>`
    : `<button data-tab="${t.key}">${esc(t.label)}${t.key === 'board' ? ' <span class="badge mag hidden" id="newCount"></span>' : ''}</button>`).join('')
    + (owner ? '' : '<div class="role-note">Jste přihlášeni jako <strong>obsluha</strong>. Nastavení, ceník a finance spravuje vlastník účtu.</div>');
  $$('#nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
}

function showTab(t) {
  if (!allowedTab(t)) t = 'board';
  TAB = t;
  $$('#nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
  if (location.hash !== '#' + t) history.replaceState(null, '', '#' + t);
  TABS.find(x => x.key === t).fn().catch(fail);
}

async function refreshBanner() {
  PROFILE = await api('/api/printer/profile');
  const st = PROFILE.status, owner = isOwner();
  let html;
  if (st === 'active') html = `<div class="alert ok row"><div><strong>${esc(PROFILE.brand || PROFILE.name)}</strong> je zveřejněna v katalogu a na mapě a přijímá objednávky.</div><div class="spacer"></div>${owner ? '<button class="btn small" id="unpub">Skrýt z katalogu</button>' : ''}</div>`;
  else if (st === 'suspended') html = `<div class="alert err">Profil byl pozastaven provozovatelem. Kontaktujte podporu CMYK.cz.</div>`;
  else html = `<div class="alert warn row"><div><strong>Profil není zveřejněn.</strong> ${PROFILE.missing.length ? 'Pro zveřejnění doplňte: ' + PROFILE.missing.map(esc).join(', ') + '.' : 'Vše je připraveno – můžete profil zveřejnit.'}</div><div class="spacer"></div>
    ${owner ? `<button class="btn primary small" id="pub" ${PROFILE.missing.length ? 'disabled' : ''}>Zveřejnit profil</button>` : ''}</div>`;
  if (PROFILE.paused && st === 'active') html += `<div class="alert warn row"><div><strong>Dočasně nepřijímáte nové objednávky.</strong> Tiskárna je v katalogu, ale zákazníci ji nemohou zvolit.</div><div class="spacer"></div>${owner ? '<button class="btn small" id="unpause">Znovu přijímat objednávky</button>' : ''}</div>`;
  if (!PROFILE.ares_verified && PROFILE.ico) html += `<div class="alert info small">IČO ${esc(PROFILE.ico)} zatím nebylo ověřeno v ARES (registr byl při registraci nedostupný). Ověření provede provozovatel.</div>`;
  $('#banner').innerHTML = html;
  const pub = $('#pub'); if (pub) pub.onclick = async () => { try { await api('/api/printer/publish', { method: 'POST', body: {} }); toast('Profil zveřejněn.'); refreshBanner(); } catch (e) { fail(e); } };
  const un = $('#unpub'); if (un) un.onclick = async () => { if (!confirm('Skrýt tiskárnu z katalogu? Nové objednávky nebudou přicházet.')) return; try { await api('/api/printer/unpublish', { method: 'POST', body: {} }); refreshBanner(); } catch (e) { fail(e); } };
  const up = $('#unpause'); if (up) up.onclick = async () => { try { await api('/api/printer/profile', { method: 'PUT', body: { paused: false } }); toast('Opět přijímáte objednávky.'); await refreshBanner(); if (TAB === 'provoz') renderProvoz(); } catch (e) { fail(e); } };
}

// ---------- zvuk a upozornění na nové objednávky ----------
const soundOn = () => localStorage.getItem('cmyk_sound') === '1';
function ensureAudio() {
  const C = window.AudioContext || window.webkitAudioContext;
  if (!AUDIO && C) AUDIO = new C();
  if (AUDIO && AUDIO.state === 'suspended') AUDIO.resume().catch(() => {});
}
// prohlížeč smí přehrát zvuk až po interakci uživatele – zvukový kontext vytvoříme při prvním kliknutí
document.addEventListener('pointerdown', () => { if (soundOn()) ensureAudio(); }, { capture: true });
function beep() {
  if (!soundOn() || !AUDIO || AUDIO.state !== 'running') return;
  const t = AUDIO.currentTime;
  [880, 1320, 1760].forEach((f, i) => {
    const o = AUDIO.createOscillator(), g = AUDIO.createGain();
    o.type = 'sine'; o.frequency.value = f;
    const s = t + i * 0.16;
    g.gain.setValueAtTime(0.0001, s); g.gain.exponentialRampToValueAtTime(0.25, s + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, s + 0.14);
    o.connect(g); g.connect(AUDIO.destination); o.start(s); o.stop(s + 0.15);
  });
}
function notifyNew(orders) {
  beep();
  toast(orders.length === 1 ? `Nová zaplacená objednávka ${orders[0].code}.` : `${pn(orders.length, 'nová zaplacená objednávka', 'nové zaplacené objednávky', 'nových zaplacených objednávek')}.`);
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  for (const o of orders.slice(0, 3)) {
    try {
      const n = new Notification(`Nová objednávka ${o.code} – ${money(o.total)}`, { body: `${o.express ? (+o.express === 2 ? 'SUPER EXPRES · ' : 'EXPRES · ') : ''}${o.summary}`, tag: 'cmyk-' + o.code });
      n.onclick = () => { window.focus(); openOrder(o.code).catch(fail); n.close(); };
    } catch { /* některé prohlížeče vyžadují service worker */ }
  }
}
/** Zapamatuje si zaplacené objednávky; vrací množinu kódů, které přibyly od minulého načtení. */
function trackNew(list) {
  const paid = list.filter(o => o.payment_status === 'paid' && ['paid', 'accepted'].includes(o.status));
  const fresh = new Set();
  if (SEEN) for (const o of paid) if (!SEEN.has(o.code)) fresh.add(o.code);
  SEEN = new Set([...(SEEN || []), ...paid.map(o => o.code)]);
  const n = list.filter(o => o.status === 'paid').length;
  const nc = $('#newCount'); if (nc) { nc.textContent = n; nc.classList.toggle('hidden', !n); }
  if (fresh.size) notifyNew(paid.filter(o => fresh.has(o.code)));
  LAST_UPDATE = new Date();
  const u = $('#updAt'); if (u) u.textContent = 'aktualizováno ' + LAST_UPDATE.toLocaleTimeString('cs-CZ');
  return fresh;
}
async function poll() {
  if (document.hidden) return;
  try {
    const list = await api('/api/printer/orders?scope=board');
    const fresh = trackNew(list);
    if (dialogOpen()) return;
    if (TAB === 'board' && $('#board')) drawBoard(list, fresh);
    else if (TAB === 'orders' && $('#orderList')) loadOrderList();
  } catch { /* výpadek spojení – zkusíme příště */ }
}

// ---------- panel nástrojů (hledání podle kódu, zvuk) ----------
function toolbarHtml() {
  const notif = 'Notification' in window ? Notification.permission : 'unsupported';
  return `<div class="toolbar">
    <form class="search" id="codeForm" autocomplete="off"><input id="codeQ" value="${esc(ORDER_FILTER)}" placeholder="Kód objednávky nebo jméno" aria-label="Hledat objednávku podle kódu" maxlength="40">
      <button class="btn dark">Otevřít</button></form>
    <button type="button" class="btn small ${soundOn() ? 'on' : ''}" id="soundBtn" title="Zvukové upozornění na novou zaplacenou objednávku">${soundOn() ? '🔔 Zvuk zapnut' : '🔕 Zapnout zvuk'}</button>
    ${notif === 'default' ? '<button type="button" class="btn small" id="notifBtn">Povolit upozornění v prohlížeči</button>' : notif === 'denied' ? '<span class="small muted">Upozornění jsou v prohlížeči zablokována.</span>' : ''}
    <div class="spacer"></div><span class="upd" id="updAt">${LAST_UPDATE ? 'aktualizováno ' + LAST_UPDATE.toLocaleTimeString('cs-CZ') : ''}</span>
    <button type="button" class="btn small" id="reload">↻ Obnovit</button></div>`;
}
function bindToolbar(redraw, reload) {
  const q = $('#codeQ');
  q.oninput = () => { ORDER_FILTER = normCode(q.value); redraw(); };
  $('#codeForm').onsubmit = async e => {
    e.preventDefault();
    const code = normCode(q.value);
    if (!code) return q.focus();
    const hits = LAST_BOARD.filter(o => o.code === code);
    try { await openOrder(hits.length ? hits[0].code : code); q.select(); }
    catch (err) { if (err.status === 404) toast(`Objednávka s kódem „${code}“ nebyla nalezena.`, true); else fail(err); }
  };
  $('#soundBtn').onclick = () => {
    if (soundOn()) localStorage.removeItem('cmyk_sound');
    else {
      localStorage.setItem('cmyk_sound', '1'); ensureAudio(); setTimeout(beep, 50);
      if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().then(() => redrawToolbar(redraw, reload)).catch(() => {});
    }
    redrawToolbar(redraw, reload);
  };
  const nb = $('#notifBtn'); if (nb) nb.onclick = () => Notification.requestPermission().then(p => { if (p === 'granted') toast('Upozornění povolena.'); redrawToolbar(redraw, reload); });
  $('#reload').onclick = () => reload().catch(fail);
}
function redrawToolbar(redraw, reload) {
  const tb = $('.toolbar'); if (!tb) return;
  const focus = document.activeElement && document.activeElement.id === 'codeQ';
  tb.outerHTML = toolbarHtml(); bindToolbar(redraw, reload);
  if (focus) $('#codeQ').focus();
}
const matchFilter = o => !ORDER_FILTER || [o.code, o.contact_name, o.contact_phone, o.variable_symbol, o.summary].some(v => String(v || '').toUpperCase().includes(ORDER_FILTER));

// ---------- akce s objednávkou ----------
const ACTIONS = {
  pending_payment: [['confirm_payment', 'Potvrdit přijetí platby (QR)', 'btn']],
  paid: [['accept', 'Potvrdit přijetí objednávky', 'btn primary']],
  accepted: [['done', 'Hotovo – vytištěno', 'btn cyan'], ['ready', 'Hotovo a připraveno k vyzvednutí', 'btn primary']],
  done: [['ready', 'Označit k vyzvednutí (odešle e-mail)', 'btn primary']],
  ready: [['picked_up', 'Vydáno zákazníkovi', 'btn dark']],
};
const QUICK = {
  pending_payment: [['confirm_payment', 'Platba přišla', 'btn']],
  paid: [['accept', 'Přijmout', 'btn primary']],
  accepted: [['done', 'Vytištěno', 'btn cyan'], ['ready', 'K vyzvednutí', 'btn primary']],
  done: [['ready', 'K vyzvednutí', 'btn primary']],
  ready: [['picked_up', 'Vydáno', 'btn dark']],
};
const ACTION_DONE = { confirm_payment: 'Platba potvrzena.', accept: 'Objednávka přijata.', done: 'Označeno jako vytištěné.', ready: 'Připraveno k vyzvednutí – zákazník dostal e-mail.', picked_up: 'Zakázka vydána zákazníkovi.', cancel: 'Objednávka zrušena, zákazník byl informován.' };
const actionsFor = (o, map) => (map[o.status] || []).filter(([a]) => a !== 'confirm_payment' || o.payment_method === 'qr');

async function doAction(o, action) {
  let reason;
  if (action === 'cancel') { reason = prompt('Důvod zrušení (bude zaslán zákazníkovi). Zaplacená částka bude zákazníkovi vrácena.'); if (!reason || !reason.trim()) return false; }
  if (action === 'confirm_payment' && !confirm(`Potvrzujete, že na účet přišla platba ${money(o.total)} s VS ${o.variable_symbol}?`)) return false;
  await api(`/api/printer/orders/${encodeURIComponent(o.code)}/action`, { method: 'POST', body: { action, reason } });
  toast(ACTION_DONE[action] || 'Uloženo.');
  return true;
}
function refreshOrderViews() {
  if (TAB === 'board' && $('#board')) return reloadBoard().catch(fail);
  if (TAB === 'orders' && $('#orderList')) return loadOrderList().catch(fail);
  if (TAB === 'bank') return renderBank().catch(fail);
}

// ---------- nástěnka (kanban) ----------
const BOARD_COLS = [
  ['pending_payment', 'Čeká na platbu', 'Netiskněte před připsáním platby.'],
  ['paid', 'Nové', 'Zaplaceno – potvrďte přijetí.'],
  ['accepted', 'Tiskne se', ''],
  ['done', 'Hotovo', 'Vytištěno, zatím neoznámeno zákazníkovi.'],
  ['ready', 'K vyzvednutí', 'Zákazník byl vyrozuměn.'],
];
async function renderBoard() {
  $('#content').innerHTML = toolbarHtml() + '<div id="board"><div class="card muted">Načítám…</div></div>';
  bindToolbar(() => drawBoard(LAST_BOARD), reloadBoard);
  await reloadBoard();
}
async function reloadBoard() {
  const list = await api('/api/printer/orders?scope=board');
  const fresh = trackNew(list);
  drawBoard(list, fresh);
}
function boardCard(o, isNew) {
  const due = parseTs(o.due_at);
  const late = due && due < new Date() && ['paid', 'accepted', 'done'].includes(o.status);
  return `<div class="kb-card sp-${+o.express || 0} ${isNew ? 'is-new' : ''}" data-code="${esc(o.code)}" tabindex="0" role="button" aria-label="Objednávka ${esc(o.code)}">
    <div class="kb-top"><span class="kb-code">${esc(o.code)}</span>${SPEED_BADGE(o)}${o.thesis ? '<span class="badge cyan">Práce</span>' : ''}${o.unread ? `<span class="badge mag" title="Nepřečtené zprávy od zákazníka">✉ ${o.unread}</span>` : ''}${disputeBadge(o.dispute_status)}</div>
    <div class="kb-sum">${esc(o.summary)}</div>
    <div class="kb-meta"><span class="${late ? 'late' : ''}" title="Termín vyhotovení">${late ? 'Po termínu · ' : '⏱ '}${o.due_at ? dShort(o.due_at) : '–'}</span><span class="kb-total">${money(o.total)}</span></div>
    <div class="kb-who">${esc(o.contact_name || o.contact_email)}${o.location_name ? ' · ' + esc(o.location_name) : ''}${o.status === 'pending_payment' ? ` · ${o.payment_method === 'qr' ? 'QR, VS ' + esc(o.variable_symbol) : 'karta'}` : ''}</div>
    <div class="kb-actions">${actionsFor(o, QUICK).map(([a, l, c]) => `<button type="button" class="${c}" data-qa="${a}">${l}</button>`).join('')}</div>
  </div>`;
}
function drawBoard(list, fresh = new Set()) {
  LAST_BOARD = list;
  const box = $('#board'); if (!box) return;
  const shown = list.filter(matchFilter);
  const picked = shown.filter(o => o.status === 'picked_up');
  box.innerHTML = `<div class="kanban">${BOARD_COLS.map(([st, label, hint]) => {
    const items = shown.filter(o => o.status === st);
    return `<section class="kb-col st-${st}"><h3>${label}<span class="badge">${items.length}</span></h3>${hint ? `<div class="kb-hint">${hint}</div>` : ''}
      ${items.map(o => boardCard(o, fresh.has(o.code))).join('') || '<div class="kb-empty">Nic tu není.</div>'}</section>`;
  }).join('')}</div>
  <div class="kb-foot">${ORDER_FILTER ? `Filtr „${esc(ORDER_FILTER)}“: ${pn(shown.length, 'objednávka', 'objednávky', 'objednávek')}. ` : ''}${picked.length ? `Vydáno za posledních 24 hodin: ${picked.map(o => `<a href="#" data-open="${esc(o.code)}">${esc(o.code)}</a>${o.dispute_status ? ' ' + disputeBadge(o.dispute_status) : ''}`).join(', ')}.` : ''}
    Nástěnka se obnovuje každých 20 sekund.</div>`;
  $$('.kb-card', box).forEach(c => {
    const o = list.find(x => x.code === c.dataset.code);
    c.onclick = async e => {
      const b = e.target.closest('[data-qa]');
      if (!b) return openOrder(o.code).catch(fail);
      b.disabled = true;
      try { if (await doAction(o, b.dataset.qa)) await reloadBoard(); } catch (err) { fail(err); } finally { b.disabled = false; }
    };
    c.onkeydown = e => { if (e.key === 'Enter' && e.target === c) openOrder(o.code).catch(fail); };
  });
  $$('[data-open]', box).forEach(a => a.onclick = e => { e.preventDefault(); openOrder(a.dataset.open).catch(fail); });
}

// ---------- seznam objednávek ----------
async function renderOrders() {
  const stats = await api('/api/printer/stats');
  $('#content').innerHTML = `
    <div class="grid four">
      <div class="card stat"><div class="v">${stats.new_orders}</div><div class="l">nové k přijetí</div></div>
      <div class="card stat"><div class="v">${stats.in_progress}</div><div class="l">rozpracované</div></div>
      <div class="card stat"><div class="v">${stats.ready}</div><div class="l">čeká na vyzvednutí</div></div>
      <div class="card stat"><div class="v">${money(stats.month_revenue)}</div><div class="l">obrat tento měsíc · provize ${money(stats.month_commission)}</div></div>
    </div>
    <div style="margin-top:18px">${toolbarHtml()}</div>
    <div class="tabs">
      ${[['active', 'Aktivní'], ['pending', 'Čeká na platbu'], ['history', 'Vyřízené'], ['all', 'Vše']].map(([k, l]) => `<button data-scope="${k}" class="${ORDER_SCOPE === k ? 'active' : ''}">${l}</button>`).join('')}
    </div><div id="orderList"><div class="card muted">Načítám…</div></div>`;
  let rows = [];
  const draw = () => {
    const list = rows.filter(matchFilter);
    $('#orderList').innerHTML = list.length ? `<div class="tbl-wrap"><table class="tbl"><tr><th>Kód</th><th>Stav</th><th>Zakázka</th><th>Provozovna</th><th>Termín</th><th class="right">Cena</th></tr>
      ${list.map(o => `<tr class="click" data-code="${esc(o.code)}">
        <td><strong>${esc(o.code)}</strong> ${SPEED_BADGE(o)}${o.unread ? ` <span class="badge mag">✉ ${o.unread}</span>` : ''} ${disputeBadge(o.dispute_status)}</td>
        <td>${statusBadge(o.status, o.status_label)}</td><td class="small">${esc(o.summary)}</td><td class="small">${esc(o.location_name || '')}</td>
        <td class="small">${o.due_at ? dShort(o.due_at) : '–'}</td><td class="right">${money(o.total)}</td></tr>`).join('')}
      </table></div>` : `<div class="card muted">${ORDER_FILTER ? 'Hledání neodpovídá žádná objednávka v tomto přehledu.' : 'Žádné objednávky v tomto přehledu.'}</div>`;
    $$('#orderList tr[data-code]').forEach(tr => tr.onclick = () => openOrder(tr.dataset.code).catch(fail));
  };
  loadOrderList = async () => { rows = await api('/api/printer/orders?scope=' + ORDER_SCOPE); draw(); };
  bindToolbar(draw, renderOrders);
  $$('[data-scope]').forEach(b => b.onclick = () => { ORDER_SCOPE = b.dataset.scope; $$('[data-scope]').forEach(x => x.classList.toggle('active', x === b)); loadOrderList().catch(fail); });
  await loadOrderList();
}
let loadOrderList = async () => {};

// ---------- detail objednávky ----------
const HISTORY_LABELS = {
  'order.create': 'Objednávka vytvořena', 'order.status': 'Změna stavu', 'payment.card': 'Platba kartou', 'payment.card_declined': 'Platba kartou zamítnuta',
  'payment.qr_received': 'Platba převodem připsána', 'payment.qr_matched': 'Platba spárována z výpisu', 'payment.qr_confirmed_by_printer': 'Platba potvrzena tiskárnou',
  'ledger.split_withheld': 'Strženo platební bránou', 'order.file_download': 'Stažen soubor', 'order.package_download': 'Stažen tiskový balík', 'order.message': 'Zpráva',
  'order.invoiced': 'Zahrnuto do vyúčtování', 'order.review': 'Hodnocení zákazníka', 'order.dispute': 'Reklamace', 'dispute.resolve': 'Reklamace vyřízena',
};
const HISTORY_KEYS = { total: ['cena', 1], amount: ['částka', 1], method: ['platba:', 0], vs: ['VS', 0], last4: ['karta končící', 0], withheld: ['strženo', 1], payout: ['vyplaceno', 1], file: ['soubor', 0], files: ['souborů:', 0], invoice: ['doklad', 0] };
function historyLine(h) {
  let det = '';
  try {
    const d = JSON.parse(h.details || 'null');
    if (h.action === 'order.status' && d) det = `${META.status_labels[d.from] || d.from} → ${META.status_labels[d.to] || d.to}${d.reason ? ' (' + d.reason + ')' : ''}`;
    else if (d && typeof d === 'object') det = Object.entries(d).filter(([k, v]) => HISTORY_KEYS[k] && v !== null && v !== undefined && typeof v !== 'object')
      .map(([k, v]) => `${HISTORY_KEYS[k][0]} ${HISTORY_KEYS[k][1] ? money(v) : k === 'method' ? (v === 'qr' ? 'QR převod' : 'karta') : v}`).join(', ');
  } catch { det = h.details || ''; }
  return `<div>${dt(h.ts)} – ${esc(HISTORY_LABELS[h.action] || h.action)} <span class="muted">${esc(h.actor_label || h.actor_type || '')}</span>${det ? ` <span class="muted">· ${esc(det)}</span>` : ''}</div>`;
}
function priceBreakdown(o) {
  const r = [];
  const sh = [o.bw_sheets ? pn(o.bw_sheets, 'ČB list', 'ČB listy', 'ČB listů') : '', o.color_sheets ? pn(o.color_sheets, 'barevný list', 'barevné listy', 'barevných listů') : ''].filter(Boolean).join(' + ') || pn(o.sheets, 'list', 'listy', 'listů');
  const row = (label, sub, v, cls = '') => `<tr class="${cls}"><td>${label}${sub ? `<div class="sub">${sub}</div>` : ''}</td><td>${v}</td></tr>`;
  r.push(row('Tisk', esc(sh), money(o.price_print)));
  if (o.price_binding) r.push(row(esc(META.bindings[o.binding] || o.binding), o.bind_per_file ? 'vazba po souborech' : '', money(o.price_binding)));
  for (const e of o.extras || []) r.push(row(esc(e.label), `${num(e.qty)} × ${money(e.unit_price)}`, money(e.price)));
  if (o.price_express) r.push(row(`Příplatek – ${esc(o.speed_label || 'expres')}`, '', money(o.price_express)));
  if (o.price_min_fill) r.push(row('Doplatek do minimální ceny objednávky', '', money(o.price_min_fill)));
  const subtotal = o.subtotal != null ? o.subtotal : o.total + o.discount_printer + o.discount_platform;
  const base = Math.round((subtotal - o.discount_printer) * 100) / 100;
  if (o.discount_printer || o.discount_platform) r.push(row('Cena před slevami', '', money(subtotal), 'sum'));
  if (o.discount_printer) r.push(row('Sleva tiskárny (vaše akce)', 'hradíte vy – provize se počítá ze zlevněné ceny', '−' + money(o.discount_printer), 'minus'));
  if (o.discount_printer || o.discount_platform) r.push(row('Základ pro provizi', '', money(base)));
  if (o.discount_platform) r.push(row('Sleva CMYK.cz', `hradí CMYK.cz – připisuje se vám na konto${o.credit_used ? ` (z toho kredit zákazníka ${money(o.credit_used)})` : ''}`, '−' + money(o.discount_platform), 'minus'));
  r.push(row(o.payment_status === 'paid' ? 'Zákazník zaplatil' : 'Zákazník platí', '', `<strong>${money(o.total)}</strong>`, 'sum'));
  r.push(row(`Provize CMYK.cz (${num(o.commission_pct)} %)`, '', money(o.commission_amount)));
  return `<table class="price-break">${r.join('')}</table>${o.discount_note ? `<p class="small muted" style="margin:6px 0 0">Slevy: ${esc(o.discount_note)}</p>` : ''}`;
}
function paymentInfo(o) {
  const method = o.payment_method === 'card' ? 'Platba kartou' : `QR platba převodem, VS ${esc(o.variable_symbol)}`;
  let txt;
  if (o.payment_status === 'paid') {
    if (o.payment_method === 'card') {
      txt = o.withheld_amount > 0
        ? `Platební brána z platby ${money(o.total)} rovnou strhla <strong>${money(o.withheld_amount)}</strong> (provize této objednávky${o.withheld_amount > o.commission_amount + 0.005 ? ' a starší dluh z konta' : ''}) a na váš účet poslala <strong>${money(o.payout_amount)}</strong>.`
        : `Na váš účet bylo posláno celých <strong>${money(o.payout_amount != null ? o.payout_amount : o.total)}</strong> – provize se započetla s kladným zůstatkem konta.`;
    } else txt = `Celá částka přišla přímo na váš účet. Provize ${money(o.commission_amount)} zůstává na kontě jako dluh a započte se s další platbou kartou, s předplaceným kreditem nebo v měsíčním vyúčtování.`;
    if (o.discount_platform) txt += ` Sleva CMYK.cz ${money(o.discount_platform)} vám byla připsána na konto.`;
  } else if (o.payment_status === 'refunded') txt = `Platba byla vrácena zákazníkovi${o.refunded_amount ? ` (${money(o.refunded_amount)})` : ''}; provize byla stornována.`;
  else txt = o.payment_method === 'qr' ? 'Po připsání platby na váš účet ji potvrďte tlačítkem nebo spárujte v sekci Platby z banky.' : 'Zákazník platbu kartou zatím nedokončil.';
  return `<p class="small" style="margin:0"><strong>${method}</strong> – ${o.payment_status === 'paid' ? 'zaplaceno' + (o.paid_at ? ' ' + dt(o.paid_at) : '') : o.payment_status === 'refunded' ? 'vráceno' : 'nezaplaceno'}.<br>${txt}</p>`;
}
function filesTable(o) {
  const anyPart = o.files.some(f => f.participant);
  const deleted = o.files.some(f => f.deleted_at);
  return `<div class="tbl-wrap"><table class="tbl file-table"><tr><th>Soubor</th><th>Strany k tisku</th><th class="right">Kopie</th>${anyPart ? '<th>Účastník</th>' : ''}</tr>
    ${o.files.map(f => `<tr><td>${f.deleted_at ? `📄 ${esc(f.original_name)} <span class="badge">smazáno</span>` : `📄 <a href="/api/printer/orders/${esc(o.code)}/files/${f.id}" target="_blank" rel="noopener">${esc(f.original_name)}</a>`}</td>
      <td>${f.page_range ? `${esc(f.page_range)} <span class="muted">(${pn(f.pages_selected, 'strana', 'strany', 'stran')} z ${f.pages})</span>` : `všechny <span class="muted">(${pn(f.pages, 'strana', 'strany', 'stran')})</span>`}${f.color_count ? `<div class="muted small">barevných stran v souboru: ${f.color_count}</div>` : ''}</td>
      <td class="right">${f.copies || o.copies}</td>${anyPart ? `<td>${esc(f.participant || '–')}</td>` : ''}</tr>`).join('')}</table></div>
    ${deleted ? '<p class="small muted">Soubory byly po uplynutí doby uchování smazány.</p>' : ''}`;
}
async function openOrder(code) {
  code = normCode(code);
  const o = await api('/api/printer/orders/' + encodeURIComponent(code));
  const acts = actionsFor(o, ACTIONS).map(([a, l, c]) => `<button class="${c}" data-act="${a}">${l}</button>`).join('');
  const canCancel = ['pending_payment', 'paid', 'accepted'].includes(o.status);
  const filesGone = o.files.some(f => f.deleted_at);
  const dsp = o.dispute;
  const d = openDialog('Objednávka ' + o.code, `
    <div class="row">${statusBadge(o.status, o.status_label)}${SPEED_BADGE(o)}${THESIS_BADGE(o)}${dsp ? disputeBadge(dsp.status) : ''}<span class="muted small">vytvořeno ${dt(o.created_at)}</span>
      <div class="spacer"></div>${acts}${canCancel ? '<button class="btn danger" data-act="cancel">Zrušit…</button>' : ''}</div>
    <div class="btn-row">
      ${filesGone ? '<span class="btn small" aria-disabled="true" style="opacity:.5">Tiskový balík není k dispozici</span>' : `<a class="btn small" href="/api/printer/orders/${esc(o.code)}/package.pdf" target="_blank" rel="noopener">⬇ Stáhnout tiskový balík (PDF)</a>`}
      <button class="btn small" id="labelBtn">🏷 Tisknout štítek</button>
    </div>
    ${o.status === 'pending_payment' ? `<div class="alert warn small" style="margin-top:12px">Objednávka zatím není zaplacena (${o.payment_method === 'qr' ? 'QR převod, VS ' + esc(o.variable_symbol) : 'karta'}). Netiskněte před připsáním platby.</div>` : ''}
    ${o.status === 'cancelled' && o.cancel_reason ? `<div class="alert err small" style="margin-top:12px"><strong>Zrušeno:</strong> ${esc(o.cancel_reason)}</div>` : ''}
    ${dsp ? `<div class="alert ${dsp.status === 'open' ? 'err' : 'info'} small" style="margin-top:12px"><strong>${esc(DISPUTE_LABELS[dsp.status] || 'Reklamace')}</strong> (podána ${dt(dsp.created_at)}): ${esc(dsp.reason)}
      ${dsp.resolution ? `<br><strong>Rozhodnutí CMYK.cz:</strong> ${esc(dsp.resolution)}${dsp.refund_amount ? ` · vráceno zákazníkovi ${money(dsp.refund_amount)}` : ''}${dsp.resolved_at ? ` (${dt(dsp.resolved_at)})` : ''}` : '<br>Reklamaci posuzuje provozovatel CMYK.cz. Své vyjádření nebo návrh řešení napište zákazníkovi do zpráv.'}</div>` : ''}
    <div class="grid two" style="margin-top:14px">
      <div>
        <h3>Zadání</h3>
        <p style="margin-top:0">${esc(o.summary)}<br>Listů celkem: <strong>${o.sheets}</strong>${o.color === 'auto' || (o.color_sheets && o.bw_sheets) ? ` <span class="muted">(${pn(o.color_sheets, 'barevný', 'barevné', 'barevných')}, ${o.bw_sheets} ČB)</span>` : ''}${o.bind_per_file ? '<br><span class="small muted">Kopie a vazba se počítají po souborech.</span>' : ''}</p>
        ${filesTable(o)}
        ${(o.extras || []).length ? `<p class="small"><strong>Doplňkové služby:</strong> ${o.extras.map(e => `${esc(e.label)} ${num(e.qty)}×`).join(', ')}</p>` : ''}
        ${o.customer_note ? `<div class="alert info small" style="margin-top:10px"><strong>Poznámka zákazníka:</strong> ${esc(o.customer_note)}</div>` : ''}
        <dl class="kv small" style="margin-top:12px"><dt>Zákazník</dt><dd>${esc(o.contact_name || '–')}</dd><dt>E-mail</dt><dd><a href="mailto:${esc(o.contact_email)}">${esc(o.contact_email)}</a></dd>
          <dt>Telefon</dt><dd><a href="tel:${esc(o.contact_phone)}">${esc(o.contact_phone)}</a></dd><dt>Vyzvednutí</dt><dd>${esc(o.location ? o.location.name : '')}</dd>
          <dt>Termín vyhotovení</dt><dd>${o.due_at ? dShort(o.due_at) : '–'}</dd>
          ${o.deadline_at ? `<dt>Zákazník potřebuje do</dt><dd><strong>${dShort(o.deadline_at)}</strong></dd>` : ''}</dl>
        <div class="dlg-section"><h3>Cena a slevy</h3>${priceBreakdown(o)}</div>
        <div class="dlg-section"><h3>Platba a výplata</h3>${paymentInfo(o)}</div>
      </div>
      <div>
        <h3>Zprávy se zákazníkem</h3>
        <div class="messages" id="msgs">${o.messages.map(m => `<div class="msg ${m.sender === 'printer' ? 'mine' : ''}"><div class="meta">${m.sender === 'printer' ? 'Vy' : m.sender === 'admin' ? 'CMYK.cz' : 'Zákazník'} · ${dt(m.created_at)}</div>${esc(m.body)}</div>`).join('') || '<p class="muted small">Žádné zprávy.</p>'}</div>
        <textarea id="msgBody" rows="2" placeholder="Např.: Soubor obsahuje prázdné strany, mají se tisknout?" style="margin-top:8px"></textarea>
        <button class="btn small" id="sendMsg" style="margin-top:6px">Odeslat zprávu (zákazník dostane e-mail)</button>
        ${o.review ? `<div class="dlg-section"><h3>Hodnocení</h3>${stars(o.review.stars)} ${o.review.comment ? `<div class="small">${esc(o.review.comment)}</div>` : ''}</div>` : ''}
        <h3 style="margin-top:18px">Historie</h3>
        <div class="small">${o.history.map(historyLine).join('')}</div>
      </div>
    </div>`, { wide: true });
  $$('[data-act]', d).forEach(b => b.onclick = async () => {
    try { if (await doAction(o, b.dataset.act)) { await openOrder(o.code); refreshOrderViews(); } } catch (e) { fail(e); }
  });
  $('#labelBtn', d).onclick = () => {
    const w = window.open('/tiskar/stitek.html?kod=' + encodeURIComponent(o.code) + '&tisk=1', 'stitek_' + o.code, 'width=560,height=860');
    if (!w) toast('Prohlížeč zablokoval nové okno – povolte vyskakovací okna pro tuto stránku.', true);
  };
  $('#sendMsg', d).onclick = async () => {
    const body = $('#msgBody', d).value.trim();
    if (!body) return toast('Napište text zprávy.', true);
    try { await api(`/api/printer/orders/${encodeURIComponent(o.code)}/messages`, { method: 'POST', body: { body } }); toast('Zpráva odeslána zákazníkovi.'); openOrder(o.code).catch(fail); } catch (e) { fail(e); }
  };
  const seen = LAST_BOARD.find(x => x.code === o.code); if (seen) seen.unread = 0;   // zprávy jsou otevřením detailu přečtené
  return o;
}

// ---------- platby z banky ----------
const BANK_RESULTS = {
  paid: ['ok', 'Spárováno – zaplaceno'], unmatched: ['warn', 'Nenalezena objednávka'], already: ['', 'Již vyřízeno dříve'],
  underpaid: ['err', 'Nedoplatek'], skipped: ['', 'Přeskočeno'],
};
async function renderBank() {
  const pending = await api('/api/printer/orders?scope=pending');
  $('#content').innerHTML = `<div class="card"><h2>Platby z banky</h2>
    <p class="muted small" style="margin-top:0">Zkopírujte z internetového bankovnictví výpis příchozích plateb ve formátu CSV (řádky <code>datum;částka;VS;zpráva</code>, oddělovač středník, čárka nebo tabulátor) a vložte jej sem. Platby spárujeme podle variabilního symbolu s objednávkami placenými QR kódem; zaplacené objednávky se přesunou do stavu „Zaplaceno“ a zákazník dostane potvrzení.</p>
    <form id="bankForm">
      <textarea id="csv" rows="8" placeholder="2026-12-07;228,00;6680278922;Platba za tisk&#10;2026-12-07;1117,00;6680279230;Nováková"></textarea>
      <div class="row" style="margin-top:10px"><button class="btn primary">Spárovat platby</button>
        <label class="btn small" style="margin:0">Načíst ze souboru…<input type="file" id="csvFile" accept=".csv,.txt,text/csv,text/plain" class="hidden"></label>
        <span class="small muted" id="csvInfo"></span></div>
    </form>
    <div id="bankRes"></div></div>
    <div class="card"><h3>Objednávky čekající na platbu převodem</h3>
    ${pending.length ? `<div class="tbl-wrap"><table class="tbl"><tr><th>Kód</th><th>Vytvořeno</th><th>Zákazník</th><th>Způsob</th><th>VS</th><th class="right">Částka</th></tr>
      ${pending.map(o => `<tr class="click" data-code="${esc(o.code)}"><td><strong>${esc(o.code)}</strong></td><td class="small">${dt(o.created_at)}</td><td class="small">${esc(o.contact_name || o.contact_email)}</td>
        <td class="small">${o.payment_method === 'qr' ? 'QR převod' : 'karta (nedokončeno)'}</td><td><code>${esc(o.variable_symbol)}</code></td><td class="right">${money(o.total)}</td></tr>`).join('')}</table></div>`
      : '<p class="muted">Žádná objednávka nečeká na platbu.</p>'}</div>`;
  $$('tr[data-code]').forEach(tr => tr.onclick = () => openOrder(tr.dataset.code).catch(fail));
  $('#csvFile').onchange = e => {
    const f = e.target.files[0]; if (!f) return;
    const r = new FileReader();
    r.onload = () => { $('#csv').value = String(r.result); $('#csvInfo').textContent = `Načteno: ${f.name}`; };
    r.readAsText(f, 'utf-8');
  };
  $('#bankForm').onsubmit = async e => {
    e.preventDefault();
    try {
      // české výpisy používají desetinnou čárku; server ale čárku bere i jako oddělovač sloupců,
      // proto ji u řádků oddělených středníkem/tabulátorem převedeme na tečku („228,50“ → „228.50“)
      const csv = $('#csv').value.split(/\r?\n/).map(l => /[;\t]/.test(l) ? l.replace(/(^|[;\t"])\s*(-?[\d ]*\d),(\d{1,2})\s*(?=$|[;\t"])/g, (m, a, i, d) => `${a}${i.replace(/ /g, '')}.${d}`) : l).join('\n');
      const r = await api('/api/printer/bank-import', { method: 'POST', body: { csv } });
      const cnt = k => r.results.filter(x => x.result === k).length;
      $('#bankRes').innerHTML = `<div class="alert ${r.paid ? 'ok' : 'info'}" style="margin-top:14px">Zpracováno ${pn(r.results.length, 'řádek', 'řádky', 'řádků')}: spárováno ${pn(r.paid, 'platba', 'platby', 'plateb')}${cnt('underpaid') ? `, nedoplatky: ${cnt('underpaid')}` : ''}${cnt('unmatched') ? `, nenalezeno: ${cnt('unmatched')}` : ''}${cnt('skipped') ? `, přeskočeno: ${cnt('skipped')}` : ''}.</div>
        <div class="tbl-wrap"><table class="tbl"><tr><th>Řádek výpisu</th><th>VS</th><th class="right">Částka</th><th>Objednávka</th><th>Výsledek</th><th>Poznámka</th></tr>
        ${r.results.map(x => { const [cls, label] = BANK_RESULTS[x.result] || ['', x.result]; return `<tr><td class="small" style="max-width:260px;word-break:break-all">${esc(x.line)}</td><td>${esc(x.vs || '–')}</td><td class="right">${x.amount != null ? money(x.amount) : '–'}</td>
          <td>${x.code ? `<a href="#" data-open="${esc(x.code)}">${esc(x.code)}</a>` : '–'}</td><td><span class="badge ${cls}">${esc(label)}</span></td><td class="small">${esc(x.note || '')}</td></tr>`; }).join('')}</table></div>`;
      $$('#bankRes [data-open]').forEach(a => a.onclick = ev => { ev.preventDefault(); openOrder(a.dataset.open).catch(fail); });
      if (r.paid) { toast(`Spárováno: ${pn(r.paid, 'platba', 'platby', 'plateb')}.`); const res = $('#bankRes').innerHTML, csv = $('#csv').value; await renderBank(); $('#bankRes').innerHTML = res; $('#csv').value = csv; $$('#bankRes [data-open]').forEach(a => a.onclick = ev => { ev.preventDefault(); openOrder(a.dataset.open).catch(fail); }); }
    } catch (err) { fail(err); }
  };
}

// ---------- statistiky ----------
let STATS_DAYS = 30;
async function renderStats() {
  const s = await api('/api/printer/stats/detail?days=' + STATS_DAYS);
  const t = s.totals;
  const repeatPct = s.customers.total ? Math.round(s.customers.repeat / s.customers.total * 100) : 0;
  const kpi = (v, l, sub = '') => `<div class="card"><div class="v">${v}</div><div class="l">${l}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>`;
  const maxRev = Math.max(1, ...s.by_day.map(d => d.revenue));
  const heatMax = Math.max(1, ...s.heat.flat());
  const hours = [...Array(24).keys()];
  const usedHours = hours.filter(h => s.heat.some(r => r[h] > 0));
  const hFrom = Math.min(6, ...usedHours), hTo = Math.max(21, ...usedHours);
  const mixTotal = s.mix.reduce((a, m) => a + m.c, 0) || 1;
  $('#content').innerHTML = `<div class="row" style="margin-bottom:14px"><h2 style="margin:0">Statistiky</h2><div class="spacer"></div>
    <div class="seg" role="group" aria-label="Období">${[[30, '30 dní'], [90, '90 dní'], [365, 'rok']].map(([d, l]) => `<button data-days="${d}" class="${STATS_DAYS === d ? 'active' : ''}">${l}</button>`).join('')}</div></div>
    <p class="muted small" style="margin-top:-6px">Zaplacené objednávky za posledních ${s.days} dní (podle data zaplacení).</p>
    <div class="kpis">
      ${kpi(num(t.orders), plural(t.orders, 'objednávka', 'objednávky', 'objednávek'))}
      ${kpi(money(t.revenue), 'obrat (zaplatili zákazníci)')}
      ${kpi(money(t.commission), `provize CMYK.cz`, t.revenue ? `${num(Math.round(t.commission / (t.revenue + 1e-9) * 1000) / 10)} % z obratu` : '')}
      ${kpi(money(t.discounts), 'vaše slevy z akcí')}
      ${kpi(money(t.avg_order), 'průměrná objednávka')}
      ${kpi(num(t.sheets), 'vytištěných listů')}
      ${kpi(repeatPct + ' %', 'vracející se zákazníci', `${s.customers.repeat} z ${pn(s.customers.total, 'zákazníka', 'zákazníků', 'zákazníků')}`)}
      ${kpi(s.avg_hours_to_ready != null ? num(Math.round(s.avg_hours_to_ready * 10) / 10) + ' h' : '–', 'průměrně od platby k připravení')}
      ${kpi(s.rating && s.rating.count ? '★ ' + num(s.rating.avg) : '–', 'hodnocení', s.rating && s.rating.count ? pn(s.rating.count, 'hodnocení', 'hodnocení', 'hodnocení') : 'zatím bez hodnocení')}
    </div>
    <div class="grid two" style="margin-top:16px">
      <div class="card"><h3>Podle dnů</h3>
        ${s.by_day.length ? `<div class="tbl-wrap scroll-box"><table class="tbl"><tr><th>Den</th><th class="right">Obj.</th><th class="right">Obrat</th><th class="right">Provize</th><th class="right">Listů</th><th></th></tr>
          ${s.by_day.slice().reverse().map(d => `<tr><td class="nw">${fmtDate(d.day)}</td><td class="right">${d.orders}</td><td class="right">${money(d.revenue)}</td><td class="right">${money(d.commission)}</td><td class="right">${num(d.sheets)}</td>
            <td class="bar-cell"><div class="bar" style="width:${Math.round(d.revenue / maxRev * 100)}%"></div></td></tr>`).join('')}</table></div>` : '<p class="muted">V tomto období žádné zaplacené objednávky.</p>'}
      </div>
      <div class="card"><h3>Skladba zakázek</h3>
        ${s.mix.length ? `<div class="tbl-wrap"><table class="tbl"><tr><th>Druh</th><th class="right">Počet</th><th class="right">Podíl</th><th></th></tr>
          ${s.mix.map(m => `<tr><td>${esc(m.label)}</td><td class="right">${m.c}</td><td class="right">${Math.round(m.c / mixTotal * 100)} %</td><td class="bar-cell"><div class="bar" style="width:${Math.round(m.c / mixTotal * 100)}%;background:var(--m)"></div></td></tr>`).join('')}</table></div>` : '<p class="muted">Žádná data.</p>'}
      </div>
    </div>
    <div class="card"><h3>Kdy přicházejí objednávky</h3>
      <p class="muted small" style="margin-top:0">Počet zaplacených objednávek podle dne v týdnu a hodiny (pražský čas). Tmavší pole = více objednávek – pomůže naplánovat obsluhu pultu.</p>
      <div style="overflow-x:auto"><table class="heat"><tr><th></th>${hours.filter(h => h >= hFrom && h <= hTo).map(h => `<th>${h}</th>`).join('')}</tr>
        ${[1, 2, 3, 4, 5, 6, 0].map(d => `<tr><th>${DAYS[d]}</th>${hours.filter(h => h >= hFrom && h <= hTo).map(h => { const v = s.heat[d][h]; const a = v / heatMax;
          return `<td class="${v ? (a > 0.5 ? 'hot' : '') : 'zero'}" style="${v ? `background:rgba(230,0,126,${(0.15 + a * 0.85).toFixed(2)})` : ''}" title="${DAYS[d]} ${h}:00–${h + 1}:00: ${pn(v, 'objednávka', 'objednávky', 'objednávek')}">${v}</td>`; }).join('')}</tr>`).join('')}</table></div>
    </div>`;
  $$('[data-days]').forEach(b => b.onclick = () => { STATS_DAYS = +b.dataset.days; renderStats().catch(fail); });
}

// ---------- hodnocení ----------
async function renderReviews() {
  const list = await api('/api/printer/reviews');
  const owner = isOwner();
  const pub = list.filter(r => r.status === 'published');
  const avg = pub.length ? pub.reduce((a, r) => a + r.stars, 0) / pub.length : 0;
  $('#content').innerHTML = `<div class="card"><div class="row"><h2 style="margin:0">Hodnocení zákazníků</h2><div class="spacer"></div>
      ${pub.length ? `<span>${stars(Math.round(avg))} <strong>${num(Math.round(avg * 10) / 10)}</strong> <span class="muted">(${pn(pub.length, 'zveřejněné hodnocení', 'zveřejněná hodnocení', 'zveřejněných hodnocení')})</span></span>` : ''}</div>
    <p class="muted small">Hodnotit mohou jen zákazníci po vyzvednutí zakázky. ${owner ? 'Na hodnocení můžete veřejně odpovědět; hodnocení, které porušuje pravidla (urážky, nepravdivé údaje, nesouvisí se zakázkou), můžete nahlásit provozovateli k posouzení.' : 'Odpovídat na hodnocení může vlastník účtu.'}</p></div>
    ${list.length ? list.map(r => `<div class="card" data-rid="${r.id}">
      <div class="row">${stars(r.stars)}<strong>${esc(r.author || 'Zákazník')}</strong><span class="muted small">${fmtDate(r.created_at)} · objednávka <a href="#" data-open="${esc(r.order_code)}">${esc(r.order_code)}</a></span>
        ${r.status === 'hidden' ? '<span class="badge">skryto provozovatelem</span>' : ''}${r.reported ? '<span class="badge warn">nahlášeno</span>' : ''}<div class="spacer"></div>
        ${owner && !r.reported ? '<button class="btn small danger" data-report>Nahlásit</button>' : ''}</div>
      ${r.comment ? `<p style="margin:8px 0 0">${esc(r.comment)}</p>` : '<p class="muted small" style="margin:8px 0 0">Bez komentáře.</p>'}
      ${r.reported && r.report_reason ? `<p class="small muted" style="margin:4px 0 0">Důvod nahlášení: ${esc(r.report_reason)}</p>` : ''}
      ${r.reply ? `<div class="reply small"><strong>Odpověď tiskárny</strong>${r.replied_at ? ` <span class="muted">· ${fmtDate(r.replied_at)}</span>` : ''}<br>${esc(r.reply)}</div>` : ''}
      ${owner ? `<details style="margin-top:8px"><summary class="small" style="cursor:pointer">${r.reply ? 'Upravit odpověď' : 'Odpovědět'}</summary>
        <textarea rows="2" data-reply maxlength="1000" style="margin-top:6px" placeholder="Děkujeme za hodnocení…">${esc(r.reply || '')}</textarea>
        <div class="row" style="margin-top:6px"><button class="btn small primary" data-save>Uložit odpověď</button>${r.reply ? '<button class="btn small" data-delreply>Smazat odpověď</button>' : ''}<span class="small muted">Odpověď se zobrazí veřejně u hodnocení.</span></div></details>` : ''}
    </div>`).join('') : '<div class="card muted">Zatím nemáte žádná hodnocení.</div>'}`;
  $$('[data-open]').forEach(a => a.onclick = e => { e.preventDefault(); openOrder(a.dataset.open).catch(fail); });
  $$('[data-rid]').forEach(card => {
    const id = card.dataset.rid;
    const save = async reply => { try { await api(`/api/printer/reviews/${id}/reply`, { method: 'POST', body: { reply } }); toast(reply ? 'Odpověď uložena.' : 'Odpověď smazána.'); renderReviews(); } catch (e) { fail(e); } };
    const sv = $('[data-save]', card); if (sv) sv.onclick = () => { const v = $('[data-reply]', card).value.trim(); if (!v) return toast('Napište text odpovědi.', true); save(v); };
    const dl = $('[data-delreply]', card); if (dl) dl.onclick = () => { if (confirm('Smazat odpověď?')) save(''); };
    const rp = $('[data-report]', card); if (rp) rp.onclick = () => reportReview(id);
  });
}
function reportReview(id) {
  const d = openDialog('Nahlásit hodnocení', `<form id="repf"><p class="small muted" style="margin-top:0">Hodnocení posoudí provozovatel CMYK.cz. Pokud porušuje pravidla, skryje jej. Samotný nesouhlas s hodnocením není důvodem ke skrytí.</p>
    <div class="field"><label for="repReason">Důvod nahlášení *</label><textarea id="repReason" rows="3" required maxlength="1000" placeholder="Např. zákazník u nás žádnou zakázku nevyzvedl, obsahuje urážky…"></textarea></div>
    <button class="btn primary">Odeslat nahlášení</button></form>`);
  $('#repf', d).onsubmit = async e => {
    e.preventDefault();
    try { await api(`/api/printer/reviews/${id}/report`, { method: 'POST', body: { reason: $('#repReason', d).value } }); d.close(); toast('Hodnocení nahlášeno provozovateli.'); renderReviews(); } catch (err) { fail(err); }
  };
}

// ---------- profil ----------
async function renderProfile() {
  const p = await api('/api/printer/profile');
  const f = (id, label, val, attrs = '') => `<div class="field"><label for="${id}">${label}</label><input id="${id}" value="${esc(val ?? '')}" ${attrs}></div>`;
  $('#content').innerHTML = `<form class="card" id="pf">
    <h2>Profil firmy</h2>
    <div class="grid two">
      ${f('name', 'Obchodní firma' + (p.ares_verified ? ' (ověřeno v ARES)' : ''), p.name, p.ares_verified ? 'readonly' : '')}
      ${f('ico', 'IČO', p.ico, 'readonly')}
      ${f('brand', 'Obchodní název pro zákazníky', p.brand)}
      ${f('dic', 'DIČ', p.dic, 'readonly')}
    </div>
    ${f('legal_address', 'Sídlo', p.legal_address, 'readonly')}
    <div class="grid three">${f('email', 'E-mail pro objednávky *', p.email, 'type=email')}${f('phone', 'Telefon', p.phone)}${f('web', 'Web', p.web)}</div>
    <div class="field"><label for="description">Popis pro zákazníky</label><textarea id="description" rows="3" maxlength="2000">${esc(p.description || '')}</textarea></div>
    <div class="field"><label for="services_text">Další služby a produkty</label><textarea id="services_text" rows="3" maxlength="2000" placeholder="Např. vizitky, plakáty, razítka, skenování, laminace… (zobrazí se zákazníkům v profilu tiskárny)">${esc(p.services_text || '')}</textarea>
      <p class="muted small" style="margin:4px 0 0">Volný text pro služby, které nejdou objednat přes CMYK.cz – zákazník vás kvůli nim kontaktuje přímo.</p></div>
    <h3>Bankovní účet pro příjem plateb</h3>
    <div class="grid two">${f('bank_account', 'Číslo účtu (123456789/0800 nebo IBAN) *', p.bank_account)}<div class="field"><label>IBAN (vypočteno)</label><input value="${esc(p.iban || '')}" readonly></div></div>
    <p class="muted small">QR platby zákazníků chodí přímo na tento účet. U plateb kartou platební brána strhne provizi CMYK.cz (a případný dluh z konta) a zbytek pošle sem. Podrobnosti najdete v sekci <a href="#account" data-goto="account">Konto a vyúčtování</a>.</p>
    <button class="btn primary">Uložit profil</button>
  </form>
  <form class="card" id="pwf"><h3>Změna hesla</h3><div class="grid three">
    <div class="field"><label>Současné heslo</label><input type="password" id="old_password" autocomplete="current-password"></div>
    <div class="field"><label>Nové heslo</label><input type="password" id="new_password" autocomplete="new-password"></div>
    <div class="field"><label>&nbsp;</label><button class="btn">Změnit heslo</button></div></div></form>`;
  bindGoto();
  $('#pf').onsubmit = async e => {
    e.preventDefault();
    const body = {}; for (const k of ['brand', 'email', 'phone', 'web', 'description', 'services_text', 'bank_account']) body[k] = $('#' + k).value;
    if (!p.ares_verified) body.name = $('#name').value;
    try { const r = await api('/api/printer/profile', { method: 'PUT', body }); toast(r.notice || 'Profil uložen.', !!r.notice); refreshBanner(); renderProfile(); } catch (err) { fail(err); }
  };
  $('#pwf').onsubmit = async e => {
    e.preventDefault();
    try { await api('/api/auth/change-password', { method: 'POST', body: { old_password: $('#old_password').value, new_password: $('#new_password').value } }); toast('Heslo změněno.'); e.target.reset(); } catch (err) { fail(err); }
  };
}
function bindGoto() { $$('[data-goto]').forEach(a => a.onclick = e => { e.preventDefault(); showTab(a.dataset.goto); }); }

// ---------- provoz a dostupnost ----------
async function renderProvoz() {
  const [p, closures, locs] = await Promise.all([api('/api/printer/profile'), api('/api/printer/closures'), api('/api/printer/locations')]);
  const locName = id => { const l = locs.find(x => x.id === id); return l ? l.name : 'provozovna #' + id; };
  const today = todayIso();
  $('#content').innerHTML = `<form class="card" id="opf">
    <h2>Provoz a dostupnost</h2>
    <div class="field"><label class="check"><input type="checkbox" id="paused" ${p.paused ? 'checked' : ''}><span>Dočasně nepřijímám objednávky<small>Tiskárna zůstane v katalogu, ale zákazníci ji nebudou moci zvolit (např. porucha stroje, nemoc). Rozpracované zakázky to neovlivní.</small></span></label></div>
    <div class="field"><label class="check"><input type="checkbox" id="auto_accept" ${p.auto_accept ? 'checked' : ''}><span>Automaticky přijímat zaplacené objednávky<small>Zaplacená objednávka přejde rovnou do stavu „Přijato – tiskne se“ a zákazník dostane potvrzení bez čekání.</small></span></label></div>
    <div class="grid two">
      <div class="field"><label for="daily_capacity_sheets">Denní kapacita (listů)</label><input id="daily_capacity_sheets" type="number" min="0" step="1" value="${p.daily_capacity_sheets}">
        <p class="muted small" style="margin:4px 0 0">0 = bez omezení. Když zaplacené a přijaté zakázky ve frontě kapacitu překročí, nabídne se zákazníkům běžný termín o den později a expres se dočasně nenabízí.</p></div>
    </div>
    <p class="muted small">Doby vyhotovení a expresní příplatky nastavíte v sekci <a href="#prices" data-goto="prices">Ceník a služby</a>, otevírací dobu u <a href="#locations" data-goto="locations">provozoven</a>.</p>
    <button class="btn primary">Uložit nastavení</button>
  </form>
  <div class="card"><h2>Mimořádné uzavření</h2>
    <p class="muted small" style="margin-top:0">Dovolená, svátky, inventura… V těchto dnech se termíny vyhotovení posunou na nejbližší otevření.</p>
    ${closures.length ? `<div class="tbl-wrap"><table class="tbl"><tr><th>Od</th><th>Do</th><th>Provozovna</th><th>Poznámka</th><th></th></tr>
      ${closures.map(c => `<tr><td>${fmtDate(c.date_from)}</td><td>${fmtDate(c.date_to)}${c.date_to < today ? ' <span class="badge">proběhlo</span>' : c.date_from <= today ? ' <span class="badge warn">právě teď</span>' : ''}</td>
        <td>${c.location_id ? esc(locName(c.location_id)) : 'všechny provozovny'}</td><td class="small">${esc(c.note || '')}</td><td class="right"><button class="btn small danger" data-delc="${c.id}">Smazat</button></td></tr>`).join('')}</table></div>` : '<p class="muted">Žádné plánované uzavření.</p>'}
    <form id="clf" style="margin-top:14px"><div class="grid four">
      <div class="field"><label for="c_from">Zavřeno od *</label><input type="date" id="c_from" required min="${today}"></div>
      <div class="field"><label for="c_to">Zavřeno do (včetně) *</label><input type="date" id="c_to" required min="${today}"></div>
      <div class="field"><label for="c_loc">Provozovna</label><select id="c_loc"><option value="">Všechny provozovny</option>${locs.filter(l => l.active).map(l => `<option value="${l.id}">${esc(l.name)}</option>`).join('')}</select></div>
      <div class="field"><label for="c_note">Poznámka</label><input id="c_note" maxlength="200" placeholder="např. Vánoční svátky"></div>
    </div><button class="btn">+ Přidat uzavření</button></form>
  </div>`;
  bindGoto();
  $('#c_from').onchange = () => { if (!$('#c_to').value || $('#c_to').value < $('#c_from').value) $('#c_to').value = $('#c_from').value; };
  $('#opf').onsubmit = async e => {
    e.preventDefault();
    try {
      const r = await api('/api/printer/profile', { method: 'PUT', body: { paused: $('#paused').checked, auto_accept: $('#auto_accept').checked, daily_capacity_sheets: $('#daily_capacity_sheets').value || 0 } });
      toast(r.notice || 'Nastavení uloženo.', !!r.notice); await refreshBanner(); renderProvoz();
    } catch (err) { fail(err); }
  };
  $('#clf').onsubmit = async e => {
    e.preventDefault();
    try {
      await api('/api/printer/closures', { method: 'POST', body: { date_from: $('#c_from').value, date_to: $('#c_to').value, location_id: $('#c_loc').value || null, note: $('#c_note').value } });
      toast('Uzavření uloženo.'); renderProvoz();
    } catch (err) { fail(err); }
  };
  $$('[data-delc]').forEach(b => b.onclick = async () => {
    if (!confirm('Smazat toto uzavření?')) return;
    try { await api('/api/printer/closures/' + b.dataset.delc, { method: 'DELETE' }); toast('Smazáno.'); renderProvoz(); } catch (err) { fail(err); }
  });
}

// ---------- provozovny ----------
async function renderLocations() {
  const list = await api('/api/printer/locations');
  $('#content').innerHTML = `<div class="row"><h2 style="margin:0">Provozovny</h2><div class="spacer"></div><button class="btn primary" id="addLoc">+ Přidat provozovnu</button></div>
    <p class="muted small">Každá provozovna se zobrazuje na mapě a zákazník si ji volí jako místo vyzvednutí.</p>
    ${list.length ? list.map(l => { let h = {}; try { h = JSON.parse(l.hours_json); } catch {} const hh = {}; for (const d in h) hh[d] = h[d] ? { text: h[d] } : null;
      return `<div class="card"><div class="row"><h3 style="margin:0">${esc(l.name)}</h3>${l.active ? '' : '<span class="badge">neaktivní</span>'}${l.lat == null ? '<span class="badge warn">chybí poloha</span>' : ''}
        <div class="spacer"></div><button class="btn small" data-edit="${l.id}">Upravit</button><button class="btn small danger" data-del="${l.id}">Smazat</button></div>
        <div class="grid two" style="margin-top:8px"><div class="small">${esc(l.street)}, ${esc(l.zip || '')} ${esc(l.city)}<br>${esc(l.phone || '')} ${esc(l.email || '')}</div><div>${hoursTable(hh)}</div></div></div>`; }).join('')
    : '<div class="card muted">Zatím nemáte žádnou provozovnu.</div>'}`;
  $('#addLoc').onclick = () => editLocation(null);
  $$('[data-edit]').forEach(b => b.onclick = () => editLocation(list.find(l => l.id === +b.dataset.edit)));
  $$('[data-del]').forEach(b => b.onclick = async () => {
    if (!confirm('Smazat provozovnu?')) return;
    try { const r = await api('/api/printer/locations/' + b.dataset.del, { method: 'DELETE' }); if (r.notice) toast(r.notice, true); toast(r.deactivated ? 'Provozovna má historii objednávek – byla deaktivována.' : 'Smazáno.'); renderLocations(); refreshBanner(); } catch (e) { fail(e); }
  });
}

function editLocation(l) {
  l = l || { name: '', street: '', city: '', zip: '', phone: PROFILE.phone, email: PROFILE.email, lat: null, lng: null, active: 1,
    hours_json: JSON.stringify({ 1: '08:00-17:00', 2: '08:00-17:00', 3: '08:00-17:00', 4: '08:00-17:00', 5: '08:00-17:00', 6: '', 0: '' }) };
  let h = {}; try { h = JSON.parse(l.hours_json); } catch {}
  const f = (id, label, val, attrs = '') => `<div class="field"><label for="l_${id}">${label}</label><input id="l_${id}" value="${esc(val ?? '')}" ${attrs}></div>`;
  const d = openDialog(l.id ? 'Upravit provozovnu' : 'Nová provozovna', `<form id="lf">
    <div class="grid two"><div>
      ${f('name', 'Název provozovny *', l.name, 'required placeholder="např. Pobočka Dejvice"')}
      ${f('street', 'Ulice a číslo *', l.street, 'required')}
      <div class="grid two">${f('city', 'Město *', l.city, 'required list="cities"')}${f('zip', 'PSČ', l.zip)}</div>
      <datalist id="cities">${META.cities.map(c => `<option>${esc(c.name)}</option>`).join('')}</datalist>
      <div class="grid two">${f('phone', 'Telefon', l.phone)}${f('email', 'E-mail provozovny', l.email, 'type=email')}</div>
      <label><input type="checkbox" id="l_active" ${l.active ? 'checked' : ''}> Aktivní (přijímá objednávky)</label>
      <h3 style="margin-top:14px">Otevírací doba</h3>
      <p class="muted small">Formát 08:00-17:00, prázdné = zavřeno.</p>
      ${[1, 2, 3, 4, 5, 6, 0].map(dd => `<div class="row" style="margin-bottom:4px"><span style="width:30px">${DAYS[dd]}</span><input data-day="${dd}" value="${esc(h[dd] || '')}" placeholder="zavřeno" style="max-width:160px"></div>`).join('')}
    </div><div>
      <label>Poloha na mapě * <span class="muted small">(klikněte do mapy nebo vyhledejte adresu)</span></label>
      <div class="row" style="margin-bottom:6px"><button type="button" class="btn small" id="geocode">Najít podle adresy</button><span class="small muted" id="coords"></span></div>
      <div id="lmap" style="height:380px;border-radius:10px"></div>
    </div></div>
    <button class="btn primary" style="margin-top:14px">Uložit provozovnu</button></form>`, { wide: true });
  let lat = l.lat, lng = l.lng, marker;
  const lmap = makeMap($('#lmap', d), lat != null ? [lat, lng] : [49.8, 15.5], lat != null ? 16 : 7);
  const setPos = (a, b, zoom) => {
    lat = +a.toFixed(6); lng = +b.toFixed(6);
    if (marker) marker.setLatLng([lat, lng]); else marker = L.marker([lat, lng], { icon: pin(), draggable: true }).addTo(lmap).on('dragend', e => setPos(e.target.getLatLng().lat, e.target.getLatLng().lng));
    $('#coords', d).textContent = `${lat}, ${lng}`;
    if (zoom) lmap.setView([lat, lng], zoom);
  };
  if (lat != null) setPos(lat, lng);
  setTimeout(() => lmap.invalidateSize(), 100);
  lmap.on('click', e => setPos(e.latlng.lat, e.latlng.lng));
  $('#geocode', d).onclick = async () => {
    const q = `${$('#l_street', d).value}, ${$('#l_city', d).value}, Česko`;
    try {
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=cz&q=' + encodeURIComponent(q)).then(r => r.json());
      if (r[0]) setPos(+r[0].lat, +r[0].lon, 17); else toast('Adresu se nepodařilo najít – klikněte do mapy.', true);
    } catch { toast('Vyhledávání adres je nedostupné – klikněte do mapy.', true); }
  };
  $('#lf', d).onsubmit = async e => {
    e.preventDefault();
    const hours = {}; $$('[data-day]', d).forEach(i => hours[i.dataset.day] = i.value.trim());
    const body = { name: $('#l_name', d).value, street: $('#l_street', d).value, city: $('#l_city', d).value, zip: $('#l_zip', d).value,
      phone: $('#l_phone', d).value, email: $('#l_email', d).value, active: $('#l_active', d).checked, lat, lng, hours };
    try {
      if (l.id) { const r = await api('/api/printer/locations/' + l.id, { method: 'PUT', body }); if (r.notice) toast(r.notice, true); }
      else await api('/api/printer/locations', { method: 'POST', body });
      d.close(); toast('Provozovna uložena.'); renderLocations(); refreshBanner();
    } catch (err) { fail(err); }
  };
}

// ---------- ceník ----------
const PRICE_COLS = [['bw_simplex', 'ČB jednostranně'], ['bw_duplex', 'ČB oboustranně'], ['color_simplex', 'Barva jednostranně'], ['color_duplex', 'Barva oboustranně']];
const BIND_TYPES = ['ring', 'thermal', 'hard'];
function priceRowsFrom(items) {
  const rows = {};
  for (const it of items) (rows[it.paper_size + '|' + it.paper_weight] ||= {})[it.color + '_' + it.sides] = it.price;
  const order = k => { const [s, w] = k.split('|'); return META.paper_sizes.indexOf(s) * 1000 + +w; };
  return Object.fromEntries(Object.entries(rows).sort(([a], [b]) => order(a) - order(b)));
}
function priceRowHtml(key, vals = {}) {
  const [s, w] = key.split('|');
  return `<tr data-row="${esc(key)}"><td><strong>${esc(s)}</strong> ${esc(w)} g/m²</td>
    ${PRICE_COLS.map(([c, l]) => `<td><input class="pr" data-col="${c}" value="${esc(fmtPrice(vals[c]))}" placeholder="–" inputmode="decimal" aria-label="${esc(s + ' ' + w + ' g/m², ' + l)}"></td>`).join('')}
    <td><button type="button" class="btn small danger" data-rmrow title="Odebrat řádek">✕</button></td></tr>`;
}
async function renderPrices() {
  const [pr, p] = await Promise.all([api('/api/printer/prices'), api('/api/printer/profile')]);
  let rows = priceRowsFrom(pr.items);
  if (!Object.keys(rows).length) rows = { 'A4|80': {} };
  const bind = t => (pr.bindings.find(b => b.type === t) || {}).price;
  const extra = t => (pr.extras.find(b => b.type === t) || {}).price;
  $('#content').innerHTML = `<form id="prf">
    <div class="card">
      <div class="row"><h2 style="margin:0">Ceník tisku</h2><div class="spacer"></div>
        <select id="tplSel" style="width:auto" aria-label="Šablona ceníku"><option value="">Šablona ceníku…</option></select><button type="button" class="btn small" id="tplBtn">Načíst šablonu</button></div>
      <p class="muted small">Cena v Kč <strong>za list (arch)</strong> včetně DPH. Oboustranný list = 2 strany. Prázdné pole = službu nenabízíte. Každý řádek je kombinace formátu a gramáže (A4 až A0).</p>
      <div class="tbl-wrap"><table class="tbl price-grid"><thead><tr><th>Papír</th>${PRICE_COLS.map(([, l]) => `<th>${l}</th>`).join('')}<th></th></tr></thead>
        <tbody id="rows">${Object.entries(rows).map(([k, v]) => priceRowHtml(k, v)).join('')}</tbody></table></div>
      <div class="row" style="margin-top:10px"><select id="newSize" style="width:auto">${META.paper_sizes.map(s => `<option>${esc(s)}</option>`).join('')}</select>
        <select id="newWeight" style="width:auto">${META.paper_weights.map(w => `<option value="${w}">${w} g/m²</option>`).join('')}</select>
        <button type="button" class="btn small" id="addRow">+ Přidat papír</button>
        <div class="spacer"></div>
        <span class="inline-input"><label for="bulkPct" style="margin:0;white-space:nowrap">Upravit všechny ceny o</label><input id="bulkPct" type="number" step="0.5" min="-90" max="500" placeholder="± %" style="width:90px"> %</span>
        <button type="button" class="btn small" id="bulkBtn">Přepočítat</button></div>
      <p class="muted small" style="margin:6px 0 0">Hromadná úprava přepočítá ceny tisku, vazeb i doplňkových služeb ve formuláři (zaokrouhleno na 0,10 Kč). Změny se projeví až po uložení.</p>
    </div>
    <div class="card">
      <h2>Vazby</h2>
      <div class="grid three">${BIND_TYPES.map(t => `<div class="field"><label for="b_${t}">${esc(META.bindings[t])} (Kč / ks)</label><input class="pr" id="b_${t}" value="${esc(fmtPrice(bind(t)))}" placeholder="nenabízím" inputmode="decimal"></div>`).join('')}</div>
      <h2 style="margin-top:8px">Doplňkové služby</h2>
      <div class="grid two">${Object.entries(META.extras).map(([t, e]) => `<div class="field"><label for="e_${t}">${esc(e.label)} (Kč / ${esc(e.unit)})</label><input class="pr" id="e_${t}" value="${esc(fmtPrice(extra(t)))}" placeholder="nenabízím" inputmode="decimal"></div>`).join('')}</div>
      <div class="field" style="max-width:320px"><label for="min_order">Minimální cena objednávky (Kč)</label><input id="min_order" type="number" min="0" step="1" value="${p.min_order}"></div>
    </div>
    <div class="card">
      <h2>Doba vyhotovení a expres</h2>
      <div class="grid three"><div class="field"><label for="standard_hours">Běžná doba vyhotovení (hodin)</label><input id="standard_hours" type="number" min="1" max="240" value="${p.standard_hours}"></div></div>
      <div class="grid three">
        <div class="field"><label class="check"><input type="checkbox" id="express_enabled" ${p.express_enabled ? 'checked' : ''}><span>Nabízím expres</span></label></div>
        <div class="field"><label for="express_hours">Expres – doba vyhotovení (hodin)</label><input id="express_hours" type="number" min="1" max="48" value="${p.express_hours}"></div>
        <div class="field"><label for="express_surcharge_pct">Expres – příplatek (%)</label><input id="express_surcharge_pct" type="number" min="0" max="500" value="${p.express_surcharge_pct}"></div>
      </div>
      <div class="grid three">
        <div class="field"><label class="check"><input type="checkbox" id="super_enabled" ${p.super_enabled ? 'checked' : ''}><span>Nabízím super expres<small>na počkání / do hodiny</small></span></label></div>
        <div class="field"><label for="super_hours">Super expres – doba (hodin)</label><input id="super_hours" type="number" min="1" max="24" value="${p.super_hours}"></div>
        <div class="field"><label for="super_surcharge_pct">Super expres – příplatek (%)</label><input id="super_surcharge_pct" type="number" min="0" max="500" value="${p.super_surcharge_pct}"></div>
      </div>
      <p class="muted small">Super expres musí být rychlejší než expres. Pokud vyhotovení připadne mimo otevírací dobu provozovny, zákazníkovi se zobrazí nejbližší otevření.</p>
    </div>
    <button class="btn primary big">Uložit ceník</button></form>`;
  const bindRm = () => $$('[data-rmrow]').forEach(b => b.onclick = () => b.closest('tr').remove());
  bindRm();
  $('#addRow').onclick = () => {
    const key = $('#newSize').value + '|' + $('#newWeight').value;
    if ($$('#rows tr').some(tr => tr.dataset.row === key)) return toast('Tento papír už v ceníku je.', true);
    $('#rows').insertAdjacentHTML('beforeend', priceRowHtml(key)); bindRm();
  };
  let templates = [];
  api('/api/printer/price-templates').then(t => { templates = t; $('#tplSel').insertAdjacentHTML('beforeend', t.map(x => `<option value="${esc(x.key)}">${esc(x.name)}</option>`).join('')); }).catch(() => {});
  $('#tplBtn').onclick = () => {
    const t = templates.find(x => x.key === $('#tplSel').value);
    if (!t) return toast('Vyberte šablonu ceníku.', true);
    if (!confirm(`Načíst šablonu „${t.name}“? Současné ceny tisku, vazeb a doplňkových služeb ve formuláři budou přepsány. Nic se neuloží, dokud nekliknete na „Uložit ceník“.`)) return;
    $('#rows').innerHTML = Object.entries(priceRowsFrom(t.items)).map(([k, v]) => priceRowHtml(k, v)).join(''); bindRm();
    for (const b of BIND_TYPES) $('#b_' + b).value = fmtPrice((t.bindings.find(x => x.type === b) || {}).price);
    for (const e of Object.keys(META.extras)) $('#e_' + e).value = fmtPrice((t.extras.find(x => x.type === e) || {}).price);
    toast('Šablona načtena – zkontrolujte ceny a uložte.');
  };
  $('#bulkBtn').onclick = () => {
    const pct = parseFloat(String($('#bulkPct').value).replace(',', '.'));
    if (!Number.isFinite(pct) || pct === 0 || pct <= -90 || pct > 500) return toast('Zadejte změnu v procentech, např. 5 nebo −10.', true);
    let n = 0;
    $$('#prf input.pr').forEach(i => {
      const v = parsePrice(i.value); if (v == null) return;
      let nv = Math.round(v * (1 + pct / 100) * 10) / 10;
      if (v > 0 && nv < 0.1) nv = 0.1;
      i.value = fmtPrice(nv); n++;
    });
    toast(n ? `Upraveno ${pn(n, 'cena', 'ceny', 'cen')} o ${num(pct)} %. Nezapomeňte ceník uložit.` : 'Ve formuláři nejsou žádné ceny.');
  };
  $('#prf').onsubmit = async e => {
    e.preventDefault();
    const items = [];
    $$('#rows tr').forEach(tr => { const [paper_size, w] = tr.dataset.row.split('|');
      $$('[data-col]', tr).forEach(i => { if (i.value.trim()) { const [color, sides] = i.dataset.col.split('_'); items.push({ paper_size, paper_weight: +w, color, sides, price: i.value.trim() }); } }); });
    const bindings = BIND_TYPES.map(type => ({ type, price: $('#b_' + type).value.trim() })).filter(b => b.price);
    const extras = Object.keys(META.extras).map(type => ({ type, price: $('#e_' + type).value.trim() })).filter(b => b.price);
    try {
      await api('/api/printer/profile', { method: 'PUT', body: { min_order: $('#min_order').value, standard_hours: $('#standard_hours').value,
        express_enabled: $('#express_enabled').checked, express_hours: $('#express_hours').value, express_surcharge_pct: $('#express_surcharge_pct').value,
        super_enabled: $('#super_enabled').checked, super_hours: $('#super_hours').value, super_surcharge_pct: $('#super_surcharge_pct').value } });
      const r = await api('/api/printer/prices', { method: 'PUT', body: { items, bindings, extras } });
      if (r.notice) toast(r.notice, true);
      toast('Ceník uložen.'); refreshBanner(); renderPrices();
    } catch (err) { fail(err); }
  };
}

// ---------- akce a slevy ----------
const WEEK = [1, 2, 3, 4, 5, 6, 0];
function promoState(p) {
  const today = todayIso();
  if (!p.active) return ['', 'neaktivní'];
  if (p.valid_to && p.valid_to < today) return ['', 'skončila'];
  if (p.max_uses != null && p.used_count >= p.max_uses) return ['', 'vyčerpána'];
  if (p.valid_from && p.valid_from > today) return ['cyan', 'naplánovaná'];
  return ['ok', 'aktivní'];
}
function promoConditions(p) {
  const c = [];
  if (p.min_total > 0) c.push('objednávka od ' + money(p.min_total));
  if (p.weekdays) { const w = String(p.weekdays).split(',').map(Number); c.push(WEEK.filter(d => w.includes(d)).map(d => DAYS[d]).join(', ')); }
  if (p.hour_from != null) c.push(`${p.hour_from}:00–${p.hour_to}:00`);
  if (p.student_only) c.push('jen ověření studenti');
  if (p.first_order_only) c.push('jen první objednávka zákazníka');
  if (p.valid_from || p.valid_to) c.push(`${p.valid_from ? 'od ' + fmtDate(p.valid_from) : ''}${p.valid_from && p.valid_to ? ' ' : ''}${p.valid_to ? 'do ' + fmtDate(p.valid_to) : ''}`);
  return c.join(' · ') || 'bez omezení';
}
async function renderPromos() {
  const list = await api('/api/printer/promotions');
  $('#content').innerHTML = `<div class="card"><div class="row"><h2 style="margin:0">Akce a slevy</h2><div class="spacer"></div><button class="btn primary" id="addPromo">+ Nová akce</button></div>
    <div class="alert info small" style="margin:12px 0 0">Slevu z vaší akce <strong>hradíte vy</strong> – zákazník zaplatí nižší cenu a provize CMYK.cz (${num(commPct())} %) se počítá až ze zlevněné ceny.
      Akce bez kódu se uplatní automaticky, když objednávka splní podmínky; akce s kódem jen po zadání kódu (letáky, sociální sítě). Sčítají se jen se slevami hrazenými CMYK.cz – z vašich akcí se použije vždy ta nejvýhodnější.</div></div>
    ${list.length ? `<div class="tbl-wrap"><table class="tbl"><tr><th>Akce</th><th>Sleva</th><th>Kód</th><th>Podmínky</th><th class="right">Použito</th><th>Stav</th><th></th></tr>
      ${list.map(p => { const [cls, label] = promoState(p); return `<tr><td><strong>${esc(p.name)}</strong></td><td>${p.kind === 'percent' ? num(p.value) + ' %' : money(p.value)}</td>
        <td>${p.code ? `<code>${esc(p.code)}</code>` : '<span class="muted small">automaticky</span>'}</td><td class="small">${esc(promoConditions(p))}</td>
        <td class="right">${p.used_count}${p.max_uses != null ? ' / ' + p.max_uses : '×'}</td><td><span class="badge ${cls}">${label}</span></td>
        <td class="right" style="white-space:nowrap"><button class="btn small" data-edit="${p.id}">Upravit</button> <button class="btn small" data-toggle="${p.id}">${p.active ? 'Deaktivovat' : 'Aktivovat'}</button>
          ${p.used_count ? '' : ` <button class="btn small danger" data-del="${p.id}" title="Smazat">✕</button>`}</td></tr>`; }).join('')}</table></div>`
      : '<div class="card muted">Zatím nemáte žádné akce. Vyzkoušejte třeba slevu pro studenty, „happy hours“ v klidných hodinách nebo slevu na první objednávku.</div>'}`;
  $('#addPromo').onclick = () => editPromo(null);
  $$('[data-edit]').forEach(b => b.onclick = () => editPromo(list.find(p => p.id === +b.dataset.edit)));
  $$('[data-toggle]').forEach(b => b.onclick = async () => {
    const p = list.find(x => x.id === +b.dataset.toggle);
    try { await api('/api/printer/promotions/' + p.id, { method: 'PUT', body: { active: !p.active } }); toast(p.active ? 'Akce deaktivována.' : 'Akce aktivována.'); renderPromos(); } catch (e) { fail(e); }
  });
  $$('[data-del]').forEach(b => b.onclick = async () => {
    if (!confirm('Smazat akci? Dosud nebyla použita, smaže se úplně.')) return;
    try { const r = await api('/api/printer/promotions/' + b.dataset.del, { method: 'DELETE' }); toast(r.deactivated ? 'Akce už byla použita – byla deaktivována.' : 'Akce smazána.'); renderPromos(); } catch (e) { fail(e); }
  });
}
function editPromo(p) {
  p = p || { name: '', kind: 'percent', value: '', code: '', min_total: 0, valid_from: '', valid_to: '', weekdays: null, hour_from: null, hour_to: null, student_only: 0, first_order_only: 0, max_uses: null, active: 1 };
  const wd = p.weekdays ? String(p.weekdays).split(',').map(Number) : [];
  const d = openDialog(p.id ? 'Upravit akci' : 'Nová akce', `<form id="pmf">
    <div class="grid two">
      <div class="field"><label for="pm_name">Název akce * <span class="muted small">(zobrazí se zákazníkům)</span></label><input id="pm_name" required maxlength="120" value="${esc(p.name)}" placeholder="např. Studentská sleva"></div>
      <div class="field"><label>Výše slevy *</label><div class="inline-input"><input id="pm_value" required inputmode="decimal" value="${esc(fmtPrice(p.value))}" style="max-width:120px">
        <select id="pm_kind" style="width:auto"><option value="percent" ${p.kind === 'percent' ? 'selected' : ''}>%</option><option value="fixed" ${p.kind === 'fixed' ? 'selected' : ''}>Kč</option></select></div></div>
      <div class="field"><label for="pm_code">Slevový kód <span class="muted small">(nepovinné)</span></label><input id="pm_code" maxlength="30" value="${esc(p.code || '')}" placeholder="bez kódu = automaticky" style="text-transform:uppercase"></div>
      <div class="field"><label for="pm_min">Minimální cena objednávky (Kč)</label><input id="pm_min" type="number" min="0" step="1" value="${p.min_total || 0}"></div>
      <div class="field"><label for="pm_from">Platí od</label><input id="pm_from" type="date" value="${esc(p.valid_from || '')}"></div>
      <div class="field"><label for="pm_to">Platí do (včetně)</label><input id="pm_to" type="date" value="${esc(p.valid_to || '')}"></div>
    </div>
    <div class="field"><label>Dny v týdnu <span class="muted small">(nic nezaškrtnuto = všechny dny)</span></label>
      <div class="weekdays">${WEEK.map(n => `<label><input type="checkbox" data-wd="${n}" ${wd.includes(n) ? 'checked' : ''}> ${DAYS[n]}</label>`).join('')}</div></div>
    <div class="grid two">
      <div class="field"><label>Happy hours <span class="muted small">(celé hodiny, pražský čas; prázdné = celý den)</span></label>
        <div class="inline-input"><input id="pm_hf" type="number" min="0" max="23" step="1" value="${p.hour_from ?? ''}" placeholder="od"> – <input id="pm_ht" type="number" min="1" max="24" step="1" value="${p.hour_to ?? ''}" placeholder="do"> h</div></div>
      <div class="field"><label for="pm_max">Maximální počet použití</label><input id="pm_max" type="number" min="1" step="1" value="${p.max_uses ?? ''}" placeholder="neomezeně">${p.id ? `<p class="muted small" style="margin:4px 0 0">Dosud použito: ${pn(p.used_count, 'krát', 'krát', 'krát')}</p>` : ''}</div>
    </div>
    <div class="field"><label class="check"><input type="checkbox" id="pm_student" ${p.student_only ? 'checked' : ''}><span>Jen pro ověřené studenty<small>student přihlášený školním e-mailem</small></span></label></div>
    <div class="field"><label class="check"><input type="checkbox" id="pm_first" ${p.first_order_only ? 'checked' : ''}><span>Jen první objednávka zákazníka</span></label></div>
    <div class="field"><label class="check"><input type="checkbox" id="pm_active" ${p.active ? 'checked' : ''}><span>Akce je aktivní</span></label></div>
    <p class="muted small">Slevu hradíte vy; provize ${num(commPct())} % se počítá ze zlevněné ceny.</p>
    <button class="btn primary">Uložit akci</button></form>`);
  $('#pmf', d).onsubmit = async e => {
    e.preventDefault();
    const body = { name: $('#pm_name', d).value, kind: $('#pm_kind', d).value, value: $('#pm_value', d).value, code: $('#pm_code', d).value.trim(),
      min_total: $('#pm_min', d).value || 0, valid_from: $('#pm_from', d).value, valid_to: $('#pm_to', d).value,
      weekdays: $$('[data-wd]', d).filter(i => i.checked).map(i => +i.dataset.wd),
      hour_from: $('#pm_hf', d).value, hour_to: $('#pm_ht', d).value, max_uses: $('#pm_max', d).value,
      student_only: $('#pm_student', d).checked, first_order_only: $('#pm_first', d).checked, active: $('#pm_active', d).checked };
    try {
      if (p.id) await api('/api/printer/promotions/' + p.id, { method: 'PUT', body }); else await api('/api/printer/promotions', { method: 'POST', body });
      d.close(); toast('Akce uložena.'); renderPromos();
    } catch (err) { fail(err); }
  };
}

// ---------- propagace ----------
const balanceText = b => b > 0 ? `přeplatek (kredit) ${money(b)}` : b < 0 ? `dluh vůči CMYK.cz ${money(-b)}` : 'vyrovnáno';
async function renderBoosts() {
  const b = await api('/api/printer/boosts');
  const now = new Date();
  const active = x => x.status === 'active' && parseTs(x.ends_at) > now;
  const myTop = new Set(b.boosts.filter(x => x.plan === 'top' && active(x)).map(x => String(x.city).toLocaleLowerCase('cs')));
  const hasHl = b.boosts.some(x => x.plan === 'highlight' && active(x));
  const available = b.balance + b.credit_limit;
  const notActive = PROFILE.status !== 'active';
  const noFree = b.cities.every(c => myTop.has(c.city.toLocaleLowerCase('cs')) || c.taken >= c.slots);
  $('#content').innerHTML = `<div class="card"><h2>Propagace</h2>
    <p class="muted small" style="margin-top:0">Propagace se platí z vašeho konta u CMYK.cz na ${pn(b.days, 'den', 'dny', 'dní')}. Propagované nabídky jsou zákazníkům vždy zřetelně označeny „Propagováno“ – pořadí ostatních nabídek se řídí vzdáleností, cenou a hodnocením.</p>
    <div class="grid three">
      <div><div class="muted small">Zůstatek konta</div><div class="balance-big ${b.balance < 0 ? 'neg' : b.balance > 0 ? 'pos' : ''}" style="font-size:1.5rem">${money(b.balance)}</div><div class="small muted">${balanceText(b.balance)}</div></div>
      <div><div class="muted small">Limit dluhu</div><div style="font-size:1.5rem;font-weight:800">${money(b.credit_limit)}</div></div>
      <div><div class="muted small">Můžete utratit</div><div style="font-size:1.5rem;font-weight:800">${money(Math.max(0, available))}</div><div class="small"><a href="#account" data-goto="account">Předplatit kredit</a></div></div>
    </div>
    ${notActive ? '<div class="alert warn small" style="margin:14px 0 0">Propagaci lze zakoupit jen pro zveřejněný profil.</div>' : ''}</div>
    <div class="grid two">
      <div class="card offer-card"><h3>TOP pozice ve městě <span class="badge mag">Propagováno</span></h3>
        <div class="price-tag">${money(b.prices.top)} <span class="small muted" style="font-weight:400">/ ${pn(b.days, 'den', 'dny', 'dní')}</span></div>
        <p class="small">Vaše provozovny v daném městě se zákazníkům zobrazí na prvních místech nabídek. V každém městě jsou jen ${pn(b.cities[0] ? b.cities[0].slots : 2, 'TOP pozice', 'TOP pozice', 'TOP pozic')}.</p>
        ${b.cities.length ? `<div class="field"><label for="topCity">Město</label><select id="topCity">${noFree ? '<option value="">– žádné volné město –</option>' : ''}${b.cities.map(c => { const mine = myTop.has(c.city.toLocaleLowerCase('cs')); const full = c.taken >= c.slots;
          return `<option value="${esc(c.city)}" ${mine || full ? 'disabled' : ''}>${esc(c.city)} – ${mine ? 'již máte' : full ? 'obsazeno' : `volno ${c.slots - c.taken} z ${c.slots}`}</option>`; }).join('')}</select></div>
          ${noFree ? '<p class="small muted">Ve všech vašich městech už TOP pozici máte, nebo jsou volná místa obsazená.</p>' : ''}
          <button class="btn primary" id="buyTop" ${notActive || noFree ? 'disabled' : ''}>Koupit TOP pozici</button>`
        : '<p class="muted small">Nemáte žádnou aktivní provozovnu.</p>'}
      </div>
      <div class="card offer-card"><h3>Zvýraznění nabídky <span class="badge mag">Propagováno</span></h3>
        <div class="price-tag">${money(b.prices.highlight)} <span class="small muted" style="font-weight:400">/ ${pn(b.days, 'den', 'dny', 'dní')}</span></div>
        <p class="small">Vaše nabídky budou ve výsledcích ve všech městech barevně zvýrazněné, pořadí se nemění.</p>
        <button class="btn primary" id="buyHl" ${notActive || hasHl ? 'disabled' : ''}>${hasHl ? 'Zvýraznění máte aktivní' : 'Koupit zvýraznění'}</button>
      </div>
    </div>
    <div class="card"><h3>Vaše propagace</h3>
      ${b.boosts.length ? `<div class="tbl-wrap"><table class="tbl"><tr><th>Typ</th><th>Od</th><th>Do</th><th class="right">Cena</th><th>Stav</th></tr>
        ${b.boosts.map(x => `<tr><td>${x.plan === 'top' ? 'TOP pozice – ' + esc(x.city) : 'Zvýraznění'}</td><td>${dt(x.starts_at)}</td><td>${dt(x.ends_at)}</td><td class="right">${money(x.price)}</td>
          <td>${x.status === 'cancelled' ? '<span class="badge err">zrušeno</span>' : active(x) ? '<span class="badge ok">běží</span>' : '<span class="badge">skončilo</span>'}</td></tr>`).join('')}</table></div>` : '<p class="muted">Zatím jste propagaci nekupovali.</p>'}
    </div>`;
  bindGoto();
  const buy = (plan, city) => {
    const price = b.prices[plan];
    const after = b.balance - price;
    const what = plan === 'top' ? `TOP pozici ve městě ${city}` : 'zvýraznění nabídky';
    const d = openDialog('Potvrzení nákupu propagace', `<p>Kupujete <strong>${esc(what)}</strong> na <strong>${pn(b.days, 'den', 'dny', 'dní')}</strong> (do ${fmtDate(new Date(Date.now() + b.days * 864e5).toISOString())}) za <strong>${money(price)}</strong>.</p>
      <p class="small">Částka se strhne z vašeho konta u CMYK.cz. Zůstatek po nákupu: <strong>${money(after)}</strong> (${balanceText(after)}).${after < -b.credit_limit ? ' <span style="color:var(--err)">Překročili byste limit dluhu – nejprve předplaťte kredit.</span>' : ''}</p>
      <p class="small">Vaše nabídka se zákazníkům zobrazí s označením <strong>„Propagováno“</strong>. Propagace se automaticky neprodlužuje.</p>
      <div class="row"><button class="btn primary" id="buyOk">Závazně koupit za ${money(price)}</button><button class="btn" data-close2>Zrušit</button></div>`);
    $('[data-close2]', d).onclick = () => d.close();
    $('#buyOk', d).onclick = async () => {
      try { await api('/api/printer/boosts', { method: 'POST', body: { plan, city } }); d.close(); toast('Propagace zakoupena.'); renderBoosts(); }
      catch (e) { fail(e); }
    };
  };
  const bt = $('#buyTop'); if (bt) bt.onclick = () => buy('top', $('#topCity').value);
  $('#buyHl').onclick = () => buy('highlight', null);
}

// ---------- konto a vyúčtování ----------
const INVOICE_STATUS = { settled: ['ok', 'vyrovnáno započtením'], issued: ['warn', 'k úhradě'], paid: ['ok', 'uhrazeno'], cancelled: ['', 'stornováno'] };
async function renderAccount() {
  const [a, inv] = await Promise.all([api('/api/printer/account'), api('/api/printer/invoices')]);
  const b = a.balance;
  const monthSum = a.month.reduce((s, m) => s + m.s, 0);
  const typeLabel = t => (a.entries.find(e => e.type === t) || {}).label || t;
  const showOther = inv.some(i => i.other_amount);
  const defAmount = b < 0 ? Math.max(500, Math.ceil(-b / 100) * 100) : 500;
  $('#content').innerHTML = `<div class="card"><h2>Konto a vyúčtování</h2>
    <div class="grid three">
      <div><div class="muted small">Zůstatek konta</div><div class="balance-big ${b < 0 ? 'neg' : b > 0 ? 'pos' : ''}">${money(b)}</div>
        <div class="small"><strong>${b > 0 ? 'Přeplatek / kredit ve váš prospěch' : b < 0 ? 'Dluh vůči CMYK.cz' : 'Vyrovnáno'}</strong>${b < 0 ? ` – ${-b >= a.settlement_threshold ? 'bude požadován ve vyúčtování, pokud jej do konce měsíce nesníží platby kartou' : 'pod prahem vyúčtování, převede se do dalšího měsíce'}` : b > 0 ? ' – započte se s provizí z dalších objednávek a s propagací' : ''}.</div></div>
      <div><div class="muted small">Limit dluhu</div><div style="font-size:1.5rem;font-weight:800">${money(a.credit_limit)}</div><div class="small muted">do této výše můžete dlužit (provize z QR plateb, propagace)</div></div>
      <div><div class="muted small">Práh pro vyúčtování</div><div style="font-size:1.5rem;font-weight:800">${money(a.settlement_threshold)}</div><div class="small muted">menší dluh se k úhradě nepožaduje</div></div>
    </div>
    <h3 style="margin-top:18px">Jak vypořádání funguje</h3>
    <ol class="explain small">
      <li>Z každé zaplacené objednávky se na konto zapíše provize CMYK.cz (${num(commPct())} %) jako dluh; slevy hrazené CMYK.cz se vám naopak připisují.</li>
      <li>Při platbě kartou platební brána rovnou strhne, co dlužíte (provizi této objednávky i starší dluh), a zbytek vám pošle na účet.</li>
      <li>QR platby chodí celé k vám – provize zůstane na kontě a započte se s další platbou kartou nebo s předplaceným kreditem.</li>
      <li>Jednou měsíčně vystavíme vyúčtování (souhrnný daňový doklad); k úhradě požadujeme jen dluh nad ${money(a.settlement_threshold)}.</li>
    </ol></div>
  <div class="grid two">
    <div class="card"><h3>Tento měsíc</h3>
      ${a.month.length ? `<table class="price-break">${a.month.map(m => `<tr><td>${esc(typeLabel(m.type))}</td><td>${signed(m.s)}</td></tr>`).join('')}<tr class="sum"><td>Změna zůstatku za měsíc</td><td>${signed(Math.round(monthSum * 100) / 100)}</td></tr></table>` : '<p class="muted">Tento měsíc zatím žádné pohyby.</p>'}
    </div>
    <div class="card"><h3>Předplatit kredit</h3>
      ${a.topup.iban || a.topup.account ? `<div class="topup"><div>
        <p class="small" style="margin-top:0">Kredit předem pokryje provize z QR plateb i propagaci, takže vám platební brána nebude strhávat z plateb kartou.</p>
        <div class="field"><label for="tuAmount">Částka (Kč)</label><input id="tuAmount" type="number" min="100" max="100000" step="100" value="${defAmount}"></div>
        <dl class="kv small"><dt>Účet</dt><dd><strong>${esc(a.topup.account || a.topup.iban)}</strong></dd>${a.topup.iban ? `<dt>IBAN</dt><dd>${esc(a.topup.iban)}</dd>` : ''}<dt>Variabilní symbol</dt><dd><strong>${esc(a.topup.vs)}</strong></dd></dl>
        <button class="btn small" id="tuSim" style="margin-top:10px">DEMO: Simulovat připsání</button>
      </div>${a.topup.iban ? `<img id="tuQr" alt="QR platba předplatného" src="/api/printer/account/topup-qr.png?amount=${defAmount}">` : ''}</div>`
      : `<p class="muted">Provozovatel zatím nenastavil účet pro předplatné.</p>`}
    </div>
  </div>
  <div class="card"><h3>Pohyby na kontě</h3>
    ${a.entries.length ? `<div class="tbl-wrap scroll-box"><table class="tbl"><tr><th>Datum</th><th>Pohyb</th><th>Objednávka</th><th class="right">Částka</th><th>Poznámka</th></tr>
      ${a.entries.map(e => `<tr><td class="small" style="white-space:nowrap">${dt(e.ts)}</td><td>${esc(e.label)}${e.statement_id ? ' <span class="badge" title="Zahrnuto do měsíčního vyúčtování">vyúčtováno</span>' : ''}</td>
        <td>${e.order_code ? `<a href="#" data-open="${esc(e.order_code)}">${esc(e.order_code)}</a>` : '–'}</td><td class="right">${signed(e.amount)}</td><td class="small">${esc(e.note || (e.order_code ? '' : e.ref || ''))}</td></tr>`).join('')}</table></div>` : '<p class="muted">Zatím žádné pohyby.</p>'}
  </div>
  <div class="card"><h3>Měsíční vyúčtování</h3>
    <p class="muted small" style="margin-top:0">Souhrnné daňové doklady za provize a propagaci. Částky: provize a propagace = vaše náklady; strženo bránou a slevy CMYK.cz = již vyrovnáno ve váš prospěch.</p>
    ${inv.length ? `<div class="tbl-wrap"><table class="tbl compact"><tr><th>Doklad / období</th><th class="right">Obj.</th><th class="right">Obrat</th><th class="right">Provize</th><th class="right">Propagace</th><th class="right">Strženo<br>bránou</th><th class="right">Slevy<br>CMYK.cz</th>${showOther ? '<th class="right">Ostatní</th>' : ''}<th class="right">Zůstatek<br>po</th><th class="right">K úhradě</th><th>Stav</th></tr>
      ${inv.map(i => { const [cls, label] = i.status === 'settled' && i.balance_after < 0 ? ['warn', 'pod prahem – převedeno do dalšího měsíce'] : (INVOICE_STATUS[i.status] || ['', i.status]); return `<tr><td><strong>${esc(i.number)}</strong><div class="muted">${esc(monthName(i.period))}${i.due_at && i.status === 'issued' ? ` · splatnost ${fmtDate(i.due_at)}` : ''}</div></td><td class="right">${i.orders_count}</td>
        <td class="right">${money(i.base_amount)}</td><td class="right">${money(i.commission_amount)}</td><td class="right">${money(i.boost_amount)}</td><td class="right">${money(i.withheld_amount)}</td><td class="right">${money(i.platform_discount_amount)}</td>${showOther ? `<td class="right">${signed(i.other_amount)}</td>` : ''}
        <td class="right">${signed(i.balance_after)}</td><td class="right"><strong>${i.amount_due ? money(i.amount_due) : '–'}</strong></td><td><span class="badge ${cls}">${label}</span></td></tr>`; }).join('')}</table></div>
      ${inv.some(i => i.status === 'issued') ? `<p class="small">Úhradu pošlete na účet <strong>${esc(a.topup.account || a.topup.iban)}</strong> s variabilním symbolem = číslo dokladu, nebo dluh vyrovnejte předplacením kreditu.</p>` : ''}`
      : '<p class="muted">Zatím nebylo vystaveno žádné vyúčtování. První vyúčtování vystavíme po skončení měsíce.</p>'}
  </div>`;
  $$('[data-open]').forEach(x => x.onclick = e => { e.preventDefault(); openOrder(x.dataset.open).catch(fail); });
  const amt = $('#tuAmount');
  if (amt) {
    let t;
    amt.oninput = () => { clearTimeout(t); t = setTimeout(() => { const v = Number(amt.value); if (v >= 1 && $('#tuQr')) $('#tuQr').src = '/api/printer/account/topup-qr.png?amount=' + encodeURIComponent(v); }, 300); };
    $('#tuSim').onclick = async () => {
      const v = Number(amt.value);
      if (!confirm(`DEMO: simulovat připsání předplatného ${money(v)} na konto?`)) return;
      try { const r = await api('/api/printer/account/topup-simulate', { method: 'POST', body: { amount: v } }); toast(`Připsáno ${money(v)}. Zůstatek konta: ${money(r.balance)}.`); renderAccount(); } catch (e) { fail(e); }
    };
  }
}

// ---------- uživatelé ----------
async function renderUsers() {
  const list = await api('/api/printer/users');
  const myId = window.ME && ME.user ? ME.user.id : null;
  $('#content').innerHTML = `<div class="card"><h2>Uživatelé</h2>
    <p class="muted small" style="margin-top:0"><strong>Vlastník</strong> má plný přístup včetně ceníku, financí a uživatelů. <strong>Obsluha</strong> zpracovává zakázky (nástěnka, výdej, zprávy, párování plateb z banky) a vidí statistiky a hodnocení.</p>
    <div class="tbl-wrap"><table class="tbl"><tr><th>Jméno</th><th>E-mail</th><th>Role</th><th>Poslední přihlášení</th><th>Stav</th><th></th></tr>
    ${list.map(u => { const me = u.id === myId; return `<tr data-uid="${u.id}"><td>${esc(u.name || '–')}${me ? ' <span class="badge cyan">vy</span>' : ''}</td><td>${esc(u.email)}</td>
      <td><select data-role style="width:auto" ${me ? 'disabled' : ''} aria-label="Role uživatele"><option value="owner" ${u.printer_role === 'owner' ? 'selected' : ''}>vlastník</option><option value="staff" ${u.printer_role === 'staff' ? 'selected' : ''}>obsluha</option></select></td>
      <td class="small">${u.last_login_at ? dt(u.last_login_at) : 'nikdy'}</td><td>${u.active ? '<span class="badge ok">aktivní</span>' : '<span class="badge err">zablokován</span>'}</td>
      <td class="right">${me ? '' : `<button class="btn small ${u.active ? 'danger' : ''}" data-active="${u.active ? 0 : 1}">${u.active ? 'Zablokovat' : 'Odblokovat'}</button>`}</td></tr>`; }).join('')}</table></div></div>
    <form class="card" id="uf"><h3>Přidat uživatele</h3><div class="grid four">
      <div class="field"><label for="u_name">Jméno</label><input id="u_name" maxlength="100"></div>
      <div class="field"><label for="u_email">E-mail *</label><input id="u_email" type="email" required autocomplete="off"></div>
      <div class="field"><label for="u_pw">Heslo * <span class="muted small">(min. 8 znaků)</span></label><input id="u_pw" type="password" minlength="8" required autocomplete="new-password"></div>
      <div class="field"><label for="u_role">Role</label><select id="u_role"><option value="staff">obsluha</option><option value="owner">vlastník</option></select></div>
    </div><p class="muted small" style="margin-top:0">Uživatel dostane e-mail s odkazem na přihlášení; heslo mu sdělte jinou cestou.</p><button class="btn primary">Vytvořit uživatele</button></form>`;
  $$('tr[data-uid]').forEach(tr => {
    const id = tr.dataset.uid;
    const sel = $('[data-role]', tr);
    sel.onchange = async () => { try { await api('/api/printer/users/' + id, { method: 'PUT', body: { printer_role: sel.value } }); toast('Role změněna.'); renderUsers(); } catch (e) { fail(e); renderUsers(); } };
    const ab = $('[data-active]', tr);
    if (ab) ab.onclick = async () => {
      const active = ab.dataset.active === '1';
      if (!active && !confirm('Zablokovat uživatele? Bude okamžitě odhlášen.')) return;
      try { await api('/api/printer/users/' + id, { method: 'PUT', body: { active } }); toast(active ? 'Uživatel odblokován.' : 'Uživatel zablokován.'); renderUsers(); } catch (e) { fail(e); }
    };
  });
  $('#uf').onsubmit = async e => {
    e.preventDefault();
    try {
      await api('/api/printer/users', { method: 'POST', body: { name: $('#u_name').value, email: $('#u_email').value, password: $('#u_pw').value, printer_role: $('#u_role').value } });
      toast('Uživatel vytvořen.'); renderUsers();
    } catch (err) { fail(err); }
  };
}

// ---------- start ----------
(async () => {
  const me = await renderChrome();
  if (!me.user || me.user.role !== 'printer') { location.href = '/prihlaseni.html'; return; }
  META = await api('/api/meta');
  await refreshBanner();
  buildNav();
  // výchozí stav nástěnky (aby se při prvním obnovení nehlásily všechny objednávky jako nové)
  try { trackNew(await api('/api/printer/orders?scope=board')); } catch { /* */ }
  const hashTab = location.hash.slice(1);
  if (new URLSearchParams(location.search).get('vitejte') && isOwner()) {
    $('#banner').insertAdjacentHTML('afterbegin', '<div class="alert ok"><strong>Vítejte!</strong> Účet byl vytvořen. Postupně vyplňte <em>Profil firmy</em> (bankovní účet), <em>Provozovny</em> a <em>Ceník</em> a poté profil zveřejněte.</div>');
    showTab('profile');
  } else showTab(allowedTab(hashTab) ? hashTab : 'board');
  window.addEventListener('hashchange', () => { const t = location.hash.slice(1); if (t !== TAB) showTab(allowedTab(t) ? t : TAB); });
  setInterval(poll, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && LAST_UPDATE && Date.now() - LAST_UPDATE > 20000) poll(); });
})().catch(fail);
