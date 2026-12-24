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
 *   POST /api/wallet/fund/card            {customerId, email, amountNgn}
 *                                          -> Paystack hosted checkout URL
 *   POST /api/wallet/fund/virtual-account {customerId, email, firstName?, lastName?, phone?}
 *                                          -> customer's permanent DVA number
 *   GET  /api/wallet/:customerId          wallet balance (NGN + kobo) + history
 *   POST /api/paystack/webhook            Paystack events (HMAC-verified);
 *                                          charge.success credits the wallet
 *   POST /api/wallet/fund/crypto          {customerId, email, amountUsd|amountNgn,
 *                                           network: bep20|polygon|solana}
 *                                          -> unique-amount USDT invoice
 *   GET  /api/wallet/fund/crypto/:id      invoice status (pending/detected/paid)
 *   POST /api/support/tickets             {name, email, orderId?, category, message}
 *                                          -> ticket + instant FAQ auto-reply
 *   GET  /api/support/tickets/:id?email=  customer status lookup (id + email)
 *   GET  /api/admin/support/tickets       admin list (ADMIN_TOKEN bearer)
 *   GET  /api/admin/support/tickets/:id   admin read one
 *   PATCH /api/admin/support/tickets/:id  admin reply / status / priority
 *
 * Orders are stored locally in data/orders.json: our order id (SMM-XXXXXX)
 * mapped to the supplier order id. If the supplier is unreachable or returns
 * an error, the endpoint fails with a clear error — never a fake success.
 * Zero dependencies: runs with plain `node server.js`.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { SupplierClient, SupplierError } = require('./supplier');
const { PaystackClient, verifyWebhookSignature } = require('./paystack');
const { WalletStore, publicWallet } = require('./wallet');
const { makeNotifier } = require('./notify');
const { CryptoPayments } = require('./crypto');
const { SupportTickets, CATEGORIES, isAdminToken } = require('./support');
const config = require('./config');

const walletStore = new WalletStore(config.dataDir);
const notifier = makeNotifier({
  botToken: config.telegramBotToken,
  chatId: config.telegramChatId,
});
const cryptoPayments = new CryptoPayments({
  dataDir: config.dataDir,
  addresses: config.usdtAddresses,
  walletStore,
  notifier,
  chains: Object.fromEntries(Object.keys(config.usdtAddresses).map((k) => [k, {
    rpcUrls: config.cryptoRpcUrls[k].length ? config.cryptoRpcUrls[k] : undefined,
    confirmations: config.cryptoConfirmations[k],
  }])),
  expiryMinutes: config.cryptoInvoiceExpiryMinutes,
  pollIntervalMs: config.cryptoPollIntervalMs,
  usdNgnRate: config.usdNgnRate,
});

const supportTickets = new SupportTickets({
  dataDir: config.dataDir,
  notifier,
  rateLimitPerHour: config.supportRateLimitPerHour,
});

const ORDERS_FILE = path.join(config.dataDir, 'orders.json');
const SERVICES_CACHE_FILE = path.join(config.dataDir, 'services-cache.json');
const MAX_BODY_BYTES = 64 * 1024;

fs.mkdirSync(config.dataDir, { recursive: true });

// ---------- helpers ----------

const ALLOWED_ORIGINS = String(config.corsOrigin || '')
  .split(',').map((x) => x.trim()).filter(Boolean);
function corsHeaders(req) {
  const origin = req && req.headers && req.headers.origin;
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token, Idempotency-Key',
    'Vary': 'Origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
  };
  // Never '*' in production config default; reflect only allowlisted origins.
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  } else if (ALLOWED_ORIGINS.includes('*') && process.env.NODE_ENV !== 'production') {
    headers['Access-Control-Allow-Origin'] = '*';
  }
  return headers;
}

// Simple in-memory per-IP rate limiter (single-instance backend).
const rateBuckets = new Map();
function rateLimit(req, bucket, limit, windowMs) {
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  const key = bucket + ':' + ip;
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    throw Object.assign(new Error('Too many requests. Try again later.'),
      { status: 429, retryAfter: Math.ceil((windowMs - (now - hits[0])) / 1000) });
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 10000) { // bound memory under IP-spray
    for (const [k, v] of rateBuckets) if (!v.length || now - v[v.length-1] > windowMs) rateBuckets.delete(k);
  }
}
function isAdminRequest(req) {
  if (!config.adminToken || config.adminToken.length < 16) return false;
  const auth = req.headers.authorization || '';
  const provided = auth.startsWith('Bearer ') ? auth.slice(7) : req.headers['x-admin-token'];
  return isAdminToken(provided, config.adminToken);
}

function sendJson(res, status, obj, req) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...corsHeaders(req),
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, status, message, req) {
  sendJson(res, status, { error: message }, req);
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
  const tmp = ORDERS_FILE + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(orders, null, 2));
  fs.renameSync(tmp, ORDERS_FILE);
}

function newOrderId(existing) {
  for (let i = 0; i < 20; i++) {
    const id = 'ZRV-' + crypto.randomBytes(6).toString('hex').toUpperCase();
    if (!existing || !existing.some((o) => o.id === id)) return id;
  }
  throw new Error('Could not allocate order id');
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

function paystackOrNull() {
  if (!config.paystackSecretKey) return null;
  return new PaystackClient({
    secretKey: config.paystackSecretKey,
    baseUrl: config.paystackBaseUrl,
  });
}

function paystackNotConfiguredError() {
  return Object.assign(
    new Error('Paystack not configured: set PAYSTACK_SECRET_KEY on the backend.'),
    { status: 503 }
  );
}

function validateCustomerId(v) {
  const id = typeof v === 'string' ? v.trim() : '';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id) ||
      ['__proto__', 'constructor', 'prototype'].includes(id.toLowerCase())) {
    throw badRequest('customerId is required (letters, numbers, . _ - ; max 64 chars).');
  }
  return id;
}

function validateEmail(v) {
  const email = typeof v === 'string' ? v.trim() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw badRequest('A valid email is required.');
  }
  return email;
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
  const serviceId = typeof body.service === 'number' ? body.service
    : (/^\d+$/.test(String(body.service || '').trim()) ? Number(body.service) : NaN);
  if (!Number.isInteger(serviceId) || serviceId <= 0) {
    throw badRequest('service must be a service id number.');
  }
  const svc = services.find((s) => s.service === serviceId);
  if (!svc) throw badRequest(`Unknown service id ${serviceId}.`);
  const link = typeof body.link === 'string' ? body.link.trim() : '';
  if (!link) throw badRequest('link is required.');
  if (link.length > 2048) throw badRequest('link is too long.');
  if (!/^@[A-Za-z0-9._-]+$/.test(link)) {
    let u;
    try { u = new URL(link); } catch { throw badRequest('link must be a full URL (https://...) or an @username.'); }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password ||
        /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/i.test(u.hostname)) {
      throw badRequest('link must be a public http(s) URL or an @username.');
    }
  }
  const quantity = typeof body.quantity === 'number' ? body.quantity
    : (/^\d+$/.test(String(body.quantity || '').trim()) ? Number(body.quantity) : NaN);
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

async function handleHealth(req, res) {
  sendJson(res, 200, {
    ok: true,
    service: 'smm-panel-backend',
    supplier: { configured: Boolean(config.supplierApiKey) },
    paystack: { configured: Boolean(config.paystackSecretKey) },
    crypto: {
      configured: cryptoPayments.configured,
      token: 'USDT',
      networks: cryptoPayments.configuredNetworks(),
    },
    support: {
      adminConfigured: Boolean(config.adminToken && config.adminToken.length >= 16),
      categories: Object.keys(CATEGORIES),
    },
    telegramAlerts: { configured: notifier.enabled },
  }, req);
}

async function handleServices(req, res) {
  const services = await getServices();
  sendJson(res, 200, { services, currency: 'NGN', fetchedAt: new Date().toISOString() }, req);
}

async function handleBalance(req, res) {
  requireAdmin(req);
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  const result = await supplier.balance();
  sendJson(res, 200, result, req);
}

// Retail price for an order, computed server-side from the synced
// catalogue. Client-sent prices are never trusted.
function orderPriceKobo(svc, quantity) {
  return Math.ceil((svc.rateNgn * quantity) / 1000) * 100;
}

function assertOrderAccess(req, rec, url) {
  if (isAdminRequest(req)) return;
  const cid = (url && url.searchParams.get('customerId')) || req.headers['x-customer-id'];
  if (rec.customerId && cid && cid === rec.customerId) return;
  throw Object.assign(new Error('Order not found.'), { status: 404 });
}

async function handleCreateOrder(req, res) {
  rateLimit(req, 'orders', 20, 3600 * 1000);
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  const body = await readJsonBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Request body must be a JSON object.');
  const customerId = validateCustomerId(body.customerId);
  const services = await getServices();
  const { svc, link, quantity } = validateOrderInput(body, services);
  const priceKobo = orderPriceKobo(svc, quantity);
  if (!Number.isInteger(priceKobo) || priceKobo <= 0) throw badRequest('Service has no valid price.');

  const idemRaw = req.headers['idempotency-key'] || body.idempotencyKey || '';
  const idem = String(idemRaw).trim();
  if (idem && !/^[A-Za-z0-9._-]{8,80}$/.test(idem)) throw badRequest('Idempotency-Key format is invalid.');
  const orders0 = loadOrders();
  if (idem) {
    const prev = orders0.find((o) => o.customerId === customerId && o.idempotencyKey === idem);
    if (prev) return sendJson(res, 200, prev, req);
  }

  // Debit first (idempotent by debit reference); refund if supplier fails.
  // No debit = no order. This closes the free-order hole.
  const orderId = newOrderId(orders0);
  const debit = walletStore.debit({
    customerId, amountKobo: priceKobo,
    reference: 'order:' + orderId, channel: 'wallet', event: 'order.debit',
  });
  if (!debit.debited) {
    throw Object.assign(new Error(
      `Insufficient wallet balance: need ₦${(priceKobo/100).toLocaleString('en-NG')}, ` +
      `have ₦${((debit.balanceKobo||0)/100).toLocaleString('en-NG')}. Fund your wallet first.`),
      { status: 402 });
  }
  let placed;
  try {
    placed = await supplier.add(svc.service, link, quantity);
    if (!placed || placed.order === undefined) {
      throw new SupplierError('Supplier did not return an order id', 502);
    }
  } catch (e) {
    walletStore.credit({ customerId, amountKobo: priceKobo,
      reference: 'order-refund:' + orderId, channel: 'wallet', event: 'order.refund_supplier_failed' });
    throw e;
  }
  const chargeUsd = placed.charge !== undefined
    ? Number.parseFloat(placed.charge) : (svc.rateUsd * quantity) / 1000;
  const record = {
    id: orderId,
    customerId,
    idempotencyKey: idem || null,
    supplierOrderId: Number(placed.order),
    service: svc.service,
    serviceName: svc.name,
    link, quantity,
    chargeUsd: Number.isFinite(chargeUsd) ? chargeUsd : null,
    chargeNgn: priceKobo / 100,
    priceKobo,
    refundedKobo: 0,
    status: 'Pending', remains: quantity, startCount: null,
    contact: typeof body.contact === 'string' ? body.contact.slice(0, 200) : null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const orders = loadOrders();
  orders.push(record);
  saveOrders(orders);
  sendJson(res, 201, record, req);
}

async function handleGetOrder(req, res, id, url) {
  const { orders, rec } = findOrderOr404(id);
  assertOrderAccess(req, rec, url);
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  const st = await supplier.status(rec.supplierOrderId);
  if (st.status) rec.status = st.status;
  if (st.remains !== undefined) rec.remains = Number(st.remains);
  if (st.start_count !== undefined) rec.startCount = Number(st.start_count);
  if (st.charge !== undefined) rec.chargeUsd = Number.parseFloat(st.charge);
  rec.updatedAt = new Date().toISOString();
  saveOrders(orders);
  sendJson(res, 200, rec, req);
}

async function handleCancelOrder(req, res, id, url) {
  rateLimit(req, 'order-actions', 30, 3600 * 1000);
  const { orders, rec } = findOrderOr404(id);
  assertOrderAccess(req, rec, url);
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  await supplier.cancel(rec.supplierOrderId);
  rec.status = 'Canceled';
  rec.remains = 0;
  // Refund the wallet debit once, only after supplier confirms cancel.
  if (rec.customerId && rec.priceKobo && !rec.refundedKobo) {
    walletStore.credit({ customerId: rec.customerId, amountKobo: rec.priceKobo,
      reference: 'order-cancel-refund:' + rec.id, channel: 'wallet', event: 'order.refund_cancel' });
    rec.refundedKobo = rec.priceKobo;
  }
  rec.updatedAt = new Date().toISOString();
  saveOrders(orders);
  sendJson(res, 200, rec, req);
}

async function handleRefillOrder(req, res, id, url) {
  rateLimit(req, 'order-actions', 30, 3600 * 1000);
  const { orders, rec } = findOrderOr404(id);
  assertOrderAccess(req, rec, url);
  const supplier = supplierOrNull();
  if (!supplier) throw notConfiguredError();
  const result = await supplier.refill(rec.supplierOrderId);
  if (result.refill !== undefined) rec.refillOrderId = Number(result.refill);
  rec.updatedAt = new Date().toISOString();
  saveOrders(orders);
  sendJson(res, 200, rec, req);
}

// ---------- wallet / Paystack handlers ----------

function assertWalletEmail(customerId, email) {
  const w = walletStore.getWallet(customerId);
  if (w && w.email && email && w.email.toLowerCase() !== email.toLowerCase()) {
    throw Object.assign(new Error('Email does not match this wallet.'), { status: 403 });
  }
  return w;
}

async function handleFundCard(req, res) {
  rateLimit(req, 'fund', 30, 3600 * 1000);
  const paystack = paystackOrNull();
  if (!paystack) throw paystackNotConfiguredError();
  const body = await readJsonBody(req);
  const customerId = validateCustomerId(body.customerId);
  const email = validateEmail(body.email);
  const amountNgn = Number(body.amountNgn);
  if (!Number.isFinite(amountNgn) || amountNgn < config.minFundNgn || amountNgn > config.maxFundNgn) {
    throw badRequest(`amountNgn must be between ${config.minFundNgn} and ${config.maxFundNgn}.`);
  }
  assertWalletEmail(customerId, email);
  const amountKobo = Math.round(amountNgn * 100);
  const reference = 'ZRV-FUND-' + crypto.randomBytes(8).toString('hex').toUpperCase();
  walletStore.setPaystackCustomer(customerId, email, null);
  const init = await paystack.initializeTransaction({
    email,
    amountKobo,
    reference,
    metadata: { customerId, purpose: 'wallet_fund' },
    callbackUrl: config.paystackCallbackUrl || undefined,
    channels: ['card'],
  });
  sendJson(res, 201, {
    reference,
    authorizationUrl: init.authorization_url,
    accessCode: init.access_code,
    amountNgn: amountKobo / 100,
    customerId,
  }, req);
}

async function handleFundVirtualAccount(req, res) {
  rateLimit(req, 'fund', 30, 3600 * 1000);
  const paystack = paystackOrNull();
  if (!paystack) throw paystackNotConfiguredError();
  const body = await readJsonBody(req);
  const customerId = validateCustomerId(body.customerId);
  const email = validateEmail(body.email);

  const existing = assertWalletEmail(customerId, email);
  if (existing && existing.virtualAccount && existing.virtualAccount.accountNumber) {
    return sendJson(res, 200, {
      customerId, email, virtualAccount: existing.virtualAccount, existing: true,
    }, req);
  }

  let customerCode = existing && existing.paystackCustomerCode;
  if (!customerCode) {
    const customer = await paystack.createCustomer({
      email,
      firstName: typeof body.firstName === 'string' ? body.firstName.slice(0, 100) : undefined,
      lastName: typeof body.lastName === 'string' ? body.lastName.slice(0, 100) : undefined,
      phone: typeof body.phone === 'string' ? body.phone.slice(0, 30) : undefined,
      metadata: { customerId },
    });
    customerCode = customer.customer_code;
    walletStore.setPaystackCustomer(customerId, email, customerCode);
  }

  const dva = await paystack.createDedicatedVirtualAccount({
    customerCode,
    preferredBank: config.paystackDvaBank || undefined,
  });
  // DVA creation can be async: Paystack may return the account immediately or
  // confirm later via dedicatedaccount.assign.success webhook.
  const wallet = walletStore.setVirtualAccount(customerId, email, dva, customerCode);
  sendJson(res, 201, {
    customerId,
    email,
    virtualAccount: wallet.virtualAccount,
    pending: !(wallet.virtualAccount && wallet.virtualAccount.accountNumber),
    note: wallet.virtualAccount && wallet.virtualAccount.accountNumber
      ? 'Transfer to this account number; wallet credits automatically.'
      : 'Virtual account is being created; it will appear here once Paystack confirms.',
  }, req);
}

async function handleGetWallet(req, res, customerId, url) {
  rateLimit(req, 'wallet-read', 120, 3600 * 1000);
  const id = validateCustomerId(customerId);
  const wallet = walletStore.getWallet(id);
  if (wallet && !isAdminRequest(req)) {
    const email = (url && url.searchParams.get('email')) || '';
    if (!wallet.email || email.toLowerCase() !== wallet.email.toLowerCase()) {
      throw Object.assign(new Error('Wallet not found.'), { status: 404 });
    }
  }
  sendJson(res, 200, publicWallet(wallet, id), req);
}

async function handlePaystackWebhook(req, res) {
  // Signature is over the RAW body — read it before any JSON parsing.
  const raw = await readBody(req);
  if (!config.paystackSecretKey) throw paystackNotConfiguredError();
  const signature = req.headers['x-paystack-signature'];
  if (!verifyWebhookSignature(raw, signature, config.paystackSecretKey)) {
    return sendError(res, 401, 'Invalid webhook signature.');
  }
  let payload;
  try { payload = JSON.parse(raw); } catch { throw badRequest('Webhook body must be JSON.'); }
  const event = payload.event || '';
  const data = payload.data || {};

  if (event === 'dedicatedaccount.assign.success') {
    // Account number confirmed. No money moved yet — just store the mapping.
    const customer = data.customer || {};
    const state = walletStore.load();
    const customerId = walletStore.findCustomerId(state, {
      paystackCustomerCode: customer.customer_code,
      email: customer.email,
    });
    if (customerId) {
      walletStore.setVirtualAccount(customerId, customer.email, data, customer.customer_code);
    }
    return sendJson(res, 200, { received: true, event }, req);
  }

  if (event === 'charge.success') {
    const reference = data.reference;
    if (!reference) return sendJson(res, 200, { received: true, ignored: 'no reference' }, req);

    // Double-check with Paystack before crediting (signature + verify).
    // If verify is unreachable, 500 so Paystack retries the webhook.
    const paystack = paystackOrNull();
    const verified = await paystack.verifyTransaction(reference);
    if (!verified || verified.status !== 'success' ||
        verified.reference !== reference ||
        (verified.currency && verified.currency !== 'NGN')) {
      return sendJson(res, 200, { received: true, ignored: 'not successful' }, req);
    }
    const amountKobo = Number(verified.amount);
    if (!Number.isInteger(amountKobo) || amountKobo <= 0 || amountKobo > config.maxFundNgn * 100 * 10) {
      return sendJson(res, 200, { received: true, ignored: 'bad amount' }, req);
    }
    const customer = verified.customer || data.customer || {};
    const metadata = verified.metadata || data.metadata || {};
    const auth = verified.authorization || data.authorization || {};
    let metaCustomerId = null;
    try { metaCustomerId = metadata.customerId ? validateCustomerId(metadata.customerId) : null; } catch { metaCustomerId = null; }
    const result = walletStore.credit({
      customerId: metaCustomerId,
      email: customer.email || null,
      paystackCustomerCode: customer.customer_code || null,
      accountNumber: auth.receiver_account_number || null,
      amountKobo,
      reference,
      channel: verified.channel || data.channel || null,
      event,
    });
    if (result.credited) {
      await notifier.notify(
        `💰 Zorva wallet funded: ₦${(amountKobo / 100).toLocaleString('en-NG')} ` +
        `by ${result.wallet.customerId} (${verified.channel || data.channel || 'paystack'}). ` +
        `New balance ₦${(result.wallet.balanceKobo / 100).toLocaleString('en-NG')}. Ref ${reference}`
      );
    } else if (result.unclaimed) {
      await notifier.notify(
        `⚠️ Zorva: unclaimed Paystack credit ₦${(amountKobo / 100).toLocaleString('en-NG')} ref ${reference} — check wallets.json unclaimedCredits.`
      );
    }
    return sendJson(res, 200, {
      received: true, credited: result.credited, duplicate: Boolean(result.duplicate),
    }, req);
  }

  // Any other event: acknowledge so Paystack stops retrying.
  return sendJson(res, 200, { received: true, ignored: event || 'unknown' }, req);
}

// ---------- crypto (USDT BEP-20) handlers ----------

async function handleFundCrypto(req, res) {
  rateLimit(req, 'fund', 30, 3600 * 1000);
  const body = await readJsonBody(req);
  const customerId = validateCustomerId(body.customerId);
  const email = body.email ? validateEmail(body.email) : null;
  if (email) assertWalletEmail(customerId, email);
  const invoice = cryptoPayments.createInvoice({
    customerId, email, amountUsd: body.amountUsd, amountNgn: body.amountNgn,
    network: body.network || body.chain,
  });
  sendJson(res, 201, invoice, req);
}

async function handleGetCryptoInvoice(req, res, id) {
  const invoice = cryptoPayments.getInvoice(id);
  if (!invoice) throw Object.assign(new Error(`Crypto invoice ${id} not found.`), { status: 404 });
  sendJson(res, 200, invoice, req);
}

// ---------- support handlers ----------

async function handleCreateTicket(req, res) {
  rateLimit(req, 'support', 10, 3600 * 1000);
  const body = await readJsonBody(req);
  const ticket = await supportTickets.createTicket(body);
  sendJson(res, 201, ticket, req);
}

async function handleGetTicket(req, res, id, url) {
  rateLimit(req, 'ticket-read', 60, 3600 * 1000);
  const ticket = supportTickets.getTicketForCustomer(id, url.searchParams.get('email'));
  if (!ticket) throw Object.assign(new Error('Ticket not found for that id + email.'), { status: 404 });
  sendJson(res, 200, ticket, req);
}

// Fail closed: no ADMIN_TOKEN configured -> 503, wrong token -> 401.
// Token via Authorization: Bearer <token> or X-Admin-Token header.
function requireAdmin(req) {
  if (!config.adminToken || config.adminToken.length < 16) {
    throw Object.assign(
      new Error('Admin endpoints disabled: set ADMIN_TOKEN (min 16 chars) on the backend.'),
      { status: 503 });
  }
  const auth = req.headers.authorization || '';
  const provided = auth.startsWith('Bearer ') ? auth.slice(7) : req.headers['x-admin-token'];
  if (!isAdminToken(provided, config.adminToken)) {
    rateLimit(req, 'admin-auth-fail', 20, 3600 * 1000);
    throw Object.assign(new Error('Invalid admin token.'), { status: 401 });
  }
}

async function handleAdminListTickets(req, res, url) {
  requireAdmin(req);
  sendJson(res, 200, supportTickets.adminList({
    status: url.searchParams.get('status') || undefined,
    category: url.searchParams.get('category') || undefined,
    limit: url.searchParams.get('limit') || undefined,
    offset: url.searchParams.get('offset') || undefined,
  }), req);
}

async function handleAdminGetTicket(req, res, id) {
  requireAdmin(req);
  const ticket = supportTickets.adminGet(id);
  if (!ticket) throw Object.assign(new Error(`Ticket ${id} not found.`), { status: 404 });
  sendJson(res, 200, ticket, req);
}

async function handleAdminUpdateTicket(req, res, id) {
  requireAdmin(req);
  const body = await readJsonBody(req);
  sendJson(res, 200, await supportTickets.adminUpdate(id, body), req);
}

// ---------- router ----------

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      return res.end();
    }
    rateLimit(req, 'global', 600, 3600 * 1000);
    if (['POST', 'PATCH'].includes(req.method) &&
        !String(req.headers['content-type'] || '').includes('application/json')) {
      throw Object.assign(new Error('Content-Type must be application/json.'), { status: 415 });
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
          'POST /api/wallet/fund/card', 'POST /api/wallet/fund/virtual-account',
          'POST /api/wallet/fund/crypto', 'GET /api/wallet/fund/crypto/:id',
          'GET /api/wallet/:customerId', 'POST /api/paystack/webhook',
          'POST /api/support/tickets', 'GET /api/support/tickets/:id?email=',
          'GET /api/admin/support/tickets', 'PATCH /api/admin/support/tickets/:id',
        ],
      }, req);
    }
    // NOTE: handlers must be awaited (not just returned) so a rejection
    // thrown inside one is caught by the try/catch below. `return
    // handleX()` without await would let the rejection crash the process.
    if (req.method === 'GET' && p === '/api/health') { await handleHealth(req, res); return; }
    if (req.method === 'GET' && p === '/api/services') { await handleServices(req, res); return; }
    if (req.method === 'GET' && p === '/api/balance') { await handleBalance(req, res); return; }
    if (req.method === 'POST' && p === '/api/orders') { await handleCreateOrder(req, res); return; }
    if (req.method === 'POST' && p === '/api/wallet/fund/card') { await handleFundCard(req, res); return; }
    if (req.method === 'POST' && p === '/api/wallet/fund/virtual-account') { await handleFundVirtualAccount(req, res); return; }
    if (req.method === 'POST' && p === '/api/paystack/webhook') { await handlePaystackWebhook(req, res); return; }
    if (req.method === 'POST' && p === '/api/wallet/fund/crypto') { await handleFundCrypto(req, res); return; }
    const cryptoMatch = p.match(/^\/api\/wallet\/fund\/crypto\/([^/]+)$/);
    if (cryptoMatch && req.method === 'GET') {
      await handleGetCryptoInvoice(req, res, decodeURIComponent(cryptoMatch[1]));
      return;
    }
    if (req.method === 'POST' && p === '/api/support/tickets') { await handleCreateTicket(req, res); return; }
    const ticketMatch = p.match(/^\/api\/support\/tickets\/([^/]+)$/);
    if (ticketMatch && req.method === 'GET') {
      await handleGetTicket(req, res, decodeURIComponent(ticketMatch[1]), url);
      return;
    }
    if (req.method === 'GET' && p === '/api/admin/support/tickets') { await handleAdminListTickets(req, res, url); return; }
    const adminTicketMatch = p.match(/^\/api\/admin\/support\/tickets\/([^/]+)$/);
    if (adminTicketMatch && req.method === 'GET') {
      await handleAdminGetTicket(req, res, decodeURIComponent(adminTicketMatch[1]));
      return;
    }
    if (adminTicketMatch && req.method === 'PATCH') {
      await handleAdminUpdateTicket(req, res, decodeURIComponent(adminTicketMatch[1]));
      return;
    }
    const walletMatch = p.match(/^\/api\/wallet\/([^/]+)$/);
    if (walletMatch && req.method === 'GET') {
      await handleGetWallet(req, res, decodeURIComponent(walletMatch[1]), url);
      return;
    }

    const orderMatch = p.match(/^\/api\/orders\/([^/]+)(?:\/(cancel|refill))?$/);
    if (orderMatch) {
      const id = decodeURIComponent(orderMatch[1]);
      if (req.method === 'GET' && !orderMatch[2]) { await handleGetOrder(req, res, id, url); return; }
      if (req.method === 'POST' && orderMatch[2] === 'cancel') { await handleCancelOrder(req, res, id, url); return; }
      if (req.method === 'POST' && orderMatch[2] === 'refill') { await handleRefillOrder(req, res, id, url); return; }
    }

    return sendError(res, 404, 'No such endpoint.', req);
  } catch (err) {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    const message = err && err.message ? err.message : 'Internal server error';
    // Never log or return the API key; error messages here never contain it.
    console.error(`[backend] ${req.method} ${String(req.url).split('?')[0]} -> ${status} ${message}`);
    if (err && err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
    sendError(res, status, status >= 500 && !err.status ? 'Internal server error' : message, req);
  }
});

server.headersTimeout = 10000;
server.requestTimeout = 30000;
server.timeout = 30000;
server.listen(config.port, '127.0.0.1', () => {
  console.log(`[backend] listening on http://127.0.0.1:${config.port}`);
  console.log(`[backend] supplier: ${config.supplierName} (${config.supplierApiUrl}, format=${config.supplierApiFormat})`);
  console.log(`[backend] supplier API key configured: ${config.supplierApiKey ? 'yes' : 'NO — set SUPPLIER_API_KEY'}`);
  console.log(`[backend] paystack configured: ${config.paystackSecretKey ? 'yes' : 'NO — set PAYSTACK_SECRET_KEY'}`);
  console.log(`[backend] telegram alerts: ${notifier.enabled ? 'on' : 'off'}`);
  cryptoPayments.startPoller();
});
