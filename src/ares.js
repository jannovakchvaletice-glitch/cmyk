'use strict';
// Napojení na ARES (Administrativní registr ekonomických subjektů), REST API v3.
// https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/{ico}
const { validIco } = require('./util');

const ARES_URL = 'https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/';

async function lookupIco(ico) {
  ico = String(ico || '').replace(/\s+/g, '');
  if (!validIco(ico)) return { ok: false, error: 'IČO nemá platný formát (8 číslic, kontrolní součet).' };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const res = await fetch(ARES_URL + ico, { headers: { accept: 'application/json' }, signal: ctrl.signal });
    clearTimeout(t);
    if (res.status === 404) return { ok: false, error: 'Subjekt s tímto IČO nebyl v ARES nalezen.' };
    if (!res.ok) throw new Error('ARES HTTP ' + res.status);
    const j = await res.json();
    const s = j.sidlo || {};
    return {
      ok: true,
      source: 'ares',
      ico,
      dic: j.dic || null,
      name: j.obchodniJmeno,
      legal_address: s.textovaAdresa || [s.nazevUlice, s.cisloDomovni, s.nazevObce, s.psc].filter(Boolean).join(' '),
      street: [s.nazevUlice || s.nazevObce, [s.cisloDomovni, s.cisloOrientacni].filter(Boolean).join('/')].filter(Boolean).join(' '),
      city: s.nazevObce || null,
      zip: s.psc ? String(s.psc) : null,
    };
  } catch (e) {
    // ARES je nedostupný (síť, výpadek) – v demo režimu umožníme pokračovat s ručním vyplněním.
    return { ok: false, unavailable: true, error: 'ARES je momentálně nedostupný. Údaje vyplňte ručně; ověření proběhne dodatečně.' };
  }
}

module.exports = { lookupIco };
