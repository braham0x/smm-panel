'use strict';
/**
 * SMM Panel backend — bridges the static storefront to a wholesale supplier.
 *
 * The storefront (a static page) can never hold the supplier API key, so this
 * small server sits between them:
 *   Customer -> panel site -> this backend -> supplier /api/v2
 *
 * Endpoints (all JSON):
 *   GET  /api/health            server + supplier config status (no key)
 *   GET  /api/services          synced supplier catalogue, Naira prices applied
 *   GET  /api/balance           supplier wallet balance
 *   POST /api/orders            {service, link, quantity, contact?} -> order
 *   GET  /api/orders/:id        live status from the supplier
 *   POST /api/orders/:id/cancel
 *   POST /api/orders/:id/refill
 *
 * Orders are stored locally in data/orders.json: our order id (SMM-XXXXXX)
 * mapped to the supplier order id. If the supplier is unreachable or returns
 * an error, the endpoint fails with a clear error — never a fake success.
 * Zero dependencies: runs with plain `node server.js`.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { SupplierClient, SupplierError } = require('./supplier');
const config = require('./config');

const ORDERS_FILE = path.join(config.dataDir, 'orders.json');
const SERVICES_CACHE_FILE = path.join(config.dataDir, 'services-cache.json');
const MAX_BODY_BYTES = 64 * 1024;

fs.mkdirSync(config.dataDir, { recursive: true });

// ---------- helpers ----------

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': config.corsOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...corsHeaders(),
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function loadOrders() {
  try {
    const data = JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveOrders(orders) {
  fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2));
}

function newOrderId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return 'SMM-' + s;
}

// Returns a client, or null when no API key is configured yet.
function supplierOrNull() {
  if (!config.supplierApiKey) return null;
  return new SupplierClient({
    apiUrl: config.supplierApiUrl,
    apiKey: config.supplierApiKey,
    format: config.supplierApiFormat,
    timeoutMs: config.supplierTimeoutMs,
  });
}

function notConfiguredError() {
  return Object.assign(
    new Error('Supplier not configured: set SUPPLIER_API_KEY on the backend.'),
    { status: 503 }
  );
}

// ---------- pricing ----------

function priceNgn(rateUsd) {
  const raw = rateUsd * config.markupMultiplier * config.usdNgnRate;
  const step = config.priceRoundNgn;
  return Math.max(step, Math.ceil(raw / step) * step);
}

function withMarkup(svc) {
  const rateUsd = Number.parseFloat(svc.rate);
  return {
    service: Number(svc.service),
    name: String(svc.name ?? ''),
    category: String(svc.category ?? ''),
    type: String(svc.type ?? ''),
    rateUsd: Number.isFinite(rateUsd) ? rateUsd : 0,
    rateNgn: Number.isFinite(rateUsd) ? priceNgn(rateUsd) : 0,
    min: Number.parseInt(svc.min, 10) || 0,
    max: Number.parseInt(svc.max, 10) || 0,
    refill: svc.refill === true || svc.refill === '1' || svc.refill === 1,
    cancel: svc.cancel === true || svc.cancel === '1' || svc.cancel === 1,
    dripfeed: svc.dripfeed === true || svc.dripfeed === '1' || svc.dripfeed === 1,
  };
}

// ---------- supplier catalogue (cached) ----------

async function getServices(force = false) {
  if (!force) {
    try {
      const cached = JSON.parse(fs.readFileSync(SERVICES_CACHE_FILE, 'utf8'));
      if (
        cached && Array.isArray(cached.services) &&
        Date.now() - cached.fetchedAt < config.servicesCacheTtlMs
      ) {
        return cached.services;
      }
    } catch {
      // No usable cache — fetch from the supplier below.
    }
  }
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  const raw = await supplier.services();
  if (!Array.isArray(raw)) {
    throw new SupplierError('Supplier returned an unexpected services response', 502);
  }
  const services = raw.map(withMarkup);
  try {
    fs.writeFileSync(SERVICES_CACHE_FILE, JSON.stringify({ fetchedAt: Date.now(), services }, null, 2));
  } catch {
    // Cache write failure is not fatal.
  }
  return services;
}

// ---------- validation ----------

function validateOrderInput(body, services) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object.');
  }
  const serviceId = Number.parseInt(body.service, 10);
  if (!Number.isInteger(serviceId)) {
    throw badRequest('service must be a service id number.');
  }
  const svc = services.find((s) => s.service === serviceId);
  if (!svc) throw badRequest(`Unknown service id ${serviceId}.`);
  const link = typeof body.link === 'string' ? body.link.trim() : '';
  if (!link) throw badRequest('link is required.');
  if (link.length > 2048) throw badRequest('link is too long.');
  if (!/^(@[A-Za-z0-9._-]+|https?:\/\/\S+)$/.test(link)) {
    throw badRequest('link must be a full URL (https://...) or an @username.');
  }
  const quantity = Number.parseInt(body.quantity, 10);
  if (!Number.isInteger(quantity)) {
    throw badRequest('quantity must be a whole number.');
  }
  if (quantity < svc.min || quantity > svc.max) {
    throw badRequest(`quantity must be between ${svc.min} and ${svc.max} for this service.`);
  }
  return { svc, link, quantity };
}

function findOrderOr404(id) {
  const orders = loadOrders();
  const rec = orders.find((o) => o.id === id);
  if (!rec) throw Object.assign(new Error(`Order ${id} not found.`), { status: 404 });
  return { orders, rec };
}

// ---------- request body ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw badRequest('Request body must be valid JSON.');
  }
}

// ---------- route handlers ----------

async function handleHealth(_req, res) {
  sendJson(res, 200, {
    ok: true,
    service: 'smm-panel-backend',
    supplier: {
      name: config.supplierName,
      apiUrl: config.supplierApiUrl,
      format: config.supplierApiFormat,
      configured: Boolean(config.supplierApiKey),
    },
  });
}

async function handleServices(_req, res) {
  const services = await getServices();
  sendJson(res, 200, { services, currency: 'NGN', fetchedAt: new Date().toISOString() });
}

async function handleBalance(_req, res) {
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  const result = await supplier.balance();
  sendJson(res, 200, result);
}

async function handleCreateOrder(req, res) {
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  const body = await readJsonBody(req);
  const services = await getServices();
  const { svc, link, quantity } = validateOrderInput(body, services);

  const placed = await supplier.add(svc.service, link, quantity);
  if (!placed || placed.order === undefined) {
    throw new SupplierError('Supplier did not return an order id', 502);
  }
  const chargeUsd = placed.charge !== undefined
    ? Number.parseFloat(placed.charge)
    : (svc.rateUsd * quantity) / 1000;

  const record = {
    id: newOrderId(),
    supplierOrderId: Number(placed.order),
    service: svc.service,
    serviceName: svc.name,
    link,
    quantity,
    chargeUsd: Number.isFinite(chargeUsd) ? chargeUsd : null,
    chargeNgn: Number.isFinite(chargeUsd) ? priceNgn(chargeUsd) : null,
    status: 'Pending',
    remains: quantity,
    startCount: null,
    contact: typeof body.contact === 'string' ? body.contact.slice(0, 200) : null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const orders = loadOrders();
  orders.push(record);
  saveOrders(orders);
  sendJson(res, 201, record);
}

async function handleGetOrder(_req, res, id) {
  const { orders, rec } = findOrderOr404(id);
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  const st = await supplier.status(rec.supplierOrderId);
  if (st.status) rec.status = st.status;
  if (st.remains !== undefined) rec.remains = Number(st.remains);
  if (st.start_count !== undefined) rec.startCount = Number(st.start_count);
  if (st.charge !== undefined) rec.chargeUsd = Number.parseFloat(st.charge);
  rec.updatedAt = new Date().toISOString();
  saveOrders(orders);
  sendJson(res, 200, rec);
}

async function handleCancelOrder(_req, res, id) {
  const { orders, rec } = findOrderOr404(id);
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  await supplier.cancel(rec.supplierOrderId);
  rec.status = 'Canceled';
  rec.remains = 0;
  rec.updatedAt = new Date().toISOString();
  saveOrders(orders);
  sendJson(res, 200, rec);
}

async function handleRefillOrder(_req, res, id) {
  const { orders, rec } = findOrderOr404(id);
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  const result = await supplier.refill(rec.supplierOrderId);
  if (result.refill !== undefined) rec.refillOrderId = Number(result.refill);
  rec.updatedAt = new Date().toISOString();
  saveOrders(orders);
  sendJson(res, 200, rec);
}

// ---------- router ----------

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      return res.end();
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (req.method === 'GET' && p === '/') {
      return sendJson(res, 200, {
        ok: true,
        service: 'smm-panel-backend',
        endpoints: [
          'GET /api/health', 'GET /api/services', 'GET /api/balance',
          'POST /api/orders', 'GET /api/orders/:id',
          'POST /api/orders/:id/cancel', 'POST /api/orders/:id/refill',
        ],
      });
    }
    // NOTE: handlers must be awaited (not just returned) so a rejection
    // thrown inside one is caught by the try/catch below. `return
    // handleX()` without await would let the rejection crash the process.
    if (req.method === 'GET' && p === '/api/health') { await handleHealth(req, res); return; }
    if (req.method === 'GET' && p === '/api/services') { await handleServices(req, res); return; }
    if (req.method === 'GET' && p === '/api/balance') { await handleBalance(req, res); return; }
    if (req.method === 'POST' && p === '/api/orders') { await handleCreateOrder(req, res); return; }

    const orderMatch = p.match(/^\/api\/orders\/([^/]+)(?:\/(cancel|refill))?$/);
    if (orderMatch) {
      const id = decodeURIComponent(orderMatch[1]);
      if (req.method === 'GET' && !orderMatch[2]) { await handleGetOrder(req, res, id); return; }
      if (req.method === 'POST' && orderMatch[2] === 'cancel') { await handleCancelOrder(req, res, id); return; }
      if (req.method === 'POST' && orderMatch[2] === 'refill') { await handleRefillOrder(req, res, id); return; }
    }

    return sendError(res, 404, `No such endpoint: ${req.method} ${p}`);
  } catch (err) {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    const message = err && err.message ? err.message : 'Internal server error';
    // Never log or return the API key; error messages here never contain it.
    console.error(`[backend] ${req.method} ${req.url} -> ${status} ${message}`);
    sendError(res, status, message);
  }
});

server.listen(config.port, '127.0.0.1', () => {
  console.log(`[backend] listening on http://127.0.0.1:${config.port}`);
  console.log(`[backend] supplier: ${config.supplierName} (${config.supplierApiUrl}, format=${config.supplierApiFormat})`);
  console.log(`[backend] supplier API key configured: ${config.supplierApiKey ? 'yes' : 'NO — set SUPPLIER_API_KEY'}`);
});
