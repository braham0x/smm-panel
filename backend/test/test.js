'use strict';
/**
 * End-to-end test for the SMM panel backend, against the mock supplier.
 * No real supplier, no real money, no real orders.
 *
 * It spawns:
 *   - mock-supplier.js on port 4001 (MOCK_API_KEY=test-key, $25.00 balance)
 *   - server.js on port 4000 pointed at the mock
 *   - a second backend on 4002 pointed at a dead supplier (down behaviour)
 *   - a third backend on 4003 with NO api key (not-configured behaviour)
 *   - a fourth backend on 4004 with a WRONG api key (auth failure behaviour)
 *
 * Run:  node test/test.js        (from ~/workspace/smm-panel/backend)
 * Exit code 0 = all checks passed.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const BACKEND_DIR = path.join(__dirname, '..');
const MOCK_PORT = 4001;
const API_PORT = 4000;
const DOWN_PORT = 4002;
const NOKEY_PORT = 4003;
const BADKEY_PORT = 4004;
const BASE = `http://127.0.0.1:${API_PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ADMIN = 'test-admin-token-123456';
async function req(base, method, p, body, headers) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await res.text();
  try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: res.status, data };
}

let pass = 0;
let fail = 0;
const lines = [];
async function check(name, fn) {
  try {
    await fn();
    pass++;
    lines.push(`PASS  ${name}`);
  } catch (e) {
    fail++;
    lines.push(`FAIL  ${name} — ${e.message}`);
  }
}
function eq(a, b, msg) {
  if (a !== b) throw new Error(`${msg || 'mismatch'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function approx(a, b, tol, msg) {
  if (Math.abs(a - b) > tol) throw new Error(`${msg || 'mismatch'}: expected ~${b}, got ${a}`);
}

const children = [];
function start(name, script, env, port) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [path.join(BACKEND_DIR, script)], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let out = '';
    const timer = setTimeout(() => reject(new Error(`${name} did not start in 10s. Output: ${out}`)), 10000);
    const onData = (d) => {
      out += d.toString();
      if (out.includes('listening on')) {
        clearTimeout(timer);
        child.stdout.off('data', onData);
        child.stderr.off('data', onData);
        resolve(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${name} exited early with code ${code}. Output: ${out}`));
    });
  });
}

async function main() {
  // Clean test data dirs so each run starts fresh.
  for (const dir of ['data-test', 'data-test-down', 'data-test-nokey', 'data-test-badkey']) {
    fs.rmSync(path.join(BACKEND_DIR, dir), { recursive: true, force: true });
  }

  // Seed a funded wallet: orders now debit the wallet (no free orders).
  fs.mkdirSync(path.join(BACKEND_DIR, 'data-test'), { recursive: true });
  fs.writeFileSync(path.join(BACKEND_DIR, 'data-test', 'wallets.json'), JSON.stringify({
    wallets: { testuser: { customerId: 'testuser', email: 'test@example.com',
      balanceKobo: 10000000, paystackCustomerCode: null, virtualAccount: null,
      transactions: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } },
    processedReferences: {}, unclaimedCredits: [],
  }, null, 2));
  console.log('Starting mock supplier + backends...');
  await start('mock', 'mock-supplier.js', { MOCK_PORT: String(MOCK_PORT), MOCK_API_KEY: 'test-key' }, MOCK_PORT);
  const mockBase = `http://127.0.0.1:${MOCK_PORT}`;
  await start('backend', 'server.js', {
    PORT: String(API_PORT),
    SUPPLIER_API_URL: `${mockBase}/api/v2`,
    SUPPLIER_API_KEY: 'test-key',
    SUPPLIER_NAME: 'mock',
    DATA_DIR: path.join(BACKEND_DIR, 'data-test'),
    ADMIN_TOKEN: ADMIN,
  }, API_PORT);
  await start('backend-down', 'server.js', {
    PORT: String(DOWN_PORT),
    SUPPLIER_API_URL: 'http://127.0.0.1:4999/api/v2',
    SUPPLIER_API_KEY: 'test-key',
    SUPPLIER_NAME: 'mock',
    DATA_DIR: path.join(BACKEND_DIR, 'data-test-down'),
  }, DOWN_PORT);
  await start('backend-nokey', 'server.js', {
    PORT: String(NOKEY_PORT),
    SUPPLIER_API_URL: `${mockBase}/api/v2`,
    SUPPLIER_NAME: 'mock',
    DATA_DIR: path.join(BACKEND_DIR, 'data-test-nokey'),
  }, NOKEY_PORT);
  await start('backend-badkey', 'server.js', {
    PORT: String(BADKEY_PORT),
    SUPPLIER_API_URL: `${mockBase}/api/v2`,
    SUPPLIER_API_KEY: 'wrong-key',
    SUPPLIER_NAME: 'mock',
    DATA_DIR: path.join(BACKEND_DIR, 'data-test-badkey'),
  }, BADKEY_PORT);

  let orderA = null;
  let orderB = null;
  let orderC = null;
  const t0 = Date.now();

  await check('health reports ok + supplier configured', async () => {
    const r = await req(BASE, 'GET', '/api/health');
    eq(r.status, 200, 'status');
    eq(r.data.ok, true, 'ok');
    eq(r.data.supplier.configured, true, 'configured');
  });

  await check('balance returns mock $25.00 before any order', async () => {
    const r = await req(BASE, 'GET', '/api/balance', null, { Authorization: 'Bearer ' + ADMIN });
    eq(r.status, 200, 'status');
    eq(r.data.balance, '25.000', 'balance');
    eq(r.data.currency, 'USD', 'currency');
  });

  await check('services sync returns catalogue with Naira markup', async () => {
    const r = await req(BASE, 'GET', '/api/services');
    eq(r.status, 200, 'status');
    ok(Array.isArray(r.data.services), 'services is an array');
    ok(r.data.services.length >= 10, `expected >=10 services, got ${r.data.services.length}`);
    const ig = r.data.services.find((s) => s.service === 101);
    ok(ig, 'service 101 present');
    eq(ig.rateUsd, 0.438, 'rateUsd 101');
    // 0.438 USD x 2.0 markup x 1500 NGN = 1314 -> rounded up to 1320
    eq(ig.rateNgn, 1320, 'rateNgn 101');
    eq(ig.min, 100, 'min 101');
    eq(ig.max, 50000, 'max 101');
  });

  await check('place valid order (IG followers, 1000)', async () => {
    const r = await req(BASE, 'POST', '/api/orders', {
      customerId: 'testuser', service: 101, link: 'https://instagram.com/testuser', quantity: 1000,
    });
    eq(r.status, 201, 'status');
    ok(/^ZRV-[A-F0-9]{12}$/.test(r.data.id), `order id format: ${r.data.id}`);
    ok(Number.isInteger(r.data.supplierOrderId), 'supplierOrderId present');
    eq(r.data.chargeUsd, 0.438, 'chargeUsd');
    eq(r.data.chargeNgn, 1320, 'chargeNgn');
    eq(r.data.status, 'Pending', 'status');
    orderA = r.data;
  });

  await check('place valid order (Telegram members, 500)', async () => {
    const r = await req(BASE, 'POST', '/api/orders', {
      customerId: 'testuser', service: 111, link: 'https://t.me/testchannel', quantity: 500,
    });
    eq(r.status, 201, 'status');
    eq(r.data.chargeUsd, 0.27, 'chargeUsd (0.54 x 500/1000)');
    orderB = r.data;
  });

  await check('reject unknown service id', async () => {
    const r = await req(BASE, 'POST', '/api/orders', {
      customerId: 'testuser', service: 99999, link: 'https://instagram.com/x', quantity: 1000,
    });
    eq(r.status, 400, 'status');
    ok(/Unknown service/.test(r.data.error || ''), `error message: ${r.data.error}`);
  });

  await check('reject quantity below min', async () => {
    const r = await req(BASE, 'POST', '/api/orders', {
      customerId: 'testuser', service: 101, link: 'https://instagram.com/x', quantity: 50,
    });
    eq(r.status, 400, 'status');
    ok(/between 100 and 50000/.test(r.data.error || ''), `error: ${r.data.error}`);
  });

  await check('reject quantity above max', async () => {
    const r = await req(BASE, 'POST', '/api/orders', {
      customerId: 'testuser', service: 101, link: 'https://instagram.com/x', quantity: 999999,
    });
    eq(r.status, 400, 'status');
  });

  await check('reject missing link', async () => {
    const r = await req(BASE, 'POST', '/api/orders', { customerId: 'testuser', service: 101, quantity: 1000 });
    eq(r.status, 400, 'status');
  });

  await check('reject malformed link', async () => {
    const r = await req(BASE, 'POST', '/api/orders', {
      customerId: 'testuser', service: 101, link: 'not a link', quantity: 1000,
    });
    eq(r.status, 400, 'status');
  });

  await check('unknown order id returns 404', async () => {
    const r = await req(BASE, 'GET', '/api/orders/SMM-XXXXXX');
    eq(r.status, 404, 'status');
  });

  // Wait until the mock has completed order A (>10s after creation).
  const waitMs = Math.max(0, 11500 - (Date.now() - t0));
  console.log(`Waiting ${(waitMs / 1000).toFixed(1)}s for mock delivery to complete...`);
  await sleep(waitMs);

  await check('live status progresses to Completed', async () => {
    const r = await req(BASE, 'GET', `/api/orders/${orderA.id}?customerId=testuser`);
    eq(r.status, 200, 'status');
    eq(r.data.status, 'Completed', 'status field');
    eq(r.data.remains, 0, 'remains');
    eq(r.data.supplierOrderId, orderA.supplierOrderId, 'supplier order id still mapped');
  });

  await check('refill works on completed refillable order (Telegram)', async () => {
    const r = await req(BASE, 'POST', `/api/orders/${orderB.id}/refill?customerId=testuser`);
    eq(r.status, 200, 'status');
    ok(Number.isInteger(r.data.refillOrderId), `refillOrderId: ${r.data.refillOrderId}`);
  });

  await check('refill rejected on non-refillable service (IG followers)', async () => {
    const r = await req(BASE, 'POST', `/api/orders/${orderA.id}/refill?customerId=testuser`);
    eq(r.status, 502, 'status');
    ok(/Refill not available/.test(r.data.error || ''), `error: ${r.data.error}`);
  });

  await check('cancel works on a fresh cancellable order', async () => {
    const placed = await req(BASE, 'POST', '/api/orders', {
      customerId: 'testuser', service: 102, link: 'https://instagram.com/p/xyz', quantity: 1000,
    });
    eq(placed.status, 201, 'place status');
    orderC = placed.data;
    const r = await req(BASE, 'POST', `/api/orders/${orderC.id}/cancel?customerId=testuser`);
    eq(r.status, 200, 'cancel status');
    eq(r.data.status, 'Canceled', 'status field');
    const again = await req(BASE, 'GET', `/api/orders/${orderC.id}?customerId=testuser`);
    eq(again.data.status, 'Canceled', 'status persists as Canceled');
  });

  await check('cancel rejected on completed order', async () => {
    const r = await req(BASE, 'POST', `/api/orders/${orderA.id}/cancel?customerId=testuser`);
    eq(r.status, 502, 'status');
    ok(/Cancel not available/.test(r.data.error || ''), `error: ${r.data.error}`);
  });

  await check('orders.json stores our id -> supplier id mapping', async () => {
    const stored = JSON.parse(fs.readFileSync(path.join(BACKEND_DIR, 'data-test', 'orders.json'), 'utf8'));
    ok(stored.length >= 3, `expected >=3 stored orders, got ${stored.length}`);
    const a = stored.find((o) => o.id === orderA.id);
    ok(a, 'order A stored');
    eq(a.supplierOrderId, orderA.supplierOrderId, 'supplier id mapping');
    eq(a.service, 101, 'service stored');
    eq(a.link, 'https://instagram.com/testuser', 'link stored');
  });

  await check('balance reflects orders minus cancel refund', async () => {
    // 25.00 - 0.438 (A) - 0.27 (B) - 0.098 (C) + 0.098 (C refunded) = 24.292
    const r = await req(BASE, 'GET', '/api/balance', null, { Authorization: 'Bearer ' + ADMIN });
    eq(r.status, 200, 'status');
    approx(Number.parseFloat(r.data.balance), 24.292, 0.001, 'balance');
  });

  await check('supplier down: services fails clearly (502), no fake success', async () => {
    const down = `http://127.0.0.1:${DOWN_PORT}`;
    const r = await req(down, 'GET', '/api/services');
    eq(r.status, 502, 'status');
    ok(/Could not reach supplier/.test(r.data.error || ''), `error: ${r.data.error}`);
    const o = await req(down, 'POST', '/api/orders', {
      customerId: 'testuser', service: 101, link: 'https://instagram.com/x', quantity: 1000,
    });
    eq(o.status, 502, 'order status');
  });

  await check('no API key: endpoints fail clearly (503)', async () => {
    const nk = `http://127.0.0.1:${NOKEY_PORT}`;
    const s = await req(nk, 'GET', '/api/services');
    eq(s.status, 503, 'services status');
    ok(/not configured/.test(s.data.error || ''), `error: ${s.data.error}`);
    const o = await req(nk, 'POST', '/api/orders', {
      service: 101, link: 'https://instagram.com/x', quantity: 1000,
    });
    eq(o.status, 503, 'order status');
    const b = await req(nk, 'GET', '/api/balance');
    eq(b.status, 503, 'balance status');
  });

  await check('wrong API key: supplier 401 surfaces as a clear error', async () => {
    const bk = `http://127.0.0.1:${BADKEY_PORT}`;
    const s = await req(bk, 'GET', '/api/services');
    ok(s.status === 401 || s.status === 502, `status was ${s.status}`);
    ok(/Invalid API key/.test(s.data.error || ''), `error: ${s.data.error}`);
  });

  console.log(`\n${lines.join('\n')}\n\n${pass} passed, ${fail} failed.`);
  return fail;
}

main()
  .then(async (failures) => {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* already gone */ } }
    await sleep(300);
    process.exit(failures ? 1 : 0);
  })
  .catch(async (err) => {
    console.error('Test runner crashed:', err);
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* already gone */ } }
    await sleep(300);
    process.exit(2);
  });
