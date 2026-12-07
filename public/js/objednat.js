'use strict';
// Průvodce objednávkou: 1. soubory → 2. parametry → 3. výběr tiskárny → 4. kontakt a platba
const state = {
  files: [], meta: null, offers: [], sort: 'recommended', selected: null, lat: null, lng: null,
  customer: null, group: null, prefillLocation: null, refInvalid: false, quote: null,
};
let map, markers = [];
const SPEED_KEYS = ['standard', 'express', 'super'];
const SIZE_NOTE = { A2: 'plakát', A1: 'velkoformát', A0: 'velkoformát' };

// ---------- české tvary ----------
const plural = (n, one, few, many) => `${num(n)} ${n === 1 ? one : (n >= 2 && n <= 4 && Number.isInteger(n) ? few : many)}`;
const pagesWord = n => plural(n, 'strana', 'strany', 'stran');
const sheetsWord = n => plural(n, 'list', 'listy', 'listů');
const copiesWord = n => plural(n, 'kopie', 'kopie', 'kopií');
const filesIn = n => `${n} ${n === 1 ? 'souboru' : 'souborech'}`;

/** [1,2,3,5] → "1–3, 5" */
function compactPages(list) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    let j = i;
    while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
    out.push(j > i ? `${list[i]}–${list[j]}` : String(list[i]));
    i = j;
  }
  return out.join(', ');
}
function colorText(f) {
  if (!Array.isArray(f.color_pages)) return 'barevnost nerozpoznána';
  if (!f.color_pages.length) return 'bez barevných stran';
  return 'barevné strany: ' + compactPages(f.color_pages);
}

/** Lehká kontrola rozsahu stran na klientovi (autoritativně ověřuje server). Vrací {pages:[...]} nebo {error}. */
function parseRange(str, max) {
  const s = String(str || '').replace(/\s+/g, '');
  if (!s) return { pages: Array.from({ length: max }, (_, i) => i + 1) };
  const set = new Set();
  for (const part of s.split(/[,;]/)) {
    if (!part) continue;
    const m = part.match(/^(\d+)(?:[-–](\d+))?$/);
    if (!m) return { error: 'Neplatný formát (příklad: 1-3, 5).' };
    const a = +m[1], b = m[2] ? +m[2] : a;
    if (a < 1 || b < a || b > max) return { error: `Mimo dokument (strany 1–${max}).` };
    for (let i = a; i <= b; i++) set.add(i);
  }
  if (!set.size) return { error: 'Rozsah je prázdný.' };
  return { pages: [...set].sort((x, y) => x - y) };
}

function goto(n) {
  $$('section[data-step]').forEach(s => s.classList.toggle('hidden', s.dataset.step !== String(n)));
  $$('#wsteps span').forEach(s => { const k = +s.dataset.s; s.className = k === n ? 'active' : (k < n ? 'done' : ''); if (k === n) s.setAttribute('aria-current', 'step'); else s.removeAttribute('aria-current'); });
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (n === 2) { updateColorAvailability(); updateSpecSummary(); }
  if (n === 3) { $('#specLine3').textContent = specText(spec()); setTimeout(() => map && map.invalidateSize(), 50); loadOffers(); }
  if (n === 4) enterStep4();
}
$$('[data-back]').forEach(b => b.onclick = () => goto(+b.dataset.back));

// ---------- krok 1: soubory ----------
const okFiles = () => state.files.filter(f => f.ok);
const fileSelection = f => parseRange(f.range, f.pages);
const selectedPages = f => { const r = fileSelection(f); return r.pages ? r.pages.length : 0; };
const rangesValid = () => okFiles().every(f => !fileSelection(f).error) && okFiles().every(copiesValid);
function copiesValid(f) { if (f.copies === '' || f.copies == null) return true; const c = Number(f.copies); return Number.isInteger(c) && c >= 1 && c <= 500; }

function renderFiles() {
  const group = !!state.group;
  $('#fileList').innerHTML = state.files.map((f, i) => {
    if (!f.ok) return `<div class="file-item file-card bad">
      <span aria-hidden="true">⚠️</span><div class="name">${esc(f.name)}<div class="small" style="color:var(--err)">${esc(f.error)}</div></div>
      <button class="btn small danger" data-rm="${i}" aria-label="Odebrat soubor ${esc(f.name)}">✕</button></div>`;
    const sel = fileSelection(f);
    return `<div class="file-card" data-i="${i}">
      <div class="file-head">
        <span aria-hidden="true">📄</span>
        <div class="name"><strong>${esc(f.name)}</strong>${f.participant ? ` <span class="badge cyan" title="Účastník skupinové objednávky">${esc(f.participant)}</span>` : ''}
          <div class="small muted">${pagesWord(f.pages)} · <span class="${Array.isArray(f.color_pages) && f.color_pages.length ? 'color-pages' : ''}">${esc(colorText(f))}</span></div></div>
        <button class="btn small" type="button" data-preview="${i}">Náhled</button>
        ${group ? '' : `<button class="btn small danger" type="button" data-rm="${i}" aria-label="Odebrat soubor ${esc(f.name)}">✕</button>`}
      </div>
      <div class="file-opts">
        <div class="field"><label for="rng${i}">Rozsah stran</label>
          <input id="rng${i}" data-range="${i}" value="${esc(f.range || '')}" placeholder="vše (např. 1-3, 5)" inputmode="text" aria-describedby="rngm${i}" ${sel.error ? 'aria-invalid="true"' : ''}>
          <div class="small ${sel.error ? 'err-text' : 'muted'}" id="rngm${i}">${sel.error ? esc(sel.error) : (f.range ? `tiskne se ${pagesWord(sel.pages.length)}` : '')}</div></div>
        <div class="field"><label for="cp${i}">Kopií souboru</label>
          <input id="cp${i}" type="number" min="1" max="500" data-fcopies="${i}" value="${esc(f.copies ?? '')}" placeholder="dle kroku 2" ${copiesValid(f) ? '' : 'aria-invalid="true"'}>
          ${copiesValid(f) ? '' : '<div class="small err-text">Zadejte 1–500.</div>'}</div>
      </div></div>`;
  }).join('');
  $$('[data-rm]').forEach(b => b.onclick = () => { state.files.splice(+b.dataset.rm, 1); renderFiles(); });
  $$('[data-preview]').forEach(b => b.onclick = () => previewFile(state.files[+b.dataset.preview]));
  $$('[data-range]').forEach(inp => inp.onchange = () => { state.files[+inp.dataset.range].range = inp.value.trim(); renderFiles(); });
  $$('[data-fcopies]').forEach(inp => inp.onchange = () => { state.files[+inp.dataset.fcopies].copies = inp.value.trim(); renderFiles(); });
  $('#fileHelp').classList.toggle('hidden', !okFiles().length);
  updateTotals();
}
function updateTotals() {
  const pages = okFiles().reduce((s, f) => s + selectedPages(f), 0);
  const n = okFiles().length;
  $('#pageTotal').textContent = n ? `K tisku ${pagesWord(pages)} v ${filesIn(n)}.` : '';
  $('#to2').disabled = !pages || !rangesValid();
}
function previewFile(f) {
  openDialog('Náhled: ' + f.name, `<iframe class="pdf-frame" src="/api/uploads/${encodeURIComponent(f.key)}/pdf" title="Náhled souboru ${esc(f.name)}"></iframe>
    <p class="small muted" style="margin:8px 0 0">${pagesWord(f.pages)} · ${esc(colorText(f))} · <a href="/api/uploads/${encodeURIComponent(f.key)}/pdf" target="_blank" rel="noopener">otevřít v novém okně</a></p>`, { wide: true });
}
async function uploadFiles(list) {
  if (!list.length) return;
  if (okFiles().length + list.length > 10) return toast('Najednou lze nahrát nejvýše 10 souborů.', true);
  const fd = new FormData();
  for (const f of list) fd.append('files', f);
  $('#uploading').classList.remove('hidden');
  try {
    const res = await api('/api/uploads', { method: 'POST', body: fd });
    // neúspěšné pokusy z dřívějška nahradíme aktuálním výsledkem
    state.files = [...okFiles(), ...res.map(f => ({ ...f, range: '', copies: '' }))];
    renderFiles();
    for (const f of res.filter(x => !x.ok)) toast(`${f.name}: ${f.error}`, true);
  } catch (e) { fail(e); } finally { $('#uploading').classList.add('hidden'); }
}
const drop = $('#drop'), input = $('#fileInput');
drop.onclick = () => input.click();
drop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } };
input.onchange = () => { uploadFiles([...input.files]); input.value = ''; };
drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); uploadFiles([...e.dataTransfer.files]); };
$('#to2').onclick = () => { if (rangesValid()) goto(2); };

// ---------- krok 2: parametry ----------
const radio = n => ($(`input[name=${n}]:checked`) || {}).value;
const copies = () => Math.min(500, Math.max(1, parseInt($('#copies').value, 10) || 1));
function extrasValue() {
  const out = {};
  for (const cb of $$('[data-extra]')) {
    if (!cb.checked) continue;
    const q = parseInt($(`#xq_${cb.dataset.extra}`).value, 10);
    if (q > 0) out[cb.dataset.extra] = Math.min(q, 5000);
  }
  return out;
}
function deadlineISO() {
  if (!$('#thesis').checked || !$('#deadline').value) return null;
  const d = new Date($('#deadline').value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function spec() {
  const files = okFiles();
  const ranges = {}, fileCopies = {};
  for (const f of files) {
    if (f.range) ranges[f.key] = f.range;
    if (f.copies !== '' && f.copies != null) fileCopies[f.key] = Number(f.copies);
  }
  const s = {
    files: files.map(f => f.key),
    color: radio('color'), sides: radio('sides'), paper_size: radio('paper_size'), paper_weight: Number(radio('paper_weight')),
    binding: radio('binding'), copies: copies(), speed: radio('speed') || 'standard',
    extras: extrasValue(), thesis: $('#thesis').checked, ranges, file_copies: fileCopies,
  };
  const dl = deadlineISO();
  if (dl) s.deadline = dl;
  return s;
}
function specText(s) {
  const m = state.meta;
  const pages = okFiles().reduce((a, f) => a + selectedPages(f), 0);
  const perFile = Object.keys(s.file_copies || {}).length;
  const parts = [
    `${pagesWord(pages)} × ${perFile ? (perFile === okFiles().length ? 'kopie dle souborů' : `${copiesWord(s.copies)} (některé soubory dle vlastního počtu)`) : copiesWord(s.copies)}`,
    `${s.paper_size} ${s.paper_weight} g/m²`, m.colors[s.color], m.sides[s.sides], m.bindings[s.binding],
  ];
  if (s.speed !== 'standard') parts.push(m.speeds[SPEED_KEYS.indexOf(s.speed)].toUpperCase());
  for (const [k, q] of Object.entries(s.extras || {})) parts.push(`${m.extras[k].label} ${q}×`);
  if (s.thesis) parts.push('závěrečná práce');
  if (s.deadline) parts.push('odevzdání ' + dShort(s.deadline));
  return parts.join(' · ');
}
function updateSpecSummary() {
  if (!state.meta) return;
  $('#specSummary').textContent = specText(spec());
  $('#copiesHint').classList.toggle('hidden', !okFiles().some(f => f.copies !== '' && f.copies != null));
}
/** Volba „barevně jen barevné strany“ má smysl jen při rozpoznaných barevných stranách. */
function updateColorAvailability() {
  const files = okFiles();
  const detected = files.filter(f => Array.isArray(f.color_pages));
  const withColor = detected.filter(f => f.color_pages.length);
  const unknown = files.filter(f => !Array.isArray(f.color_pages));
  const auto = $('input[name=color][value=auto]');
  const hint = [];
  auto.disabled = !withColor.length;
  auto.parentElement.classList.toggle('disabled', auto.disabled);
  if (auto.disabled && auto.checked) $('input[name=color][value=bw]').checked = true;
  if (!withColor.length) hint.push(detected.length === files.length ? 'V dokumentech jsme nenašli žádné barevné strany – stačí černobílý tisk.' : 'Barevné strany se nepodařilo rozpoznat, volba „jen barevné strany“ proto není dostupná.');
  else {
    const colorSheets = withColor.reduce((a, f) => { const sel = new Set(fileSelection(f).pages || []); return a + f.color_pages.filter(p => sel.has(p)).length; }, 0);
    hint.push(`Rozpoznáno ${plural(colorSheets, 'barevná strana', 'barevné strany', 'barevných stran')} ve vybraném rozsahu – při volbě „jen barevné strany“ se barevně účtují jen ty.`);
    if (unknown.length && radio('color') === 'auto') hint.push(`U ${unknown.length === 1 ? 'souboru' : 'souborů'} ${unknown.map(f => '„' + f.name + '“').join(', ')} barevnost nerozpoznána – vytiskne se celý barevně.`);
  }
  $('#colorHint').textContent = hint.join(' ');
}
document.addEventListener('change', e => { if (e.target.closest('section[data-step="2"]')) { updateColorAvailability(); updateSpecSummary(); } });
$('#copies').oninput = () => {
  if ((parseInt($('#copies').value, 10) || 0) > 500) { $('#copies').value = 500; toast('Maximální počet kopií je 500.', true); }
  // ražba a kapsa výchozí = počet výtisků, pokud je uživatel neupravil
  for (const k of ['emboss', 'cd_pocket', 'cover_color']) { const q = $(`#xq_${k}`); if (q && !q.dataset.touched) q.value = copies(); }
  updateSpecSummary();
};
function renderParams() {
  const m = state.meta;
  $('#sizes').innerHTML = m.paper_sizes.map((s, i) => `<label><input type="radio" name="paper_size" value="${esc(s)}" ${i === 0 ? 'checked' : ''}><span>${esc(s)}${SIZE_NOTE[s] ? ` <small>(${SIZE_NOTE[s]})</small>` : ''}</span></label>`).join('');
  $('#weights').innerHTML = m.paper_weights.map((w, i) => `<label><input type="radio" name="paper_weight" value="${w}" ${i === 0 ? 'checked' : ''}><span>${w} g${w === 80 ? ' (běžný)' : w <= 120 ? ' (lepší)' : ''}</span></label>`).join('');
  $('#bindings').innerHTML = Object.entries(m.bindings).map(([k, l]) => `<label><input type="radio" name="binding" value="${esc(k)}" ${k === 'none' ? 'checked' : ''}><span>${esc(l)}</span></label>`).join('');
  $('#speeds').innerHTML = SPEED_KEYS.map((k, i) => `<label><input type="radio" name="speed" value="${k}" ${i === 0 ? 'checked' : ''}><span>${esc(m.speeds[i])}</span></label>`).join('');
  $('#extras').innerHTML = Object.entries(m.extras).map(([k, x]) => `<div class="extra-row" data-extra-row="${esc(k)}">
      <label class="check"><input type="checkbox" data-extra="${esc(k)}" id="xc_${esc(k)}"> ${esc(x.label)}</label>
      <span class="extra-qty"><label for="xq_${esc(k)}" class="sr-only">Množství – ${esc(x.label)}</label>
      <input type="number" id="xq_${esc(k)}" min="1" max="5000" value="1" disabled> <span class="small muted">× ${esc(x.unit)}</span></span></div>`).join('');
  $$('[data-extra]').forEach(cb => cb.onchange = () => {
    const q = $(`#xq_${cb.dataset.extra}`);
    q.disabled = !cb.checked;
    if (cb.checked && !q.dataset.touched && ['emboss', 'cd_pocket', 'cover_color'].includes(cb.dataset.extra)) q.value = copies();
  });
  $$('[id^=xq_]').forEach(q => q.oninput = () => { q.dataset.touched = '1'; updateSpecSummary(); });
}
$('#thesis').onchange = () => {
  const on = $('#thesis').checked;
  $('#thesisOpts').classList.toggle('hidden', !on);
  $$('[data-extra-row=emboss], [data-extra-row=cd_pocket]').forEach(r => r.classList.toggle('suggested', on));
  if (on) {
    const hard = $('input[name=binding][value=hard]'); if (hard) hard.checked = true;
    const dl = $('#deadline');
    if (!dl.min) dl.min = toLocalInput(new Date());
  }
  updateSpecSummary();
};
$('#deadline').onchange = () => {
  const v = $('#deadline').value;
  if (v && new Date(v) < new Date()) toast('Termín odevzdání je v minulosti.', true);
  updateSpecSummary();
};
function toLocalInput(d) { const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; }
$('#to3').onclick = () => goto(3);

// ---------- krok 3: nabídky ----------
/** Údaje pro slevy, které už známe (kupón, doporučení, e-mail) – aby ceny v nabídkách odpovídaly. */
function discountCtx() {
  const ctx = {};
  const coupon = $('#coupon').value.trim();
  const ref = $('#referral').value.trim();
  const email = $('#email').value.trim() || (state.customer && state.customer.email) || '';
  if (coupon) ctx.coupon = coupon;
  // doporučení platí jen pro první objednávku – stálému zákazníkovi ho neposíláme
  if (ref && !state.refInvalid && !(state.customer && state.customer.has_orders)) ctx.referral = ref;
  if (email) ctx.email = email;
  return ctx;
}
let offersSeq = 0;
async function loadOffers() {
  const seq = ++offersSeq;
  $('#offers').innerHTML = '<div class="card muted">Hledám nabídky…</div>';
  const body = { ...spec(), ...discountCtx(), lat: state.lat, lng: state.lng };
  let r;
  try {
    r = await api('/api/offers', { method: 'POST', body });
  } catch (e) {
    // neplatný kód doporučení nesmí zablokovat výběr tiskárny – zkusíme bez něj
    if (body.referral && e.status === 400 && /doporučení/i.test(e.message)) {
      state.refInvalid = e.message; delete body.referral;
      try { r = await api('/api/offers', { method: 'POST', body }); } catch (e2) { if (seq === offersSeq) offersError(e2); return; }
    } else { if (seq === offersSeq) offersError(e); return; }
  }
  if (seq !== offersSeq) return;
  state.offers = r.offers;
  if (state.selected) state.selected = state.offers.find(o => o.location_id === state.selected.location_id) || null;
  if (state.prefillLocation) {
    const o = state.offers.find(x => x.location_id === state.prefillLocation);
    if (o) {
      state.selected = o;
      if (Number($('#radius').value) && (o.distance_km == null || o.distance_km > Number($('#radius').value))) {
        const c = state.meta.cities.find(x => x.name === o.city);
        state.prefillLocation = null;
        if (c && c.name !== $('#city').value) { $('#city').value = c.name; state.lat = c.lat; state.lng = c.lng; drawMap.fitted = false; state.selected = o; return loadOffers(); }
        $('#radius').value = '';
      }
      toast(`Předvybrána tiskárna ${o.printer_name} z minulé objednávky.`);
    }
    state.prefillLocation = null;
  }
  renderOffers();
}
function offersError(e) { $('#offers').innerHTML = `<div class="alert err">${esc(e.message)}</div>`; }
function inRadius() {
  const r = Number($('#radius').value);
  let list = state.offers;
  if (r && state.lat != null) list = list.filter(o => o.distance_km != null && o.distance_km <= r);
  if (hasDeadline() && $('#deadlineFilter').checked) list = list.filter(o => o.meets_deadline !== false);
  return list;
}
const hasDeadline = () => !!deadlineISO();
const readyTs = o => o.ready_at ? new Date(o.ready_at).getTime() : Infinity;
function sortedOffers() {
  const list = [...inRadius()];
  const dist = o => o.distance_km ?? 1e9;
  if (state.sort === 'price') list.sort((a, b) => a.total - b.total || dist(a) - dist(b));
  else if (state.sort === 'speed') list.sort((a, b) => readyTs(a) - readyTs(b) || a.total - b.total);
  else if (state.sort === 'distance') list.sort((a, b) => dist(a) - dist(b) || a.total - b.total);
  else {
    // Doporučené: propagované nabídky první (placené pořadí – vždy označeno), dál jednoduché skóre ceny a vzdálenosti
    const minP = Math.min(...list.map(o => o.total)) || 1;
    const minD = Math.min(...list.map(o => o.distance_km ?? Infinity));
    const score = o => 0.6 * (o.total / minP) + 0.4 * (o.distance_km == null || !Number.isFinite(minD) ? 1 : (o.distance_km + 1) / (minD + 1))
      + (o.meets_deadline === false ? 5 : 0);
    list.sort((a, b) => (b.promoted - a.promoted) || score(a) - score(b));
  }
  return list;
}
function priceHint(o) {
  if (o.bw_sheets && o.color_sheets) return `${sheetsWord(o.bw_sheets)} ČB × ${num(o.bw_unit_price)} Kč + ${sheetsWord(o.color_sheets)} barevně × ${num(o.color_unit_price)} Kč`;
  return `${sheetsWord(o.sheets)} × ${num(o.unit_price)} Kč`;
}
function stars(avg) { const r = Math.round(avg); return '★'.repeat(r) + '☆'.repeat(5 - r); }
function renderOffers() {
  const list = sortedOffers();
  $('#deadlineFilterWrap').classList.toggle('hidden', !hasDeadline());
  $('#rankInfo').classList.toggle('hidden', state.sort !== 'recommended' || !list.some(o => o.promoted));
  if (!list.length) {
    $('#offers').innerHTML = state.offers.length
      ? `<div class="alert warn">Zvoleným filtrům žádná nabídka nevyhovuje${state.lat != null && Number($('#radius').value) ? ` (nejbližší tiskárna je ${num(Math.min(...state.offers.map(o => o.distance_km ?? Infinity)))} km)` : ''}. Zvětšete okruh hledání${hasDeadline() ? ' nebo vypněte filtr termínu (případně zvolte expres)' : ''}.</div>`
      : `<div class="alert warn">Pro zvolenou kombinaci (${esc(specText(spec()))}) nenabízí žádná tiskárna tisk. Zkuste změnit parametry – např. gramáž, formát, vazbu, doplňky nebo rychlost.</div>`;
  } else {
    const minPrice = Math.min(...list.map(o => o.total));
    const minTime = Math.min(...list.map(readyTs));
    const minDist = Math.min(...list.map(o => o.distance_km ?? Infinity));
    $('#offers').innerHTML = list.slice(0, 30).map(o => {
      const sel = state.selected && state.selected.location_id === o.location_id;
      const promo = o.discount_note || (o.discount_printer > 0 ? `sleva ${money(o.discount_printer)}` : '');
      return `<div class="offer ${sel ? 'selected' : ''} ${o.highlighted ? 'highlighted' : ''} ${o.meets_deadline === false ? 'late' : ''}" data-loc="${o.location_id}" tabindex="0" role="button" aria-pressed="${sel}">
      <div>
        ${o.promoted ? '<span class="promo-label">Propagováno</span>' : ''}
        <strong>${esc(o.printer_name)}</strong>${o.favorite ? ' <span class="fav" title="Oblíbená tiskárna" aria-label="Oblíbená tiskárna">♥</span>' : ''} <span class="muted">· ${esc(o.location_name)}</span><br>
        <span class="small">${esc(o.address)}${o.distance_km != null ? ` · <strong>${num(o.distance_km)} km</strong>` : ''}</span>
        <div class="small">${o.rating_count ? `<span class="stars" aria-label="Hodnocení ${num(o.rating_avg)} z 5">${stars(o.rating_avg)}</span> ${num(o.rating_avg)} <span class="muted">(${plural(o.rating_count, 'hodnocení', 'hodnocení', 'hodnocení')})</span>` : '<span class="muted">zatím bez hodnocení</span>'}</div>
        <div class="small">Hotovo: <strong>${o.ready_at ? dShort(o.ready_at) : 'dle dohody'}</strong>${o.capacity_full ? ' <span class="warn-text">(plná kapacita – termín posunut)</span>' : ''}</div>
        ${promo ? `<div class="small promo-note">Akce: ${esc(promo)}</div>` : ''}
        <div class="tags">
          ${o.meets_deadline === false ? '<span class="badge err">Nestihne termín</span>' : o.meets_deadline ? '<span class="badge ok">stihne termín</span>' : ''}
          ${o.verified ? '<span class="badge ok" title="Provozovatel ověřil údaje tiskárny">✔ Ověřená tiskárna</span>' : ''}
          ${o.open_now ? '<span class="badge ok">otevřeno</span>' : '<span class="badge">nyní zavřeno</span>'}
          ${o.auto_accept ? '<span class="badge cyan" title="Po zaplacení začne tisknout bez čekání na ruční potvrzení">přijímá automaticky</span>' : ''}
          ${o.total === minPrice ? '<span class="badge mag">nejlevnější</span>' : ''}
          ${o.ready_at && readyTs(o) === minTime ? '<span class="badge cyan">nejrychlejší</span>' : ''}
          ${o.distance_km != null && o.distance_km === minDist ? '<span class="badge warn">nejblíže</span>' : ''}
        </div>
      </div>
      <div class="offer-price">
        ${o.total < o.subtotal ? `<div class="old-price">${money(o.subtotal)}</div>` : ''}
        <div class="price">${money(o.total)}</div>
        <div class="muted small right">${esc(priceHint(o))}</div>
        ${o.price_express ? `<div class="muted small right">vč. příplatku ${num(o.express_pct)} %</div>` : ''}
      </div>
    </div>`;
    }).join('');
    $$('.offer').forEach(el => {
      el.onclick = () => selectOffer(+el.dataset.loc);
      el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectOffer(+el.dataset.loc); } };
    });
  }
  drawMap(list);
  $('#to4').disabled = !state.selected || !list.some(o => o.location_id === state.selected.location_id);
}
function selectOffer(locId) {
  state.selected = state.offers.find(o => o.location_id === locId);
  renderOffers();
  const o = state.selected;
  if (o && map) map.panTo([o.lat, o.lng]);
}
function drawMap(list) {
  if (!map) map = makeMap('offerMap');
  markers.forEach(m => m.remove()); markers = [];
  for (const o of list) {
    const sel = state.selected && state.selected.location_id === o.location_id;
    const m = L.marker([o.lat, o.lng], { icon: pin(sel ? '#16181d' : '#e6007e'), zIndexOffset: sel ? 1000 : 0, keyboard: false }).addTo(map)
      .bindTooltip(`${esc(o.printer_name)} – ${money(o.total)}`);
    m.on('click', () => selectOffer(o.location_id));
    markers.push(m);
  }
  if (state.lat != null) markers.push(L.circleMarker([state.lat, state.lng], { radius: 8, color: '#00a3e0', fillOpacity: .8 }).addTo(map).bindTooltip('Vaše poloha'));
  if (!drawMap.fitted && markers.length) {
    const near = [...list].sort((a, b) => (a.distance_km ?? 0) - (b.distance_km ?? 0)).slice(0, 5).map(o => [o.lat, o.lng]);
    if (state.lat != null) near.push([state.lat, state.lng]);
    if (near.length) { map.fitBounds(near, { padding: [40, 40], maxZoom: 14 }); drawMap.fitted = true; }
  }
}
$$('#sortTabs button').forEach(b => b.onclick = () => {
  $$('#sortTabs button').forEach(x => { x.classList.toggle('active', x === b); x.setAttribute('aria-selected', x === b); });
  state.sort = b.dataset.sort; renderOffers();
});
$('#deadlineFilter').onchange = renderOffers;
$('#radius').onchange = () => { drawMap.fitted = false; renderOffers(); };
$('#city').onchange = () => {
  const c = state.meta.cities.find(x => x.name === $('#city').value);
  if (c) { state.lat = c.lat; state.lng = c.lng; } else { state.lat = null; state.lng = null; }
  drawMap.fitted = false; loadOffers();
};
$('#geo').onclick = () => {
  if (!navigator.geolocation) return toast('Prohlížeč nepodporuje zjištění polohy.', true);
  navigator.geolocation.getCurrentPosition(p => {
    state.lat = p.coords.latitude; state.lng = p.coords.longitude; drawMap.fitted = false; loadOffers();
    toast('Poloha zjištěna.');
  }, () => toast('Polohu se nepodařilo zjistit – vyberte město.', true), { timeout: 8000 });
};
$('#to4').onclick = () => goto(4);

// ---------- krok 4: kontakt, slevy a platba ----------
function renderCustomerBox() {
  const c = state.customer;
  if (!c) {
    $('#customerBox').innerHTML = `<p class="small">Máte účet? <a href="/ucet.html?zpet=${encodeURIComponent('/objednat.html')}">Přihlaste se</a> – předvyplníme údaje a můžete čerpat kredit. Objednat lze i bez účtu.</p>`;
    $('#creditBox').classList.add('hidden');
    return;
  }
  $('#customerBox').innerHTML = `<div class="alert ok small">Přihlášen(a) jako <strong>${esc(c.name || c.email)}</strong>${c.name ? ` (${esc(c.email)})` : ''}${c.student_verified ? ' · <span class="badge cyan">ověřený student</span>' : ''}</div>`;
  if (c.credit > 0) {
    $('#creditBox').classList.remove('hidden');
    $('#creditBox').innerHTML = `<label class="check"><input type="checkbox" id="useCredit"> Použít kredit (max ${num(state.meta.credit_max_pct)} % ceny) – k dispozici <strong>${money(c.credit)}</strong></label>`;
    $('#useCredit').onchange = requote;
  } else $('#creditBox').classList.add('hidden');
}
function enterStep4() {
  if (!state.selected) return goto(3);
  const o = state.selected, s = spec();
  $('#finalHead').innerHTML = `
    <p><strong>${esc(o.printer_name)}</strong> – ${esc(o.location_name)}<br><span class="muted">${esc(o.address)}</span><br>
    Předpokládané vyhotovení: <strong>${o.ready_at ? dShort(o.ready_at) : 'dle dohody'}</strong>
    ${s.deadline ? `<br>Termín odevzdání: <strong>${dShort(s.deadline)}</strong> ${o.meets_deadline === false ? '<span class="badge err">Nestihne termín</span>' : '<span class="badge ok">stihne</span>'}` : ''}</p>
    <p class="small">${esc(specText(s))}</p>
    <ul class="small file-summary">${okFiles().map(f => `<li>${esc(f.name)}${f.participant ? ` <span class="muted">(${esc(f.participant)})</span>` : ''} – ${f.range ? 'strany ' + esc(f.range) : 'celý soubor'}${f.copies ? `, ${copiesWord(Number(f.copies))}` : ''}</li>`).join('')}</ul>`;
  $('#refField').classList.toggle('hidden', !!(state.customer && state.customer.has_orders));
  if (state.refInvalid) $('#refMsg').innerHTML = `<span class="err-text">${esc(state.refInvalid)}</span>`;
  requote();
}
let quoteTimer = null, quoteSeq = 0;
function requote() { clearTimeout(quoteTimer); quoteTimer = setTimeout(runQuote, 350); }
async function runQuote() {
  const o = state.selected;
  if (!o) return;
  const seq = ++quoteSeq;
  const coupon = $('#coupon').value.trim(), referral = $('#referral').value.trim();
  const useCredit = !!($('#useCredit') && $('#useCredit').checked);
  const body = { ...spec(), location_id: o.location_id, email: $('#email').value.trim() || undefined,
    coupon: coupon || undefined, referral: (referral && !($('#refField').classList.contains('hidden'))) ? referral : undefined, use_credit: useCredit || undefined };
  $('#finalSummary').classList.add('loading');
  try {
    let q;
    try { q = await api('/api/quote', { method: 'POST', body }); state.refInvalid = false; }
    catch (e) {
      if (body.referral && e.status === 400 && /doporučení/i.test(e.message)) {
        state.refInvalid = e.message; delete body.referral;
        q = await api('/api/quote', { method: 'POST', body });
      } else throw e;
    }
    if (seq !== quoteSeq) return;
    state.quote = q;
    $('#refMsg').innerHTML = state.refInvalid ? `<span class="err-text">${esc(state.refInvalid)}</span>` : (body.referral && q.welcome_used ? `<span class="ok-text">Sleva za doporučení uplatněna.</span>` : (body.referral ? '<span class="muted">Kód doporučení platí jen pro první objednávku.</span>' : ''));
    const applied = [q.printer_promo, q.platform_promo].find(p => p && p.code && p.code.toUpperCase() === coupon.toUpperCase());
    $('#couponMsg').innerHTML = !coupon ? ''
      : q.coupon_valid === false ? `<span class="err-text">${esc(q.coupon_message || 'Kód není pro tuto objednávku platný (neexistuje, vypršel nebo nesplňuje podmínky).')}</span>`
      : q.coupon_message ? `<span class="warn-text">${esc(q.coupon_message)}</span>`
      : `<span class="ok-text">Kód uplatněn${applied ? ': ' + esc(applied.name) : ''}</span>`;
    $('#coupon').setAttribute('aria-invalid', coupon && !q.coupon_valid ? 'true' : 'false');
    renderSummary(q);
  } catch (e) {
    if (seq !== quoteSeq) return;
    state.quote = null;
    $('#finalSummary').innerHTML = `<div class="alert err">${esc(e.message)}</div>`;
  } finally { if (seq === quoteSeq) $('#finalSummary').classList.remove('loading'); }
}
function line(label, amount, cls = '') { return `<div class="summary-line ${cls}"><span>${label}</span><span>${amount}</span></div>`; }
function renderSummary(q) {
  const m = state.meta, s = spec();
  const rows = [];
  if (q.bw_sheets && q.color_sheets) {
    rows.push(line(`Tisk ČB (${sheetsWord(q.bw_sheets)} × ${num(q.bw_unit_price)} Kč)`, money(q.bw_sheets * q.bw_unit_price)));
    rows.push(line(`Tisk barevně (${sheetsWord(q.color_sheets)} × ${num(q.color_unit_price)} Kč)`, money(q.color_sheets * q.color_unit_price)));
  } else rows.push(line(`Tisk ${q.color_sheets ? 'barevně' : 'ČB'} (${sheetsWord(q.sheets)} × ${num(q.unit_price)} Kč)`, money(q.price_print)));
  if (q.price_binding) rows.push(line(`Vazba – ${esc(m.bindings[s.binding])} (${q.binding_count} × ${num(q.binding_unit_price)} Kč)`, money(q.price_binding)));
  for (const x of q.extras || []) rows.push(line(`${esc(x.label)} (${x.qty} × ${num(x.unit_price)} Kč)`, money(x.price)));
  if (q.price_express) rows.push(line(`Příplatek za rychlost – ${esc(m.speeds[SPEED_KEYS.indexOf(s.speed)])} (+${num(q.express_pct)} %)`, money(q.price_express)));
  if (q.price_min_fill) rows.push(line('Doplatek do minimální objednávky', money(q.price_min_fill)));
  if (q.discount_printer || q.discount_platform) rows.push(line('Mezisoučet', money(q.subtotal), 'sub'));
  if (q.discount_printer) rows.push(line(`Sleva tiskárny${q.printer_promo ? ' – ' + esc(q.printer_promo.name) : ''}`, '−' + money(q.discount_printer), 'disc'));
  const credit = q.credit_used || 0, welcome = q.welcome_used || 0;
  const platform = Math.max(0, Math.round((q.discount_platform - credit - welcome) * 100) / 100);
  if (platform) rows.push(line(`Sleva CMYK.cz${q.platform_promo ? ' – ' + esc(q.platform_promo.name) : ''}`, '−' + money(platform), 'disc'));
  if (welcome) rows.push(line('Sleva za doporučení', '−' + money(welcome), 'disc'));
  if (credit) rows.push(line('Kredit CMYK.cz', '−' + money(credit), 'disc'));
  rows.push(line('Celkem k úhradě', money(q.total), 'total'));
  $('#finalSummary').innerHTML = rows.join('');
}
['#coupon', '#referral', '#email'].forEach(sel => $(sel).addEventListener('input', () => { if (sel === '#referral') state.refInvalid = false; requote(); }));
$('#couponBtn').onclick = () => { clearTimeout(quoteTimer); runQuote(); };
$('#referral').addEventListener('change', () => { const v = $('#referral').value.trim().toUpperCase(); if (v) localStorage.setItem('cmyk_ref', v); });

$('#submit').onclick = async () => {
  const btn = $('#submit');
  if (!state.selected) return goto(3);
  if (state.quote && $('#coupon').value.trim() && !state.quote.coupon_valid) return toast('Slevový kód není platný – opravte jej nebo pole vymažte.', true);
  btn.disabled = true;
  try {
    const referral = $('#referral').value.trim();
    const body = {
      ...spec(), location_id: state.selected.location_id,
      email: $('#email').value.trim(), phone: $('#phone').value.trim(), name: $('#name').value.trim(), note: $('#note').value,
      payment_method: $('input[name=pay]:checked').value, consent: $('#consent').checked, sms: $('#sms').checked,
    };
    const coupon = $('#coupon').value.trim();
    if (coupon) body.coupon = coupon;
    if (referral && !state.refInvalid && !$('#refField').classList.contains('hidden')) body.referral = referral;
    if ($('#useCredit') && $('#useCredit').checked) body.use_credit = true;
    if (state.group) { body.group_code = state.group.code; body.group_token = state.group.token; }
    if (body.deadline && $('#deadlineFilter').checked) body.require_deadline = true;
    const r = await api('/api/orders', { method: 'POST', body });
    location.href = `/objednavka.html?kod=${encodeURIComponent(r.code)}&t=${encodeURIComponent(r.token)}&platba=1`;
  } catch (e) { fail(e); btn.disabled = false; }
};

// ---------- předvyplnění (opakovaná / skupinová objednávka) ----------
function applyPrefill(p) {
  const s = p.spec || {};
  state.files = (p.files || []).map(f => ({ ...f, ok: f.ok !== false,
    range: (s.ranges && s.ranges[f.key]) || '', copies: (s.file_copies && s.file_copies[f.key] != null) ? String(s.file_copies[f.key]) : '' }));
  if (p.group) {
    state.group = p.group;
    $('#groupBanner').innerHTML = `<strong>Skupinová objednávka: ${esc(p.group.name || p.group.code)}</strong> – soubory účastníků jsou načteny, zvolte parametry a tiskárnu.`;
    $('#groupBanner').classList.remove('hidden');
  }
  const setRadio = (name, v) => { const el = v != null && $(`input[name=${name}][value="${CSS.escape(String(v))}"]`); if (el) el.checked = true; };
  setRadio('color', s.color); setRadio('sides', s.sides); setRadio('paper_size', s.paper_size); setRadio('paper_weight', s.paper_weight);
  setRadio('binding', s.binding);
  setRadio('speed', typeof s.speed === 'number' || /^\d$/.test(String(s.speed)) ? SPEED_KEYS[Number(s.speed)] : s.speed);
  if (s.copies) $('#copies').value = s.copies;
  if (s.thesis) { $('#thesis').checked = true; $('#thesisOpts').classList.remove('hidden'); }
  for (const [k, q] of Object.entries(s.extras || {})) {
    const cb = $(`#xc_${CSS.escape(k)}`); if (!cb) continue;
    cb.checked = true; const qi = $(`#xq_${CSS.escape(k)}`); qi.disabled = false; qi.value = q; qi.dataset.touched = '1';
  }
  if (s.location_id) state.prefillLocation = Number(s.location_id);
  renderFiles();
}

// ---------- init ----------
(async () => {
  const ref = new URLSearchParams(location.search).get('ref');
  if (ref && /^[A-Za-z0-9-]{3,32}$/.test(ref)) localStorage.setItem('cmyk_ref', ref.toUpperCase());
  await renderChrome();
  const [meta, me] = await Promise.all([api('/api/meta'), api('/api/customer/me').catch(() => ({ customer: null }))]);
  state.meta = meta; state.customer = me.customer;
  renderParams();
  $('#city').innerHTML = '<option value="">– vyberte město –</option>' + meta.cities.map(c => `<option>${esc(c.name)}</option>`).join('');
  const c = meta.cities[0];
  $('#city').value = c.name; state.lat = c.lat; state.lng = c.lng;
  const storedRef = localStorage.getItem('cmyk_ref');
  if (storedRef) $('#referral').value = storedRef;
  if (state.customer) {
    const cu = state.customer;
    $('#email').value = cu.email || ''; $('#phone').value = cu.phone || ''; $('#name').value = cu.name || '';
    $('#sms').checked = !!cu.notify_sms;
    if (cu.referral_code && storedRef && cu.referral_code.toUpperCase() === storedRef.toUpperCase()) $('#referral').value = '';
  }
  renderCustomerBox();
  let prefill = null;
  try { prefill = JSON.parse(sessionStorage.getItem('cmyk_prefill') || 'null'); } catch { /* poškozená data */ }
  sessionStorage.removeItem('cmyk_prefill');
  if (prefill && Array.isArray(prefill.files) && prefill.files.length) {
    applyPrefill(prefill);
    goto(2);
  } else {
    renderFiles();
    goto(1);
  }
})().catch(fail);
