// Zákaznický účet CMYK.cz: přihlášení odkazem, profil, historie objednávek, kredit, doporučení, oblíbené tiskárny
'use strict';

const UCET = { meta: null, studentNote: false, verifyError: null };

const CREDIT_TYPES = {
  loyalty: 'Věrnostní kredit', referral: 'Odměna za doporučení', welcome: 'Uvítací sleva', used: 'Čerpání kreditu',
  returned: 'Vrácení kreditu', admin: 'Úprava provozovatelem',
};

function ucetDate(s) { const d = parseTs(s); return d ? d.toLocaleDateString('cs-CZ', { timeZone: 'Europe/Prague' }) : '–'; }

// ---------- přihlášení ----------
function renderLogin() {
  $('#app').innerHTML = `
    <div class="card login-card">
      <h1>Můj účet</h1>
      ${UCET.verifyError ? `<div class="alert err">${esc(UCET.verifyError)}</div>` : ''}
      <p class="muted">Přihlášení bez hesla: zadejte e-mail, na který Vám pošleme odkaz pro přihlášení (platí 30 minut). V účtu najdete historii objednávek, věrnostní kredit, odkaz pro doporučení a oblíbené tiskárny.</p>
      <form id="loginForm" novalidate>
        <div class="field"><label for="loginEmail">E-mail</label>
          <input type="email" id="loginEmail" name="email" autocomplete="email" required placeholder="např. jana.novakova@email.cz"></div>
        <button class="btn primary" type="submit" id="loginBtn">Poslat odkaz pro přihlášení</button>
      </form>
      <div id="loginResult" style="margin-top:16px"></div>
      <p class="small muted" style="margin-top:16px">Účet vzniká automaticky při první objednávce nebo prvním přihlášení. Jste tiskárna? <a href="/prihlaseni.html">Přihlášení pro tiskárny</a>.</p>
    </div>`;
  $('#loginForm').onsubmit = async ev => {
    ev.preventDefault();
    const email = $('#loginEmail').value.trim();
    if (!email) { $('#loginEmail').focus(); return toast('Zadejte e-mail.', true); }
    const btn = $('#loginBtn'); btn.disabled = true;
    try {
      const r = await api('/api/customer/login', { method: 'POST', body: { email } });
      $('#loginResult').innerHTML = `<div class="alert ok">Odkaz pro přihlášení jsme poslali na <strong>${esc(email)}</strong>. Platí 30 minut.</div>
        ${r.demo_link ? `<div class="alert warn"><strong>DEMO: e-mail se neodesílá, přihlaste se tímto odkazem:</strong><br>
          <a href="${esc(r.demo_link)}" id="demoLink">Přihlásit se jako ${esc(email)}</a></div>` : ''}`;
    } catch (e) { fail(e); } finally { btn.disabled = false; }
  };
}

// ---------- účet ----------
async function renderAccount() {
  const c = window.CUSTOMER;
  $('#app').innerHTML = `
    <div class="acc-head"><h1>Můj účet</h1>
      ${c.student_verified ? '<span class="badge cyan" title="Ověřeno podle školního e-mailu">Studentský účet</span>' : ''}
      <div class="spacer"></div><span class="muted small">${esc(c.email)}</span>
      <button class="btn small" id="logoutCust">Odhlásit</button></div>
    ${UCET.studentNote ? '<div class="alert ok">Studentský účet ověřen podle školního e-mailu – platí pro Vás studentské akce tiskáren.</div>' : ''}
    <section class="card" aria-labelledby="hOrders"><div class="row"><h2 id="hOrders" style="margin:0">Moje objednávky</h2><div class="spacer"></div>
      <a class="btn small primary" href="/objednat.html">Nová objednávka</a></div>
      <div id="orders" style="margin-top:12px"><p class="muted">Načítám…</p></div></section>
    <div class="grid two" style="margin-top:16px;align-items:start">
      <div>
        <section class="card" aria-labelledby="hCredit"><h2 id="hCredit">Kredit a odměny</h2><div id="credit"><p class="muted">Načítám…</p></div></section>
      </div>
      <div>
        <section class="card" aria-labelledby="hProfile"><h2 id="hProfile">Profil</h2>
          <form id="profileForm" novalidate>
            <div class="field"><label for="pName">Jméno a příjmení</label><input id="pName" autocomplete="name" maxlength="120" value="${esc(c.name || '')}"></div>
            <div class="field"><label for="pPhone">Telefon</label><input id="pPhone" type="tel" autocomplete="tel" value="${esc(c.phone || '')}" placeholder="+420 …"></div>
            <div class="field"><label class="check-row"><input type="checkbox" id="pSms" ${c.notify_sms ? 'checked' : ''}>
              <span>Posílat SMS, když je tisk připraven k vyzvednutí <span class="muted small">(vyžaduje telefon)</span></span></label></div>
            <button class="btn dark" type="submit" id="profileBtn">Uložit profil</button>
          </form></section>
        <section class="card" aria-labelledby="hFav"><h2 id="hFav">Oblíbené tiskárny</h2><div id="favs"><p class="muted">Načítám…</p></div></section>
      </div>
    </div>`;
  $('#logoutCust').onclick = async () => {
    try { await api('/api/customer/logout', { method: 'POST', body: {} }); } catch { /* i tak odhlásit v UI */ }
    location.href = '/ucet.html';
  };
  $('#profileForm').onsubmit = async ev => {
    ev.preventDefault();
    const body = { name: $('#pName').value.trim(), phone: $('#pPhone').value.trim(), notify_sms: $('#pSms').checked };
    if (body.notify_sms && !body.phone) { $('#pPhone').focus(); return toast('Pro SMS upozornění vyplňte telefon.', true); }
    const btn = $('#profileBtn'); btn.disabled = true;
    try {
      const r = await api('/api/customer/me', { method: 'PUT', body });
      window.CUSTOMER = r.customer;
      toast('Profil uložen.');
    } catch (e) { fail(e); } finally { btn.disabled = false; }
  };
  await Promise.all([loadOrders().catch(e => { $('#orders').innerHTML = `<div class="alert err">${esc(e.message)}</div>`; }),
    loadCredit().catch(e => { $('#credit').innerHTML = `<div class="alert err">${esc(e.message)}</div>`; }),
    loadFavs().catch(e => { $('#favs').innerHTML = `<div class="alert err">${esc(e.message)}</div>`; })]);
}

async function loadOrders() {
  const list = await api('/api/customer/orders');
  if (!list.length) {
    $('#orders').innerHTML = '<p class="muted">Zatím nemáte žádné objednávky. <a href="/objednat.html">Objednat první tisk</a></p>';
    return;
  }
  $('#orders').innerHTML = `<div class="tbl-wrap stack-wrap"><table class="tbl stack">
    <thead><tr><th>Kód</th><th>Datum</th><th>Tiskárna</th><th>Stav</th><th class="right">Celkem</th><th aria-label="Akce"></th></tr></thead>
    <tbody>${list.map((o, i) => `<tr>
      <td data-l="Kód"><a href="${esc(o.link)}"><strong>${esc(o.code)}</strong></a></td>
      <td data-l="Datum">${ucetDate(o.created_at)}</td>
      <td data-l="Tiskárna">${esc(o.printer_name)}${o.location_name ? `<div class="small muted">${esc(o.location_name)}</div>` : ''}</td>
      <td data-l="Stav">${statusBadge(o.status, o.status_label)}</td>
      <td data-l="Celkem" class="right">${money(o.total)}</td>
      <td><div class="row" style="gap:6px;justify-content:flex-end">
        <a class="btn small" href="${esc(o.link)}">Detail</a>
        ${o.status === 'picked_up' && !o.reviewed ? `<a class="btn small cyan" href="${esc(o.link)}#hodnoceni">Ohodnotit</a>` : ''}
        <button class="btn small primary" data-reorder="${i}" type="button">Objednat znovu</button></div></td>
    </tr>`).join('')}</tbody></table></div>
    <p class="small muted" style="margin-top:8px">„Objednat znovu“ předvyplní soubory a parametry původní objednávky – před odesláním je můžete upravit. Soubory se uchovávají jen omezenou dobu.</p>`;
  $$('[data-reorder]').forEach(b => b.onclick = () => reorder(list[Number(b.dataset.reorder)], b));
}

async function reorder(o, btn) {
  let t = null;
  try { t = new URL(o.link, location.origin).searchParams.get('t'); } catch { /* */ }
  if (!t) return toast('Objednávku nelze zopakovat – chybí přístupový klíč.', true);
  btn.disabled = true;
  try {
    const r = await api(`/api/orders/${encodeURIComponent(o.code)}/reorder`, { method: 'POST', body: { t } });
    sessionStorage.setItem('cmyk_prefill', JSON.stringify({ files: r.files, spec: r.spec }));
    location.href = '/objednat.html';
  } catch (e) {
    btn.disabled = false;
    fail(e);
  }
}

async function loadCredit() {
  const cr = await api('/api/customer/credit');
  const m = UCET.meta || {};
  const link = `${location.origin}/objednat.html?ref=${encodeURIComponent(cr.referral_code)}`;
  const n = cr.referred_count || 0;
  $('#credit').innerHTML = `
    <div class="credit-big">${money(cr.balance)}</div>
    <p class="small muted" style="margin-top:4px">Věrnostní kredit: ${num(cr.loyalty_pct)} % z každé vyzvednuté objednávky. Kredit můžete uplatnit při další objednávce
      ${m.credit_max_pct ? `až do výše ${num(m.credit_max_pct)} % její ceny` : ''}; v hotovosti jej vyplatit nelze.</p>
    <h3 style="margin-top:18px">Doporučte nás</h3>
    <p class="small">Za každého nového zákazníka získáte ${money(cr.referral_bonus)} kreditu (po vyzvednutí jeho první objednávky),
      on dostane slevu ${money(m.referral_welcome || 0)} na první objednávku.</p>
    <div class="field"><label for="refCode">Váš kód</label><div class="copy-field"><input id="refCode" readonly value="${esc(cr.referral_code)}"><button class="btn small" type="button" data-copy="refCode">Kopírovat</button></div></div>
    <div class="field"><label for="refLink">Odkaz pro přátele</label><div class="copy-field"><input id="refLink" readonly value="${esc(link)}"><button class="btn small" type="button" data-copy="refLink">Kopírovat</button></div></div>
    <p class="small muted">${n ? `Doporučil(a) jste ${n} ${cmykPlural(n, 'zákazníka', 'zákazníky', 'zákazníků')}.` : 'Zatím jste nikoho nedoporučil(a).'}</p>
    <h3 style="margin-top:18px">Pohyby kreditu</h3>
    ${cr.entries.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Datum</th><th>Popis</th><th class="right">Částka</th></tr></thead><tbody>
      ${cr.entries.map(e => `<tr><td>${ucetDate(e.ts)}</td><td>${esc(CREDIT_TYPES[e.type] || e.type)}${e.note ? `<div class="small muted">${esc(String(e.note).replace(/\s*#\d+#/g, ''))}</div>` : ''}</td>
        <td class="right ${e.amount >= 0 ? 'amount-plus' : 'amount-minus'}">${e.amount >= 0 ? '+' : '−'}${money(Math.abs(e.amount))}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted small">Zatím žádné pohyby.</p>'}`;
  $$('[data-copy]', $('#credit')).forEach(b => b.onclick = () => copyField($('#' + b.dataset.copy)));
}

async function copyField(input) {
  try { await navigator.clipboard.writeText(input.value); }
  catch { input.select(); try { document.execCommand('copy'); } catch { /* */ } }
  toast('Zkopírováno do schránky.');
}

async function loadFavs() {
  const list = await api('/api/customer/favorites');
  $('#favs').innerHTML = list.length ? list.map(p => `<div class="fav-item"><span aria-hidden="true" style="color:#e0a800">★</span>
      <a href="/tiskarna.html?id=${Number(p.id)}">${esc(p.name)}</a>${p.status !== 'active' ? '<span class="badge">neaktivní</span>' : ''}
      <button class="btn small danger" type="button" data-unfav="${Number(p.id)}" aria-label="Odebrat ${esc(p.name)} z oblíbených">Odebrat</button></div>`).join('')
    : '<p class="muted small">Zatím nemáte oblíbené tiskárny. Přidáte je hvězdičkou ☆ v <a href="/katalog.html">katalogu tiskáren</a>.</p>';
  $$('[data-unfav]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    try { await api('/api/customer/favorites/' + b.dataset.unfav, { method: 'DELETE', body: {} }); toast('Odebráno z oblíbených.'); await loadFavs(); }
    catch (e) { b.disabled = false; fail(e); }
  });
}

(async () => {
  const params = new URLSearchParams(location.search);
  const token = params.get('prihlaseni');
  if (token) {
    // přihlášení odkazem: ověřit, pak odstranit token z adresy
    try {
      const r = await api('/api/customer/verify', { method: 'POST', body: { token } });
      UCET.studentNote = !!r.student;
    } catch (e) { UCET.verifyError = e.message; }
    params.delete('prihlaseni');
    history.replaceState(null, '', location.pathname + (params.toString() ? '?' + params : '') + location.hash);
  }
  await renderChrome();
  UCET.meta = await api('/api/meta').catch(() => null);
  if (window.CUSTOMER) await renderAccount();
  else renderLogin();
})().catch(fail);
