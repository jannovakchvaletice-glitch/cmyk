'use strict';
const express = require('express');
const path = require('node:path');
const { loadUser } = require('./src/auth');
const { loadCustomer } = require('./src/customers');
const { HttpError } = require('./src/util');

const app = express();
app.disable('x-powered-by');
// důvěřujeme jen reverzní proxy na stejném stroji (nginx); jinak by šlo IP v auditu podvrhnout
app.set('trust proxy', process.env.TRUST_PROXY || false); // za reverzní proxy nastavit TRUST_PROXY=loopback
app.use(express.json({ limit: '1mb' }));
app.use(loadUser);
app.use(loadCustomer);
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// Ochrana proti CSRF: změnové požadavky na API musí být JSON nebo multipart ze stejného původu.
app.use('/api', (req, _res, next) => {
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
    const ct = String(req.headers['content-type'] || '');
    const hasBody = Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding'];
    const okType = ct.startsWith('application/json') || ct.startsWith('multipart/form-data');
    // formulářové typy (urlencoded, text/plain) odmítáme vždy; bez těla je přípustný chybějící content-type (např. DELETE)
    if ((ct && !okType) || (hasBody && !okType)) return next(new HttpError(415, 'Nepodporovaný typ požadavku.'));
    const origin = req.headers.origin;
    if (origin) {
      let host = null;
      try { host = new URL(origin).host; } catch { /* neplatná hlavička Origin */ }
      if (host !== req.headers.host) return next(new HttpError(403, 'Požadavek z cizího původu.'));
    }
  }
  next();
});

app.use('/api', require('./src/routes/public'));
app.use('/api/auth', require('./src/routes/auth'));
app.use('/api/customer', require('./src/routes/customer'));
app.use('/api/printer', require('./src/routes/printer'));
app.use('/api/admin', require('./src/routes/admin'));
app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Neznámý požadavek.')));

app.use('/vendor/leaflet', express.static(path.join(__dirname, 'node_modules/leaflet/dist')));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  let status = err.status || err.statusCode || 500;
  let message = err.message;
  if (err.code === 'LIMIT_FILE_SIZE') { status = 413; message = 'Soubor je příliš velký (max. 50 MB).'; }
  else if (err.code === 'LIMIT_FILE_COUNT') { status = 400; message = 'Najednou lze nahrát nejvýše 10 souborů.'; }
  else if (err.type === 'entity.parse.failed') { status = 400; message = 'Neplatný formát dat.'; }
  else if (status >= 500) { console.error(err); message = 'Došlo k chybě serveru.'; }
  if (req.path.startsWith('/api')) res.status(status).json({ error: message });
  else res.status(status).send(message);
});

if (require.main === module) {
  if (process.env.SEED_ON_START !== '0') require('./src/seed').seedIfEmpty();
  if (process.env.SCHEDULER !== '0') require('./src/scheduler').start();
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => console.log(`CMYK.cz demo běží na http://localhost:${port}`));
}

module.exports = app;
