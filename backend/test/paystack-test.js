'use strict';
/**
 * Paystack wallet tests: mock Paystack API + real backend, no real keys/money.
 * Covers: client request shapes (mock fetch), webhook HMAC verify,
 * card fund -> authorization_url, DVA creation, charge.success credit
 * (card + dedicated_nuban), duplicate webhook idempotency, bad signature,
 * unclaimed credit, wallet balance endpoint, Telegram no-op, SMMGen default.
 * Run: node test/paystack-test.js
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PaystackClient, verifyWebhookSignature } = require('../paystack');
const { WalletStore } = require('../wallet');
const { makeNotifier } = require('../notify');

const BACKEND_DIR = path.join(__dirname, '..');
const SECRET = 'sk_test_unit_only_not_real';
const MOCK_PORT = 4101;
const API_PORT = 4100;
const BASE = `http://127.0.0.1:${API_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0; let fail = 0; const lines = [];
async function check(name, fn) {
  try { await fn(); pass++; lines.push(`PASS  ${name}`); }
  catch (e) { fail++; lines.push(`FAIL  ${name} — ${e.message}`); }
}
function eq(a, b, m) { if (a !== b) throw new Error(`${m || 'mismatch'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
function ok(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// ---------- mock Paystack ----------
const txns = new Map(); // reference -> verified txn object
const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.headers.authorization !== `Bearer ${SECRET}`) {
      return send(401, { status: false, message: 'Invalid key' });
    }
    const body = raw ? JSON.parse(raw) : {};
    if (req.method === 'POST' && req.url === '/transaction/initialize') {
      txns.set(body.reference, {
        status: 'success', reference: body.reference, amount: body.amount,
        channel: 'card', currency: 'NGN',
        customer: { email: body.email, customer_code: 'CUS_test123' },
        metadata: body.metadata || {}, authorization: {},
      });
      return send(200, { status: true, data: {
        authorization_url: `https://checkout.paystack.test/${body.reference}`,
        access_code: 'acc_test', reference: body.reference,
      } });
    }
    if (req.method === 'POST' && req.url === '/customer') {
      return send(200, { status: true, data: {
        email: body.email, customer_code: 'CUS_test123', id: 1,
      } });
    }
    if (req.method === 'POST' && req.url === '/dedicated_account') {
      if (body.customer !== 'CUS_test123') return send(400, { status: false, message: 'bad customer' });
      return send(200, { status: true, data: {
        account_number: '0123456789', account_name: 'ZORVA/TEST USER',
        bank: { name: 'Wema Bank', slug: 'wema-bank' },
        customer: { customer_code: body.customer },
      } });
    }
    const vm = req.url.match(/^\/transaction\/verify\/(.+)$/);
    if (req.method === 'GET' && vm) {
      const t = txns.get(decodeURIComponent(vm[1]));
      if (!t) return send(404, { status: false, message: 'Transaction not found' });
      return send(200, { status: true, data: t });
    }
    return send(404, { status: false, message: 'unknown mock route' });
  });
});

async function req(method, p, body, headers) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body === undefined ? undefined
      : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: res.status, data };
}
function signedWebhook(payload) {
  const raw = JSON.stringify(payload);
  const sig = crypto.createHmac('sha512', SECRET).update(raw).digest('hex');
  return req('POST', '/api/paystack/webhook', raw, { 'x-paystack-signature': sig });
}

const children = [];
function startBackend(env) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [path.join(BACKEND_DIR, 'server.js')], {
      env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let out = '';
    const timer = setTimeout(() => reject(new Error(`backend no start: ${out}`)), 10000);
    const on = (d) => {
      out += d.toString();
      if (out.includes('listening on')) { clearTimeout(timer); resolve(child); }
    };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.on('exit', (c) => { clearTimeout(timer); reject(new Error(`backend exited ${c}: ${out}`)); });
  });
}

async function main() {
  // ----- unit: signature -----
  await check('webhook signature: valid passes, tampered fails', async () => {
    const raw = JSON.stringify({ event: 'charge.success', data: { reference: 'R1' } });
    const sig = crypto.createHmac('sha512', SECRET).update(raw).digest('hex');
    eq(verifyWebhookSignature(raw, sig, SECRET), true, 'valid');
    eq(verifyWebhookSignature(raw + ' ', sig, SECRET), false, 'tampered body');
    eq(verifyWebhookSignature(raw, 'deadbeef', SECRET), false, 'bad sig');
    eq(verifyWebhookSignature(raw, '', SECRET), false, 'empty sig');
  });

  // ----- unit: client request shapes via mock fetch -----
  await check('client sends Bearer auth + correct paths/bodies', async () => {
    const calls = [];
    const client = new PaystackClient({
      secretKey: SECRET,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: true, data: { ok: 1 } }) };
      },
    });
    await client.initializeTransaction({ email: 'a@b.com', amountKobo: 50000, reference: 'R1', metadata: { customerId: 'u1' } });
    await client.createCustomer({ email: 'a@b.com', firstName: 'A' });
    await client.createDedicatedVirtualAccount({ customerCode: 'CUS_1', preferredBank: 'wema-bank' });
    await client.verifyTransaction('R 1');
    eq(calls[0].url, 'https://api.paystack.co/transaction/initialize', 'init url');
    eq(calls[0].init.headers.Authorization, `Bearer ${SECRET}`, 'auth header');
    const b0 = JSON.parse(calls[0].init.body);
    eq(b0.amount, 50000, 'amount kobo'); eq(b0.channels[0], 'card', 'card channel');
    eq(calls[1].url, 'https://api.paystack.co/customer', 'customer url');
    eq(calls[2].url, 'https://api.paystack.co/dedicated_account', 'dva url');
    eq(JSON.parse(calls[2].init.body).preferred_bank, 'wema-bank', 'dva bank');
    eq(calls[3].url, 'https://api.paystack.co/transaction/verify/R%201', 'verify url encoded');
  });

  // ----- unit: wallet idempotency + unclaimed -----
  await check('wallet credit idempotent by reference; unclaimed recorded', async () => {
    const dir = path.join(BACKEND_DIR, 'data-test-paystack-unit');
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new WalletStore(dir);
    const r1 = store.credit({ customerId: 'u1', email: 'a@b.com', amountKobo: 10000, reference: 'REF1', channel: 'card' });
    eq(r1.credited, true, 'first credit');
    const r2 = store.credit({ customerId: 'u1', amountKobo: 10000, reference: 'REF1', channel: 'card' });
    eq(r2.duplicate, true, 'duplicate flagged');
    eq(store.getWallet('u1').balanceKobo, 10000, 'balance credited once');
    const r3 = store.credit({ amountKobo: 5000, reference: 'REF2', channel: 'dedicated_nuban' });
    eq(r3.unclaimed, true, 'unclaimed');
    eq(store.load().unclaimedCredits.length, 1, 'unclaimed stored');
  });

  // ----- unit: telegram no-op -----
  await check('telegram notifier no-op when unset', async () => {
    const n = makeNotifier({});
    eq(n.enabled, false, 'disabled');
    eq((await n.notify('hi')).sent, false, 'not sent');
  });

  // ----- integration -----
  const dataDir = path.join(BACKEND_DIR, 'data-test-paystack');
  fs.rmSync(dataDir, { recursive: true, force: true });
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  await startBackend({
    PORT: String(API_PORT),
    DATA_DIR: dataDir,
    PAYSTACK_SECRET_KEY: SECRET,
    PAYSTACK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    SUPPLIER_API_KEY: '', SUPPLIER_NAME: '', SUPPLIER_API_URL: '',
    TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '',
  });

  await check('health: paystack configured, supplier default smmgen, no secret leaked', async () => {
    const r = await req('GET', '/api/health');
    eq(r.status, 200, 'status');
    eq(r.data.paystack.configured, true, 'paystack configured');
    eq(r.data.supplier.configured, false, 'supplier not configured in this test');
    ok(!JSON.stringify(r.data).includes('smmgen.com'), 'supplier url not leaked in health');
    ok(!JSON.stringify(r.data).includes(SECRET), 'secret not in health');
  });

  let cardRef;
  await check('fund/card returns hosted checkout URL + reference', async () => {
    const r = await req('POST', '/api/wallet/fund/card',
      { customerId: 'user1', email: 'user1@example.com', amountNgn: 2000 });
    eq(r.status, 201, 'status');
    ok(r.data.authorizationUrl.includes('checkout.paystack.test'), 'auth url');
    ok(/^ZRV-FUND-/.test(r.data.reference), 'reference format');
    cardRef = r.data.reference;
  });

  await check('fund/card rejects bad amount/email', async () => {
    eq((await req('POST', '/api/wallet/fund/card',
      { customerId: 'user1', email: 'user1@example.com', amountNgn: 10 })).status, 400, 'below min');
    eq((await req('POST', '/api/wallet/fund/card',
      { customerId: 'user1', email: 'nope', amountNgn: 2000 })).status, 400, 'bad email');
  });

  await check('webhook bad signature -> 401, no credit', async () => {
    const raw = JSON.stringify({ event: 'charge.success', data: { reference: cardRef, amount: 200000 } });
    const r = await req('POST', '/api/paystack/webhook', raw, { 'x-paystack-signature': 'bad' });
    eq(r.status, 401, 'status');
    const w = await req('GET', '/api/wallet/user1?email=user1@example.com');
    eq(w.data.balanceKobo, 0, 'balance still 0');
  });

  await check('charge.success webhook credits wallet ₦2,000', async () => {
    const r = await signedWebhook({ event: 'charge.success',
      data: { reference: cardRef, amount: 200000, channel: 'card' } });
    eq(r.status, 200, 'status'); eq(r.data.credited, true, 'credited');
    const w = await req('GET', '/api/wallet/user1?email=user1@example.com');
    eq(w.data.balanceKobo, 200000, 'kobo'); eq(w.data.balanceNgn, 2000, 'ngn');
  });

  await check('duplicate webhook does not double-credit', async () => {
    const r = await signedWebhook({ event: 'charge.success',
      data: { reference: cardRef, amount: 200000, channel: 'card' } });
    eq(r.data.duplicate, true, 'duplicate');
    const w = await req('GET', '/api/wallet/user1?email=user1@example.com');
    eq(w.data.balanceKobo, 200000, 'balance unchanged');
  });

  await check('fund/virtual-account creates DVA, second call returns existing', async () => {
    const r = await req('POST', '/api/wallet/fund/virtual-account',
      { customerId: 'user1', email: 'user1@example.com', firstName: 'Test', lastName: 'User' });
    eq(r.status, 201, 'status');
    eq(r.data.virtualAccount.accountNumber, '0123456789', 'account number');
    eq(r.data.virtualAccount.bankName, 'Wema Bank', 'bank');
    const again = await req('POST', '/api/wallet/fund/virtual-account',
      { customerId: 'user1', email: 'user1@example.com' });
    eq(again.data.existing, true, 'existing returned');
  });

  await check('DVA transfer (dedicated_nuban charge) credits by account number', async () => {
    txns.set('DVA-REF-1', {
      status: 'success', reference: 'DVA-REF-1', amount: 500000,
      channel: 'dedicated_nuban', currency: 'NGN',
      customer: { email: 'other@example.com', customer_code: 'CUS_unknown' },
      metadata: {}, authorization: { receiver_account_number: '0123456789' },
    });
    const r = await signedWebhook({ event: 'charge.success',
      data: { reference: 'DVA-REF-1', amount: 500000, channel: 'dedicated_nuban' } });
    eq(r.data.credited, true, 'credited');
    const w = await req('GET', '/api/wallet/user1?email=user1@example.com');
    eq(w.data.balanceNgn, 7000, 'balance 2000+5000');
    eq(w.data.transactions.length, 2, 'two ledger entries');
  });

  await check('dedicatedaccount.assign.success stores mapping, no credit', async () => {
    const r = await signedWebhook({ event: 'dedicatedaccount.assign.success',
      data: { account_number: '0123456789', account_name: 'ZORVA/TEST USER',
        bank: { name: 'Wema Bank', slug: 'wema-bank' },
        customer: { email: 'user1@example.com', customer_code: 'CUS_test123' } } });
    eq(r.status, 200, 'status');
    const w = await req('GET', '/api/wallet/user1?email=user1@example.com');
    eq(w.data.balanceNgn, 7000, 'balance unchanged');
  });

  await check('unknown wallet returns zero balance', async () => {
    const w = await req('GET', '/api/wallet/nobody');
    eq(w.status, 200, 'status'); eq(w.data.balanceKobo, 0, 'zero'); eq(w.data.exists, false, 'exists false');
  });

  await check('wallets.json persisted, no secret in file', async () => {
    const raw = fs.readFileSync(path.join(dataDir, 'wallets.json'), 'utf8');
    ok(!raw.includes(SECRET), 'no secret persisted');
    const d = JSON.parse(raw);
    eq(d.wallets.user1.balanceKobo, 700000, 'persisted balance');
    ok(d.processedReferences[cardRef], 'reference recorded');
  });

  console.log(`\n${lines.join('\n')}\n\n${pass} passed, ${fail} failed.`);
  return fail;
}

main()
  .then(async (f) => {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    mock.close();
    await sleep(300);
    process.exit(f ? 1 : 0);
  })
  .catch(async (err) => {
    console.error('Test runner crashed:', err);
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    mock.close();
    await sleep(300);
    process.exit(2);
  });
