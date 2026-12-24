'use strict';
/**
 * Support ticket tests: unit (mock notifier) + integration (real backend,
 * Telegram unset = no-op). No real keys/money.
 * Run: node test/support-test.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {
  SupportTickets, faqAnswer, detectCategory, isAdminToken, CATEGORIES,
} = require('../support');
const { CHAINS } = require('../crypto');

const BACKEND_DIR = path.join(__dirname, '..');
const ADMIN_TOKEN = 'test-admin-token-0123456789abcdef';
const API_PORT = 4300;
const BASE = `http://127.0.0.1:${API_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0; let fail = 0; const lines = [];
async function check(name, fn) {
  try { await fn(); pass++; lines.push(`PASS  ${name}`); }
  catch (e) { fail++; lines.push(`FAIL  ${name} — ${e.message}`); }
}
function eq(a, b, m) { if (a !== b) throw new Error(`${m || 'mismatch'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
function ok(c, m) { if (!c) throw new Error(m || 'assertion failed'); }
async function throwsStatus(fn, status, m) {
  try { await fn(); } catch (e) { eq(e.status, status, m); return; }
  throw new Error(`${m}: expected throw ${status}`);
}

async function req(method, p, body, headers) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text }; }
  return { status: res.status, data };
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
  // ----- unit: FAQ content -----
  await check('FAQ: deposit answer covers exact amount + do-not-resend', async () => {
    const a = faqAnswer('deposit_not_reflecting');
    ok(/EXACT unique amount/.test(a), 'exact amount');
    ok(/Do NOT send the payment again/.test(a), 'do not resend');
    ok(/transaction hash/.test(a), 'asks tx hash');
  });

  await check('FAQ: fake-token answer lists every official USDT contract', async () => {
    const a = faqAnswer('fake_token');
    for (const c of Object.values(CHAINS)) ok(a.includes(c.contract), `${c.key} contract listed`);
    ok(/not credited/.test(a), 'no-credit policy');
  });

  await check('FAQ: wrong-network + refill answers state policy', async () => {
    ok(/NOT detected or credited automatically/.test(faqAnswer('wrong_network')), 'wrong network no auto-credit');
    ok(/cannot be reversed|can reverse/.test(faqAnswer('wrong_network')), 'irreversibility');
    ok(/refill/i.test(faqAnswer('order_drop_refill')), 'refill');
    ok(/do not place a new order/i.test(faqAnswer('order_drop_refill')), 'no overlapping order');
  });

  await check('category detection from free-text message', async () => {
    eq(detectCategory('I paid USDT but my deposit is not reflecting'), 'deposit_not_reflecting', 'deposit');
    eq(detectCategory('followers dropped, need refill'), 'order_drop_refill', 'drop');
    eq(detectCategory('I sent on the wrong network'), 'wrong_network', 'wrong network');
    eq(detectCategory('someone sent me a fake USDT token'), 'fake_token', 'fake');
    eq(detectCategory('hello there'), null, 'none');
  });

  await check('admin token check fail-closed + timing-safe path', async () => {
    eq(isAdminToken(ADMIN_TOKEN, ADMIN_TOKEN), true, 'correct');
    eq(isAdminToken('wrong-token-wrong-token', ADMIN_TOKEN), false, 'wrong');
    eq(isAdminToken(ADMIN_TOKEN, ''), false, 'unset configured');
    eq(isAdminToken(ADMIN_TOKEN, 'short'), false, 'short configured');
    eq(isAdminToken('', ADMIN_TOKEN), false, 'empty provided');
    eq(isAdminToken(undefined, ADMIN_TOKEN), false, 'missing provided');
  });

  // ----- unit: store + notifier + rate limit -----
  const unitDir = path.join(BACKEND_DIR, 'data-test-support-unit');
  fs.rmSync(unitDir, { recursive: true, force: true });
  const sent = [];
  const support = new SupportTickets({
    dataDir: unitDir,
    notifier: { enabled: true, notify: async (t) => { sent.push(t); return { sent: true }; } },
    rateLimitPerHour: 2,
  });

  let unitTicket;
  await check('create ticket: id, priority, auto-reply, telegram alert, persisted', async () => {
    unitTicket = await support.createTicket({
      name: 'Test User', email: 'Test@Example.com', orderId: 'ZRV-123',
      category: 'deposit_not_reflecting',
      message: 'I sent USDT an hour ago and balance has not changed',
    });
    ok(/^ZRV-SUP-[0-9A-F]{16}$/.test(unitTicket.id), 'ticket id format');
    eq(unitTicket.priority, 'high', 'deposit = high priority');
    eq(unitTicket.status, 'open', 'open');
    eq(unitTicket.email, 'test@example.com', 'email normalised');
    ok(unitTicket.autoReply.includes('EXACT unique amount'), 'auto-reply attached');
    eq(unitTicket.messages.length, 2, 'customer + system messages');
    eq(sent.length, 1, 'telegram alert sent');
    ok(sent[0].includes(unitTicket.id), 'alert carries ticket id');
    const raw = JSON.parse(fs.readFileSync(path.join(unitDir, 'support-tickets.json'), 'utf8'));
    ok(raw.tickets[unitTicket.id], 'persisted to support-tickets.json');
  });

  await check('validation: bad email/category/message/honeypot rejected', async () => {
    await throwsStatus(() => support.createTicket(
      { name: 'A', email: 'nope', message: 'hello there friend' }), 400, 'bad email');
    await throwsStatus(() => support.createTicket(
      { name: 'A', email: 'a@b.com', category: 'nonsense', message: 'hello there friend' }), 400, 'bad category');
    await throwsStatus(() => support.createTicket(
      { name: 'A', email: 'a@b.com', message: 'hi' }), 400, 'short message');
    await throwsStatus(() => support.createTicket(
      { name: 'A', email: 'a@b.com', message: 'hello there friend', website: 'spam' }), 400, 'honeypot');
  });

  await check('rate limit per email (429 after limit)', async () => {
    await support.createTicket({ name: 'T', email: 'test@example.com', message: 'second ticket here' });
    await throwsStatus(() => support.createTicket(
      { name: 'T', email: 'test@example.com', message: 'third ticket here' }), 429, 'rate limited');
  });

  await check('customer lookup needs id + matching email', async () => {
    ok(support.getTicketForCustomer(unitTicket.id, 'TEST@example.com'), 'match (case-insensitive)');
    eq(support.getTicketForCustomer(unitTicket.id, 'other@example.com'), null, 'wrong email hidden');
    eq(support.getTicketForCustomer('ZRV-SUP-00000000', 'test@example.com'), null, 'unknown id');
  });

  await check('admin list filters + reply/status flow', async () => {
    const all = support.adminList({});
    ok(all.total >= 2, 'list total');
    eq(support.adminList({ status: 'open' }).total, all.total, 'all open');
    eq(support.adminList({ category: 'deposit' }).total, 1, 'category alias filter');
    const replied = await support.adminUpdate(unitTicket.id, { message: 'Checked — credited now.' });
    eq(replied.status, 'answered', 'reply -> answered');
    ok(replied.firstResponseAt, 'first response stamped');
    eq(replied.messages[replied.messages.length - 1].from, 'support', 'support message stored');
    const resolved = await support.adminUpdate(unitTicket.id, { status: 'resolved' });
    eq(resolved.status, 'resolved', 'resolved');
    ok(resolved.resolvedAt, 'resolved stamped');
    await throwsStatus(() => support.adminUpdate('ZRV-SUP-00000000', { message: 'x' }), 404, 'unknown ticket');
    await throwsStatus(() => support.adminUpdate(unitTicket.id, { status: 'bogus' }), 400, 'bad status');
    await throwsStatus(() => support.adminUpdate(unitTicket.id, {}), 400, 'empty update');
  });

  // ----- integration -----
  const dataDir = path.join(BACKEND_DIR, 'data-test-support');
  fs.rmSync(dataDir, { recursive: true, force: true });
  await startBackend({
    PORT: String(API_PORT), DATA_DIR: dataDir, ADMIN_TOKEN,
    SUPPLIER_API_KEY: '', PAYSTACK_SECRET_KEY: '',
    TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '',
    ZORVA_USDT_BEP20_ADDRESS: '', ZORVA_USDT_SOLANA_ADDRESS: '',
  });

  await check('health: support categories + admin configured, no token leaked', async () => {
    const r = await req('GET', '/api/health');
    eq(r.status, 200, 'status');
    eq(r.data.support.adminConfigured, true, 'admin configured');
    ok(r.data.support.categories.includes('fake_token'), 'categories listed');
    ok(!JSON.stringify(r.data).includes(ADMIN_TOKEN), 'admin token not leaked');
  });

  let ticketId;
  await check('POST /api/support/tickets creates + auto-replies (category detected)', async () => {
    const r = await req('POST', '/api/support/tickets', {
      name: 'Ada', email: 'ada@example.com', category: 'other',
      message: 'I sent 10.437 USDT but my deposit is not reflecting in wallet',
    });
    eq(r.status, 201, 'status');
    eq(r.data.category, 'deposit_not_reflecting', 'category auto-detected');
    ok(r.data.autoReply.length > 100, 'auto-reply present');
    ticketId = r.data.id;
  });

  await check('GET ticket by id+email; wrong email 404', async () => {
    const good = await req('GET', `/api/support/tickets/${ticketId}?email=ada@example.com`);
    eq(good.status, 200, 'found'); eq(good.data.status, 'open', 'open');
    const bad = await req('GET', `/api/support/tickets/${ticketId}?email=evil@example.com`);
    eq(bad.status, 404, 'wrong email 404');
  });

  await check('admin endpoints: no/wrong token 401, correct token works', async () => {
    eq((await req('GET', '/api/admin/support/tickets')).status, 401, 'no token');
    eq((await req('GET', '/api/admin/support/tickets', undefined,
      { Authorization: 'Bearer wrong-token-wrong-token' })).status, 401, 'wrong token');
    const list = await req('GET', '/api/admin/support/tickets?status=open', undefined,
      { Authorization: `Bearer ${ADMIN_TOKEN}` });
    eq(list.status, 200, 'list ok'); eq(list.data.total, 1, 'one open ticket');
  });

  await check('PATCH admin reply -> answered, customer sees it', async () => {
    const r = await req('PATCH', `/api/admin/support/tickets/${ticketId}`,
      { message: 'We traced it — crediting now.' },
      { Authorization: `Bearer ${ADMIN_TOKEN}` });
    eq(r.status, 200, 'status'); eq(r.data.status, 'answered', 'answered');
    const view = await req('GET', `/api/support/tickets/${ticketId}?email=ada@example.com`);
    ok(view.data.messages.some((m) => m.from === 'support'), 'customer sees support reply');
  });

  await check('bad ticket input -> 400 over HTTP', async () => {
    eq((await req('POST', '/api/support/tickets',
      { name: 'A', email: 'nope', message: 'hello there friend' })).status, 400, 'bad email');
  });

  ok(Object.keys(CATEGORIES).length >= 7, 'categories defined');
  console.log(`\n${lines.join('\n')}\n\n${pass} passed, ${fail} failed.`);
  return fail;
}

main()
  .then(async (f) => {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    await sleep(300);
    process.exit(f ? 1 : 0);
  })
  .catch(async (err) => {
    console.error('Test runner crashed:', err);
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    await sleep(300);
    process.exit(2);
  });
