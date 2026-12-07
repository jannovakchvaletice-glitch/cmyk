'use strict';
// Konzole provozovatele
let META;
const C = () => $('#content');
const tabs = { dashboard, orders, disputes, printers, customers, commissions, ledger, boosts, promotions, revenue, moderation, broadcast, users, settings, audit, outbox };
let TABSEQ = 0;      // pořadí přepnutí záložek – zahodí odpovědi předběhnuté novějším vykreslením
let CUR_TAB = null;
function showTab(t, arg) {
  if (!Object.hasOwn(tabs, t)) t = 'dashboard';
  CUR_TAB = t;
  TABSEQ++;
  $$('#nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
  history.replaceState(null, '', '#' + t);
  tabs[t](arg).catch(fail);
}
const ticket = () => TABSEQ;
const stale = tk => tk !== TABSEQ;
$$('#nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));

const curMonth = () => new Date().toISOString().slice(0, 7);
const prevMonth = () => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };
const fmtDetails = s => { if (!s) return ''; try { return esc(JSON.stringify(JSON.parse(s))); } catch { return esc(s); } };
// částka se znaménkem a barvou (konto tiskárny: + v její prospěch, − dluží platformě)
const smoney = n => { n = Number(n) || 0; return `<span class="amount ${n < -0.004 ? 'neg' : n > 0.004 ? 'pos' : ''}">${n > 0.004 ? '+' : ''}${money(n)}</span>`; };
const balNote = b => b < -0.004 ? '<span class="small muted">dluh tiskárny</span>' : b > 0.004 ? '<span class="small muted">přeplatek / kredit</span>' : '<span class="small muted">vyrovnáno</span>';
const dDate = s => { if (!s) return ''; const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s); return m ? `${+m[3]}. ${+m[2]}. ${m[1]}` : esc(s); };
const dDay = s => { const d = parseTs(s); return d ? d.toLocaleDateString('cs-CZ', { timeZone: 'Europe/Prague' }) : '–'; };
const monthLabel = p => { const m = /^(\d{4})-(\d{2})$/.exec(p || ''); return m ? `${+m[2]}/${m[1]}` : esc(p || ''); };
const yes = v => v ? '<span class="badge ok">ano</span>' : '<span class="muted small">ne</span>';
const empty = (cols, text) => `<tr><td colspan="${cols}" class="muted">${text}</td></tr>`;
const STMT = { settled: ['vyrovnáno', 'cyan'], issued: ['k úhradě', 'warn'], paid: ['uhrazeno', 'ok'], cancelled: ['stornováno', ''] };
const stmtBadge = s => `<span class="badge ${(STMT[s] || [])[1] || ''}">${esc((STMT[s] || [])[0] || s)}</span>`;
const DISPUTE = { open: ['otevřená', 'warn'], resolved: ['uznána', 'ok'], rejected: ['zamítnuta', 'err'] };
const disputeBadge = s => s ? `<span class="badge ${(DISPUTE[s] || [])[1] || ''}">reklamace ${esc((DISPUTE[s] || [])[0] || s)}</span>` : '';
const PAY = { card: 'kartou', qr: 'QR převodem' };
const PLAN = { top: 'TOP pozice', highlight: 'Zvýraznění' };
const PSTATUS = { active: '<span class="badge ok">aktivní</span>', draft: '<span class="badge warn">nezveřejněno</span>', suspended: '<span class="badge err">pozastaveno</span>' };
const verifiedBadge = p => p.verified ? '<span class="badge ok" title="Ověřená tiskárna">✓ ověřeno</span>' : '<span class="badge warn">neověřeno</span>';
const stars = n => n == null ? '<span class="muted small">–</span>' : `<span class="stars" title="${num(n)} z 5">${'★'.repeat(Math.round(n))}${'☆'.repeat(5 - Math.round(n))}</span> <span class="small">${num(n)}</span>`;
const periodSelect = (id, value) => `<input type="month" id="${id}" value="${esc(value)}" style="width:auto">`;

// odznaky v navigaci (otevřené reklamace, hlášení, neověřené tiskárny)
async function refreshBadges(d) {
  try {
    d = d || await api('/api/admin/dashboard');
    const set = (k, n) => { const b = $(`[data-nb="${k}"]`); if (!b) return; b.textContent = n; b.classList.toggle('hidden', !n); };
    set('disputes', d.open_disputes); set('moderation', d.open_reports); set('printers', d.unverified_printers);
  } catch { /* nepodstatné */ }
}

// ---------- přehled ----------
async function dashboard() {
  const tk = ticket();
  const d = await api('/api/admin/dashboard');
  if (stale(tk)) return;
  refreshBadges(d);
  const card = (v, l, { go, arg, cls = '', sub = '' } = {}) =>
    `<div class="card stat ${go ? 'go' : ''} ${cls}" ${go ? `data-go="${go}" data-arg="${esc(JSON.stringify(arg || null))}" tabindex="0" role="button"` : ''}><div class="v">${v}</div><div class="l">${l}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
  C().innerHTML = `<h2>Přehled</h2>
    <div class="kpi-group">Provoz</div>
    <div class="grid four">
      ${card(d.printers_active, `aktivních tiskáren (${d.printers_draft} nezveřejněných)`, { go: 'printers' })}
      ${card(d.customers, 'zákazníků', { go: 'customers' })}
      ${card(d.orders_open, `rozpracovaných objednávek (${d.orders_pending_payment} čeká na platbu)`, { go: 'orders' })}
      ${card(d.orders_total, 'objednávek celkem', { go: 'orders' })}
    </div>
    <div class="kpi-group">K vyřízení</div>
    <div class="grid four">
      ${card(d.open_disputes, 'otevřených reklamací', { go: 'disputes', arg: { status: 'open' }, cls: d.open_disputes ? 'alarm' : '' })}
      ${card(d.open_reports, 'nahlášeného obsahu (DSA)', { go: 'moderation', cls: d.open_reports ? 'alarm' : '' })}
      ${card(d.unverified_printers, 'neověřených tiskáren', { go: 'printers', arg: { unverified: true }, cls: d.unverified_printers ? 'alarm' : '' })}
      ${card(d.orders_pending_payment, 'objednávek čeká na platbu', { go: 'orders', arg: { status: 'pending_payment' } })}
    </div>
    <div class="kpi-group">Tento měsíc (${monthLabel(d.month)})</div>
    <div class="grid five">
      ${card(money(d.month_gmv), `obrat tiskáren ${esc(d.month)}`, { go: 'revenue' })}
      ${card(money(d.month_commission), `provize ${esc(d.month)} (výchozí sazba ${num(d.commission_pct)} %)`, { go: 'commissions', arg: { period: d.month } })}
      ${card(money(d.month_withheld), 'strženo platební bránou z plateb kartou', { go: 'commissions', arg: { period: d.month } })}
      ${card(money(d.month_boosts), 'tržby z propagace (TOP, zvýraznění)', { go: 'boosts' })}
      ${card(money(d.month_platform_discounts), 'slevy hrazené CMYK.cz (kupóny, kredit, doporučení)', { go: 'promotions' })}
    </div>
    <div class="kpi-group">Vypořádání s tiskárnami</div>
    <div class="grid four">
      ${card(money(d.receivables), 'pohledávky za tiskárnami (dluhy na kontech)', { go: 'ledger', cls: d.receivables > 0 ? 'alarm' : '' })}
      ${card(money(d.payables), 'přeplatky tiskáren (kredit na kontech)', { go: 'ledger' })}
      ${card(money(d.uninvoiced_commission), 'nevyúčtovaná provize', { go: 'commissions' })}
      ${card(money(d.unpaid_invoices), 'vystavená vyúčtování k úhradě', { go: 'commissions', arg: { inv: 'issued' }, cls: d.unpaid_invoices > 0 ? 'alarm' : '' })}
    </div>`;
  $$('.stat[data-go]').forEach(el => {
    const go = () => showTab(el.dataset.go, JSON.parse(el.dataset.arg || 'null') || undefined);
    el.onclick = go;
    el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
  });
}

// ---------- objednávky ----------
async function orders(arg = {}) {
  C().innerHTML = `<div class="a-head"><h2>Objednávky</h2><div class="spacer"></div>
    <input id="q" class="q" placeholder="Hledat kód, e-mail, telefon, tiskárnu">
    <select id="st"><option value="">Všechny stavy</option>${Object.entries(META.status_labels).map(([k, v]) => `<option value="${k}" ${arg.status === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>
    <a class="btn small" id="ordCsv" href="/api/admin/export/orders.csv">Export CSV</a></div>
    <div id="list"></div>`;
  let seq = 0;
  // stav reklamací (seznam objednávek jej neobsahuje) – načte se jednou při otevření záložky
  const dmap = {};
  const dispLoaded = api('/api/admin/disputes').then(disp => { for (const x of disp) if (!dmap[x.code] || x.status === 'open') dmap[x.code] = x.status; }).catch(() => {});
  const load = async () => {
    const my = ++seq; // zahodit odpovědi, které předběhl novější dotaz
    const rows = await api(`/api/admin/orders?q=${encodeURIComponent($('#q').value)}&status=${$('#st').value}`);
    await dispLoaded;
    if (my !== seq || !$('#list')) return;
    $('#list').innerHTML = `<div class="tbl-wrap"><table class="tbl compact"><tr><th>Kód</th><th>Vytvořeno</th><th>Stav</th><th>Tiskárna</th><th>Zákazník</th><th class="right">Cena</th><th class="right">Provize</th><th>Platba</th><th>Vyúčt.</th></tr>
      ${rows.map(o => {
        const disc = (o.discount_printer || 0) + (o.discount_platform || 0);
        return `<tr class="click" data-code="${esc(o.code)}"><td class="nw"><strong>${esc(o.code)}</strong>${dmap[o.code] ? '<br>' + disputeBadge(dmap[o.code]) : ''}</td><td class="small nw">${dt(o.created_at)}</td><td>${statusBadge(o.status, o.status_label)}</td>
        <td class="small wide">${esc(o.printer_name)}<br><span class="muted">${esc(o.location_name || '')}</span></td><td class="small clip">${esc(o.contact_email)}<br>${esc(o.contact_phone)}</td>
        <td class="right amount">${money(o.total)}${disc > 0 ? `<br><span class="small muted" title="sleva tiskárny ${money(o.discount_printer)}, sleva CMYK.cz ${money(o.discount_platform)}">sleva −${money(disc)}</span>` : ''}${o.coupon_code ? `<br><span class="badge cyan">${esc(o.coupon_code)}</span>` : ''}</td>
        <td class="right amount">${money(o.commission_amount)}<br><span class="small muted">${num(o.commission_pct)} %</span></td>
        <td class="small nw">${PAY[o.payment_method] || esc(o.payment_method)}${o.payment_status === 'paid' && o.payment_method === 'card' ? `<br><span class="muted">brána ${money(o.withheld_amount)}<br>tiskárně ${money(o.payout_amount ?? o.total)}</span>` : ''}${o.payment_status === 'refunded' ? '<br><span class="badge err">vráceno</span>' : ''}</td>
        <td>${o.invoice_id ? '<span class="badge ok">ano</span>' : ''}</td></tr>`;
      }).join('') || empty(9, 'Žádné objednávky.')}</table></div>
      <p class="muted small">${rows.length} záznamů${rows.length >= 500 ? ' (zobrazeno prvních 500)' : ''}</p>`;
    $$('tr[data-code]').forEach(tr => tr.onclick = () => orderDetail(tr.dataset.code));
  };
  $('#q').oninput = () => load().catch(fail); $('#st').onchange = () => load().catch(fail);
  await load();
}

async function orderDetail(code) {
  const o = await api('/api/admin/orders/' + encodeURIComponent(code));
  const editable = o.status === 'pending_payment' && !o.invoice_id;
  const line = (l, v, cls = '') => `<div class="summary-line ${cls}"><span>${l}</span><span class="amount">${v}</span></div>`;
  const ds = o.dispute;
  const d = openDialog('Objednávka ' + o.code, `
    <div class="row">${statusBadge(o.status, o.status_label)}${ds ? disputeBadge(ds.status) : ''}<span class="muted small">platba: ${PAY[o.payment_method] || esc(o.payment_method)} · ${({ unpaid: 'nezaplaceno', paid: 'zaplaceno', refunded: 'k vrácení / vráceno' })[o.payment_status] || esc(o.payment_status)}${o.speed_label ? ' · ' + esc(o.speed_label) : ''}</span><div class="spacer"></div>
      <a class="btn small" target="_blank" href="/objednavka.html?kod=${encodeURIComponent(o.code)}&t=${encodeURIComponent(o.access_token)}">Zákaznický pohled</a></div>
    <div class="grid two" style="margin-top:14px">
      <form id="of">
        <h3>Úprava</h3>
        <div class="grid two">
          <div class="field"><label>Stav</label><select id="o_status">${Object.entries(META.status_labels).map(([k, v]) => `<option value="${k}" ${k === o.status ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
          <div class="field"><label>Důvod změny stavu</label><input id="o_reason" placeholder="zapíše se do logu"></div>
          <div class="field"><label>E-mail</label><input id="o_email" value="${esc(o.contact_email)}"></div>
          <div class="field"><label>Telefon</label><input id="o_phone" value="${esc(o.contact_phone)}"></div>
          <div class="field"><label>Jméno</label><input id="o_name" value="${esc(o.contact_name || '')}"></div>
          <div class="field"><label>Cena celkem (Kč)</label><input id="o_total" type="number" step="0.01" value="${o.total}" ${editable ? '' : 'readonly'}></div>
          <div class="field"><label>Provize (%)</label><input id="o_pct" type="number" step="0.1" value="${o.commission_pct}" ${editable ? '' : 'readonly'}></div>
          <div class="field"><label>Provize (Kč)</label><input value="${o.commission_amount}" readonly></div>
        </div>
        <p class="help" style="margin:-6px 0 12px">${editable ? 'Cenu a provizi lze měnit jen před zaplacením. Provize se počítá ze základu včetně slevy hrazené CMYK.cz.'
          : 'Cenu a provizi lze měnit jen u nezaplacené objednávky – po zaplacení je provize zapsána na kontě tiskárny. Opravu proveďte ruční úpravou konta nebo vyřízením reklamace.'}</p>
        <div class="field"><label>Poznámka zákazníka</label><textarea id="o_note" rows="2">${esc(o.customer_note || '')}</textarea></div>
        <button class="btn primary">Uložit změny</button>
        <h3 style="margin-top:18px">Zadání</h3>
        <p class="small">${esc(o.summary)}<br>Tiskárna: ${esc(o.printer.legal_name)} – ${esc(o.location ? o.location.name : '')}<br>
        Soubory: ${o.files.map(f => f.deleted_at ? `${esc(f.original_name)} <span class="muted">(smazáno ${dt(f.deleted_at)})</span>` : `<a target="_blank" href="/api/admin/orders/${encodeURIComponent(o.code)}/files/${f.id}">${esc(f.original_name)}</a> (${f.pages} str.${f.page_range ? ', strany ' + esc(f.page_range) : ''})`).join(', ')}
        ${o.extras && o.extras.length ? `<br>Doplňky: ${o.extras.map(x => esc(x.label || x.type) + (x.qty ? ' × ' + num(x.qty) : '')).join(', ')}` : ''}</p>
      </form>
      <div>
        <h3>Cena a vypořádání</h3>
        <div class="box hl small">
          ${o.subtotal != null ? line('Mezisoučet', money(o.subtotal)) : ''}
          ${o.discount_printer > 0 ? line('Sleva tiskárny', '−' + money(o.discount_printer)) : ''}
          ${o.discount_platform > 0 ? line('Sleva hrazená CMYK.cz', '−' + money(o.discount_platform)) : ''}
          ${o.discount_note ? `<div class="muted">${esc(o.discount_note)}</div>` : ''}
          ${o.coupon_code ? line('Kupón', `<span class="badge cyan">${esc(o.coupon_code)}</span>`) : ''}
          ${o.credit_used > 0 ? line('Uplatněný kredit zákazníka', '−' + money(o.credit_used)) : ''}
          ${line('Zaplatí zákazník', `<strong>${money(o.total)}</strong>`, 'total')}
          ${line(`Provize ${num(o.commission_pct)} %`, money(o.commission_amount))}
          ${o.payment_status !== 'unpaid' && o.payment_method === 'card' ? line('Strženo platební bránou', money(o.withheld_amount)) + line('Vyplaceno tiskárně', money(o.payout_amount ?? o.total)) : ''}
          ${o.payment_status !== 'unpaid' && o.payment_method === 'qr' ? '<div class="muted" style="margin-top:4px">QR platba jde celá tiskárně, provize zůstává na jejím kontě jako dluh.</div>' : ''}
          ${o.refunded_amount > 0 ? line('Vráceno zákazníkovi', money(o.refunded_amount)) : ''}
          ${o.invoice_id ? `<div style="margin-top:6px"><a href="#" data-stmt="${o.invoice_id}">Zahrnuto ve vyúčtování</a></div>` : ''}
        </div>
        ${ds ? `<h3>Reklamace</h3><div class="box small">${disputeBadge(ds.status)} <span class="muted">${dt(ds.created_at)}</span>
          <p style="margin:6px 0"><strong>Důvod:</strong> ${esc(ds.reason)}</p>
          ${ds.resolution ? `<p style="margin:6px 0"><strong>Vyřízení:</strong> ${esc(ds.resolution)}${ds.refund_amount > 0 ? ` (vráceno ${money(ds.refund_amount)})` : ''}</p>` : ''}
          ${ds.status === 'open' ? `<button class="btn small primary" id="dsResolve">Vyřídit reklamaci</button>` : ''}</div>` : ''}
        <h3>Zprávy</h3>
        <div class="messages">${o.messages.map(m => `<div class="msg"><div class="meta">${esc(m.sender)} · ${dt(m.created_at)}</div>${esc(m.body)}</div>`).join('') || '<p class="muted small">Žádné zprávy.</p>'}</div>
        <div class="row" style="margin-top:6px"><input id="amsg" placeholder="Zpráva zákazníkovi za CMYK.cz" style="flex:1"><button class="btn small" id="asend">Odeslat</button></div>
        <h3 style="margin-top:16px">Historie (audit)</h3>
        <div class="small">${o.history.map(h => `<div>${dt(h.ts)} · <strong>${esc(h.action)}</strong> · ${esc(h.actor_type)} ${esc(h.actor_label || '')} <span class="muted">${fmtDetails(h.details)}</span></div>`).join('')}</div>
        <h3 style="margin-top:16px">Odeslané zprávy</h3>
        <div class="small">${o.emails.map(e => `<details><summary>${e.channel === 'sms' ? '<span class="badge cyan">SMS</span> ' : ''}${dt(e.created_at)} → ${esc(e.to_email)}: ${esc(e.subject)}</summary><pre class="mail">${esc(e.body)}</pre></details>`).join('') || '<span class="muted">–</span>'}</div>
      </div>
    </div>`, { wide: true });
  $('#of', d).onsubmit = async e => {
    e.preventDefault();
    const body = { contact_email: $('#o_email', d).value, contact_phone: $('#o_phone', d).value, contact_name: $('#o_name', d).value, customer_note: $('#o_note', d).value };
    if (editable) {
      if ($('#o_total', d).value !== '' && Number($('#o_total', d).value) !== o.total) body.total = $('#o_total', d).value;
      if ($('#o_pct', d).value !== '' && Number($('#o_pct', d).value) !== o.commission_pct) body.commission_pct = $('#o_pct', d).value;
    }
    if ($('#o_status', d).value !== o.status) {
      if (!confirm(`Změnit stav na „${META.status_labels[$('#o_status', d).value]}“? Zákazník/tiskárna mohou dostat e-mail.`)) return;
      body.status = $('#o_status', d).value; body.reason = $('#o_reason', d).value;
    }
    try { await api('/api/admin/orders/' + encodeURIComponent(o.code), { method: 'PUT', body }); toast('Uloženo.'); orderDetail(o.code); if ($('#q') && CUR_TAB === 'orders') $('#q').dispatchEvent(new Event('input')); } catch (err) { fail(err); }
  };
  $('#asend', d).onclick = async () => { try { await api(`/api/admin/orders/${encodeURIComponent(o.code)}/messages`, { method: 'POST', body: { body: $('#amsg', d).value } }); toast('Odesláno.'); orderDetail(o.code); } catch (e) { fail(e); } };
  const sl = $('[data-stmt]', d); if (sl) sl.onclick = e => { e.preventDefault(); showInvoice(sl.dataset.stmt); };
  const dr = $('#dsResolve', d); if (dr) dr.onclick = () => resolveDispute({ ...ds, code: o.code, total: o.total, refunded_amount: o.refunded_amount, printer_name: o.printer.name, contact_email: o.contact_email }, () => orderDetail(o.code));
}

// ---------- reklamace ----------
async function disputes(arg = {}) {
  const status = arg.status ?? 'open';
  const tk = ticket();
  const rows = await api('/api/admin/disputes?status=' + encodeURIComponent(status));
  if (stale(tk)) return;
  const segs = [['open', 'Otevřené'], ['resolved', 'Uznané'], ['rejected', 'Zamítnuté'], ['', 'Vše']];
  C().innerHTML = `<div class="a-head"><h2>Reklamace</h2><div class="spacer"></div>
    <div class="seg">${segs.map(([k, l]) => `<button data-st="${k}" class="${k === status ? 'active' : ''}">${l}</button>`).join('')}</div></div>
    <p class="muted small">Reklamaci podává zákazník u hotové / vyzvednuté objednávky. Při uznání s vrácením peněz vrací částku tiskárna a provize se poměrně snižuje (zápis na kontě tiskárny).</p>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Podáno</th><th>Objednávka</th><th>Tiskárna</th><th>Zákazník</th><th>Důvod</th><th>Stav</th><th>Vyřízení</th><th></th></tr>
      ${rows.map(x => `<tr><td class="small nw">${dt(x.created_at)}</td><td class="nw"><a href="#" data-code="${esc(x.code)}">${esc(x.code)}</a><br><span class="small muted">${money(x.total)}</span></td>
        <td class="small">${esc(x.printer_name)}</td><td class="small clip">${esc(x.contact_email)}</td><td class="small clip">${esc(x.reason)}</td>
        <td>${disputeBadge(x.status)}</td><td class="small clip">${x.resolution ? esc(x.resolution) : ''}${x.refund_amount > 0 ? `<br><strong>vráceno ${money(x.refund_amount)}</strong>` : ''}${x.resolved_at ? `<br><span class="muted">${dt(x.resolved_at)}</span>` : ''}</td>
        <td class="acts">${x.status === 'open' ? `<button class="btn small primary" data-res="${x.id}">Vyřídit</button>` : ''}</td></tr>`).join('') || empty(8, 'Žádné reklamace.')}
    </table></div>`;
  $$('.seg button').forEach(b => b.onclick = () => showTab('disputes', { status: b.dataset.st }));
  $$('a[data-code]').forEach(a => a.onclick = e => { e.preventDefault(); orderDetail(a.dataset.code); });
  $$('[data-res]').forEach(b => b.onclick = () => resolveDispute(rows.find(x => x.id === +b.dataset.res), () => showTab('disputes', { status })));
}

function resolveDispute(x, after) {
  const maxRefund = Math.max(0, (x.total || 0) - (x.refunded_amount || 0));
  const d = openDialog('Vyřízení reklamace ' + x.code, `<form id="drf">
    <div class="box hl small"><strong>Objednávka ${esc(x.code)}</strong> · ${esc(x.printer_name || '')} · ${esc(x.contact_email || '')}<br>
      Cena zaplacená zákazníkem: <strong>${money(x.total)}</strong>${x.refunded_amount > 0 ? ` (již vráceno ${money(x.refunded_amount)})` : ''}
      <p style="margin:8px 0 0"><strong>Důvod reklamace:</strong> ${esc(x.reason)}</p></div>
    <div class="field"><label>Rozhodnutí</label>
      <label class="chk"><input type="radio" name="dst" value="resolved" checked> Uznat (reklamace je oprávněná)</label>
      <label class="chk"><input type="radio" name="dst" value="rejected"> Zamítnout</label></div>
    <div class="field"><label>Vrátit zákazníkovi (Kč)</label><input id="d_refund" type="number" step="0.01" min="0" max="${maxRefund}" value="0" style="max-width:200px">
      <div class="help">Nejvýše ${money(maxRefund)}. Částku vrací tiskárna; provize CMYK.cz se poměrně sníží. 0 = bez vrácení peněz (např. přetisk).</div></div>
    <div class="field"><label>Způsob vyřízení</label><textarea id="d_res" rows="3" required placeholder="Text se odešle zákazníkovi i tiskárně."></textarea></div>
    <button class="btn primary">Uložit rozhodnutí</button></form>`);
  const sync = () => { const rej = $('input[name=dst]:checked', d).value === 'rejected'; $('#d_refund', d).disabled = rej; if (rej) $('#d_refund', d).value = 0; };
  $$('input[name=dst]', d).forEach(r => r.onchange = sync);
  $('#drf', d).onsubmit = async e => {
    e.preventDefault();
    const status = $('input[name=dst]:checked', d).value;
    const refund = Number($('#d_refund', d).value || 0);
    if (!confirm(status === 'resolved' ? `Uznat reklamaci${refund > 0 ? ` a vrátit ${money(refund)}` : ''}? Zákazník i tiskárna dostanou e-mail.` : 'Zamítnout reklamaci? Zákazník i tiskárna dostanou e-mail.')) return;
    try {
      const r = await api('/api/admin/disputes/' + x.id, { method: 'PUT', body: { status, resolution: $('#d_res', d).value, refund_amount: refund } });
      d.close();
      toast(status === 'resolved' ? `Reklamace uznána.${refund > 0 ? ` Vráceno ${money(refund)}, provize snížena o ${money(r.commission_back)}.` : ''}` : 'Reklamace zamítnuta.');
      refreshBadges();
      after && after();
    } catch (err) { fail(err); }
  };
}

// ---------- tiskárny ----------
async function printers(arg = {}) {
  const tk = ticket();
  const all = await api('/api/admin/printers');
  if (stale(tk)) return;
  C().innerHTML = `<div class="a-head"><h2>Tiskárny</h2><div class="spacer"></div>
    <label class="chk" style="margin:0"><input type="checkbox" id="onlyUnv" ${arg.unverified ? 'checked' : ''}> jen neověřené</label></div><div id="plist"></div>`;
  const draw = () => {
    const rows = $('#onlyUnv').checked ? all.filter(p => !p.verified && p.status !== 'suspended') : all;
    $('#plist').innerHTML = `<div class="tbl-wrap"><table class="tbl compact"><tr><th>#</th><th>Tiskárna</th><th>IČO</th><th>Stav</th><th>Ověření</th><th>Hodnocení</th><th>Přihlášení</th><th>Prov.</th><th>Obj.</th><th class="right">Obrat</th><th class="right">Konto</th><th>Provize</th></tr>
    ${rows.map(p => `<tr class="click" data-id="${p.id}"><td>${p.id}</td><td><strong>${esc(p.brand || p.name)}</strong><br><span class="small muted">${esc(p.name)}</span></td>
      <td class="nw">${esc(p.ico || '–')}${p.ico ? (p.ares_verified ? ' <span class="badge ok">ARES</span>' : ' <span class="badge warn">ARES ?</span>') : ''}</td><td>${PSTATUS[p.status] || esc(p.status)}</td>
      <td>${verifiedBadge(p)}</td><td class="nw">${stars(p.rating)}</td>
      <td class="small clip">${esc(p.login_email || '')}</td><td>${p.locations_count}</td><td>${p.orders_count}</td><td class="right amount">${money(p.gmv)}</td>
      <td class="right">${smoney(p.balance)}</td>
      <td>${p.commission_pct != null ? `<strong>${num(p.commission_pct)} %</strong>` : '<span class="muted">výchozí</span>'}</td></tr>`).join('') || empty(12, 'Žádné tiskárny.')}</table></div>
    <p class="muted small">${rows.length} tiskáren. Konto: + přeplatek / kredit tiskárny, − dluh vůči CMYK.cz.</p>`;
    $$('tr[data-id]').forEach(tr => tr.onclick = () => printerDetail(+tr.dataset.id));
  };
  $('#onlyUnv').onchange = draw;
  draw();
}

async function printerDetail(id) {
  const p = await api('/api/admin/printers/' + id);
  const f = (k, label, attrs = '') => `<div class="field"><label>${label}</label><input id="p_${k}" value="${esc(p[k] ?? '')}" ${attrs}></div>`;
  const now = new Date();
  const promoText = pr => `${esc(pr.name)} – ${pr.kind === 'percent' ? num(pr.value) + ' %' : money(pr.value)}${pr.code ? ` (kód ${esc(pr.code)})` : ''}${pr.active ? '' : ' <span class="muted">(neaktivní)</span>'}`;
  const d = openDialog(p.brand || p.name, `
    <div class="grid two">
      <div class="box ${p.verified ? '' : 'hl'}"><h4>Ověření tiskárny ${verifiedBadge(p)}</h4>
        ${p.verified ? `<p class="small" style="margin:0 0 8px">Ověřeno ${dt(p.verified_at)}${p.verification_note ? ': ' + esc(p.verification_note) : ''}</p>` : '<p class="small muted" style="margin:0 0 8px">Ověřená tiskárna má v katalogu odznak. Před ověřením zkontrolujte IČO v ARES, bankovní účet a provozovnu.</p>'}
        <div class="field"><label>Co bylo ověřeno</label><textarea id="v_note" rows="2" placeholder="např. IČO v ARES, účet na faktuře, návštěva provozovny">${esc(p.verification_note || '')}</textarea></div>
        <div class="row"><button class="btn small primary" id="vYes">${p.verified ? 'Aktualizovat ověření' : 'Ověřit tiskárnu'}</button>
          ${p.verified ? '<button class="btn small danger" id="vNo">Zrušit ověření</button>' : ''}
          <button class="btn small" id="aresBtn">Ověřit v ARES</button>
          ${p.ico ? (p.ares_verified ? '<span class="badge ok">ARES ověřeno</span>' : '<span class="badge warn">ARES neověřeno</span>') : ''}</div>
        <div id="aresOut" class="small" style="margin-top:8px"></div></div>
      <div class="box"><h4>Konto tiskárny</h4>
        <div class="row"><div style="font-size:1.4rem;font-weight:800">${smoney(p.balance)}</div>${balNote(p.balance)}<div class="spacer"></div><button class="btn small" id="toLedger">Pohyby a ruční zápis</button></div>
        <h4 style="margin-top:12px">Vyúčtování</h4><div class="small">${p.invoices.map(i => `<a href="#" data-stmt="${i.id}">${esc(i.number)}</a> (${esc(i.period)}): provize ${money(i.commission_amount)}${i.amount_due > 0 ? `, k úhradě ${money(i.amount_due)}` : ''} – ${stmtBadge(i.status)}`).join('<br>') || '–'}</div></div>
    </div>
    <form id="pf">
    <div class="grid three">
      <div class="field"><label>Stav</label><select id="p_status">${[['active', 'aktivní'], ['draft', 'nezveřejněno'], ['suspended', 'pozastaveno']].map(([k, l]) => `<option value="${k}" ${p.status === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>Individuální provize (%)</label><input id="p_commission_pct" type="number" step="0.1" min="0" max="100" value="${p.commission_pct ?? ''}" placeholder="výchozí"></div>
      ${f('ico', 'IČO', 'readonly')}
    </div>
    <div class="grid two">${f('name', 'Obchodní firma')}${f('brand', 'Obchodní název')}${f('legal_address', 'Sídlo')}${f('dic', 'DIČ')}${f('email', 'E-mail')}${f('phone', 'Telefon')}${f('web', 'Web')}${f('bank_account', 'Bankovní účet')}</div>
    <div class="field"><label>Popis</label><textarea id="p_description" rows="2">${esc(p.description || '')}</textarea></div>
    <div class="row"><button class="btn primary">Uložit</button><button type="button" class="btn" id="resetPw">Resetovat heslo tiskárny</button>
      ${p.status === 'active' ? `<a class="btn" target="_blank" href="/tiskarna.html?id=${p.id}">Veřejný profil</a>` : ''}</div>
  </form>
  <div class="grid two" style="margin-top:20px">
    <div>
      <h3>Uživatelé</h3><div class="small">${p.users.map(u => `${esc(u.email)} – <span class="badge ${u.printer_role === 'owner' ? 'mag' : ''}">${u.printer_role === 'owner' ? 'vlastník' : 'obsluha'}</span> ${u.active ? 'aktivní' : '<span class="badge err">neaktivní</span>'} – poslední přihlášení ${dt(u.last_login_at)}`).join('<br>') || '–'}</div>
      <h3 style="margin-top:16px">Provozovny</h3><div class="small">${p.locations.map(l => `${esc(l.name)}: ${esc(l.street)}, ${esc(l.city)} ${l.active ? '' : '(neaktivní)'} [${esc(l.lat ?? '?')}, ${esc(l.lng ?? '?')}]`).join('<br>') || '–'}</div>
      <h3 style="margin-top:16px">Uzavírky</h3><div class="small">${p.closures.map(c => `${dDate(c.date_from)} – ${dDate(c.date_to)}${c.location_id ? ` (provozovna #${c.location_id})` : ' (všechny provozovny)'}${c.note ? ': ' + esc(c.note) : ''}`).join('<br>') || '–'}</div>
      <h3 style="margin-top:16px">Propagace</h3><div class="small">${p.boosts.map(b => `${PLAN[b.plan] || esc(b.plan)}${b.city ? ' – ' + esc(b.city) : ''}: ${dt(b.starts_at)} – ${dt(b.ends_at)}, ${money(b.price)} ${b.status === 'cancelled' ? '<span class="badge">zrušeno</span>' : new Date(b.ends_at) > now ? '<span class="badge ok">aktivní</span>' : '<span class="badge">skončilo</span>'}`).join('<br>') || '–'}</div>
      <h3 style="margin-top:16px">Akce tiskárny</h3><div class="small">${p.promotions.map(promoText).join('<br>') || '–'}</div>
    </div>
    <div>
      <h3>Ceník</h3><div class="small">${p.prices.map(x => `${esc(x.paper_size)} ${esc(x.paper_weight)} g ${esc(META.colors[x.color] || x.color)} ${esc(META.sides[x.sides] || x.sides)}: ${money(x.price)}`).join(' · ') || '–'}</div>
      <h3 style="margin-top:16px">Vazby</h3><div class="small">${p.bindings.map(b => `${esc(META.bindings[b.type] || b.type)}: ${money(b.price)}`).join(' · ') || '–'}</div>
      <h3 style="margin-top:16px">Doplňky</h3><div class="small">${p.extras.map(x => `${esc((META.extras[x.type] || {}).label || x.type)}: ${money(x.price)} / ${esc((META.extras[x.type] || {}).unit || 'ks')}`).join('<br>') || '–'}</div>
      <h3 style="margin-top:16px">Super expres</h3><div class="small">${p.super_enabled ? `ano – do ${num(p.super_hours)} h, příplatek ${num(p.super_surcharge_pct)} %` : 'ne'}${p.auto_accept ? ' · automatické přijímání' : ''}${p.paused ? ' · <span class="badge warn">příjem pozastaven</span>' : ''}${p.daily_capacity_sheets ? ` · kapacita ${num(p.daily_capacity_sheets)} listů/den` : ''}</div>
    </div>
  </div>`, { wide: true });
  $('#pf', d).onsubmit = async e => {
    e.preventDefault();
    const body = { status: $('#p_status', d).value, commission_pct: $('#p_commission_pct', d).value };
    for (const k of ['name', 'brand', 'legal_address', 'dic', 'email', 'phone', 'web', 'bank_account', 'description']) body[k] = $('#p_' + k, d).value;
    try { await api('/api/admin/printers/' + id, { method: 'PUT', body }); toast('Uloženo.'); d.close(); if (CUR_TAB === 'printers') showTab('printers', { unverified: $('#onlyUnv') && $('#onlyUnv').checked }); } catch (err) { fail(err); }
  };
  $('#resetPw', d).onclick = async () => {
    if (!confirm('Vygenerovat nové heslo a zaslat jej tiskárně e-mailem?')) return;
    try { const r = await api(`/api/admin/printers/${id}/reset-password`, { method: 'POST', body: {} }); toast('Nové heslo zasláno na ' + r.email + ' (viz Odeslané zprávy).'); } catch (e) { fail(e); }
  };
  const verify = async verified => {
    try {
      await api(`/api/admin/printers/${id}/verify`, { method: 'POST', body: { verified, note: $('#v_note', d).value } });
      toast(verified ? 'Tiskárna ověřena.' : 'Ověření zrušeno.');
      refreshBadges();
      if (CUR_TAB === 'printers') showTab('printers', { unverified: $('#onlyUnv') && $('#onlyUnv').checked });
      printerDetail(id);
    } catch (e) { fail(e); }
  };
  $('#vYes', d).onclick = () => verify(true);
  if ($('#vNo', d)) $('#vNo', d).onclick = () => { if (confirm('Zrušit ověření tiskárny? Odznak „ověřeno“ zmizí z katalogu.')) verify(false); };
  $('#aresBtn', d).onclick = async () => {
    const out = $('#aresOut', d); out.innerHTML = '<span class="muted">Dotazuji ARES…</span>';
    try {
      const r = await api(`/api/admin/printers/${id}/ares-check`, { method: 'POST', body: {} });
      if (!$('#aresOut', d)) return;
      out.innerHTML = r.ok ? `<div class="alert ok small" style="margin:0">ARES: ${esc(r.name)}${r.legal_address ? ', ' + esc(r.legal_address) : ''}${r.dic ? ', DIČ ' + esc(r.dic) : ''} – údaje uloženy.</div>`
        : `<div class="alert warn small" style="margin:0">ARES: ${esc(r.error || 'služba nedostupná')}</div>`;
    } catch (e) { if ($('#aresOut', d)) out.innerHTML = `<div class="alert err small" style="margin:0">${esc(e.message)}</div>`; }
  };
  $('#toLedger', d).onclick = () => ledgerDetail(id, p.brand || p.name);
  $$('[data-stmt]', d).forEach(a => a.onclick = e => { e.preventDefault(); showInvoice(a.dataset.stmt); });
}

// ---------- zákazníci ----------
async function customers() {
  C().innerHTML = `<div class="a-head"><h2>Zákazníci</h2><div class="spacer"></div><input id="q" class="q" placeholder="Hledat e-mail, telefon, jméno"></div><div id="list"></div>`;
  const load = async () => {
    const my = ++load.seq;
    const rows = await api('/api/admin/customers?q=' + encodeURIComponent($('#q').value));
    if (my !== load.seq || !$('#list')) return;
    $('#list').innerHTML = `<div class="tbl-wrap"><table class="tbl compact"><tr><th>#</th><th>E-mail</th><th>Telefon</th><th>Jméno</th><th>Student</th><th>Objednávek</th><th class="right">Utraceno</th><th>Poslední objednávka</th></tr>
      ${rows.map(c => `<tr class="click" data-id="${c.id}"><td>${c.id}</td><td>${esc(c.email)}</td><td>${esc(c.phone || '')}</td><td>${esc(c.name || '')}</td><td>${c.student_verified ? '<span class="badge cyan">student</span>' : ''}</td><td>${c.orders_count}</td><td class="right amount">${money(c.spent)}</td><td class="small">${dt(c.last_order_at)}</td></tr>`).join('') || empty(8, 'Žádní zákazníci.')}</table></div>`;
    $$('tr[data-id]').forEach(tr => tr.onclick = () => customerDetail(+tr.dataset.id));
  };
  load.seq = 0;
  $('#q').oninput = () => load().catch(fail);
  await load();
}
const CREDIT_TYPES = { loyalty: 'Věrnostní kredit', referral: 'Odměna za doporučení', welcome: 'Uvítací kredit', used: 'Čerpáno na objednávku', returned: 'Vráceno (storno)', admin: 'Ruční úprava' };
async function customerDetail(id) {
  const c = await api('/api/admin/customers/' + id);
  const d = openDialog('Zákazník ' + c.email, `<form id="cf"><div class="grid two">
    <div class="field"><label>E-mail</label><input id="c_email" value="${esc(c.email)}"></div>
    <div class="field"><label>Telefon</label><input id="c_phone" value="${esc(c.phone || '')}"></div>
    <div class="field"><label>Jméno</label><input id="c_name" value="${esc(c.name || '')}"></div>
    <div class="field"><label>Interní poznámka</label><input id="c_note" value="${esc(c.note || '')}"></div></div>
    <button class="btn primary">Uložit</button></form>
    <div class="sum-grid">
      <div><div class="l">Kredit zákazníka</div><div class="v">${money(c.credit)}</div></div>
      <div><div class="l">Doporučil zákazníků</div><div class="v">${num(c.referred_count)}</div></div>
      <div><div class="l">Doporučovací kód</div><div class="v">${esc(c.referral_code || '–')}</div></div>
      <div><div class="l">Student</div><div class="v">${c.student_verified ? 'ověřen' : 'ne'}</div></div>
    </div>
    <div class="box hl"><h4>Připsat / odečíst kredit</h4>
      <form id="crf" class="inline-form">
        <div class="field"><label>Částka (Kč, záporná = odečíst)</label><input id="cr_amt" type="number" step="0.01" required style="width:170px"></div>
        <div class="field" style="flex:1;min-width:220px"><label>Důvod (povinný)</label><input id="cr_note" required maxlength="300" placeholder="např. kompenzace za zpožděnou zakázku"></div>
        <button class="btn primary">Zapsat</button></form></div>
    <h3>Pohyby kreditu</h3>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Datum</th><th>Typ</th><th>Poznámka</th><th class="right">Částka</th></tr>
      ${c.credit_entries.map(e => `<tr><td class="small nw">${dt(e.ts)}</td><td class="small">${esc(CREDIT_TYPES[e.type] || e.type)}</td><td class="small">${esc(e.note || '')}</td><td class="right">${smoney(e.amount)}</td></tr>`).join('') || empty(4, 'Žádné pohyby.')}</table></div>
    <h3 style="margin-top:16px">Objednávky</h3>${c.orders.map(o => `<div class="small"><a href="#" data-code="${esc(o.code)}">${esc(o.code)}</a> – ${dt(o.created_at)} – ${esc(o.status_label)} – ${money(o.total)}</div>`).join('') || '–'}`);
  $('#cf', d).onsubmit = async e => {
    e.preventDefault();
    try { await api('/api/admin/customers/' + id, { method: 'PUT', body: { email: $('#c_email', d).value, phone: $('#c_phone', d).value, name: $('#c_name', d).value, note: $('#c_note', d).value } }); toast('Uloženo.'); d.close(); if (CUR_TAB === 'customers') $('#q').dispatchEvent(new Event('input')); } catch (err) { fail(err); }
  };
  $('#crf', d).onsubmit = async e => {
    e.preventDefault();
    const amount = Number($('#cr_amt', d).value);
    if (!confirm(`${amount < 0 ? 'Odečíst' : 'Připsat'} ${money(Math.abs(amount))} ${amount < 0 ? 'z kreditu' : 'na kredit'} zákazníka ${c.email}?`)) return;
    try { const r = await api(`/api/admin/customers/${id}/credit`, { method: 'POST', body: { amount, note: $('#cr_note', d).value } }); toast('Kredit upraven, nový zůstatek ' + money(r.balance) + '.'); customerDetail(id); } catch (err) { fail(err); }
  };
  $$('[data-code]', d).forEach(a => a.onclick = e => { e.preventDefault(); orderDetail(a.dataset.code); });
}

// ---------- provize a vyúčtování ----------
async function commissions(arg = {}) {
  const period = arg.period || ($('#period') && $('#period').value) || curMonth();
  const invFilter = arg.inv ?? '';
  const tk = ticket();
  const [r, inv] = await Promise.all([api('/api/admin/commissions?period=' + encodeURIComponent(period)), api('/api/admin/invoices')]);
  if (stale(tk)) return;
  const cur = curMonth();
  const open = r.period >= cur;
  const sum = k => r.rows.reduce((s, x) => s + (Number(x[k]) || 0), 0);
  const invRows = invFilter ? inv.filter(i => i.status === invFilter) : inv;
  const segs = [['', 'Vše'], ['issued', 'K úhradě'], ['settled', 'Vyrovnáno'], ['paid', 'Uhrazeno'], ['cancelled', 'Stornováno']];
  C().innerHTML = `<div class="a-head"><h2>Provize a vyúčtování</h2><div class="spacer"></div>
      <label>Období</label>${periodSelect('period', r.period)}
      <button class="btn small" id="prev">Minulý měsíc</button>
      <a class="btn small" href="/api/admin/export/commissions.csv?period=${encodeURIComponent(r.period)}">CSV provize</a>
      <a class="btn small" href="/api/admin/export/orders.csv?period=${encodeURIComponent(r.period)}">CSV objednávky</a></div>
    <p class="muted small">Každá zaplacená objednávka zapíše provizi na konto tiskárny jako dluh. Platby kartou jdou přes bránu s rozdělením platby, která dluh rovnou strhne;
      u QR plateb zůstává provize na kontě a započte se později nebo s předplaceným kreditem. Jednou měsíčně se vystaví vyúčtování (souhrnný daňový doklad) –
      k úhradě se požaduje jen dluh nad prahem <strong>${money(r.threshold)}</strong>, jinak je vyúčtování „vyrovnáno“ (započtením / převodem do dalšího měsíce).</p>
    ${open ? '<div class="alert warn small">Období ještě neskončilo – vyúčtování by nezahrnulo pozdější pohyby. V demu jej lze vystavit přesto (s potvrzením).</div>' : ''}
    <div class="row" style="margin-bottom:10px"><button class="btn primary" id="bulk">Vystavit všem</button><span class="muted small">vyúčtování za ${monthLabel(r.period)} pro všechny tiskárny s nevyúčtovanými pohyby</span></div>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Tiskárna</th><th class="right">Obj.</th><th class="right">Obrat</th><th class="right">Provize</th><th class="right">Strženo bránou</th><th class="right">Zůstatek konta</th><th>Vyúčtování</th><th class="right">K úhradě</th><th></th></tr>
      ${r.rows.map(x => `<tr><td><strong>${esc(x.printer_name)}</strong><br><span class="small muted">IČO ${esc(x.ico || '–')}</span></td><td class="right">${x.orders_count}</td>
        <td class="right amount">${money(x.base_amount)}</td><td class="right amount"><strong>${money(x.commission_amount)}</strong></td><td class="right amount">${money(x.withheld_amount)}</td>
        <td class="right"><a href="#" data-ledger="${x.printer_id}" data-name="${esc(x.printer_name)}">${smoney(x.balance)}</a></td>
        <td class="nw">${x.invoice_id ? `<a href="#" data-show="${x.invoice_id}">${esc(x.invoice_number)}</a> ${stmtBadge(x.invoice_status)}` : x.uninvoiced ? `<span class="muted small">${x.uninvoiced} nevyúčt. pohybů</span>` : ''}</td>
        <td class="right amount">${x.invoice_id ? money(x.amount_due) : ''}</td>
        <td class="acts">${!x.invoice_id && x.uninvoiced ? `<button class="btn small primary" data-inv="${x.printer_id}">Vystavit vyúčtování</button>` : ''}</td></tr>`).join('') || empty(9, 'Žádné pohyby v období.')}
      <tr class="total"><td>Celkem</td><td class="right">${sum('orders_count')}</td><td class="right amount">${money(sum('base_amount'))}</td><td class="right amount">${money(sum('commission_amount'))}</td><td class="right amount">${money(sum('withheld_amount'))}</td><td class="right">${smoney(sum('balance'))}</td><td></td><td class="right amount">${money(sum('amount_due'))}</td><td></td></tr>
    </table></div>
    <div class="a-head" style="margin-top:26px"><h3 style="margin:0">Vystavená vyúčtování</h3><div class="spacer"></div>
      <div class="seg" id="invSeg">${segs.map(([k, l]) => `<button data-f="${k}" class="${k === invFilter ? 'active' : ''}">${l}</button>`).join('')}</div></div>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Číslo</th><th>Tiskárna</th><th>Období</th><th class="right">Obj.</th><th class="right">Provize</th><th class="right">Zůstatek</th><th class="right">K úhradě</th><th>Vystaveno</th><th>Splatnost</th><th>Stav</th><th></th></tr>
      ${invRows.map(i => `<tr><td class="nw"><a href="#" data-show="${i.id}">${esc(i.number)}</a></td><td class="small wide">${esc(i.printer_name)}</td><td class="nw">${esc(i.period)}</td><td class="right">${i.orders_count}</td>
        <td class="right amount">${money(i.commission_amount)}</td><td class="right">${smoney(i.balance_after)}</td><td class="right amount"><strong>${i.amount_due > 0 ? money(i.amount_due) : '–'}</strong></td>
        <td class="small nw" title="${dt(i.issued_at)}">${dDay(i.issued_at)}</td><td class="small nw">${dDate(i.due_at) || '–'}</td><td>${stmtBadge(i.status)}</td>
        <td class="acts">${i.status === 'issued' ? `<button class="btn small" data-paid="${i.id}">Uhrazeno</button>` : ''}${['issued', 'settled'].includes(i.status) ? `<button class="btn small danger" data-storno="${i.id}">Storno</button>` : ''}</td></tr>`).join('') || empty(11, 'Žádná vyúčtování.')}
    </table></div>`;
  const reload = () => showTab('commissions', { period: r.period, inv: invFilter });
  $('#period').onchange = () => { if ($('#period').value) showTab('commissions', { period: $('#period').value, inv: invFilter }); };
  $('#prev').onclick = () => showTab('commissions', { period: prevMonth(), inv: invFilter });
  $$('#invSeg button').forEach(b => b.onclick = () => showTab('commissions', { period: r.period, inv: b.dataset.f }));
  const forceAsk = what => open ? (confirm(`Období ${monthLabel(r.period)} ještě neskončilo. Vystavit ${what} přesto (demo – vynutit)?`) ? { force: true } : null)
    : (confirm(`Vystavit ${what} za ${monthLabel(r.period)} a odeslat e-mailem?`) ? {} : null);
  $$('[data-inv]').forEach(b => b.onclick = async () => {
    const f = forceAsk('vyúčtování'); if (!f) return;
    try {
      const i = await api('/api/admin/invoices', { method: 'POST', body: { printer_id: +b.dataset.inv, period: r.period, ...f } });
      toast(`Vyúčtování ${i.number} vystaveno – ${i.status === 'issued' ? 'k úhradě ' + money(i.amount_due) : 'vyrovnáno'}.`); reload();
    } catch (e) { fail(e); }
  });
  $('#bulk').onclick = async () => {
    const f = forceAsk('vyúčtování všem tiskárnám'); if (!f) return;
    try {
      const x = await api('/api/admin/invoices/bulk', { method: 'POST', body: { period: r.period, ...f } });
      const due = x.invoices.filter(i => i.status === 'issued');
      toast(x.issued ? `Vystaveno ${x.issued} vyúčtování: k úhradě ${due.length} (${money(due.reduce((s, i) => s + i.amount_due, 0))}), vyrovnáno ${x.issued - due.length}.` : 'Není co vyúčtovat.');
      reload(); refreshBadges();
    } catch (e) { fail(e); }
  };
  $$('[data-ledger]').forEach(a => a.onclick = e => { e.preventDefault(); ledgerDetail(+a.dataset.ledger, a.dataset.name); });
  $$('[data-paid]').forEach(b => b.onclick = () => setInvoiceStatus(inv.find(i => i.id === +b.dataset.paid), 'paid', reload));
  $$('[data-storno]').forEach(b => b.onclick = () => setInvoiceStatus(inv.find(i => i.id === +b.dataset.storno), 'cancelled', reload));
  $$('[data-show]').forEach(a => a.onclick = e => { e.preventDefault(); showInvoice(a.dataset.show, reload); });
}

async function setInvoiceStatus(i, status, after) {
  const q = status === 'paid' ? `Označit vyúčtování ${i.number} jako uhrazené? Na konto tiskárny se zapíše úhrada ${money(i.amount_due)}.`
    : `Stornovat vyúčtování ${i.number}? Pohyby konta a objednávky se vrátí mezi nevyúčtované a lze vystavit nové.`;
  if (!confirm(q)) return false;
  try { await api('/api/admin/invoices/' + i.id, { method: 'PUT', body: { status } }); toast(status === 'paid' ? 'Vyúčtování označeno jako uhrazené.' : 'Vyúčtování stornováno.'); after && after(); return true; } catch (e) { fail(e); return false; }
}

async function showInvoice(id, after) {
  const i = await api('/api/admin/invoices/' + id);
  const box = (l, v) => `<div><div class="l">${l}</div><div class="v">${v}</div></div>`;
  const outcome = i.status === 'issued' ? `<div class="alert warn small">K úhradě <strong>${money(i.amount_due)}</strong> do ${dDate(i.due_at)}, variabilní symbol ${esc(i.number)}. Úhradu lze také započíst s předplaceným kreditem.</div>`
    : i.status === 'paid' ? `<div class="alert ok small">Uhrazeno ${dt(i.paid_at)} (${money(i.amount_due)}).</div>`
      : i.status === 'settled' ? `<div class="alert info small">${i.balance_after < 0 ? `Dluh ${money(-i.balance_after)} je pod prahem vyúčtování – nefakturuje se, převádí se do dalšího měsíce a započte se s platbami kartou.` : 'Vyrovnáno započtením – tiskárna nic nedoplácí.'}</div>`
        : '<div class="alert small">Stornováno – pohyby byly uvolněny k novému vyúčtování.</div>';
  const d = openDialog('Vyúčtování ' + i.number, `
    <div class="alert info small">Měsíční vyúčtování – souhrnný daňový doklad (demo). V produkci se generuje PDF dle zákona č. 235/2004 Sb., o dani z přidané hodnoty, nebo se předává do účetního systému.</div>
    <div class="grid two"><div><strong>Dodavatel:</strong><br>Provozovatel CMYK.cz<br>[obchodní firma, sídlo, IČO, DIČ]</div>
    <div><strong>Odběratel:</strong><br>${esc(i.legal_name)}<br>${esc(i.legal_address || '')}<br>IČO: ${esc(i.ico || '–')}${i.dic ? '<br>DIČ: ' + esc(i.dic) : ''}</div></div>
    <p class="row" style="margin:12px 0 0">${stmtBadge(i.status)} Období <strong>${esc(i.period)}</strong> · vystaveno ${dt(i.issued_at)}${i.due_at ? ' · splatnost ' + dDate(i.due_at) : ''}</p>
    <div class="sum-grid">
      ${box('Objednávek / obrat', `${i.orders_count} / ${money(i.base_amount)}`)}${box('Provize', money(i.commission_amount))}${box('Strženo platební bránou', money(i.withheld_amount))}${box('Propagace', money(i.boost_amount))}
      ${box('Slevy hrazené CMYK.cz', money(i.platform_discount_amount))}${box('Předplatné a úhrady', smoney(i.other_amount))}${box('Zůstatek ke konci období', smoney(i.balance_after))}${box('K úhradě', money(i.amount_due))}
    </div>
    ${outcome}
    <h3>Pohyby na kontě</h3>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Datum</th><th>Pohyb</th><th>Objednávka</th><th>Poznámka</th><th class="right">Částka</th></tr>
      ${i.entries.map(e => `<tr><td class="small nw">${dt(e.ts)}</td><td class="small">${esc(e.label)}</td><td>${esc(e.order_code || '')}</td><td class="small">${esc(e.note || (e.ref !== e.order_code ? e.ref || '' : ''))}</td><td class="right">${smoney(e.amount)}</td></tr>`).join('') || empty(5, 'Žádné pohyby.')}
      <tr class="total"><td colspan="4">Součet pohybů</td><td class="right">${smoney(i.entries.reduce((s, e) => s + e.amount, 0))}</td></tr></table></div>
    <h3 style="margin-top:16px">Objednávky</h3>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Objednávka</th><th>Zaplaceno</th><th>Platba</th><th class="right">Cena</th><th class="right">Sazba</th><th class="right">Provize</th><th class="right">Strženo bránou</th></tr>
    ${i.orders.map(o => `<tr><td>${esc(o.code)}</td><td class="small">${dt(o.paid_at)}</td><td class="small">${PAY[o.payment_method] || esc(o.payment_method || '')}</td><td class="right amount">${money(o.total)}</td><td class="right">${num(o.commission_pct)} %</td><td class="right amount">${money(o.commission_amount)}</td><td class="right amount">${money(o.withheld_amount)}</td></tr>`).join('') || empty(7, 'Žádné objednávky.')}
    <tr class="total"><td colspan="3">Celkem</td><td class="right amount">${money(i.base_amount)}</td><td></td><td class="right amount">${money(i.commission_amount)}</td><td></td></tr></table></div>
    <div class="row" style="margin-top:16px">${i.status === 'issued' ? '<button class="btn primary" id="iPaid">Označit jako uhrazené</button>' : ''}${['issued', 'settled'].includes(i.status) ? '<button class="btn danger" id="iStorno">Stornovat</button>' : ''}</div>`, { wide: true });
  const done = () => { if (after) after(); else if (CUR_TAB === 'commissions') showTab('commissions', { period: $('#period') && $('#period').value }); showInvoice(id, after); };
  if ($('#iPaid', d)) $('#iPaid', d).onclick = () => setInvoiceStatus(i, 'paid', done);
  if ($('#iStorno', d)) $('#iStorno', d).onclick = () => setInvoiceStatus(i, 'cancelled', done);
}

// ---------- konta tiskáren ----------
async function ledger() {
  const tk = ticket();
  const rows = await api('/api/admin/ledger');
  if (stale(tk)) return;
  const recv = rows.filter(r => r.balance < 0).reduce((s, r) => s - r.balance, 0);
  const pay = rows.filter(r => r.balance > 0).reduce((s, r) => s + r.balance, 0);
  C().innerHTML = `<div class="a-head"><h2>Konta tiskáren</h2></div>
    <p class="muted small">Konto tiskárny: kladný zůstatek = přeplatek / předplacený kredit tiskárny, záporný = dluh vůči CMYK.cz (provize z QR plateb, propagace).</p>
    <div class="grid four" style="margin-bottom:16px">
      <div class="card stat"><div class="v">${money(recv)}</div><div class="l">pohledávky za tiskárnami</div></div>
      <div class="card stat"><div class="v">${money(pay)}</div><div class="l">přeplatky tiskáren</div></div>
      <div class="card stat"><div class="v">${rows.filter(r => r.balance < 0).length}</div><div class="l">tiskáren s dluhem</div></div>
      <div class="card stat"><div class="v">${rows.filter(r => r.balance > 0).length}</div><div class="l">tiskáren s přeplatkem</div></div>
    </div>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>#</th><th>Tiskárna</th><th class="right">Zůstatek</th><th></th><th class="right">Pohybů</th><th>Poslední pohyb</th></tr>
      ${rows.map(r => `<tr class="click" data-id="${r.printer_id}" data-name="${esc(r.printer_name)}"><td>${r.printer_id}</td><td><strong>${esc(r.printer_name)}</strong></td><td class="right">${smoney(r.balance)}</td><td>${balNote(r.balance)}</td><td class="right">${r.entries}</td><td class="small">${dt(r.last_ts)}</td></tr>`).join('') || empty(6, 'Žádné tiskárny.')}</table></div>`;
  $$('tr[data-id]').forEach(tr => tr.onclick = () => ledgerDetail(+tr.dataset.id, tr.dataset.name));
}

async function ledgerDetail(printerId, name) {
  const r = await api('/api/admin/ledger?printer_id=' + printerId);
  const d = openDialog('Konto – ' + (name || 'tiskárna #' + printerId), `
    <div class="row"><div style="font-size:1.6rem;font-weight:800">${smoney(r.balance)}</div>${balNote(r.balance)}</div>
    <div class="box hl" style="margin-top:12px"><h4>Ruční zápis</h4>
      <form id="lf" class="inline-form">
        <div class="field"><label>Typ</label><select id="l_type">
          <option value="topup">Přijaté předplatné (připíše se +)</option>
          <option value="payout">Výplata přeplatku tiskárně (odečte se −)</option>
          <option value="adjustment">Ruční úprava (+ / − dle znaménka)</option></select></div>
        <div class="field"><label>Částka (Kč)</label><input id="l_amt" type="number" step="0.01" required style="width:140px"></div>
        <div class="field" style="flex:1;min-width:200px"><label>Poznámka (povinná)</label><input id="l_note" required maxlength="300" placeholder="např. platba z výpisu ze dne…"></div>
        <button class="btn primary">Zapsat</button></form>
      <div class="help" id="l_help"></div></div>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Datum</th><th>Pohyb</th><th>Objednávka</th><th>Poznámka / odkaz</th><th>Vyúčtování</th><th class="right">Částka</th></tr>
      ${r.entries.map(e => `<tr><td class="small nw">${dt(e.ts)}</td><td class="small">${esc(e.label)}</td><td>${e.order_code ? `<a href="#" data-code="${esc(e.order_code)}">${esc(e.order_code)}</a>` : ''}</td>
        <td class="small clip">${esc(e.note || '')}${e.note && e.ref ? ' · ' : ''}<span class="muted">${esc(e.ref && e.ref !== e.order_code ? e.ref : '')}</span></td>
        <td>${e.statement_id ? `<a href="#" data-stmt="${e.statement_id}">zobrazit</a>` : '<span class="muted small">nevyúčtováno</span>'}</td><td class="right">${smoney(e.amount)}</td></tr>`).join('') || empty(6, 'Žádné pohyby.')}
    </table></div>`, { wide: true });
  const HELP = { topup: 'Tiskárna poslala peníze předem na účet CMYK.cz – kredit se použije na provize a propagaci.', payout: 'Vyplatit lze nejvýše kladný zůstatek konta (přeplatek).', adjustment: 'Kladná částka ve prospěch tiskárny, záporná na její vrub (např. oprava provize u zaplacené objednávky).' };
  const h = () => { $('#l_help', d).textContent = HELP[$('#l_type', d).value]; };
  $('#l_type', d).onchange = h; h();
  $('#lf', d).onsubmit = async e => {
    e.preventDefault();
    const type = $('#l_type', d).value, amount = Number($('#l_amt', d).value);
    const shown = type === 'payout' ? -Math.abs(amount) : type === 'topup' ? Math.abs(amount) : amount;
    if (!confirm(`Zapsat na konto ${shown > 0 ? '+' : ''}${money(shown)}?`)) return;
    try {
      const x = await api('/api/admin/ledger', { method: 'POST', body: { printer_id: printerId, type, amount, note: $('#l_note', d).value } });
      toast('Zapsáno. Nový zůstatek ' + money(x.balance) + '.');
      ledgerDetail(printerId, name);
      if (CUR_TAB === 'ledger') showTab('ledger');
    } catch (err) { fail(err); }
  };
  $$('[data-code]', d).forEach(a => a.onclick = e => { e.preventDefault(); orderDetail(a.dataset.code); });
  $$('[data-stmt]', d).forEach(a => a.onclick = e => { e.preventDefault(); showInvoice(a.dataset.stmt); });
}

// ---------- propagace ----------
async function boosts() {
  const tk = ticket();
  const rows = await api('/api/admin/boosts');
  if (stale(tk)) return;
  const now = new Date();
  const state = b => b.status === 'cancelled' ? '<span class="badge">zrušeno</span>' : parseTs(b.ends_at) <= now ? '<span class="badge">skončilo</span>' : parseTs(b.starts_at) > now ? '<span class="badge cyan">naplánováno</span>' : '<span class="badge ok">aktivní</span>';
  const running = rows.filter(b => b.status === 'active' && parseTs(b.ends_at) > now);
  C().innerHTML = `<div class="a-head"><h2>Propagace</h2></div>
    <p class="muted small">Placené zvýhodnění tiskáren – TOP pozice v katalogu města a zvýraznění nabídky. Cena se strhává z konta tiskárny. Ceny a počet TOP míst nastavíte v Nastavení.</p>
    <div class="grid four" style="margin-bottom:16px">
      <div class="card stat"><div class="v">${running.filter(b => b.plan === 'top').length}</div><div class="l">aktivních TOP pozic</div></div>
      <div class="card stat"><div class="v">${running.filter(b => b.plan === 'highlight').length}</div><div class="l">aktivních zvýraznění</div></div>
      <div class="card stat"><div class="v">${money(running.reduce((s, b) => s + b.price, 0))}</div><div class="l">hodnota běžících propagací</div></div>
    </div>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>#</th><th>Tiskárna</th><th>Typ</th><th>Město</th><th>Od</th><th>Do</th><th class="right">Cena</th><th>Stav</th><th></th></tr>
      ${rows.map(b => `<tr><td>${b.id}</td><td><strong>${esc(b.printer_name)}</strong></td><td>${PLAN[b.plan] || esc(b.plan)}</td><td>${esc(b.city || '–')}</td><td class="small nw">${dt(b.starts_at)}</td><td class="small nw">${dt(b.ends_at)}</td>
        <td class="right amount">${money(b.price)}</td><td>${state(b)}</td><td class="acts">${b.status === 'active' ? `<button class="btn small danger" data-cancel="${b.id}">Zrušit</button>` : ''}</td></tr>`).join('') || empty(9, 'Žádné propagace.')}</table></div>`;
  $$('[data-cancel]').forEach(btn => btn.onclick = () => {
    const b = rows.find(x => x.id === +btn.dataset.cancel);
    const s = parseTs(b.starts_at), e = parseTs(b.ends_at), n = new Date();
    const est = e > n ? Math.round(b.price * (e - Math.max(n, s)) / (e - s) * 100) / 100 : 0;
    const d = openDialog('Zrušit propagaci', `<form id="bf">
      <p><strong>${esc(b.printer_name)}</strong> – ${PLAN[b.plan] || esc(b.plan)}${b.city ? ' (' + esc(b.city) + ')' : ''}, ${dt(b.starts_at)} – ${dt(b.ends_at)}, cena ${money(b.price)}.</p>
      <label class="chk"><input type="checkbox" id="b_refund" ${est > 0 ? 'checked' : 'disabled'}> Vrátit poměrnou část za nevyčerpané dny na konto tiskárny (cca ${money(est)})</label>
      <p class="help">Propagace skončí okamžitě. Přesná částka se spočítá v okamžiku zrušení.</p>
      <button class="btn danger">Zrušit propagaci</button></form>`);
    $('#bf', d).onsubmit = async ev => {
      ev.preventDefault();
      try {
        const x = await api('/api/admin/boosts/' + b.id, { method: 'PUT', body: { status: 'cancelled', refund: $('#b_refund', d).checked } });
        d.close(); toast(x.refund > 0 ? `Propagace zrušena, vráceno ${money(x.refund)} na konto tiskárny.` : 'Propagace zrušena bez vrácení.');
        showTab('boosts');
      } catch (err) { fail(err); }
    };
  });
}

// ---------- akce a kupóny ----------
async function promotions(arg = {}) {
  const filter = arg.f ?? '';
  const tk = ticket();
  const all = await api('/api/admin/promotions');
  if (stale(tk)) return;
  const rows = filter === 'platform' ? all.filter(p => p.printer_id == null) : filter === 'printer' ? all.filter(p => p.printer_id != null) : all;
  const cond = p => [
    p.min_total > 0 ? `od ${money(p.min_total)}` : '',
    p.valid_from || p.valid_to ? `${dDate(p.valid_from) || '…'} – ${dDate(p.valid_to) || '…'}` : '',
    p.weekdays ? String(p.weekdays).split(',').map(x => DAYS[+x]).join(', ') : '',
    p.hour_from != null && p.hour_to != null ? `${p.hour_from}–${p.hour_to} h` : '',
    p.student_only ? 'jen studenti' : '', p.first_order_only ? 'jen první objednávka' : '',
  ].filter(Boolean).join(' · ');
  const segs = [['', 'Vše'], ['platform', 'Hradí CMYK.cz'], ['printer', 'Akce tiskáren']];
  C().innerHTML = `<div class="a-head"><h2>Akce a kupóny</h2><div class="spacer"></div>
    <div class="seg">${segs.map(([k, l]) => `<button data-f="${k}" class="${k === filter ? 'active' : ''}">${l}</button>`).join('')}</div></div>
    <p class="muted small">Akce tiskáren snižují cenu na úkor tiskárny. Akce hrazené CMYK.cz (kupóny, uvítací slevy) se tiskárně připisují na konto, provize se počítá ze základu před slevou.</p>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>#</th><th>Název</th><th>Hradí</th><th class="right">Sleva</th><th>Kód</th><th>Podmínky</th><th class="right">Použito</th><th>Stav</th><th></th></tr>
      ${rows.map(p => `<tr class="${p.active ? '' : 'dim'}"><td>${p.id}</td><td>${esc(p.name)}</td><td class="small">${p.printer_id == null ? '<span class="badge mag">CMYK.cz</span>' : esc(p.printer_name)}</td>
        <td class="right nw">${p.kind === 'percent' ? num(p.value) + ' %' : money(p.value)}</td><td>${p.code ? `<code>${esc(p.code)}</code>` : '<span class="muted small">automaticky</span>'}</td>
        <td class="small">${cond(p) || '–'}</td><td class="right nw">${p.used_count}${p.max_uses ? ' / ' + p.max_uses : ''}</td>
        <td>${p.active ? '<span class="badge ok">aktivní</span>' : '<span class="badge">vypnuto</span>'}</td>
        <td class="acts"><button class="btn small ${p.active ? 'danger' : ''}" data-toggle="${p.id}" data-active="${p.active}">${p.active ? 'Deaktivovat' : 'Aktivovat'}</button></td></tr>`).join('') || empty(9, 'Žádné akce.')}</table></div>
    <form class="card" id="prf" style="margin-top:18px"><h3>Nová akce hrazená CMYK.cz</h3>
      <div class="grid three">
        <div class="field"><label>Název</label><input id="pr_name" required maxlength="120" placeholder="např. Zkouškové −10 %"></div>
        <div class="field"><label>Typ slevy</label><select id="pr_kind"><option value="percent">procentní (%)</option><option value="fixed">pevná částka (Kč)</option></select></div>
        <div class="field"><label>Hodnota</label><input id="pr_value" type="number" step="0.01" min="0" required><div class="help">Procentní nejvýše 90 %.</div></div>
        <div class="field"><label>Slevový kód</label><input id="pr_code" maxlength="30" placeholder="prázdné = uplatní se automaticky"><div class="help">Písmena bez diakritiky, číslice, - a _ (3–30 znaků).</div></div>
        <div class="field"><label>Minimální cena objednávky (Kč)</label><input id="pr_min" type="number" step="1" min="0" value="0"></div>
        <div class="field"><label>Max. počet použití</label><input id="pr_max" type="number" step="1" min="1" placeholder="neomezeně"></div>
        <div class="field"><label>Platí od</label><input id="pr_from" type="date"></div>
        <div class="field"><label>Platí do</label><input id="pr_to" type="date"></div>
        <div class="field"><label>Omezení</label>
          <label class="chk"><input type="checkbox" id="pr_student"> jen ověření studenti</label>
          <label class="chk"><input type="checkbox" id="pr_first"> jen první objednávka zákazníka</label></div>
      </div>
      <button class="btn primary">Vytvořit akci</button></form>`;
  $$('.seg button').forEach(b => b.onclick = () => showTab('promotions', { f: b.dataset.f }));
  $$('[data-toggle]').forEach(b => b.onclick = async () => {
    const on = b.dataset.active !== '1';
    const p = all.find(x => x.id === +b.dataset.toggle);
    if (!on && !confirm(`Deaktivovat akci „${p.name}“?${p.printer_id != null ? ' Jde o akci tiskárny – tiskárna ji může znovu zapnout.' : ''}`)) return;
    try { await api('/api/admin/promotions/' + b.dataset.toggle, { method: 'PUT', body: { active: on } }); toast(on ? 'Akce aktivována.' : 'Akce deaktivována.'); showTab('promotions', { f: filter }); } catch (e) { fail(e); }
  });
  $('#prf').onsubmit = async e => {
    e.preventDefault();
    const body = { name: $('#pr_name').value, kind: $('#pr_kind').value, value: $('#pr_value').value, code: $('#pr_code').value, min_total: $('#pr_min').value || 0,
      valid_from: $('#pr_from').value, valid_to: $('#pr_to').value, max_uses: $('#pr_max').value, student_only: $('#pr_student').checked, first_order_only: $('#pr_first').checked };
    if (body.valid_from && body.valid_to && body.valid_to < body.valid_from) return toast('Datum „platí do“ je dříve než „platí od“.', true);
    try { await api('/api/admin/promotions', { method: 'POST', body }); toast('Akce vytvořena.'); showTab('promotions', { f: filter }); } catch (err) { fail(err); }
  };
}

// ---------- přehledy ----------
async function revenue(arg = {}) {
  const group = arg.group || 'month';
  C().innerHTML = `<div class="a-head"><h2>Přehledy</h2><div class="spacer"></div>
    <div class="seg" id="grp">${[['month', 'Po měsících'], ['city', 'Po městech'], ['printer', 'Po tiskárnách']].map(([k, l]) => `<button data-g="${k}" class="${k === group ? 'active' : ''}">${l}</button>`).join('')}</div>
    <label>Od</label>${periodSelect('rfrom', arg.from || '')}<label>Do</label>${periodSelect('rto', arg.to || '')}</div>
    <p class="muted small">Zaplacené objednávky podle data zaplacení. GMV = obrat tiskáren (cena zaplacená zákazníky).</p><div id="rlist"></div>`;
  let seq = 0, g = group;
  const load = async () => {
    const my = ++seq;
    const q = new URLSearchParams({ group: g, from: $('#rfrom').value, to: $('#rto').value });
    const rows = await api('/api/admin/reports/revenue?' + q);
    if (my !== seq || !$('#rlist')) return;
    const s = k => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
    const head = { month: 'Měsíc', city: 'Město', printer: 'Tiskárna' }[g];
    const tot = { orders: s('orders'), gmv: s('gmv') };
    $('#rlist').innerHTML = `<div class="tbl-wrap"><table class="tbl compact"><tr><th>${head}</th><th class="right">Objednávek</th><th class="right">GMV</th><th class="right">Provize</th><th class="right">Slevy tiskáren</th><th class="right">Slevy CMYK.cz</th><th class="right">Průměrná objednávka</th><th class="right">Karta</th><th class="right">QR</th></tr>
      ${rows.map(r => `<tr><td><strong>${g === 'month' ? monthLabel(r.k) : esc(r.k)}</strong></td><td class="right">${r.orders}</td><td class="right amount">${money(r.gmv)}</td><td class="right amount">${money(r.commission)}</td>
        <td class="right amount">${money(r.discount_printer)}</td><td class="right amount">${money(r.discount_platform)}</td><td class="right amount">${money(r.avg_order)}</td><td class="right">${r.card}</td><td class="right">${r.qr}</td></tr>`).join('') || empty(9, 'Žádné zaplacené objednávky ve zvoleném období.')}
      ${rows.length ? `<tr class="total"><td>Celkem</td><td class="right">${tot.orders}</td><td class="right amount">${money(tot.gmv)}</td><td class="right amount">${money(s('commission'))}</td><td class="right amount">${money(s('discount_printer'))}</td>
        <td class="right amount">${money(s('discount_platform'))}</td><td class="right amount">${money(tot.orders ? tot.gmv / tot.orders : 0)}</td><td class="right">${s('card')}</td><td class="right">${s('qr')}</td></tr>` : ''}</table></div>`;
  };
  $$('#grp button').forEach(b => b.onclick = () => { g = b.dataset.g; $$('#grp button').forEach(x => x.classList.toggle('active', x === b)); load().catch(fail); });
  $('#rfrom').onchange = $('#rto').onchange = () => load().catch(fail);
  await load();
}

// ---------- moderace ----------
async function moderation(arg = {}) {
  const filter = arg.filter ?? 'reported';
  const tk = ticket();
  const [revs, allRevs, reps, prs] = await Promise.all([
    api('/api/admin/reviews?filter=' + encodeURIComponent(filter)), api('/api/admin/reviews'), api('/api/admin/reports'), api('/api/admin/printers'),
  ]);
  if (stale(tk)) return;
  const revById = Object.fromEntries(allRevs.map(r => [r.id, r]));
  const prById = Object.fromEntries(prs.map(p => [p.id, p]));
  const segs = [['reported', 'Nahlášená'], ['hidden', 'Skrytá'], ['', 'Vše']];
  const target = r => {
    if (r.entity === 'review') { const v = revById[r.entity_id]; return v ? `Hodnocení #${r.entity_id} – ${esc(v.printer_name)} ${stars(v.stars)}<br><span class="muted">„${esc(v.comment || 'bez komentáře')}“</span>${v.status === 'hidden' ? ' <span class="badge">skryto</span>' : ''}` : `Hodnocení #${r.entity_id}`; }
    if (r.entity === 'printer') { const p = prById[r.entity_id]; return `Tiskárna <a href="#" data-printer="${r.entity_id}">${esc(p ? (p.brand || p.name) : '#' + r.entity_id)}</a>`; }
    return esc(r.entity) + ' #' + esc(r.entity_id);
  };
  C().innerHTML = `<div class="a-head"><h2>Moderace</h2></div>
    <p class="muted small">Hlášení nezákonného nebo nevhodného obsahu (nařízení DSA) – každé hlášení vyřiďte s odůvodněním; ohlašovatel s e-mailem dostane vyrozumění.</p>
    <h3>Nahlášený obsah</h3>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Přijato</th><th>Obsah</th><th>Důvod hlášení</th><th>Ohlašovatel</th><th>Stav</th><th></th></tr>
      ${reps.map(r => `<tr class="${r.status === 'open' ? '' : 'dim'}"><td class="small nw">${dt(r.created_at)}</td><td class="small clip">${target(r)}</td><td class="small clip">${esc(r.reason)}</td><td class="small">${esc(r.email || '–')}</td>
        <td>${r.status === 'open' ? '<span class="badge warn">otevřené</span>' : `<span class="badge ok">uzavřeno</span><div class="small muted">${esc(r.resolution || '')}</div>`}</td>
        <td class="acts">${r.status === 'open' ? `${r.entity === 'review' && revById[r.entity_id] ? `<button class="btn small" data-rev="${r.entity_id}">Hodnocení</button>` : ''}<button class="btn small primary" data-close-rep="${r.id}">Uzavřít</button>` : ''}</td></tr>`).join('') || empty(6, 'Žádná hlášení.')}
    </table></div>
    <div class="a-head" style="margin-top:24px"><h3 style="margin:0">Hodnocení</h3><div class="spacer"></div>
      <div class="seg">${segs.map(([k, l]) => `<button data-f="${k}" class="${k === filter ? 'active' : ''}">${l}</button>`).join('')}</div></div>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Datum</th><th>Tiskárna</th><th>Obj.</th><th>Hodnocení</th><th>Komentář</th><th>Stav</th><th></th></tr>
      ${revs.map(v => `<tr><td class="small nw">${dt(v.created_at)}</td><td class="small">${esc(v.printer_name)}</td><td><a href="#" data-code="${esc(v.order_code)}">${esc(v.order_code)}</a></td><td class="nw">${stars(v.stars)}</td>
        <td class="small clip">${esc(v.comment || '')}${v.author ? `<div class="muted">— ${esc(v.author)}</div>` : ''}${v.reply ? `<div class="muted">Odpověď tiskárny: ${esc(v.reply)}</div>` : ''}${v.reported ? `<div><span class="badge warn">nahlášeno</span> ${esc(v.report_reason || '')}</div>` : ''}</td>
        <td>${v.status === 'hidden' ? '<span class="badge">skryto</span>' : '<span class="badge ok">zveřejněno</span>'}</td>
        <td class="acts">${v.status === 'hidden' ? `<button class="btn small" data-pub="${v.id}">Zveřejnit</button>` : `${v.reported ? `<button class="btn small" data-pub="${v.id}" title="Hlášení zamítnout, hodnocení ponechat">Ponechat</button>` : ''}<button class="btn small danger" data-hide="${v.id}">Skrýt</button>`}</td></tr>`).join('') || empty(7, 'Žádná hodnocení.')}
    </table></div>`;
  const reload = () => { refreshBadges(); showTab('moderation', { filter }); };
  $$('.seg button').forEach(b => b.onclick = () => showTab('moderation', { filter: b.dataset.f }));
  $$('a[data-code]').forEach(a => a.onclick = e => { e.preventDefault(); orderDetail(a.dataset.code); });
  $$('a[data-printer]').forEach(a => a.onclick = e => { e.preventDefault(); printerDetail(+a.dataset.printer); });
  const hide = id => {
    const v = revById[id];
    const d = openDialog('Skrýt hodnocení', `<form id="hf"><p>${stars(v.stars)} <strong>${esc(v.printer_name)}</strong><br>„${esc(v.comment || 'bez komentáře')}“</p>
      <div class="field"><label>Důvod skrytí (povinný – odůvodnění dle DSA)</label><textarea id="h_reason" rows="3" required maxlength="500"></textarea></div>
      <button class="btn danger">Skrýt hodnocení</button></form>`);
    $('#hf', d).onsubmit = async e => {
      e.preventDefault();
      try { await api('/api/admin/reviews/' + id, { method: 'PUT', body: { status: 'hidden', reason: $('#h_reason', d).value } }); d.close(); toast('Hodnocení skryto, související hlášení uzavřena.'); reload(); } catch (err) { fail(err); }
    };
  };
  const publish = async id => {
    const v = revById[id];
    if (!confirm(v.status === 'hidden' ? 'Znovu zveřejnit hodnocení?' : 'Ponechat hodnocení zveřejněné a uzavřít jeho hlášení jako neopodstatněná?')) return;
    try { await api('/api/admin/reviews/' + id, { method: 'PUT', body: { status: 'published' } }); toast('Hodnocení zveřejněno.'); reload(); } catch (err) { fail(err); }
  };
  $$('[data-hide]').forEach(b => b.onclick = () => hide(+b.dataset.hide));
  $$('[data-pub]').forEach(b => b.onclick = () => publish(+b.dataset.pub));
  $$('[data-rev]').forEach(b => b.onclick = () => {
    const v = revById[+b.dataset.rev];
    const d = openDialog('Nahlášené hodnocení', `<p>${stars(v.stars)} <strong>${esc(v.printer_name)}</strong> · objednávka ${esc(v.order_code)} · ${dt(v.created_at)}</p>
      <p>„${esc(v.comment || 'bez komentáře')}“</p>${v.reply ? `<p class="muted">Odpověď tiskárny: ${esc(v.reply)}</p>` : ''}
      <div class="row">${v.status === 'hidden' ? '<button class="btn" id="mPub">Zveřejnit</button>' : '<button class="btn" id="mPub">Ponechat zveřejněné</button><button class="btn danger" id="mHide">Skrýt…</button>'}</div>`);
    $('#mPub', d).onclick = () => { d.close(); publish(v.id); };
    if ($('#mHide', d)) $('#mHide', d).onclick = () => hide(v.id);
  });
  $$('[data-close-rep]').forEach(b => b.onclick = () => {
    const r = reps.find(x => x.id === +b.dataset.closeRep);
    const d = openDialog('Uzavřít hlášení', `<form id="rf"><p class="small">${target(r)}</p><p><strong>Důvod hlášení:</strong> ${esc(r.reason)}</p>
      <div class="field"><label>Způsob vyřízení</label><textarea id="r_res" rows="3" required maxlength="1000" placeholder="např. obsah posouzen, neporušuje podmínky"></textarea>
      ${r.email ? `<div class="help">Vyrozumění se odešle na ${esc(r.email)}.</div>` : ''}</div>
      <button class="btn primary">Uzavřít hlášení</button></form>`);
    $('#rf', d).onsubmit = async e => {
      e.preventDefault();
      try { await api('/api/admin/reports/' + r.id, { method: 'PUT', body: { resolution: $('#r_res', d).value } }); d.close(); toast('Hlášení uzavřeno.'); reload(); } catch (err) { fail(err); }
    };
  });
}

// ---------- hromadné sdělení ----------
async function broadcast() {
  C().innerHTML = `<h2>Hromadné sdělení tiskárnám</h2>
    <form class="card" id="bcf" style="max-width:820px">
      <div class="alert warn small">Sdělení se odešle e-mailem na kontaktní adresu každé vybrané tiskárny (v demu se uloží do Odeslaných zpráv). Akce se zapisuje do auditního logu.</div>
      <div class="grid two">
        <div class="field"><label>Příjemci</label><select id="bc_status"><option value="active">aktivní tiskárny</option><option value="draft">nezveřejněné tiskárny</option><option value="all">všechny tiskárny</option></select></div>
        <div class="field"><label>Město (nepovinné)</label><select id="bc_city"><option value="">všechna města</option>${META.cities.map(c => `<option>${esc(c.name)}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label>Předmět</label><input id="bc_subject" required maxlength="200"></div>
      <div class="field"><label>Text sdělení</label><textarea id="bc_body" rows="9" required maxlength="10000"></textarea></div>
      <button class="btn primary">Odeslat sdělení</button>
      <div id="bc_out" style="margin-top:14px"></div>
    </form>`;
  $('#bcf').onsubmit = async e => {
    e.preventDefault();
    const st = $('#bc_status'), city = $('#bc_city').value;
    const who = st.options[st.selectedIndex].text + (city ? ` v městě ${city}` : '');
    if (!confirm(`Odeslat e-mail „${$('#bc_subject').value}“ všem: ${who}?\n\nE-maily se odešlou ihned a nelze je vzít zpět.`)) return;
    const btn = $('#bcf button.primary'); btn.disabled = true;
    try {
      const r = await api('/api/admin/broadcast', { method: 'POST', body: { subject: $('#bc_subject').value, body: $('#bc_body').value, status: st.value, city } });
      $('#bc_out').innerHTML = `<div class="alert ${r.recipients ? 'ok' : 'warn'} small" style="margin:0">${r.recipients ? `Sdělení odesláno ${r.recipients} ${r.recipients === 1 ? 'tiskárně' : 'tiskárnám'}.` : 'Výběru neodpovídá žádná tiskárna – nic nebylo odesláno.'}</div>`;
      toast(`Odesláno příjemcům: ${r.recipients}.`);
      if (r.recipients) { $('#bc_subject').value = ''; $('#bc_body').value = ''; }
    } catch (err) { fail(err); } finally { btn.disabled = false; }
  };
}

// ---------- uživatelé ----------
async function users() {
  const tk = ticket();
  const rows = await api('/api/admin/users');
  if (stale(tk)) return;
  C().innerHTML = `<h2>Uživatelé</h2><div class="tbl-wrap"><table class="tbl compact"><tr><th>#</th><th>E-mail</th><th>Jméno</th><th>Role</th><th>Tiskárna</th><th>Poslední přihlášení</th><th>Stav</th><th></th></tr>
    ${rows.map(u => `<tr><td>${u.id}</td><td>${esc(u.email)}</td><td>${esc(u.name || '')}</td><td>${u.role === 'admin' ? '<span class="badge mag">admin</span>' : 'tiskárna'}</td><td>${esc(u.printer_name || '')}</td>
      <td class="small">${dt(u.last_login_at)}</td><td>${u.active ? '<span class="badge ok">aktivní</span>' : '<span class="badge err">blokován</span>'}</td>
      <td>${u.id === ME.user.id ? '<span class="muted small">Vy</span>' : `<button class="btn small" data-toggle="${u.id}" data-active="${u.active}">${u.active ? 'Zablokovat' : 'Odblokovat'}</button>`}</td></tr>`).join('')}</table></div>
    <form class="card" id="uf" style="margin-top:18px"><h3>Nový administrátor</h3><div class="grid three">
      <div class="field"><label>E-mail</label><input id="u_email" type="email" required></div>
      <div class="field"><label>Jméno</label><input id="u_name"></div>
      <div class="field"><label>Heslo (min. 8 znaků)</label><input id="u_pw" type="password" required minlength="8" autocomplete="new-password"></div></div>
      <button class="btn primary">Vytvořit</button></form>`;
  $$('[data-toggle]').forEach(b => b.onclick = async () => {
    if (b.dataset.active === '1' && !confirm('Zablokovat uživatele? Bude okamžitě odhlášen.')) return;
    try { await api('/api/admin/users/' + b.dataset.toggle, { method: 'PUT', body: { active: b.dataset.active !== '1' } }); showTab('users'); } catch (e) { fail(e); }
  });
  $('#uf').onsubmit = async e => {
    e.preventDefault();
    try { await api('/api/admin/users', { method: 'POST', body: { email: $('#u_email').value, name: $('#u_name').value, password: $('#u_pw').value } }); toast('Administrátor vytvořen.'); showTab('users'); } catch (err) { fail(err); }
  };
}

// ---------- nastavení ----------
// [klíč, id pole, popisek, nápověda, atributy]
const SETTINGS = [
  ['Provize a vyúčtování', [
    ['commission_pct', 's_pct', 'Výchozí provize z objednávky (%)', 'Platí pro nové objednávky tiskáren bez individuální sazby. Již vytvořené objednávky se nemění.', 'type="number" step="0.1" min="0" max="100"'],
    ['commission_min', 's_cmin', 'Minimální provize z objednávky (Kč)', 'Provize nebude nižší než tato částka (nejvýše však cena objednávky). 0 = bez minima.', 'type="number" step="0.01" min="0" max="1000"'],
    ['invoice_due_days', 's_due', 'Splatnost vyúčtování (dní)', 'Lhůta pro úhradu vyúčtování, které je k úhradě.', 'type="number" step="1" min="1" max="90"'],
    ['settlement_threshold', 's_thr', 'Práh vyúčtování (Kč)', 'Dluh tiskárny nižší než tato částka se nepožaduje k úhradě – převádí se do dalšího měsíce a započte se s platbami kartou.', 'type="number" step="1" min="0" max="100000"'],
    ['credit_limit', 's_climit', 'Limit dluhu tiskárny (Kč)', 'Do jaké výše může tiskárna dlužit (provize z QR plateb, nákup propagace) – nad limit musí předplatit kredit.', 'type="number" step="1" min="0" max="1000000"'],
    ['platform_account', 's_acc', 'Bankovní účet CMYK.cz', 'Účet pro úhrady vyúčtování a předplacení kreditu tiskáren (číslo účtu nebo IBAN).', 'maxlength="40" placeholder="např. 123456789/0100"'],
  ]],
  ['Propagace', [
    ['boost_top_price', 's_btop', 'Cena TOP pozice (Kč)', 'Za jedno období propagace v jednom městě.', 'type="number" step="1" min="0" max="100000"'],
    ['boost_highlight_price', 's_bhl', 'Cena zvýraznění (Kč)', 'Barevné zvýraznění nabídky ve výsledcích za jedno období.', 'type="number" step="1" min="0" max="100000"'],
    ['boost_top_slots', 's_bslots', 'Počet TOP pozic ve městě', 'Kolik tiskáren může být současně na TOP pozici v jednom městě (1–20).', 'type="number" step="1" min="1" max="20"'],
    ['boost_days', 's_bdays', 'Délka propagace (dní)', 'Doba trvání zakoupené TOP pozice nebo zvýraznění.', 'type="number" step="1" min="1" max="365"'],
  ]],
  ['Věrnost, doporučení a studenti', [
    ['loyalty_pct', 's_loy', 'Věrnostní kredit (%)', 'Kolik procent z ceny vyzvednuté objednávky se připíše zákazníkovi jako kredit (hradí CMYK.cz).', 'type="number" step="0.1" min="0" max="20"'],
    ['referral_bonus', 's_refb', 'Odměna za doporučení (Kč)', 'Kredit pro doporučujícího zákazníka po vyzvednutí první objednávky nového zákazníka.', 'type="number" step="1" min="0" max="1000"'],
    ['referral_welcome', 's_refw', 'Uvítací sleva doporučeného (Kč)', 'Sleva na první objednávku zákazníka přišlého přes doporučení (hradí CMYK.cz).', 'type="number" step="1" min="0" max="1000"'],
    ['credit_max_pct', 's_cmax', 'Max. úhrada kreditem (%)', 'Jakou část ceny objednávky smí zákazník uhradit kreditem.', 'type="number" step="1" min="0" max="100"'],
    ['student_domains', 's_stud', 'Studentské e-mailové domény', 'Domény oddělené čárkou; zákazník s e-mailem na těchto doménách je ověřený student.', 'textarea'],
  ]],
  ['Provoz a ochrana údajů', [
    ['retention_days', 's_ret', 'Doba uchování souborů (dní)', 'Po vyzvednutí nebo zrušení objednávky se tiskové soubory smažou (GDPR – minimalizace). Neplatí při otevřené reklamaci.', 'type="number" step="1" min="1" max="3650"'],
    ['pending_cancel_hours', 's_pch', 'Zrušit nezaplacené po (hodinách)', 'Nezaplacená objednávka se po této době automaticky zruší. 0 = nerušit.', 'type="number" step="1" min="0" max="720"'],
    ['reminder_hours', 's_rem', 'Připomínky vyzvednutí (hodiny)', 'Za kolik hodin od připravení poslat zákazníkovi připomínku, např. 24,72 (nejvýše 5 hodnot).', 'maxlength="40" placeholder="24,72"'],
  ]],
];
async function settings() {
  const tk = ticket();
  const s = await api('/api/admin/settings');
  if (stale(tk)) return;
  const field = ([k, id, label, help, attrs]) => `<div class="field" ${attrs === 'textarea' ? 'style="grid-column:1/-1"' : ''}><label for="${id}">${label}</label>${attrs === 'textarea'
    ? `<textarea id="${id}" rows="3">${esc(s[k] ?? '')}</textarea>` : `<input id="${id}" ${attrs} value="${esc(s[k] ?? '')}">`}<div class="help">${help}</div></div>`;
  C().innerHTML = `<form class="card" id="sf"><h2>Nastavení</h2>
    ${SETTINGS.map(([title, fields]) => `<div class="settings-sec"><h3>${title}</h3><div class="grid ${fields.length === 4 ? 'two' : 'three'}">${fields.map(field).join('')}</div></div>`).join('')}
    <button class="btn primary">Uložit</button></form>
    <div class="card" id="maint"><h3>Údržba</h3>
      <p class="muted small">Plánovač běží automaticky; zde jej lze spustit ručně: pošle připomínky vyzvednutí, zruší nezaplacené objednávky po lhůtě, smaže tiskové soubory po době uchování a nahrané, ale neobjednané soubory starší 48 hodin.</p>
      <button class="btn" id="runMaint">Spustit plánovač nyní</button><div id="maintOut" style="margin-top:12px"></div></div>`;
  $('#sf').onsubmit = async e => {
    e.preventDefault();
    const body = {};
    for (const [, fields] of SETTINGS) for (const [k, id] of fields) {
      const v = $('#' + id).value;
      if (k === 'student_domains' ? v.split(/[,\s]+/).filter(Boolean).join(',') !== String(s[k] ?? '') : v !== String(s[k] ?? '')) body[k] = v;
    }
    if (!Object.keys(body).length) return toast('Žádné změny.');
    try { await api('/api/admin/settings', { method: 'PUT', body }); toast('Nastavení uloženo.'); showTab('settings'); } catch (err) { fail(err); }
  };
  $('#runMaint').onclick = async () => {
    const b = $('#runMaint'); b.disabled = true;
    try {
      const r = await api('/api/admin/maintenance/run', { method: 'POST', body: {} });
      if (!$('#maintOut')) return;
      $('#maintOut').innerHTML = `<div class="alert ok small" style="margin:0">Plánovač doběhl ${esc(new Date().toLocaleTimeString('cs-CZ'))}: připomínky <strong>${r.reminders}</strong> · automaticky zrušeno <strong>${r.auto_cancelled}</strong> · smazané soubory <strong>${r.files_deleted}</strong> · smazané neobjednané nahrávky <strong>${r.uploads_deleted}</strong></div>`;
    } catch (err) { fail(err); } finally { b.disabled = false; }
  };
}

// ---------- audit ----------
async function audit() {
  C().innerHTML = `<div class="a-head"><h2>Auditní log</h2><div class="spacer"></div><input id="q" class="q" placeholder="Filtrovat (akce, kód, uživatel…)"></div>
    <p class="muted small">Neměnný záznam všech změnových akcí: kdo (role, účet), kdy, co, nad jakým objektem a z jaké IP adresy.</p><div id="list"></div>`;
  const load = async () => {
    const my = ++load.seq;
    const rows = await api('/api/admin/audit?q=' + encodeURIComponent($('#q').value));
    if (my !== load.seq || !$('#list')) return;
    $('#list').innerHTML = `<div class="tbl-wrap"><table class="tbl compact"><tr><th>Čas</th><th>Aktér</th><th>Akce</th><th>Objekt</th><th>Detail</th><th>IP</th></tr>
      ${rows.map(a => `<tr><td class="small nw">${dt(a.ts)}</td><td class="small"><span class="badge">${esc(a.actor_type)}</span> ${esc(a.actor_label || '')}</td>
        <td><strong>${esc(a.action)}</strong></td><td class="small">${esc(a.entity || '')} ${esc(a.entity_id || '')}</td><td class="small" style="max-width:380px;word-break:break-all">${fmtDetails(a.details)}</td><td class="small">${esc(a.ip || '')}</td></tr>`).join('')}</table></div>`;
  };
  load.seq = 0;
  $('#q').oninput = () => load().catch(fail);
  await load();
}

// ---------- odeslané zprávy ----------
async function outbox(arg = {}) {
  const ch = arg.ch ?? '';
  const tk = ticket();
  const all = await api('/api/admin/outbox');
  if (stale(tk)) return;
  const rows = ch ? all.filter(e => (e.channel || 'email') === ch) : all;
  C().innerHTML = `<div class="a-head"><h2>Odeslané zprávy</h2><div class="spacer"></div>
    <div class="seg">${[['', 'Vše'], ['email', 'E-mail'], ['sms', 'SMS']].map(([k, l]) => `<button data-ch="${k}" class="${k === ch ? 'active' : ''}">${l}</button>`).join('')}</div></div>
    <p class="muted small">V demo verzi se e-maily a SMS neodesílají, ale ukládají sem (posledních 300). V produkci se napojí SMTP / transakční e-mailová služba a SMS brána.</p>
    <div class="tbl-wrap"><table class="tbl compact"><tr><th>Odesláno</th><th>Kanál</th><th>Příjemce</th><th>Předmět a text</th></tr>
      ${rows.map(e => `<tr><td class="small nw">${dt(e.created_at)}</td><td>${e.channel === 'sms' ? '<span class="badge cyan">SMS</span>' : '<span class="badge">e-mail</span>'}</td><td class="small clip">${esc(e.to_email)}</td>
        <td><details><summary><strong>${esc(e.subject)}</strong></summary><pre class="mail">${esc(e.body)}</pre></details></td></tr>`).join('') || empty(4, 'Žádné zprávy.')}</table></div>`;
  $$('.seg button').forEach(b => b.onclick = () => showTab('outbox', { ch: b.dataset.ch }));
}

(async () => {
  const me = await renderChrome();
  if (!me.user || me.user.role !== 'admin') { location.href = '/prihlaseni.html'; return; }
  META = await api('/api/meta');
  showTab(location.hash.slice(1));
  refreshBadges();
})().catch(fail);
