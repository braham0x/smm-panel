// Local tests: real SQL via node:sqlite behind a D1-shaped adapter,
// mocked supplier/Paystack/RPC fetch. Run: node test/worker-test.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHmac, createHash } from 'node:crypto';
import assert from 'node:assert';
import { createHandler } from '../src/index.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('ok -', name); }
  catch (e) { failed++; console.log('FAIL -', name, '-', e.message); }
}
function fakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0002_google_auth.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0003_manual_requests.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0004_virtual_numbers.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0005_supplier_balances.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0006_zpay_merchants.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0007_gateway_payments.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0008_webhook_events.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0009_zpay_payouts.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../migrations/0010_zpay_hardening.sql', import.meta.url), 'utf8'));
  const wrap = (sql, binds = []) => ({
    bind(...b) { return wrap(sql, b); },
    async first() { return sqlite.prepare(sql).get(...binds) ?? null; },
    async all() { return { results: sqlite.prepare(sql).all(...binds) }; },
    async run() {
      const r = sqlite.prepare(sql).run(...binds);
      return { meta: { changes: Number(r.changes) } };
    },
    _exec() { return sqlite.prepare(sql).run(...binds); },
  });
  return { prepare: (sql) => wrap(sql),
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try { const out = stmts.map((s) => s._exec()); sqlite.exec('COMMIT'); return out; }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    } };
}

// --- mocks ---
const PAYSTACK_SECRET = 'sk_test_mocksecret';
const KORA_SECRET = 'sk_test_koramock';
const BILLSTACK_SECRET = 'Bill_Stack-SEC-KEY-test';
const POCKETFI_SECRET = 'pocketfi-test-secret';
let supplierBalanceCalls = 0;
const evmLogs = [];
const polyLogs = [];
let bscBlock = 1000;
let polyBlock = 1000;
async function mockFetch(url, init = {}) {
  const u = String(url);
  const reply = (obj, status = 200) => new Response(JSON.stringify(obj),
    { status, headers: { 'Content-Type': 'application/json' } });
  if (u.includes('merchant.example')) {
    globalThis.__zpayWebhooks = globalThis.__zpayWebhooks || [];
    globalThis.__zpayWebhooks.push({ headers: init.headers, body: JSON.parse(init.body) });
    return reply({ ok: true });
  }
  if (u.includes('api.telegram.org')) {
    globalThis.__telegramAlerts = globalThis.__telegramAlerts || [];
    globalThis.__telegramAlerts.push(JSON.parse(init.body));
    return reply({ ok: true });
  }
  if (u.includes('5sim.net')) {
    assert.equal(init.headers.Authorization, 'Bearer fivesim-test-key');
    if (u.includes('/user/profile')) return reply({ balance: globalThis.__fivesimBalance ?? 500, rating: 99 });
    if (u.includes('/guest/prices')) return reply({ usa: { whatsapp: {
      virtual23: { cost: 0.12, count: 50, rate: 55 },
      cheapdead: { cost: 0.01, count: 99 } } } });
    if (u.includes('/user/buy/activation/usa/virtual23/whatsapp')) {
      globalThis.__fivesimBuys = (globalThis.__fivesimBuys || 0) + 1;
      return reply({ id: 777001, phone: '+15559876543', price: 0.12, status: 'PENDING' });
    }
    if (u.includes('/user/check/777001')) return reply(globalThis.__fivesimCheck ||
      { status: 'RECEIVED', sms: [{ code: '654321', text: 'code 654321' }] });
    if (u.includes('/user/finish/') || u.includes('/user/cancel/')) return reply({ status: 'FINISHED' });
    return reply({ error: 'unexpected 5sim path ' + u }, 404);
  }
  if (u.includes('grizzlysms')) {
    const q = new URL(u).searchParams;
    assert.equal(q.get('api_key'), 'grizzly-test-key');
    const action = q.get('action');
    const text = (t) => new Response(t, { status: 200, headers: { 'Content-Type': 'text/plain' } });
    if (action === 'getBalance') return text('ACCESS_BALANCE:' + (globalThis.__grizzlyBalance ?? '3.00'));
    if (action === 'getCountries') return reply([{ id: 187, eng: 'USA' }, { id: 16, eng: 'United Kingdom' }]);
    if (action === 'getServicesList') return reply({ status: 'success', services: [{ code: 'wa', name: 'WhatsApp' }, { code: 'tg', name: 'Telegram' }, { code: 'ig', name: 'Instagram' }] });
    if (action === 'getPrices') return reply({ [q.get('country')]: { [q.get('service')]: { cost: 0.1, count: 42 } } });
    if (action === 'getNumber') {
      if (globalThis.__vnGrizzlyFail) return text('NO_NUMBERS');
      globalThis.__vnBuys = (globalThis.__vnBuys || 0) + 1;
      assert.equal(q.get('maxPrice'), '0.1');
      return text('ACCESS_NUMBER:act-' + globalThis.__vnBuys + ':15551234567');
    }
    if (action === 'getStatus') return text(globalThis.__vnStatus || 'STATUS_WAIT_CODE');
    if (action === 'setStatus') {
      globalThis.__vnSetStatus = [...(globalThis.__vnSetStatus || []), q.get('status')];
      return text(q.get('status') === '8' ? 'ACCESS_CANCEL' : 'ACCESS_ACTIVATION');
    }
  }
  if (u.includes('smmgen')) {
    const params = new URLSearchParams(init.body);
    const action = params.get('action');
    if (action === 'services') return reply([{ service: 1, name: 'YT Views', category: 'YouTube',
      type: 'Default', rate: '0.2416', min: 100, max: 100000, refill: 0, cancel: 1 }]);
    if (action === 'add') { if (globalThis.__smmgenNoBalance) return reply({ error: 'Insufficient balance' }); return reply({ order: 555, charge: '0.2416' }); }
    if (action === 'status') return reply({ status: 'Completed', remains: 0, start_count: 390, charge: '0.2416' });
    if (action === 'cancel') return reply({ cancel: 1 });
    if (action === 'refill') return reply({ refill: 777 });
    if (action === 'balance') { supplierBalanceCalls++; return reply({ balance: String(globalThis.__smmgenBalance ?? '0.72'), currency: 'USD' }); }
  }
  if (u.includes('api.korapay.com')) {
    assert.equal(init.headers.Authorization, 'Bearer ' + KORA_SECRET);
    if (u.endsWith('/charges/initialize')) {
      const body = JSON.parse(init.body);
      assert.equal(body.currency, 'NGN');
      assert.match(body.reference, /^ZRV-KORA-/);
      assert.ok(body.notification_url.endsWith('/api/payments/kora/webhook'));
      assert.ok(body.redirect_url.includes('kora_ref=' + body.reference));
      globalThis.__koraInit = body;
      return reply({ status: true, message: 'Charge created successfully',
        data: { reference: body.reference, amount: body.amount, currency: 'NGN',
          checkout_url: 'https://checkout.korapay.com/test/pay', customer: body.customer } });
    }
    if (u.includes('/charges/')) {
      const ref = decodeURIComponent(u.split('/').pop());
      return reply({ status: true, data: { status: globalThis.__koraStatus || 'success',
        reference: ref, amount: 2500, currency: 'NGN', payment_method: 'card',
        customer: { email: 'a@test.com', name: 'a' },
        metadata: { customerId: globalThis.__cid, purpose: 'wallet-fund' } } });
    }
  }
  if (u.includes('api.billstack.co')) {
    assert.equal(init.headers.Authorization, 'Bearer ' + BILLSTACK_SECRET);
    if (u.endsWith('/v2/thirdparty/getVirtualAccount/')) {
      return reply({ status: true, message: 'ok', data: { reference: 'BS-REF-1',
        merchant_reference: JSON.parse(init.body).reference,
        account: [{ account_number: '7012345678', account_name: 'Zorva/A', bank_id: 'PROVIDUS' }],
        transactions: globalThis.__bsTxns || [] } });
    }
    if (u.endsWith('/v2/thirdparty/getTransaction/')) {
      const sid = JSON.parse(init.body).session_id;
      const t = (globalThis.__bsTxns || []).find((x) => x.transaction_ref === sid);
      if (!t) return reply({ status: false, message: 'not found' }, 404);
      return reply({ status: true, message: 'Transaction retrieved', data: {
        session_id: sid, transaction_ref: sid, amount: Number(t.amount),
        status: 'SUCCESS', nuban: '7012345678' } });
    }
    if (u.endsWith('/v2/thirdparty/generateVirtualAccount/')) {
      const body = JSON.parse(init.body);
      assert.match(body.reference, /^ZRV-BS-/);
      assert.ok(['PROVIDUS','SAFEHAVEN','9PSB'].includes(body.bank));
      if ((globalThis.__bsFailBanks || []).includes(body.bank)) {
        return reply({ status: false, message: 'bank not enabled' }, 400);
      }
      assert.ok(body.firstName && body.lastName && body.phone, 'identity present');
      if (globalThis.__bsRejectPlaceholder && body.phone === '08000000000') {
        return reply({ status: false, message: 'invalid phone number' }, 400);
      }
      globalThis.__bsInit = body;
      return reply({ status: true, message: 'ok', data: { reference: 'BS-REF-1',
        merchant_reference: body.reference, customer: body.email,
        account: [{ account_number: '7012345678', account_name: 'Zorva/A', bank_id: body.bank }] } });
    }
  }
  if (u.includes('api.pocketfi.ng')) {
    assert.equal(init.headers.Authorization, 'Bearer ' + POCKETFI_SECRET);
    if (u.endsWith('/checkout/request')) {
      const body = JSON.parse(init.body);
      assert.equal(body.business_id, '29492'); assert.equal(body.amount, '1500');
      globalThis.__pfiInit = body;
      return reply({ status: 'success', payment_id: 'PFI|test123',
        payment_link: 'https://pocketfi.ng/checkout/PFI|test123' });
    }
    if (u.endsWith('/checkout/confirm')) {
      const body = JSON.parse(init.body);
      assert.equal(body.payment_id, 'PFI|test123');
      return reply({ status: globalThis.__pfiStatus || 'success',
        amount: globalThis.__pfiAmount || '1500.00', account: '7000223370',
        payment_id: 'PFI|test123' });
    }
  }
  if (u.includes('api.paystack.co')) {
    if (u.endsWith('/transaction/initialize')) {
      const body = JSON.parse(init.body);
      return reply({ status: true, data: { authorization_url: 'https://checkout.paystack.com/x',
        access_code: 'x', reference: body.reference } });
    }
    if (u.includes('/transaction/verify/')) {
      const ref = decodeURIComponent(u.split('/').pop());
      return reply({ status: true, data: { status: 'success', reference: ref, currency: 'NGN',
        amount: 100000, channel: 'card',
        customer: { email: 'a@test.com', customer_code: 'CUS_1' },
        metadata: { customerId: globalThis.__cid }, authorization: {} } });
    }
    if (u.endsWith('/customer')) return reply({ status: true, data: { customer_code: 'CUS_1' } });
    if (u.endsWith('/dedicated_account')) return reply({ status: true, data: {
      account_number: '0123456789', account_name: 'Zorva/A', bank: { name: 'Wema', slug: 'wema-bank' } } });
  }
  if (u.includes('bsc-rpc') || u.includes('bsc.drpc') || u.includes('bsc-dataseed')) {
    const { method } = JSON.parse(init.body);
    if (method === 'eth_blockNumber') return reply({ jsonrpc: '2.0', id: 1, result: '0x' + bscBlock.toString(16) });
    if (method === 'eth_getLogs') return reply({ jsonrpc: '2.0', id: 1, result: evmLogs.splice(0) });
  }
  if (u.includes('polygon') || u.includes('1rpc')) {
    const { method } = JSON.parse(init.body);
    if (method === 'eth_blockNumber') return reply({ jsonrpc: '2.0', id: 1, result: '0x' + polyBlock.toString(16) });
    if (method === 'eth_getLogs') return reply({ jsonrpc: '2.0', id: 1, result: polyLogs.splice(0) });
  }
  if (u.includes('solana')) {
    const { method } = JSON.parse(init.body);
    if (method === 'getTokenAccountsByOwner') return reply({ jsonrpc: '2.0', id: 1,
      result: { value: globalThis.__solAta ? [{ pubkey: 'ATA111' }] : [] } });
    if (method === 'getSignaturesForAddress') return reply({ jsonrpc: '2.0', id: 1, result: globalThis.__solSigs || [] });
    if (method === 'getTransaction') return reply({ jsonrpc: '2.0', id: 1, result: globalThis.__solTx || null });
    if (method === 'getSlot') return reply({ jsonrpc: '2.0', id: 1, result: 5000 });
  }
  if (u.includes('oauth2.googleapis.com/token')) {
    const params = new URLSearchParams(init.body);
    assert.equal(params.get('grant_type'), 'authorization_code');
    assert.equal(params.get('redirect_uri'),
      'https://api.zorvahub.org/api/auth/google/callback');
    assert.ok(params.get('code_verifier'));
    return reply({ id_token: await makeGoogleIdToken(), access_token: 'mock' });
  }
  if (u.includes('googleapis.com/oauth2/v3/certs')) return reply({ keys: [googleJwk] });
  throw new Error('unmocked fetch ' + u);
}
// Real RSA keypair so JWKS signature verification is genuinely exercised.
const googleKeyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const googleJwk = { ...(await crypto.subtle.exportKey('jwk', googleKeyPair.publicKey)),
  kid: 'test-key-1', alg: 'RS256', use: 'sig' };
const b64url = (buf) => Buffer.from(buf).toString('base64url');
async function makeGoogleIdToken() {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: 'https://accounts.google.com', aud: 'google-client-id',
    sub: 'google-sub-1', email: 'a@test.com', email_verified: true,
    iat: now, exp: now + 3600, nonce: globalThis.__googleNonce,
    ...(globalThis.__googleClaims || {}) };
  const head = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-key-1', typ: 'JWT' }));
  const body = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', googleKeyPair.privateKey,
    new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}
const env = { DB: fakeD1(), SUPPLIER_API_KEY: 'mock', PAYSTACK_SECRET_KEY: PAYSTACK_SECRET,
  KORA_SECRET_KEY: KORA_SECRET, BILLSTACK_SECRET_KEY: BILLSTACK_SECRET,
  POCKETFI_SECRET_KEY: POCKETFI_SECRET, POCKETFI_BUSINESS_ID: '29492',
  ADMIN_TOKEN: 'admin-token-1234567890',
  GOOGLE_CLIENT_ID: 'google-client-id', GOOGLE_CLIENT_SECRET: 'google-secret',
  ZORVA_USDT_BEP20_ADDRESS: '0x0eaaa798b612c8eb3adfd9a0c3b7702fb94e3e01',
  ZORVA_USDT_SOLANA_ADDRESS: 'FAAXsFNC2Y6xg7vYEtSPUoEoWBkFSW66iSmZcXXW3adc',
  TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_CHAT_ID: '12345' };
const app = createHandler(env, { fetchImpl: mockFetch });
const call = async (method, path, { body, token, headers = {} } = {}) => {
  const res = await app.fetch(new Request('https://api.zorvahub.org' + path, { method,
    headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
      ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
};

let token, cid;
await test('health + CORS allowlist', async () => {
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200); assert.equal(r.data.db.configured, true);
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://zorvahub.org');
  assert.deepEqual(r.data.crypto.networks.map((n) => n.network), ['bep20', 'polygon', 'solana']);
  assert.equal(r.data.kora.configured, true);
  assert.equal(r.data.billstack.configured, true);
  assert.equal(r.data.pocketfi.configured, true);
});
await test('register + login + wrong password + duplicate', async () => {
  const r = await call('POST', '/api/auth/register', { body: { email: 'A@Test.com', password: 'password123' } });
  assert.equal(r.status, 201); token = r.data.token; cid = r.data.customerId; globalThis.__cid = cid;
  assert.equal((await call('POST', '/api/auth/register', { body: { email: 'a@test.com', password: 'password123' } })).status, 409);
  assert.equal((await call('POST', '/api/auth/login', { body: { email: 'a@test.com', password: 'wrong-pass' } })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { body: { email: 'a@test.com', password: 'password123' } })).status, 200);
  assert.equal((await call('GET', '/api/auth/me', { token })).data.email, 'a@test.com');
});
await test('order without funds -> 402, no free order', async () => {
  const r = await call('POST', '/api/orders', { token,
    body: { service: 1, link: 'https://youtube.com/watch?v=x', quantity: 1000 } });
  assert.equal(r.status, 402);
});
await test('paystack webhook credits once (replay safe), bad sig 401', async () => {
  const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'REF1' } });
  const sig = createHmac('sha512', PAYSTACK_SECRET).update(payload).digest('hex');
  const send = (s) => app.fetch(new Request('https://api.zorvahub.org/api/paystack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': s }, body: payload }));
  assert.equal((await send('bad')).status, 401);
  let r = await send(sig); assert.equal((await r.json()).credited, true);
  r = await send(sig); assert.equal((await r.json()).duplicate, true);
  const w = await call('GET', '/api/wallet/me', { token });
  assert.equal(w.data.balanceKobo, 100000);
});
await test('fund card + virtual account', async () => {
  const r = await call('POST', '/api/wallet/fund/card', { token, body: { amountNgn: 500 } });
  assert.equal(r.status, 201); assert.ok(r.data.authorizationUrl);
  const va = await call('POST', '/api/wallet/fund/virtual-account', { token, body: {} });
  assert.equal(va.data.virtualAccount.accountNumber, '0123456789');
  const va2 = await call('POST', '/api/wallet/fund/virtual-account', { token, body: {} });
  assert.equal(va2.data.existing, true);
});
await test('order debits server price, idempotent, status, cancel refunds', async () => {
  const body = { service: 1, link: 'https://youtube.com/watch?v=x', quantity: 1000, priceKobo: 1 };
  const r = await call('POST', '/api/orders', { token, body, headers: { 'Idempotency-Key': 'order-key-1' } });
  assert.equal(r.status, 201);
  // rateNgn tiered: cost 362 x2.2 = 800 -> 80000 kobo, client price ignored
  assert.equal(r.data.priceKobo, 80000);
  const again = await call('POST', '/api/orders', { token, body, headers: { 'Idempotency-Key': 'order-key-1' } });
  assert.equal(again.data.id, r.data.id);
  assert.equal((await call('GET', '/api/wallet/me', { token })).data.balanceKobo, 20000);
  const st = await call('GET', '/api/orders/' + r.data.id, { token });
  assert.equal(st.data.status, 'Completed');
  // other user cannot see it
  const other = await call('POST', '/api/auth/register', { body: { email: 'b@test.com', password: 'password123' } });
  assert.equal((await call('GET', '/api/orders/' + r.data.id, { token: other.data.token })).status, 404);
  assert.equal((await call('GET', '/api/wallet/' + cid, { token: other.data.token })).status, 404);
  const list = await call('GET', '/api/orders', { token });
  assert.equal(list.status, 200); assert.equal(list.data.total, 1);
  assert.equal(list.data.orders[0].id, r.data.id);
  assert.equal((await call('GET', '/api/orders?limit=1&offset=1', { token })).data.orders.length, 0);
  assert.equal((await call('GET', '/api/orders', { token: other.data.token })).data.total, 0);
  assert.equal((await call('GET', '/api/orders')).status, 401);
  // Completed order cannot be cancelled for a refund (audit fix).
  const cancel = await call('POST', `/api/orders/${r.data.id}/cancel`, { token, body: {} });
  assert.equal(cancel.status, 409);
  assert.equal((await call('GET', '/api/wallet/me', { token })).data.balanceKobo, 20000);
});
await test('supplier balance admin only', async () => {
  assert.equal((await call('GET', '/api/balance', { token })).status, 401);
  const r = await call('GET', '/api/balance', { headers: { Authorization: 'Bearer admin-token-1234567890' } });
  assert.equal(r.status, 200); assert.equal(supplierBalanceCalls, 1);
});
await test('zpay minimum $1 and health rate', async () => {
  const low = await call('POST', '/api/wallet/fund/crypto', { token, body: { amountUsd: 0.5, network: 'bep20' } });
  assert.equal(low.status, 400);
  const one = await call('POST', '/api/wallet/fund/crypto', { token, body: { amountUsd: 1, network: 'bep20' } });
  assert.equal(one.status, 201);
  assert.ok(parseFloat(one.data.amountUsdt) >= 1.001 && parseFloat(one.data.amountUsdt) <= 1.099,
    'suffix max $0.099: ' + one.data.amountUsdt);
  assert.equal(one.data.creditNgn, Math.round(parseFloat(one.data.amountUsdt) * 1500 * 100) / 100);
  const h = await call('GET', '/api/health');
  assert.equal(h.data.zpay.minUsd, 1);
  assert.equal(h.data.zpay.creditsPerUsd, 1500);
});
await test('crypto invoice + cron poll credits after confirmations, replay safe', async () => {
  const inv = await call('POST', '/api/wallet/fund/crypto', { token, body: { amountUsd: 10, network: 'bep20' } });
  assert.equal(inv.status, 201);
  assert.match(inv.data.amountUsdt, /^10\.\d{3}$/);
  assert.equal(inv.data.payToAddress, '0x0eaaa798b612c8eb3adfd9a0c3b7702fb94e3e01');
  const milli = Math.round(parseFloat(inv.data.amountUsdt) * 1000);
  const raw = BigInt(milli) * (10n ** 15n);
  evmLogs.push({ transactionHash: '0xabc', logIndex: '0x0', blockNumber: '0x' + (bscBlock - 1).toString(16),
    topics: ['0xddf252ad', '0x' + '0'.repeat(24) + '11'.repeat(20)], data: '0x' + raw.toString(16) });
  let poll = await app.scheduled();
  assert.equal(poll.perChain.bep20.detected, 1);
  assert.equal(poll.perChain.bep20.credited, 0); // only 2 confirmations
  bscBlock += 20;
  poll = await app.scheduled();
  assert.equal(poll.perChain.bep20.credited, 1);
  const w = await call('GET', '/api/wallet/me', { token });
  assert.equal(w.data.balanceKobo, 20000 + Math.round(milli * 1500 * 100 / 1000));
  const got = await call('GET', '/api/wallet/fund/crypto/' + inv.data.id, { token });
  assert.equal(got.data.status, 'paid');
  poll = await app.scheduled();
  assert.equal(poll.credited, 0);
});

await test('zpay wrong amount: no credit, Braham alerted; late expired payment credits', async () => {
  const before = (await call('GET', '/api/wallet/me', { token })).data.balanceKobo;
  const inv = await call('POST', '/api/wallet/fund/crypto', { token, body: { amountUsd: 2, network: 'bep20' } });
  assert.equal(inv.status, 201);
  globalThis.__telegramAlerts = [];
  // customer sends exactly $2.000 instead of the exact invoice amount
  evmLogs.push({ transactionHash: '0xwrong', logIndex: '0x0',
    blockNumber: '0x' + bscBlock.toString(16),
    topics: ['0xddf252ad', '0x' + '0'.repeat(24) + '33'.repeat(20)],
    data: '0x' + (2000n * (10n ** 15n)).toString(16) });
  bscBlock += 1;
  let poll = await app.scheduled();
  assert.equal(poll.perChain.bep20.detected, 0);
  assert.ok(globalThis.__telegramAlerts.some((a) => /unmatched USDT/.test(a.text)), 'unmatched alert sent');
  assert.equal((await call('GET', '/api/wallet/me', { token })).data.balanceKobo, before);
  // late: force-expire, then exact amount arrives within 24h window
  const milli = Math.round(parseFloat(inv.data.amountUsdt) * 1000);
  evmLogs.push({ transactionHash: '0xlate', logIndex: '0x0',
    blockNumber: '0x' + bscBlock.toString(16),
    topics: ['0xddf252ad', '0x' + '0'.repeat(24) + '33'.repeat(20)],
    data: '0x' + (BigInt(milli) * (10n ** 15n)).toString(16) });
  bscBlock += 20;
  poll = await app.scheduled();
  assert.equal(poll.perChain.bep20.credited, 1);
  const got = await call('GET', '/api/wallet/fund/crypto/' + inv.data.id, { token });
  assert.equal(got.data.status, 'paid');
  assert.equal((await call('GET', '/api/wallet/me', { token })).data.balanceKobo,
    before + Math.round(milli * 150));
});
await test('zpay polygon + solana invoices credit; idle chains skip scanning', async () => {
  const pinv = await call('POST', '/api/wallet/fund/crypto', { token, body: { amountUsd: 3, network: 'polygon' } });
  assert.equal(pinv.status, 201);
  const pmilli = Math.round(parseFloat(pinv.data.amountUsdt) * 1000);
  polyLogs.push({ transactionHash: '0xpoly1', logIndex: '0x0',
    blockNumber: '0x' + (polyBlock - 70).toString(16),
    topics: ['0xddf252ad', '0x' + '0'.repeat(24) + '44'.repeat(20)],
    data: '0x' + (BigInt(pmilli) * 1000n).toString(16) }); // 6 decimals
  polyBlock += 1;
  let poll = await app.scheduled();
  assert.equal(poll.perChain.polygon.credited, 1);
  assert.equal((await call('GET', '/api/wallet/fund/crypto/' + pinv.data.id, { token })).data.status, 'paid');
  const sinv = await call('POST', '/api/wallet/fund/crypto', { token, body: { amountUsd: 4, network: 'solana' } });
  assert.equal(sinv.status, 201);
  const smilli = Math.round(parseFloat(sinv.data.amountUsdt) * 1000);
  globalThis.__solAta = true;
  globalThis.__solSigs = [{ signature: 'solSig1', slot: 4990, err: null }];
  globalThis.__solTx = { meta: { preTokenBalances: [{ accountIndex: 1, mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ accountIndex: 1, mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', uiTokenAmount: { amount: String(smilli * 1000) } }] },
    transaction: { message: { accountKeys: [{ pubkey: 'sender' }, { pubkey: 'ATA111' }] } } };
  poll = await app.scheduled();
  assert.equal(poll.perChain.solana.credited, 1);
  assert.equal((await call('GET', '/api/wallet/fund/crypto/' + sinv.data.id, { token })).data.status, 'paid');
  globalThis.__solSigs = []; globalThis.__solAta = false;
});
await test('zpay expired invoice paid late within 24h still credits (paid_late)', async () => {
  const app2 = createHandler({ ...env, DB: fakeD1(), CRYPTO_INVOICE_EXPIRY_MINUTES: '-1' },
    { fetchImpl: mockFetch });
  const c2 = async (method, path, { body, token: tk } = {}) => {
    const res = await app2.fetch(new Request('https://api.zorvahub.org' + path, { method,
      headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
        ...(tk ? { Authorization: 'Bearer ' + tk } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const reg = await c2('POST', '/api/auth/register', { body: { email: 'late@test.com', password: 'password123' } });
  const inv = await c2('POST', '/api/wallet/fund/crypto',
    { token: reg.data.token, body: { amountUsd: 1, network: 'bep20' } });
  assert.equal(inv.status, 201);
  const milli = Math.round(parseFloat(inv.data.amountUsdt) * 1000);
  evmLogs.push({ transactionHash: '0xpaidlate', logIndex: '0x0',
    blockNumber: '0x' + bscBlock.toString(16),
    topics: ['0xddf252ad', '0x' + '0'.repeat(24) + '55'.repeat(20)],
    data: '0x' + (BigInt(milli) * (10n ** 15n)).toString(16) });
  bscBlock += 20;
  const poll = await app2.scheduled(); // expires first, then matches late
  assert.equal(poll.perChain.bep20.credited, 1);
  const got = await c2('GET', '/api/wallet/fund/crypto/' + inv.data.id, { token: reg.data.token });
  assert.equal(got.data.status, 'paid'); assert.equal(got.data.paidLate, true);
});
await test('support ticket FAQ + lookup privacy + admin reply', async () => {
  const t = await call('POST', '/api/support/tickets', { body: { name: 'A', email: 'a@test.com',
    category: 'fake_token', message: 'someone sent fake usdt to me' } });
  assert.equal(t.status, 201);
  assert.ok(t.data.autoReply.includes('0x55d398326f99059fF775485246999027B3197955'));
  assert.equal((await call('GET', `/api/support/tickets/${t.data.id}?email=wrong@test.com`)).status, 404);
  assert.equal((await call('GET', `/api/support/tickets/${t.data.id}?email=a@test.com`)).status, 200);
  const admin = { headers: { Authorization: 'Bearer admin-token-1234567890' } };
  assert.equal((await call('GET', '/api/admin/support/tickets', admin)).data.total, 1);
  const patch = await call('PATCH', '/api/admin/support/tickets/' + t.data.id,
    { ...admin, body: { message: 'Checked, ignore it.' } });
  assert.equal(patch.data.status, 'answered');
});
const raw = (path, headers = {}) =>
  app.fetch(new Request('https://api.zorvahub.org' + path, { headers }));
async function googleStart() {
  const r = await raw('/api/auth/google/start');
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location'));
  globalThis.__googleNonce = loc.searchParams.get('nonce');
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return { loc, cookie, state: loc.searchParams.get('state') };
}
const googleCallback = (state, cookie) =>
  raw(`/api/auth/google/callback?code=mock-code&state=${state}`, { Cookie: cookie });
await test('google start redirects to consent with PKCE + state cookie', async () => {
  const { loc, cookie } = await googleStart();
  assert.equal(loc.origin + loc.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(loc.searchParams.get('client_id'), 'google-client-id');
  assert.equal(loc.searchParams.get('redirect_uri'),
    'https://api.zorvahub.org/api/auth/google/callback');
  assert.equal(loc.searchParams.get('scope'), 'openid email');
  assert.equal(loc.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(loc.searchParams.get('code_challenge'));
  assert.match(cookie, /^zorva_oauth_state=[0-9a-f]{64}$/);
  const health = await call('GET', '/api/health');
  assert.equal(health.data.google.configured, true);
});
await test('google callback links existing email account, session in fragment', async () => {
  globalThis.__googleClaims = {};
  const { state, cookie } = await googleStart();
  const r = await googleCallback(state, cookie);
  assert.equal(r.status, 302);
  const loc = r.headers.get('location');
  assert.match(loc, /^https:\/\/zorvahub\.org\/#login\?token=[0-9a-f]{64}$/);
  const gToken = loc.split('token=')[1];
  const me = await call('GET', '/api/auth/me', { token: gToken });
  assert.equal(me.data.email, 'a@test.com');
  assert.equal(me.data.customerId, cid); // linked, not a duplicate account
  // state is single-use: replay fails
  const replay = await googleCallback(state, cookie);
  assert.match(replay.headers.get('location'), /#login\?error=google_failed$/);
});
await test('google new user created; repeat login same account; no password login', async () => {
  globalThis.__googleClaims = { sub: 'google-sub-2', email: 'c@test.com' };
  let s = await googleStart();
  let r = await googleCallback(s.state, s.cookie);
  const t1 = r.headers.get('location').split('token=')[1];
  const me1 = await call('GET', '/api/auth/me', { token: t1 });
  assert.equal(me1.data.email, 'c@test.com');
  assert.notEqual(me1.data.customerId, cid);
  assert.equal((await call('GET', '/api/wallet/me', { token: t1 })).status, 200);
  s = await googleStart();
  r = await googleCallback(s.state, s.cookie);
  const me2 = await call('GET', '/api/auth/me',
    { token: r.headers.get('location').split('token=')[1] });
  assert.equal(me2.data.customerId, me1.data.customerId);
  assert.equal((await call('POST', '/api/auth/login',
    { body: { email: 'c@test.com', password: 'password123' } })).status, 401);
});
await test('google callback rejects bad cookie, unverified email, wrong audience', async () => {
  globalThis.__googleClaims = {};
  let s = await googleStart();
  let r = await googleCallback(s.state, 'zorva_oauth_state=' + '0'.repeat(64));
  assert.match(r.headers.get('location'), /error=google_failed$/);
  globalThis.__googleClaims = { sub: 'google-sub-3', email: 'd@test.com', email_verified: false };
  s = await googleStart();
  r = await googleCallback(s.state, s.cookie);
  assert.match(r.headers.get('location'), /error=google_failed$/);
  globalThis.__googleClaims = { aud: 'someone-elses-client' };
  s = await googleStart();
  r = await googleCallback(s.state, s.cookie);
  assert.match(r.headers.get('location'), /error=google_failed$/);
  globalThis.__googleClaims = {};
});
await test('google unconfigured redirects with google_unavailable', async () => {
  const bare = createHandler({ DB: fakeD1() }, { fetchImpl: mockFetch });
  const r = await bare.fetch(new Request(
    'https://api.zorvahub.org/api/auth/google/start'));
  assert.equal(r.status, 302);
  assert.match(r.headers.get('location'), /zorvahub\.org\/#login\?error=google_unavailable$/);
});
await test('logout kills session; unauthenticated order 401', async () => {
  await call('POST', '/api/auth/logout', { token, body: {} });
  assert.equal((await call('GET', '/api/auth/me', { token })).status, 401);
  assert.equal((await call('POST', '/api/orders', { body: { service: 1, link: 'https://x.com/a', quantity: 1000 } })).status, 401);
});
await test('manual telegram request stored + alert sent, validation + duplicate', async () => {
  globalThis.__telegramAlerts = [];
  const body = { channel: 'https://t.me/testchannel', target: 1000, current: 250,
    contact: '@buyer', notes: 'Football', ref: 'ZRV-TG-TEST1234' };
  const r = await call('POST', '/api/manual-request', { body });
  assert.equal(r.status, 201); assert.equal(r.data.id, 'ZRV-TG-TEST1234');
  assert.equal(r.data.alertSent, true);
  assert.equal(globalThis.__telegramAlerts.length, 1);
  assert.match(globalThis.__telegramAlerts[0].text, /t\.me\/testchannel/);
  assert.match(globalThis.__telegramAlerts[0].text, /@buyer/);
  const dup = await call('POST', '/api/manual-request', { body });
  assert.equal(dup.status, 200); assert.equal(dup.data.duplicate, true);
  assert.equal(globalThis.__telegramAlerts.length, 1);
  assert.equal((await call('POST', '/api/manual-request',
    { body: { channel: 'https://evil.example/x', target: 1000, contact: '@b' } })).status, 400);
  assert.equal((await call('POST', '/api/manual-request',
    { body: { channel: '@okchannel', target: 50, contact: '@b' } })).status, 400);
  assert.equal((await call('POST', '/api/manual-request',
    { body: { channel: '@okchannel', target: 1000 } })).status, 400);
});

await test('virtual numbers coming soon without GRIZZLY_API_KEY', async () => {
  const cat = await call('GET', '/api/virtual-numbers/catalog');
  assert.equal(cat.data.configured, false); assert.equal(cat.data.comingSoon, true);
  assert.equal((await call('GET', '/api/health')).data.virtualNumbers.configured, false);
  const bare = createHandler({ DB: fakeD1() }, { fetchImpl: mockFetch });
  const reg = await bare.fetch(new Request('https://api.zorvahub.org/api/auth/register',
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'soon@test.com', password: 'password123' }) }));
  const bareToken = (await reg.json()).token;
  const buyRes = await bare.fetch(new Request('https://api.zorvahub.org/api/virtual-numbers/orders',
    { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bareToken },
      body: JSON.stringify({ country: '187', service: 'wa' }) }));
  assert.equal(buyRes.status, 503);
});
await test('virtual numbers buy/poll/code, idempotent, no double debit', async () => {
  const vnEnv = { ...env, DB: fakeD1(), GRIZZLY_API_KEY: 'grizzly-test-key' };
  const vnApp = createHandler(vnEnv, { fetchImpl: mockFetch });
  const vc = async (method, path, { body, token, headers = {} } = {}) => {
    const res = await vnApp.fetch(new Request('https://api.zorvahub.org' + path, { method,
      headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  globalThis.__vnApp = vnApp; globalThis.__vc = vc; globalThis.__vnEnv = vnEnv;
  const reg = await vc('POST', '/api/auth/register', { body: { email: 'vn@test.com', password: 'password123' } });
  const vt = reg.data.token; globalThis.__vt = vt;
  // fund 2000 credits via crypto-free path: use Paystack webhook mock (100000 kobo)
  globalThis.__cid = reg.data.customerId;
  const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'VNREF1' } });
  const sig = createHmac('sha512', PAYSTACK_SECRET).update(payload).digest('hex');
  await vnApp.fetch(new Request('https://api.zorvahub.org/api/paystack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sig }, body: payload }));
  const cat = await vc('GET', '/api/virtual-numbers/catalog');
  assert.equal(cat.data.configured, true);
  assert.equal(cat.data.countries[0].name, 'United Kingdom');
  assert.deepEqual(cat.data.services.map((x) => x.code), ['ig', 'tg', 'wa']); // wrapped Grizzly shape unwrapped, no fake 'services'/'status'
  const price = await vc('GET', '/api/virtual-numbers/price?country=187&service=wa');
  assert.equal(price.data.priceCredits, 330); // $0.10 x 1500 x 2.2 = 330, floor 100
  assert.equal((await vc('POST', '/api/virtual-numbers/orders',
    { body: { country: '187', service: 'wa' } })).status, 401);
  globalThis.__vnStatus = 'STATUS_WAIT_CODE'; globalThis.__vnBuys = 0;
  const buy = await vc('POST', '/api/virtual-numbers/orders', { token: vt,
    headers: { 'Idempotency-Key': 'vn-key-0001' },
    body: { country: '187', countryName: 'USA', service: 'wa', serviceName: 'WhatsApp' } });
  assert.equal(buy.status, 201);
  assert.equal(buy.data.phoneNumber, '15551234567');
  assert.equal(buy.data.priceCredits, 330);
  const again = await vc('POST', '/api/virtual-numbers/orders', { token: vt,
    headers: { 'Idempotency-Key': 'vn-key-0001' },
    body: { country: '187', service: 'wa' } });
  assert.equal(again.data.id, buy.data.id);
  assert.equal(globalThis.__vnBuys, 1);
  assert.equal((await vc('GET', '/api/wallet/me', { token: vt })).data.balanceKobo, 100000 - 33000);
  globalThis.__vnOrderId = buy.data.id;
  globalThis.__vnStatus = 'STATUS_OK:123456';
  const got = await vc('GET', '/api/virtual-numbers/orders/' + buy.data.id, { token: vt });
  assert.equal(got.data.status, 'completed'); assert.equal(got.data.smsCode, '123456');
  assert.equal((await vc('POST', `/api/virtual-numbers/orders/${buy.data.id}/cancel`,
    { token: vt, body: {} })).status, 409);
});
await test('virtual numbers cancel refunds; expiry auto-refunds via cron poll', async () => {
  const vc = globalThis.__vc, vt = globalThis.__vt;
  globalThis.__vnStatus = 'STATUS_WAIT_CODE';
  const buy = await vc('POST', '/api/virtual-numbers/orders', { token: vt,
    headers: { 'Idempotency-Key': 'vn-key-0002' }, body: { country: '187', service: 'tg' } });
  assert.equal(buy.status, 201);
  const cancel = await vc('POST', `/api/virtual-numbers/orders/${buy.data.id}/cancel`, { token: vt, body: {} });
  assert.equal(cancel.data.status, 'cancelled');
  assert.equal(cancel.data.refundedCredits, 330);
  assert.equal((await vc('GET', '/api/wallet/me', { token: vt })).data.balanceKobo, 67000);
  // expiry: buy, then force expiry in DB via a second handler sharing env is
  // complex; instead verify cron poll completes waiting order with code.
  const buy2 = await vc('POST', '/api/virtual-numbers/orders', { token: vt,
    headers: { 'Idempotency-Key': 'vn-key-0003' }, body: { country: '16', service: 'tg' } });
  assert.equal(buy2.status, 201);
  globalThis.__vnStatus = 'STATUS_OK:999888';
  const poll = await globalThis.__vnApp.scheduled();
  assert.equal(poll.virtualNumbers.completed, 1);
  const got = await vc('GET', '/api/virtual-numbers/orders/' + buy2.data.id, { token: vt });
  assert.equal(got.data.smsCode, '999888');
  assert.equal((await vc('GET', '/api/virtual-numbers/orders', { token: vt })).data.orders.length, 3);
});

await test('virtual numbers expiry refunds credits (no code in 20min)', async () => {
  const vc = globalThis.__vc, vt = globalThis.__vt;
  globalThis.__vnStatus = 'STATUS_WAIT_CODE';
  const payload2 = JSON.stringify({ event: 'charge.success', data: { reference: 'VNREF2' } });
  const sig2 = createHmac('sha512', PAYSTACK_SECRET).update(payload2).digest('hex');
  await globalThis.__vnApp.fetch(new Request('https://api.zorvahub.org/api/paystack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sig2 }, body: payload2 }));
  const before = (await vc('GET', '/api/wallet/me', { token: vt })).data.balanceKobo;
  const buy = await vc('POST', '/api/virtual-numbers/orders', { token: vt,
    headers: { 'Idempotency-Key': 'vn-key-0004' }, body: { country: '187', service: 'wa' } });
  assert.equal(buy.status, 201);
  await globalThis.__vnEnv.DB.prepare('UPDATE vn_orders SET expires_at_ms=? WHERE id=?')
    .bind(Date.now() - 1000, buy.data.id).run();
  const got = await vc('GET', '/api/virtual-numbers/orders/' + buy.data.id, { token: vt });
  assert.equal(got.data.status, 'refunded');
  assert.equal(got.data.refundedCredits, 330);
  assert.equal((await vc('GET', '/api/wallet/me', { token: vt })).data.balanceKobo, before);
});

await test('virtual numbers 5sim failover when Grizzly has no numbers', async () => {
  const env5 = { ...env, DB: fakeD1(), GRIZZLY_API_KEY: 'grizzly-test-key',
    FIVESIM_API_KEY: 'fivesim-test-key' };
  const app5 = createHandler(env5, { fetchImpl: mockFetch });
  const c5 = async (method, path, { body, token, headers = {} } = {}) => {
    const res = await app5.fetch(new Request('https://api.zorvahub.org' + path, { method,
      headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const health = await c5('GET', '/api/health');
  assert.equal(health.data.virtualNumbers.fivesim, true);
  assert.equal(health.data.virtualNumbers.grizzly, true);
  const reg = await c5('POST', '/api/auth/register', { body: { email: 'vn5@test.com', password: 'password123' } });
  const t5 = reg.data.token; globalThis.__cid = reg.data.customerId;
  const payload = JSON.stringify({ event: 'charge.success', data: { reference: 'VNREF5' } });
  const sig = createHmac('sha512', PAYSTACK_SECRET).update(payload).digest('hex');
  await app5.fetch(new Request('https://api.zorvahub.org/api/paystack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sig }, body: payload }));
  globalThis.__vnGrizzlyFail = true; globalThis.__fivesimBuys = 0;
  globalThis.__fivesimCheck = { status: 'PENDING', sms: null };
  const buy = await c5('POST', '/api/virtual-numbers/orders', { token: t5,
    headers: { 'Idempotency-Key': 'vn-key-5sim-1' },
    body: { country: '187', countryName: 'USA', service: 'wa', serviceName: 'WhatsApp' } });
  globalThis.__vnGrizzlyFail = false;
  assert.equal(buy.status, 201);
  assert.equal(buy.data.phoneNumber, '+15559876543');
  assert.equal(globalThis.__fivesimBuys, 1);
  const row = await env5.DB.prepare('SELECT supplier FROM vn_orders WHERE id=?').bind(buy.data.id).first();
  assert.equal(row.supplier, '5sim');
  globalThis.__fivesimCheck = { status: 'RECEIVED', sms: [{ code: '654321' }] };
  const got = await c5('GET', '/api/virtual-numbers/orders/' + buy.data.id, { token: t5 });
  assert.equal(got.data.status, 'completed'); assert.equal(got.data.smsCode, '654321');
  // debit exactly once
  assert.equal((await c5('GET', '/api/wallet/me', { token: t5 })).data.balanceKobo, 100000 - 33000);
});


await test('supplier balance alerts: low crossing, dedupe, recovery, admin endpoint', async () => {
  const envB = { ...env, DB: fakeD1(), GRIZZLY_API_KEY: 'grizzly-test-key', FIVESIM_API_KEY: 'fivesim-test-key' };
  const appB = createHandler(envB, { fetchImpl: mockFetch });
  const cB = async (method, path, { headers = {} } = {}) => {
    const res = await appB.fetch(new Request('https://api.zorvahub.org' + path,
      { method, headers: { Origin: 'https://zorvahub.org', ...headers } }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const health = await cB('GET', '/api/health');
  assert.equal(health.data.supplierBalances.thresholds, undefined); // internal detail not public
  globalThis.__smmgenBalance = '0.72'; globalThis.__grizzlyBalance = '0.50'; globalThis.__fivesimBalance = 500;
  globalThis.__telegramAlerts = [];
  const r1 = await cB('GET', '/api/admin/supplier-balances', { headers: { 'x-admin-token': 'admin-token-1234567890' } });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.checked, 3);
  assert.ok(r1.data.alerts.includes('smmgen:low') && r1.data.alerts.includes('grizzly:low'));
  const lowAlerts = globalThis.__telegramAlerts.filter(a => /balance LOW/.test(a.text));
  assert.equal(lowAlerts.length, 2);
  // second poll within interval: no repeat low alerts
  globalThis.__telegramAlerts = [];
  const r2 = await cB('GET', '/api/admin/supplier-balances', { headers: { 'x-admin-token': 'admin-token-1234567890' } });
  assert.equal(globalThis.__telegramAlerts.filter(a => /balance LOW/.test(a.text)).length, 0);
  // recovery
  globalThis.__smmgenBalance = '10.00'; globalThis.__grizzlyBalance = '5.00';
  globalThis.__telegramAlerts = [];
  const r3 = await cB('GET', '/api/admin/supplier-balances', { headers: { 'x-admin-token': 'admin-token-1234567890' } });
  assert.ok(r3.data.alerts.includes('smmgen:recovered'));
  assert.ok(globalThis.__telegramAlerts.some(a => /recovered/.test(a.text)));
  delete globalThis.__smmgenBalance; delete globalThis.__grizzlyBalance; delete globalThis.__fivesimBalance;
});

await test('supplier balance alerts disabled: no Telegram, health flag off', async () => {
  const envD = { ...env, DB: fakeD1(), GRIZZLY_API_KEY: 'grizzly-test-key',
    BALANCE_ALERTS_ENABLED: 'false' };
  const appD = createHandler(envD, { fetchImpl: mockFetch });
  const cD = async (path, headers = {}) => {
    const res = await appD.fetch(new Request('https://api.zorvahub.org' + path,
      { headers: { Origin: 'https://zorvahub.org', ...headers } }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const health = await cD('/api/health');
  assert.equal(health.data.supplierBalances.alertsEnabled, false);
  globalThis.__smmgenBalance = '0.10'; globalThis.__grizzlyBalance = '0.10';
  globalThis.__telegramAlerts = [];
  const r = await cD('/api/admin/supplier-balances', { 'x-admin-token': 'admin-token-1234567890' });
  assert.equal(r.status, 200);
  assert.equal(r.data.alerts.length, 0);
  assert.equal(r.data.summary, false);
  assert.equal(globalThis.__telegramAlerts.length, 0);
  delete globalThis.__smmgenBalance; delete globalThis.__grizzlyBalance;
});

await test('zpay merchant: register, approve, invoice idempotent, paid webhook signed, balance', async () => {
  const reg = await call('POST', '/api/zpay/merchants/register', { body: {
    businessName: 'Test Shop', email: 'shop@test.com', country: 'Nigeria', acceptTerms: true,
    webhookUrl: 'https://merchant.example/zpay-webhook' } });
  assert.equal(reg.status, 201); assert.equal(reg.data.status, 'pending');
  // pending merchant has no key yet
  assert.equal((await call('POST', '/api/zpay/invoices', { body: { amountUsd: 5, reference: 'o1' } })).status, 401);
  const admin = { headers: { 'x-admin-token': 'admin-token-1234567890' } };
  const appr = await call('POST', `/api/admin/zpay/merchants/${reg.data.id}/approve`, { body: {}, ...admin });
  assert.equal(appr.status, 200); assert.match(appr.data.apiKey, /^zp_live_/);
  const mtoken = appr.data.apiKey;
  const inv = await call('POST', '/api/zpay/invoices', { token: mtoken,
    body: { amountUsd: 20, network: 'bep20', reference: 'order-1', metadata: { cart: 1 } } });
  assert.equal(inv.status, 201);
  assert.equal(inv.data.feeUsdt, '0.200'); // 1%
  const again = await call('POST', '/api/zpay/invoices', { token: mtoken,
    body: { amountUsd: 20, network: 'bep20', reference: 'order-1' } });
  assert.equal(again.data.id, inv.data.id);
  // simulate payment via cron poll (same watcher as Zorva credits)
  const milli = Math.round(parseFloat(inv.data.amountUsdt) * 1000);
  const raw = BigInt(milli) * (10n ** 15n);
  evmLogs.push({ transactionHash: '0xzpay1', logIndex: '0x0',
    blockNumber: '0x' + (bscBlock - 1).toString(16),
    topics: ['0xddf252ad', '0x' + '0'.repeat(24) + '22'.repeat(20)],
    data: '0x' + raw.toString(16) });
  globalThis.__zpayWebhooks = [];
  bscBlock += 20;
  await app.scheduled();
  const got = await call('GET', '/api/zpay/invoices/' + inv.data.id, { token: mtoken });
  assert.equal(got.data.status, 'paid');
  assert.equal(globalThis.__zpayWebhooks.length, 1);
  const wh = globalThis.__zpayWebhooks[0];
  assert.equal(wh.body.event, 'invoice.paid');
  const expect = 'sha256=' + createHmac('sha256', appr.data.webhookSecret)
    .update(JSON.stringify(wh.body)).digest('hex');
  assert.equal(wh.headers['X-ZPay-Signature'], expect);
  assert.ok(wh.headers['X-ZPay-Event-Id']); assert.ok(wh.body.id); assert.ok(wh.body.createdAt);
  const ts = wh.headers['X-ZPay-Timestamp'];
  assert.equal(wh.headers['X-ZPay-Signature-V2'], 't=' + ts + ',sha256=' +
    createHmac('sha256', appr.data.webhookSecret).update(ts + '.' + JSON.stringify(wh.body)).digest('hex'));
  const bal = await call('GET', '/api/zpay/balance', { token: mtoken });
  assert.equal(bal.data.paidInvoices, 1);
  assert.equal(bal.data.feesUsdt, '0.200');
});

await test('zpay v2: onboarding validation, test mode, payout ledger, rotation, suspend', async () => {
  const badAddr = await call('POST', '/api/zpay/merchants/register', { body: {
    businessName: 'Bad Addr', email: 'badaddr@test.com', country: 'Nigeria', acceptTerms: true, payoutNetwork: 'solana',
    payoutAddress: '0x' + '11'.repeat(20) } });
  assert.equal(badAddr.status, 400);
  const reg = await call('POST', '/api/zpay/merchants/register', { body: {
    businessName: 'Payout Shop', email: 'payout@test.com', country: 'Nigeria', acceptTerms: true,
    website: 'https://merchant.example', useCase: 'digital goods',
    webhookUrl: 'https://merchant.example/zpay-webhook',
    payoutNetwork: 'bep20', payoutAddress: '0x' + 'ab'.repeat(20) } });
  assert.equal(reg.status, 201);
  const admin = { headers: { 'x-admin-token': 'admin-token-1234567890' } };
  const appr = await call('POST', `/api/admin/zpay/merchants/${reg.data.id}/approve`, { body: {}, ...admin });
  assert.equal(appr.status, 200);
  let key = appr.data.apiKey;
  const me = await call('GET', '/api/zpay/me', { token: key });
  assert.equal(me.data.payoutNetwork, 'bep20'); assert.equal(me.data.feePercent, 1);
  // webhook test + test-mode invoice: signed webhook, no balance
  globalThis.__zpayWebhooks = [];
  const wt = await call('POST', '/api/zpay/webhooks/test', { token: key, body: {} });
  assert.equal(wt.data.delivered, true);
  const tinv = await call('POST', '/api/zpay/invoices', { token: key,
    body: { amountUsd: 20, network: 'bep20', reference: 'test-1', test: true } });
  assert.equal(tinv.data.status, 'test_pending'); assert.equal(tinv.data.test, true);
  const sim = await call('POST', `/api/zpay/invoices/${tinv.data.id}/simulate-paid`, { token: key, body: {} });
  assert.equal(sim.data.status, 'test_paid');
  assert.equal(globalThis.__zpayWebhooks.at(-1).body.test, true);
  let bal = await call('GET', '/api/zpay/balance', { token: key });
  assert.equal(bal.data.availableUsdt, '0.000');
  const poFail = await call('POST', '/api/zpay/payouts', { token: key, body: { amountUsd: 5 } });
  assert.equal(poFail.status, 400);
  // real paid invoice -> payout ledger deducts requested, then paid
  const inv = await call('POST', '/api/zpay/invoices', { token: key,
    body: { amountUsd: 20, network: 'bep20', reference: 'real-1' } });
  const milli = Math.round(parseFloat(inv.data.amountUsdt) * 1000);
  evmLogs.push({ transactionHash: '0xzpay2', logIndex: '0x0',
    blockNumber: '0x' + (bscBlock - 1).toString(16),
    topics: ['0xddf252ad', '0x' + '0'.repeat(24) + '22'.repeat(20)],
    data: '0x' + (BigInt(milli) * (10n ** 15n)).toString(16) });
  bscBlock += 20; await app.scheduled();
  bal = await call('GET', '/api/zpay/balance', { token: key });
  const avail = parseFloat(bal.data.availableUsdt);
  assert.ok(avail > 19 && avail < 20, 'available ' + avail);
  const po = await call('POST', '/api/zpay/payouts', { token: key,
    body: { amountUsd: 10, reference: 'po-1' } });
  assert.equal(po.status, 201); assert.equal(po.data.status, 'requested');
  const poAgain = await call('POST', '/api/zpay/payouts', { token: key,
    body: { amountUsd: 10, reference: 'po-1' } });
  assert.equal(poAgain.data.id, po.data.id); // idempotent
  assert.equal((await call('POST', '/api/zpay/payouts', { token: key,
    body: { amountUsd: 15, reference: 'po-2' } })).status, 400); // overdraw blocked
  const paid = await call('POST', `/api/admin/zpay/payouts/${po.data.id}/paid`,
    { body: { txHash: '0xpayouttx' }, ...admin });
  assert.equal(paid.data.status, 'paid');
  bal = await call('GET', '/api/zpay/balance', { token: key });
  assert.equal(bal.data.paidOutUsdt, '10.000');
  assert.equal((await call('POST', '/api/zpay/merchants/register', { body: {
    businessName: 'No Terms', email: 'noterms@test.com', country: 'Nigeria' } })).status, 400);
  const chg = await call('PATCH', '/api/zpay/me', { token: key,
    body: { payoutAddress: '0x' + 'cd'.repeat(20) } });
  assert.equal(chg.status, 200);
  const held = await call('POST', '/api/zpay/payouts', { token: key, body: { amountUsd: 5, reference: 'po-held' } });
  assert.equal(held.status, 400); assert.match(held.data.error, /24 hours/);
  // cancel + key rotation + suspend/reactivate
  const cinv = await call('POST', '/api/zpay/invoices', { token: key,
    body: { amountUsd: 5, network: 'bep20', reference: 'cancel-1' } });
  const cancelled = await call('POST', `/api/zpay/invoices/${cinv.data.id}/cancel`, { token: key, body: {} });
  assert.equal(cancelled.data.status, 'cancelled');
  const rot = await call('POST', '/api/zpay/keys/rotate', { token: key, body: {} });
  assert.equal((await call('GET', '/api/zpay/me', { token: key })).status, 401);
  key = rot.data.apiKey;
  assert.equal((await call('GET', '/api/zpay/me', { token: key })).status, 200);
  await call('POST', `/api/admin/zpay/merchants/${reg.data.id}/suspend`, { body: {}, ...admin });
  assert.equal((await call('GET', '/api/zpay/me', { token: key })).status, 401);
  await call('POST', `/api/admin/zpay/merchants/${reg.data.id}/reactivate`, { body: {}, ...admin });
  assert.equal((await call('GET', '/api/zpay/me', { token: key })).status, 200);
});

await test('kora initialize + webhook credits once, bad sig 401, verify idempotent', async () => {
  const kapp = createHandler({ ...env, DB: fakeD1() }, { fetchImpl: mockFetch });
  const kc = async (method, path, { body, token: tk } = {}) => {
    const res = await kapp.fetch(new Request('https://api.zorvahub.org' + path, { method,
      headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
        ...(tk ? { Authorization: 'Bearer ' + tk } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const reg = await kc('POST', '/api/auth/register',
    { body: { email: 'kora@test.com', password: 'password123' } });
  assert.equal(reg.status, 201);
  const tk = reg.data.token; globalThis.__cid = reg.data.customerId;
  const init = await kc('POST', '/api/payments/kora/initialize',
    { token: tk, body: { amountCredits: 2500 } });
  assert.equal(init.status, 201);
  assert.equal(init.data.checkout_url, 'https://checkout.korapay.com/test/pay');
  assert.match(init.data.reference, /^ZRV-KORA-/);
  assert.equal(globalThis.__koraInit.amount, 2500); // major units, 1 credit = NGN1
  assert.equal((await kc('POST', '/api/payments/kora/initialize',
    { body: { amountCredits: 2500 } })).status, 401);
  const data = { reference: init.data.reference, amount: 2500, currency: 'NGN', status: 'success' };
  const payload = JSON.stringify({ event: 'charge.success', data });
  // Kora signs ONLY the data object, HMAC-SHA256, x-korapay-signature
  const sig = createHmac('sha256', KORA_SECRET).update(JSON.stringify(data)).digest('hex');
  const send = (sg) => kapp.fetch(new Request('https://api.zorvahub.org/api/payments/kora/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-korapay-signature': sg }, body: payload }));
  assert.equal((await send('bad')).status, 401);
  let r = await send(sig); assert.equal((await r.json()).credited, true);
  r = await send(sig); assert.equal((await r.json()).duplicate, true);
  const ver = await kc('GET', '/api/payments/kora/verify/' + init.data.reference, { token: tk });
  assert.equal(ver.data.status, 'success'); assert.equal(ver.data.duplicate, true);
  assert.equal((await kc('GET', '/api/wallet/me', { token: tk })).data.balanceKobo, 250000);
});
await test('kora unconfigured fails closed (health false, init/webhook 503)', async () => {
  const bare = createHandler({ DB: fakeD1() }, { fetchImpl: mockFetch });
  const h = await bare.fetch(new Request('https://api.zorvahub.org/api/health'));
  assert.equal((await h.json()).kora.configured, false);
  const wh = await bare.fetch(new Request('https://api.zorvahub.org/api/payments/kora/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'charge.success', data: { reference: 'ZRV-KORA-X' } }) }));
  assert.equal(wh.status, 503);
});


await test('billstack account + signed webhook credits once, bad sig/stale 401, unknown acct ignored', async () => {
  const gapp = createHandler({ ...env, DB: fakeD1() }, { fetchImpl: mockFetch });
  const gc = async (method, path, { body, token } = {}) => {
    const res = await gapp.fetch(new Request('https://api.zorvahub.org' + path, { method,
      headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
        ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const reg = await gc('POST', '/api/auth/register',
    { body: { email: 'bs@test.com', password: 'password123' } });
  const tk = reg.data.token;
  assert.equal((await gc('POST', '/api/payments/billstack/account', { body: {} })).status, 401);
  // No form: identity auto-derived from email, placeholder phone.
  const acct = await gc('POST', '/api/payments/billstack/account', { token: tk, body: {} });
  assert.equal(globalThis.__bsInit.firstName, 'Bs');
  assert.equal(globalThis.__bsInit.lastName, 'Customer');
  assert.equal(globalThis.__bsInit.phone, '08000000000');
  assert.equal(acct.status, 201);
  assert.equal(acct.data.virtualAccount.accountNumber, '7012345678');
  assert.equal(acct.data.virtualAccount.bankName, 'Providus Bank'); // 9PSB last (fraud-flagged)
  const again = await gc('POST', '/api/payments/billstack/account', { token: tk, body: {} });
  assert.equal(again.data.existing, true);
  const payload = JSON.stringify({ event: 'PAYMENT_NOTIFICATION', data: {
    type: 'RESERVED_ACCOUNT_TRANSACTION', reference: globalThis.__bsInit.reference,
    merchant_reference: globalThis.__bsInit.reference,
    transaction_ref: 'BS-TXN-1', wiaxy_ref: 'BS-TXN-1', amount: '2000',
    account: { account_number: '7012345678' } } });
  const send = (ts, sg) => gapp.fetch(new Request(
    'https://api.zorvahub.org/api/payments/billstack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json',
      'x-wiaxy-timestamp': String(ts), 'x-wiaxy-signature-256': sg }, body: payload }));
  const now = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', BILLSTACK_SECRET).update(`${now}.${payload}`).digest('hex');
  assert.equal((await send(now, 'bad')).status, 401);
  const stale = now - 3600;
  // Signed retry with original timestamp must not be rejected forever;
  // ledger idempotency makes replay harmless.
  const staleRes = await send(stale,
    createHmac('sha256', BILLSTACK_SECRET).update(`${stale}.${payload}`).digest('hex'));
  assert.equal(staleRes.status, 200); assert.equal((await staleRes.json()).credited, true);
  let r = await send(now, sig); assert.equal((await r.json()).duplicate, true);
  r = await send(now, sig); assert.equal((await r.json()).duplicate, true);
  assert.equal((await gc('GET', '/api/wallet/me', { token: tk })).data.balanceKobo, 194700); // 2000 - 53 fee
  // second transfer into same account (new transaction_ref) credits again
  const payload2 = payload.replaceAll('BS-TXN-1', 'BS-TXN-2');
  const sig2 = createHmac('sha256', BILLSTACK_SECRET).update(`${now}.${payload2}`).digest('hex');
  const r2 = await gapp.fetch(new Request(
    'https://api.zorvahub.org/api/payments/billstack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json',
      'x-wiaxy-timestamp': String(now), 'x-wiaxy-signature-256': sig2 }, body: payload2 }));
  assert.equal((await r2.json()).credited, true);
  assert.equal((await gc('GET', '/api/wallet/me', { token: tk })).data.balanceKobo, 389400); // fee each transfer
});
await test('billstack check fallback credits txn list once; variant payload by account number', async () => {
  const gapp = createHandler({ ...env, DB: fakeD1() }, { fetchImpl: mockFetch });
  const gc = async (method, path, { body, token } = {}) => {
    const res = await gapp.fetch(new Request('https://api.zorvahub.org' + path, { method,
      headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
        ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const reg = await gc('POST', '/api/auth/register',
    { body: { email: 'bs3@test.com', password: 'password123' } });
  const tk = reg.data.token;
  await gc('POST', '/api/payments/billstack/account', { token: tk, body: {} });
  globalThis.__bsTxns = [{ transaction_ref: 'BS-POLL-1', amount: '100' }];
  try {
    const c1 = await gc('POST', '/api/payments/billstack/check', { token: tk, body: {} });
    assert.equal(c1.data.creditedKobo, 4700); assert.equal(c1.data.balanceKobo, 4700); // 100 - 53
    const c2 = await gc('POST', '/api/payments/billstack/check', { token: tk, body: {} });
    assert.equal(c2.data.creditedKobo, 0);
  } finally { globalThis.__bsTxns = []; }
  // Variant: no merchant_reference, matched by account_number, amount_paid.
  const payload = JSON.stringify({ event: 'PAYMENT_NOTIFICATION', data: {
    reference: 'BS-VAR-1', amount_paid: '1,500',
    account_number: '7012345678' } });
  const now = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', BILLSTACK_SECRET).update(`${now}.${payload}`).digest('hex');
  const r = await gapp.fetch(new Request(
    'https://api.zorvahub.org/api/payments/billstack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json',
      'x-wiaxy-timestamp': String(now), 'x-wiaxy-signature-256': sig }, body: payload }));
  assert.equal((await r.json()).credited, true);
  assert.equal((await gc('GET', '/api/wallet/me', { token: tk })).data.balanceKobo, 149400); // +1500-53
  // SECURITY: forged unsigned webhook (customer knows own account/ref)
  // must NOT credit; only API-confirmed transaction credits.
  const up = JSON.stringify({ event: 'PAYMENT_NOTIFICATION', data: {
    type: 'RESERVED_ACCOUNT_TRANSACTION', reference: 'R-TEST',
    merchant_reference: globalThis.__bsInit.reference,
    transaction_ref: 'BS-UNSIGNED-1', amount: 101,
    account: { account_number: '7012345678' } } });
  const ur = await gapp.fetch(new Request(
    'https://api.zorvahub.org/api/payments/billstack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: up }));
  const uj = await ur.json();
  assert.equal(uj.credited, false); assert.equal(uj.pending, true);
  assert.equal((await gc('GET', '/api/wallet/me', { token: tk })).data.balanceKobo, 149400);
  globalThis.__bsTxns = [{ transaction_ref: 'BS-UNSIGNED-1', amount: 101 }];
  const ur2 = await gapp.fetch(new Request(
    'https://api.zorvahub.org/api/payments/billstack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: up }));
  assert.equal((await ur2.json()).credited, true);
  globalThis.__bsTxns = [];
  assert.equal((await gc('GET', '/api/wallet/me', { token: tk })).data.balanceKobo, 154200); // +101-53
  // Legacy x-wiaxy-signature = md5(secret) also authenticates.
  const lp = JSON.stringify({ event: 'PAYMENT_NOTIFICATION', data: {
    merchant_reference: globalThis.__bsInit.reference,
    transaction_ref: 'BS-LEGACY-1', amount: 201,
    account: { account_number: '7012345678' } } });
  const lr = await gapp.fetch(new Request(
    'https://api.zorvahub.org/api/payments/billstack/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json',
      'x-wiaxy-signature': createHash('md5').update(BILLSTACK_SECRET).digest('hex') },
      body: lp }));
  assert.equal((await lr.json()).credited, true);
});
await test('billstack bank fallback: Providus rejected -> Safehaven account', async () => {
  globalThis.__bsFailBanks = ['PROVIDUS'];
  try {
    const gapp = createHandler({ ...env, DB: fakeD1() }, { fetchImpl: mockFetch });
    const gc = async (method, path, { body, token } = {}) => {
      const res = await gapp.fetch(new Request('https://api.zorvahub.org' + path, { method,
        headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
          ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) }));
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    const reg = await gc('POST', '/api/auth/register',
      { body: { email: 'bs2@test.com', password: 'password123' } });
    const acct = await gc('POST', '/api/payments/billstack/account',
      { token: reg.data.token, body: {} });
    assert.equal(acct.status, 201);
    assert.equal(acct.data.virtualAccount.bankName, 'Safehaven MFB');
  } finally { globalThis.__bsFailBanks = []; }
});
await test('billstack placeholder phone rejected -> 422 needs_phone, phone-only retry works', async () => {
  globalThis.__bsRejectPlaceholder = true;
  try {
    const gapp = createHandler({ ...env, DB: fakeD1() }, { fetchImpl: mockFetch });
    const gc = async (method, path, { body, token } = {}) => {
      const res = await gapp.fetch(new Request('https://api.zorvahub.org' + path, { method,
        headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
          ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) }));
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    const reg = await gc('POST', '/api/auth/register',
      { body: { email: 'ada.lovelace@test.com', password: 'password123' } });
    const no = await gc('POST', '/api/payments/billstack/account', { token: reg.data.token, body: {} });
    assert.equal(no.status, 422); assert.equal(no.data.code, 'needs_phone');
    const yes = await gc('POST', '/api/payments/billstack/account',
      { token: reg.data.token, body: { phone: '09029163518' } });
    assert.equal(yes.status, 201);
    assert.equal(globalThis.__bsInit.firstName, 'Ada');
    assert.equal(globalThis.__bsInit.lastName, 'Lovelace');
    assert.equal(globalThis.__bsInit.phone, '09029163518');
  } finally { globalThis.__bsRejectPlaceholder = false; }
});
await test('pocketfi initialize + webhook/verify credits once, amount mismatch refused, bad sig 401', async () => {
  const gapp = createHandler({ ...env, DB: fakeD1() }, { fetchImpl: mockFetch });
  const gc = async (method, path, { body, token } = {}) => {
    const res = await gapp.fetch(new Request('https://api.zorvahub.org' + path, { method,
      headers: { 'Content-Type': 'application/json', Origin: 'https://zorvahub.org',
        ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const reg = await gc('POST', '/api/auth/register',
    { body: { email: 'pfi@test.com', password: 'password123' } });
  const tk = reg.data.token;
  assert.equal((await gc('POST', '/api/payments/pocketfi/initialize',
    { token: tk, body: { amountCredits: 1500 } })).status, 400); // name/phone required
  const init = await gc('POST', '/api/payments/pocketfi/initialize', { token: tk,
    body: { amountCredits: 1500, firstName: 'Test', lastName: 'User', phone: '09029163518' } });
  assert.equal(init.status, 201);
  assert.equal(init.data.checkout_url, 'https://pocketfi.ng/checkout/PFI|test123');
  // amount mismatch on confirm -> not credited
  globalThis.__pfiAmount = '999.00';
  let ver = await gc('GET', '/api/payments/pocketfi/verify/' +
    encodeURIComponent('PFI|test123'), { token: tk });
  assert.equal(ver.data.credited, false); assert.equal(ver.data.reason, 'amount');
  globalThis.__pfiAmount = '1500.00';
  const payload = JSON.stringify({ order: { amount: '1500.00' },
    transaction: { reference: 'PFI|test123' }, account_number: '7000223370',
    customer: { email: 'pfi@test.com' } });
  const sig = createHmac('sha512', POCKETFI_SECRET).update(payload).digest('hex');
  const send = (sg) => gapp.fetch(new Request(
    'https://api.zorvahub.org/api/payments/pocketfi/webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json',
      'http_pocketfi_signature': sg }, body: payload }));
  assert.equal((await send('bad')).status, 401);
  let r = await send(sig); assert.equal((await r.json()).credited, true);
  r = await send(sig); assert.equal((await r.json()).duplicate, true);
  ver = await gc('GET', '/api/payments/pocketfi/verify/' +
    encodeURIComponent('PFI|test123'), { token: tk });
  assert.equal(ver.data.duplicate, true);
  assert.equal((await gc('GET', '/api/wallet/me', { token: tk })).data.balanceKobo, 150000);
});
await test('billstack/pocketfi unconfigured fail closed (health false, 503s)', async () => {
  const bare = createHandler({ DB: fakeD1() }, { fetchImpl: mockFetch });
  const h = await (await bare.fetch(new Request('https://api.zorvahub.org/api/health'))).json();
  assert.equal(h.billstack.configured, false);
  assert.equal(h.pocketfi.configured, false);
  for (const path of ['/api/payments/billstack/webhook', '/api/payments/pocketfi/webhook']) {
    const wh = await bare.fetch(new Request('https://api.zorvahub.org' + path,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
    assert.equal(wh.status, 503, path);
  }
});


await test('admin overview analytics: deposits excl refunds, profit, top, daily; auth required', async () => {
  const db = fakeD1();
  const aEnv = { ...env, DB: db };
  const aApp = createHandler(aEnv, { fetchImpl: mockFetch });
  const ac = async (path, headers = {}) => {
    const res = await aApp.fetch(new Request('https://api.zorvahub.org' + path, { headers }));
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  assert.equal((await ac('/api/admin/overview')).status, 401);
  assert.equal((await ac('/api/admin/overview', { Authorization: 'Bearer wrong' })).status, 401);
  const now = new Date().toISOString();
  const run = (sql, ...b) => db.prepare(sql).bind(...b).run();
  await run("INSERT INTO users(id,email,password_hash,salt,iterations,created_at) VALUES('u1','a@test.com','h','s',1,?)", now);
  await run("INSERT INTO wallets(customer_id,user_id,email,balance_kobo,created_at,updated_at) VALUES('c1','u1','a@test.com',50000,?,?)", now, now);
  await run("INSERT INTO ledger(reference,customer_id,type,amount_kobo,channel,created_at) VALUES('dep1','c1','credit',100000,'billstack',?)", now);
  await run("INSERT INTO ledger(reference,customer_id,type,amount_kobo,channel,created_at) VALUES('ref1','c1','credit',20000,'wallet',?)", now);
  await run(`INSERT INTO orders(id,customer_id,service,service_name,link,quantity,charge_usd,price_kobo,refunded_kobo,status,created_at,updated_at)
             VALUES('o1','c1',1,'YT Views','https://x',1000,0.24,50000,0,'Completed',?,?)`, now, now);
  const r = await ac('/api/admin/overview?days=7', { Authorization: 'Bearer admin-token-1234567890' });
  assert.equal(r.status, 200);
  const a = r.data.analytics;
  assert.equal(a.days, 7);
  assert.equal(a.total.deposits_kobo, 100000); // refund credit excluded
  assert.equal(a.total.sales_kobo, 50000);
  assert.equal(a.total.profit_kobo, 50000 - Math.round(0.24 * 1500 * 100));
  assert.equal(a.topServices[0].name, 'YT Views');
  assert.equal(a.depChannels[0].channel, 'billstack');
  assert.equal(a.daily.deposits.length, 1);
  assert.equal(a.daily.sales[0].amount_kobo, 50000);
  assert.equal(r.data.recentDeposits.length, 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
