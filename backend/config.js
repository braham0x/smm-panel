'use strict';
// All configuration comes from environment variables. Nothing secret lives here.
// Copy .env.example to .env and fill in the real values on the server.

const path = require('node:path');

function envInt(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function envFloat(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

const config = {
  // Port the backend listens on.
  port: envInt('PORT', 4000),

  // Wholesale supplier. Default: JustAnotherPanel (justanotherpanel.com).
  // Switching supplier is a one-line change: set SUPPLIER_API_URL.
  supplierName: process.env.SUPPLIER_NAME || 'justanotherpanel',
  supplierApiUrl: process.env.SUPPLIER_API_URL || 'https://justanotherpanel.com/api/v2',
  // API key ONLY from the environment. Never hardcode it, never commit it.
  supplierApiKey: process.env.SUPPLIER_API_KEY || '',
  // 'form' = classic Perfect Panel (form-encoded POST). 'json' = panels that
  // take a JSON body (e.g. justanotherpanel.live uses /api/public/v2 + JSON).
  supplierApiFormat: (process.env.SUPPLIER_API_FORMAT || 'form').toLowerCase() === 'json' ? 'json' : 'form',
  supplierTimeoutMs: envInt('SUPPLIER_TIMEOUT_MS', 15000),

  // Retail pricing: Naira price = USD rate x MARKUP_MULTIPLIER x USD_NGN_RATE,
  // rounded up to the nearest PRICE_ROUND_NGN.
  // USD_NGN_RATE is a placeholder — update it to the current rate.
  markupMultiplier: envFloat('MARKUP_MULTIPLIER', 2.0),
  usdNgnRate: envFloat('USD_NGN_RATE', 1500),
  priceRoundNgn: envInt('PRICE_ROUND_NGN', 10),

  // How long a synced supplier catalogue is reused before re-fetching.
  servicesCacheTtlMs: envInt('SERVICES_CACHE_TTL_MS', 10 * 60 * 1000),

  // Which origins may call this backend from the browser. '*' while testing;
  // set to the panel site's origin in production.
  corsOrigin: process.env.CORS_ORIGIN || '*',

  // Local order records live here (JSON files, no database needed).
  dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
};

module.exports = config;
