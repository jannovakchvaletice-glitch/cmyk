'use strict';
// Administrace tiskárny
let META, PROFILE, TAB = 'orders', ORDER_SCOPE = 'active';

const tabs = { orders: renderOrders, profile: renderProfile, locations: renderLocations, prices: renderPrices, billing: renderBilling };
function showTab(t) {
  TAB = t;
  $$('#nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
  tabs[t]().catch(fail);
}
$$('#nav button').forEach(b => b.onclick = () => showTab(b.dataset.tab));

async function refreshBanner() {
  PROFILE = await api('/api/printer/profile');
  const st = PROFILE.status;
  let html;
  if (st === 'active') html = `<div class="alert ok row"><div><strong>${esc(PROFILE.brand || PROFILE.name)}</strong> je zveřejněna v katalogu a na mapě a přijímá objednávky.</div><div class="spacer"></div><button class="btn small" id="unpub">Skrýt z katalogu</button></div>`;
  else if (st === 'suspended') html = `<div class="alert err">Profil byl pozastaven provozovatelem. Kontaktujte podporu CMYK.cz.</div>`;
  else html = `<div class="alert warn row"><div><strong>Profil není zveřejněn.</strong> ${PROFILE.missing.length ? 'Pro zveřejnění doplňte: ' + PROFILE.missing.map(esc).join(', ') + '.' : 'Vše je připraveno – můžete profil zveřejnit.'}</div><div class="spacer"></div>
    <button class="btn primary small" id="pub" ${PROFILE.missing.length ? 'disabled' : ''}>Zveřejnit profil</button></div>`;
  if (!PROFILE.ares_verified && PROFILE.ico) html += `<div class="alert info small">IČO ${esc(PROFILE.ico)} zatím nebylo ověřeno v ARES (registr byl při registraci nedostupný). Ověření provede provozovatel.</div>`;
  $('#banner').innerHTML = html;
  const pub = $('#pub'); if (pub) pub.onclick = async () => { try { await api('/api/printer/publish', { method: 'POST', body: {} }); toast('Profil zveřejněn.'); refreshBanner(); } catch (e) { fail(e); } };
  const un = $('#unpub'); if (un) un.onclick = async () => { if (!confirm('Skrýt tiskárnu z katalogu? Nové objednávky nebudou přicházet.')) return; await api('/api/printer/unpublish', { method: 'POST', body: {} }); refreshBanner(); };
}

// ---------- objednávky ----------
async function renderOrders() {
  const [stats, list] = await Promise.all([api('/api/printer/stats'), api('/api/printer/orders?scope=' + ORDER_SCOPE)]);
  $('#newCount').textContent = stats.new_orders; $('#newCount').classList.toggle('hidden', !stats.new_orders);
  $('#content').innerHTML = `
    <div class="grid four">
      <div class="card stat"><div class="v">${stats.new_orders}</div><div class="l">nové k přijetí</div></div>
      <div class="card stat"><div class="v">${stats.in_progress}</div><div class="l">rozpracované</div></div>
      <div class="card stat"><div class="v">${stats.ready}</div><div class="l">čeká na vyzvednutí</div></div>
      <div class="card stat"><div class="v">${money(stats.month_revenue)}</div><div class="l">obrat tento měsíc · provize ${money(stats.month_commission)}</div></div>
    </div>
    <div class="tabs" style="margin-top:20px">
      ${[['active', 'Aktivní'], ['pending', 'Čeká na platbu'], ['history', 'Vyřízené'], ['all', 'Vše']].map(([k, l]) => `<button data-scope="${k}" class="${ORDER_SCOPE === k ? 'active' : ''}">${l}</button>`).join('')}
      <div class="spacer"></div><button class="btn small" id="reload">↻ Obnovit</button>
    </div>
    ${list.length ? `<div class="tbl-wrap"><table class="tbl"><tr><th>Kód</th><th>Stav</th><th>Zakázka</th><th>Provozovna</th><th>Termín</th><th class="right">Cena</th></tr>
      ${list.map(o => `<tr class="click" data-code="${o.code}">
        <td><strong>${esc(o.code)}</strong>${o.express ? ' <span class="badge err">EXPRES</span>' : ''}${o.unread ? ` <span class="badge mag">✉ ${o.unread}</span>` : ''}</td>
        <td>${statusBadge(o.status, o.status_label)}</td><td class="small">${esc(o.summary)}</td><td class="small">${esc(o.location_name || '')}</td>
        <td class="small">${o.due_at ? dShort(o.due_at) : '–'}</td><td class="right">${money(o.total)}</td></tr>`).join('')}
      </table></div>` : '<div class="card muted">Žádné objednávky v tomto přehledu.</div>'}`;
  $$('[data-scope]').forEach(b => b.onclick = () => { ORDER_SCOPE = b.dataset.scope; renderOrders().catch(fail); });
  $('#reload').onclick = () => renderOrders().catch(fail);
  $$('tr[data-code]').forEach(tr => tr.onclick = () => openOrder(tr.dataset.code));
}

const ACTIONS = {
  pending_payment: [['confirm_payment', 'Potvrdit přijetí platby (QR)', 'btn']],
  paid: [['accept', 'Potvrdit přijetí objednávky', 'btn primary']],
  accepted: [['done', 'Hotovo – vytištěno', 'btn cyan'], ['ready', 'Hotovo a připraveno k vyzvednutí', 'btn primary']],
  done: [['ready', 'Označit k vyzvednutí (odešle e-mail)', 'btn primary']],
  ready: [['picked_up', 'Vydáno zákazníkovi', 'btn dark']],
};
async function openOrder(code) {
  const o = await api('/api/printer/orders/' + code);
  const acts = (ACTIONS[o.status] || []).filter(([a]) => a !== 'confirm_payment' || o.payment_method === 'qr').map(([a, l, c]) => `<button class="${c}" data-act="${a}">${l}</button>`).join('');
  const canCancel = ['pending_payment', 'paid', 'accepted'].includes(o.status);
  const d = openDialog('Objednávka ' + o.code, `
    <div class="row">${statusBadge(o.status, o.status_label)}${o.express ? '<span class="badge err">EXPRES</span>' : ''}<span class="muted small">vytvořeno ${dt(o.created_at)}</span>
      <div class="spacer"></div>${acts}${canCancel ? '<button class="btn danger" data-act="cancel">Zrušit…</button>' : ''}</div>
    ${o.status === 'pending_payment' ? `<div class="alert warn small" style="margin-top:12px">Objednávka zatím není zaplacena (${o.payment_method === 'qr' ? 'QR převod, VS ' + esc(o.variable_symbol) : 'karta'}). Netiskněte před připsáním platby.</div>` : ''}
    <div class="grid two" style="margin-top:14px">
      <div>
        <h3>Zadání</h3>
        <p>${esc(o.summary)}<br>Listů celkem: <strong>${o.sheets}</strong></p>
        <p><strong>Soubory k tisku:</strong><br>${o.files.map(f => `📄 <a href="/api/printer/orders/${o.code}/files/${f.id}" target="_blank">${esc(f.original_name)}</a> (${f.pages} str.)`).join('<br>')}</p>
        ${o.customer_note ? `<div class="alert info small"><strong>Poznámka zákazníka:</strong> ${esc(o.customer_note)}</div>` : ''}
        <dl class="kv small"><dt>Zákazník</dt><dd>${esc(o.contact_name || '–')}</dd><dt>E-mail</dt><dd><a href="mailto:${esc(o.contact_email)}">${esc(o.contact_email)}</a></dd>
          <dt>Telefon</dt><dd><a href="tel:${esc(o.contact_phone)}">${esc(o.contact_phone)}</a></dd><dt>Vyzvednutí</dt><dd>${esc(o.location ? o.location.name : '')}</dd>
          <dt>Termín</dt><dd>${o.due_at ? dShort(o.due_at) : '–'}</dd><dt>Cena celkem</dt><dd><strong>${money(o.total)}</strong> (${o.payment_status === 'paid' ? 'zaplaceno' : o.payment_status === 'refunded' ? 'k vrácení' : 'nezaplaceno'})</dd>
          <dt>Provize CMYK.cz</dt><dd>${money(o.commission_amount)} (${num(o.commission_pct)} %)</dd></dl>
      </div>
      <div>
        <h3>Dotaz na zákazníka</h3>
        <div class="messages" id="msgs">${o.messages.map(m => `<div class="msg ${m.sender === 'printer' ? 'mine' : ''}"><div class="meta">${m.sender === 'printer' ? 'Vy' : m.sender === 'admin' ? 'CMYK.cz' : 'Zákazník'} · ${dt(m.created_at)}</div>${esc(m.body)}</div>`).join('') || '<p class="muted small">Žádné zprávy.</p>'}</div>
        <textarea id="msgBody" rows="2" placeholder="Např.: Soubor obsahuje prázdné strany, mají se tisknout?" style="margin-top:8px"></textarea>
        <button class="btn small" id="sendMsg" style="margin-top:6px">Odeslat dotaz (zákazník dostane e-mail)</button>
        <h3 style="margin-top:18px">Historie</h3>
        <div class="small">${o.history.map(h => `<div>${dt(h.ts)} – ${esc(h.action)} <span class="muted">${esc(h.actor_label || h.actor_type)}</span>${h.details ? ` <span class="muted">${esc(h.details)}</span>` : ''}</div>`).join('')}</div>
      </div>
    </div>`, { wide: true });
  $$('[data-act]', d).forEach(b => b.onclick = async () => {
    const action = b.dataset.act;
    let reason;
    if (action === 'cancel') { reason = prompt('Důvod zrušení (bude zaslán zákazníkovi). Zaplacená částka musí být vrácena.'); if (!reason) return; }
    if (action === 'confirm_payment' && !confirm(`Potvrzujete, že na účet přišla platba ${money(o.total)} s VS ${o.variable_symbol}?`)) return;
    try { await api(`/api/printer/orders/${o.code}/action`, { method: 'POST', body: { action, reason } }); toast('Uloženo.'); await openOrder(o.code); renderOrders(); } catch (e) { fail(e); }
  });
  $('#sendMsg', d).onclick = async () => {
    try { await api(`/api/printer/orders/${o.code}/messages`, { method: 'POST', body: { body: $('#msgBody', d).value } }); toast('Dotaz odeslán zákazníkovi.'); openOrder(o.code); } catch (e) { fail(e); }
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
    <div class="field"><label for="description">Popis pro zákazníky</label><textarea id="description" rows="3">${esc(p.description || '')}</textarea></div>
    <h3>Bankovní účet pro příjem plateb</h3>
    <div class="grid two">${f('bank_account', 'Číslo účtu (123456789/0800 nebo IBAN) *', p.bank_account)}<div class="field"><label>IBAN (vypočteno)</label><input value="${esc(p.iban || '')}" readonly></div></div>
    <p class="muted small">Platby zákazníků (karta i QR) jsou připisovány přímo na tento účet. Provozovatel Vám měsíčně fakturuje provizi.</p>
    <button class="btn primary">Uložit profil</button>
  </form>
  <form class="card" id="pwf"><h3>Změna hesla</h3><div class="grid three">
    <div class="field"><label>Současné heslo</label><input type="password" id="old_password" autocomplete="current-password"></div>
    <div class="field"><label>Nové heslo</label><input type="password" id="new_password" autocomplete="new-password"></div>
    <div class="field"><label>&nbsp;</label><button class="btn">Změnit heslo</button></div></div></form>`;
  $('#pf').onsubmit = async e => {
    e.preventDefault();
    const body = {}; for (const k of ['brand', 'email', 'phone', 'web', 'description', 'bank_account']) body[k] = $('#' + k).value;
    if (!p.ares_verified) body.name = $('#name').value;
    try { const r = await api('/api/printer/profile', { method: 'PUT', body }); toast(r.notice || 'Profil uložen.', !!r.notice); refreshBanner(); renderProfile(); } catch (err) { fail(err); }
  };
  $('#pwf').onsubmit = async e => {
    e.preventDefault();
    try { await api('/api/auth/change-password', { method: 'POST', body: { old_password: $('#old_password').value, new_password: $('#new_password').value } }); toast('Heslo změněno.'); e.target.reset(); } catch (err) { fail(err); }
  };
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
async function renderPrices() {
  const [pr, p] = await Promise.all([api('/api/printer/prices'), api('/api/printer/profile')]);
  const rows = {};
  for (const it of pr.items) (rows[it.paper_size + '|' + it.paper_weight] ||= {})[it.color + '_' + it.sides] = it.price;
  if (!Object.keys(rows).length) rows['A4|80'] = {};
  const ring = (pr.bindings.find(b => b.type === 'ring') || {}).price;
  const COLS = [['bw_simplex', 'ČB jednostranně'], ['bw_duplex', 'ČB oboustranně'], ['color_simplex', 'Barva jednostranně'], ['color_duplex', 'Barva oboustranně']];
  const rowHtml = (key, vals = {}) => { const [s, w] = key.split('|'); return `<tr data-row="${key}"><td><strong>${s}</strong> ${w} g/m²</td>
    ${COLS.map(([c]) => `<td><input data-col="${c}" value="${vals[c] != null ? String(vals[c]).replace('.', ',') : ''}" placeholder="–" inputmode="decimal"></td>`).join('')}
    <td><button type="button" class="btn small danger" data-rmrow>✕</button></td></tr>`; };
  $('#content').innerHTML = `<form id="prf">
    <div class="card">
      <h2>Ceník tisku</h2>
      <p class="muted small">Cena v Kč <strong>za list (arch)</strong> včetně DPH. Oboustranný list = 2 strany. Prázdné pole = službu nenabízíte. Každý řádek je kombinace formátu a gramáže.</p>
      <div class="tbl-wrap"><table class="tbl price-grid"><thead><tr><th>Papír</th>${COLS.map(([, l]) => `<th>${l}</th>`).join('')}<th></th></tr></thead>
        <tbody id="rows">${Object.entries(rows).map(([k, v]) => rowHtml(k, v)).join('')}</tbody></table></div>
      <div class="row" style="margin-top:10px"><select id="newSize" style="width:auto">${META.paper_sizes.map(s => `<option>${s}</option>`).join('')}</select>
        <select id="newWeight" style="width:auto">${META.paper_weights.map(w => `<option value="${w}">${w} g/m²</option>`).join('')}</select>
        <button type="button" class="btn small" id="addRow">+ Přidat papír</button></div>
    </div>
    <div class="card">
      <h2>Vazba a doplňkové služby</h2>
      <div class="grid three">
        <div class="field"><label>Kroužková vazba (Kč / ks)</label><input id="ring" value="${ring != null ? String(ring).replace('.', ',') : ''}" placeholder="nenabízím" inputmode="decimal"></div>
        <div class="field"><label>Minimální cena objednávky (Kč)</label><input id="min_order" type="number" min="0" step="1" value="${p.min_order}"></div>
        <div class="field"><label>Běžná doba vyhotovení (hodin)</label><input id="standard_hours" type="number" min="1" max="240" value="${p.standard_hours}"></div>
      </div>
      <div class="grid three">
        <div class="field"><label><input type="checkbox" id="express_enabled" ${p.express_enabled ? 'checked' : ''}> Nabízím expres</label></div>
        <div class="field"><label>Expres – doba vyhotovení (hodin)</label><input id="express_hours" type="number" min="1" max="48" value="${p.express_hours}"></div>
        <div class="field"><label>Expres – příplatek (%)</label><input id="express_surcharge_pct" type="number" min="0" max="500" value="${p.express_surcharge_pct}"></div>
      </div>
      <p class="muted small">Pokud vyhotovení připadne mimo otevírací dobu provozovny, zákazníkovi se zobrazí nejbližší otevření.</p>
    </div>
    <button class="btn primary big">Uložit ceník</button></form>`;
  const bindRm = () => $$('[data-rmrow]').forEach(b => b.onclick = () => b.closest('tr').remove());
  bindRm();
  $('#addRow').onclick = () => {
    const key = $('#newSize').value + '|' + $('#newWeight').value;
    if ($(`tr[data-row="${key}"]`)) return toast('Tento papír už v ceníku je.', true);
    $('#rows').insertAdjacentHTML('beforeend', rowHtml(key)); bindRm();
  };
  $('#prf').onsubmit = async e => {
    e.preventDefault();
    const items = [];
    $$('#rows tr').forEach(tr => { const [paper_size, w] = tr.dataset.row.split('|');
      $$('[data-col]', tr).forEach(i => { if (i.value.trim()) { const [color, sides] = i.dataset.col.split('_'); items.push({ paper_size, paper_weight: +w, color, sides, price: i.value.trim() }); } }); });
    const ringV = $('#ring').value.trim();
    try {
      const r = await api('/api/printer/prices', { method: 'PUT', body: { items, bindings: ringV ? [{ type: 'ring', price: ringV }] : [] } });
      if (r.notice) toast(r.notice, true);
      await api('/api/printer/profile', { method: 'PUT', body: { min_order: $('#min_order').value, standard_hours: $('#standard_hours').value,
        express_enabled: $('#express_enabled').checked, express_hours: $('#express_hours').value, express_surcharge_pct: $('#express_surcharge_pct').value } });
      toast('Ceník uložen.'); refreshBanner(); renderPrices();
    } catch (err) { fail(err); }
  };
}

// ---------- vyúčtování ----------
async function renderBilling() {
  const [inv, stats] = await Promise.all([api('/api/printer/invoices'), api('/api/printer/stats')]);
  $('#content').innerHTML = `<div class="card"><h2>Vyúčtování provizí</h2>
    <p>Provize z objednávek zaplacených v tomto měsíci: <strong>${money(stats.month_commission)}</strong> (z obratu ${money(stats.month_revenue)}). Fakturováno bude po skončení měsíce.</p>
    ${inv.length ? `<div class="tbl-wrap"><table class="tbl"><tr><th>Faktura</th><th>Období</th><th>Objednávek</th><th class="right">Obrat</th><th class="right">Provize</th><th>Splatnost</th><th>Stav</th></tr>
    ${inv.map(i => `<tr><td>${esc(i.number)}</td><td>${esc(i.period)}</td><td>${i.orders_count}</td><td class="right">${money(i.base_amount)}</td><td class="right"><strong>${money(i.commission_amount)}</strong></td><td>${esc(i.due_at || '')}</td>
      <td>${i.status === 'paid' ? '<span class="badge ok">uhrazeno</span>' : i.status === 'cancelled' ? '<span class="badge">stornováno</span>' : '<span class="badge warn">k úhradě</span>'}</td></tr>`).join('')}</table></div>` : '<p class="muted">Zatím žádné faktury.</p>'}</div>`;
}

(async () => {
  const me = await renderChrome();
  if (!me.user || me.user.role !== 'printer') { location.href = '/prihlaseni.html'; return; }
  META = await api('/api/meta');
  await refreshBanner();
  if (new URLSearchParams(location.search).get('vitejte')) {
    $('#banner').insertAdjacentHTML('afterbegin', '<div class="alert ok"><strong>Vítejte!</strong> Účet byl vytvořen. Postupně vyplňte <em>Profil firmy</em> (bankovní účet), <em>Provozovny</em> a <em>Ceník</em> a poté profil zveřejněte.</div>');
    showTab('profile');
  } else showTab('orders');
  setInterval(() => { if (TAB === 'orders' && !document.hidden && !($('#dlg') && $('#dlg').open)) renderOrders().catch(() => {}); }, 30000);
})().catch(fail);
