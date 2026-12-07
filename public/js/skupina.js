// Skupinová objednávka: založení, nahrávání souborů účastníky, přehled a předání organizátorem do objednávky
'use strict';

const GRP = { code: null, token: null, meta: null, group: null };
const grpPages = n => `${n} ${cmykPlural(n, 'strana', 'strany', 'stran')}`;
const grpDeadline = s => { const d = parseTs(s); return d ? d.toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : null; };

async function grpCopy(input) {
  try { await navigator.clipboard.writeText(input.value); }
  catch { input.select(); try { document.execCommand('copy'); } catch { /* */ } }
  toast('Odkaz zkopírován.');
}

// ---------- založení skupiny ----------
function renderCreate() {
  const c = window.CUSTOMER;
  $('#app').innerHTML = `
    <h1>Skupinová objednávka</h1>
    <p class="lead muted">Tisknete skripta pro celý kroužek nebo podklady pro tým? Založte skupinu, pošlete odkaz ostatním – každý nahraje své soubory a zvolí počet kopií.
      Vy pak vše odešlete jako jednu objednávku do jedné tiskárny a zaplatíte najednou.</p>
    <div class="grid two" style="align-items:start">
      <form class="card" id="createForm" novalidate>
        <h2>Založit skupinu</h2>
        <div class="field"><label for="gName">Název skupiny</label><input id="gName" maxlength="120" required placeholder="např. Skripta – kroužek 3B"></div>
        <div class="field"><label for="gEmail">E-mail organizátora</label><input id="gEmail" type="email" autocomplete="email" required value="${esc(c ? c.email : '')}">
          <div class="small muted">Pošleme na něj odkaz pro správu skupiny.</div></div>
        <div class="field"><label for="gDeadline">Termín pro nahrání souborů <span class="muted">(nepovinné)</span></label><input id="gDeadline" type="datetime-local"></div>
        <button class="btn primary" type="submit" id="createBtn">Založit skupinu</button>
      </form>
      <div class="card"><h2>Jak to funguje</h2>
        <ol class="plain-list">
          <li>Založíte skupinu a získáte dva odkazy – pro účastníky a pro sebe.</li>
          <li>Účastníci nahrají soubory, vyplní jméno a počet kopií.</li>
          <li>Vy v přehledu zkontrolujete soubory, případně některé odeberete.</li>
          <li>Pokračujete k objednávce: zvolíte parametry tisku, tiskárnu a zaplatíte.</li>
        </ol>
        <p class="small muted">Každý soubor se tiskne v počtu kopií, který zvolil účastník. Vyúčtování mezi účastníky si řešíte sami.</p>
      </div>
    </div>
    <div id="created"></div>`;
  $('#createForm').onsubmit = async ev => {
    ev.preventDefault();
    const name = $('#gName').value.trim(), email = $('#gEmail').value.trim(), dl = $('#gDeadline').value;
    if (!name) { $('#gName').focus(); return toast('Zadejte název skupiny.', true); }
    if (!email) { $('#gEmail').focus(); return toast('Zadejte e-mail organizátora.', true); }
    const body = { name, email };
    if (dl) {
      const d = new Date(dl);
      if (d.getTime() < Date.now()) return toast('Termín musí být v budoucnosti.', true);
      body.deadline = d.toISOString();
    }
    const btn = $('#createBtn'); btn.disabled = true;
    try {
      const r = await api('/api/groups', { method: 'POST', body });
      const part = `${location.origin}/skupina.html?g=${encodeURIComponent(r.code)}`;
      const org = `${part}&t=${encodeURIComponent(r.token)}`;
      $('#created').innerHTML = `<div class="card group-links" style="margin-top:16px" tabindex="-1" id="createdCard">
        <h2>Skupina „${esc(name)}“ je založena</h2>
        <div class="alert warn"><strong>DEMO:</strong> e-mail s odkazy se ve skutečnosti neodesílá – oba odkazy si uložte.</div>
        <div class="field"><label for="lPart">Odkaz pro účastníky (pošlete spolužákům/kolegům)</label>
          <div class="copy-field"><input id="lPart" readonly value="${esc(part)}"><button class="btn small" type="button" data-copy="lPart">Kopírovat</button></div></div>
        <div class="field"><label for="lOrg">Odkaz pro Vás – správa skupiny a odeslání objednávky (nesdílejte)</label>
          <div class="copy-field"><input id="lOrg" readonly value="${esc(org)}"><button class="btn small" type="button" data-copy="lOrg">Kopírovat</button></div></div>
        <a class="btn dark" href="${esc(org)}">Otevřít správu skupiny</a>
      </div>`;
      $$('[data-copy]', $('#created')).forEach(b => b.onclick = () => grpCopy($('#' + b.dataset.copy)));
      $('#createForm').reset();
      $('#createdCard').focus();
      $('#createdCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) { fail(e); } finally { btn.disabled = false; }
  };
}

// ---------- skupina (účastník i organizátor) ----------
async function loadGroup() {
  const qs = GRP.token ? '?t=' + encodeURIComponent(GRP.token) : '';
  GRP.group = await api('/api/groups/' + encodeURIComponent(GRP.code) + qs);
  renderGroup();
}

function renderGroup() {
  const g = GRP.group, org = g.is_organizer, open = g.status === 'open';
  const dl = grpDeadline(g.deadline);
  const late = g.deadline && parseTs(g.deadline) < new Date();
  const totalPages = g.items.reduce((s, i) => s + (i.pages || 0), 0);
  const printed = g.items.reduce((s, i) => s + (i.pages || 0) * (i.copies || 1), 0);
  const people = new Set(g.items.map(i => i.participant)).size;
  const savedName = (() => { try { return localStorage.getItem('cmyk_group_name') || ''; } catch { return ''; } })();
  const accept = (GRP.meta && GRP.meta.allowed_ext || []).join(',');
  $('#app').innerHTML = `
    <div class="row"><h1 style="margin:0">${esc(g.name)}</h1>${org ? '<span class="badge mag">organizátor</span>' : ''}</div>
    <p class="muted">Skupinová objednávka ${esc(g.code)}${dl ? ` · soubory nahrajte do <strong${late ? ' style="color:var(--err)"' : ''}>${esc(dl)}</strong>` : ''}</p>
    ${GRP.token && !org ? '<div class="alert err">Odkaz organizátora je neplatný – zobrazuje se pohled účastníka.</div>' : ''}
    ${!open ? `<div class="alert ok">Skupinová objednávka již byla odeslána${g.order ? ` – kód objednávky <strong>${esc(g.order.code)}</strong>` : ''}. Další soubory nelze přidat.
      ${org ? '<br><span class="small">Stav objednávky sledujte přes odkaz z potvrzovacího e-mailu.</span>' : ''}</div>` : ''}
    ${open && late && !org ? '<div class="alert warn">Termín pro nahrání souborů již uplynul. Soubor můžete přidat, ale organizátor už mohl objednávku odeslat.</div>' : ''}
    ${open ? `<form class="card" id="addForm" novalidate>
      <h2>${org ? 'Přidat soubory' : 'Nahrát své soubory'}</h2>
      <div class="grid three">
        <div class="field"><label for="aName">Vaše jméno</label><input id="aName" maxlength="80" autocomplete="name" required value="${esc(savedName)}"></div>
        <div class="field"><label for="aCopies">Počet kopií</label><input id="aCopies" type="number" min="1" max="50" value="1" required></div>
        <div class="field"><label for="aFiles">Soubory</label><input id="aFiles" type="file" multiple ${accept ? `accept="${esc(accept)}"` : ''} required></div>
      </div>
      <p class="small muted" style="margin-top:0">PDF, Word, PowerPoint, Excel, obrázky (max. 10 souborů najednou, 50 MB na soubor).</p>
      <button class="btn primary" type="submit" id="addBtn">Nahrát a přidat do skupiny</button>
      <div id="addResult" style="margin-top:12px"></div>
    </form>` : ''}
    <section class="card" aria-labelledby="hItems">
      <h2 id="hItems">Soubory ve skupině</h2>
      ${g.items.length ? `<div class="totals" aria-label="Souhrn">
          <span><strong>${g.items.length}</strong> ${cmykPlural(g.items.length, 'soubor', 'soubory', 'souborů')}</span>
          <span><strong>${people}</strong> ${cmykPlural(people, 'účastník', 'účastníci', 'účastníků')}</span>
          <span><strong>${totalPages}</strong> ${cmykPlural(totalPages, 'strana', 'strany', 'stran')} v souborech</span>
          <span><strong>${printed}</strong> ${cmykPlural(printed, 'strana', 'strany', 'stran')} k tisku celkem (včetně kopií)</span></div>
        <div class="tbl-wrap stack-wrap"><table class="tbl stack"><thead><tr><th>Účastník</th><th>Soubor</th><th class="right">Strany</th><th class="right">Kopie</th>${org && open ? '<th aria-label="Akce"></th>' : ''}</tr></thead><tbody>
        ${g.items.map(i => `<tr><td data-l="Účastník">${esc(i.participant)}</td><td data-l="Soubor" style="word-break:break-word">${esc(i.original_name)}</td>
          <td data-l="Strany" class="right">${num(i.pages)}</td><td data-l="Kopie" class="right">${num(i.copies)}</td>
          ${org && open ? `<td class="right"><button class="btn small danger" type="button" data-del="${esc(i.key)}" aria-label="Odebrat soubor ${esc(i.original_name)}">Odebrat</button></td>` : ''}</tr>`).join('')}
        </tbody></table></div>`
      : `<p class="muted">${open ? 'Zatím nikdo nenahrál žádný soubor.' : 'Soubory byly předány do objednávky.'}</p>`}
      ${org && open ? `<div class="row" style="margin-top:16px"><div class="spacer"></div>
        <button class="btn primary big" type="button" id="toOrder" ${g.items.length ? '' : 'disabled'}>Pokračovat k objednávce</button></div>
        <p class="small muted right" style="margin-top:6px">Parametry tisku (barva, vazba, papír) a tiskárnu zvolíte v dalším kroku.</p>` : ''}
      ${!org && open ? `<p class="small muted" style="margin-top:12px">Objednávku odešle a zaplatí organizátor skupiny.</p>` : ''}
    </section>
    ${org && open ? `<div class="card"><h3>Odkaz pro účastníky</h3><div class="copy-field"><input id="lPart2" readonly aria-label="Odkaz pro účastníky" value="${esc(`${location.origin}/skupina.html?g=${encodeURIComponent(g.code)}`)}"><button class="btn small" type="button" id="copyPart">Kopírovat</button></div></div>` : ''}`;
  if (open) $('#addForm').onsubmit = addFiles;
  $$('[data-del]').forEach(b => b.onclick = () => removeItem(b));
  const to = $('#toOrder'); if (to) to.onclick = handoff;
  const cp = $('#copyPart'); if (cp) cp.onclick = () => grpCopy($('#lPart2'));
}

async function addFiles(ev) {
  ev.preventDefault();
  const name = $('#aName').value.trim(), copies = parseInt($('#aCopies').value, 10), files = [...$('#aFiles').files];
  if (!name) { $('#aName').focus(); return toast('Zadejte své jméno, aby organizátor věděl, čí soubor je.', true); }
  if (!(copies >= 1 && copies <= 50)) { $('#aCopies').focus(); return toast('Počet kopií musí být 1–50.', true); }
  if (!files.length) { $('#aFiles').focus(); return toast('Vyberte alespoň jeden soubor.', true); }
  if (files.length > 10) return toast('Najednou lze nahrát nejvýše 10 souborů.', true);
  const btn = $('#addBtn'); btn.disabled = true; btn.textContent = 'Nahrávám a převádím…';
  try {
    const fd = new FormData();
    files.forEach(f => fd.append('files', f));
    const up = await api('/api/uploads', { method: 'POST', body: fd });
    const ok = up.filter(f => f.ok), bad = up.filter(f => !f.ok);
    if (ok.length) await api(`/api/groups/${encodeURIComponent(GRP.code)}/items`, { method: 'POST', body: { files: ok.map(f => f.key), participant: name, copies } });
    try { localStorage.setItem('cmyk_group_name', name); } catch { /* */ }
    await loadGroup();
    $('#addResult').innerHTML = (ok.length ? `<div class="alert ok">Přidáno: ${ok.map(f => `${esc(f.name)} (${grpPages(f.pages)})`).join(', ')}.</div>` : '')
      + (bad.length ? `<div class="alert err">Nepodařilo se zpracovat: ${bad.map(f => `${esc(f.name)} – ${esc(f.error || 'chyba')}`).join('; ')}</div>` : '');
  } catch (e) { fail(e); btn.disabled = false; btn.textContent = 'Nahrát a přidat do skupiny'; }
}

async function removeItem(b) {
  if (!confirm('Opravdu odebrat tento soubor ze skupiny?')) return;
  b.disabled = true;
  try {
    await api(`/api/groups/${encodeURIComponent(GRP.code)}/items/${encodeURIComponent(b.dataset.del)}?t=${encodeURIComponent(GRP.token)}`, { method: 'DELETE', body: {} });
    toast('Soubor odebrán.');
    await loadGroup();
  } catch (e) { b.disabled = false; fail(e); }
}

function handoff() {
  const g = GRP.group;
  const files = g.items.map(i => ({ key: i.key, name: i.original_name, pages: i.pages, ok: true, color_pages: Array.isArray(i.color_pages) ? i.color_pages : null, participant: i.participant }));
  const fileCopies = {};
  for (const i of g.items) fileCopies[i.key] = i.copies || 1;
  sessionStorage.setItem('cmyk_prefill', JSON.stringify({
    files, spec: { copies: 1, file_copies: fileCopies }, group: { code: g.code, token: GRP.token, name: g.name },
  }));
  location.href = '/objednat.html';
}

(async () => {
  await renderChrome();
  const q = new URLSearchParams(location.search);
  GRP.code = (q.get('g') || '').trim().toUpperCase() || null;
  GRP.token = q.get('t') || null;
  GRP.meta = await api('/api/meta').catch(() => null);
  if (!GRP.code) return renderCreate();
  try { await loadGroup(); }
  catch (e) {
    $('#app').innerHTML = `<div class="alert err">${esc(e.message)}</div><a class="btn" href="/skupina.html">Založit novou skupinu</a>`;
  }
})().catch(fail);
