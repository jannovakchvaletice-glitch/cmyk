'use strict';
// Stav objednávky pro zákazníka (přístup přes kód a token z e-mailu)
const qs = new URLSearchParams(location.search);
const CODE = qs.get('kod'), T = qs.get('t');
const FLOW = ['pending_payment', 'paid', 'accepted', 'done', 'ready', 'picked_up'];
const FLOW_LABELS = ['Objednáno', 'Zaplaceno', 'Přijato tiskárnou', 'Vytištěno', 'K vyzvednutí', 'Vyzvednuto'];
const NOTIFY_KEY = 'cmyk_notify_' + CODE;
const DISPUTE_LABELS = { open: 'řeší se', resolved: 'vyřízena', rejected: 'zamítnuta' };
const STAR_WORD = n => `${n} ${n === 1 ? 'hvězdička' : n <= 4 ? 'hvězdičky' : 'hvězdiček'}`;
const pagesWord = n => `${n} ${n === 1 ? 'strana' : (n >= 2 && n <= 4 ? 'strany' : 'stran')}`;
const sheetsWord = n => `${num(n)} ${n === 1 ? 'list' : (n >= 2 && n <= 4 ? 'listy' : 'listů')}`;
const copiesWord = n => `${n} ${n >= 2 && n <= 4 ? 'kopie' : n === 1 ? 'kopie' : 'kopií'}`;
const orderUrl = path => `/api/orders/${encodeURIComponent(CODE)}${path}`;

let lastSig = null, lastStatus = null;

async function load(onlyIfChanged = false) {
  const o = await api(`${orderUrl('')}?t=${encodeURIComponent(T)}`);
  const sig = [o.status, o.messages.length, o.payment_status, o.review ? o.review.reply || 1 : 0, o.dispute ? o.dispute.status : 0].join('|');
  if (onlyIfChanged && sig === lastSig) return;
  if (lastStatus && lastStatus !== o.status) notifyStatus(o);
  lastSig = sig; lastStatus = o.status;
  // zachovat rozepsaný text při překreslení
  const keep = {};
  $$('#app textarea[id], #app input[id]:not([type=radio])').forEach(el => { if (el.value) keep[el.id] = el.value; });
  render(o);
  for (const [id, v] of Object.entries(keep)) { const el = document.getElementById(id); if (el && !el.value) el.value = v; }
}

function render(o) {
  const idx = FLOW.indexOf(o.status);
  const l = o.location;
  const hours = l ? (() => { try { const h = JSON.parse(l.hours_json); const out = {}; for (const d in h) out[d] = h[d] ? { text: h[d] } : null; return out; } catch { return {}; } })() : null;
  const late = o.deadline_at && o.due_at && o.due_at > o.deadline_at;
  $('#app').innerHTML = `
    <div class="row"><div><div class="muted small">Objednávka</div><div class="code-big">${esc(o.code)}</div></div><div class="spacer"></div>${statusBadge(o.status, o.status_label)}</div>
    ${o.status === 'cancelled' ? `<div class="alert err" style="margin-top:14px">Objednávka byla zrušena.${o.cancel_reason ? ' Důvod: ' + esc(o.cancel_reason) : ''}${o.payment_status === 'refunded' ? ' Platba bude vrácena.' : ''}</div>`
      : `<div class="timeline" aria-label="Průběh objednávky">${FLOW.map((s, i) => `<div class="${i <= idx ? 'on' : ''} ${i === idx ? 'current' : ''}" ${i === idx ? 'aria-current="step"' : ''}>${FLOW_LABELS[i]}</div>`).join('')}</div>`}
    ${o.status === 'ready' ? `<div class="alert ok"><strong>Tisk je připraven k vyzvednutí.</strong> Při vyzvednutí nahlaste kód <strong>${esc(o.code)}</strong>.</div>` : ''}
    ${notifyBox(o)}
    <div class="grid two" style="margin-top:16px">
      <div>
        ${o.status === 'pending_payment' ? paymentBox(o) : ''}
        <div class="card">
          <h3>Vyzvednutí</h3>
          ${l ? `<p><strong>${esc(o.printer.name)}</strong> – ${esc(l.name)}<br>${esc(l.street)}, ${esc(l.zip || '')} ${esc(l.city)}<br>
            ${l.phone ? 'Tel.: ' + esc(l.phone) : ''}</p>
            <p>Předpokládané vyhotovení: <strong>${o.due_at ? dShort(o.due_at) : 'dle dohody'}</strong>${o.speed_label && o.express ? ` <span class="badge mag">${esc(o.speed_label)}</span>` : ''}</p>
            ${o.thesis || o.deadline_at ? `<p class="small">${o.thesis ? '<span class="badge cyan">Závěrečná práce</span> ' : ''}${o.deadline_at ? `Termín odevzdání: <strong>${dShort(o.deadline_at)}</strong>${late ? ' <span class="badge err">vyhotovení je plánováno po termínu</span>' : ''}` : ''}</p>` : ''}
            <details><summary>Otevírací doba</summary>${hoursTable(hours)}</details>
            <p class="small"><a target="_blank" rel="noopener" href="https://www.openstreetmap.org/?mlat=${l.lat}&mlon=${l.lng}#map=17/${l.lat}/${l.lng}">Zobrazit na mapě</a></p>` : ''}
        </div>
        ${reviewBox(o)}
        ${disputeBox(o)}
        <div class="card">
          <h3>Zprávy s tiskárnou</h3>
          <div class="messages" id="msgs">${o.messages.length ? o.messages.map(m => `<div class="msg ${m.sender === 'customer' ? 'mine' : ''}">
            <div class="meta">${m.sender === 'customer' ? 'Vy' : m.sender === 'admin' ? 'Podpora CMYK.cz' : m.sender === 'system' ? 'Systém' : 'Tiskárna'} · ${dt(m.created_at)}</div>${esc(m.body)}</div>`).join('') : '<p class="muted small">Zatím žádné zprávy. Pokud bude mít tiskárna dotaz, přijde Vám e-mail.</p>'}</div>
          ${['picked_up', 'cancelled'].includes(o.status) ? '' : `<div class="row" style="margin-top:10px"><label for="msgBody" class="sr-only">Zpráva tiskárně</label><textarea id="msgBody" rows="2" placeholder="Napište zprávu tiskárně…" style="flex:1"></textarea><button class="btn" id="sendMsg">Odeslat</button></div>`}
        </div>
      </div>
      <div class="card">
        <h3>Detail objednávky</h3>
        <p class="small">${esc(o.summary)}</p>
        <ul class="file-rows">${o.files.map(fileRow(o)).join('')}</ul>
        ${o.customer_note ? `<p class="small">Poznámka: ${esc(o.customer_note)}</p>` : ''}
        ${priceLines(o)}
        <p class="muted small">Platba: ${o.payment_method === 'card' ? 'kartou' : 'QR převodem'} · ${o.payment_status === 'paid' ? 'zaplaceno ' + dt(o.paid_at) : o.payment_status === 'refunded' ? 'vráceno' : 'nezaplaceno'}<br>
        ${o.sms_notify ? 'Po dokončení pošleme SMS.<br>' : ''}
        Poskytovatel tisku: ${esc(o.printer.legal_name)}${o.printer.ico ? ', IČO ' + esc(o.printer.ico) : ''}<br>Objednáno: ${dt(o.created_at)}</p>
        <div class="order-actions">
          ${o.status === 'pending_payment' ? '<button class="btn danger small" id="cancelBtn">Zrušit objednávku</button>' : ''}
          <button class="btn small" id="reorderBtn">Objednat znovu</button>
        </div>
        <p class="muted small" style="margin-top:14px">Tento odkaz si uložte – slouží k přístupu k objednávce. Byl Vám zaslán také e-mailem.</p>
      </div>
    </div>`;
  bind(o);
}

const fileRow = o => f => {
  const name = f.deleted_at
    ? `${esc(f.original_name)} <span class="muted">(soubor smazán po době uchování)</span>`
    : `<a href="${orderUrl(`/files/${f.id}`)}?t=${encodeURIComponent(T)}" target="_blank" rel="noopener">${esc(f.original_name)}</a>`;
  const parts = [f.page_range ? `strany ${esc(f.page_range)} (${pagesWord(f.pages_selected ?? f.pages)} z ${f.pages})` : pagesWord(f.pages)];
  if (f.copies) parts.push(copiesWord(f.copies));
  return `<li>${name}${f.participant ? ` <span class="badge cyan">${esc(f.participant)}</span>` : ''}<div class="small muted">${parts.join(' · ')}</div></li>`;
};

function priceLines(o) {
  const line = (label, amount, cls = '') => `<div class="summary-line ${cls}"><span>${label}</span><span>${amount}</span></div>`;
  const rows = [];
  if (o.bw_sheets && o.color_sheets) rows.push(line(`Tisk (${sheetsWord(o.bw_sheets)} ČB + ${sheetsWord(o.color_sheets)} barevně)`, money(o.price_print)));
  else rows.push(line(`Tisk (${sheetsWord(o.sheets)}${o.color_sheets ? ' barevně' : ''})`, money(o.price_print)));
  if (o.price_binding) rows.push(line('Vazba', money(o.price_binding)));
  for (const x of o.extras || []) rows.push(line(`${esc(x.label)} (${x.qty} × ${num(x.unit_price)} Kč)`, money(x.price)));
  if (o.price_express) rows.push(line(`Příplatek – ${esc(o.speed_label || 'expres')}`, money(o.price_express)));
  if (o.price_min_fill) rows.push(line('Doplatek do min. objednávky', money(o.price_min_fill)));
  const credit = o.credit_used || 0, ref = o.referral_bonus || 0;
  const platform = Math.max(0, Math.round(((o.discount_platform || 0) - credit - ref) * 100) / 100);
  if (o.discount_printer || o.discount_platform) rows.push(line('Mezisoučet', money(o.subtotal), 'sub'));
  if (o.discount_printer) rows.push(line('Sleva tiskárny', '−' + money(o.discount_printer), 'disc'));
  if (platform) rows.push(line(`Sleva CMYK.cz${o.coupon_code ? ` (kód ${esc(o.coupon_code)})` : ''}`, '−' + money(platform), 'disc'));
  if (ref) rows.push(line('Sleva za doporučení', '−' + money(ref), 'disc'));
  if (credit) rows.push(line('Kredit CMYK.cz', '−' + money(credit), 'disc'));
  rows.push(line('Celkem', money(o.total), 'total'));
  if (o.discount_note) rows.push(`<p class="small muted" style="margin:6px 0 0">Uplatněné akce: ${esc(o.discount_note)}</p>`);
  return rows.join('');
}

function notifyBox(o) {
  if (!('Notification' in window) || ['picked_up', 'cancelled'].includes(o.status)) return '';
  const on = localStorage.getItem(NOTIFY_KEY) === '1' && Notification.permission === 'granted';
  if (on) return '<p class="small muted">🔔 Upozornění v prohlížeči je zapnuté – dokud máte stránku otevřenou, dáme vědět o změně stavu. <button class="btn small" id="notifyOff">Vypnout</button></p>';
  if (Notification.permission === 'denied') return '<p class="small muted">Upozornění v prohlížeči jsou zablokovaná v nastavení prohlížeče.</p>';
  return '<p><button class="btn small" id="notifyBtn">🔔 Upozornit mě v prohlížeči</button> <span class="small muted">až bude tisk připraven k vyzvednutí</span></p>';
}
function notifyStatus(o) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || localStorage.getItem(NOTIFY_KEY) !== '1') return;
  const body = o.status === 'ready' ? `Tisk je připraven k vyzvednutí – ${o.location ? o.location.name : o.printer.name}. Kód: ${o.code}` : `Nový stav: ${o.status_label}`;
  try { new Notification(`CMYK.cz – objednávka ${o.code}`, { body, tag: 'cmyk-' + o.code }); } catch { /* např. mobilní prohlížeče bez podpory */ }
}

function reviewBox(o) {
  if (o.status !== 'picked_up') return '';
  const r = o.review;
  if (r) return `<div class="card"><h3>Vaše hodnocení</h3>
    <div><span class="stars" aria-label="${STAR_WORD(r.stars)} z 5">${'★'.repeat(r.stars)}${'☆'.repeat(5 - r.stars)}</span> <span class="muted small">${dt(r.created_at)}</span>${r.status === 'hidden' ? ' <span class="badge">skryto moderátorem</span>' : ''}</div>
    ${r.comment ? `<p style="margin:6px 0 0">${esc(r.comment)}</p>` : ''}
    ${r.reply ? `<div class="reply small"><strong>Odpověď tiskárny:</strong> ${esc(r.reply)}</div>` : ''}</div>`;
  return `<div class="card"><h3>Ohodnoťte tiskárnu</h3>
    <p class="small muted">Hodnocení se zobrazí u tiskárny jako ověřený nákup (pod Vaším křestním jménem).</p>
    <fieldset class="field"><legend>Počet hvězdiček</legend><div class="star-input">${[5, 4, 3, 2, 1].map(n => `<input type="radio" name="stars" id="st${n}" value="${n}"><label for="st${n}" title="${STAR_WORD(n)}"><span aria-hidden="true">★</span><span class="sr-only">${STAR_WORD(n)}</span></label>`).join('')}</div></fieldset>
    <div class="field"><label for="revComment">Komentář (nepovinný)</label><textarea id="revComment" rows="3" maxlength="1000"></textarea></div>
    <button class="btn primary" id="sendReview">Odeslat hodnocení</button></div>`;
}

function disputeBox(o) {
  const d = o.dispute;
  const can = ['done', 'ready', 'picked_up'].includes(o.status) && !(d && d.status === 'open');
  let html = '';
  if (d) html += `<div class="card"><h3>Reklamace <span class="badge ${d.status === 'open' ? 'warn' : d.status === 'resolved' ? 'ok' : 'err'}">${esc(DISPUTE_LABELS[d.status] || d.status)}</span></h3>
    <p class="small"><span class="muted">Uplatněno ${dt(d.created_at)}:</span> ${esc(d.reason)}</p>
    ${d.resolution ? `<p class="small"><strong>Vyřízení${d.resolved_at ? ' (' + dt(d.resolved_at) + ')' : ''}:</strong> ${esc(d.resolution)}</p>` : ''}
    ${d.refund_amount ? `<p class="small">Vráceno: <strong>${money(d.refund_amount)}</strong></p>` : ''}
    ${d.status === 'open' ? '<p class="small muted">Reklamaci jsme předali tiskárně a eviduje ji i provozovatel CMYK.cz. O vyřízení Vás budeme informovat e-mailem.</p>' : ''}</div>`;
  if (can) html += `<details class="card" id="disputeCard"><summary><strong>Reklamace</strong> <span class="small muted">– tisk má vadu?</span></summary>
    <div style="margin-top:12px"><div class="field"><label for="disputeReason">Popište vadu (alespoň 10 znaků)</label><textarea id="disputeReason" rows="3" maxlength="2000" placeholder="např. chybí strany 12–14, vazba se rozpadá…"></textarea></div>
    <button class="btn danger" id="sendDispute">Uplatnit reklamaci</button></div></details>`;
  return html;
}

function paymentBox(o) {
  return `<div class="card" style="border-color:var(--m)">
    <h3>Zaplaťte objednávku – ${money(o.total)}</h3>
    <div class="tabs"><button data-pay="card" class="${o.payment_method === 'card' ? 'active' : ''}">💳 Kartou</button><button data-pay="qr" class="${o.payment_method === 'qr' ? 'active' : ''}">▦ QR platba</button></div>
    <div data-pane="card" class="${o.payment_method === 'card' ? '' : 'hidden'}">
      <div class="alert warn small">DEMO platební brána – nezadávejte skutečnou kartu. Použijte 4111 1111 1111 1111 (úspěch) nebo 4000 0000 0000 0002 (zamítnutí).</div>
      <div class="field"><label for="cardNo">Číslo karty</label><input id="cardNo" inputmode="numeric" placeholder="4111 1111 1111 1111" autocomplete="off"></div>
      <div class="grid two"><div class="field"><label for="cardExp">Platnost</label><input id="cardExp" placeholder="12/29" autocomplete="off"></div><div class="field"><label for="cardCvc">CVC</label><input id="cardCvc" placeholder="123" autocomplete="off"></div></div>
      <button class="btn primary" id="payCard" style="width:100%">Zaplatit ${money(o.total)}</button>
    </div>
    <div data-pane="qr" class="${o.payment_method === 'qr' ? '' : 'hidden'}">
      ${o.printer.iban ? `<div class="row" style="align-items:flex-start">
        <img src="${orderUrl('/qr.png')}?t=${encodeURIComponent(T)}" width="200" height="200" alt="QR kód pro platbu">
        <dl class="kv small" style="flex:1;grid-template-columns:110px 1fr;min-width:220px">
          <dt>Příjemce</dt><dd>${esc(o.printer.legal_name)}</dd>
          <dt>Účet</dt><dd>${esc(o.printer.bank_account || '')}<br><span class="muted">${esc(o.printer.iban || '')}</span></dd>
          <dt>Částka</dt><dd><strong>${money(o.total)}</strong></dd>
          <dt>VS</dt><dd><strong>${esc(o.variable_symbol)}</strong></dd>
          <dt>Zpráva</dt><dd>CMYK ${esc(o.code)}</dd>
        </dl>
      </div>
      <p class="muted small">Naskenujte QR kód v mobilním bankovnictví. Po připsání platby na účet tiskárny se objednávka automaticky uvolní k tisku.</p>
      <button class="btn small" id="simTransfer">DEMO: simulovat připsání platby</button>` : '<p class="small">Tato tiskárna nemá nastaven účet pro QR platbu – zaplaťte prosím kartou.</p>'}
    </div>
  </div>`;
}

function bind(o) {
  $$('[data-pay]').forEach(b => b.onclick = () => {
    $$('[data-pay]').forEach(x => x.classList.toggle('active', x === b));
    $$('[data-pane]').forEach(p => p.classList.toggle('hidden', p.dataset.pane !== b.dataset.pay));
  });
  const act = (sel, path, body, msg, clear = []) => { const el = $(sel); if (el) el.onclick = async () => {
    el.disabled = true;
    try {
      await api(orderUrl(path), { method: 'POST', body: { t: T, ...body() } });
      clear.forEach(id => { const f = document.getElementById(id); if (f) f.value = ''; });
      toast(msg); await load();
    } catch (e) { fail(e); el.disabled = false; }
  }; };
  act('#payCard', '/pay-card', () => ({ card_number: $('#cardNo').value }), 'Platba proběhla úspěšně.');
  act('#simTransfer', '/simulate-transfer', () => ({}), 'Platba přijata.');
  act('#sendMsg', '/messages', () => ({ body: $('#msgBody').value }), 'Zpráva odeslána.', ['msgBody']);
  act('#sendReview', '/review', () => ({ stars: Number(($('input[name=stars]:checked') || {}).value) || 0, comment: $('#revComment').value }), 'Děkujeme za hodnocení.', ['revComment']);
  act('#sendDispute', '/dispute', () => ({ reason: $('#disputeReason').value }), 'Reklamace byla odeslána.', ['disputeReason']);
  const c = $('#cancelBtn');
  if (c) c.onclick = async () => {
    if (!confirm('Opravdu zrušit objednávku?')) return;
    try { await api(orderUrl('/cancel'), { method: 'POST', body: { t: T } }); await load(); } catch (e) { fail(e); }
  };
  $('#reorderBtn').onclick = async () => {
    const b = $('#reorderBtn'); b.disabled = true;
    try {
      const r = await api(orderUrl('/reorder'), { method: 'POST', body: { t: T } });
      sessionStorage.setItem('cmyk_prefill', JSON.stringify({ files: r.files, spec: r.spec }));
      location.href = '/objednat.html';
    } catch (e) { fail(e); b.disabled = false; }
  };
  const nb = $('#notifyBtn');
  if (nb) nb.onclick = async () => {
    const p = await Notification.requestPermission();
    if (p === 'granted') { localStorage.setItem(NOTIFY_KEY, '1'); toast('Upozornění zapnuto. Nechte stránku otevřenou.'); }
    else toast('Upozornění nebylo povoleno.', true);
    render(o);
  };
  const off = $('#notifyOff');
  if (off) off.onclick = () => { localStorage.removeItem(NOTIFY_KEY); render(o); };
  const m = $('#msgs'); if (m) m.scrollTop = m.scrollHeight;
}

(async () => {
  await renderChrome();
  if (!CODE || !T) { $('#app').innerHTML = '<div class="alert err">Neplatný odkaz na objednávku.</div>'; return; }
  try { await load(); } catch (e) { $('#app').innerHTML = `<div class="alert err">${esc(e.message)}</div>`; return; }
  setInterval(() => {
    const busy = document.activeElement && document.activeElement.closest('#app') && /INPUT|TEXTAREA/.test(document.activeElement.tagName);
    const watching = localStorage.getItem(NOTIFY_KEY) === '1'; // se zapnutým upozorněním kontrolujeme i na pozadí
    if ((!document.hidden || watching) && !busy) load(true).catch(() => {});
  }, 30000);
})();
