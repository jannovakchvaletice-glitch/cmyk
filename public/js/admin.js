'use strict';
// Konzole provozovatele
let META;
const C = () => $('#content');
const tabs = { dashboard, orders, printers, customers, commissions, users, settings, audit, outbox };
function showTab(t) {
  $$('#nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
  history.replaceState(null, '', '#' + t);
  tabs[t]().catch(fail);
}
$$('#nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
const prevMonth = () => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };
const fmtDetails = s => { if (!s) return ''; try { return esc(JSON.stringify(JSON.parse(s))); } catch { return esc(s); } };

// ---------- přehled ----------
async function dashboard() {
  const d = await api('/api/admin/dashboard');
  C().innerHTML = `<h2>Přehled</h2>
    <div class="grid four">
      <div class="card stat"><div class="v">${d.printers_active}</div><div class="l">aktivních tiskáren (${d.printers_draft} nezveřejněných)</div></div>
      <div class="card stat"><div class="v">${d.customers}</div><div class="l">zákazníků</div></div>
      <div class="card stat"><div class="v">${d.orders_open}</div><div class="l">rozpracovaných objednávek (${d.orders_pending_payment} čeká na platbu)</div></div>
      <div class="card stat"><div class="v">${d.orders_total}</div><div class="l">objednávek celkem</div></div>
      <div class="card stat"><div class="v">${money(d.month_gmv)}</div><div class="l">obrat tiskáren ${esc(d.month)}</div></div>
      <div class="card stat"><div class="v">${money(d.month_commission)}</div><div class="l">provize ${esc(d.month)} (výchozí sazba ${num(d.commission_pct)} %)</div></div>
      <div class="card stat"><div class="v">${money(d.uninvoiced_commission)}</div><div class="l">nevyfakturovaná provize</div></div>
      <div class="card stat"><div class="v">${money(d.unpaid_invoices)}</div><div class="l">vystavené neuhrazené faktury</div></div>
    </div>`;
}

// ---------- objednávky ----------
async function orders() {
  C().innerHTML = `<div class="row"><h2 style="margin:0">Objednávky</h2><div class="spacer"></div>
    <input id="q" placeholder="Hledat kód, e-mail, telefon, tiskárnu" style="max-width:300px">
    <select id="st" style="width:auto"><option value="">Všechny stavy</option>${Object.entries(META.status_labels).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></div>
    <div id="list" style="margin-top:14px"></div>`;
  let seq = 0;
  const load = async () => {
    const my = ++seq; // zahodit odpovědi, které předběhl novější dotaz
    const rows = await api(`/api/admin/orders?q=${encodeURIComponent($('#q').value)}&status=${$('#st').value}`);
    if (my !== seq || !$('#list')) return;
    $('#list').innerHTML = `<div class="tbl-wrap"><table class="tbl"><tr><th>Kód</th><th>Vytvořeno</th><th>Stav</th><th>Tiskárna</th><th>Zákazník</th><th class="right">Cena</th><th class="right">Provize</th><th>Faktura</th></tr>
      ${rows.map(o => `<tr class="click" data-code="${o.code}"><td><strong>${esc(o.code)}</strong></td><td class="small">${dt(o.created_at)}</td><td>${statusBadge(o.status, o.status_label)}</td>
        <td class="small">${esc(o.printer_name)}<br><span class="muted">${esc(o.location_name || '')}</span></td><td class="small">${esc(o.contact_email)}<br>${esc(o.contact_phone)}</td>
        <td class="right">${money(o.total)}</td><td class="right">${money(o.commission_amount)}</td><td>${o.invoice_id ? '<span class="badge ok">ano</span>' : ''}</td></tr>`).join('')}</table></div>
      <p class="muted small">${rows.length} záznamů</p>`;
    $$('tr[data-code]').forEach(tr => tr.onclick = () => orderDetail(tr.dataset.code));
  };
  $('#q').oninput = () => load().catch(fail); $('#st').onchange = () => load().catch(fail);
  await load();
}

async function orderDetail(code) {
  const o = await api('/api/admin/orders/' + code);
  const d = openDialog('Objednávka ' + o.code, `
    <div class="row">${statusBadge(o.status, o.status_label)}<span class="muted small">platba: ${o.payment_method === 'card' ? 'kartou' : 'QR převodem'} · ${({ unpaid: 'nezaplaceno', paid: 'zaplaceno', refunded: 'k vrácení / vráceno' })[o.payment_status] || esc(o.payment_status)}</span><div class="spacer"></div>
      <a class="btn small" target="_blank" href="/objednavka.html?kod=${o.code}&t=${o.access_token}">Zákaznický pohled</a></div>
    <div class="grid two" style="margin-top:14px">
      <form id="of">
        <h3>Úprava</h3>
        <div class="grid two">
          <div class="field"><label>Stav</label><select id="o_status">${Object.entries(META.status_labels).map(([k, v]) => `<option value="${k}" ${k === o.status ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>
          <div class="field"><label>Důvod změny stavu</label><input id="o_reason" placeholder="zapíše se do logu"></div>
          <div class="field"><label>E-mail</label><input id="o_email" value="${esc(o.contact_email)}"></div>
          <div class="field"><label>Telefon</label><input id="o_phone" value="${esc(o.contact_phone)}"></div>
          <div class="field"><label>Jméno</label><input id="o_name" value="${esc(o.contact_name || '')}"></div>
          <div class="field"><label>Cena celkem (Kč)</label><input id="o_total" type="number" step="0.01" value="${o.total}" ${o.invoice_id ? 'readonly' : ''}></div>
          <div class="field"><label>Provize (%)</label><input id="o_pct" type="number" step="0.1" value="${o.commission_pct}" ${o.invoice_id ? 'readonly' : ''}></div>
          <div class="field"><label>Provize (Kč)</label><input value="${o.commission_amount}" readonly></div>
        </div>
        <div class="field"><label>Poznámka zákazníka</label><textarea id="o_note" rows="2">${esc(o.customer_note || '')}</textarea></div>
        <button class="btn primary">Uložit změny</button>
        <h3 style="margin-top:18px">Zadání</h3>
        <p class="small">${esc(o.summary)}<br>Tiskárna: ${esc(o.printer.legal_name)} – ${esc(o.location ? o.location.name : '')}<br>
        Soubory: ${o.files.map(f => `<a target="_blank" href="/api/admin/orders/${o.code}/files/${f.id}">${esc(f.original_name)}</a> (${f.pages} str.)`).join(', ')}</p>
      </form>
      <div>
        <h3>Zprávy</h3>
        <div class="messages">${o.messages.map(m => `<div class="msg"><div class="meta">${esc(m.sender)} · ${dt(m.created_at)}</div>${esc(m.body)}</div>`).join('') || '<p class="muted small">Žádné zprávy.</p>'}</div>
        <div class="row" style="margin-top:6px"><input id="amsg" placeholder="Zpráva zákazníkovi za CMYK.cz" style="flex:1"><button class="btn small" id="asend">Odeslat</button></div>
        <h3 style="margin-top:16px">Historie (audit)</h3>
        <div class="small">${o.history.map(h => `<div>${dt(h.ts)} · <strong>${esc(h.action)}</strong> · ${esc(h.actor_type)} ${esc(h.actor_label || '')} <span class="muted">${fmtDetails(h.details)}</span></div>`).join('')}</div>
        <h3 style="margin-top:16px">E-maily</h3>
        <div class="small">${o.emails.map(e => `<details><summary>${dt(e.created_at)} → ${esc(e.to_email)}: ${esc(e.subject)}</summary><pre class="mail">${esc(e.body)}</pre></details>`).join('')}</div>
      </div>
    </div>`, { wide: true });
  $('#of', d).onsubmit = async e => {
    e.preventDefault();
    const body = { contact_email: $('#o_email', d).value, contact_phone: $('#o_phone', d).value, contact_name: $('#o_name', d).value, customer_note: $('#o_note', d).value };
    if (!o.invoice_id) {
      if (Number($('#o_total', d).value) !== o.total || $('#o_total', d).value === '') body.total = $('#o_total', d).value;
      if (Number($('#o_pct', d).value) !== o.commission_pct || $('#o_pct', d).value === '') body.commission_pct = $('#o_pct', d).value;
    }
    if ($('#o_status', d).value !== o.status) {
      if (!confirm(`Změnit stav na „${META.status_labels[$('#o_status', d).value]}“? Zákazník/tiskárna mohou dostat e-mail.`)) return;
      body.status = $('#o_status', d).value; body.reason = $('#o_reason', d).value;
    }
    try { await api('/api/admin/orders/' + o.code, { method: 'PUT', body }); toast('Uloženo.'); orderDetail(o.code); if ($('#q')) orders(); } catch (err) { fail(err); }
  };
  $('#asend', d).onclick = async () => { try { await api(`/api/admin/orders/${o.code}/messages`, { method: 'POST', body: { body: $('#amsg', d).value } }); toast('Odesláno.'); orderDetail(o.code); } catch (e) { fail(e); } };
}

// ---------- tiskárny ----------
async function printers() {
  const rows = await api('/api/admin/printers');
  const st = { active: '<span class="badge ok">aktivní</span>', draft: '<span class="badge warn">nezveřejněno</span>', suspended: '<span class="badge err">pozastaveno</span>' };
  C().innerHTML = `<h2>Tiskárny</h2><div class="tbl-wrap"><table class="tbl"><tr><th>#</th><th>Tiskárna</th><th>IČO</th><th>Stav</th><th>Přihlášení</th><th>Provozoven</th><th>Objednávek</th><th class="right">Obrat</th><th>Provize</th></tr>
    ${rows.map(p => `<tr class="click" data-id="${p.id}"><td>${p.id}</td><td><strong>${esc(p.brand || p.name)}</strong><br><span class="small muted">${esc(p.name)}</span></td>
      <td>${esc(p.ico || '–')}${p.ico ? (p.ares_verified ? ' <span class="badge ok">ARES</span>' : ' <span class="badge warn">neověřeno</span>') : ''}</td><td>${st[p.status] || esc(p.status)}</td>
      <td class="small">${esc(p.login_email || '')}</td><td>${p.locations_count}</td><td>${p.orders_count}</td><td class="right">${money(p.gmv)}</td>
      <td>${p.commission_pct != null ? `<strong>${num(p.commission_pct)} %</strong>` : '<span class="muted">výchozí</span>'}</td></tr>`).join('')}</table></div>`;
  $$('tr[data-id]').forEach(tr => tr.onclick = () => printerDetail(+tr.dataset.id));
}

async function printerDetail(id) {
  const p = await api('/api/admin/printers/' + id);
  const f = (k, label, attrs = '') => `<div class="field"><label>${label}</label><input id="p_${k}" value="${esc(p[k] ?? '')}" ${attrs}></div>`;
  const d = openDialog(p.brand || p.name, `<form id="pf">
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
  <h3 style="margin-top:20px">Uživatelé</h3><div class="small">${p.users.map(u => `${esc(u.email)} – ${u.active ? 'aktivní' : 'neaktivní'} – poslední přihlášení ${dt(u.last_login_at)}`).join('<br>')}</div>
  <h3 style="margin-top:16px">Provozovny</h3><div class="small">${p.locations.map(l => `${esc(l.name)}: ${esc(l.street)}, ${esc(l.city)} ${l.active ? '' : '(neaktivní)'} [${l.lat ?? '?'}, ${l.lng ?? '?'}]`).join('<br>') || '–'}</div>
  <h3 style="margin-top:16px">Ceník</h3><div class="small">${p.prices.map(x => `${x.paper_size} ${x.paper_weight} g ${META.colors[x.color]} ${META.sides[x.sides]}: ${money(x.price)}`).join(' · ') || '–'}<br>
    ${p.bindings.map(b => `${META.bindings[b.type]}: ${money(b.price)}`).join(' · ')}</div>
  <h3 style="margin-top:16px">Faktury provizí</h3><div class="small">${p.invoices.map(i => `${esc(i.number)} (${esc(i.period)}): ${money(i.commission_amount)} – ${esc(i.status)}`).join('<br>') || '–'}</div>`, { wide: true });
  $('#pf', d).onsubmit = async e => {
    e.preventDefault();
    const body = { status: $('#p_status', d).value, commission_pct: $('#p_commission_pct', d).value };
    for (const k of ['name', 'brand', 'legal_address', 'dic', 'email', 'phone', 'web', 'bank_account', 'description']) body[k] = $('#p_' + k, d).value;
    try { await api('/api/admin/printers/' + id, { method: 'PUT', body }); toast('Uloženo.'); d.close(); printers(); } catch (err) { fail(err); }
  };
  $('#resetPw', d).onclick = async () => {
    if (!confirm('Vygenerovat nové heslo a zaslat jej tiskárně e-mailem?')) return;
    try { const r = await api(`/api/admin/printers/${id}/reset-password`, { method: 'POST', body: {} }); toast('Nové heslo zasláno na ' + r.email + ' (viz Odeslané e-maily).'); } catch (e) { fail(e); }
  };
}

// ---------- zákazníci ----------
async function customers() {
  C().innerHTML = `<div class="row"><h2 style="margin:0">Zákazníci</h2><div class="spacer"></div><input id="q" placeholder="Hledat e-mail, telefon, jméno" style="max-width:300px"></div><div id="list" style="margin-top:14px"></div>`;
  const load = async () => {
    const my = ++load.seq;
    const rows = await api('/api/admin/customers?q=' + encodeURIComponent($('#q').value));
    if (my !== load.seq) return;
    $('#list').innerHTML = `<div class="tbl-wrap"><table class="tbl"><tr><th>#</th><th>E-mail</th><th>Telefon</th><th>Jméno</th><th>Objednávek</th><th class="right">Utraceno</th><th>Poslední objednávka</th></tr>
      ${rows.map(c => `<tr class="click" data-id="${c.id}"><td>${c.id}</td><td>${esc(c.email)}</td><td>${esc(c.phone || '')}</td><td>${esc(c.name || '')}</td><td>${c.orders_count}</td><td class="right">${money(c.spent)}</td><td class="small">${dt(c.last_order_at)}</td></tr>`).join('')}</table></div>`;
    $$('tr[data-id]').forEach(tr => tr.onclick = () => customerDetail(+tr.dataset.id));
  };
  load.seq = 0;
  $('#q').oninput = () => load().catch(fail);
  await load();
}
async function customerDetail(id) {
  const c = await api('/api/admin/customers/' + id);
  const d = openDialog('Zákazník ' + c.email, `<form id="cf"><div class="grid two">
    <div class="field"><label>E-mail</label><input id="c_email" value="${esc(c.email)}"></div>
    <div class="field"><label>Telefon</label><input id="c_phone" value="${esc(c.phone || '')}"></div>
    <div class="field"><label>Jméno</label><input id="c_name" value="${esc(c.name || '')}"></div>
    <div class="field"><label>Interní poznámka</label><input id="c_note" value="${esc(c.note || '')}"></div></div>
    <button class="btn primary">Uložit</button></form>
    <h3 style="margin-top:16px">Objednávky</h3>${c.orders.map(o => `<div class="small"><a href="#" data-code="${o.code}">${esc(o.code)}</a> – ${dt(o.created_at)} – ${esc(o.status_label)} – ${money(o.total)}</div>`).join('') || '–'}`);
  $('#cf', d).onsubmit = async e => {
    e.preventDefault();
    try { await api('/api/admin/customers/' + id, { method: 'PUT', body: { email: $('#c_email', d).value, phone: $('#c_phone', d).value, name: $('#c_name', d).value, note: $('#c_note', d).value } }); toast('Uloženo.'); d.close(); customers(); } catch (err) { fail(err); }
  };
  $$('[data-code]', d).forEach(a => a.onclick = e => { e.preventDefault(); orderDetail(a.dataset.code); });
}

// ---------- provize ----------
async function commissions(period) {
  period = period || ($('#period') && $('#period').value) || new Date().toISOString().slice(0, 7);
  const [r, inv] = await Promise.all([api('/api/admin/commissions?period=' + period), api('/api/admin/invoices')]);
  const cur = new Date().toISOString().slice(0, 7);
  C().innerHTML = `<div class="row"><h2 style="margin:0">Provize a fakturace</h2><div class="spacer"></div>
      <label style="margin:0">Období</label><input type="month" id="period" value="${r.period}" style="width:auto">
      <button class="btn small" id="prev">Minulý měsíc</button></div>
    <p class="muted small">Provize se počítá z objednávek zaplacených v daném měsíci (u zrušených a vrácených se neúčtuje). Sazba se fixuje v okamžiku objednávky.</p>
    ${r.period >= cur ? '<div class="alert warn small">Období ještě neskončilo – faktura by nezahrnula pozdější objednávky. V demu ji lze přesto vystavit.</div>' : ''}
    <div class="tbl-wrap"><table class="tbl"><tr><th>Tiskárna</th><th>IČO</th><th>Objednávek</th><th class="right">Obrat</th><th class="right">Provize</th><th>Faktura</th><th></th></tr>
      ${r.rows.map(x => `<tr><td>${esc(x.printer_name)}</td><td>${esc(x.ico || '–')}</td><td>${x.orders_count}</td><td class="right">${money(x.base_amount)}</td><td class="right"><strong>${money(x.commission_amount)}</strong></td>
        <td>${x.invoice_number ? `${esc(x.invoice_number)} <span class="badge ${x.invoice_status === 'paid' ? 'ok' : 'warn'}">${x.invoice_status === 'paid' ? 'uhrazeno' : 'k úhradě'}</span>` : ''}</td>
        <td>${!x.invoice_id && x.uninvoiced ? `<button class="btn small primary" data-inv="${x.printer_id}">Vystavit fakturu</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">Žádné zaplacené objednávky v období.</td></tr>'}
      <tr><th colspan="3">Celkem</th><th class="right">${money(r.rows.reduce((s, x) => s + x.base_amount, 0))}</th><th class="right">${money(r.rows.reduce((s, x) => s + x.commission_amount, 0))}</th><th colspan="2"></th></tr>
    </table></div>
    <h3 style="margin-top:24px">Vystavené faktury</h3>
    <div class="tbl-wrap"><table class="tbl"><tr><th>Číslo</th><th>Tiskárna</th><th>Období</th><th>Obj.</th><th class="right">Obrat</th><th class="right">Provize</th><th>Vystaveno</th><th>Splatnost</th><th>Stav</th><th></th></tr>
      ${inv.map(i => `<tr><td><a href="#" data-show="${i.id}">${esc(i.number)}</a></td><td>${esc(i.printer_name)}</td><td>${esc(i.period)}</td><td>${i.orders_count}</td><td class="right">${money(i.base_amount)}</td><td class="right">${money(i.commission_amount)}</td>
        <td class="small">${dt(i.issued_at)}</td><td class="small">${esc(i.due_at || '')}</td><td><span class="badge ${i.status === 'paid' ? 'ok' : i.status === 'cancelled' ? '' : 'warn'}">${i.status === 'paid' ? 'uhrazeno' : i.status === 'cancelled' ? 'stornováno' : 'k úhradě'}</span></td>
        <td>${i.status === 'issued' ? `<button class="btn small" data-paid="${i.id}">Uhrazeno</button> <button class="btn small danger" data-storno="${i.id}">Storno</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">Žádné faktury.</td></tr>'}
    </table></div>`;
  $('#period').onchange = () => commissions($('#period').value).catch(fail);
  $('#prev').onclick = () => commissions(prevMonth()).catch(fail);
  $$('[data-inv]').forEach(b => b.onclick = async () => {
    if (!confirm('Vystavit fakturu za provizi a odeslat ji tiskárně e-mailem?')) return;
    try { await api('/api/admin/invoices', { method: 'POST', body: { printer_id: +b.dataset.inv, period: r.period, force: true } }); toast('Faktura vystavena.'); commissions(r.period); } catch (e) { fail(e); }
  });
  const setInv = (id, status) => api('/api/admin/invoices/' + id, { method: 'PUT', body: { status } }).then(() => commissions(r.period)).catch(fail);
  $$('[data-paid]').forEach(b => b.onclick = () => setInv(b.dataset.paid, 'paid'));
  $$('[data-storno]').forEach(b => b.onclick = () => { if (confirm('Stornovat fakturu? Objednávky se vrátí mezi nevyfakturované.')) setInv(b.dataset.storno, 'cancelled'); });
  $$('[data-show]').forEach(a => a.onclick = async e => { e.preventDefault(); showInvoice(a.dataset.show); });
}
async function showInvoice(id) {
  const i = await api('/api/admin/invoices/' + id);
  openDialog('Faktura ' + i.number, `
    <div class="alert info small">Podklad pro fakturu (demo). V produkci se generuje PDF daňový doklad dle zákona č. 235/2004 Sb., o dani z přidané hodnoty, nebo se předává do účetního systému.</div>
    <div class="grid two"><div><strong>Dodavatel:</strong><br>Provozovatel CMYK.cz<br>[obchodní firma, sídlo, IČO, DIČ]</div>
    <div><strong>Odběratel:</strong><br>${esc(i.legal_name)}<br>${esc(i.legal_address || '')}<br>IČO: ${esc(i.ico || '–')}${i.dic ? '<br>DIČ: ' + esc(i.dic) : ''}</div></div>
    <p>Předmět: provize za zprostředkování objednávek tisku v období <strong>${esc(i.period)}</strong><br>Vystaveno: ${dt(i.issued_at)} · Splatnost: ${esc(i.due_at || '')}</p>
    <div class="tbl-wrap"><table class="tbl"><tr><th>Objednávka</th><th>Zaplaceno</th><th class="right">Cena</th><th class="right">Sazba</th><th class="right">Provize</th></tr>
    ${i.orders.map(o => `<tr><td>${esc(o.code)}</td><td class="small">${dt(o.paid_at)}</td><td class="right">${money(o.total)}</td><td class="right">${num(o.commission_pct)} %</td><td class="right">${money(o.commission_amount)}</td></tr>`).join('')}
    <tr><th colspan="2">Celkem</th><th class="right">${money(i.base_amount)}</th><th></th><th class="right">${money(i.commission_amount)}</th></tr></table></div>`);
}

// ---------- uživatelé ----------
async function users() {
  const rows = await api('/api/admin/users');
  C().innerHTML = `<h2>Uživatelé</h2><div class="tbl-wrap"><table class="tbl"><tr><th>#</th><th>E-mail</th><th>Jméno</th><th>Role</th><th>Tiskárna</th><th>Poslední přihlášení</th><th>Stav</th><th></th></tr>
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
    try { await api('/api/admin/users/' + b.dataset.toggle, { method: 'PUT', body: { active: b.dataset.active !== '1' } }); users(); } catch (e) { fail(e); }
  });
  $('#uf').onsubmit = async e => {
    e.preventDefault();
    try { await api('/api/admin/users', { method: 'POST', body: { email: $('#u_email').value, name: $('#u_name').value, password: $('#u_pw').value } }); toast('Administrátor vytvořen.'); users(); } catch (err) { fail(err); }
  };
}

// ---------- nastavení ----------
async function settings() {
  const s = await api('/api/admin/settings');
  C().innerHTML = `<form class="card" id="sf"><h2>Nastavení</h2>
    <div class="grid two">
      <div class="field"><label>Výchozí provize z objednávky (%)</label><input id="s_pct" type="number" step="0.1" min="0" max="100" value="${esc(s.commission_pct)}">
        <div class="muted small">Platí pro nové objednávky tiskáren bez individuální sazby. Již vytvořené objednávky se nemění.</div></div>
      <div class="field"><label>Splatnost faktur za provizi (dní)</label><input id="s_due" type="number" min="1" max="90" value="${esc(s.invoice_due_days)}"></div>
    </div><button class="btn primary">Uložit</button></form>`;
  $('#sf').onsubmit = async e => {
    e.preventDefault();
    try { await api('/api/admin/settings', { method: 'PUT', body: { commission_pct: $('#s_pct').value, invoice_due_days: $('#s_due').value } }); toast('Nastavení uloženo.'); } catch (err) { fail(err); }
  };
}

// ---------- audit ----------
async function audit() {
  C().innerHTML = `<div class="row"><h2 style="margin:0">Auditní log</h2><div class="spacer"></div><input id="q" placeholder="Filtrovat (akce, kód, uživatel…)" style="max-width:320px"></div>
    <p class="muted small">Neměnný záznam všech změnových akcí: kdo (role, účet), kdy, co, nad jakým objektem a z jaké IP adresy.</p><div id="list"></div>`;
  const load = async () => {
    const my = ++load.seq;
    const rows = await api('/api/admin/audit?q=' + encodeURIComponent($('#q').value));
    if (my !== load.seq) return;
    $('#list').innerHTML = `<div class="tbl-wrap"><table class="tbl"><tr><th>Čas</th><th>Aktér</th><th>Akce</th><th>Objekt</th><th>Detail</th><th>IP</th></tr>
      ${rows.map(a => `<tr><td class="small" style="white-space:nowrap">${dt(a.ts)}</td><td class="small"><span class="badge">${esc(a.actor_type)}</span> ${esc(a.actor_label || '')}</td>
        <td><strong>${esc(a.action)}</strong></td><td class="small">${esc(a.entity || '')} ${esc(a.entity_id || '')}</td><td class="small" style="max-width:380px;word-break:break-all">${fmtDetails(a.details)}</td><td class="small">${esc(a.ip || '')}</td></tr>`).join('')}</table></div>`;
  };
  load.seq = 0;
  $('#q').oninput = () => load().catch(fail);
  await load();
}

// ---------- e-maily ----------
async function outbox() {
  const rows = await api('/api/admin/outbox');
  C().innerHTML = `<h2>Odeslané e-maily</h2><p class="muted small">V demo verzi se e-maily neodesílají, ale ukládají sem. V produkci se napojí SMTP / transakční e-mailová služba.</p>
    ${rows.map(e => `<div class="card" style="padding:12px 16px"><details><summary><strong>${esc(e.subject)}</strong> → ${esc(e.to_email)} <span class="muted small">${dt(e.created_at)}</span></summary><pre class="mail">${esc(e.body)}</pre></details></div>`).join('') || '<p class="muted">Žádné e-maily.</p>'}`;
}

(async () => {
  const me = await renderChrome();
  if (!me.user || me.user.role !== 'admin') { location.href = '/prihlaseni.html'; return; }
  META = await api('/api/meta');
  showTab(Object.hasOwn(tabs, location.hash.slice(1)) ? location.hash.slice(1) : 'dashboard');
})().catch(fail);
