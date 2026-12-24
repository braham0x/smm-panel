'use strict';
/**
 * Crypto USDT BEP-20 tests: mocked BSC RPC only, no live calls, no real
 * address/money. Covers unique-amount invoices, expiry, Transfer matching,
 * 15-confirmation wait, idempotent credit, wrong amount ignored, RPC
 * failover, Telegram notify, and the HTTP routes end-to-end.
 * Run: node test/crypto-test.js
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { CryptoPayments, CHAINS, USDT_BEP20_CONTRACT, TRANSFER_TOPIC, padTopicAddress } = require('../crypto');
const { WalletStore } = require('../wallet');

const BACKEND_DIR = path.join(__dirname, '..');
const RECEIVE = '0x1111111111111111111111111111111111111111';
const SENDER = '0x2222222222222222222222222222222222222222';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0; let fail = 0; const lines = [];
async function check(name, fn) {
  try { await fn(); pass++; lines.push(`PASS  ${name}`); }
  catch (e) { fail++; lines.push(`FAIL  ${name} — ${e.message}`); }
}
function eq(a, b, m) { if (a !== b) throw new Error(`${m || 'mismatch'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
function ok(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// Fake chain: mutable latest block + logs.
function makeChain(startBlock = 100000) {
  const chain = { latest: startBlock, logs: [], calls: [] };
  chain.addTransfer = ({ amountMilliUsd, block, txHash, to = RECEIVE, logIndex = 0,
    decimals = 18, contract = USDT_BEP20_CONTRACT }) => {
    chain.logs.push({
      address: contract,
      topics: [TRANSFER_TOPIC, padTopicAddress(SENDER), padTopicAddress(to)],
      data: '0x' + (BigInt(amountMilliUsd) * 10n ** BigInt(decimals - 3)).toString(16),
      blockNumber: '0x' + block.toString(16),
      transactionHash: txHash,
      logIndex: '0x' + logIndex.toString(16),
    });
  };
  chain.fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    chain.calls.push({ url, method: body.method, params: body.params });
    let result;
    if (body.method === 'eth_blockNumber') {
      result = '0x' + chain.latest.toString(16);
    } else if (body.method === 'eth_getLogs') {
      const f = body.params[0];
      const from = Number(BigInt(f.fromBlock)); const to = Number(BigInt(f.toBlock));
      // Emulate topic filtering like a real node.
      result = chain.logs.filter((l) => {
        const b = Number(BigInt(l.blockNumber));
        return b >= from && b <= to &&
          l.address.toLowerCase() === f.address.toLowerCase() &&
          l.topics[0] === f.topics[0] &&
          (!f.topics[2] || l.topics[2] === f.topics[2]);
      });
    } else throw new Error('unexpected RPC method ' + body.method);
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
  };
  return chain;
}

function freshDir(name) {
  const dir = path.join(BACKEND_DIR, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function main() {
  // ---------- invoice creation ----------
  await check('invoice: unique suffix amount, 30min expiry, address/contract', async () => {
    const dir = freshDir('data-test-crypto-unit');
    const cp = new CryptoPayments({
      dataDir: dir, receiveAddress: RECEIVE,
      walletStore: new WalletStore(dir), fetchImpl: makeChain().fetchImpl,
      usdNgnRate: 1500, randomSuffix: () => 437,
    });
    const inv = cp.createInvoice({ customerId: 'u1', email: 'u1@x.com', amountUsd: 10 });
    eq(inv.amountUsdt, '10.437', 'exact amount');
    eq(inv.creditNgn, 15000, 'credit ngn = $10 x 1500');
    eq(inv.payToAddress, RECEIVE, 'pay to');
    eq(inv.contract, USDT_BEP20_CONTRACT, 'usdt contract');
    eq(inv.status, 'pending', 'status');
    eq(Date.parse(inv.expiresAt) - Date.parse(inv.createdAt), 30 * 60 * 1000, 'expiry 30m');
    ok(fs.existsSync(path.join(dir, 'crypto-invoices.json')), 'persisted');
  });

  await check('invoice: same base amount gets different suffix (collision retry)', async () => {
    const dir = freshDir('data-test-crypto-unit2');
    let seq = [437, 437, 512];
    const cp = new CryptoPayments({
      dataDir: dir, receiveAddress: RECEIVE,
      walletStore: new WalletStore(dir), fetchImpl: makeChain().fetchImpl,
      randomSuffix: () => seq.shift() ?? 999,
    });
    const a = cp.createInvoice({ customerId: 'u1', amountUsd: 10 });
    const b = cp.createInvoice({ customerId: 'u2', amountUsd: 10 });
    eq(a.amountUsdt, '10.437', 'first');
    eq(b.amountUsdt, '10.512', 'second differs');
  });

  await check('invoice: amountNgn converts; unconfigured/bad amounts rejected', async () => {
    const dir = freshDir('data-test-crypto-unit3');
    const cp = new CryptoPayments({
      dataDir: dir, receiveAddress: RECEIVE,
      walletStore: new WalletStore(dir), fetchImpl: makeChain().fetchImpl,
      usdNgnRate: 1500, randomSuffix: () => 1,
    });
    const inv = cp.createInvoice({ customerId: 'u1', amountNgn: 15000 });
    eq(inv.amountUsdt, '10.001', 'ngn->usd');
    eq(inv.creditKobo, 1500000, 'credit kobo');
    const off = new CryptoPayments({
      dataDir: dir, receiveAddress: '', walletStore: new WalletStore(dir),
    });
    eq(off.configured, false, 'unconfigured');
    let status = 0;
    try { off.createInvoice({ customerId: 'u1', amountUsd: 10 }); } catch (e) { status = e.status; }
    eq(status, 503, '503 when no address');
    status = 0;
    try { cp.createInvoice({ customerId: 'u1', amountUsd: 0.5 }); } catch (e) { status = e.status; }
    eq(status, 400, 'below $1 min');
  });

  await check('invoice expires after 30 minutes', async () => {
    const dir = freshDir('data-test-crypto-unit4');
    let t = Date.now();
    const cp = new CryptoPayments({
      dataDir: dir, receiveAddress: RECEIVE,
      walletStore: new WalletStore(dir), fetchImpl: makeChain().fetchImpl,
      now: () => t, randomSuffix: () => 7,
    });
    const inv = cp.createInvoice({ customerId: 'u1', amountUsd: 5 });
    t += 31 * 60 * 1000;
    eq(cp.getInvoice(inv.id).status, 'expired', 'expired');
  });

  // ---------- poller: match, confirmations, credit, idempotency ----------
  await check('poller: detects exact transfer, waits 15 confs, credits once', async () => {
    const dir = freshDir('data-test-crypto-poll');
    const chain = makeChain(100000);
    const walletStore = new WalletStore(dir);
    const notes = [];
    const cp = new CryptoPayments({
      dataDir: dir, receiveAddress: RECEIVE, walletStore,
      notifier: { enabled: true, notify: async (t) => { notes.push(t); return { sent: true }; } },
      fetchImpl: chain.fetchImpl, usdNgnRate: 1500, randomSuffix: () => 437,
      confirmations: 15,
    });
    const inv = cp.createInvoice({ customerId: 'u1', email: 'u1@x.com', amountUsd: 10 });
    // Wrong amount + right amount to wrong address: both ignored.
    chain.addTransfer({ amountMilliUsd: 10000, block: 100001, txHash: '0xwrongamt' });
    chain.addTransfer({ amountMilliUsd: 10437, block: 100001, txHash: '0xwrongaddr', to: SENDER });
    chain.latest = 100005;
    let r = await cp.pollOnce();
    eq(r.detected, 0, 'no false detection');
    eq(cp.getInvoice(inv.id).status, 'pending', 'still pending');

    // Exact payment lands at block 100006.
    chain.addTransfer({ amountMilliUsd: 10437, block: 100006, txHash: '0xgoodtx' });
    chain.latest = 100010; // 5 confirmations
    r = await cp.pollOnce();
    eq(r.detected, 1, 'detected');
    eq(r.credited, 0, 'not credited before 15 confs');
    eq(cp.getInvoice(inv.id).status, 'detected', 'detected status');
    eq(cp.getInvoice(inv.id).confirmationsSeen, 5, 'conf count');
    eq(walletStore.getWallet('u1'), null, 'no wallet credit yet');

    chain.latest = 100020; // 15 confirmations (100020-100006+1)
    r = await cp.pollOnce();
    eq(r.credited, 1, 'credited at 15 confs');
    eq(cp.getInvoice(inv.id).status, 'paid', 'paid');
    eq(walletStore.getWallet('u1').balanceKobo, 1500000, '₦15,000 credited');
    eq(walletStore.getWallet('u1').transactions[0].channel, 'crypto_usdt_bep20', 'channel');
    ok(notes.some((n) => n.includes('detected')), 'telegram detected');
    ok(notes.some((n) => n.includes('funded by crypto')), 'telegram credited');

    // Re-poll + replayed log: never double-credit.
    chain.latest = 100030;
    await cp.pollOnce();
    eq(walletStore.getWallet('u1').balanceKobo, 1500000, 'no double credit');
    eq(walletStore.getWallet('u1').transactions.length, 1, 'one ledger entry');
    // getLogs filter shape: USDT contract + Transfer topic + padded address.
    const gl = chain.calls.find((c) => c.method === 'eth_getLogs');
    eq(gl.params[0].address, USDT_BEP20_CONTRACT, 'log contract');
    eq(gl.params[0].topics[0], TRANSFER_TOPIC, 'log topic0');
    eq(gl.params[0].topics[2], padTopicAddress(RECEIVE), 'log topic2 = receive addr');
  });

  await check('poller: late payment after expiry still credits (paidLate)', async () => {
    const dir = freshDir('data-test-crypto-late');
    const chain = makeChain(200000);
    let t = Date.now();
    const walletStore = new WalletStore(dir);
    const cp = new CryptoPayments({
      dataDir: dir, receiveAddress: RECEIVE, walletStore,
      fetchImpl: chain.fetchImpl, now: () => t, randomSuffix: () => 9,
      confirmations: 15,
    });
    const inv = cp.createInvoice({ customerId: 'u9', amountUsd: 2 });
    t += 40 * 60 * 1000; // past expiry
    chain.addTransfer({ amountMilliUsd: 2009, block: 200001, txHash: '0xlate' });
    chain.latest = 200020;
    const r = await cp.pollOnce();
    eq(r.credited, 1, 'credited late');
    const after = cp.getInvoice(inv.id);
    eq(after.status, 'paid', 'paid');
    eq(after.paidLate, true, 'flagged late');
  });

  await check('RPC failover: first endpoint down, second answers', async () => {
    const dir = freshDir('data-test-crypto-rpc');
    const chain = makeChain(300000);
    const cp = new CryptoPayments({
      dataDir: dir, receiveAddress: RECEIVE, walletStore: new WalletStore(dir),
      rpcUrls: ['https://down.example', 'https://up.example'],
      fetchImpl: async (url, init) => {
        if (url.includes('down')) throw new Error('connect refused');
        return chain.fetchImpl(url, init);
      },
    });
    eq(Number(BigInt(await cp.rpc(cp.chains.bep20, 'eth_blockNumber', []))),
      300000, 'failover works');
  });

  // ---------- multi-chain: Polygon / Solana ----------
  await check('contracts: verified addresses + decimals per chain', async () => {
    eq(CHAINS.polygon.contract, '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', 'polygon usdt');
    eq(CHAINS.base, undefined, 'base removed');
    eq(CHAINS.solana.contract, 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'solana mint');
    eq(CHAINS.bep20.decimals, 18, 'bsc 18dp');
    eq(CHAINS.polygon.decimals, 6, 'polygon 6dp');
    eq(CHAINS.solana.decimals, 6, 'solana 6dp');
  });

  await check('polygon: EVM fallback address, 6dp match, 64 confs; base rejected', async () => {
    const dir = freshDir('data-test-crypto-evm');
    const poly = makeChain(500000);
    const walletStore = new WalletStore(dir);
    const cp = new CryptoPayments({
      dataDir: dir, addresses: { bep20: RECEIVE }, walletStore,
      chains: { polygon: { rpcUrls: ['https://poly.mock'], confirmations: 64 } },
      fetchImpl: poly.fetchImpl,
      usdNgnRate: 1500, randomSuffix: () => 250,
    });
    const pi = cp.createInvoice({ customerId: 'p1', amountUsd: 10, network: 'polygon' });
    eq(pi.amountUsdt, '10.250', 'polygon amount');
    eq(pi.payToAddress, RECEIVE, 'polygon fallback addr');
    eq(pi.confirmationsRequired, 64, 'polygon confs');
    let baseStatus = 0;
    try { cp.createInvoice({ customerId: 'b1', amountUsd: 10, network: 'base' }); }
    catch (e) { baseStatus = e.status; }
    eq(baseStatus, 400, 'base network rejected');
    poly.addTransfer({ amountMilliUsd: 10250, block: 500001, txHash: '0xpoly',
      decimals: 6, contract: CHAINS.polygon.contract });
    poly.latest = 500010; // polygon < 64 confirmations
    let r = await cp.pollOnce();
    eq(r.perChain.polygon.credited, 0, 'polygon waiting');
    eq(cp.getInvoice(pi.id).status, 'detected', 'polygon detected');
    poly.latest = 500070;
    r = await cp.pollOnce('polygon');
    eq(r.credited, 1, 'polygon credited at 64');
    eq(walletStore.getWallet('p1').balanceKobo, 1500000, 'p1 balance');
    eq(walletStore.getWallet('p1').transactions[0].channel, 'crypto_usdt_polygon', 'channel');
  });

  await check('solana: token-account signatures, delta parse, finalized credit', async () => {
    const dir = freshDir('data-test-crypto-sol');
    const OWNER = '11111111111111111111111111111111';
    const ATA = '22222222222222222222222222222222';
    let sigs = [];
    const txs = {};
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      let result;
      if (body.method === 'getTokenAccountsByOwner') {
        eq(body.params[0], OWNER, 'owner'); eq(body.params[1].mint, CHAINS.solana.contract, 'mint');
        result = { value: [{ pubkey: ATA }] };
      } else if (body.method === 'getSlot') result = 900100;
      else if (body.method === 'getSignaturesForAddress') {
        eq(body.params[0], ATA, 'signatures for ATA');
        result = sigs;
      } else if (body.method === 'getTransaction') result = txs[body.params[0]];
      else throw new Error('unexpected ' + body.method);
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
    };
    const walletStore = new WalletStore(dir);
    const cp = new CryptoPayments({
      dataDir: dir, addresses: { solana: OWNER }, walletStore, fetchImpl,
      usdNgnRate: 1500, randomSuffix: () => 333,
    });
    const inv = cp.createInvoice({ customerId: 's1', amountUsd: 10, network: 'solana' });
    eq(inv.amountUsdt, '10.333', 'sol amount');
    eq(inv.payToAddress, OWNER, 'sol pay to');
    let r = await cp.pollOnce();
    eq(r.credited, 0, 'nothing yet');
    // Incoming 10.333 USDT (6dp): post-pre delta on our ATA.
    sigs = [{ signature: 'sigGood', slot: 900050, err: null, confirmationStatus: 'finalized' },
            { signature: 'sigWrongAmt', slot: 900040, err: null, confirmationStatus: 'finalized' }];
    const mkTx = (post) => ({
      meta: { err: null,
        preTokenBalances: [{ accountIndex: 1, mint: CHAINS.solana.contract,
          uiTokenAmount: { amount: '5000000', decimals: 6 } }],
        postTokenBalances: [{ accountIndex: 1, mint: CHAINS.solana.contract,
          uiTokenAmount: { amount: String(post), decimals: 6 } }] },
      transaction: { message: { accountKeys: [{ pubkey: 'sender' }, { pubkey: ATA }] } },
    });
    txs.sigWrongAmt = mkTx(5000000 + 10000000); // +10.000 wrong amount
    txs.sigGood = mkTx(5000000 + 10333000);     // +10.333 exact
    r = await cp.pollOnce();
    eq(r.perChain.solana.detected, 1, 'exact detected only');
    eq(r.perChain.solana.credited, 1, 'finalized credited');
    eq(cp.getInvoice(inv.id).status, 'paid', 'paid');
    eq(walletStore.getWallet('s1').balanceKobo, 1500000, 's1 balance');
    eq(walletStore.getWallet('s1').transactions[0].channel, 'crypto_usdt_solana', 'channel');
    r = await cp.pollOnce(); // until=lastSignature: mock returns same, still no double
    eq(walletStore.getWallet('s1').balanceKobo, 1500000, 'no double credit');
  });

  await check('network validation: unknown 400, unconfigured solana 503', async () => {
    const dir = freshDir('data-test-crypto-net');
    const cp = new CryptoPayments({
      dataDir: dir, addresses: { bep20: RECEIVE }, walletStore: new WalletStore(dir),
      fetchImpl: makeChain().fetchImpl,
    });
    let s1 = 0; let s2 = 0;
    try { cp.createInvoice({ customerId: 'u', amountUsd: 5, network: 'tron' }); } catch (e) { s1 = e.status; }
    try { cp.createInvoice({ customerId: 'u', amountUsd: 5, network: 'solana' }); } catch (e) { s2 = e.status; }
    eq(s1, 400, 'unknown network'); eq(s2, 503, 'solana not configured');
    eq(cp.configuredNetworks().map((n) => n.network).join(','), 'bep20,polygon',
      'evm networks via fallback');
  });

  // ---------- integration: HTTP routes + mock RPC server ----------
  const chain = makeChain(400000);
  const rpcServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const fake = await chain.fetchImpl('http://mock', { body: raw });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(await fake.json()));
    });
  });
  await new Promise((r) => rpcServer.listen(4201, '127.0.0.1', r));
  const dataDir = freshDir('data-test-crypto-http');
  const child = spawn('node', [path.join(BACKEND_DIR, 'server.js')], {
    env: {
      ...process.env, PORT: '4200', DATA_DIR: dataDir,
      ZORVA_USDT_BEP20_ADDRESS: RECEIVE,
      ZORVA_USDT_SOLANA_ADDRESS: '',
      BSC_RPC_URLS: 'http://127.0.0.1:4201',
      POLYGON_RPC_URLS: 'http://127.0.0.1:4201',
      CRYPTO_POLL_INTERVAL_MS: '1000', CRYPTO_CONFIRMATIONS: '15',
      SUPPLIER_API_KEY: '', PAYSTACK_SECRET_KEY: '',
      TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const BASE = 'http://127.0.0.1:4200';
  const req = async (method, p, body) => {
    const res = await fetch(BASE + p, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  try {
    for (let i = 0; i < 50 && !out.includes('watcher on'); i++) await sleep(100);
    ok(out.includes('listening on'), 'backend started: ' + out);
    ok(out.includes('watcher on'), 'poller started: ' + out);

    let invoice;
    await check('HTTP: health crypto configured; create invoice route', async () => {
      const h = await req('GET', '/api/health');
      eq(h.data.crypto.configured, true, 'health crypto');
      eq(h.data.crypto.networks.map((n) => n.network).join(','), 'bep20,polygon',
        'health networks');
      const r = await req('POST', '/api/wallet/fund/crypto',
        { customerId: 'web1', email: 'web1@x.com', amountUsd: 10 });
      eq(r.status, 201, 'created');
      invoice = r.data;
      ok(/^10\.\d{3}$/.test(invoice.amountUsdt), 'unique amount shape ' + invoice.amountUsdt);
      eq(invoice.payToAddress, RECEIVE, 'pay to');
      const s = await req('GET', `/api/wallet/fund/crypto/${invoice.id}`);
      eq(s.data.status, 'pending', 'status pending');
      eq((await req('GET', '/api/wallet/fund/crypto/NOPE')).status, 404, 'unknown 404');
      eq((await req('POST', '/api/wallet/fund/crypto',
        { customerId: 'web1', amountUsd: 0 })).status, 400, 'bad amount 400');
    });

    await check('HTTP: payment auto-credits wallet with no manual step', async () => {
      const milli = Math.round(parseFloat(invoice.amountUsdt) * 1000);
      chain.addTransfer({ amountMilliUsd: milli, block: 400001, txHash: '0xhttptx' });
      chain.latest = 400020; // >=15 confirmations
      let status = ''; let last = null;
      for (let i = 0; i < 60; i++) {
        const s = await req('GET', `/api/wallet/fund/crypto/${invoice.id}`);
        last = s; status = s.data.status;
        if (status === 'paid') break;
        await sleep(250);
      }
      eq(status, 'paid', `invoice paid via poller (last=${JSON.stringify(last)} out=${out})`);
      const w = await req('GET', '/api/wallet/web1?email=web1@x.com');
      eq(w.data.balanceNgn, 15000, 'wallet ₦15,000');
    });
  } finally {
    child.kill('SIGTERM');
    rpcServer.close();
    await sleep(300);
  }

  console.log(`\n${lines.join('\n')}\n\n${pass} passed, ${fail} failed.`);
  return fail;
}

main()
  .then((f) => process.exit(f ? 1 : 0))
  .catch((err) => { console.error('Test runner crashed:', err); process.exit(2); });
