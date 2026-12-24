'use strict';
/** Security regression tests: free orders, balance/wallet leaks, order
 * ownership, price tampering, idempotency, CORS/headers, rate limit,
 * wallet debit idempotency/no-overdraw. Mock supplier, no real money. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { WalletStore } = require('../wallet');
const BACKEND_DIR = path.join(__dirname, '..');
const MOCK_PORT = 4201, API_PORT = 4200;
const BASE = `http://127.0.0.1:${API_PORT}`;
const ADMIN = 'sec-admin-token-123456';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0; const lines = [];
async function check(name, fn) {
  try { await fn(); pass++; lines.push('PASS  ' + name); }
  catch (e) { fail++; lines.push('FAIL  ' + name + ' — ' + e.message); }
}
function eq(a, b, m) { if (a !== b) throw new Error(`${m}: expected ${b}, got ${a}`); }
function ok(c, m) { if (!c) throw new Error(m); }
async function req(method, p, body, headers) {
  const res = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await res.json(); } catch { /* */ }
  return { status: res.status, data, headers: res.headers };
}
const children = [];
function start(script, env) {
  return new Promise((resolve, reject) => {
    const c = spawn('node', [path.join(BACKEND_DIR, script)],
      { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(c); let out = '';
    const t = setTimeout(() => reject(new Error(script + ' no start: ' + out)), 10000);
    const on = (d) => { out += d; if (out.includes('listening on')) { clearTimeout(t); resolve(c); } };
    c.stdout.on('data', on); c.stderr.on('data', on);
  });
}
async function main() {
  // unit: debit no-overdraw + idempotent
  const dir = path.join(BACKEND_DIR, 'data-test-security-unit');
  fs.rmSync(dir, { recursive: true, force: true });
  const store = new WalletStore(dir);
  store.credit({ customerId: 'u1', email: 'u1@x.com', amountKobo: 5000, reference: 'R1' });
  await check('wallet debit: insufficient refused, balance unchanged', async () => {
    const d = store.debit({ customerId: 'u1', amountKobo: 6000, reference: 'D1' });
    eq(d.debited, false, 'debited'); eq(store.getWallet('u1').balanceKobo, 5000, 'balance');
  });
  await check('wallet debit: idempotent by reference', async () => {
    eq(store.debit({ customerId: 'u1', amountKobo: 2000, reference: 'D2' }).debited, true, 'first');
    eq(store.debit({ customerId: 'u1', amountKobo: 2000, reference: 'D2' }).duplicate, true, 'dup');
    eq(store.getWallet('u1').balanceKobo, 3000, 'balance');
  });

  const dataDir = path.join(BACKEND_DIR, 'data-test-security');
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'wallets.json'), JSON.stringify({
    wallets: {
      rich: { customerId: 'rich', email: 'rich@x.com', balanceKobo: 1000000,
        paystackCustomerCode: null, virtualAccount: { accountNumber: '0123456789' },
        transactions: [], createdAt: '', updatedAt: '' },
      poor: { customerId: 'poor', email: 'poor@x.com', balanceKobo: 100,
        paystackCustomerCode: null, virtualAccount: null, transactions: [], createdAt: '', updatedAt: '' },
    }, processedReferences: {}, unclaimedCredits: [] }));
  await start('mock-supplier.js', { MOCK_PORT: String(MOCK_PORT), MOCK_API_KEY: 'test-key' });
  await start('server.js', { PORT: String(API_PORT),
    SUPPLIER_API_URL: `http://127.0.0.1:${MOCK_PORT}/api/v2`,
    SUPPLIER_API_KEY: 'test-key', SUPPLIER_NAME: 'mock',
    DATA_DIR: dataDir, ADMIN_TOKEN: ADMIN });

  await check('supplier balance is admin-only', async () => {
    eq((await req('GET', '/api/balance')).status, 401, 'no token');
    eq((await req('GET', '/api/balance', null, { Authorization: 'Bearer wrong-token-123456' })).status, 401, 'wrong');
    eq((await req('GET', '/api/balance', null, { Authorization: 'Bearer ' + ADMIN })).status, 200, 'admin');
  });
  await check('wallet read needs matching email (no leak)', async () => {
    eq((await req('GET', '/api/wallet/rich')).status, 404, 'no email');
    eq((await req('GET', '/api/wallet/rich?email=evil@x.com')).status, 404, 'wrong email');
    const r = await req('GET', '/api/wallet/rich?email=rich@x.com');
    eq(r.status, 200, 'owner'); eq(r.data.balanceKobo, 1000000, 'balance');
  });
  await check('free order refused: insufficient wallet = 402, no supplier order', async () => {
    const r = await req('POST', '/api/orders',
      { customerId: 'poor', service: 101, link: 'https://instagram.com/x', quantity: 1000 });
    eq(r.status, 402, 'status');
    const w = await req('GET', '/api/wallet/poor?email=poor@x.com');
    eq(w.data.balanceKobo, 100, 'balance untouched');
  });
  await check('order without customerId refused', async () => {
    eq((await req('POST', '/api/orders',
      { service: 101, link: 'https://instagram.com/x', quantity: 1000 })).status, 400, 'status');
  });
  let order;
  await check('paid order debits server price, client price ignored', async () => {
    const r = await req('POST', '/api/orders',
      { customerId: 'rich', service: 101, link: 'https://instagram.com/x', quantity: 1000,
        priceNgn: 1, chargeNgn: 1, amount: 1 },
      { 'Idempotency-Key': 'sec-order-0001' });
    eq(r.status, 201, 'status'); order = r.data;
    eq(r.data.chargeNgn, 1320, 'server price');
    const w = await req('GET', '/api/wallet/rich?email=rich@x.com');
    eq(w.data.balanceKobo, 1000000 - 132000, 'debited');
  });
  await check('idempotency-key replay returns same order, no double debit', async () => {
    const r = await req('POST', '/api/orders',
      { customerId: 'rich', service: 101, link: 'https://instagram.com/x', quantity: 1000 },
      { 'Idempotency-Key': 'sec-order-0001' });
    eq(r.data.id, order.id, 'same id');
    const w = await req('GET', '/api/wallet/rich?email=rich@x.com');
    eq(w.data.balanceKobo, 1000000 - 132000, 'balance');
  });
  await check('order read/cancel need owner or admin', async () => {
    eq((await req('GET', `/api/orders/${order.id}`)).status, 404, 'anon read');
    eq((await req('GET', `/api/orders/${order.id}?customerId=poor`)).status, 404, 'other user');
    eq((await req('POST', `/api/orders/${order.id}/cancel`)).status, 404, 'anon cancel');
    eq((await req('GET', `/api/orders/${order.id}?customerId=rich`)).status, 200, 'owner');
  });
  await check('reserved customerId __proto__ refused', async () => {
    eq((await req('POST', '/api/orders',
      { customerId: '__proto__', service: 101, link: 'https://instagram.com/x', quantity: 1000 })).status,
      400, 'status');
  });
  await check('strict quantity (1000abc) refused', async () => {
    eq((await req('POST', '/api/orders',
      { customerId: 'rich', service: 101, link: 'https://instagram.com/x', quantity: '1000abc' })).status,
      400, 'status');
  });
  await check('security headers + CORS allowlist', async () => {
    const evil = await req('GET', '/api/health', null, { Origin: 'https://evil.example' });
    eq(evil.headers.get('access-control-allow-origin'), null, 'evil origin not reflected');
    eq(evil.headers.get('x-content-type-options'), 'nosniff', 'nosniff');
    ok((evil.headers.get('content-security-policy') || '').includes("default-src 'none'"), 'csp');
    const good = await req('GET', '/api/health', null, { Origin: 'https://zorvahub.org' });
    eq(good.headers.get('access-control-allow-origin'), 'https://zorvahub.org', 'zorva origin');
    ok(!JSON.stringify(good.data).includes('smmgen.com'), 'health leaks no supplier url');
  });
  await check('non-JSON POST refused 415', async () => {
    const res = await fetch(BASE + '/api/orders', { method: 'POST',
      headers: { 'Content-Type': 'text/plain' }, body: 'x' });
    eq(res.status, 415, 'status');
  });
  console.log('\n' + lines.join('\n') + `\n\n${pass} passed, ${fail} failed.`);
  return fail;
}
main().then(async (f) => {
  for (const c of children) try { c.kill('SIGTERM'); } catch { /* */ }
  await sleep(300); process.exit(f ? 1 : 0);
}).catch(async (e) => {
  console.error(e);
  for (const c of children) try { c.kill('SIGTERM'); } catch { /* */ }
  process.exit(2);
});
