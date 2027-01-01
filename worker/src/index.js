// Zorva API — Cloudflare Worker (free tier) + D1.
// Mirrors ~/workspace/smm-panel/backend (Node) routes, plus customer auth.
// Secrets are Worker secrets / env only, never in code:
//   SUPPLIER_API_KEY, PAYSTACK_SECRET_KEY, KORA_SECRET_KEY, ADMIN_TOKEN,
//   BILLSTACK_SECRET_KEY, POCKETFI_SECRET_KEY, POCKETFI_BUSINESS_ID,
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GRIZZLY_API_KEY, FIVESIM_API_KEY
// Plain vars: see wrangler.toml. Storage: D1 binding `DB`.

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// RPC endpoints verified live 2027-01-01 (ZPay audit): BSC dataseed nodes
// reject eth_getLogs ("limit exceeded") at any range and polygon-rpc.com
// returns 401 (tenant disabled) — with those, chain_state cursor never
// advanced and no EVM payment could ever be detected. PublicNode serves
// getLogs; dRPC free plan caps ranges at 100 blocks, hence chunkBlocks=100.
const CHAINS = {
  bep20: { key: 'bep20', label: 'BEP-20 (BSC)', type: 'evm',
    contract: '0x55d398326f99059fF775485246999027B3197955', decimals: 18,
    confirmations: 15, lookbackBlocks: 4800, chunkBlocks: 100,
    rpcUrls: ['https://bsc-rpc.publicnode.com', 'https://bsc.drpc.org', 'https://bsc-dataseed.binance.org'] },
  polygon: { key: 'polygon', label: 'Polygon', type: 'evm',
    contract: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6,
    confirmations: 64, lookbackBlocks: 3600, chunkBlocks: 100,
    rpcUrls: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org', 'https://1rpc.io/matic'] },
  solana: { key: 'solana', label: 'Solana', type: 'solana',
    contract: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6,
    confirmations: 32, lookbackBlocks: 0, chunkBlocks: 0,
    rpcUrls: ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'] },
};
const NETWORK_ALIASES = { bep20: 'bep20', bsc: 'bep20', bnb: 'bep20',
  polygon: 'polygon', matic: 'polygon', pol: 'polygon',
  solana: 'solana', sol: 'solana', spl: 'solana' };
const CATEGORIES = {
  deposit_not_reflecting: { label: 'Deposit not reflecting', priority: 'high' },
  wrong_network: { label: 'Sent on wrong network', priority: 'high' },
  fake_token: { label: 'Fake / wrong token', priority: 'high' },
  order_drop_refill: { label: 'Order dropped / refill', priority: 'medium' },
  order_status: { label: 'Order status / delivery', priority: 'medium' },
  account: { label: 'Account / wallet', priority: 'medium' },
  other: { label: 'Other', priority: 'low' },
};
const TICKET_STATUSES = ['open', 'answered', 'waiting_customer', 'resolved', 'closed'];
const PBKDF2_ITERATIONS = 60000;
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

function cfg(env) {
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v != null ? n : d; };
  const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  const evm = env.ZORVA_USDT_BEP20_ADDRESS || '';
  const addr = (v, type) => {
    if (type === 'evm') return /^0x[0-9a-fA-F]{40}$/.test(v || '') ? v.toLowerCase() : '';
    return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v || '') ? v : '';
  };
  const chains = {};
  for (const [k, def] of Object.entries(CHAINS)) {
    const raw = k === 'bep20' ? evm : k === 'polygon' ? (env.ZORVA_USDT_POLYGON_ADDRESS || evm) : env.ZORVA_USDT_SOLANA_ADDRESS;
    const rpcEnv = list(env[`${k === 'bep20' ? 'BSC' : k.toUpperCase()}_RPC_URLS`]);
    chains[k] = { ...def, address: addr(raw, def.type),
      rpcUrls: rpcEnv.length ? rpcEnv : def.rpcUrls,
      confirmations: num(env[k === 'bep20' ? 'CRYPTO_CONFIRMATIONS' : `CRYPTO_CONFIRMATIONS_${k.toUpperCase()}`], def.confirmations) };
  }
  return {
    supplierApiUrl: env.SUPPLIER_API_URL || 'https://my.smmgen.com/api/v2',
    supplierApiKey: String(env.SUPPLIER_API_KEY || '').trim(),
    supplierFormat: (env.SUPPLIER_API_FORMAT || 'form').toLowerCase() === 'json' ? 'json' : 'form',
    markup: num(env.MARKUP_MULTIPLIER, 2), usdNgnRate: num(env.USD_NGN_RATE, 1500),
    priceRound: num(env.PRICE_ROUND_NGN, 10),
    servicesTtlMs: num(env.SERVICES_CACHE_TTL_MS, 600000),
    corsOrigins: list(env.CORS_ORIGIN || 'https://zorvahub.org,https://www.zorvahub.org'),
    paystackSecret: String(env.PAYSTACK_SECRET_KEY || '').trim(),
    paystackBase: (env.PAYSTACK_BASE_URL || 'https://api.paystack.co').replace(/\/+$/, ''),
    paystackCallback: env.PAYSTACK_CALLBACK_URL || '',
    paystackDvaBank: env.PAYSTACK_DVA_BANK || '',
    koraSecret: String(env.KORA_SECRET_KEY || '').trim(),
    koraBase: (env.KORA_BASE_URL || 'https://api.korapay.com/merchant/api/v1').replace(/\/+$/, ''),
    billstackSecret: String(env.BILLSTACK_SECRET_KEY || '').trim(),
    billstackPublicKey: String(env.BILLSTACK_PUBLIC_KEY || '').trim(),
    billstackBase: (env.BILLSTACK_BASE_URL || 'https://api.billstack.co/v2').replace(/\/+$/, ''),
    // Bank preference order (comma list). 9PSB last: PalmPay blocked a
    // transfer to Braham's 9PSB account 2027-01-01 as "flagged for fraud"
    // (tier-0/no-KYC virtual accounts get flagged by sender apps).
    // PALMPAY excluded: requires each customer's NIN/BVN.
    billstackBanks: String(env.BILLSTACK_BANK || 'PROVIDUS,SAFEHAVEN,9PSB')
      .split(',').map((x) => x.trim().toUpperCase()).filter(Boolean),
    // Placeholder phone for auto-created BillStack accounts (Braham
    // 2027-01-01: customers must not fill name/phone). BillStack docs mark
    // phone required; if it rejects the placeholder, handler returns
    // needsPhone and site asks phone only as fallback.
    billstackDefaultPhone: String(env.BILLSTACK_DEFAULT_PHONE || '08000000000').trim(),
    // Flat collection fee per BillStack transfer, passed to customer
    // (Braham 2027-01-01). BillStack publishes no rate; VTU evidence
    // (Peyflex) shows NGN53.75 flat (charged as whole NGN53: BillStack reports whole-naira amounts, proven 2027-01-01 ₦203.75 sent -> amount 203) deducted from amount sent
    // (likely NGN50 + 7.5% VAT). Configurable: confirm in dashboard
    // settlement and adjust BILLSTACK_FEE_KOBO if actual differs.
    billstackFeeKobo: Math.max(0, Math.round(num(env.BILLSTACK_FEE_KOBO, 5300))),
    pocketfiSecret: String(env.POCKETFI_SECRET_KEY || '').trim(),
    pocketfiBusinessId: String(env.POCKETFI_BUSINESS_ID || '').trim(),
    pocketfiBase: (env.POCKETFI_BASE_URL || 'https://api.pocketfi.ng/api/v1').replace(/\/+$/, ''),
    minFund: num(env.MIN_FUND_NGN, 100), maxFund: num(env.MAX_FUND_NGN, 1000000),
    adminToken: env.ADMIN_TOKEN || '',
    googleClientId: String(env.GOOGLE_CLIENT_ID || '').trim(),
    googleClientSecret: String(env.GOOGLE_CLIENT_SECRET || '').trim(),
    googleRedirectUri: env.GOOGLE_REDIRECT_URI ||
      'https://api.zorvahub.org/api/auth/google/callback',
    siteUrl: (env.SITE_URL || 'https://zorvahub.org').replace(/\/+$/, ''),
    telegramToken: env.TELEGRAM_BOT_TOKEN || '', telegramChat: env.TELEGRAM_CHAT_ID || '',
    grizzlyApiKey: String(env.GRIZZLY_API_KEY || '').trim(),
    grizzlyBaseUrl: env.GRIZZLY_BASE_URL || 'https://api.grizzlysms.com/stubs/handler_api.php',
    fivesimApiKey: String(env.FIVESIM_API_KEY || '').trim(),
    fivesimBaseUrl: (env.FIVESIM_BASE_URL || 'https://5sim.net/v1').replace(/\/+$/, ''),
    vnMarkup: num(env.VN_MARKUP_MULTIPLIER, 2.2), vnFloorCredits: num(env.VN_FLOOR_CREDITS, 100),
    vnExpiryMin: num(env.VN_EXPIRY_MINUTES, 20),
    balAlertsEnabled: !/^(0|false|no|off)$/i.test(String(env.BALANCE_ALERTS_ENABLED ?? 'true').trim()),
    balAlertSmmgen: num(env.BALANCE_ALERT_SMMGEN_USD, 2),
    balAlertGrizzly: num(env.BALANCE_ALERT_GRIZZLY_USD, 1),
    balAlertFivesim: num(env.BALANCE_ALERT_FIVESIM, 1),
    balPollMin: num(env.BALANCE_POLL_MINUTES, 60),
    invoiceExpiryMin: num(env.CRYPTO_INVOICE_EXPIRY_MINUTES, 30),
    chains,
  };
}

// ---------- small helpers ----------
const err = (status, message) => Object.assign(new Error(message), { status });
const bad = (m) => err(400, m);
const nowIso = () => new Date().toISOString();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)).buffer);
async function sha256Hex(s) { return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))); }
function timingSafeEqual(a, b) {
  const x = new TextEncoder().encode(String(a || '')), y = new TextEncoder().encode(String(b || ''));
  if (x.length !== y.length) return false;
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
const validEmail = (v) => typeof v === 'string' && v.trim().length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
const normEmail = (v) => String(v).trim().toLowerCase();
function validCustomerId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v.trim()) &&
    !['__proto__', 'constructor', 'prototype'].includes(v.trim().toLowerCase());
}

async function pbkdf2(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return hex(bits);
}

function makeCtx(env, deps = {}) {
  const c = cfg(env);
  // Workers' global fetch throws "Illegal invocation" when called as a
  // method (ctx.fetchImpl(...)) — wrap it so `this` is never ctx.
  const fetchImpl = deps.fetchImpl || ((...args) => fetch(...args));
  const db = env.DB;
  const notify = async (text) => {
    if (!c.telegramToken || !c.telegramChat) return { sent: false };
    try {
      const r = await fetchImpl(`https://api.telegram.org/bot${c.telegramToken}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: c.telegramChat, text: String(text).slice(0, 4000) }) });
      return { sent: r.ok };
    } catch { return { sent: false }; }
  };
  return { env, c, db, fetchImpl, notify, now: deps.now || (() => Date.now()) };
}
function needDb(ctx) { if (!ctx.db) throw err(503, 'Database not configured: bind D1 as DB.'); }

// ---------- D1 wallet ledger (atomic via batch) ----------
async function ensureWallet(ctx, customerId, email, userId) {
  const t = nowIso();
  await ctx.db.prepare(
    `INSERT INTO wallets(customer_id,user_id,email,balance_kobo,created_at,updated_at)
     VALUES(?,?,?,0,?,?) ON CONFLICT(customer_id) DO UPDATE SET
       email=COALESCE(wallets.email, excluded.email),
       user_id=COALESCE(wallets.user_id, excluded.user_id), updated_at=excluded.updated_at`)
    .bind(customerId, userId || null, email || null, t, t).run();
}
async function getWalletRow(ctx, customerId) {
  return ctx.db.prepare('SELECT * FROM wallets WHERE customer_id=?').bind(customerId).first();
}
async function resolveCustomer(ctx, { customerId, paystackCustomerCode, email, accountNumber }) {
  if (customerId && await getWalletRow(ctx, customerId)) return customerId;
  if (paystackCustomerCode) {
    const w = await ctx.db.prepare('SELECT customer_id FROM wallets WHERE paystack_customer_code=?')
      .bind(paystackCustomerCode).first();
    if (w) return w.customer_id;
  }
  if (accountNumber) {
    const rows = (await ctx.db.prepare(
      'SELECT customer_id, virtual_account_json FROM wallets WHERE virtual_account_json IS NOT NULL').all()).results || [];
    const w = rows.find((r) => { try { return JSON.parse(r.virtual_account_json).accountNumber === String(accountNumber); } catch { return false; } });
    if (w) return w.customer_id;
  }
  if (email) {
    const w = await ctx.db.prepare('SELECT customer_id FROM wallets WHERE lower(email)=?')
      .bind(normEmail(email)).first();
    if (w) return w.customer_id;
  }
  return customerId || null;
}
// Credit once per reference. Batch: balance update + ledger insert are one
// D1 transaction; a duplicate reference fails the insert and rolls back.
async function creditWallet(ctx, { customerId, email, paystackCustomerCode, accountNumber, amountKobo, reference, channel, event }) {
  if (!reference) throw new Error('credit: reference required');
  if (!Number.isInteger(amountKobo) || amountKobo <= 0) throw new Error('credit: bad amountKobo');
  const dup = await ctx.db.prepare('SELECT customer_id FROM ledger WHERE reference=?').bind(reference).first();
  if (dup) return { credited: false, duplicate: true, wallet: dup.customer_id ? await getWalletRow(ctx, dup.customer_id) : null };
  const resolved = await resolveCustomer(ctx, { customerId, paystackCustomerCode, email, accountNumber });
  if (!resolved) {
    try {
      await ctx.db.prepare('INSERT INTO unclaimed_credits(reference,amount_kobo,email,channel,event,created_at) VALUES(?,?,?,?,?,?)')
        .bind(reference, amountKobo, email || null, channel || null, event || null, nowIso()).run();
    } catch { return { credited: false, duplicate: true, wallet: null }; }
    return { credited: false, duplicate: false, unclaimed: true, wallet: null };
  }
  await ensureWallet(ctx, resolved, email);
  const t = nowIso();
  try {
    await ctx.db.batch([
      ctx.db.prepare('UPDATE wallets SET balance_kobo=balance_kobo+?, updated_at=? WHERE customer_id=?')
        .bind(amountKobo, t, resolved),
      ctx.db.prepare(`INSERT INTO ledger(reference,customer_id,type,amount_kobo,balance_after_kobo,channel,event,created_at)
        SELECT ?,?,'credit',?,balance_kobo,?,?,? FROM wallets WHERE customer_id=?`)
        .bind(reference, resolved, amountKobo, channel || null, event || null, t, resolved),
    ]);
  } catch (e) {
    if (/UNIQUE|constraint/i.test(e.message)) return { credited: false, duplicate: true, wallet: await getWalletRow(ctx, resolved) };
    throw e;
  }
  if (paystackCustomerCode) {
    await ctx.db.prepare('UPDATE wallets SET paystack_customer_code=COALESCE(paystack_customer_code,?) WHERE customer_id=?')
      .bind(paystackCustomerCode, resolved).run();
  }
  return { credited: true, duplicate: false, wallet: await getWalletRow(ctx, resolved) };
}
// Debit once per reference, never overdraw. Ledger insert is conditional on
// sufficient balance; the balance update only fires if that insert landed.
async function debitWallet(ctx, { customerId, amountKobo, reference, channel, event }) {
  if (!reference) throw new Error('debit: reference required');
  if (!Number.isInteger(amountKobo) || amountKobo <= 0) throw new Error('debit: bad amountKobo');
  const dup = await ctx.db.prepare('SELECT customer_id FROM ledger WHERE reference=?').bind(reference).first();
  if (dup) return { debited: false, duplicate: true, wallet: await getWalletRow(ctx, customerId) };
  const t = nowIso();
  try {
    await ctx.db.batch([
      ctx.db.prepare(`INSERT INTO ledger(reference,customer_id,type,amount_kobo,balance_after_kobo,channel,event,created_at)
        SELECT ?,?,'debit',?,balance_kobo-?,?,?,? FROM wallets
        WHERE customer_id=? AND balance_kobo>=?`)
        .bind(reference, customerId, amountKobo, amountKobo, channel || null, event || null, t, customerId, amountKobo),
      ctx.db.prepare(`UPDATE wallets SET balance_kobo=balance_kobo-?, updated_at=?
        WHERE customer_id=? AND EXISTS(SELECT 1 FROM ledger WHERE reference=?)`)
        .bind(amountKobo, t, customerId, reference),
    ]);
  } catch (e) {
    if (/UNIQUE|constraint/i.test(e.message)) return { debited: false, duplicate: true, wallet: await getWalletRow(ctx, customerId) };
    throw e;
  }
  const landed = await ctx.db.prepare('SELECT reference FROM ledger WHERE reference=?').bind(reference).first();
  const wallet = await getWalletRow(ctx, customerId);
  if (!landed) return { debited: false, duplicate: false, insufficient: true, balanceKobo: wallet ? wallet.balance_kobo : 0, wallet };
  return { debited: true, duplicate: false, wallet };
}
async function publicWallet(ctx, customerId) {
  const w = await getWalletRow(ctx, customerId);
  if (!w) return { customerId, exists: false, balanceKobo: 0, balanceNgn: 0, virtualAccount: null, transactions: [] };
  const txs = (await ctx.db.prepare(
    'SELECT reference,type,amount_kobo,channel,event,balance_after_kobo,created_at FROM ledger WHERE customer_id=? ORDER BY created_at DESC, rowid DESC LIMIT 50')
    .bind(customerId).all()).results || [];
  return { customerId: w.customer_id, exists: true, email: w.email,
    balanceKobo: w.balance_kobo, balanceNgn: w.balance_kobo / 100,
    virtualAccount: w.virtual_account_json ? JSON.parse(w.virtual_account_json) : null,
    transactions: txs.reverse().map((x) => ({ reference: x.reference, type: x.type,
      amountKobo: x.amount_kobo, channel: x.channel, event: x.event,
      balanceAfterKobo: x.balance_after_kobo, at: x.created_at })) };
}

// ---------- supplier (Perfect Panel /api/v2) ----------
async function supplierCall(ctx, action, params = {}) {
  if (!ctx.c.supplierApiKey) throw err(503, 'Supplier not configured: set SUPPLIER_API_KEY secret.');
  const body = { key: ctx.c.supplierApiKey, action, ...params };
  // SMMGen reads the key from the query string; key-in-body = "Invalid API key".
  const sep = ctx.c.supplierApiUrl.includes('?') ? '&' : '?';
  const url = ctx.c.supplierApiUrl + sep + 'key=' + encodeURIComponent(ctx.c.supplierApiKey);
  let res;
  try {
    res = await ctx.fetchImpl(url, { method: 'POST',
      headers: { 'User-Agent': 'Zorva/1.0',
        'Content-Type': ctx.c.supplierFormat === 'json' ? 'application/json' : 'application/x-www-form-urlencoded' },
      body: ctx.c.supplierFormat === 'json' ? JSON.stringify(body)
        : new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString() });
  } catch (e) { throw err(502, `Could not reach supplier (${action}): ${e.message}`); }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { throw err(502, `Supplier non-JSON (${action}, HTTP ${res.status})`); }
  if (!res.ok) throw err(res.status === 401 ? 401 : 502, `Supplier rejected ${action}: ${data.error || res.status}`);
  if (data && typeof data === 'object' && data.error) throw err(502, `Supplier error on ${action}: ${data.error}`);
  return data;
}
function priceNgn(ctx, rateUsd) {
  // Tiered markup (pricing audit 2026-12-24): flat x2 was far under market
  // on cheap view services and needlessly high on expensive ones.
  const cost = rateUsd * ctx.c.usdNgnRate;
  const mult = cost < 50 ? 8 : cost <= 500 ? 2.2 : ctx.c.markup;
  const floor = cost < 50 ? 50 : cost <= 500 ? 300 : ctx.c.priceRound;
  const raw = Math.max(floor, cost * mult);
  return Math.ceil(raw / ctx.c.priceRound) * ctx.c.priceRound;
}
function withMarkup(ctx, svc) {
  const rateUsd = Number.parseFloat(svc.rate);
  const flag = (v) => v === true || v === '1' || v === 1;
  return { service: Number(svc.service), name: String(svc.name ?? ''), category: String(svc.category ?? ''),
    type: String(svc.type ?? ''), rateUsd: Number.isFinite(rateUsd) ? rateUsd : 0,
    rateNgn: Number.isFinite(rateUsd) ? priceNgn(ctx, rateUsd) : 0,
    min: Number.parseInt(svc.min, 10) || 0, max: Number.parseInt(svc.max, 10) || 0,
    refill: flag(svc.refill), cancel: flag(svc.cancel), dripfeed: flag(svc.dripfeed) };
}
async function getServices(ctx) {
  const cached = await ctx.db.prepare('SELECT fetched_at, services_json FROM services_cache WHERE id=1').first();
  if (cached && ctx.now() - cached.fetched_at < ctx.c.servicesTtlMs) return JSON.parse(cached.services_json);
  const raw = await supplierCall(ctx, 'services');
  if (!Array.isArray(raw)) throw err(502, 'Supplier returned unexpected services response');
  const services = raw.map((s) => withMarkup(ctx, s));
  await ctx.db.prepare(`INSERT INTO services_cache(id,fetched_at,services_json) VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET fetched_at=excluded.fetched_at, services_json=excluded.services_json`)
    .bind(ctx.now(), JSON.stringify(services)).run();
  return services;
}

// ---------- Paystack ----------
async function paystackCall(ctx, method, path, body) {
  if (!ctx.c.paystackSecret) throw err(503, 'Paystack not configured: set PAYSTACK_SECRET_KEY secret.');
  let res;
  try {
    res = await ctx.fetchImpl(ctx.c.paystackBase + path, { method,
      headers: { Authorization: `Bearer ${ctx.c.paystackSecret}`,
        'Content-Type': 'application/json', 'User-Agent': 'ZorvaBackend/1.0' },
      body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) { throw err(502, `Could not reach Paystack (${method} ${path}): ${e.message}`); }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { throw err(502, `Paystack non-JSON (${method} ${path}, HTTP ${res.status})`); }
  if (!res.ok || data.status === false) {
    throw err(res.status === 401 ? 502 : (res.status >= 400 && res.status < 500 ? 400 : 502),
      `Paystack rejected ${method} ${path}: ${data.message || res.status}`);
  }
  return data.data;
}
async function verifyPaystackSignature(raw, signature, secret) {
  if (!signature || !secret) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw));
  return timingSafeEqual(String(signature), hex(mac));
}


// ---------- Kora (Korapay) ----------
// Docs (developers.korapay.com): POST /charges/initialize (Bearer secret,
// amount in major units e.g. NGN naira, customer{name,email}, reference,
// redirect_url, notification_url, metadata max 5 keys) -> data.checkout_url.
// Webhook: header x-korapay-signature = HMAC-SHA256 hex of ONLY the data
// object (JSON.stringify(req.body.data)) signed with the secret key.
// Verify before value: GET /charges/{reference}.
async function koraCall(ctx, method, path, body) {
  if (!ctx.c.koraSecret) throw err(503, 'Kora not configured yet.');
  let res;
  try {
    res = await ctx.fetchImpl(ctx.c.koraBase + path, { method,
      headers: { Authorization: `Bearer ${ctx.c.koraSecret}`,
        'Content-Type': 'application/json', 'User-Agent': 'ZorvaBackend/1.0' },
      body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) { throw err(502, `Could not reach Kora (${method} ${path}): ${e.message}`); }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { throw err(502, `Kora non-JSON (${method} ${path}, HTTP ${res.status})`); }
  if (!res.ok || data.status === false) {
    throw err(res.status >= 400 && res.status < 500 && res.status !== 401 ? 400 : 502,
      `Kora rejected ${method} ${path}: ${data.message || res.status}`);
  }
  return data.data;
}
async function hmacSha256Hex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}
// MD5 (legacy BillStack x-wiaxy-signature = md5(secret_key)); WebCrypto
// has no MD5. Verified against RFC 1321 test vectors in worker tests.
function md5Hex(input) {
  const K=[]; for(let i=0;i<64;i++)K.push(Math.floor(Math.abs(Math.sin(i+1))*4294967296));
  const S=[7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
  const bytes=[...new TextEncoder().encode(String(input))];
  const bitLen=bytes.length*8; bytes.push(0x80);
  while(bytes.length%64!==56)bytes.push(0);
  for(let i=0;i<8;i++)bytes.push(Math.floor(bitLen/2**(8*i))%256);
  let a0=0x67452301,b0=0xefcdab89,c0=0x98badcfe,d0=0x10325476;
  const rot=(x,c)=>(x<<c)|(x>>>(32-c));
  for(let off=0;off<bytes.length;off+=64){
    const M=[]; for(let i=0;i<16;i++)M.push(bytes[off+4*i]|bytes[off+4*i+1]<<8|bytes[off+4*i+2]<<16|bytes[off+4*i+3]<<24);
    let A=a0,B=b0,C=c0,D=d0;
    for(let i=0;i<64;i++){
      let F,g;
      if(i<16){F=(B&C)|(~B&D);g=i;}else if(i<32){F=(D&B)|(~D&C);g=(5*i+1)%16;}
      else if(i<48){F=B^C^D;g=(3*i+5)%16;}else{F=C^(B|~D);g=(7*i)%16;}
      F=(F+A+K[i]+M[g])|0; A=D;D=C;C=B; B=(B+rot(F,S[i]))|0;
    }
    a0=(a0+A)|0;b0=(b0+B)|0;c0=(c0+C)|0;d0=(d0+D)|0;
  }
  return [a0,b0,c0,d0].map((w)=>[0,8,16,24].map((sh)=>((w>>>sh)&255).toString(16).padStart(2,'0')).join('')).join('');
}
async function verifyKoraSignature(raw, payload, signature, secret) {
  if (!signature || !secret) return false;
  const sig = String(signature).trim().toLowerCase();
  // Per Kora docs the signed string is JSON.stringify(data) only. Accept a
  // raw-body HMAC too (some Kora docs describe it that way); both need the
  // secret, so neither weakens verification.
  const candidates = [];
  if (payload && payload.data !== undefined) candidates.push(JSON.stringify(payload.data));
  candidates.push(raw);
  for (const c of candidates) {
    if (timingSafeEqual(sig, await hmacSha256Hex(secret, c))) return true;
  }
  return false;
}
// Verify a Kora charge server-side and credit exactly once (ledger reference
// = Kora reference, so webhook + redirect-verify can race safely).
async function settleKoraCharge(ctx, reference, expectedCustomerId) {
  const verified = await koraCall(ctx, 'GET', `/charges/${encodeURIComponent(reference)}`);
  if (!verified || verified.reference !== reference) {
    return { status: 'unknown', credited: false, duplicate: false };
  }
  const status = String(verified.status || '').toLowerCase();
  if (status !== 'success') return { status: status || 'pending', credited: false, duplicate: false };
  if (verified.currency && String(verified.currency).toUpperCase() !== 'NGN') {
    return { status: 'ignored', credited: false, duplicate: false, reason: 'currency' };
  }
  // Kora amounts are major units (naira), not kobo.
  const amountKobo = Math.round(Number(verified.amount) * 100);
  if (!Number.isInteger(amountKobo) || amountKobo <= 0 || amountKobo > ctx.c.maxFund * 100 * 10) {
    return { status: 'ignored', credited: false, duplicate: false, reason: 'amount' };
  }
  const customer = verified.customer || {};
  const metadata = verified.metadata || {};
  const metaId = metadata.customerId && validCustomerId(metadata.customerId) ? metadata.customerId : null;
  if (expectedCustomerId && metaId && metaId !== expectedCustomerId) {
    throw err(404, 'Payment not found.');
  }
  const result = await creditWallet(ctx, { customerId: metaId || expectedCustomerId || null,
    email: customer.email || null, amountKobo, reference,
    channel: verified.payment_method || verified.channel || 'kora', event: 'charge.success' });
  if (result.credited) {
    await ctx.notify(`💰 Zorva wallet funded via Kora: ₦${(amountKobo / 100).toLocaleString('en-NG')} ` +
      `by ${result.wallet.customer_id} (${verified.payment_method || 'kora'}). ` +
      `New balance ₦${(result.wallet.balance_kobo / 100).toLocaleString('en-NG')}. Ref ${reference}`);
  } else if (result.unclaimed) {
    await ctx.notify(`⚠️ Zorva: unclaimed Kora credit ₦${(amountKobo / 100).toLocaleString('en-NG')} ref ${reference}.`);
  }
  return { status: 'success', credited: result.credited, duplicate: Boolean(result.duplicate),
    unclaimed: Boolean(result.unclaimed), amountNgn: amountKobo / 100,
    balanceNgn: result.wallet ? result.wallet.balance_kobo / 100 : null };
}
async function handleKoraInitialize(ctx, req) {
  await rateLimit(ctx, req, 'fund', 30);
  const user = await requireUser(ctx, req);
  const body = await readJson(req);
  assertCustomerMatches(user, body);
  if (!ctx.c.koraSecret) throw err(503, 'Kora payments are not live yet. Use USDT for now.');
  const amountNgn = Number(body.amountCredits ?? body.amountNgn);
  if (!Number.isFinite(amountNgn) || amountNgn < ctx.c.minFund || amountNgn > ctx.c.maxFund) {
    throw bad(`amountCredits must be between ${ctx.c.minFund} and ${ctx.c.maxFund}.`);
  }
  await ensureWallet(ctx, user.customerId, user.email, user.id);
  const amount = Math.round(amountNgn); // 1 credit = ₦1
  const reference = 'ZRV-KORA-' + randHex(8).toUpperCase();
  const origin = new URL(req.url).origin;
  const init = await koraCall(ctx, 'POST', '/charges/initialize', {
    amount, currency: 'NGN', reference,
    customer: { name: user.email.split('@')[0], email: user.email },
    redirect_url: `${ctx.c.siteUrl}/?kora_ref=${encodeURIComponent(reference)}#dashboard/add-funds`,
    notification_url: `${origin}/api/payments/kora/webhook`,
    narration: 'Zorva wallet funding',
    metadata: { customerId: user.customerId, purpose: 'wallet-fund' } });
  const checkoutUrl = init && (init.checkout_url || init.checkoutUrl);
  if (!checkoutUrl) throw err(502, 'Kora did not return a checkout URL.');
  return json(ctx, req, 201, { reference, checkout_url: checkoutUrl, checkoutUrl,
    amountNgn: amount, amountCredits: amount, currency: 'NGN', customerId: user.customerId });
}
async function handleKoraWebhook(ctx, req) {
  const raw = await req.text();
  if (!ctx.c.koraSecret) throw err(503, 'Kora not configured yet.');
  let payload; try { payload = JSON.parse(raw); } catch { throw bad('Webhook body must be JSON.'); }
  const signature = req.headers.get('x-korapay-signature') || req.headers.get('kora-signature');
  if (!await verifyKoraSignature(raw, payload, signature, ctx.c.koraSecret)) {
    return json(ctx, req, 401, { error: 'Invalid webhook signature.' });
  }
  const event = payload.event || '', data = payload.data || {};
  if (event !== 'charge.success') return json(ctx, req, 200, { received: true, ignored: event || 'unknown' });
  const reference = data.reference;
  if (!reference) return json(ctx, req, 200, { received: true, ignored: 'no reference' });
  const settled = await settleKoraCharge(ctx, reference, null);
  return json(ctx, req, 200, { received: true, credited: settled.credited,
    duplicate: settled.duplicate, status: settled.status });
}
async function handleKoraVerify(ctx, req, reference) {
  await rateLimit(ctx, req, 'fund', 60);
  const user = await requireUser(ctx, req);
  if (!ctx.c.koraSecret) throw err(503, 'Kora payments are not live yet.');
  if (!/^ZRV-KORA-[A-Za-z0-9-]{4,64}$/.test(reference)) throw err(404, 'Payment not found.');
  const settled = await settleKoraCharge(ctx, reference, user.customerId);
  return json(ctx, req, 200, { reference, ...settled });
}

// ---------- BillStack + PocketFi (added 2026-12-29 after Kora/Paystack
// restrictions; both fail-closed until secrets are set) ----------
// BillStack docs (docs.billstack.co/create-account.md, verified 2027-01-01):
// base https://api.billstack.co/v2, Bearer secret, envelope
// {status,message,data}; create = POST /thirdparty/generateVirtualAccount/
// {reference,email,phone,firstName,lastName,bank} (the guessed
// /reserved-accounts path 404s with HTML — live error 2027-01-01), lookup
// POST /thirdparty/getVirtualAccount/ by merchant `reference` or `email`,
// providers
// 9PSB/SAFEHAVEN/PROVIDUS/PALMPAY; webhook PAYMENT_NOTIFICATION signed
// x-wiaxy-signature-256 = HMAC-SHA256 hex of "{timestamp}.{rawBody}" with
// x-wiaxy-timestamp (reject >5min old). Payload data carries reference =
// merchant_reference = the virtual-account reference supplied at creation,
// wiaxy_ref/transaction_ref = unique interbank transaction ref, amount,
// account{account_number,...}. No documented transaction-verify endpoint was
// reachable in the public docs, so crediting requires: valid signature +
// fresh timestamp + merchant_reference matching an account WE created for a
// Zorva customer + account_number matching the stored account. Amount
// credited = amount received (dedicated account, any-amount funding).
// PocketFi docs (developer.pocketfi.ng): base https://api.pocketfi.ng/api/v1,
// Bearer token; POST /checkout/request {first_name,last_name,phone,
// business_id,email,redirect_link,amount(naira string)} ->
// {status,payment_id,payment_link}; POST /checkout/confirm {payment_id} ->
// {status,amount,account,payment_id}; webhook header HTTP_POCKETFI_SIGNATURE
// = HMAC-SHA512 hex of raw body with secret key, payload
// {order{amount,...},transaction{reference},account_number,customer{email}}.
// Crediting requires stored pending payment + confirm status success +
// amount match, exactly once via ledger reference.
async function gatewayCall(ctx, name, base, secret, method, path, body) {
  let res;
  try {
    res = await ctx.fetchImpl(base + path, { method,
      headers: { Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json', Accept: 'application/json',
        'User-Agent': 'ZorvaBackend/1.0' },
      body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) { throw err(502, `Could not reach ${name} (${method} ${path}): ${e.message}`); }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { throw err(502, `${name} non-JSON (${method} ${path}, HTTP ${res.status})`); }
  if (!res.ok || data.status === false) {
    throw err(res.status >= 400 && res.status < 500 && res.status !== 401 ? 400 : 502,
      `${name} rejected ${method} ${path}: ${data.message || res.status}`);
  }
  return data;
}
const billstackConfigured = (ctx) => Boolean(ctx.c.billstackSecret);
// Any-amount dedicated account: credit = received - flat fee. Customer
// who wants N credits transfers N + fee (shown on payment page).
const billstackNetKobo = (ctx, grossKobo) => grossKobo - ctx.c.billstackFeeKobo;
const pocketfiConfigured = (ctx) => Boolean(ctx.c.pocketfiSecret && ctx.c.pocketfiBusinessId);
function parseBillstackAccount(data) {
  const d = (data && data.data) || data || {};
  const list = Array.isArray(d.account) ? d.account : (d.account ? [d.account] : [d]);
  const a = list.find((x) => x && (x.account_number || x.accountNumber)) || {};
  return { accountNumber: String(a.account_number || a.accountNumber || ''),
    accountName: a.account_name || a.accountName || d.account_name || null,
    bankName: a.bank_name || a.bankName || a.bank_id || a.bank || null,
    reference: d.reference || null, merchantReference: d.merchant_reference || null };
}
const BILLSTACK_BANK_NAMES = { '9PSB': '9PSB Bank', SAFEHAVEN: 'Safehaven MFB',
  PROVIDUS: 'Providus Bank', PALMPAY: 'PalmPay Bank' };
async function createBillstackAccount(ctx, user, firstName, lastName, phone, identity) {
  const merchantReference = 'ZRV-BS-' + user.customerId;
  let lastErr = null;
  // PALMPAY bank requires customer BVN/NIN (docs.billstack.co/create-account);
  // PalmPay->PalmPay avoids PalmPay's fraud flag on tier-0 9PSB/Safehaven
  // accounts (2027-01-01). Identity is passed through, never stored/logged.
  const banks = identity ? ['PALMPAY', ...ctx.c.billstackBanks] : ctx.c.billstackBanks;
  for (const bank of banks) {
    try {
      const created = await gatewayCall(ctx, 'BillStack', ctx.c.billstackBase,
        ctx.c.billstackSecret, 'POST', '/thirdparty/generateVirtualAccount/',
        { reference: merchantReference, email: user.email, phone, firstName,
          lastName, bank,
          ...(bank === 'PALMPAY' && identity
            ? { idType: identity.idType, idNumber: identity.idNumber } : {}) });
      const va = parseBillstackAccount(created);
      if (!va.accountNumber) throw err(502, 'BillStack did not return an account number.');
      if (!va.bankName || BILLSTACK_BANK_NAMES[String(va.bankName).toUpperCase()]) {
        va.bankName = BILLSTACK_BANK_NAMES[bank] || bank;
      }
      await ctx.db.prepare(`INSERT INTO gateway_accounts(customer_id,gateway,account_number,
          bank_name,account_name,merchant_reference,created_at) VALUES(?,'billstack',?,?,?,?,?)
        ON CONFLICT(customer_id,gateway) DO UPDATE SET account_number=excluded.account_number,
          bank_name=excluded.bank_name, account_name=excluded.account_name,
          merchant_reference=excluded.merchant_reference`)
        .bind(user.customerId, va.accountNumber, va.bankName, va.accountName,
          merchantReference, nowIso()).run();
      return va;
    } catch (e) { lastErr = e; } // bank not enabled for merchant etc: try next
  }
  throw lastErr || err(502, 'BillStack account creation failed.');
}
function deriveBillstackIdentity(ctx, user, body) {
  // No customer form (Braham 2027-01-01): name from Zorva email, phone
  // placeholder unless customer supplied one in fallback flow.
  const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  const local = String(user.email || '').split('@')[0];
  const parts = local.split(/[^A-Za-z]+/).filter((w) => w.length >= 2).map(cap);
  const givenFirst = String(body.firstName || '').trim().slice(0, 100);
  const givenLast = String(body.lastName || '').trim().slice(0, 100);
  const givenPhone = String(body.phone || '').replace(/[^\d+]/g, '').slice(0, 20);
  const phoneOk = givenPhone.replace(/\D/g, '').length >= 10;
  return {
    firstName: givenFirst || parts[0] || 'Zorva',
    lastName: givenLast || parts.slice(1).join(' ') || 'Customer',
    phone: phoneOk ? givenPhone : ctx.c.billstackDefaultPhone,
    phoneIsPlaceholder: !phoneOk,
  };
}
async function handleBillstackAccount(ctx, req) {
  await rateLimit(ctx, req, 'fund', 30);
  const user = await requireUser(ctx, req);
  const body = await readJson(req);
  assertCustomerMatches(user, body);
  if (!billstackConfigured(ctx)) throw err(503, 'BillStack payments are not live yet. Use USDT for now.');
  await ensureWallet(ctx, user.customerId, user.email, user.id);
  const existing = await ctx.db.prepare(
    "SELECT * FROM gateway_accounts WHERE customer_id=? AND gateway='billstack'")
    .bind(user.customerId).first();
  const idn = deriveBillstackIdentity(ctx, user, body);
  const idType = ['nin', 'bvn'].includes(String(body.idType || '').toLowerCase())
    ? String(body.idType).toLowerCase() : null;
  const idNumber = String(body.idNumber || '').replace(/\D/g, '');
  const identity = idType && idNumber.length === 11 ? { idType, idNumber } : null;
  const showExisting = () => json(ctx, req, 200, { customerId: user.customerId, existing: true,
    virtualAccount: { accountNumber: existing.account_number,
      accountName: existing.account_name, bankName: existing.bank_name },
    feeNgn: ctx.c.billstackFeeKobo / 100,
    note: 'Transfer credits + \u20a6' + (ctx.c.billstackFeeKobo / 100).toFixed(2) + ' fee; credits land automatically (1 credit = \u20a61).' });
  if (existing && existing.account_number) {
    // Upgrade legacy 9PSB (sender apps flag them) automatically, no form.
    const is9psb = /9psb/i.test(String(existing.bank_name || ''));
    const wantPalmpay = identity && !/palmpay/i.test(String(existing.bank_name || ''));
    if ((!is9psb && !wantPalmpay) || ctx.c.billstackBanks[0] === '9PSB') return showExisting();
    try {
      const va = await createBillstackAccount(ctx, user, idn.firstName, idn.lastName, idn.phone, identity);
      if (va.accountNumber !== existing.account_number) {
        return json(ctx, req, 200, { customerId: user.customerId, existing: false,
          upgraded: true, virtualAccount: va,
          feeNgn: ctx.c.billstackFeeKobo / 100,
          note: 'New account number \u2014 use this one. Transfer credits + fee; credits land automatically.' });
      }
    } catch (e) {
      if (idn.phoneIsPlaceholder && /phone/i.test(e.message || '')) {
        throw Object.assign(err(422, 'Your bank needs a phone number for this account.'),
          { code: 'needs_phone' });
      }
      /* else keep showing existing account */
    }
    return showExisting();
  }
  try {
    const va = await createBillstackAccount(ctx, user, idn.firstName, idn.lastName, idn.phone, identity);
    return json(ctx, req, 201, { customerId: user.customerId, existing: false,
      virtualAccount: va,
      feeNgn: ctx.c.billstackFeeKobo / 100,
    note: 'Transfer credits + \u20a6' + (ctx.c.billstackFeeKobo / 100).toFixed(2) + ' fee; credits land automatically (1 credit = \u20a61).' });
  } catch (e) {
    if (idn.phoneIsPlaceholder) {
      // Placeholder rejected (any reason): minimal fallback = phone only.
      throw Object.assign(err(422, 'Your bank needs a phone number for this account.'),
        { code: 'needs_phone', cause: e.message });
    }
    throw e;
  }
}
async function logWebhook(ctx, row) {
  try {
    await ctx.db.prepare(`INSERT INTO webhook_events(gateway,outcome,event,reference,
        merchant_reference,account_number,amount_kobo,detail,created_at)
      VALUES('billstack',?,?,?,?,?,?,?,?)`)
      .bind(row.outcome, row.event || null, row.reference || null,
        row.merchantReference || null, row.accountNumber || null,
        row.amountKobo ?? null, String(row.detail || '').slice(0, 2000), nowIso()).run();
  } catch (e) { console.log('webhook log failed', e.message); }
}
// BillStack getTransaction (docs.billstack.co/get-transaction.md):
// POST /thirdparty/getTransaction/ {session_id} -> data{amount,status,
// nuban,transaction_ref}. Live webhooks arrive UNSIGNED (no x-wiaxy-*
// headers, proven 2027-01-01), so this API confirmation is the proof.
async function billstackVerifyTxn(ctx, sessionId) {
  if (!sessionId) return null;
  try {
    const res = await gatewayCall(ctx, 'BillStack', ctx.c.billstackBase,
      ctx.c.billstackSecret, 'POST', '/thirdparty/getTransaction/',
      { session_id: String(sessionId) });
    const d = res.data || res;
    if (!d || !/^(success|paid|completed|successful)$/i.test(String(d.status || ''))) return { _unverified: true,
      status: d && d.status, amount: d && d.amount, nuban: d && d.nuban,
      message: res.message };
    return d;
  } catch (e) { return { _unverified: true, error: e.message }; }
}
async function handleBillstackWebhook(ctx, req) {
  const raw = await req.text();
  if (!billstackConfigured(ctx)) throw err(503, 'BillStack not configured yet.');
  const ts = req.headers.get('x-wiaxy-timestamp');
  const sig = req.headers.get('x-wiaxy-signature-256');
  const legacy = req.headers.get('x-wiaxy-signature');
  // SECURITY AUDIT 2027-01-01: account existence is NOT payment proof.
  // merchant_reference (ZRV-BS-<customerId>) and account_number are known
  // to the customer, so the old unsigned path let any customer forge a
  // webhook and credit themselves arbitrary amounts. Now: credit only on
  // valid sig256, valid legacy md5(secret), or an unsigned event whose
  // exact transaction_ref+amount BillStack's own API confirms below.
  // Header NAMES logged (never values) to learn what BillStack sends.
  const headerNames = [...req.headers.keys()].join(',');
  let unsigned = true;
  if (ts && sig) {
    const expected = await hmacSha256Hex(ctx.c.billstackSecret, `${ts}.${raw}`);
    if (!timingSafeEqual(String(sig).trim().toLowerCase(), expected)) {
      await logWebhook(ctx, { outcome: 'rejected_bad_signature',
        detail: 'headers=' + headerNames + ' body=' + raw.slice(0, 1200) });
      return json(ctx, req, 401, { error: 'Invalid webhook signature.' });
    }
    unsigned = false;
  } else if (legacy && timingSafeEqual(String(legacy).trim().toLowerCase(),
      md5Hex(ctx.c.billstackSecret))) {
    unsigned = false;
  }
  // Signature valid. Do NOT reject stale timestamps: BillStack retries
  // non-200 deliveries, and a retry carrying the original timestamp would
  // be rejected forever (2027-01-01 transfers never credited). Replay is
  // harmless: ledger reference = unique transaction ref, credit once.
  let payload; try { payload = JSON.parse(raw); } catch { throw bad('Webhook body must be JSON.'); }
  const data = payload.data || payload;
  const event = payload.event || data.event || data.type || '';
  if (!/PAYMENT_NOTIF|RESERVED_ACCOUNT_TRANSACTION|payment/i.test(String(event))) {
    await logWebhook(ctx, { outcome: 'ignored_event', event: String(event),
      detail: raw.slice(0, 300) });
    return json(ctx, req, 200, { received: true, ignored: event || 'unknown' });
  }
  // Field-name tolerant (docs example vs live payload may differ):
  // merchant ref may arrive as merchant_reference, reference (our
  // ZRV-BS-... value), or nested; account number likewise.
  const reference = data.reference || data.transaction_ref || data.wiaxy_ref || null;
  let merchantReference = data.merchant_reference || data.merchantReference ||
    (String(reference || '').startsWith('ZRV-BS-') ? reference : null);
  const accountNumber = String((data.account && (data.account.account_number || data.account.accountNumber)) ||
    data.account_number || data.accountNumber || data.virtual_account_number || '');
  let acct = merchantReference ? await ctx.db.prepare(
    "SELECT * FROM gateway_accounts WHERE gateway='billstack' AND merchant_reference=?")
    .bind(String(merchantReference)).first() : null;
  if (!acct && accountNumber) {
    acct = await ctx.db.prepare(
      "SELECT * FROM gateway_accounts WHERE gateway='billstack' AND account_number=?")
      .bind(accountNumber).first();
    if (acct) merchantReference = acct.merchant_reference;
  }
  const amtRaw = data.amount ?? data.amount_paid ?? data.amountPaid ?? data.value ??
    data.credit_amount ?? data.transaction_amount;
  const amountKobo = data.amount_kobo != null ? Math.round(Number(data.amount_kobo))
    : Math.round(Number(String(amtRaw ?? '').replace(/[^0-9.]/g, '')) * 100);
  if (!acct) {
    await logWebhook(ctx, { outcome: 'ignored_unknown_account', event: String(event),
      reference: reference && String(reference), merchantReference,
      accountNumber, amountKobo: Number.isFinite(amountKobo) ? amountKobo : null,
      detail: raw.slice(0, 400) });
    return json(ctx, req, 200, { received: true, ignored: 'unknown account' });
  }
  if (!Number.isInteger(amountKobo) || amountKobo <= 0 ||
      amountKobo > ctx.c.maxFund * 100 * 10) {
    await logWebhook(ctx, { outcome: 'ignored_bad_amount', event: String(event),
      reference: reference && String(reference), merchantReference,
      accountNumber, detail: raw.slice(0, 400) });
    return json(ctx, req, 200, { received: true, ignored: 'bad amount' });
  }
  if (unsigned) {
    // Untrusted until BillStack's API confirms THIS transaction (ref +
    // amount) on THIS account. No match = pending, no credit, alert.
    let verified = false;
    const wantRef = String(data.transaction_ref || data.wiaxy_ref ||
      data.session_id || data.sessionId || '');
    const apiTxn = await billstackVerifyTxn(ctx, wantRef);
    if (apiTxn && !apiTxn._unverified) {
      const apiAmt = Math.round(Number(String(apiTxn.amount ?? '')
        .replace(/[^0-9.]/g, '')) * 100);
      verified = String(apiTxn.nuban || apiTxn.account_number || '') ===
          String(acct.account_number || '') && apiAmt === amountKobo;
    }
    try {
      const res = await gatewayCall(ctx, 'BillStack', ctx.c.billstackBase,
        ctx.c.billstackSecret, 'POST', '/thirdparty/getVirtualAccount/',
        { reference: acct.merchant_reference });
      const d = res.data || res;
      const lists = [d.transactions, d.payments, d.history,
        d.transaction_history, res.transactions].filter(Array.isArray);
      verified = verified || (accountNumber === String(acct.account_number || '') &&
        lists.some((list) => list.some((t) => {
          const tRef = String(t.transaction_ref || t.wiaxy_ref ||
            t.reference || t.session_id || '');
          const tAmt = Math.round(Number(String(t.amount ??
            t.amount_paid ?? '').replace(/[^0-9.]/g, '')) * 100);
          return wantRef && tRef === wantRef && tAmt === amountKobo;
        })));
    } catch (e) { verified = false; }
    if (!verified) {
      await logWebhook(ctx, { outcome: 'pending_unsigned_unverified',
        event: String(event), reference: reference && String(reference),
        merchantReference, accountNumber, amountKobo,
        detail: 'apiTxn=' + JSON.stringify(apiTxn).slice(0, 300) +
          ' headers=' + headerNames + ' body=' + raw.slice(0, 400) });
      await ctx.notify(`⚠️ Zorva: unsigned BillStack webhook NOT credited ` +
        `(₦${(amountKobo / 100).toLocaleString('en-NG')}, acct ${accountNumber}, ` +
        `ref ${wantRef || reference || '?'}). Verify in BillStack dashboard; ` +
        `if real, customer can tap "I've sent it" or credit manually.`);
      return json(ctx, req, 200, { received: true, credited: false,
        pending: true, reason: 'unsigned webhook awaiting verification' });
    }
  }
  const txnRef = data.transaction_ref || data.wiaxy_ref || data.session_id ||
    data.sessionId || (String(reference || '').startsWith('ZRV-BS-') ? null : reference) ||
    ('acct-' + accountNumber + '-' + amountKobo + '-' + (data.created_at || data.date || ts));
  const ledgerRef = 'ZRV-BILLSTACK-' + String(txnRef);
  const netKobo = billstackNetKobo(ctx, amountKobo);
  if (netKobo <= 0) {
    await logWebhook(ctx, { outcome: 'ignored_fee_exceeds_amount', event: String(event),
      reference: String(txnRef), merchantReference, accountNumber, amountKobo,
      detail: 'gross=' + amountKobo + ' fee=' + ctx.c.billstackFeeKobo });
    return json(ctx, req, 200, { received: true, credited: false,
      reason: 'amount does not cover transfer fee' });
  }
  const result = await creditWallet(ctx, { customerId: acct.customer_id,
    amountKobo: netKobo, reference: ledgerRef, channel: 'billstack', event: 'PAYMENT_NOTIFICATION' });
  await logWebhook(ctx, { outcome: result.credited ? (unsigned ? 'credited_unsigned_api_verified' : 'credited') : 'duplicate',
    event: String(event), reference: String(txnRef), merchantReference,
    accountNumber, amountKobo, detail: 'gross=' + amountKobo + ' fee=' + ctx.c.billstackFeeKobo + ' net=' + netKobo });
  if (result.credited) {
    await ctx.notify(`\u{1F4B0} Zorva wallet funded via BillStack: \u20A6${(amountKobo / 100).toLocaleString('en-NG')} ` +
      `by ${result.wallet.customer_id}. New balance \u20A6${(result.wallet.balance_kobo / 100).toLocaleString('en-NG')}. Ref ${txnRef}`);
  }
  return json(ctx, req, 200, { received: true, credited: result.credited,
    duplicate: Boolean(result.duplicate), grossKobo: amountKobo,
    feeKobo: ctx.c.billstackFeeKobo, creditedKobo: result.credited ? netKobo : 0 });
}
// Fallback check ("I've sent it"): ask BillStack for the customer's
// account (documented getVirtualAccount); if the response carries any
// transaction list, credit unseen transfers idempotently. Also returns
// current balance so the page can confirm. Webhook stays primary.
async function handleBillstackCheck(ctx, req) {
  await rateLimit(ctx, req, 'fund', 60);
  const user = await requireUser(ctx, req);
  if (!billstackConfigured(ctx)) throw err(503, 'BillStack payments are not live yet.');
  const acct = await ctx.db.prepare(
    "SELECT * FROM gateway_accounts WHERE customer_id=? AND gateway='billstack'")
    .bind(user.customerId).first();
  let creditedKobo = 0, checked = false, note = null;
  if (acct) {
    try {
      const res = await gatewayCall(ctx, 'BillStack', ctx.c.billstackBase,
        ctx.c.billstackSecret, 'POST', '/thirdparty/getVirtualAccount/',
        { reference: acct.merchant_reference });
      checked = true;
      const d = res.data || res;
      const lists = [d.transactions, d.payments, d.history, d.transaction_history,
        res.transactions].filter(Array.isArray);
      for (const list of lists) {
        for (const t of list) {
          const amt = Math.round(Number(String(t.amount ?? t.amount_paid ?? '')
            .replace(/[^0-9.]/g, '')) * 100);
          const ref = t.transaction_ref || t.wiaxy_ref || t.reference || t.session_id;
          if (!ref || !Number.isInteger(amt) || amt <= 0) continue;
          const net = billstackNetKobo(ctx, amt);
          if (net <= 0) continue;
          const r = await creditWallet(ctx, { customerId: user.customerId,
            amountKobo: net, reference: 'ZRV-BILLSTACK-' + String(ref),
            channel: 'billstack', event: 'PAYMENT_NOTIFICATION_POLL' });
          if (r.credited) creditedKobo += net;
        }
      }
      if (!lists.length) note = 'BillStack account confirmed; no transaction list in response.';
    } catch (e) { note = 'BillStack check failed: ' + e.message; }
    // Replay held unsigned webhooks: credit only if BillStack's
    // getTransaction API confirms that exact session/amount/account.
    try {
      const pend = await ctx.db.prepare(
        `SELECT reference,amount_kobo,detail FROM webhook_events
         WHERE gateway='billstack' AND outcome='pending_unsigned_unverified'
           AND merchant_reference=? ORDER BY id DESC LIMIT 10`)
        .bind(acct.merchant_reference).all();
      for (const row of (pend.results || [])) {
        let sessionId = null;
        try {
          const body = JSON.parse(String(row.detail || '').split(' body=')[1] || '{}');
          const d = body.data || body;
          sessionId = d.transaction_ref || d.wiaxy_ref || d.session_id;
        } catch (e) { /* fall through */ }
        const txn = await billstackVerifyTxn(ctx, sessionId);
        if (!txn || txn._unverified) continue;
        const amt = Math.round(Number(String(txn.amount ?? '')
          .replace(/[^0-9.]/g, '')) * 100);
        if (String(txn.nuban || txn.account_number || '') !==
            String(acct.account_number || '') || amt !== row.amount_kobo) continue;
        const net = billstackNetKobo(ctx, amt);
        if (net <= 0) continue;
        const r = await creditWallet(ctx, { customerId: user.customerId,
          amountKobo: net, reference: 'ZRV-BILLSTACK-' + String(sessionId),
          channel: 'billstack', event: 'PAYMENT_NOTIFICATION_POLL' });
        if (r.credited) { creditedKobo += net; checked = true; note = null; }
      }
    } catch (e) { /* pending replay best-effort */ }
  }
  const wallet = await getWalletRow(ctx, user.customerId);
  return json(ctx, req, 200, { checked, creditedKobo, feeKobo: ctx.c.billstackFeeKobo, note,
    balanceKobo: wallet ? wallet.balance_kobo : 0,
    balanceNgn: wallet ? wallet.balance_kobo / 100 : 0 });
}
async function settlePocketfiPayment(ctx, paymentId, expectedCustomerId) {
  const pending = await ctx.db.prepare(
    "SELECT * FROM gateway_payments WHERE reference=? AND gateway='pocketfi'")
    .bind(paymentId).first();
  if (!pending) return { status: 'unknown', credited: false, duplicate: false };
  if (expectedCustomerId && pending.customer_id !== expectedCustomerId) {
    throw err(404, 'Payment not found.');
  }
  const verified = await gatewayCall(ctx, 'PocketFi', ctx.c.pocketfiBase,
    ctx.c.pocketfiSecret, 'POST', '/checkout/confirm', { payment_id: paymentId });
  const status = String(verified.status || '').toLowerCase();
  if (!['success', 'successful', 'completed', 'paid'].includes(status)) {
    return { status: status || 'pending', credited: false, duplicate: false };
  }
  if (verified.payment_id && String(verified.payment_id) !== paymentId) {
    return { status: 'ignored', credited: false, duplicate: false, reason: 'reference' };
  }
  const amountKobo = Math.round(Number(verified.amount) * 100);
  if (!Number.isInteger(amountKobo) || amountKobo !== pending.amount_kobo) {
    await ctx.notify(`⚠️ Zorva: PocketFi amount mismatch ref ${paymentId} ` +
      `expected ₦${pending.amount_kobo / 100} got ₦${Number(verified.amount) || 0}. Not credited.`);
    return { status: 'ignored', credited: false, duplicate: false, reason: 'amount' };
  }
  const result = await creditWallet(ctx, { customerId: pending.customer_id,
    email: pending.email, amountKobo, reference: 'ZRV-POCKETFI-' + paymentId,
    channel: 'pocketfi', event: 'checkout.success' });
  if (result.credited) {
    await ctx.db.prepare("UPDATE gateway_payments SET status='paid', updated_at=? WHERE reference=?")
      .bind(nowIso(), paymentId).run();
    await ctx.notify(`💰 Zorva wallet funded via PocketFi: ₦${(amountKobo / 100).toLocaleString('en-NG')} ` +
      `by ${result.wallet.customer_id}. New balance ₦${(result.wallet.balance_kobo / 100).toLocaleString('en-NG')}. Ref ${paymentId}`);
  }
  return { status: 'success', credited: result.credited,
    duplicate: Boolean(result.duplicate), amountNgn: amountKobo / 100,
    balanceNgn: result.wallet ? result.wallet.balance_kobo / 100 : null };
}
async function handlePocketfiInitialize(ctx, req) {
  await rateLimit(ctx, req, 'fund', 30);
  const user = await requireUser(ctx, req);
  const body = await readJson(req);
  assertCustomerMatches(user, body);
  if (!pocketfiConfigured(ctx)) throw err(503, 'PocketFi payments are not live yet. Use USDT for now.');
  const amountNgn = Number(body.amountCredits ?? body.amountNgn);
  if (!Number.isFinite(amountNgn) || amountNgn < ctx.c.minFund || amountNgn > ctx.c.maxFund) {
    throw bad(`amountCredits must be between ${ctx.c.minFund} and ${ctx.c.maxFund}.`);
  }
  const firstName = String(body.firstName || '').trim().slice(0, 100);
  const lastName = String(body.lastName || '').trim().slice(0, 100);
  const phone = String(body.phone || '').replace(/[^\d+]/g, '').slice(0, 20);
  if (!firstName || !lastName || phone.replace(/\D/g, '').length < 10) {
    throw bad('PocketFi needs your first name, last name and phone number.');
  }
  await ensureWallet(ctx, user.customerId, user.email, user.id);
  const amount = Math.round(amountNgn); // 1 credit = ₦1
  const init = await gatewayCall(ctx, 'PocketFi', ctx.c.pocketfiBase,
    ctx.c.pocketfiSecret, 'POST', '/checkout/request', {
      first_name: firstName, last_name: lastName, phone,
      business_id: ctx.c.pocketfiBusinessId, email: user.email,
      redirect_link: `${ctx.c.siteUrl}/?pocketfi_ref=PENDING#dashboard/add-funds`,
      amount: String(amount) });
  const paymentId = init && (init.payment_id || init.paymentId);
  const paymentLink = init && (init.payment_link || init.paymentLink);
  if (!paymentId || !paymentLink) throw err(502, 'PocketFi did not return a checkout link.');
  await ctx.db.prepare(`INSERT INTO gateway_payments(reference,gateway,customer_id,email,
      amount_kobo,status,created_at,updated_at) VALUES(?,'pocketfi',?,?,?,'pending',?,?)
    ON CONFLICT(reference) DO NOTHING`)
    .bind(String(paymentId), user.customerId, user.email, amount * 100, nowIso(), nowIso()).run();
  return json(ctx, req, 201, { reference: String(paymentId),
    checkout_url: paymentLink, checkoutUrl: paymentLink,
    amountNgn: amount, amountCredits: amount, currency: 'NGN', customerId: user.customerId });
}
async function handlePocketfiWebhook(ctx, req) {
  const raw = await req.text();
  if (!pocketfiConfigured(ctx)) throw err(503, 'PocketFi not configured yet.');
  const sig = req.headers.get('http_pocketfi_signature') ||
    req.headers.get('x-pocketfi-signature');
  if (!sig) return json(ctx, req, 401, { error: 'Invalid webhook signature.' });
  const key = await crypto.subtle.importKey('raw',
    new TextEncoder().encode(ctx.c.pocketfiSecret),
    { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const expected = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  if (!timingSafeEqual(String(sig).trim().toLowerCase(), expected)) {
    return json(ctx, req, 401, { error: 'Invalid webhook signature.' });
  }
  let payload; try { payload = JSON.parse(raw); } catch { throw bad('Webhook body must be JSON.'); }
  const reference = (payload.transaction && payload.transaction.reference) ||
    payload.reference || payload.payment_id;
  if (!reference) return json(ctx, req, 200, { received: true, ignored: 'no reference' });
  const settled = await settlePocketfiPayment(ctx, String(reference), null);
  return json(ctx, req, 200, { received: true, credited: settled.credited,
    duplicate: settled.duplicate, status: settled.status });
}
async function handlePocketfiVerify(ctx, req, reference) {
  await rateLimit(ctx, req, 'fund', 60);
  const user = await requireUser(ctx, req);
  if (!pocketfiConfigured(ctx)) throw err(503, 'PocketFi payments are not live yet.');
  const settled = await settlePocketfiPayment(ctx, reference, user.customerId);
  return json(ctx, req, 200, { reference, ...settled });
}

// ---------- crypto (ZPay USDT watcher) ----------
const normalizeNetwork = (v) => v ? (NETWORK_ALIASES[String(v).trim().toLowerCase()] || null) : 'bep20';
const formatUsdt = (milli) => `${Math.floor(milli / 1000)}.${String(milli % 1000).padStart(3, '0')}`;
const milliToRaw = (milli, decimals) => (BigInt(milli) * (10n ** BigInt(decimals - 3))).toString();
const padTopic = (a) => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();

async function createCryptoInvoice(ctx, { customerId, email, amountUsd, amountNgn, network, merchantId, merchantReference, metadataJson, feeMilliUsd, testMode }) {
  const chainKey = normalizeNetwork(network);
  if (!chainKey) throw bad(`Unknown network "${network}". Use bep20, polygon or solana.`);
  const chain = ctx.c.chains[chainKey];
  if (!chain.address) throw err(503, `Crypto payments on ${chain.label} not configured.`);
  let baseUsd, creditKobo;
  if (amountUsd !== undefined && amountUsd !== null && amountUsd !== '') {
    baseUsd = Math.round(Number(amountUsd) * 100) / 100;
    if (!Number.isFinite(baseUsd) || baseUsd <= 0) throw bad('amountUsd must be a positive number.');
    creditKobo = Math.round(baseUsd * ctx.c.usdNgnRate * 100);
  } else if (amountNgn !== undefined && amountNgn !== null && amountNgn !== '') {
    const ngn = Number(amountNgn);
    if (!Number.isFinite(ngn) || ngn <= 0) throw bad('amountNgn must be a positive number.');
    baseUsd = Math.round((ngn / ctx.c.usdNgnRate) * 100) / 100;
    creditKobo = Math.round(ngn * 100);
  } else throw bad('amountUsd (or amountNgn) is required.');
  if (baseUsd < 1 || baseUsd > 10000) throw bad('ZPay amount must be between $1 and $10,000.');
  const t = ctx.now();
  await ctx.db.prepare("UPDATE crypto_invoices SET status='expired' WHERE status='pending' AND expires_at_ms<?").bind(t).run();
  const pending = await ctx.db.prepare(
    "SELECT COUNT(*) AS n FROM crypto_invoices WHERE customer_id=? AND status='pending'").bind(customerId).first();
  if (pending.n >= 10) throw err(429, 'Too many pending crypto invoices. Pay or let one expire first.');
  const reservedRows = (await ctx.db.prepare(
    "SELECT amount_milli_usd FROM crypto_invoices WHERE chain=? AND status IN ('pending','expired','detected') AND created_at_ms>?")
    .bind(chainKey, t - 24 * 3600 * 1000).all()).results || [];
  const reserved = new Set(reservedRows.map((r) => r.amount_milli_usd));
  const baseMilli = Math.round(baseUsd * 1000);
  // Unique-amount suffix identifies the payer. Keep it tiny (1-99 milli,
  // max $0.099) — the old 1-999 range made a $1 invoice ask up to $1.999.
  // Wider range only as overflow if all small suffixes are reserved.
  let suffix = null;
  for (let i = 0; i < 200 && suffix === null; i++) {
    const s = 1 + (crypto.getRandomValues(new Uint16Array(1))[0] % 99);
    if (!reserved.has(baseMilli + s)) suffix = s;
  }
  if (suffix === null) for (let s = 1; s <= 999; s++) if (!reserved.has(baseMilli + s)) { suffix = s; break; }
  if (suffix === null) throw err(429, 'Too many pending invoices for this amount; try again shortly.');
  const amountMilli = baseMilli + suffix;
  // Credit for the exact amount sent, suffix included, so the customer
  // never loses the identification cents.
  if (!merchantId) creditKobo = Math.round(amountMilli * ctx.c.usdNgnRate * 100 / 1000);
  const id = 'ZRV-CRYPTO-' + randHex(6).toUpperCase();
  const expires = t + ctx.c.invoiceExpiryMin * 60000;
  await ctx.db.prepare(`INSERT INTO crypto_invoices(id,customer_id,email,chain,base_usd,amount_milli_usd,
    amount_raw,credit_kobo,status,created_at_ms,expires_at_ms,merchant_id,merchant_reference,metadata_json,fee_milli_usd)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(id, customerId, email || null, chainKey, baseUsd, amountMilli,
      milliToRaw(amountMilli, chain.decimals), creditKobo, testMode ? 'test_pending' : 'pending', t, expires,
      merchantId || null, merchantReference || null, metadataJson || null, feeMilliUsd || 0).run();
  return publicInvoice(ctx, await getInvoiceRow(ctx, id));
}
const getInvoiceRow = (ctx, id) =>
  ctx.db.prepare('SELECT * FROM crypto_invoices WHERE id=?').bind(id).first();
function publicInvoice(ctx, inv) {
  const chain = ctx.c.chains[inv.chain];
  return { id: inv.id, status: inv.status, test: String(inv.status).startsWith('test_'), chain: inv.chain, network: chain.label,
    token: 'USDT', contract: chain.contract, payToAddress: chain.address,
    amountUsdt: formatUsdt(inv.amount_milli_usd), baseUsd: inv.base_usd,
    creditKobo: inv.credit_kobo, creditNgn: inv.credit_kobo / 100,
    confirmationsRequired: chain.confirmations, confirmationsSeen: inv.confirmations_seen || 0,
    txHash: inv.tx_hash, paidLate: Boolean(inv.paid_late),
    createdAt: new Date(inv.created_at_ms).toISOString(),
    expiresAt: new Date(inv.expires_at_ms).toISOString(), paidAt: inv.paid_at,
    instructions: `Send exactly ${formatUsdt(inv.amount_milli_usd)} USDT on ${chain.label} to ${chain.address} ` +
      `within ${ctx.c.invoiceExpiryMin} minutes. Exact amount and network matter. ` +
      `Wallet credits automatically after ${chain.confirmations} confirmations.` };
}
async function rpc(ctx, chain, method, params) {
  let last;
  for (const url of chain.rpcUrls) {
    try {
      const res = await ctx.fetchImpl(url, { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
      const data = await res.json();
      if (data.error) throw new Error(`RPC error: ${data.error.message || JSON.stringify(data.error)}`);
      return data.result;
    } catch (e) { last = e; }
  }
  throw last || new Error(`All ${chain.label} RPC endpoints failed`);
}
async function chainState(ctx, chainKey) {
  await ctx.db.prepare('INSERT OR IGNORE INTO chain_state(chain) VALUES(?)').bind(chainKey).run();
  return ctx.db.prepare('SELECT * FROM chain_state WHERE chain=?').bind(chainKey).first();
}
async function matchTransfer(ctx, chain, t) {
  const used = await ctx.db.prepare('SELECT id FROM crypto_invoices WHERE tx_hash=? AND tx_log_index=?')
    .bind(t.txHash, t.logIndex || 0).first();
  if (used) return false;
  const inv = await ctx.db.prepare(
    `SELECT * FROM crypto_invoices WHERE chain=? AND status IN ('pending','expired') AND tx_hash IS NULL
     AND amount_raw=? AND created_at_ms>? ORDER BY created_at_ms LIMIT 1`)
    .bind(chain.key, t.valueRaw, ctx.now() - 24 * 3600 * 1000).first();
  if (!inv) {
    // Wrong amount / no invoice / double-pay: money arrived but cannot
    // auto-credit. Alert Braham (dust threshold) so it can be credited
    // manually instead of sitting invisible.
    try {
      const milli = Number(BigInt(t.valueRaw) / (10n ** BigInt(chain.decimals - 3)));
      if (milli >= 500) await ctx.notify(`⚠️ Zorva unmatched USDT (${chain.label}): ${formatUsdt(milli)} USDT ` +
        `received, no open invoice for that exact amount — manual credit needed. Tx ${t.txHash}`);
    } catch { /* alert best-effort */ }
    return false;
  }
  const upd = await ctx.db.prepare(
    `UPDATE crypto_invoices SET tx_hash=?, tx_log_index=?, tx_block=?, from_address=?,
     paid_late=CASE WHEN status='expired' THEN 1 ELSE paid_late END, status='detected'
     WHERE id=? AND tx_hash IS NULL`)
    .bind(t.txHash, t.logIndex || 0, t.blockNumber, t.from || null, inv.id).run();
  if (!upd.meta || upd.meta.changes === 0) return false;
  await ctx.notify(`👀 Zorva crypto payment detected (${chain.label}): ${formatUsdt(inv.amount_milli_usd)} USDT ` +
    `from ${inv.customer_id}, waiting ${chain.confirmations} confirmations. Tx ${t.txHash}`);
  return true;
}
async function creditInvoice(ctx, chain, inv) {
  if (inv.merchant_id) {
    await ctx.db.prepare("UPDATE crypto_invoices SET status='paid', paid_at=? WHERE id=? AND status!='paid'")
      .bind(nowIso(), inv.id).run();
    const fresh = await getInvoiceRow(ctx, inv.id);
    await queueZpayWebhook(ctx, fresh);
    await ctx.notify(`💰 ZPay merchant payment (${chain.label}): ${formatUsdt(inv.amount_milli_usd)} USDT ` +
      `for merchant ${inv.merchant_id}, fee ${formatUsdt(inv.fee_milli_usd || 0)} USDT. Tx ${inv.tx_hash}`);
    return true;
  }
  const result = await creditWallet(ctx, { customerId: inv.customer_id, email: inv.email,
    amountKobo: inv.credit_kobo,
    reference: `crypto:${chain.key}:${inv.tx_hash}:${inv.tx_log_index || 0}`,
    channel: `crypto_usdt_${chain.key}`, event: 'crypto.invoice.paid' });
  await ctx.db.prepare("UPDATE crypto_invoices SET status='paid', paid_at=? WHERE id=?")
    .bind(nowIso(), inv.id).run();
  if (result.credited) {
    await ctx.notify(`💰 Zorva wallet funded by crypto (${chain.label}): ${formatUsdt(inv.amount_milli_usd)} USDT ` +
      `(₦${(inv.credit_kobo / 100).toLocaleString('en-NG')}) by ${inv.customer_id}. ` +
      `New balance ₦${(result.wallet.balance_kobo / 100).toLocaleString('en-NG')}. Tx ${inv.tx_hash}`);
  }
  return true;
}
// An invoice can still be paid (incl. late, 24h match window) or is
// awaiting confirmations. With none active there is nothing to detect:
// jump the cursor to the tip instead of hammering public RPCs every
// minute (rate limits were part of why scanning never worked).
async function hasActiveInvoice(ctx, chainKey) {
  const row = await ctx.db.prepare(
    `SELECT COUNT(*) AS n FROM crypto_invoices WHERE chain=? AND (
       status='detected' OR (status!='paid' AND tx_hash IS NULL AND created_at_ms>?))`)
    .bind(chainKey, ctx.now() - 24 * 3600 * 1000).first();
  return row && row.n > 0;
}
async function pollEvm(ctx, chain) {
  const cs = await chainState(ctx, chain.key);
  const latest = Number(BigInt(await rpc(ctx, chain, 'eth_blockNumber', [])));
  let last = cs.last_scanned_block;
  if (!(await hasActiveInvoice(ctx, chain.key))) {
    await ctx.db.prepare('UPDATE chain_state SET last_scanned_block=? WHERE chain=?').bind(latest, chain.key).run();
    return { latest, lastScannedBlock: latest, detected: 0, credited: 0, skipped: 'no active invoices' };
  }
  if (last === null || last === undefined || last > latest) last = Math.max(0, latest - chain.lookbackBlocks);
  let detected = 0, chunks = 0;
  // Bound subrequests per cron run (free tier); progress persists in D1.
  while (last < latest && chunks < 6) {
    const from = last + 1, to = Math.min(latest, from + chain.chunkBlocks - 1);
    const logs = await rpc(ctx, chain, 'eth_getLogs', [{ address: chain.contract,
      fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16),
      topics: [TRANSFER_TOPIC, null, padTopic(chain.address)] }]);
    for (const log of logs || []) {
      const t = { txHash: log.transactionHash,
        logIndex: Number(BigInt(log.logIndex || '0x0')),
        blockNumber: Number(BigInt(log.blockNumber)),
        from: log.topics && log.topics[1] ? '0x' + log.topics[1].slice(-40).toLowerCase() : null,
        valueRaw: BigInt(log.data || '0x0').toString() };
      if (await matchTransfer(ctx, chain, t)) detected++;
    }
    last = to; chunks++;
    await ctx.db.prepare('UPDATE chain_state SET last_scanned_block=? WHERE chain=?').bind(last, chain.key).run();
  }
  let credited = 0;
  const detectedRows = (await ctx.db.prepare(
    "SELECT * FROM crypto_invoices WHERE chain=? AND status='detected' AND tx_hash IS NOT NULL")
    .bind(chain.key).all()).results || [];
  for (const inv of detectedRows) {
    const confs = Math.max(0, latest - inv.tx_block + 1);
    await ctx.db.prepare('UPDATE crypto_invoices SET confirmations_seen=? WHERE id=?').bind(confs, inv.id).run();
    if (confs >= chain.confirmations && await creditInvoice(ctx, chain, inv)) credited++;
  }
  return { latest, lastScannedBlock: last, detected, credited };
}
async function pollSolana(ctx, chain) {
  if (!(await hasActiveInvoice(ctx, chain.key))) {
    return { latest: null, detected: 0, credited: 0, skipped: 'no active invoices' };
  }
  const cs = await chainState(ctx, chain.key);
  let tokenAccount = cs.token_account;
  if (!tokenAccount) {
    const res = await rpc(ctx, chain, 'getTokenAccountsByOwner',
      [chain.address, { mint: chain.contract }, { encoding: 'jsonParsed' }]);
    tokenAccount = res && res.value && res.value[0] && res.value[0].pubkey;
    if (tokenAccount) {
      await ctx.db.prepare('UPDATE chain_state SET token_account=? WHERE chain=?').bind(tokenAccount, chain.key).run();
    } else return { latest: null, detected: 0, credited: 0, note: 'no token account' };
  }
  const latestSlot = await rpc(ctx, chain, 'getSlot', [{ commitment: 'finalized' }]);
  const sigs = await rpc(ctx, chain, 'getSignaturesForAddress',
    [tokenAccount, { limit: 20, commitment: 'finalized',
      ...(cs.last_signature ? { until: cs.last_signature } : {}) }]) || [];
  let detected = 0;
  for (const sigInfo of [...sigs].reverse()) {
    if (sigInfo.err) continue;
    const tx = await rpc(ctx, chain, 'getTransaction',
      [sigInfo.signature, { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0 }]);
    if (!tx || !tx.meta) continue;
    const keys = (tx.transaction.message.accountKeys || []).map((k) => typeof k === 'string' ? k : k.pubkey);
    const idx = keys.indexOf(tokenAccount);
    const bal = (list) => {
      const b = (list || []).find((x) => x.accountIndex === idx && x.mint === chain.contract);
      return b ? BigInt(b.uiTokenAmount.amount) : 0n;
    };
    const delta = bal(tx.meta.postTokenBalances) - bal(tx.meta.preTokenBalances);
    if (delta <= 0n) continue;
    if (await matchTransfer(ctx, chain, { txHash: sigInfo.signature, logIndex: 0,
      blockNumber: sigInfo.slot, from: null, valueRaw: delta.toString() })) detected++;
  }
  if (sigs.length) {
    await ctx.db.prepare('UPDATE chain_state SET last_signature=? WHERE chain=?').bind(sigs[0].signature, chain.key).run();
  }
  let credited = 0;
  const rows = (await ctx.db.prepare(
    "SELECT * FROM crypto_invoices WHERE chain='solana' AND status='detected' AND tx_hash IS NOT NULL").all()).results || [];
  for (const inv of rows) {
    const confs = Math.max(chain.confirmations, latestSlot - inv.tx_block + 1);
    await ctx.db.prepare('UPDATE crypto_invoices SET confirmations_seen=? WHERE id=?').bind(confs, inv.id).run();
    if (await creditInvoice(ctx, chain, inv)) credited++;
  }
  return { latest: latestSlot, detected, credited };
}
async function pollCrypto(ctx) {
  needDb(ctx);
  await ctx.db.prepare("UPDATE crypto_invoices SET status='expired' WHERE status='pending' AND expires_at_ms<?")
    .bind(ctx.now()).run();
  const perChain = {}; let detected = 0, credited = 0;
  for (const chain of Object.values(ctx.c.chains)) {
    if (!chain.address) { perChain[chain.key] = { skipped: 'not configured' }; continue; }
    try {
      perChain[chain.key] = chain.type === 'solana' ? await pollSolana(ctx, chain) : await pollEvm(ctx, chain);
      await ctx.db.prepare('INSERT OR IGNORE INTO chain_state(chain) VALUES(?)').bind(chain.key).run();
      await ctx.db.prepare('UPDATE chain_state SET last_polled_ms=?, last_error=NULL WHERE chain=?')
        .bind(ctx.now(), chain.key).run();
    } catch (e) {
      perChain[chain.key] = { error: e.message };
      try {
        await ctx.db.prepare('INSERT OR IGNORE INTO chain_state(chain) VALUES(?)').bind(chain.key).run();
        const prev = await ctx.db.prepare('SELECT last_error FROM chain_state WHERE chain=?').bind(chain.key).first();
        await ctx.db.prepare('UPDATE chain_state SET last_error=? WHERE chain=?')
          .bind(String(e.message).slice(0, 300), chain.key).run();
        if (!prev || !prev.last_error) await ctx.notify(`🚨 ZPay watcher failing on ${chain.label}: ${e.message}. Payments on this network may not confirm until fixed.`);
      } catch { /* monitoring best-effort */ }
    }
    detected += perChain[chain.key].detected || 0;
    credited += perChain[chain.key].credited || 0;
  }
  return { detected, credited, perChain };
}

// ---------- ZPay for Business (merchant USDT infrastructure) ----------
// Merchants create invoices via API key; payments land on Zorva addresses,
// watcher confirms, signed webhook fires. Payouts manual in MVP.
// Fee proposal: 1% (100 bps), min $0.10, taken from settlement balance.
async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}
function zpayInvoiceOut(ctx, inv) {
  const base = publicInvoice(ctx, inv);
  return { ...base, reference: inv.merchant_reference, merchantId: inv.merchant_id,
    feeUsdt: formatUsdt(inv.fee_milli_usd || 0),
    netUsdt: formatUsdt(Math.max(0, inv.amount_milli_usd - (inv.fee_milli_usd || 0))),
    metadata: inv.metadata_json ? JSON.parse(inv.metadata_json) : null };
}
async function queueZpayWebhook(ctx, inv) {
  const merchant = await ctx.db.prepare('SELECT * FROM zpay_merchants WHERE id=?')
    .bind(inv.merchant_id).first();
  if (!merchant || !merchant.webhook_url) return;
  const payload = { id: 'evt_' + randHex(8), event: 'invoice.paid', createdAt: nowIso(), invoice: zpayInvoiceOut(ctx, inv) };
  await ctx.db.prepare(`INSERT OR IGNORE INTO zpay_webhook_deliveries
    (id,merchant_id,invoice_id,event,payload_json,status,attempts,next_attempt_ms,created_at)
    VALUES(?,?,?,'invoice.paid',?,'pending',0,?,?)`)
    .bind('ZPAY-WH-' + randHex(6).toUpperCase(), merchant.id, inv.id,
      JSON.stringify(payload), ctx.now(), nowIso()).run();
  await deliverZpayWebhooks(ctx);
}
async function deliverZpayWebhooks(ctx) {
  let delivered = 0, failed = 0;
  const rows = (await ctx.db.prepare(
    `SELECT d.*, m.webhook_url, m.webhook_secret FROM zpay_webhook_deliveries d
     JOIN zpay_merchants m ON m.id=d.merchant_id
     WHERE d.status='pending' AND d.next_attempt_ms<=? ORDER BY d.created_at LIMIT 10`)
    .bind(ctx.now()).all()).results || [];
  for (const d of rows) {
    try {
      const sig = await hmacHex(d.webhook_secret || '', d.payload_json);
      const ts = Math.floor(ctx.now() / 1000);
      const tsSig = await hmacHex(d.webhook_secret || '', ts + '.' + d.payload_json);
      const res = await ctx.fetchImpl(d.webhook_url, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ZPay-Event': d.event,
          'X-ZPay-Event-Id': d.id, 'X-ZPay-Timestamp': String(ts),
          'X-ZPay-Signature': 'sha256=' + sig,
          'X-ZPay-Signature-V2': 't=' + ts + ',sha256=' + tsSig },
        body: d.payload_json });
      if (!res.ok) throw new Error('webhook HTTP ' + res.status);
      await ctx.db.prepare("UPDATE zpay_webhook_deliveries SET status='delivered', attempts=attempts+1, delivered_at=? WHERE id=?")
        .bind(nowIso(), d.id).run();
      delivered++;
    } catch (e) {
      const attempts = d.attempts + 1;
      const backoff = Math.min(3600, 60 * 2 ** attempts) * 1000;
      await ctx.db.prepare(`UPDATE zpay_webhook_deliveries SET attempts=?, last_error=?,
        next_attempt_ms=?, status=? WHERE id=?`)
        .bind(attempts, String(e.message).slice(0, 300), ctx.now() + backoff,
          attempts >= 8 ? 'failed' : 'pending', d.id).run();
      failed++;
    }
  }
  return { delivered, failed };
}
async function requireMerchant(ctx, req) {
  const auth = req.headers.get('authorization') || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (req.headers.get('x-api-key') || '');
  if (!key.startsWith('zp_live_')) throw err(401, 'Merchant API key required (Bearer zp_live_...).');
  const merchant = await ctx.db.prepare(
    "SELECT * FROM zpay_merchants WHERE api_key_hash=? AND status='active'")
    .bind(await sha256Hex(key)).first();
  if (!merchant) throw err(401, 'Invalid merchant API key.');
  return merchant;
}
function validWebhookUrl(v) {
  if (!v) return true;
  try { const u = new URL(v); return u.protocol === 'https:' && !u.username &&
    !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(u.hostname); }
  catch { return false; }
}
async function handleZpayRegister(ctx, req) {
  await rateLimit(ctx, req, 'zpay-register', 5);
  const body = await readJson(req);
  if (body.hp) throw bad('Invalid submission.'); // honeypot
  const businessName = String(body.businessName || '').trim();
  if (!businessName || businessName.length > 120) throw bad('businessName is required.');
  if (!validEmail(body.email)) throw bad('A valid email is required.');
  const webhookUrl = String(body.webhookUrl || '').trim() || null;
  if (!validWebhookUrl(webhookUrl)) throw bad('webhookUrl must be a public https URL.');
  const website = String(body.website || '').trim().slice(0, 200) || null;
  if (website && !validWebhookUrl(website)) throw bad('website must be a public https URL.');
  const useCase = String(body.useCase || '').trim().slice(0, 500) || null;
  const payoutNetwork = body.payoutNetwork ? normalizeNetwork(body.payoutNetwork) : null;
  if (body.payoutNetwork && !payoutNetwork) throw bad('Unknown payoutNetwork. Use bep20, polygon or solana.');
  const payoutAddress = String(body.payoutAddress || '').trim() || null;
  if (payoutAddress && !validPayoutAddress(payoutNetwork || 'bep20', payoutAddress)) {
    throw bad('payoutAddress does not match payoutNetwork. Check network and address.');
  }
  const country = String(body.country || '').trim().slice(0, 60);
  if (!country) throw bad('country is required (where your business operates).');
  if (body.acceptTerms !== true) throw bad('acceptTerms must be true: read the ZPay merchant beta terms at zorvahub.org/#zpay-terms first.');
  const email = normEmail(body.email);
  const existing = await ctx.db.prepare('SELECT id,status FROM zpay_merchants WHERE email=?').bind(email).first();
  if (existing) return json(ctx, req, 200, { id: existing.id, status: existing.status,
    message: 'Already registered. Onboarding is manual; we will email your API key after approval.' });
  const id = 'ZPAY-M-' + randHex(5).toUpperCase();
  await ctx.db.prepare(`INSERT INTO zpay_merchants(id,business_name,email,webhook_url,payout_address,payout_network,website,use_case,country,terms_accepted_at,status,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?)`)
    .bind(id, businessName, email, webhookUrl, payoutAddress, payoutNetwork, website, useCase, country, nowIso(), nowIso()).run();
  await ctx.notify(`🏢 ZPay merchant application: ${businessName} <${email}> id ${id}. Approve via admin endpoint.`);
  return json(ctx, req, 201, { id, status: 'pending',
    message: 'Application received. Manual review, usually within 1 business day. If approved, your API key is sent to your application email.' });
}
async function handleZpayApprove(ctx, req, id) {
  await requireAdmin(ctx, req);
  const merchant = await ctx.db.prepare('SELECT * FROM zpay_merchants WHERE id=?').bind(id).first();
  if (!merchant) throw err(404, 'Merchant not found.');
  if (merchant.status !== 'pending') throw bad(`Merchant is ${merchant.status}; only pending applications can be approved. Use rotate-key for a new key.`);
  const apiKey = 'zp_live_' + randHex(24);
  const webhookSecret = 'zp_whsec_' + randHex(24);
  await ctx.db.prepare(`UPDATE zpay_merchants SET status='active', api_key_hash=?, webhook_secret=?, approved_at=? WHERE id=?`)
    .bind(await sha256Hex(apiKey), webhookSecret, nowIso(), id).run();
  return json(ctx, req, 200, { id, status: 'active', apiKey, webhookSecret,
    note: 'Shown once. Send to merchant securely; only the hash is stored for the API key.' });
}
async function handleZpayCreateInvoice(ctx, req) {
  await rateLimit(ctx, req, 'zpay-invoices', 120);
  const merchant = await requireMerchant(ctx, req);
  const body = await readJson(req);
  const reference = String(body.reference || req.headers.get('idempotency-key') || '').trim();
  if (!reference || reference.length > 120) throw bad('reference is required (your order id, max 120 chars).');
  const existing = await ctx.db.prepare(
    'SELECT * FROM crypto_invoices WHERE merchant_id=? AND merchant_reference=?')
    .bind(merchant.id, reference).first();
  if (existing) return json(ctx, req, 200, zpayInvoiceOut(ctx, existing));
  const amountUsd = Number(body.amountUsd);
  if (!Number.isFinite(amountUsd) || amountUsd < 1 || amountUsd > 10000) {
    throw bad('amountUsd must be between 1 and 10000.');
  }
  const feeMilli = Math.max(100, Math.round(amountUsd * 1000 * merchant.fee_bps / 10000));
  const metadata = body.metadata && typeof body.metadata === 'object' ? body.metadata : null;
  if (metadata && JSON.stringify(metadata).length > 2000) throw bad('metadata too large.');
  const inv = await createCryptoInvoice(ctx, { customerId: 'merchant:' + merchant.id,
    email: merchant.email, amountUsd, network: body.network || body.chain || 'bep20',
    merchantId: merchant.id, merchantReference: reference,
    metadataJson: metadata ? JSON.stringify(metadata) : null, feeMilliUsd: feeMilli,
    testMode: body.test === true });
  const row = await getInvoiceRow(ctx, inv.id);
  return json(ctx, req, 201, zpayInvoiceOut(ctx, row));
}

// ----- ZPay merchant self-serve, payouts, test mode (2027-01-01) -----
function validPayoutAddress(network, address) {
  const a = String(address || '').trim();
  if (!a) return false;
  if (network === 'solana') return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
  return /^0x[0-9a-fA-F]{40}$/.test(a); // bep20 / polygon
}
function merchantOut(m) {
  return { id: m.id, businessName: m.business_name, email: m.email, status: m.status,
    website: m.website || null, useCase: m.use_case || null, country: m.country || null,
    webhookUrl: m.webhook_url || null, payoutNetwork: m.payout_network || null,
    payoutAddress: m.payout_address || null, feeBps: m.fee_bps,
    feePercent: m.fee_bps / 100, feeMinUsdt: '0.100',
    networks: ['bep20', 'polygon', 'solana'], createdAt: m.created_at,
    approvedAt: m.approved_at || null };
}
async function zpayBalance(ctx, merchantId) {
  const agg = await ctx.db.prepare(
    `SELECT COUNT(*) AS paid_count, COALESCE(SUM(amount_milli_usd),0) AS gross,
     COALESCE(SUM(fee_milli_usd),0) AS fees FROM crypto_invoices
     WHERE merchant_id=? AND status='paid'`).bind(merchantId).first();
  const pay = await ctx.db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN status='requested' THEN amount_milli_usd END),0) AS pending,
     COALESCE(SUM(CASE WHEN status='paid' THEN amount_milli_usd END),0) AS paid_out
     FROM zpay_payouts WHERE merchant_id=?`).bind(merchantId).first();
  const net = agg.gross - agg.fees;
  const available = net - (pay.pending || 0) - (pay.paid_out || 0);
  return { merchantId, paidInvoices: agg.paid_count,
    grossUsdt: formatUsdt(agg.gross), feesUsdt: formatUsdt(agg.fees),
    netUsdt: formatUsdt(net), payoutPendingUsdt: formatUsdt(pay.pending || 0),
    paidOutUsdt: formatUsdt(pay.paid_out || 0),
    availableUsdt: formatUsdt(Math.max(0, available)),
    availableMilli: Math.max(0, available),
    payout: 'Manual settlement in beta: POST /api/zpay/payouts, paid to your payout address after review.' };
}
function payoutOut(r) {
  return { id: r.id, merchantId: r.merchant_id, amountUsdt: formatUsdt(r.amount_milli_usd),
    network: r.network, address: r.address, reference: r.reference || null,
    status: r.status, txHash: r.tx_hash || null, note: r.note || null,
    createdAt: r.created_at, decidedAt: r.decided_at || null };
}
async function handleZpayPayoutCreate(ctx, req) {
  await rateLimit(ctx, req, 'zpay-payouts', 20);
  const merchant = await requireMerchant(ctx, req);
  const body = await readJson(req);
  const reference = String(body.reference || req.headers.get('idempotency-key') || '').trim() || null;
  if (reference) {
    const existing = await ctx.db.prepare(
      'SELECT * FROM zpay_payouts WHERE merchant_id=? AND reference=?')
      .bind(merchant.id, reference).first();
    if (existing) return json(ctx, req, 200, payoutOut(existing));
  }
  const amountUsd = Number(body.amountUsd);
  if (!Number.isFinite(amountUsd) || amountUsd < 5) throw bad('Payout minimum is $5 (manual settlement in beta).');
  const amountMilli = Math.round(amountUsd * 1000);
  const network = normalizeNetwork(body.network || merchant.payout_network || 'bep20');
  if (!network) throw bad('Unknown network. Use bep20, polygon or solana.');
  const address = String(body.address || merchant.payout_address || '').trim();
  if (!validPayoutAddress(network, address)) {
    throw bad(`A valid ${network} payout address is required. Check the network matches the address.`);
  }
  // Stolen-key protection: a payout address changed in the last 24h
  // cannot receive a payout yet (merchant was warned at change time).
  if (merchant.payout_address_changed_at && address === merchant.payout_address &&
      ctx.now() - Date.parse(merchant.payout_address_changed_at) < 24 * 3600 * 1000) {
    throw bad('Payout address was changed less than 24 hours ago. For security, payouts to a new address wait 24 hours.');
  }
  const bal = await zpayBalance(ctx, merchant.id);
  if (amountMilli > bal.availableMilli) {
    throw bad(`Insufficient available balance: ${bal.availableUsdt} USDT available.`);
  }
  const id = 'ZPAY-PO-' + randHex(6).toUpperCase();
  await ctx.db.prepare(`INSERT INTO zpay_payouts
    (id,merchant_id,amount_milli_usd,network,address,reference,status,created_at)
    VALUES(?,?,?,?,?,?,'requested',?)`)
    .bind(id, merchant.id, amountMilli, network, address, reference, nowIso()).run();
  await ctx.notify(`🏦 ZPay payout requested: ${formatUsdt(amountMilli)} USDT (${network}) ` +
    `for merchant ${merchant.id} (${merchant.business_name}) to ${address}. Payout id ${id}.`);
  const row = await ctx.db.prepare('SELECT * FROM zpay_payouts WHERE id=?').bind(id).first();
  return json(ctx, req, 201, payoutOut(row));
}
async function handleZpayRotateKey(ctx, req) {
  const merchant = await requireMerchant(ctx, req);
  const apiKey = 'zp_live_' + randHex(24);
  await ctx.db.prepare('UPDATE zpay_merchants SET api_key_hash=? WHERE id=?')
    .bind(await sha256Hex(apiKey), merchant.id).run();
  return json(ctx, req, 200, { apiKey,
    note: 'Shown once. Your old API key stopped working immediately.' });
}
async function handleZpayRotateWebhookSecret(ctx, req) {
  const merchant = await requireMerchant(ctx, req);
  const webhookSecret = 'zp_whsec_' + randHex(24);
  await ctx.db.prepare('UPDATE zpay_merchants SET webhook_secret=? WHERE id=?')
    .bind(webhookSecret, merchant.id).run();
  return json(ctx, req, 200, { webhookSecret,
    note: 'Shown once. Update your server; new deliveries sign with this secret.' });
}
async function handleZpayUpdateProfile(ctx, req) {
  const merchant = await requireMerchant(ctx, req);
  const body = await readJson(req);
  let webhookUrl = merchant.webhook_url, payoutNetwork = merchant.payout_network,
    payoutAddress = merchant.payout_address;
  if (body.webhookUrl !== undefined) {
    webhookUrl = String(body.webhookUrl || '').trim() || null;
    if (!validWebhookUrl(webhookUrl)) throw bad('webhookUrl must be a public https URL.');
  }
  if (body.payoutNetwork !== undefined) {
    payoutNetwork = normalizeNetwork(body.payoutNetwork);
    if (!payoutNetwork) throw bad('Unknown payoutNetwork. Use bep20, polygon or solana.');
  }
  if (body.payoutAddress !== undefined) payoutAddress = String(body.payoutAddress || '').trim() || null;
  if (payoutAddress && !validPayoutAddress(payoutNetwork || 'bep20', payoutAddress)) {
    throw bad('payoutAddress does not match payoutNetwork.');
  }
  const addressChanged = payoutAddress !== merchant.payout_address || payoutNetwork !== merchant.payout_network;
  await ctx.db.prepare(
    `UPDATE zpay_merchants SET webhook_url=?, payout_network=?, payout_address=?,
     payout_address_changed_at=CASE WHEN ? THEN ? ELSE payout_address_changed_at END WHERE id=?`)
    .bind(webhookUrl, payoutNetwork, payoutAddress, addressChanged ? 1 : 0, nowIso(), merchant.id).run();
  if (addressChanged && payoutAddress) await ctx.notify(
    `🔐 ZPay payout address changed for merchant ${merchant.id} (${merchant.business_name}) to ${payoutAddress} (${payoutNetwork}). Payouts to it are held 24h.`);
  const fresh = await ctx.db.prepare('SELECT * FROM zpay_merchants WHERE id=?')
    .bind(merchant.id).first();
  return json(ctx, req, 200, merchantOut(fresh));
}
async function handleZpayWebhookTest(ctx, req) {
  await rateLimit(ctx, req, 'zpay-webhook-test', 20);
  const merchant = await requireMerchant(ctx, req);
  if (!merchant.webhook_url) throw bad('Set a webhookUrl first (PATCH /api/zpay/me).');
  const payload = { id: 'evt_' + randHex(8), event: 'webhook.test', test: true, merchantId: merchant.id,
    sentAt: nowIso(), message: 'ZPay webhook test. Verify X-ZPay-Signature with your webhook secret.' };
  const raw = JSON.stringify(payload);
  const sig = await hmacHex(merchant.webhook_secret || '', raw);
  const ts = Math.floor(ctx.now() / 1000);
  const tsSig = await hmacHex(merchant.webhook_secret || '', ts + '.' + raw);
  try {
    const res = await ctx.fetchImpl(merchant.webhook_url, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ZPay-Event': 'webhook.test',
        'X-ZPay-Timestamp': String(ts), 'X-ZPay-Signature': 'sha256=' + sig,
        'X-ZPay-Signature-V2': 't=' + ts + ',sha256=' + tsSig }, body: raw });
    return json(ctx, req, 200, { delivered: res.ok, status: res.status, event: 'webhook.test' });
  } catch (e) {
    return json(ctx, req, 200, { delivered: false, error: String(e.message).slice(0, 200) });
  }
}
async function handleZpaySimulatePaid(ctx, req, id) {
  const merchant = await requireMerchant(ctx, req);
  const inv = await getInvoiceRow(ctx, id);
  if (!inv || inv.merchant_id !== merchant.id) throw err(404, 'Invoice not found.');
  if (inv.status !== 'test_pending') {
    throw bad('Only a test invoice (test:true at creation) can be simulated. Real invoices pay on-chain.');
  }
  await ctx.db.prepare("UPDATE crypto_invoices SET status='test_paid', paid_at=? WHERE id=?")
    .bind(nowIso(), id).run();
  const fresh = await getInvoiceRow(ctx, id);
  // Signed webhook exactly like a real payment, flagged test:true.
  if (merchant.webhook_url) {
    const payload = { id: 'evt_' + randHex(8), event: 'invoice.paid', test: true, createdAt: nowIso(), invoice: zpayInvoiceOut(ctx, fresh) };
    await ctx.db.prepare(`INSERT OR IGNORE INTO zpay_webhook_deliveries
      (id,merchant_id,invoice_id,event,payload_json,status,attempts,next_attempt_ms,created_at)
      VALUES(?,?,?,'invoice.paid',?,'pending',0,?,?)`)
      .bind('ZPAY-WH-' + randHex(6).toUpperCase(), merchant.id, id,
        JSON.stringify(payload), ctx.now(), nowIso()).run();
    await deliverZpayWebhooks(ctx);
  }
  return json(ctx, req, 200, zpayInvoiceOut(ctx, fresh));
}
async function handleAdminZpayMerchantAction(ctx, req, id, action) {
  await requireAdmin(ctx, req);
  const merchant = await ctx.db.prepare('SELECT * FROM zpay_merchants WHERE id=?').bind(id).first();
  if (!merchant) throw err(404, 'Merchant not found.');
  if (action === 'reject') {
    if (merchant.status === 'active') throw bad('Active merchant: suspend instead of reject.');
    await ctx.db.prepare("UPDATE zpay_merchants SET status='rejected', rejected_at=? WHERE id=?")
      .bind(nowIso(), id).run();
  } else if (action === 'suspend') {
    await ctx.db.prepare("UPDATE zpay_merchants SET status='suspended' WHERE id=?").bind(id).run();
  } else if (action === 'reactivate') {
    if (!merchant.api_key_hash) throw bad('Merchant was never approved; approve first.');
    await ctx.db.prepare("UPDATE zpay_merchants SET status='active' WHERE id=?").bind(id).run();
  } else if (action === 'rotate-key') {
    const apiKey = 'zp_live_' + randHex(24);
    await ctx.db.prepare('UPDATE zpay_merchants SET api_key_hash=? WHERE id=?')
      .bind(await sha256Hex(apiKey), id).run();
    return json(ctx, req, 200, { id, apiKey, note: 'Shown once; old key is dead.' });
  }
  const fresh = await ctx.db.prepare('SELECT * FROM zpay_merchants WHERE id=?').bind(id).first();
  return json(ctx, req, 200, merchantOut(fresh));
}
async function handleAdminZpayPayoutAction(ctx, req, id, action) {
  await requireAdmin(ctx, req);
  const body = await readJson(req).catch(() => ({}));
  const row = await ctx.db.prepare('SELECT * FROM zpay_payouts WHERE id=?').bind(id).first();
  if (!row) throw err(404, 'Payout not found.');
  if (row.status !== 'requested') throw bad(`Payout already ${row.status}.`);
  if (action === 'paid') {
    const txHash = String(body.txHash || '').trim();
    if (!txHash) throw bad('txHash is required to mark a payout paid.');
    await ctx.db.prepare(
      "UPDATE zpay_payouts SET status='paid', tx_hash=?, note=?, decided_at=? WHERE id=?")
      .bind(txHash.slice(0, 200), String(body.note || '').slice(0, 300) || null, nowIso(), id).run();
  } else {
    await ctx.db.prepare(
      "UPDATE zpay_payouts SET status='rejected', note=?, decided_at=? WHERE id=?")
      .bind(String(body.note || '').slice(0, 300) || null, nowIso(), id).run();
  }
  const fresh = await ctx.db.prepare('SELECT * FROM zpay_payouts WHERE id=?').bind(id).first();
  return json(ctx, req, 200, payoutOut(fresh));
}

// ---------- support ----------
function faqAnswer(category) {
  const contracts = Object.values(CHAINS).map((c) => `• ${c.label}: ${c.contract}`).join('\n');
  const FAQ = {
    deposit_not_reflecting: 'Most deposits credit automatically. Crypto: after confirmations ' +
      '(BEP-20 ~45s, Polygon ~2-3 min, Solana ~1 min finalised), exact unique amount + selected network required. ' +
      'Card/transfer: when Paystack confirms, usually minutes. Do NOT pay again. After 30 minutes reply with ' +
      'method, amount, network and tx hash / Paystack reference. Never send seed phrase, password or OTP.',
    order_drop_refill: 'Drops happen when platforms remove low-quality accounts/views. If your service included ' +
      'refill, reply with order id, link, start count and current count. Do not reorder the same link during refill.',
    wrong_network: 'USDT sent on a different network than your invoice is NOT credited automatically and may be ' +
      'unrecoverable. Do not pay again yet; reply with network used, amount, tx hash and address sent to. ' +
      'Never pay anyone promising to reverse a blockchain transaction, never share your seed phrase.',
    fake_token: `Anyone can create a token named "USDT". Zorva only credits the OFFICIAL USDT contract:\n${contracts}\n` +
      'Other tokens are worthless, not credited, cannot be converted/refunded. Do not interact with suspicious ' +
      'tokens or enter your seed phrase on sites they link to.',
    order_status: 'Most orders start within minutes; completion depends on quantity/service. Check order status ' +
      'with your order id. Stuck 24h+ with no movement: reply with order id + link for chase or wallet refund.',
    account: 'Tell us the account email and expected vs seen (balance, order id, error). Never share password, ' +
      'OTP or seed phrase — support never asks.',
    other: 'Ticket received; a human will reply, deposit problems first. Add order id or payment reference if you ' +
      'have one. Never share passwords, OTPs or seed phrases.',
  };
  return FAQ[category] || FAQ.other;
}
function normalizeCategory(v) {
  if (!v) return 'other';
  const key = String(v).trim().toLowerCase().replace(/\s+/g, '_');
  if (CATEGORIES[key]) return key;
  const aliases = { deposit: 'deposit_not_reflecting', payment: 'deposit_not_reflecting',
    refill: 'order_drop_refill', drop: 'order_drop_refill', fake: 'fake_token', scam: 'fake_token',
    order: 'order_status', delivery: 'order_status', wallet: 'account' };
  return aliases[key] || null;
}
function detectCategory(message) {
  const m = String(message || '').toLowerCase();
  if (/\b(fake|scam|wrong token|not real usdt|impersonat)/.test(m)) return 'fake_token';
  if (/wrong (network|chain)/.test(m)) return 'wrong_network';
  if (/not reflecting|deposit.*(not|never).*(reflect|credit|show)|balance.*(not|still)/.test(m)) return 'deposit_not_reflecting';
  if (/\b(drop|dropped|refill|lost followers|lost views)/.test(m)) return 'order_drop_refill';
  if (/\b(order|delivery|stuck|pending|how long)/.test(m)) return 'order_status';
  return null;
}
const ticketOut = (r) => ({ id: r.id, name: r.name, email: r.email, orderId: r.order_id,
  category: r.category, categoryLabel: CATEGORIES[r.category].label, priority: r.priority,
  status: r.status, messages: JSON.parse(r.messages_json),
  firstResponseAt: r.first_response_at, resolvedAt: r.resolved_at,
  createdAt: r.created_at, updatedAt: r.updated_at });

// ---------- auth ----------
async function issueSession(ctx, userId) {
  const token = randHex(32);
  await ctx.db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)')
    .bind(await sha256Hex(token), userId, ctx.now() + SESSION_TTL_MS, nowIso()).run();
  return token;
}
async function sessionUser(ctx, req) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const hash = await sha256Hex(auth.slice(7).trim());
  const row = await ctx.db.prepare(
    `SELECT u.id, u.email FROM sessions s JOIN users u ON u.id=s.user_id
     WHERE s.token_hash=? AND s.expires_at>?`).bind(hash, ctx.now()).first();
  return row ? { id: row.id, email: row.email, customerId: row.id } : null;
}
async function requireUser(ctx, req) {
  const user = await sessionUser(ctx, req);
  if (!user) throw err(401, 'Login required.');
  return user;
}
function isAdmin(ctx, req) {
  if (!ctx.c.adminToken || ctx.c.adminToken.length < 16) return false;
  const auth = req.headers.get('authorization') || '';
  const provided = auth.startsWith('Bearer ') ? auth.slice(7) : req.headers.get('x-admin-token');
  return Boolean(provided) && timingSafeEqual(provided, ctx.c.adminToken);
}
async function requireAdmin(ctx, req) {
  if (!ctx.c.adminToken || ctx.c.adminToken.length < 16) {
    throw err(503, 'Admin endpoints disabled: set ADMIN_TOKEN secret (min 16 chars).');
  }
  if (!isAdmin(ctx, req)) { await rateLimit(ctx, req, 'admin-auth-fail', 20); throw err(401, 'Invalid admin token.'); }
}
// Customer identity comes from the session; a body customerId that disagrees
// is rejected (no spending someone else's wallet by guessing their id).
function assertCustomerMatches(user, body) {
  if (body && body.customerId !== undefined && body.customerId !== null && body.customerId !== '' &&
      String(body.customerId) !== user.customerId) {
    throw err(403, 'customerId does not match your account.');
  }
}

// ---------- rate limit (D1 fixed window, per IP+bucket) ----------
async function rateLimit(ctx, req, bucket, limit, windowMs = 3600000) {
  const ip = req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for') || 'unknown';
  const key = `${bucket}:${ip}`;
  const windowStart = Math.floor(ctx.now() / windowMs) * windowMs;
  const row = await ctx.db.prepare(
    `INSERT INTO rate_limits(key,window_start,count) VALUES(?,?,1)
     ON CONFLICT(key) DO UPDATE SET
       count=CASE WHEN rate_limits.window_start=? THEN rate_limits.count+1 ELSE 1 END,
       window_start=excluded.window_start
     RETURNING count`)
    .bind(key, windowStart, windowStart).first();
  if (row && row.count > limit) {
    throw Object.assign(err(429, 'Too many requests. Try again later.'),
      { retryAfter: Math.ceil((windowStart + windowMs - ctx.now()) / 1000) });
  }
}

// ---------- HTTP plumbing ----------
function corsHeaders(ctx, req) {
  const origin = req.headers.get('origin');
  const h = { 'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token, Idempotency-Key',
    'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cache-Control': 'no-store' };
  if (origin && ctx.c.corsOrigins.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
const json = (ctx, req, status, obj, extra = {}) => new Response(JSON.stringify(obj),
  { status, headers: { ...corsHeaders(ctx, req), 'Content-Type': 'application/json', ...extra } });
async function readJson(req) {
  const raw = await req.text();
  if (raw.length > 65536) throw err(413, 'Request body too large.');
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw bad('Request body must be valid JSON.'); }
}
function orderOut(r) {
  return { id: r.id, customerId: r.customer_id, idempotencyKey: r.idempotency_key,
    supplierOrderId: r.supplier_order_id, service: r.service, serviceName: r.service_name,
    link: r.link, quantity: r.quantity, chargeUsd: r.charge_usd, chargeNgn: r.charge_ngn,
    priceKobo: r.price_kobo, refundedKobo: r.refunded_kobo, status: r.status,
    remains: r.remains, startCount: r.start_count, refillOrderId: r.refill_order_id,
    contact: r.contact, createdAt: r.created_at, updatedAt: r.updated_at };
}
function validateOrderInput(body, services) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Request body must be a JSON object.');
  const serviceId = typeof body.service === 'number' ? body.service
    : (/^\d+$/.test(String(body.service || '').trim()) ? Number(body.service) : NaN);
  if (!Number.isInteger(serviceId) || serviceId <= 0) throw bad('service must be a service id number.');
  const svc = services.find((s) => s.service === serviceId);
  if (!svc) throw bad(`Unknown service id ${serviceId}.`);
  const link = typeof body.link === 'string' ? body.link.trim() : '';
  if (!link) throw bad('link is required.');
  if (link.length > 2048) throw bad('link is too long.');
  if (!/^@[A-Za-z0-9._-]+$/.test(link)) {
    let u; try { u = new URL(link); } catch { throw bad('link must be a full URL (https://...) or an @username.'); }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password ||
        /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/i.test(u.hostname)) {
      throw bad('link must be a public http(s) URL or an @username.');
    }
  }
  const quantity = typeof body.quantity === 'number' ? body.quantity
    : (/^\d+$/.test(String(body.quantity || '').trim()) ? Number(body.quantity) : NaN);
  if (!Number.isInteger(quantity)) throw bad('quantity must be a whole number.');
  if (quantity < svc.min || quantity > svc.max) throw bad(`quantity must be between ${svc.min} and ${svc.max} for this service.`);
  return { svc, link, quantity };
}

// ---------- route handlers ----------
async function handleRegister(ctx, req) {
  await rateLimit(ctx, req, 'auth', 20);
  const body = await readJson(req);
  if (!validEmail(body.email)) throw bad('A valid email is required.');
  const email = normEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < 8 || password.length > 200) throw bad('Password must be 8-200 chars.');
  const existing = await ctx.db.prepare('SELECT id FROM users WHERE email=?').bind(email).first();
  if (existing) throw err(409, 'Account already exists. Login instead.');
  const id = 'cus_' + randHex(8);
  const salt = randHex(16);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  await ctx.db.prepare('INSERT INTO users(id,email,password_hash,salt,iterations,created_at) VALUES(?,?,?,?,?,?)')
    .bind(id, email, hash, salt, PBKDF2_ITERATIONS, nowIso()).run();
  await ensureWallet(ctx, id, email, id);
  const token = await issueSession(ctx, id);
  return json(ctx, req, 201, { token, customerId: id, email });
}
async function handleLogin(ctx, req) {
  await rateLimit(ctx, req, 'auth', 20);
  const body = await readJson(req);
  if (!validEmail(body.email)) throw bad('A valid email is required.');
  const user = await ctx.db.prepare('SELECT * FROM users WHERE email=?').bind(normEmail(body.email)).first();
  // Same work + same error whether the account exists or not.
  const salt = user ? user.salt : '00'.repeat(16);
  const hash = await pbkdf2(String(body.password || ''), salt, user ? user.iterations : PBKDF2_ITERATIONS);
  if (!user || !timingSafeEqual(hash, user.password_hash)) throw err(401, 'Invalid email or password.');
  const token = await issueSession(ctx, user.id);
  return json(ctx, req, 200, { token, customerId: user.id, email: user.email });
}
// ---------- Google sign-in (OAuth 2.0 authorization code + PKCE) ----------
// GET /api/auth/google/start -> Google consent -> GET .../callback ->
// session issued -> 302 zorvahub.org/#login?token=<session> (fragment, so
// the token never reaches a server log). Frontend stores the token, then
// calls GET /api/auth/me. Requires GOOGLE_CLIENT_ID/SECRET Worker secrets;
// until they are set, start redirects back with ?error=google_unavailable.
const GOOGLE_STATE_COOKIE = 'zorva_oauth_state';
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function b64urlDecode(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
function siteRedirect(ctx, req, fragment, extraHeaders = {}) {
  return new Response(null, { status: 302, headers: {
    ...corsHeaders(ctx, req), Location: `${ctx.c.siteUrl}/#${fragment}`, ...extraHeaders } });
}
const googleFail = (ctx, req, code) => siteRedirect(ctx, req, `login?error=${code}`,
  { 'Set-Cookie': `${GOOGLE_STATE_COOKIE}=; HttpOnly; Secure; SameSite=Lax; ` +
    'Path=/api/auth/google; Max-Age=0' });

async function handleGoogleStart(ctx, req) {
  await rateLimit(ctx, req, 'auth', 20);
  if (!ctx.c.googleClientId || !ctx.c.googleClientSecret) {
    return googleFail(ctx, req, 'google_unavailable');
  }
  const state = randHex(32), nonce = randHex(16), verifier = randHex(32);
  const challenge = b64url(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(verifier)));
  await ctx.db.prepare('DELETE FROM oauth_states WHERE expires_at<?').bind(ctx.now()).run();
  await ctx.db.prepare(
    'INSERT INTO oauth_states(state_hash,nonce,code_verifier,expires_at,created_at) VALUES(?,?,?,?,?)')
    .bind(await sha256Hex(state), nonce, verifier, ctx.now() + 600000, nowIso()).run();
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: ctx.c.googleClientId, redirect_uri: ctx.c.googleRedirectUri,
    response_type: 'code', scope: 'openid email', state, nonce,
    code_challenge: challenge, code_challenge_method: 'S256',
    prompt: 'select_account' }).toString();
  return new Response(null, { status: 302, headers: { ...corsHeaders(ctx, req),
    Location: auth.toString(),
    'Set-Cookie': `${GOOGLE_STATE_COOKIE}=${state}; HttpOnly; Secure; SameSite=Lax; ` +
      'Path=/api/auth/google; Max-Age=600' } });
}

// Verify a Google id_token properly: RS256 signature against Google's JWKS
// (cached in-isolate, refetched once on unknown kid), then aud/iss/exp/nonce.
let googleJwksCache = { keys: null, fetchedAt: 0 };
async function googleJwks(ctx, force) {
  if (!force && googleJwksCache.keys && ctx.now() - googleJwksCache.fetchedAt < 3600000) {
    return googleJwksCache.keys;
  }
  const r = await ctx.fetchImpl('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw err(502, 'Could not fetch Google signing keys.');
  const keys = (await r.json()).keys || [];
  googleJwksCache = { keys, fetchedAt: ctx.now() };
  return keys;
}
async function verifyGoogleIdToken(ctx, idToken, expectedNonce) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw err(401, 'Invalid Google id_token.');
  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch { throw err(401, 'Invalid Google id_token.'); }
  if (header.alg !== 'RS256' || !header.kid) throw err(401, 'Invalid Google id_token.');
  let jwk = (await googleJwks(ctx, false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await googleJwks(ctx, true)).find((k) => k.kid === header.kid);
  if (!jwk) throw err(401, 'Unknown Google signing key.');
  const key = await crypto.subtle.importKey('jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key,
    b64urlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw err(401, 'Google id_token signature check failed.');
  const nowSec = Math.floor(ctx.now() / 1000);
  if (claims.aud !== ctx.c.googleClientId) throw err(401, 'Google id_token audience mismatch.');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)) {
    throw err(401, 'Google id_token issuer mismatch.');
  }
  if (!claims.exp || claims.exp <= nowSec) throw err(401, 'Google id_token expired.');
  if (claims.nonce !== expectedNonce) throw err(401, 'Google id_token nonce mismatch.');
  if (claims.email_verified !== true && claims.email_verified !== 'true') {
    throw err(401, 'Google email is not verified.');
  }
  if (!claims.sub || !validEmail(claims.email)) throw err(401, 'Google account has no usable email.');
  return { sub: String(claims.sub), email: normEmail(claims.email) };
}

async function handleGoogleCallback(ctx, req, url) {
  await rateLimit(ctx, req, 'auth', 20);
  if (!ctx.c.googleClientId || !ctx.c.googleClientSecret) {
    return googleFail(ctx, req, 'google_unavailable');
  }
  const code = url.searchParams.get('code') || '';
  const state = url.searchParams.get('state') || '';
  if (url.searchParams.get('error') || !code || !state) {
    return googleFail(ctx, req, 'google_cancelled');
  }
  // State must match the cookie set at /start (binds flow to this browser)
  // and a live single-use server row.
  const cookie = (req.headers.get('cookie') || '').split(';')
    .map((s) => s.trim()).find((s) => s.startsWith(GOOGLE_STATE_COOKIE + '='));
  if (!cookie || !timingSafeEqual(cookie.slice(GOOGLE_STATE_COOKIE.length + 1), state)) {
    return googleFail(ctx, req, 'google_failed');
  }
  const row = await ctx.db.prepare('SELECT * FROM oauth_states WHERE state_hash=?')
    .bind(await sha256Hex(state)).first();
  if (row) {
    await ctx.db.prepare('DELETE FROM oauth_states WHERE state_hash=?')
      .bind(row.state_hash).run();
  }
  if (!row || row.expires_at < ctx.now()) return googleFail(ctx, req, 'google_failed');

  let identity;
  try {
    const tokenRes = await ctx.fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: ctx.c.googleClientId,
        client_secret: ctx.c.googleClientSecret, redirect_uri: ctx.c.googleRedirectUri,
        grant_type: 'authorization_code', code_verifier: row.code_verifier }).toString() });
    const tokens = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokens.id_token) throw err(401, 'Google code exchange failed.');
    identity = await verifyGoogleIdToken(ctx, tokens.id_token, row.nonce);
  } catch (e) {
    console.error('[zorva-worker] google callback failed:', e.message);
    return googleFail(ctx, req, 'google_failed');
  }

  // Upsert: known Google sub first, else link to the password account with
  // the same (Google-verified) email, else create a Google-only account.
  let user = await ctx.db.prepare('SELECT * FROM users WHERE google_sub=?')
    .bind(identity.sub).first();
  if (!user) {
    const byEmail = await ctx.db.prepare('SELECT * FROM users WHERE email=?')
      .bind(identity.email).first();
    if (byEmail && byEmail.google_sub && byEmail.google_sub !== identity.sub) {
      return googleFail(ctx, req, 'google_failed'); // email tied to another Google acct
    }
    if (byEmail) {
      await ctx.db.prepare('UPDATE users SET google_sub=? WHERE id=?')
        .bind(identity.sub, byEmail.id).run();
      user = byEmail;
    } else {
      const id = 'cus_' + randHex(8);
      try {
        await ctx.db.prepare(
          `INSERT INTO users(id,email,password_hash,salt,iterations,created_at,google_sub)
           VALUES(?,?,?,?,?,?,?)`)
          .bind(id, identity.email, randHex(32), randHex(16), PBKDF2_ITERATIONS,
            nowIso(), identity.sub).run();
        user = { id, email: identity.email };
      } catch { // lost a race: re-read by sub/email
        user = await ctx.db.prepare('SELECT * FROM users WHERE google_sub=? OR email=?')
          .bind(identity.sub, identity.email).first();
        if (!user) return googleFail(ctx, req, 'google_failed');
      }
    }
  }
  await ensureWallet(ctx, user.id, user.email, user.id);
  const token = await issueSession(ctx, user.id);
  return siteRedirect(ctx, req, `login?token=${token}`,
    { 'Set-Cookie': `${GOOGLE_STATE_COOKIE}=; HttpOnly; Secure; SameSite=Lax; ` +
      'Path=/api/auth/google; Max-Age=0' });
}
async function handleCreateOrder(ctx, req) {
  await rateLimit(ctx, req, 'orders', 20);
  const user = await requireUser(ctx, req);
  const body = await readJson(req);
  assertCustomerMatches(user, body);
  const services = await getServices(ctx);
  const { svc, link, quantity } = validateOrderInput(body, services);
  const priceKobo = Math.ceil((svc.rateNgn * quantity) / 1000) * 100;
  if (!Number.isInteger(priceKobo) || priceKobo <= 0) throw bad('Service has no valid price.');
  const idem = String(req.headers.get('idempotency-key') || body.idempotencyKey || '').trim();
  if (idem && !/^[A-Za-z0-9._-]{8,80}$/.test(idem)) throw bad('Idempotency-Key format is invalid.');
  if (idem) {
    const prev = await ctx.db.prepare('SELECT * FROM orders WHERE customer_id=? AND idempotency_key=?')
      .bind(user.customerId, idem).first();
    if (prev) return json(ctx, req, 200, orderOut(prev));
  }
  await ensureWallet(ctx, user.customerId, user.email, user.id);
  const orderId = 'ZRV-' + randHex(6).toUpperCase();
  const debit = await debitWallet(ctx, { customerId: user.customerId, amountKobo: priceKobo,
    reference: 'order:' + orderId, channel: 'wallet', event: 'order.debit' });
  if (!debit.debited) {
    throw err(402, `Insufficient wallet balance: need ₦${(priceKobo / 100).toLocaleString('en-NG')}, ` +
      `have ₦${((debit.balanceKobo || 0) / 100).toLocaleString('en-NG')}. Fund your wallet first.`);
  }
  let placed;
  try {
    placed = await supplierCall(ctx, 'add', { service: svc.service, link, quantity });
    if (!placed || placed.order === undefined) throw err(502, 'Supplier did not return an order id');
  } catch (e) {
    await creditWallet(ctx, { customerId: user.customerId, amountKobo: priceKobo,
      reference: 'order-refund:' + orderId, channel: 'wallet', event: 'order.refund_supplier_failed' });
    if (isBalanceError(e)) await alertBalanceFailure(ctx, 'smmgen', 'SMMGen', `Boost order ${orderId}: ${e.message}`);
    throw e;
  }
  const chargeUsd = placed.charge !== undefined ? Number.parseFloat(placed.charge) : (svc.rateUsd * quantity) / 1000;
  const t = nowIso();
  await ctx.db.prepare(`INSERT INTO orders(id,customer_id,idempotency_key,supplier_order_id,service,service_name,
    link,quantity,charge_usd,charge_ngn,price_kobo,status,remains,contact,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'Pending',?,?,?,?)`)
    .bind(orderId, user.customerId, idem || null, Number(placed.order), svc.service, svc.name,
      link, quantity, Number.isFinite(chargeUsd) ? chargeUsd : null, priceKobo / 100,
      priceKobo, quantity,
      typeof body.contact === 'string' ? body.contact.slice(0, 200) : null, t, t).run();
  const rec = await ctx.db.prepare('SELECT * FROM orders WHERE id=?').bind(orderId).first();
  return json(ctx, req, 201, orderOut(rec));
}
async function handleListOrders(ctx, req, url) {
  const user = await requireUser(ctx, req);
  const lim = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('limit'), 10) || 50));
  const off = Math.max(0, Number.parseInt(url.searchParams.get('offset'), 10) || 0);
  const status = url.searchParams.get('status');
  const where = ['customer_id=?'], binds = [user.customerId];
  if (status) { where.push('status=?'); binds.push(status.slice(0, 40)); }
  const clause = 'WHERE ' + where.join(' AND ');
  const total = (await ctx.db.prepare(`SELECT COUNT(*) AS n FROM orders ${clause}`)
    .bind(...binds).first()).n;
  const rows = (await ctx.db.prepare(
    `SELECT * FROM orders ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .bind(...binds, lim, off).all()).results || [];
  return json(ctx, req, 200, { total, limit: lim, offset: off, orders: rows.map(orderOut) });
}
async function ownOrder(ctx, req, id) {
  const rec = await ctx.db.prepare('SELECT * FROM orders WHERE id=?').bind(id).first();
  if (!rec) throw err(404, `Order ${id} not found.`);
  if (isAdmin(ctx, req)) return rec;
  const user = await sessionUser(ctx, req);
  if (!user || user.customerId !== rec.customer_id) throw err(404, 'Order not found.');
  return rec;
}
async function handleOrderAction(ctx, req, id, action) {
  if (action) await rateLimit(ctx, req, 'order-actions', 30);
  const rec = await ownOrder(ctx, req, id);
  if (!action) {
    const st = await supplierCall(ctx, 'status', { order: rec.supplier_order_id });
    await ctx.db.prepare(`UPDATE orders SET status=COALESCE(?,status),
      remains=COALESCE(?,remains), start_count=COALESCE(?,start_count),
      charge_usd=COALESCE(?,charge_usd), updated_at=? WHERE id=?`)
      .bind(st.status || null, st.remains !== undefined ? Number(st.remains) : null,
        st.start_count !== undefined ? Number(st.start_count) : null,
        st.charge !== undefined ? Number.parseFloat(st.charge) : null, nowIso(), id).run();
  } else if (action === 'cancel') {
    // Audit 2027-01-01: enforce supplier cancel flag + refund only the
    // undelivered portion (full refund after partial delivery = abuse).
    const svc = (await getServices(ctx)).find((x) => x.service === rec.service);
    if (svc && !svc.cancel) throw err(409, 'This service cannot be cancelled.');
    if (/completed|canceled|cancelled/i.test(String(rec.status || ''))) {
      throw err(409, 'This order is already finished and cannot be cancelled.');
    }
    let remains = rec.remains;
    try {
      const st = await supplierCall(ctx, 'status', { order: rec.supplier_order_id });
      if (/completed/i.test(String(st.status || ''))) {
        throw err(409, 'This order is already completed and cannot be cancelled.');
      }
      if (st.remains !== undefined && Number.isFinite(Number(st.remains))) {
        remains = Math.max(0, Math.min(rec.quantity, Number(st.remains)));
      }
    } catch (e) { if (e.status === 409) throw e; /* status best-effort */ }
    await supplierCall(ctx, 'cancel', { order: rec.supplier_order_id });
    const refundKobo = rec.price_kobo && !rec.refunded_kobo
      ? (remains === null || remains === undefined ? rec.price_kobo
        : Math.floor(rec.price_kobo * remains / Math.max(1, rec.quantity)))
      : 0;
    if (refundKobo > 0) {
      await creditWallet(ctx, { customerId: rec.customer_id, amountKobo: refundKobo,
        reference: 'order-cancel-refund:' + rec.id, channel: 'wallet', event: 'order.refund_cancel' });
      await ctx.db.prepare('UPDATE orders SET refunded_kobo=? WHERE id=?').bind(refundKobo, id).run();
    }
    await ctx.db.prepare("UPDATE orders SET status='Canceled', remains=0, updated_at=? WHERE id=?")
      .bind(nowIso(), id).run();
  } else if (action === 'refill') {
    const svc = (await getServices(ctx)).find((x) => x.service === rec.service);
    if (svc && !svc.refill) throw err(409, 'This service has no refill guarantee.');
    const result = await supplierCall(ctx, 'refill', { order: rec.supplier_order_id });
    await ctx.db.prepare('UPDATE orders SET refill_order_id=?, updated_at=? WHERE id=?')
      .bind(result.refill !== undefined ? Number(result.refill) : rec.refill_order_id, nowIso(), id).run();
  }
  const fresh = await ctx.db.prepare('SELECT * FROM orders WHERE id=?').bind(id).first();
  return json(ctx, req, 200, orderOut(fresh));
}
async function handleFundCard(ctx, req) {
  await rateLimit(ctx, req, 'fund', 30);
  const user = await requireUser(ctx, req);
  const body = await readJson(req);
  assertCustomerMatches(user, body);
  const amountNgn = Number(body.amountNgn);
  if (!Number.isFinite(amountNgn) || amountNgn < ctx.c.minFund || amountNgn > ctx.c.maxFund) {
    throw bad(`amountNgn must be between ${ctx.c.minFund} and ${ctx.c.maxFund}.`);
  }
  await ensureWallet(ctx, user.customerId, user.email, user.id);
  const amountKobo = Math.round(amountNgn * 100);
  const reference = 'ZRV-FUND-' + randHex(8).toUpperCase();
  const initBody = { email: user.email, amount: amountKobo, currency: 'NGN', reference,
    channels: ['card'], metadata: { customerId: user.customerId, purpose: 'wallet_fund' } };
  if (ctx.c.paystackCallback) initBody.callback_url = ctx.c.paystackCallback;
  const init = await paystackCall(ctx, 'POST', '/transaction/initialize', initBody);
  return json(ctx, req, 201, { reference, authorizationUrl: init.authorization_url,
    accessCode: init.access_code, amountNgn: amountKobo / 100, customerId: user.customerId });
}
async function handleFundVirtualAccount(ctx, req) {
  await rateLimit(ctx, req, 'fund', 30);
  const user = await requireUser(ctx, req);
  const body = await readJson(req);
  assertCustomerMatches(user, body);
  await ensureWallet(ctx, user.customerId, user.email, user.id);
  let wallet = await getWalletRow(ctx, user.customerId);
  if (wallet.virtual_account_json) {
    const va = JSON.parse(wallet.virtual_account_json);
    if (va.accountNumber) {
      return json(ctx, req, 200, { customerId: user.customerId, email: user.email, virtualAccount: va, existing: true });
    }
  }
  let customerCode = wallet.paystack_customer_code;
  if (!customerCode) {
    const custBody = { email: user.email, metadata: { customerId: user.customerId } };
    if (typeof body.firstName === 'string') custBody.first_name = body.firstName.slice(0, 100);
    if (typeof body.lastName === 'string') custBody.last_name = body.lastName.slice(0, 100);
    if (typeof body.phone === 'string') custBody.phone = body.phone.slice(0, 30);
    const customer = await paystackCall(ctx, 'POST', '/customer', custBody);
    customerCode = customer.customer_code;
    await ctx.db.prepare('UPDATE wallets SET paystack_customer_code=? WHERE customer_id=?')
      .bind(customerCode, user.customerId).run();
  }
  const dvaBody = { customer: customerCode };
  if (ctx.c.paystackDvaBank) dvaBody.preferred_bank = ctx.c.paystackDvaBank;
  const dva = await paystackCall(ctx, 'POST', '/dedicated_account', dvaBody);
  const va = { accountNumber: String(dva.account_number || ''), accountName: dva.account_name || null,
    bankName: (dva.bank && dva.bank.name) || null, bankSlug: (dva.bank && dva.bank.slug) || null };
  await ctx.db.prepare('UPDATE wallets SET virtual_account_json=?, updated_at=? WHERE customer_id=?')
    .bind(JSON.stringify(va), nowIso(), user.customerId).run();
  return json(ctx, req, 201, { customerId: user.customerId, email: user.email, virtualAccount: va,
    pending: !va.accountNumber,
    note: va.accountNumber ? 'Transfer to this account number; wallet credits automatically.'
      : 'Virtual account is being created; it will appear here once Paystack confirms.' });
}
async function handlePaystackWebhook(ctx, req) {
  const raw = await req.text();
  if (!ctx.c.paystackSecret) throw err(503, 'Paystack not configured: set PAYSTACK_SECRET_KEY secret.');
  if (!await verifyPaystackSignature(raw, req.headers.get('x-paystack-signature'), ctx.c.paystackSecret)) {
    return json(ctx, req, 401, { error: 'Invalid webhook signature.' });
  }
  let payload; try { payload = JSON.parse(raw); } catch { throw bad('Webhook body must be JSON.'); }
  const event = payload.event || '', data = payload.data || {};
  if (event === 'dedicatedaccount.assign.success') {
    const customer = data.customer || {};
    const customerId = await resolveCustomer(ctx,
      { paystackCustomerCode: customer.customer_code, email: customer.email });
    if (customerId) {
      const va = { accountNumber: String(data.account_number || ''), accountName: data.account_name || null,
        bankName: (data.bank && data.bank.name) || null, bankSlug: (data.bank && data.bank.slug) || null };
      await ensureWallet(ctx, customerId, customer.email);
      await ctx.db.prepare(`UPDATE wallets SET virtual_account_json=?,
        paystack_customer_code=COALESCE(paystack_customer_code,?), updated_at=? WHERE customer_id=?`)
        .bind(JSON.stringify(va), customer.customer_code || null, nowIso(), customerId).run();
    }
    return json(ctx, req, 200, { received: true, event });
  }
  if (event === 'charge.success') {
    const reference = data.reference;
    if (!reference) return json(ctx, req, 200, { received: true, ignored: 'no reference' });
    const verified = await paystackCall(ctx, 'GET', `/transaction/verify/${encodeURIComponent(reference)}`);
    if (!verified || verified.status !== 'success' || verified.reference !== reference ||
        (verified.currency && verified.currency !== 'NGN')) {
      return json(ctx, req, 200, { received: true, ignored: 'not successful' });
    }
    const amountKobo = Number(verified.amount);
    if (!Number.isInteger(amountKobo) || amountKobo <= 0 || amountKobo > ctx.c.maxFund * 100 * 10) {
      return json(ctx, req, 200, { received: true, ignored: 'bad amount' });
    }
    const customer = verified.customer || data.customer || {};
    const metadata = verified.metadata || data.metadata || {};
    const auth = verified.authorization || data.authorization || {};
    const metaId = metadata.customerId && validCustomerId(metadata.customerId) ? metadata.customerId : null;
    const result = await creditWallet(ctx, { customerId: metaId, email: customer.email || null,
      paystackCustomerCode: customer.customer_code || null,
      accountNumber: auth.receiver_account_number || null, amountKobo, reference,
      channel: verified.channel || data.channel || null, event });
    if (result.credited) {
      await ctx.notify(`💰 Zorva wallet funded: ₦${(amountKobo / 100).toLocaleString('en-NG')} ` +
        `by ${result.wallet.customer_id} (${verified.channel || data.channel || 'paystack'}). ` +
        `New balance ₦${(result.wallet.balance_kobo / 100).toLocaleString('en-NG')}. Ref ${reference}`);
    } else if (result.unclaimed) {
      await ctx.notify(`⚠️ Zorva: unclaimed Paystack credit ₦${(amountKobo / 100).toLocaleString('en-NG')} ref ${reference}.`);
    }
    return json(ctx, req, 200, { received: true, credited: result.credited, duplicate: Boolean(result.duplicate) });
  }
  return json(ctx, req, 200, { received: true, ignored: event || 'unknown' });
}
async function handleFundCrypto(ctx, req) {
  await rateLimit(ctx, req, 'fund', 30);
  const user = await requireUser(ctx, req);
  const body = await readJson(req);
  assertCustomerMatches(user, body);
  await ensureWallet(ctx, user.customerId, user.email, user.id);
  const invoice = await createCryptoInvoice(ctx, { customerId: user.customerId, email: user.email,
    amountUsd: body.amountUsd, amountNgn: body.amountNgn, network: body.network || body.chain });
  return json(ctx, req, 201, invoice);
}
async function handleCreateTicket(ctx, req) {
  await rateLimit(ctx, req, 'support', 10);
  const body = await readJson(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Request body must be a JSON object.');
  if (body.website) throw bad('Invalid submission.'); // honeypot
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100) throw bad('name is required (max 100 chars).');
  if (!validEmail(body.email)) throw bad('A valid email is required.');
  const email = normEmail(body.email);
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (message.length < 5) throw bad('message is required (at least 5 chars).');
  if (message.length > 4000) throw bad('message is too long (max 4000 chars).');
  if ((message.match(/https?:\/\//g) || []).length > 3) throw bad('Too many links in message.');
  let category = normalizeCategory(body.category);
  if (category === null) throw bad(`Unknown category. Use one of: ${Object.keys(CATEGORIES).join(', ')}.`);
  if (category === 'other') category = detectCategory(message) || 'other';
  let orderId = null;
  if (body.orderId) {
    orderId = String(body.orderId).trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(orderId)) throw bad('orderId format is invalid.');
  }
  const recent = await ctx.db.prepare(
    'SELECT COUNT(*) AS n FROM support_tickets WHERE email=? AND created_at>?')
    .bind(email, new Date(ctx.now() - 3600000).toISOString()).first();
  if (recent.n >= 5) throw err(429, 'Too many tickets from this email in the last hour.');
  const id = 'ZRV-SUP-' + randHex(8).toUpperCase();
  const autoReply = faqAnswer(category);
  const t = nowIso();
  const messages = [{ from: 'customer', body: message, at: t }, { from: 'system', body: autoReply, at: t }];
  await ctx.db.prepare(`INSERT INTO support_tickets(id,name,email,order_id,category,priority,status,
    messages_json,created_at,updated_at) VALUES(?,?,?,?,?,?, 'open',?,?,?)`)
    .bind(id, name, email, orderId, category, CATEGORIES[category].priority,
      JSON.stringify(messages), t, t).run();
  await ctx.notify(`🎫 Zorva support ticket ${id} [${CATEGORIES[category].priority}] ${CATEGORIES[category].label}\n` +
    `From: ${name} <${email}>${orderId ? ` · Order ${orderId}` : ''}\n${message.slice(0, 800)}`);
  const row = await ctx.db.prepare('SELECT * FROM support_tickets WHERE id=?').bind(id).first();
  return json(ctx, req, 201, { ...ticketOut(row), autoReply });
}

// Telegram Subscribers: fulfilled manually by Braham via Telegram ads.
// Public form -> D1 row + Telegram alert (notify no-ops until secrets set).
async function handleManualRequest(ctx, req) {
  await rateLimit(ctx, req, 'manual-request', 10);
  const body = await readJson(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Request body must be a JSON object.');
  if (body.website) throw bad('Invalid submission.'); // honeypot
  const channel = typeof body.channel === 'string' ? body.channel.trim() : '';
  if (!channel || channel.length > 300) throw bad('channel is required (max 300 chars).');
  if (!/^(@[A-Za-z0-9_]{3,64}|https?:\/\/(t\.me|telegram\.me)\/[A-Za-z0-9_+/-]+)$/i.test(channel)) {
    throw bad('channel must be a t.me link or @username.');
  }
  const target = typeof body.target === 'number' ? body.target
    : (/^\d+$/.test(String(body.target || '').trim()) ? Number(body.target) : NaN);
  if (!Number.isInteger(target) || target < 100 || target > 1000000) {
    throw bad('target must be a whole number between 100 and 1000000.');
  }
  let current = null;
  if (body.current !== undefined && body.current !== null && String(body.current).trim() !== '') {
    current = typeof body.current === 'number' ? body.current
      : (/^\d+$/.test(String(body.current).trim()) ? Number(body.current) : NaN);
    if (!Number.isInteger(current) || current < 0 || current > 100000000) {
      throw bad('current must be a whole number (0 or more).');
    }
  }
  const contact = typeof body.contact === 'string' ? body.contact.trim() : '';
  if (!contact || contact.length > 120) throw bad('contact is required (max 120 chars).');
  const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
  if (notes.length > 500) throw bad('notes is too long (max 500 chars).');
  if ((notes.match(/https?:\/\//g) || []).length > 2) throw bad('Too many links in notes.');
  let id = typeof body.ref === 'string' ? body.ref.trim().toUpperCase() : '';
  if (id && !/^ZRV-TG-[A-Z0-9]{4,16}$/.test(id)) throw bad('ref format is invalid.');
  if (!id) id = 'ZRV-TG-' + randHex(4).toUpperCase();
  const existing = await ctx.db.prepare('SELECT id FROM manual_requests WHERE id=?').bind(id).first();
  if (existing) return json(ctx, req, 200, { id, ref: id, status: 'received', duplicate: true });
  const t = nowIso();
  await ctx.db.prepare(`INSERT INTO manual_requests(id,type,channel,target,current_subscribers,
    contact,notes,status,alert_sent,created_at) VALUES(?,'telegram_subscribers',?,?,?,?,?,'received',0,?)`)
    .bind(id, channel, target, current, contact, notes || null, t).run();
  const alert = await ctx.notify(`📣 Zorva Telegram Subscribers request ${id}\n` +
    `Channel: ${channel}\nTarget: ${target.toLocaleString('en-US')} subscribers` +
    `\nEstimated price: ${(target * 200).toLocaleString('en-US')} credits (launch, normally ${(target * 300).toLocaleString('en-US')} credits)` +
    (current !== null ? `\nCurrent: ${current.toLocaleString('en-US')}` : '') +
    (notes ? `\nTopic: ${notes}` : '') +
    `\nContact: ${contact}\nFulfil manually via Telegram ads, then message the customer.`);
  if (alert && alert.sent) {
    await ctx.db.prepare('UPDATE manual_requests SET alert_sent=1 WHERE id=?').bind(id).run();
  }
  return json(ctx, req, 201, { id, ref: id, status: 'received', alertSent: Boolean(alert && alert.sent) });
}

// ---------- virtual numbers (GrizzlySMS, SMS-Activate-compatible) ----------
// No GRIZZLY_API_KEY secret = Coming soon mode: catalogue reports
// configured:false and buys are refused. Never fake a sale.
const VN_BLOCKED = /\b(bank|banking|government|gov|tax|passport|visa|mastercard|paypal|wise|revolut|coinbase|binance)\b/i;
const vnConfigured = (ctx) => Boolean(ctx.c.grizzlyApiKey || ctx.c.fivesimApiKey);
// Nigeria retail ceilings (credits) for headline routes, audit 2026-12-24.
// Cap at 90% of ceiling, but never below cost x1.25 (fees/FX guardrail).
const VN_CEILINGS = { '16:wa': 532, '16:tg': 532, '187:tg': 760, '187:wa': 2280 };
function vnPriceCredits(ctx, costUsd, country, service) {
  const costCredits = costUsd * ctx.c.usdNgnRate;
  let raw = costCredits * ctx.c.vnMarkup;
  const ceiling = VN_CEILINGS[`${country}:${service}`];
  if (ceiling) raw = Math.min(raw, Math.max(ceiling * 0.9, costCredits * 1.25));
  return Math.max(ctx.c.vnFloorCredits, Math.ceil(raw / 10) * 10);
}
async function grizzlyCall(ctx, action, params = {}) {
  if (!vnConfigured(ctx)) throw err(503, 'Virtual Numbers coming soon.');
  const qs = new URLSearchParams({ api_key: ctx.c.grizzlyApiKey, action,
    ...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')) });
  let res;
  try {
    res = await ctx.fetchImpl(`${ctx.c.grizzlyBaseUrl}?${qs}`, { headers: { 'User-Agent': 'Zorva/1.0' } });
  } catch (e) { throw err(502, 'Could not reach number supplier. Try again.'); }
  const text = (await res.text()).trim();
  if (!res.ok) throw err(502, 'Number supplier unavailable. Try again.');
  return text;
}
const GRIZZLY_ERRORS = {
  BAD_KEY: 'Number supplier not configured correctly.', NO_KEY: 'Number supplier not configured correctly.',
  NO_NUMBERS: 'No numbers available for that country/service right now. Try another.',
  NO_BALANCE: 'Numbers temporarily unavailable. Try again later.',
  BAD_SERVICE: 'Unknown service.', BAD_COUNTRY: 'Unknown country.',
  WRONG_SERVICE: 'Unknown service.', WRONG_COUNTRY: 'Unknown country.',
  NO_ACTIVATION: 'Activation not found at supplier.',
  EARLY_CANCEL_DENIED: 'Too early to cancel — wait a few minutes, or wait for the code.',
  SERVICE_UNAVAILABLE_REGION: 'Numbers temporarily unavailable.',
};
function grizzlyError(text) {
  const code = String(text || '').split(':')[0].trim().toUpperCase();
  if (!GRIZZLY_ERRORS[code]) return null;
  const e = err(code === 'EARLY_CANCEL_DENIED' ? 409 : 502, GRIZZLY_ERRORS[code]);
  e.supplierCode = code; return e;
}
async function vnCacheGet(ctx, key) {
  const row = await ctx.db.prepare('SELECT fetched_at, json FROM vn_cache WHERE key=?').bind(key).first();
  if (row && ctx.now() - row.fetched_at < 600000) { try { return JSON.parse(row.json); } catch { return null; } }
  return null;
}
async function vnCachePut(ctx, key, value) {
  await ctx.db.prepare(`INSERT INTO vn_cache(key,fetched_at,json) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET fetched_at=excluded.fetched_at, json=excluded.json`)
    .bind(key, ctx.now(), JSON.stringify(value)).run();
}
// Normalise Grizzly's loose JSON: arrays or id-keyed objects, eng/name fields.
function vnNormList(raw, kind) {
  let data; try { data = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return []; }
  // Grizzly wraps lists: {status:'success', services:[{code,name}]} /
  // {status:'success', countries:[...]}. Unwrap before normalising, else
  // the wrapper keys become fake entries ('services', 'status').
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const inner = data[kind] ?? data.services ?? data.countries ?? data.data ?? data.result;
    if (inner && typeof inner === 'object') data = inner;
  }
  const out = [];
  const push = (code, name) => {
    code = String(code ?? '').trim(); name = String(name ?? code).trim();
    if (['status','services','countries','success','data','result'].includes(code.toLowerCase())) return;
    if (code && !VN_BLOCKED.test(name) && !VN_BLOCKED.test(code)) out.push({ code, name });
  };
  if (Array.isArray(data)) {
    for (const item of data) {
      if (!item || typeof item !== 'object') continue;
      if (kind === 'countries') push(item.id ?? item.code ?? item.country, item.eng ?? item.name ?? item.english ?? item.country);
      else push(item.code ?? item.id ?? item.service, item.name ?? item.eng ?? item.service);
    }
  } else if (data && typeof data === 'object') {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object') {
        if (kind === 'countries') push(v.id ?? k, v.eng ?? v.name ?? v.english ?? k);
        else push(v.code ?? k, v.name ?? v.eng ?? k);
      } else push(k, v);
    }
  }
  const seen = new Set();
  return out.filter((x) => !seen.has(x.code) && seen.add(x.code))
    .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 3000);
}

// ---------- 5sim backup supplier (failover behind Grizzly) ----------
// No FIVESIM_API_KEY secret = inactive. REST protocol, Bearer auth.
const fivesimConfigured = (ctx) => Boolean(ctx.c.fivesimApiKey);
const VN_COUNTRY_ALIAS = { '187': 'usa', '16': 'england', '73': 'brazil', '22': 'india', '1': 'ukraine' };
const VN_SERVICE_ALIAS = { wa: 'whatsapp', tg: 'telegram', ig: 'instagram', fb: 'facebook',
  go: 'google', ub: 'uber', lf: 'tiktok', tw: 'twitter' };
const vnSlug = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function fivesimRoute(country, countryName, service, serviceName) {
  let c = VN_COUNTRY_ALIAS[country] || vnSlug(countryName);
  if (c === 'unitedkingdom' || c === 'uk' || c === 'greatbritain') c = 'england';
  if (c === 'unitedstates' || c === 'unitedstatesofamerica' || c === 'us') c = 'usa';
  let p = VN_SERVICE_ALIAS[service] || vnSlug(serviceName) || vnSlug(service);
  if (p === 'x') p = 'twitter';
  return (c && p) ? { country: c, product: p } : null;
}
async function fivesimCall(ctx, path) {
  if (!fivesimConfigured(ctx)) throw err(503, '5sim backup not configured.');
  let res;
  try {
    res = await ctx.fetchImpl(ctx.c.fivesimBaseUrl + path, {
      headers: { Authorization: 'Bearer ' + ctx.c.fivesimApiKey,
        Accept: 'application/json', 'User-Agent': 'Zorva/1.0' } });
  } catch { throw err(502, 'Could not reach backup number supplier.'); }
  const text = (await res.text()).trim();
  let data; try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok || !data || typeof data !== 'object') {
    throw err(502, 'Backup number supplier unavailable: ' + (text.slice(0, 80) || res.status));
  }
  return data;
}
// Cheapest 5sim operator with a published delivery rate >=20% (missing rate
// = poor/unknown, a trap) and cost within maxCostUsd. Null if none.
async function fivesimQuote(ctx, route, maxCostUsd) {
  const data = await fivesimCall(ctx,
    `/guest/prices?country=${encodeURIComponent(route.country)}&product=${encodeURIComponent(route.product)}`);
  const ops = data?.[route.country]?.[route.product];
  if (!ops || typeof ops !== 'object') return null;
  let best = null;
  for (const [operator, v] of Object.entries(ops)) {
    const cost = Number(v?.cost), count = Number(v?.count), rate = Number(v?.rate);
    if (!Number.isFinite(cost) || cost <= 0 || cost > maxCostUsd) continue;
    if (Number.isFinite(count) && count <= 0) continue;
    if (!Number.isFinite(rate) || rate < 20) continue;
    if (!best || cost < best.costUsd) best = { operator, costUsd: cost, count, rate };
  }
  return best;
}
async function fivesimBuy(ctx, route, maxCostUsd) {
  const q = await fivesimQuote(ctx, route, maxCostUsd);
  if (!q) throw err(502, 'No numbers available for that country/service right now. Try another.');
  const data = await fivesimCall(ctx,
    `/user/buy/activation/${encodeURIComponent(route.country)}/${encodeURIComponent(q.operator)}/${encodeURIComponent(route.product)}`);
  if (!data.id || !data.phone) throw err(502, 'Backup number supplier unavailable. Try again.');
  return { activationId: String(data.id), phoneNumber: String(data.phone),
    costUsd: Number(data.price) || q.costUsd };
}
async function fivesimCheck(ctx, row) {
  const data = await fivesimCall(ctx, `/user/check/${encodeURIComponent(row.supplier_activation_id)}`);
  const code = data?.sms?.[0]?.code;
  if (code) return { code: String(code) };
  if (['CANCELED', 'TIMEOUT', 'BANNED'].includes(String(data?.status || '').toUpperCase())) {
    return { cancelled: true };
  }
  return {};
}
async function fivesimFinish(ctx, row) {
  try { await fivesimCall(ctx, `/user/finish/${encodeURIComponent(row.supplier_activation_id)}`); } catch { /* best effort */ }
}
async function fivesimCancel(ctx, row) {
  await fivesimCall(ctx, `/user/cancel/${encodeURIComponent(row.supplier_activation_id)}`);
}
async function vnCatalog(ctx) {
  let countries = await vnCacheGet(ctx, 'countries');
  let services = await vnCacheGet(ctx, 'services');
  // Drop poisoned cache from the wrapper bug (fake 'services'/'status').
  const sane = (l) => Array.isArray(l) && l.length > 0 &&
    !l.some((x) => ['services','status','countries'].includes(String(x.code).toLowerCase()));
  if (!sane(countries)) countries = null;
  if (!sane(services)) services = null;
  if (!countries) {
    const text = await grizzlyCall(ctx, 'getCountries');
    const e = grizzlyError(text); if (e) throw e;
    countries = vnNormList(text, 'countries'); await vnCachePut(ctx, 'countries', countries);
  }
  if (!services) {
    const text = await grizzlyCall(ctx, 'getServicesList');
    const e = grizzlyError(text); if (e) throw e;
    services = vnNormList(text, 'services'); await vnCachePut(ctx, 'services', services);
  }
  return { countries, services };
}
// getPrices shape varies: {country:{service:{cost,count}}} etc. Find the
// cheapest cost/count pair anywhere in the payload.
function vnParsePrice(text) {
  let data; try { data = JSON.parse(text); } catch { return null; }
  let best = null;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    const cost = Number(node.cost ?? node.price);
    const count = Number(node.count ?? node.quantity ?? node.available);
    if (Number.isFinite(cost) && cost > 0 && (!Number.isFinite(count) || count > 0)) {
      if (!best || cost < best.costUsd) best = { costUsd: cost, count: Number.isFinite(count) ? count : null };
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(data);
  return best;
}
async function vnQuote(ctx, country, service) {
  const key = `price:${country}:${service}`;
  const cached = await vnCacheGet(ctx, key);
  if (cached) return cached;
  const text = await grizzlyCall(ctx, 'getPrices', { country, service });
  const e = grizzlyError(text); if (e) throw e;
  const parsed = vnParsePrice(text);
  if (!parsed) throw err(404, 'No numbers available for that country/service right now. Try another.');
  const quote = { country, service, costUsd: parsed.costUsd, count: parsed.count,
    priceCredits: vnPriceCredits(ctx, parsed.costUsd, country, service) };
  await vnCachePut(ctx, key, quote);
  return quote;
}
const vnOrderOut = (r) => ({ id: r.id, country: r.country, countryName: r.country_name,
  service: r.service, serviceName: r.service_name, phoneNumber: r.phone_number,
  smsCode: r.sms_code, priceCredits: r.price_credits,
  refundedCredits: Math.round((r.refunded_kobo || 0) / 100), status: r.status,
  expiresAt: new Date(r.expires_at_ms).toISOString(),
  createdAt: new Date(r.created_at_ms).toISOString() });
async function vnRefund(ctx, row, reason) {
  if (row.refunded_kobo >= row.price_kobo) return false;
  const amount = row.price_kobo - (row.refunded_kobo || 0);
  await creditWallet(ctx, { customerId: row.customer_id, amountKobo: amount,
    reference: 'vn-refund:' + row.id, channel: 'wallet', event: 'vn.refund_' + reason });
  await ctx.db.prepare('UPDATE vn_orders SET refunded_kobo=?, updated_at=? WHERE id=?')
    .bind(row.price_kobo, nowIso(), row.id).run();
  row.refunded_kobo = row.price_kobo;
  return true;
}
async function vnSetStatus(ctx, row, status) {
  await ctx.db.prepare('UPDATE vn_orders SET status=?, updated_at=? WHERE id=?')
    .bind(status, nowIso(), row.id).run();
  row.status = status;
}
// Poll supplier once for a waiting order; capture code or expire+refund.
async function vnPoll(ctx, row) {
  if (row.status !== 'waiting' || !row.supplier_activation_id) return row;
  const is5 = row.supplier === '5sim';
  const check = async () => {
    if (is5) return fivesimCheck(ctx, row);
    const text = await grizzlyCall(ctx, 'getStatus', { id: row.supplier_activation_id });
    const ok = text.match(/^STATUS_OK:(.+)$/);
    if (ok) return { code: ok[1].trim() };
    if (/^STATUS_CANCEL/.test(text)) return { cancelled: true };
    return {};
  };
  if (ctx.now() >= row.expires_at_ms) {
    // One last check before refunding — code may have just landed.
    try { const r = await check(); if (r.code) return vnComplete(ctx, row, r.code); }
    catch { /* fall through to refund */ }
    try {
      if (is5) await fivesimCancel(ctx, row);
      else await grizzlyCall(ctx, 'setStatus', { id: row.supplier_activation_id, status: 8 });
    } catch { /* best effort */ }
    await vnRefund(ctx, row, 'no_code');
    await vnSetStatus(ctx, row, 'refunded');
    return row;
  }
  const r = await check();
  if (r.code) return vnComplete(ctx, row, r.code);
  if (r.cancelled) {
    await vnRefund(ctx, row, 'supplier_cancel');
    await vnSetStatus(ctx, row, 'refunded');
  }
  return row;
}
async function vnComplete(ctx, row, code) {
  await ctx.db.prepare('UPDATE vn_orders SET sms_code=?, status=?, updated_at=? WHERE id=?')
    .bind(code, 'completed', nowIso(), row.id).run();
  row.sms_code = code; row.status = 'completed';
  try {
    if (row.supplier === '5sim') await fivesimFinish(ctx, row);
    else await grizzlyCall(ctx, 'setStatus', { id: row.supplier_activation_id, status: 6 });
  } catch { /* best effort */ }
  return row;
}
async function pollVirtualNumbers(ctx) {
  if (!vnConfigured(ctx) || !ctx.db) return { checked: 0, completed: 0, refunded: 0 };
  const rows = (await ctx.db.prepare(
    "SELECT * FROM vn_orders WHERE status='waiting' ORDER BY expires_at_ms LIMIT 20").all()).results || [];
  let completed = 0, refunded = 0;
  for (const row of rows) {
    try {
      const before = row.status;
      await vnPoll(ctx, row);
      if (row.status === 'completed' && before !== 'completed') completed++;
      if (row.status === 'refunded' && before !== 'refunded') refunded++;
    } catch (e) { console.error('[zorva-worker] vn poll', row.id, e.message); }
  }
  return { checked: rows.length, completed, refunded };
}
function vnValidateCode(v, label) {
  const s = String(v ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(s)) throw bad(`${label} is invalid.`);
  if (VN_BLOCKED.test(s)) throw bad('That service is not available.');
  return s;
}
async function handleVnCatalog(ctx, req) {
  if (!vnConfigured(ctx)) {
    return json(ctx, req, 200, { configured: false, comingSoon: true, countries: [], services: [] });
  }
  await rateLimit(ctx, req, 'vn-catalog', 60);
  const { countries, services } = await vnCatalog(ctx);
  return json(ctx, req, 200, { configured: true, comingSoon: false, countries, services });
}
async function handleVnPrice(ctx, req, url) {
  if (!vnConfigured(ctx)) return json(ctx, req, 200, { configured: false, comingSoon: true });
  await rateLimit(ctx, req, 'vn-price', 120);
  const country = vnValidateCode(url.searchParams.get('country'), 'country');
  const service = vnValidateCode(url.searchParams.get('service'), 'service');
  const q = await vnQuote(ctx, country, service);
  return json(ctx, req, 200, { configured: true, country, service,
    priceCredits: q.priceCredits, available: q.count });
}
async function handleVnBuy(ctx, req) {
  await rateLimit(ctx, req, 'vn-buy', 20);
  const user = await requireUser(ctx, req);
  if (!vnConfigured(ctx)) throw err(503, 'Virtual Numbers coming soon.');
  const body = await readJson(req);
  assertCustomerMatches(user, body);
  const country = vnValidateCode(body.country, 'country');
  const service = vnValidateCode(body.service, 'service');
  // Audit 2027-01-01: blocked-service check must use the supplier
  // catalogue's real names, not client labels (renaming "PayPal" to
  // "Other" bypassed the bank/gov/payment blocklist).
  const catalog = await vnCatalog(ctx);
  const catCountry = catalog.countries.find((x) => String(x.code) === country);
  const catService = catalog.services.find((x) => String(x.code) === service);
  if (!catCountry || !catService) throw bad('Unknown country or service.');
  const countryName = String(catCountry.name || '').slice(0, 80) || null;
  const serviceName = String(catService.name || '').slice(0, 80) || null;
  if (VN_BLOCKED.test(serviceName || '') || VN_BLOCKED.test(service)) {
    throw bad('That service is not available.');
  }
  const idem = String(req.headers.get('idempotency-key') || body.idempotencyKey || '').trim();
  if (idem && !/^[A-Za-z0-9._-]{8,80}$/.test(idem)) throw bad('Idempotency-Key format is invalid.');
  if (idem) {
    const prev = await ctx.db.prepare('SELECT * FROM vn_orders WHERE customer_id=? AND idempotency_key=?')
      .bind(user.customerId, idem).first();
    if (prev) return json(ctx, req, 200, vnOrderOut(prev));
  }
  const active = await ctx.db.prepare(
    "SELECT COUNT(*) AS n FROM vn_orders WHERE customer_id=? AND status='waiting'")
    .bind(user.customerId).first();
  if (active.n >= 3) throw err(429, 'You already have 3 numbers waiting for codes. Finish or cancel one first.');
  const quote = await vnQuote(ctx, country, service);
  const priceCredits = quote.priceCredits;
  const priceKobo = priceCredits * 100;
  await ensureWallet(ctx, user.customerId, user.email, user.id);
  const id = 'ZRV-VN-' + randHex(6).toUpperCase();
  const t = ctx.now();
  try {
    await ctx.db.prepare(`INSERT INTO vn_orders(id,customer_id,idempotency_key,country,country_name,
      service,service_name,cost_usd,price_credits,price_kobo,status,created_at_ms,expires_at_ms,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,'created',?,?,?)`)
      .bind(id, user.customerId, idem || null, country, countryName, service, serviceName,
        quote.costUsd, priceCredits, priceKobo, t, t + ctx.c.vnExpiryMin * 60000, nowIso()).run();
  } catch (e) {
    if (idem && /UNIQUE|constraint/i.test(e.message)) {
      const prev = await ctx.db.prepare('SELECT * FROM vn_orders WHERE customer_id=? AND idempotency_key=?')
        .bind(user.customerId, idem).first();
      if (prev) return json(ctx, req, 200, vnOrderOut(prev));
    }
    throw e;
  }
  const row = await ctx.db.prepare('SELECT * FROM vn_orders WHERE id=?').bind(id).first();
  const debit = await debitWallet(ctx, { customerId: user.customerId, amountKobo: priceKobo,
    reference: 'vn-order:' + id, channel: 'wallet', event: 'vn.debit' });
  if (!debit.debited) {
    await vnSetStatus(ctx, row, 'failed');
    throw err(402, `Insufficient wallet balance: need ${priceCredits.toLocaleString('en-US')} credits, ` +
      `have ${Math.floor((debit.balanceKobo || 0) / 100).toLocaleString('en-US')}. Fund your wallet first.`);
  }
  let activationId, phoneNumber, supplier = 'grizzly', costUsd = quote.costUsd;
  try {
    if (!ctx.c.grizzlyApiKey) throw err(502, 'Primary number supplier not configured.');
    const text = await grizzlyCall(ctx, 'getNumber',
      { country, service, maxPrice: quote.costUsd });
    const m = text.match(/^ACCESS_NUMBER:([^:]+):(.+)$/);
    if (!m) throw grizzlyError(text) || err(502, 'Number supplier unavailable. Try again.');
    activationId = m[1].trim(); phoneNumber = m[2].trim();
  } catch (grizzlyErr) {
    // Failover to 5sim backup if configured and route maps; only at a cost
    // that keeps the already-debited price profitable (cost <= price/1.15).
    const route = fivesimConfigured(ctx)
      ? fivesimRoute(country, countryName, service, serviceName) : null;
    if (!route) {
      await vnRefund(ctx, row, 'supplier_failed');
      await vnSetStatus(ctx, row, 'failed');
      if (isBalanceError(grizzlyErr)) await alertBalanceFailure(ctx, 'grizzly', 'GrizzlySMS', `Number order ${id} could not be placed.`);
      throw grizzlyErr;
    }
    try {
      const maxCostUsd = priceCredits / (ctx.c.usdNgnRate * 1.15);
      const bought = await fivesimBuy(ctx, route, maxCostUsd);
      activationId = bought.activationId; phoneNumber = bought.phoneNumber;
      supplier = '5sim'; costUsd = bought.costUsd;
    } catch (e) {
      await vnRefund(ctx, row, 'supplier_failed');
      await vnSetStatus(ctx, row, 'failed');
      if (isBalanceError(grizzlyErr)) await alertBalanceFailure(ctx, 'grizzly', 'GrizzlySMS', `Number order ${id} could not be placed.`);
      if (isBalanceError(e)) await alertBalanceFailure(ctx, 'fivesim', '5sim', `Number order ${id} could not be placed.`);
      throw e;
    }
  }
  await ctx.db.prepare(`UPDATE vn_orders SET supplier=?, cost_usd=?,
    supplier_activation_id=?, phone_number=?, status='waiting', updated_at=? WHERE id=?`)
    .bind(supplier, costUsd, activationId, phoneNumber, nowIso(), id).run();
  const fresh = await ctx.db.prepare('SELECT * FROM vn_orders WHERE id=?').bind(id).first();
  await ctx.notify(`📱 Zorva virtual number sold ${id}: ${serviceName || service} / ${countryName || country} ` +
    `for ${priceCredits.toLocaleString('en-US')} credits by ${user.customerId}.`);
  return json(ctx, req, 201, vnOrderOut(fresh));
}
async function ownVnOrder(ctx, req, id) {
  const user = await requireUser(ctx, req);
  const row = await ctx.db.prepare('SELECT * FROM vn_orders WHERE id=?').bind(id).first();
  if (!row || row.customer_id !== user.customerId) throw err(404, 'Number order not found.');
  return row;
}
async function handleVnGet(ctx, req, id) {
  await rateLimit(ctx, req, 'vn-poll', 240);
  let row = await ownVnOrder(ctx, req, id);
  if (row.status === 'waiting') row = await vnPoll(ctx, row);
  return json(ctx, req, 200, vnOrderOut(row));
}
async function handleVnList(ctx, req) {
  const user = await requireUser(ctx, req);
  const rows = (await ctx.db.prepare(
    'SELECT * FROM vn_orders WHERE customer_id=? ORDER BY created_at_ms DESC LIMIT 20')
    .bind(user.customerId).all()).results || [];
  return json(ctx, req, 200, { orders: rows.map(vnOrderOut) });
}
async function handleVnCancel(ctx, req, id) {
  await rateLimit(ctx, req, 'vn-cancel', 30);
  let row = await ownVnOrder(ctx, req, id);
  if (row.status === 'completed') throw err(409, 'Code already received — this number cannot be cancelled.');
  if (row.status !== 'waiting') return json(ctx, req, 200, vnOrderOut(row));
  row = await vnPoll(ctx, row); // may complete or expire+refund first
  if (row.status !== 'waiting') return json(ctx, req, 200, vnOrderOut(row));
  if (row.supplier === '5sim') {
    await fivesimCancel(ctx, row);
  } else {
    const text = await grizzlyCall(ctx, 'setStatus', { id: row.supplier_activation_id, status: 8 });
    if (!/^ACCESS_CANCEL/.test(text)) throw grizzlyError(text) || err(502, 'Cancel failed. Try again.');
  }
  await vnRefund(ctx, row, 'cancel');
  await vnSetStatus(ctx, row, 'cancelled');
  return json(ctx, req, 200, vnOrderOut(row));
}

// ---------- supplier balance monitor ----------
// Cron polls supplier balances (hourly gate), Telegram-alerts Braham on
// low crossing (repeat max daily while low), recovery, and a daily 08:00
// WAT summary. No auto-funding: no payment method is stored anywhere, so
// top-ups stay manual — alerts just make sure he never finds out late.
async function supplierBalances(ctx) {
  const out = [];
  const jobs = [];
  if (ctx.c.supplierApiKey) jobs.push(['smmgen', 'SMMGen', ctx.c.balAlertSmmgen, async () => {
    const d = await supplierCall(ctx, 'balance');
    return { balance: Number.parseFloat(d.balance), currency: d.currency || 'USD' }; }]);
  if (ctx.c.grizzlyApiKey) jobs.push(['grizzly', 'GrizzlySMS', ctx.c.balAlertGrizzly, async () => {
    const text = await grizzlyCall(ctx, 'getBalance');
    const m = String(text).match(/ACCESS_BALANCE:([0-9.]+)/);
    if (!m) throw grizzlyError(text) || err(502, 'Grizzly balance unreadable');
    return { balance: Number.parseFloat(m[1]), currency: 'USD' }; }]);
  if (ctx.c.fivesimApiKey) jobs.push(['fivesim', '5sim', ctx.c.balAlertFivesim, async () => {
    const d = await fivesimCall(ctx, '/user/profile');
    return { balance: Number.parseFloat(d.balance), currency: d.currency || 'RUB' }; }]);
  for (const [key, label, threshold, fn] of jobs) {
    try { const r = await fn();
      out.push({ supplier: key, label, threshold, ...r, low: Number.isFinite(r.balance) && r.balance < threshold });
    } catch (e) { out.push({ supplier: key, label, threshold, error: e.message }); }
  }
  return out;
}
const fmtBal = (b) => b.error ? `${b.label}: check failed (${b.error})`
  : `${b.label}: ${b.currency === 'USD' ? '$' : ''}${Number(b.balance).toFixed(2)}${b.currency === 'USD' ? '' : ' ' + b.currency}${b.low ? ' ⚠️ LOW' : ''}`;
async function pollSupplierBalances(ctx, force = false) {
  if (!ctx.db) return { skipped: 'no db' };
  // Alerts disabled (pre-launch): cron does nothing. Admin force-check
  // still returns balances below, but sends no Telegram alerts/summary.
  if (!ctx.c.balAlertsEnabled && !force) return { skipped: 'alerts-disabled', alertsEnabled: false };
  const now = ctx.now();
  const wat = new Date(now + 3600000); // Africa/Lagos = UTC+1, no DST
  const todayWat = wat.toISOString().slice(0, 10);
  const summaryDue = wat.getUTCHours() >= 8;
  const meta = await ctx.db.prepare(
    "SELECT * FROM supplier_balance_state WHERE supplier='_meta'").first().catch(() => null);
  const lastCheck = meta ? meta.checked_at_ms : 0;
  const summarySent = meta && meta.last_summary_date === todayWat;
  if (!force && now - lastCheck < ctx.c.balPollMin * 60000 && !(summaryDue && !summarySent)) {
    return { skipped: 'interval', nextInMin: Math.ceil((ctx.c.balPollMin * 60000 - (now - lastCheck)) / 60000) };
  }
  const balances = await supplierBalances(ctx);
  const alerts = [];
  for (const b of balances) {
    if (b.error || !Number.isFinite(b.balance)) continue;
    const prev = await ctx.db.prepare('SELECT * FROM supplier_balance_state WHERE supplier=?')
      .bind(b.supplier).first();
    const wasLow = prev && prev.low === 1;
    const lastAlert = prev ? prev.last_alert_at_ms : 0;
    let alertAt = lastAlert;
    if (ctx.c.balAlertsEnabled && b.low && (!wasLow || now - lastAlert >= 24 * 3600000)) {
      await ctx.notify(`⚠️ Zorva supplier balance LOW\n${fmtBal(b)} (alert under $${b.threshold})\n` +
        `Top up ${b.label} soon or orders will start failing.`);
      alerts.push(b.supplier + ':low'); alertAt = now;
    } else if (ctx.c.balAlertsEnabled && !b.low && wasLow) {
      await ctx.notify(`✅ Zorva supplier balance recovered\n${fmtBal(b)}`);
      alerts.push(b.supplier + ':recovered'); alertAt = now;
    }
    await ctx.db.prepare(`INSERT INTO supplier_balance_state(supplier,balance,currency,low,
      checked_at_ms,last_alert_at_ms,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(supplier) DO UPDATE SET balance=excluded.balance,currency=excluded.currency,
      low=excluded.low,checked_at_ms=excluded.checked_at_ms,
      last_alert_at_ms=excluded.last_alert_at_ms,updated_at=excluded.updated_at`)
      .bind(b.supplier, b.balance, b.currency, b.low ? 1 : 0, now, alertAt, nowIso()).run();
  }
  let summary = false;
  if (ctx.c.balAlertsEnabled && balances.length && summaryDue && !summarySent) {
    await ctx.notify(`📊 Zorva supplier balances (daily)\n` + balances.map(fmtBal).join('\n') +
      `\nTop up any LOW supplier. No auto-funding — manual top-up only.`);
    summary = true;
  }
  await ctx.db.prepare(`INSERT INTO supplier_balance_state(supplier,checked_at_ms,last_summary_date,updated_at)
    VALUES('_meta',?,?,?) ON CONFLICT(supplier) DO UPDATE SET checked_at_ms=excluded.checked_at_ms,
    last_summary_date=COALESCE(excluded.last_summary_date,supplier_balance_state.last_summary_date),
    updated_at=excluded.updated_at`)
    .bind(now, summary ? todayWat : null, nowIso()).run();
  return { checked: balances.length, balances, alerts, summary };
}
// Immediate alert when a real order fails for supplier balance (throttled 1h).
async function alertBalanceFailure(ctx, supplier, label, detail) {
  if (!ctx.c.balAlertsEnabled) return;
  try {
    const key = 'fail:' + supplier; const now = ctx.now();
    const prev = await ctx.db.prepare('SELECT * FROM supplier_balance_state WHERE supplier=?').bind(key).first();
    if (prev && now - prev.last_alert_at_ms < 3600000) return;
    await ctx.notify(`🚨 Zorva order FAILED — ${label} balance\n${detail}\nTop up ${label} now; customer was refunded.`);
    await ctx.db.prepare(`INSERT INTO supplier_balance_state(supplier,checked_at_ms,last_alert_at_ms,updated_at)
      VALUES(?,?,?,?) ON CONFLICT(supplier) DO UPDATE SET checked_at_ms=excluded.checked_at_ms,
      last_alert_at_ms=excluded.last_alert_at_ms,updated_at=excluded.updated_at`)
      .bind(key, now, now, nowIso()).run();
  } catch { /* alerting must never break orders */ }
}
const isBalanceError = (e) => e && (e.supplierCode === 'NO_BALANCE' ||
  /insufficient|not enough|no balance|low balance|balance.*(low|insufficient)|funds/i.test(e.message || ''));


// Admin overview: sales, deposits, orders, balances, users (Braham 2026-12-27).
async function handleAdminOverview(ctx, req) {
  await requireAdmin(ctx, req);
  const url = new URL(req.url);
  const days = [7, 30, 90].includes(Number(url.searchParams.get('days')))
    ? Number(url.searchParams.get('days')) : 30;
  const one = async (sql, ...b) => (await ctx.db.prepare(sql).bind(...b).first()) || {};
  const all = async (sql, ...b) => (await ctx.db.prepare(sql).bind(...b).all()).results || [];
  // Real deposits only: ledger credits excluding wallet refunds (channel='wallet').
  const DEP = `type='credit' AND (channel IS NULL OR channel<>'wallet')`;
  const period = (col) => `
    SUM(${col}>=datetime('now','start of day')) today_n,
    COALESCE(SUM(CASE WHEN ${col}>=datetime('now','start of day') THEN AMT END),0) today_amt,
    SUM(${col}>=datetime('now','-7 days')) d7_n,
    COALESCE(SUM(CASE WHEN ${col}>=datetime('now','-7 days') THEN AMT END),0) d7_amt,
    SUM(${col}>=datetime('now','-30 days')) d30_n,
    COALESCE(SUM(CASE WHEN ${col}>=datetime('now','-30 days') THEN AMT END),0) d30_amt`;
  const [users, wallets, ledger, orders, vn, crypto, manual, tickets, merchants, suppliers] = await Promise.all([
    one(`SELECT COUNT(*) n, SUM(created_at>=datetime('now','start of day')) today,
         SUM(created_at>=datetime('now','-7 days')) week,
         SUM(created_at>=datetime('now','-30 days')) month FROM users`),
    one(`SELECT COUNT(*) n, COALESCE(SUM(balance_kobo),0) balance_kobo,
         SUM(balance_kobo>0) funded FROM wallets`),
    one(`SELECT COALESCE(SUM(CASE WHEN ${DEP} THEN amount_kobo END),0) credits_kobo,
         COALESCE(SUM(CASE WHEN type='debit' THEN amount_kobo END),0) debits_kobo,
         COALESCE(SUM(CASE WHEN ${DEP} AND created_at>=datetime('now','start of day') THEN amount_kobo END),0) credits_today_kobo,
         COUNT(CASE WHEN ${DEP} THEN 1 END) deposits,
         COUNT(CASE WHEN ${DEP} AND created_at>=datetime('now','start of day') THEN 1 END) today_n,
         COALESCE(SUM(CASE WHEN ${DEP} AND created_at>=datetime('now','start of day') THEN amount_kobo END),0) today_amt,
         COUNT(CASE WHEN ${DEP} AND created_at>=datetime('now','-7 days') THEN 1 END) d7_n,
         COALESCE(SUM(CASE WHEN ${DEP} AND created_at>=datetime('now','-7 days') THEN amount_kobo END),0) d7_amt,
         COUNT(CASE WHEN ${DEP} AND created_at>=datetime('now','-30 days') THEN 1 END) d30_n,
         COALESCE(SUM(CASE WHEN ${DEP} AND created_at>=datetime('now','-30 days') THEN amount_kobo END),0) d30_amt
         FROM ledger`),
    one(`SELECT COUNT(*) n, COALESCE(SUM(price_kobo),0) sales_kobo,
         COALESCE(SUM(refunded_kobo),0) refunded_kobo, COALESCE(SUM(charge_usd),0) cost_usd,
         SUM(created_at>=datetime('now','start of day')) today,
         COALESCE(SUM(CASE WHEN created_at>=datetime('now','start of day') THEN price_kobo-refunded_kobo END),0) sales_today_kobo,
         ${period('created_at').replaceAll('AMT', 'price_kobo-refunded_kobo')},
         COALESCE(SUM(CASE WHEN created_at>=datetime('now','-7 days') THEN charge_usd END),0) cost7_usd,
         COALESCE(SUM(CASE WHEN created_at>=datetime('now','-30 days') THEN charge_usd END),0) cost30_usd
         FROM orders`),
    one(`SELECT COUNT(*) n, COALESCE(SUM(price_kobo),0) sales_kobo,
         COALESCE(SUM(refunded_kobo),0) refunded_kobo, COALESCE(SUM(cost_usd),0) cost_usd,
         SUM(created_at_ms>=unixepoch('now','start of day')*1000) today,
         COALESCE(SUM(CASE WHEN created_at_ms>=unixepoch('now','-7 days')*1000 THEN price_kobo-refunded_kobo END),0) d7_amt,
         COALESCE(SUM(CASE WHEN created_at_ms>=unixepoch('now','-30 days')*1000 THEN price_kobo-refunded_kobo END),0) d30_amt,
         COALESCE(SUM(CASE WHEN created_at_ms>=unixepoch('now','start of day')*1000 THEN price_kobo-refunded_kobo END),0) today_amt,
         SUM(created_at_ms>=unixepoch('now','-7 days')*1000) d7_n,
         SUM(created_at_ms>=unixepoch('now','-30 days')*1000) d30_n,
         COALESCE(SUM(CASE WHEN created_at_ms>=unixepoch('now','-7 days')*1000 THEN cost_usd END),0) cost7_usd,
         COALESCE(SUM(CASE WHEN created_at_ms>=unixepoch('now','-30 days')*1000 THEN cost_usd END),0) cost30_usd
         FROM vn_orders`),
    one(`SELECT COUNT(CASE WHEN status='paid' AND merchant_id IS NULL THEN 1 END) paid,
         COALESCE(SUM(CASE WHEN status='paid' AND merchant_id IS NULL THEN amount_milli_usd END),0) paid_milli_usd,
         COUNT(CASE WHEN status='paid' AND merchant_id IS NOT NULL THEN 1 END) merchant_paid,
         COALESCE(SUM(CASE WHEN status='paid' AND merchant_id IS NOT NULL THEN amount_milli_usd END),0) merchant_gross_milli_usd,
         COALESCE(SUM(CASE WHEN status='paid' AND merchant_id IS NOT NULL THEN fee_milli_usd END),0) merchant_fees_milli_usd,
         COUNT(CASE WHEN status='pending' THEN 1 END) pending
         FROM crypto_invoices`),
    one(`SELECT COUNT(*) n, SUM(status='received') pending FROM manual_requests`),
    one(`SELECT COUNT(*) n, SUM(status='open') open FROM support_tickets`),
    one(`SELECT COUNT(*) n, SUM(status='pending') pending, SUM(status='active') approved FROM zpay_merchants`),
    all(`SELECT supplier,balance,currency,low,updated_at FROM supplier_balance_state WHERE supplier NOT LIKE '\\_%' ESCAPE '\\'`),
  ]);
  const since = `datetime('now','-${days} days')`;
  const [recentOrders, recentDeposits, recentUsers, recentVn, recentManual,
         topServices, topVn, depChannels, orderStatuses, vnStatuses,
         dailyDep, dailySales, dailyVn, dailyUsers, recentTickets, pendingMerchants, zpayMerchants, zpayPayouts] = await Promise.all([
    all(`SELECT o.id,o.service_name,o.quantity,o.price_kobo,o.refunded_kobo,o.charge_usd,o.status,o.created_at,w.email
         FROM orders o LEFT JOIN wallets w ON w.customer_id=o.customer_id ORDER BY o.created_at DESC LIMIT 25`),
    all(`SELECT l.reference,l.amount_kobo,l.channel,l.created_at,w.email FROM ledger l
         LEFT JOIN wallets w ON w.customer_id=l.customer_id WHERE l.${DEP}
         ORDER BY l.created_at DESC LIMIT 25`),
    all(`SELECT u.email,u.created_at,COALESCE(w.balance_kobo,0) balance_kobo FROM users u
         LEFT JOIN wallets w ON w.user_id=u.id ORDER BY u.created_at DESC LIMIT 25`),
    all(`SELECT id,country_name,service_name,price_kobo,refunded_kobo,cost_usd,status,datetime(created_at_ms/1000,'unixepoch') AS created_at FROM vn_orders
         ORDER BY created_at_ms DESC LIMIT 15`),
    all(`SELECT id,type,channel,target,contact,status,created_at FROM manual_requests
         ORDER BY created_at DESC LIMIT 15`),
    all(`SELECT COALESCE(service_name,'Service '||service) name, COUNT(*) n,
         COALESCE(SUM(quantity),0) qty, COALESCE(SUM(price_kobo-refunded_kobo),0) sales_kobo,
         COALESCE(SUM(charge_usd),0) cost_usd FROM orders
         WHERE created_at>=${since} GROUP BY service_name,service ORDER BY sales_kobo DESC LIMIT 10`),
    all(`SELECT COALESCE(service_name,service) name, COALESCE(country_name,country) country, COUNT(*) n,
         COALESCE(SUM(price_kobo-refunded_kobo),0) sales_kobo, COALESCE(SUM(cost_usd),0) cost_usd
         FROM vn_orders WHERE created_at_ms>=unixepoch('now','-${days} days')*1000
         GROUP BY service_name,service,country_name,country ORDER BY sales_kobo DESC LIMIT 10`),
    all(`SELECT COALESCE(channel,'unknown') channel, COUNT(*) n, COALESCE(SUM(amount_kobo),0) amount_kobo
         FROM ledger WHERE ${DEP} GROUP BY channel ORDER BY amount_kobo DESC`),
    all(`SELECT status, COUNT(*) n FROM orders GROUP BY status ORDER BY n DESC`),
    all(`SELECT status, COUNT(*) n FROM vn_orders GROUP BY status ORDER BY n DESC`),
    all(`SELECT date(created_at) day, COUNT(*) n, COALESCE(SUM(amount_kobo),0) amount_kobo
         FROM ledger WHERE ${DEP} AND created_at>=${since} GROUP BY day ORDER BY day`),
    all(`SELECT date(created_at) day, COUNT(*) n,
         COALESCE(SUM(price_kobo-refunded_kobo),0) amount_kobo, COALESCE(SUM(charge_usd),0) cost_usd
         FROM orders WHERE created_at>=${since} GROUP BY day ORDER BY day`),
    all(`SELECT date(created_at_ms/1000,'unixepoch') day, COUNT(*) n,
         COALESCE(SUM(price_kobo-refunded_kobo),0) amount_kobo, COALESCE(SUM(cost_usd),0) cost_usd
         FROM vn_orders WHERE created_at_ms>=unixepoch('now','-${days} days')*1000 GROUP BY day ORDER BY day`),
    all(`SELECT date(created_at) day, COUNT(*) n FROM users
         WHERE created_at>=${since} GROUP BY day ORDER BY day`),
    all(`SELECT id,name,email,category,priority,status,created_at FROM support_tickets
         ORDER BY created_at DESC LIMIT 10`),
    all(`SELECT id,business_name,email,status,created_at FROM zpay_merchants
         WHERE status='pending' ORDER BY created_at DESC LIMIT 10`),
    all(`SELECT * FROM zpay_merchants ORDER BY created_at DESC LIMIT 50`),
    all(`SELECT p.*, m.business_name, m.email FROM zpay_payouts p
         JOIN zpay_merchants m ON m.id=p.merchant_id
         ORDER BY (p.status='requested') DESC, p.created_at DESC LIMIT 50`),
  ]);
  // Profit estimate: net sales (credits = NGN) minus supplier cost in USD
  // converted at the panel rate. Deposits are liabilities, not profit.
  const rate = ctx.c.usdNgnRate;
  const profit = (salesKobo, costUsd) => Math.round(salesKobo - (costUsd || 0) * rate * 100);
  const netSales = (o, v) => (o.sales_kobo - o.refunded_kobo) + (v.sales_kobo - v.refunded_kobo);
  const analytics = {
    days, usdNgnRate: rate,
    total: { deposits_kobo: ledger.credits_kobo, deposits_n: ledger.deposits,
      sales_kobo: netSales(orders, vn), orders_n: orders.n + vn.n,
      cost_usd: (orders.cost_usd || 0) + (vn.cost_usd || 0),
      profit_kobo: profit(netSales(orders, vn), (orders.cost_usd || 0) + (vn.cost_usd || 0)),
      users_n: users.n, wallet_balance_kobo: wallets.balance_kobo },
    today: { deposits_kobo: ledger.today_amt, sales_kobo: orders.today_amt + vn.today_amt,
      orders_n: (orders.today_n || 0) + (vn.today_n || 0), users_n: users.today || 0 },
    d7: { deposits_kobo: ledger.d7_amt, sales_kobo: orders.d7_amt + vn.d7_amt,
      orders_n: (orders.d7_n || 0) + (vn.d7_n || 0),
      cost_usd: (orders.cost7_usd || 0) + (vn.cost7_usd || 0),
      profit_kobo: profit(orders.d7_amt + vn.d7_amt, (orders.cost7_usd || 0) + (vn.cost7_usd || 0)) },
    d30: { deposits_kobo: ledger.d30_amt, sales_kobo: orders.d30_amt + vn.d30_amt,
      orders_n: (orders.d30_n || 0) + (vn.d30_n || 0),
      cost_usd: (orders.cost30_usd || 0) + (vn.cost30_usd || 0),
      profit_kobo: profit(orders.d30_amt + vn.d30_amt, (orders.cost30_usd || 0) + (vn.cost30_usd || 0)) },
    topServices, topVn, depChannels, orderStatuses, vnStatuses,
    daily: { deposits: dailyDep, sales: dailySales, vn: dailyVn, users: dailyUsers },
  };
  return json(ctx, req, 200, { ok: true, at: nowIso(), analytics,
    users, wallets, ledger, orders, virtualNumbers: vn, crypto, manual, tickets, merchants,
    supplierBalances: suppliers, recentOrders, recentDeposits, recentUsers, recentVn, recentManual,
    recentTickets, pendingMerchants,
    zpayMerchants: zpayMerchants.map(merchantOut),
    zpayPayouts: zpayPayouts.map((r) => ({ ...payoutOut(r), businessName: r.business_name, email: r.email })) });
}

async function route(ctx, req) {
  const url = new URL(req.url);
  const p = url.pathname;
  const m = req.method;
  if (m === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(ctx, req) });
  if (['POST', 'PATCH'].includes(m) && p !== '/api/paystack/webhook' && p !== '/api/payments/kora/webhook' &&
      p !== '/api/payments/billstack/webhook' && p !== '/api/payments/pocketfi/webhook' &&
      !String(req.headers.get('content-type') || '').includes('application/json')) {
    throw err(415, 'Content-Type must be application/json.');
  }
  if (m === 'GET' && p === '/') {
    return json(ctx, req, 200, { ok: true, service: 'zorva-worker', endpoints: [
      'GET /api/health', 'POST /api/auth/register', 'POST /api/auth/login',
      'GET /api/auth/google/start', 'GET /api/auth/google/callback',
      'POST /api/auth/logout', 'GET /api/auth/me', 'GET /api/services',
      'GET /api/balance (admin)', 'GET /api/admin/supplier-balances (admin)', 'POST /api/orders', 'GET /api/orders', 'GET /api/orders/:id',
      'POST /api/orders/:id/cancel', 'POST /api/orders/:id/refill',
      'POST /api/wallet/fund/card', 'POST /api/wallet/fund/virtual-account',
      'POST /api/wallet/fund/crypto', 'GET /api/wallet/fund/crypto/:id',
      'GET /api/wallet/me', 'GET /api/wallet/:customerId',
      'POST /api/paystack/webhook', 'POST /api/payments/kora/initialize',
      'POST /api/payments/kora/webhook', 'GET /api/payments/kora/verify/:reference',
      'POST /api/payments/billstack/account', 'POST /api/payments/billstack/webhook',
      'POST /api/payments/pocketfi/initialize', 'POST /api/payments/pocketfi/webhook',
      'GET /api/payments/pocketfi/verify/:reference', 'POST /api/support/tickets', 'POST /api/manual-request',
      'GET /api/virtual-numbers/catalog', 'GET /api/virtual-numbers/price',
      'POST /api/virtual-numbers/orders', 'GET /api/virtual-numbers/orders',
      'GET /api/virtual-numbers/orders/:id', 'POST /api/virtual-numbers/orders/:id/cancel',
      'POST /api/zpay/merchants/register', 'GET /api/zpay/me', 'PATCH /api/zpay/me',
      'POST /api/zpay/invoices', 'GET /api/zpay/invoices', 'GET /api/zpay/invoices/:id',
      'POST /api/zpay/invoices/:id/cancel', 'POST /api/zpay/invoices/:id/simulate-paid (test)',
      'GET /api/zpay/balance', 'POST /api/zpay/payouts', 'GET /api/zpay/payouts',
      'POST /api/zpay/keys/rotate', 'POST /api/zpay/webhook-secret/rotate',
      'POST /api/zpay/webhooks/test', 'GET /api/zpay/webhooks/deliveries',
      'POST /api/zpay/webhooks/deliveries/:id/redeliver',
      'GET /api/support/tickets/:id?email=',
      'GET /api/admin/support/tickets', 'PATCH /api/admin/support/tickets/:id'] });
  }
  if (m === 'GET' && p === '/api/health') {
    return json(ctx, req, 200, { ok: true, service: 'zorva-worker',
      db: { configured: Boolean(ctx.db) },
      supplier: { configured: Boolean(ctx.c.supplierApiKey) },
      paystack: { configured: Boolean(ctx.c.paystackSecret) },
      kora: { configured: Boolean(ctx.c.koraSecret) },
      billstack: { configured: billstackConfigured(ctx),
        publicKeySet: Boolean(ctx.c.billstackPublicKey),
        feeNgn: ctx.c.billstackFeeKobo / 100, minCredits: 100 },
      pocketfi: { configured: pocketfiConfigured(ctx) },
      google: { configured: Boolean(ctx.c.googleClientId && ctx.c.googleClientSecret) },
      crypto: { configured: Object.values(ctx.c.chains).some((c) => c.address),
        networks: Object.values(ctx.c.chains).filter((c) => c.address)
          .map((c) => ({ network: c.key, label: c.label, contract: c.contract })) },
      support: { categories: Object.keys(CATEGORIES) },
      virtualNumbers: { configured: vnConfigured(ctx),
        grizzly: Boolean(ctx.c.grizzlyApiKey), fivesim: fivesimConfigured(ctx) },
      zpay: { configured: true, feeBps: 100, feeMinUsdt: '0.100', payoutMinUsd: 5, settlement: 'manual-beta', testMode: true, networks: ['bep20','polygon','solana'],
        minUsd: 1, maxUsd: 10000, payoutTiming: 'within 24h on business days (manual beta)', creditsPerUsd: ctx.c.usdNgnRate },
      supplierBalances: { alertsEnabled: ctx.c.balAlertsEnabled } });
  }
  needDb(ctx);
  await rateLimit(ctx, req, 'global', 600);
  if (m === 'POST' && p === '/api/auth/register') return handleRegister(ctx, req);
  if (m === 'POST' && p === '/api/auth/login') return handleLogin(ctx, req);
  if (m === 'GET' && p === '/api/auth/google/start') return handleGoogleStart(ctx, req);
  if (m === 'GET' && p === '/api/auth/google/callback') return handleGoogleCallback(ctx, req, url);
  if (m === 'POST' && p === '/api/auth/logout') {
    const auth = req.headers.get('authorization') || '';
    if (auth.startsWith('Bearer ')) {
      await ctx.db.prepare('DELETE FROM sessions WHERE token_hash=?')
        .bind(await sha256Hex(auth.slice(7).trim())).run();
    }
    return json(ctx, req, 200, { ok: true });
  }
  if (m === 'GET' && p === '/api/auth/me') {
    const user = await requireUser(ctx, req);
    return json(ctx, req, 200, { customerId: user.customerId, email: user.email });
  }
  if (m === 'GET' && p === '/api/services') {
    const all = await getServices(ctx);
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const category = (url.searchParams.get('category') || '').trim().toLowerCase();
    const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit'), 10) || 60));
    const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset'), 10) || 0);
    let list = all.filter((s) => s.max > 0);
    if (category) list = list.filter((s) => s.category.toLowerCase().includes(category) || s.name.toLowerCase().includes(category));
    if (q) { const terms = q.split(/\s+/); list = list.filter((s) => { const h = (s.name + ' ' + s.category).toLowerCase(); return terms.every((t) => h.includes(t)); }); }
    if (!q && !category) {
      const rank = (s) => { const h = (s.name + ' ' + s.category).toLowerCase();
        const keys = ['instagram followers','instagram likes','youtube views','tiktok views','twitter views','x views','telegram members','facebook followers'];
        const i = keys.findIndex((k) => h.includes(k)); return i < 0 ? 99 : i; };
      list = [...list].sort((a, b) => rank(a) - rank(b) || a.rateNgn - b.rateNgn);
    }
    return json(ctx, req, 200, { services: list.slice(offset, offset + limit), total: list.length,
      limit, offset, currency: 'NGN', fetchedAt: nowIso() });
  }
  if (m === 'GET' && p === '/api/balance') {
    await requireAdmin(ctx, req);
    return json(ctx, req, 200, await supplierCall(ctx, 'balance'));
  }
  if (m === 'GET' && p === '/api/admin/overview') return handleAdminOverview(ctx, req);
  if (m === 'GET' && p === '/api/admin/supplier-balances') {
    await requireAdmin(ctx, req);
    return json(ctx, req, 200, await pollSupplierBalances(ctx, true));
  }
  if (m === 'POST' && p === '/api/orders') return handleCreateOrder(ctx, req);
  if (m === 'GET' && p === '/api/orders') return handleListOrders(ctx, req, url);
  if (m === 'POST' && p === '/api/wallet/fund/card') return handleFundCard(ctx, req);
  if (m === 'POST' && p === '/api/wallet/fund/virtual-account') return handleFundVirtualAccount(ctx, req);
  if (m === 'POST' && p === '/api/paystack/webhook') return handlePaystackWebhook(ctx, req);
  if (m === 'POST' && p === '/api/payments/kora/initialize') return handleKoraInitialize(ctx, req);
  if (m === 'POST' && p === '/api/payments/kora/webhook') return handleKoraWebhook(ctx, req);
  let match = p.match(/^\/api\/payments\/kora\/verify\/([^/]+)$/);
  if (match && m === 'GET') return handleKoraVerify(ctx, req, decodeURIComponent(match[1]));
  if (m === 'POST' && p === '/api/payments/billstack/account') return handleBillstackAccount(ctx, req);
  if (m === 'POST' && p === '/api/payments/billstack/webhook') return handleBillstackWebhook(ctx, req);
  if (m === 'POST' && p === '/api/payments/billstack/check') return handleBillstackCheck(ctx, req);
  if (m === 'POST' && p === '/api/payments/pocketfi/initialize') return handlePocketfiInitialize(ctx, req);
  if (m === 'POST' && p === '/api/payments/pocketfi/webhook') return handlePocketfiWebhook(ctx, req);
  match = p.match(/^\/api\/payments\/pocketfi\/verify\/(.+)$/);
  if (match && m === 'GET') return handlePocketfiVerify(ctx, req, decodeURIComponent(match[1]));
  if (m === 'POST' && p === '/api/wallet/fund/crypto') return handleFundCrypto(ctx, req);
  match = p.match(/^\/api\/wallet\/fund\/crypto\/([^/]+)$/);
  if (match && m === 'GET') {
    const inv = await getInvoiceRow(ctx, decodeURIComponent(match[1]));
    if (!inv) throw err(404, 'Crypto invoice not found.');
    if (!isAdmin(ctx, req)) {
      const user = await sessionUser(ctx, req);
      if (!user || user.customerId !== inv.customer_id) throw err(404, 'Crypto invoice not found.');
    }
    if (inv.status === 'pending' && ctx.now() > inv.expires_at_ms) {
      await ctx.db.prepare("UPDATE crypto_invoices SET status='expired' WHERE id=?").bind(inv.id).run();
      inv.status = 'expired';
    }
    // "I've sent it" check: the page polls this every 15s, so scan the
    // chain on demand instead of making the customer wait for the
    // 1-minute cron. Late payments (expired, <24h) still match here.
    if (inv.status !== 'paid') {
      try {
        const chain = ctx.c.chains[inv.chain];
        if (chain && chain.address) {
          if (chain.type === 'solana') await pollSolana(ctx, chain);
          else await pollEvm(ctx, chain);
          const fresh = await getInvoiceRow(ctx, inv.id);
          if (fresh) return json(ctx, req, 200, publicInvoice(ctx, fresh));
        }
      } catch { /* cron remains the fallback */ }
    }
    return json(ctx, req, 200, publicInvoice(ctx, inv));
  }
  if (m === 'POST' && p === '/api/support/tickets') return handleCreateTicket(ctx, req);
  if (m === 'POST' && p === '/api/manual-request') return handleManualRequest(ctx, req);
  if (m === 'POST' && p === '/api/zpay/merchants/register') return handleZpayRegister(ctx, req);
  if (m === 'GET' && p === '/api/admin/zpay/merchants') {
    await requireAdmin(ctx, req);
    const rows = (await ctx.db.prepare(
      'SELECT * FROM zpay_merchants ORDER BY created_at DESC LIMIT 100').all()).results || [];
    return json(ctx, req, 200, { merchants: rows.map(merchantOut) });
  }
  match = p.match(/^\/api\/admin\/zpay\/merchants\/([^/]+)\/approve$/);
  if (match && m === 'POST') return handleZpayApprove(ctx, req, decodeURIComponent(match[1]));
  match = p.match(/^\/api\/admin\/zpay\/merchants\/([^/]+)\/(reject|suspend|reactivate|rotate-key)$/);
  if (match && m === 'POST') return handleAdminZpayMerchantAction(ctx, req, decodeURIComponent(match[1]), match[2]);
  if (m === 'GET' && p === '/api/admin/zpay/payouts') {
    await requireAdmin(ctx, req);
    const rows = (await ctx.db.prepare(
      `SELECT p.*, m.business_name, m.email FROM zpay_payouts p
       JOIN zpay_merchants m ON m.id=p.merchant_id
       ORDER BY (p.status='requested') DESC, p.created_at DESC LIMIT 100`).all()).results || [];
    return json(ctx, req, 200, { payouts: rows.map((r) => ({ ...payoutOut(r),
      businessName: r.business_name, email: r.email })) });
  }
  match = p.match(/^\/api\/admin\/zpay\/payouts\/([^/]+)\/(paid|reject)$/);
  if (match && m === 'POST') return handleAdminZpayPayoutAction(ctx, req, decodeURIComponent(match[1]), match[2]);
  if (m === 'GET' && p === '/api/zpay/me') {
    const merchant = await requireMerchant(ctx, req);
    return json(ctx, req, 200, merchantOut(merchant));
  }
  if (m === 'PATCH' && p === '/api/zpay/me') return handleZpayUpdateProfile(ctx, req);
  if (m === 'POST' && p === '/api/zpay/keys/rotate') return handleZpayRotateKey(ctx, req);
  if (m === 'POST' && p === '/api/zpay/webhook-secret/rotate') return handleZpayRotateWebhookSecret(ctx, req);
  if (m === 'POST' && p === '/api/zpay/webhooks/test') return handleZpayWebhookTest(ctx, req);
  if (m === 'GET' && p === '/api/zpay/webhooks/deliveries') {
    const merchant = await requireMerchant(ctx, req);
    const rows = (await ctx.db.prepare(
      `SELECT id,invoice_id,event,status,attempts,last_error,created_at,delivered_at
       FROM zpay_webhook_deliveries WHERE merchant_id=? ORDER BY created_at DESC LIMIT 50`)
      .bind(merchant.id).all()).results || [];
    return json(ctx, req, 200, { deliveries: rows });
  }
  match = p.match(/^\/api\/zpay\/webhooks\/deliveries\/([^/]+)\/redeliver$/);
  if (match && m === 'POST') {
    const merchant = await requireMerchant(ctx, req);
    const upd = await ctx.db.prepare(
      `UPDATE zpay_webhook_deliveries SET status='pending', attempts=0, next_attempt_ms=?
       WHERE id=? AND merchant_id=? AND status!='delivered'`)
      .bind(ctx.now(), decodeURIComponent(match[1]), merchant.id).run();
    if (!upd.meta || upd.meta.changes === 0) throw err(404, 'Delivery not found or already delivered.');
    const r = await deliverZpayWebhooks(ctx);
    return json(ctx, req, 200, { ok: true, ...r });
  }
  if (m === 'POST' && p === '/api/zpay/payouts') return handleZpayPayoutCreate(ctx, req);
  if (m === 'GET' && p === '/api/zpay/payouts') {
    const merchant = await requireMerchant(ctx, req);
    const rows = (await ctx.db.prepare(
      'SELECT * FROM zpay_payouts WHERE merchant_id=? ORDER BY created_at DESC LIMIT 50')
      .bind(merchant.id).all()).results || [];
    return json(ctx, req, 200, { payouts: rows.map(payoutOut) });
  }
  if (m === 'POST' && p === '/api/zpay/invoices') return handleZpayCreateInvoice(ctx, req);
  if (m === 'GET' && p === '/api/zpay/invoices') {
    const merchant = await requireMerchant(ctx, req);
    const rows = (await ctx.db.prepare(
      'SELECT * FROM crypto_invoices WHERE merchant_id=? ORDER BY created_at_ms DESC LIMIT 50')
      .bind(merchant.id).all()).results || [];
    return json(ctx, req, 200, { invoices: rows.map((r) => zpayInvoiceOut(ctx, r)) });
  }
  if (m === 'GET' && p === '/api/zpay/balance') {
    const merchant = await requireMerchant(ctx, req);
    const bal = await zpayBalance(ctx, merchant.id);
    const { availableMilli, ...out } = bal;
    return json(ctx, req, 200, out);
  }
  match = p.match(/^\/api\/zpay\/invoices\/([^/]+)\/simulate-paid$/);
  if (match && m === 'POST') return handleZpaySimulatePaid(ctx, req, decodeURIComponent(match[1]));
  match = p.match(/^\/api\/zpay\/invoices\/([^/]+)\/cancel$/);
  if (match && m === 'POST') {
    const merchant = await requireMerchant(ctx, req);
    const inv = await getInvoiceRow(ctx, decodeURIComponent(match[1]));
    if (!inv || inv.merchant_id !== merchant.id) throw err(404, 'Invoice not found.');
    if (!['pending', 'test_pending'].includes(inv.status)) {
      throw bad(`Invoice is ${inv.status}; only a pending invoice can be cancelled.`);
    }
    await ctx.db.prepare("UPDATE crypto_invoices SET status='cancelled' WHERE id=?").bind(inv.id).run();
    return json(ctx, req, 200, zpayInvoiceOut(ctx, await getInvoiceRow(ctx, inv.id)));
  }
  match = p.match(/^\/api\/zpay\/invoices\/([^/]+)$/);
  if (match && m === 'GET') {
    const merchant = await requireMerchant(ctx, req);
    const inv = await getInvoiceRow(ctx, decodeURIComponent(match[1]));
    if (!inv || inv.merchant_id !== merchant.id) throw err(404, 'Invoice not found.');
    return json(ctx, req, 200, zpayInvoiceOut(ctx, inv));
  }
  if (m === 'GET' && p === '/api/virtual-numbers/catalog') return handleVnCatalog(ctx, req);
  if (m === 'GET' && p === '/api/virtual-numbers/price') return handleVnPrice(ctx, req, url);
  if (m === 'POST' && p === '/api/virtual-numbers/orders') return handleVnBuy(ctx, req);
  if (m === 'GET' && p === '/api/virtual-numbers/orders') return handleVnList(ctx, req);
  match = p.match(/^\/api\/virtual-numbers\/orders\/([^/]+)(\/cancel)?$/);
  if (match && m === 'GET' && !match[2]) return handleVnGet(ctx, req, decodeURIComponent(match[1]));
  if (match && m === 'POST' && match[2]) return handleVnCancel(ctx, req, decodeURIComponent(match[1]));
  match = p.match(/^\/api\/support\/tickets\/([^/]+)$/);
  if (match && m === 'GET') {
    await rateLimit(ctx, req, 'ticket-read', 60);
    const row = await ctx.db.prepare('SELECT * FROM support_tickets WHERE id=?')
      .bind(decodeURIComponent(match[1])).first();
    const email = url.searchParams.get('email') || '';
    if (!row || row.email !== normEmail(email)) throw err(404, 'Ticket not found for that id + email.');
    return json(ctx, req, 200, ticketOut(row));
  }
  if (m === 'GET' && p === '/api/admin/support/tickets') {
    await requireAdmin(ctx, req);
    const status = url.searchParams.get('status'), category = url.searchParams.get('category');
    if (status && !TICKET_STATUSES.includes(status)) throw bad(`Unknown status. Use: ${TICKET_STATUSES.join(', ')}.`);
    const cat = category ? normalizeCategory(category) : null;
    if (category && !cat) throw bad('Unknown category.');
    const lim = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get('limit'), 10) || 50));
    const off = Math.max(0, Number.parseInt(url.searchParams.get('offset'), 10) || 0);
    const where = [], binds = [];
    if (status) { where.push('status=?'); binds.push(status); }
    if (cat) { where.push('category=?'); binds.push(cat); }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const total = (await ctx.db.prepare(`SELECT COUNT(*) AS n FROM support_tickets ${clause}`)
      .bind(...binds).first()).n;
    const rows = (await ctx.db.prepare(
      `SELECT * FROM support_tickets ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .bind(...binds, lim, off).all()).results || [];
    return json(ctx, req, 200, { total, tickets: rows.map(ticketOut) });
  }
  match = p.match(/^\/api\/admin\/support\/tickets\/([^/]+)$/);
  if (match && (m === 'GET' || m === 'PATCH')) {
    await requireAdmin(ctx, req);
    const id = decodeURIComponent(match[1]);
    const row = await ctx.db.prepare('SELECT * FROM support_tickets WHERE id=?').bind(id).first();
    if (!row) throw err(404, `Ticket ${id} not found.`);
    if (m === 'GET') return json(ctx, req, 200, ticketOut(row));
    const body = await readJson(req);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (message.length > 4000) throw bad('message is too long (max 4000 chars).');
    let status = body.status;
    if (status !== undefined && !TICKET_STATUSES.includes(status)) throw bad(`Unknown status. Use: ${TICKET_STATUSES.join(', ')}.`);
    if (status === undefined && message) status = 'answered';
    if (body.priority !== undefined && !['low', 'medium', 'high', 'urgent'].includes(body.priority)) throw bad('Unknown priority.');
    if (!message && status === undefined && body.priority === undefined) throw bad('Provide message, status and/or priority.');
    const messages = JSON.parse(row.messages_json);
    const t = nowIso();
    if (message) messages.push({ from: 'support', body: message, at: t });
    await ctx.db.prepare(`UPDATE support_tickets SET messages_json=?, status=?, priority=?,
      first_response_at=COALESCE(first_response_at,?), resolved_at=?, updated_at=? WHERE id=?`)
      .bind(JSON.stringify(messages), status || row.status, body.priority || row.priority,
        message ? t : null,
        (status === 'resolved' || status === 'closed') ? t : (status ? null : row.resolved_at),
        t, id).run();
    const fresh = await ctx.db.prepare('SELECT * FROM support_tickets WHERE id=?').bind(id).first();
    return json(ctx, req, 200, ticketOut(fresh));
  }
  if (m === 'GET' && p === '/api/wallet/me') {
    const user = await requireUser(ctx, req);
    await ensureWallet(ctx, user.customerId, user.email, user.id);
    return json(ctx, req, 200, await publicWallet(ctx, user.customerId));
  }
  match = p.match(/^\/api\/wallet\/([^/]+)$/);
  if (match && m === 'GET') {
    await rateLimit(ctx, req, 'wallet-read', 120);
    const id = decodeURIComponent(match[1]);
    if (!validCustomerId(id)) throw bad('customerId format is invalid.');
    if (!isAdmin(ctx, req)) {
      const user = await sessionUser(ctx, req);
      if (!user || user.customerId !== id) throw err(404, 'Wallet not found.');
    }
    return json(ctx, req, 200, await publicWallet(ctx, id));
  }
  match = p.match(/^\/api\/orders\/([^/]+)(?:\/(cancel|refill))?$/);
  if (match) {
    const id = decodeURIComponent(match[1]);
    if (m === 'GET' && !match[2]) return handleOrderAction(ctx, req, id, null);
    if (m === 'POST' && match[2]) return handleOrderAction(ctx, req, id, match[2]);
  }
  throw err(404, 'No such endpoint.');
}

export function createHandler(env, deps) {
  const ctx = makeCtx(env, deps);
  return {
    async fetch(req) {
      try { return await route(ctx, req); }
      catch (e) {
        const status = e && Number.isInteger(e.status) ? e.status : 500;
        console.error(`[zorva-worker] ${req.method} ${new URL(req.url).pathname} -> ${status} ${e.message}`);
        return json(ctx, req, status, { error: status >= 500 && !e.status ? 'Internal server error' : e.message, ...(e.code ? { code: e.code } : {}) },
          e.retryAfter ? { 'Retry-After': String(e.retryAfter) } : {});
      }
    },
    async scheduled() {
      const crypto = await pollCrypto(ctx);
      try { await deliverZpayWebhooks(ctx); } catch { /* retry next cron */ }
      let virtualNumbers = null, supplierBalances = null;
      try { virtualNumbers = await pollVirtualNumbers(ctx); }
      catch (e) { virtualNumbers = { error: e.message }; }
      try { supplierBalances = await pollSupplierBalances(ctx); }
      catch (e) { supplierBalances = { error: e.message }; }
      return { ...crypto, virtualNumbers, supplierBalances };
    },
  };
}
export { pollCrypto, pollSupplierBalances, makeCtx, creditWallet, debitWallet, CHAINS };

export default {
  async fetch(req, env, execCtx) { return createHandler(env).fetch(req); },
  async scheduled(event, env, execCtx) {
    const ctx = makeCtx(env);
    execCtx.waitUntil(Promise.all([pollCrypto(ctx).then(async (r) => { await deliverZpayWebhooks(ctx).catch(() => {}); return r; }), pollVirtualNumbers(ctx),
      pollSupplierBalances(ctx).catch((e) => ({ error: e.message }))]).then(
      ([crypto, virtualNumbers, supplierBalances]) => ({ ...crypto, virtualNumbers, supplierBalances })).then(
      (r) => console.log('[zorva-worker] cron poll', JSON.stringify(r)),
      (e) => console.error('[zorva-worker] cron poll failed', e.message)));
  },
};
