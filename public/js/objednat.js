'use strict';
const state = { files: [], meta: null, offers: [], sort: 'distance', selected: null, lat: null, lng: null };
let map, markers = [];

function goto(n) {
  $$('section[data-step]').forEach(s => s.classList.toggle('hidden', s.dataset.step !== String(n)));
  $$('#wsteps span').forEach(s => { const k = +s.dataset.s; s.className = k === n ? 'active' : (k < n ? 'done' : ''); });
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (n === 2) updateSpecSummary();
  if (n === 3) { setTimeout(() => map && map.invalidateSize(), 50); loadOffers(); }
  if (n === 4) renderFinal();
}
$$('[data-back]').forEach(b => b.onclick = () => goto(+b.dataset.back));

// ---------- krok 1 ----------
const pagesWord = n => `${n} ${n === 1 ? 'strana' : (n >= 2 && n <= 4 ? 'strany' : 'stran')}`;
const okFiles = () => state.files.filter(f => f.ok);
function renderFiles() {
  $('#fileList').innerHTML = state.files.map((f, i) => `<div class="file-item">
    <span>${f.ok ? '📄' : '⚠️'}</span>
    <div class="name">${esc(f.name)}${f.ok ? '' : `<div class="small" style="color:var(--err)">${esc(f.error)}</div>`}</div>
    ${f.ok ? `<span class="badge cyan">${pagesWord(f.pages)}</span>
      <a class="btn small" href="/api/uploads/${f.key}/pdf" target="_blank">Náhled PDF</a>` : ''}
    <button class="btn small danger" data-rm="${i}" title="Odebrat">✕</button></div>`).join('');
  $$('[data-rm]').forEach(b => b.onclick = () => { state.files.splice(+b.dataset.rm, 1); renderFiles(); });
  const pages = okFiles().reduce((s, f) => s + f.pages, 0);
  const n = okFiles().length;
  $('#pageTotal').textContent = pages ? `Celkem ${pagesWord(pages)} v ${n} ${n === 1 ? 'souboru' : 'souborech'}.` : '';
  $('#to2').disabled = !pages;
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
    state.files = [...okFiles(), ...res];
    renderFiles();
    const bad = res.filter(f => !f.ok);
    for (const f of bad) toast(`${f.name}: ${f.error}`, true);
  } catch (e) { fail(e); } finally { $('#uploading').classList.add('hidden'); }
}
const drop = $('#drop'), input = $('#fileInput');
drop.onclick = () => input.click();
input.onchange = () => { uploadFiles([...input.files]); input.value = ''; };
drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); uploadFiles([...e.dataTransfer.files]); };
$('#to2').onclick = () => goto(2);

// ---------- krok 2 ----------
function spec() {
  const v = n => ($(`input[name=${n}]:checked`) || {}).value;
  return {
    files: okFiles().map(f => f.key),
    color: v('color'), sides: v('sides'), paper_size: v('paper_size'), paper_weight: Number(v('paper_weight')),
    binding: v('binding'), copies: Math.min(500, Math.max(1, parseInt($('#copies').value, 10) || 1)), express: $('#express').checked,
  };
}
function specText(s) {
  const pages = okFiles().reduce((a, f) => a + f.pages, 0);
  const m = state.meta;
  return `${pagesWord(pages)} × ${s.copies} ${s.copies === 1 ? 'kopie' : 'kopií'} · ${s.paper_size} ${s.paper_weight} g/m² · ${m.colors[s.color]} · ${m.sides[s.sides]} · ${m.bindings[s.binding]}${s.express ? ' · EXPRES' : ''}`;
}
function updateSpecSummary() { $('#specSummary').textContent = specText(spec()); }
document.addEventListener('change', e => { if (e.target.closest('section[data-step="2"]')) updateSpecSummary(); });
$('#copies').oninput = () => {
  if ((parseInt($('#copies').value, 10) || 0) > 500) { $('#copies').value = 500; toast('Maximální počet kopií je 500.', true); }
  updateSpecSummary();
};
$('#to3').onclick = () => goto(3);

// ---------- krok 3 ----------
async function loadOffers() {
  $('#offers').innerHTML = '<div class="card muted">Hledám nabídky…</div>';
  try {
    const r = await api('/api/offers', { method: 'POST', body: { ...spec(), lat: state.lat, lng: state.lng } });
    state.offers = r.offers;
    if (state.selected && !state.offers.find(o => o.location_id === state.selected.location_id)) state.selected = null;
    if (state.selected) state.selected = state.offers.find(o => o.location_id === state.selected.location_id);
    renderOffers();
  } catch (e) { fail(e); }
}
function inRadius() {
  const r = Number($('#radius').value);
  if (!r || state.lat == null) return state.offers;
  return state.offers.filter(o => o.distance_km != null && o.distance_km <= r);
}
function sortedOffers() {
  const list = [...inRadius()];
  const t = o => o.ready_at ? new Date(o.ready_at).getTime() : Infinity;
  if (state.sort === 'price') list.sort((a, b) => a.total - b.total || (a.distance_km ?? 0) - (b.distance_km ?? 0));
  else if (state.sort === 'speed') list.sort((a, b) => t(a) - t(b) || a.total - b.total);
  else list.sort((a, b) => (a.distance_km ?? 1e9) - (b.distance_km ?? 1e9) || a.total - b.total);
  return list;
}
function renderOffers() {
  const list = sortedOffers();
  if (!list.length) {
    $('#offers').innerHTML = state.offers.length ? `<div class="alert warn">V zadané vzdálenosti nenabízí zvolenou kombinaci žádná tiskárna (nejbližší je ${num(Math.min(...state.offers.map(o => o.distance_km ?? Infinity)))} km). Zvětšete okruh hledání.</div>` : `<div class="alert warn">Pro zvolenou kombinaci (${esc(specText(spec()))}) nenabízí žádná tiskárna tisk. Zkuste změnit parametry – např. gramáž, formát nebo expres.</div>`;
  } else {
    const minPrice = Math.min(...list.map(o => o.total));
    const minTime = Math.min(...list.map(o => o.ready_at ? new Date(o.ready_at).getTime() : Infinity));
    const minDist = Math.min(...list.map(o => o.distance_km ?? Infinity));
    $('#offers').innerHTML = list.slice(0, 30).map(o => `<div class="offer ${state.selected && state.selected.location_id === o.location_id ? 'selected' : ''}" data-loc="${o.location_id}">
      <div>
        <strong>${esc(o.printer_name)}</strong> <span class="muted">· ${esc(o.location_name)}</span><br>
        <span class="small">${esc(o.address)}${o.distance_km != null ? ` · <strong>${num(o.distance_km)} km</strong>` : ''}</span>
        <div class="small">Hotovo: <strong>${o.ready_at ? dShort(o.ready_at) : 'dle dohody'}</strong></div>
        <div class="tags">
          ${o.open_now ? '<span class="badge ok">otevřeno</span>' : '<span class="badge">nyní zavřeno</span>'}
          ${o.total === minPrice ? '<span class="badge mag">nejlevnější</span>' : ''}
          ${o.ready_at && new Date(o.ready_at).getTime() === minTime ? '<span class="badge cyan">nejrychlejší</span>' : ''}
          ${o.distance_km != null && o.distance_km === minDist ? '<span class="badge warn">nejblíže</span>' : ''}
        </div>
      </div>
      <div><div class="price">${money(o.total)}</div><div class="muted small right">${num(o.unit_price)} Kč/list</div></div>
    </div>`).join('');
    $$('.offer').forEach(el => el.onclick = () => selectOffer(+el.dataset.loc));
  }
  drawMap(list);
  $('#to4').disabled = !state.selected;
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
    const m = L.marker([o.lat, o.lng], { icon: pin(sel ? '#16181d' : '#e6007e'), zIndexOffset: sel ? 1000 : 0 }).addTo(map)
      .bindTooltip(`${esc(o.printer_name)} – ${money(o.total)}`);
    m.on('click', () => selectOffer(o.location_id));
    markers.push(m);
  }
  if (state.lat != null) markers.push(L.circleMarker([state.lat, state.lng], { radius: 8, color: '#00a3e0', fillOpacity: .8 }).addTo(map).bindTooltip('Vaše poloha'));
  if (!drawMap.fitted && markers.length) {
    const near = sortedOffersByDistance(list).slice(0, 5).map(o => [o.lat, o.lng]);
    if (state.lat != null) near.push([state.lat, state.lng]);
    map.fitBounds(near, { padding: [40, 40], maxZoom: 14 });
    drawMap.fitted = true;
  }
}
const sortedOffersByDistance = l => [...l].sort((a, b) => (a.distance_km ?? 0) - (b.distance_km ?? 0));
$$('#sortTabs button').forEach(b => b.onclick = () => {
  $$('#sortTabs button').forEach(x => x.classList.remove('active')); b.classList.add('active');
  state.sort = b.dataset.sort; renderOffers();
});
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

// ---------- krok 4 ----------
function renderFinal() {
  const o = state.selected, s = spec();
  if (!o) return goto(3);
  $('#finalSummary').innerHTML = `
    <p><strong>${esc(o.printer_name)}</strong> – ${esc(o.location_name)}<br><span class="muted">${esc(o.address)}</span><br>
    Předpokládané vyhotovení: <strong>${o.ready_at ? dShort(o.ready_at) : 'dle dohody'}</strong></p>
    <p class="small">${esc(specText(s))}<br>Soubory: ${okFiles().map(f => esc(f.name)).join(', ')}</p>
    <div class="summary-line"><span>Tisk (${o.sheets} listů × ${num(o.unit_price)} Kč)</span><span>${money(o.price_print)}</span></div>
    ${o.price_binding ? `<div class="summary-line"><span>Vazba (${s.copies} × ${num(o.binding_unit_price)} Kč)</span><span>${money(o.price_binding)}</span></div>` : ''}
    ${o.price_express ? `<div class="summary-line"><span>Příplatek expres</span><span>${money(o.price_express)}</span></div>` : ''}
    ${o.price_min_fill ? `<div class="summary-line"><span>Doplatek do minimální objednávky</span><span>${money(o.price_min_fill)}</span></div>` : ''}
    <div class="summary-line total"><span>Celkem k úhradě</span><span>${money(o.total)}</span></div>`;
}
$('#submit').onclick = async () => {
  const btn = $('#submit');
  btn.disabled = true;
  try {
    const r = await api('/api/orders', { method: 'POST', body: {
      ...spec(), location_id: state.selected.location_id,
      email: $('#email').value, phone: $('#phone').value, name: $('#name').value, note: $('#note').value,
      payment_method: $('input[name=pay]:checked').value, consent: $('#consent').checked,
    } });
    location.href = `/objednavka.html?kod=${r.code}&t=${r.token}&platba=1`;
  } catch (e) { fail(e); btn.disabled = false; }
};

// ---------- init ----------
(async () => {
  await renderChrome();
  state.meta = await api('/api/meta');
  $('#weights').innerHTML = state.meta.paper_weights.map((w, i) => `<label><input type="radio" name="paper_weight" value="${w}" ${i === 0 ? 'checked' : ''}><span>${w} g${w === 80 ? ' (běžný)' : w <= 120 ? ' (lepší)' : ''}</span></label>`).join('');
  $('#city').innerHTML = '<option value="">– vyberte město –</option>' + state.meta.cities.map(c => `<option>${esc(c.name)}</option>`).join('');
  const c = state.meta.cities[0];
  $('#city').value = c.name; state.lat = c.lat; state.lng = c.lng;
  updateSpecSummary();
  goto(1);
})().catch(fail);
