'use strict';
/**
 * Automated USDT wallet funding — BEP-20 (BSC), Polygon, Solana.
 *
 * No manual confirmation, no private key anywhere: only PUBLIC receive
 * addresses are configured, so this server can never move funds.
 *
 * How a payment is matched to a customer when everyone pays the same
 * address: UNIQUE EXACT AMOUNT. Fund $10 -> invoice says pay exactly
 * 10.437 USDT (base + random 0.001–0.999 suffix, unique per chain).
 * A poller watches each configured chain; exact-amount transfer ->
 * wait that chain's confirmations -> credit wallet (idempotent by
 * tx hash) + Telegram alert. Invoices: data/crypto-invoices.json.
 *
 * Verified USDT contracts (2026-12-23):
 *  - BSC BEP-20: 0x55d398326f99059fF775485246999027B3197955 (18 dp)
 *  - Polygon:    0xc2132D05D31c914a87C6611C10748AEb04B58e8F (6 dp;
 *                canonical Polygon USDT, symbol now USDT0 since Aug 2025)
 *  - Solana:     Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB (6 dp,
 *                mint listed on tether.to/en/supported-protocols)
 */

const fs = require('node:fs');
const path = require('node:path');
const nodeCrypto = require('node:crypto');

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const CHAINS = {
  bep20: {
    key: 'bep20', label: 'BEP-20 (BSC)', type: 'evm',
    contract: '0x55d398326f99059fF775485246999027B3197955', decimals: 18,
    confirmations: 15, lookbackBlocks: 1200, chunkBlocks: 500,
    rpcUrls: [
      'https://bsc-dataseed.binance.org',
      'https://bsc-dataseed1.defibit.io',
      'https://bsc-dataseed.ninicoin.io',
    ],
  },
  polygon: {
    key: 'polygon', label: 'Polygon', type: 'evm',
    contract: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6,
    confirmations: 64, lookbackBlocks: 3600, chunkBlocks: 500,
    rpcUrls: [
      'https://polygon-rpc.com',
      'https://polygon.drpc.org',
      'https://1rpc.io/matic',
    ],
  },
  solana: {
    key: 'solana', label: 'Solana', type: 'solana',
    contract: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6,
    // Solana: require 'finalized' commitment (~32 slots) before credit.
    confirmations: 32, lookbackBlocks: 0, chunkBlocks: 0,
    rpcUrls: [
      'https://api.mainnet-beta.solana.com',
      'https://solana-rpc.publicnode.com',
    ],
  },
};
const NETWORK_ALIASES = {
  bep20: 'bep20', bsc: 'bep20', bnb: 'bep20', 'bnb smart chain': 'bep20',
  polygon: 'polygon', matic: 'polygon', pol: 'polygon',
  solana: 'solana', sol: 'solana', spl: 'solana',
};
function normalizeNetwork(v) {
  if (!v) return 'bep20';
  return NETWORK_ALIASES[String(v).trim().toLowerCase()] || null;
}

function isValidEvmAddress(a) {
  return typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a.trim());
}
function isValidSolanaAddress(a) {
  return typeof a === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a.trim());
}
function normEvm(a) { return a.trim().toLowerCase(); }
function padTopicAddress(a) { return '0x' + '0'.repeat(24) + normEvm(a).slice(2); }
// milli-USD (3 dp) -> token smallest unit for a chain's decimals, BigInt.
function milliUsdToRaw(milli, decimals) {
  return BigInt(milli) * (10n ** BigInt(decimals - 3));
}
function formatUsdt(milli) {
  return `${Math.floor(milli / 1000)}.${String(milli % 1000).padStart(3, '0')}`;
}

class CryptoStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'crypto-invoices.json');
    fs.mkdirSync(dataDir, { recursive: true });
  }
  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (d && typeof d === 'object') {
        d.invoices = d.invoices || {};
        d.chains = d.chains || {};
        // Migrate pre-multi-chain state.
        if (d.lastScannedBlock !== undefined && d.lastScannedBlock !== null &&
            !d.chains.bep20) {
          d.chains.bep20 = { lastScannedBlock: d.lastScannedBlock };
        }
        delete d.lastScannedBlock;
        return d;
      }
    } catch { /* fresh */ }
    return { invoices: {}, chains: {} };
  }
  save(state) {
    // Merge with on-disk state: the async poller holds a snapshot across
    // RPC awaits, and an invoice created meanwhile must not be overwritten
    // when the poller saves. Invoices/chains in `state` win; ones only on
    // disk (created after the snapshot) are preserved.
    let disk = { invoices: {}, chains: {} };
    try { disk = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* none */ }
    const merged = {
      invoices: { ...(disk.invoices || {}), ...(state.invoices || {}) },
      chains: { ...(disk.chains || {}), ...(state.chains || {}) },
    };
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
    fs.renameSync(tmp, this.file);
    state.invoices = merged.invoices;
    state.chains = merged.chains;
  }
}

class CryptoPayments {
  /**
   * options.addresses: {bep20, polygon, solana} public receive addrs.
   * EVM chains share one wallet address: polygon falls back to the
   * bep20 address when not set separately. Legacy options.receiveAddress
   * (= bep20) and options.rpcUrls / options.confirmations (bep20) still work.
   * options.chains: per-chain overrides {polygon:{rpcUrls,confirmations}}.
   */
  constructor({
    dataDir, addresses = {}, receiveAddress, walletStore, notifier,
    rpcUrls, confirmations, chains: chainOverrides = {},
    expiryMinutes = 30, pollIntervalMs = 15000, usdNgnRate = 1500,
    fetchImpl, now = () => Date.now(), randomSuffix,
  } = {}) {
    this.store = new CryptoStore(dataDir);
    this.walletStore = walletStore;
    this.notifier = notifier || { enabled: false, notify: async () => ({ sent: false }) };
    this.expiryMs = Math.max(1, expiryMinutes) * 60 * 1000;
    this.pollIntervalMs = Math.max(1000, pollIntervalMs | 0);
    this.usdNgnRate = usdNgnRate;
    this.fetchImpl = fetchImpl || fetch;
    this.now = now;
    this.randomSuffix = randomSuffix || (() => 1 + nodeCrypto.randomInt(999));
    this._timer = null;
    this._polling = false;

    const evmFallback = addresses.bep20 || receiveAddress || '';
    this.chains = {};
    for (const [key, def] of Object.entries(CHAINS)) {
      const ov = chainOverrides[key] || {};
      let addr = addresses[key] || '';
      if (!addr && def.type === 'evm') addr = evmFallback;
      if (def.type === 'evm') addr = isValidEvmAddress(addr) ? normEvm(addr) : '';
      else addr = isValidSolanaAddress(addr) ? addr.trim() : '';
      this.chains[key] = {
        ...def,
        address: addr,
        rpcUrls: (ov.rpcUrls && ov.rpcUrls.length ? ov.rpcUrls
          : (key === 'bep20' && rpcUrls && rpcUrls.length ? rpcUrls : def.rpcUrls))
          .filter(Boolean),
        confirmations: Math.max(1,
          (ov.confirmations ?? (key === 'bep20' ? confirmations : undefined) ??
            def.confirmations) | 0),
      };
    }
    // Legacy accessors (bep20).
    this.receiveAddress = this.chains.bep20.address;
    this.confirmations = this.chains.bep20.confirmations;
    this.rpcUrls = this.chains.bep20.rpcUrls;
  }

  get configured() {
    return Object.values(this.chains).some((c) => c.address);
  }
  configuredNetworks() {
    return Object.values(this.chains)
      .filter((c) => c.address)
      .map((c) => ({ network: c.key, label: c.label, contract: c.contract }));
  }

  // ---------- invoices ----------

  createInvoice({ customerId, email, amountUsd, amountNgn, network }) {
    const chainKey = normalizeNetwork(network);
    if (!chainKey) {
      throw Object.assign(new Error(
        `Unknown network "${network}". Use bep20, polygon or solana.`), { status: 400 });
    }
    const chain = this.chains[chainKey];
    if (!chain.address) {
      throw Object.assign(new Error(
        `Crypto payments on ${chain.label} not configured: set its receive address on the backend.`),
        { status: 503 });
    }
    let baseUsd; let creditKobo;
    if (amountUsd !== undefined && amountUsd !== null && amountUsd !== '') {
      baseUsd = Number(amountUsd);
      if (!Number.isFinite(baseUsd) || baseUsd <= 0) {
        throw Object.assign(new Error('amountUsd must be a positive number.'), { status: 400 });
      }
      baseUsd = Math.round(baseUsd * 100) / 100;
      creditKobo = Math.round(baseUsd * this.usdNgnRate * 100);
    } else if (amountNgn !== undefined && amountNgn !== null && amountNgn !== '') {
      const ngn = Number(amountNgn);
      if (!Number.isFinite(ngn) || ngn <= 0) {
        throw Object.assign(new Error('amountNgn must be a positive number.'), { status: 400 });
      }
      baseUsd = Math.round((ngn / this.usdNgnRate) * 100) / 100;
      creditKobo = Math.round(ngn * 100);
    } else {
      throw Object.assign(new Error('amountUsd (or amountNgn) is required.'), { status: 400 });
    }
    if (baseUsd < 1 || baseUsd > 10000) {
      throw Object.assign(new Error('Crypto fund amount must be between $1 and $10,000.'), { status: 400 });
    }

    const state = this.store.load();
    this._expireOld(state);
    const pendingMine = Object.values(state.invoices)
      .filter((i) => i.customerId === customerId && i.status === 'pending').length;
    if (pendingMine >= 10) {
      throw Object.assign(new Error('Too many pending crypto invoices. Pay or let one expire first.'), { status: 429 });
    }
    // Unique exact amount per chain; suffix reserved 24h past expiry so a
    // late payment can never match a newer invoice.
    const reserved = new Set(
      Object.values(state.invoices)
        .filter((i) => (i.chain || 'bep20') === chainKey && i.status !== 'paid' &&
          this.now() - i.createdAtMs < 24 * 3600 * 1000)
        .map((i) => i.amountMilliUsd));
    const baseMilli = Math.round(baseUsd * 1000);
    let suffix = null;
    for (let tries = 0; tries < 200 && suffix === null; tries++) {
      const s = this.randomSuffix();
      if (s >= 1 && s <= 999 && !reserved.has(baseMilli + s)) suffix = s;
    }
    if (suffix === null) {
      for (let s = 1; s <= 999; s++) {
        if (!reserved.has(baseMilli + s)) { suffix = s; break; }
      }
    }
    if (suffix === null) {
      throw Object.assign(new Error('Too many pending invoices for this amount; try again shortly.'),
        { status: 429 });
    }

    const amountMilliUsd = baseMilli + suffix;
    const id = 'ZRV-CRYPTO-' + nodeCrypto.randomBytes(6).toString('hex').toUpperCase();
    const createdAtMs = this.now();
    const invoice = {
      id, customerId, email: email || null, chain: chainKey,
      baseUsd, suffixMilli: suffix, amountMilliUsd,
      amountUsdt: formatUsdt(amountMilliUsd),
      amountRaw: milliUsdToRaw(amountMilliUsd, chain.decimals).toString(),
      creditKobo, creditNgn: creditKobo / 100, usdNgnRate: this.usdNgnRate,
      network: chain.label, token: 'USDT', contract: chain.contract,
      payToAddress: chain.address,
      status: 'pending', // pending -> detected -> paid | expired
      txHash: null, txBlock: null, confirmationsSeen: 0, paidLate: false,
      createdAtMs, expiresAtMs: createdAtMs + this.expiryMs,
      createdAt: new Date(createdAtMs).toISOString(),
      expiresAt: new Date(createdAtMs + this.expiryMs).toISOString(),
      paidAt: null,
    };
    invoice.amountWei = invoice.amountRaw; // legacy field name
    state.invoices[id] = invoice;
    this.store.save(state);
    return this.publicInvoice(invoice);
  }

  _expireOld(state) {
    const t = this.now();
    for (const inv of Object.values(state.invoices)) {
      if (inv.status === 'pending' && t > inv.expiresAtMs) inv.status = 'expired';
    }
  }

  getInvoice(id) {
    const state = this.store.load();
    if (!state.invoices[id]) return null;
    const before = state.invoices[id].status;
    this._expireOld(state);
    if (state.invoices[id].status !== before) this.store.save(state);
    return this.publicInvoice(state.invoices[id]);
  }

  publicInvoice(inv) {
    const chain = this.chains[inv.chain || 'bep20'];
    return {
      id: inv.id, status: inv.status,
      chain: inv.chain || 'bep20', network: inv.network, token: inv.token,
      contract: inv.contract, payToAddress: inv.payToAddress,
      amountUsdt: inv.amountUsdt, baseUsd: inv.baseUsd,
      creditNgn: inv.creditNgn, creditKobo: inv.creditKobo,
      confirmationsRequired: chain.confirmations,
      confirmationsSeen: inv.confirmationsSeen || 0,
      txHash: inv.txHash, paidLate: Boolean(inv.paidLate),
      createdAt: inv.createdAt, expiresAt: inv.expiresAt, paidAt: inv.paidAt,
      instructions: `Send exactly ${inv.amountUsdt} USDT on ${inv.network} to ${inv.payToAddress} ` +
        `within ${Math.round(this.expiryMs / 60000)} minutes. Exact amount and network matter — ` +
        'they are how your payment is matched. Wallet credits automatically after ' +
        `${chain.confirmations} confirmations.`,
    };
  }

  // ---------- RPC (shared, per-chain endpoints, failover) ----------

  async rpc(chain, method, params) {
    let lastErr;
    for (const url of chain.rpcUrls) {
      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
        });
        if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
        const data = await res.json();
        if (data.error) throw new Error(`RPC error: ${data.error.message || JSON.stringify(data.error)}`);
        return data.result;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error(`All ${chain.label} RPC endpoints failed`);
  }

  // ---------- EVM watcher (BSC / Polygon) ----------

  async _pollEvm(chain, state) {
    const cs = state.chains[chain.key] = state.chains[chain.key] || {};
    const latest = Number(BigInt(await this.rpc(chain, 'eth_blockNumber', [])));
    if (cs.lastScannedBlock === undefined || cs.lastScannedBlock === null ||
        cs.lastScannedBlock > latest) {
      cs.lastScannedBlock = Math.max(0, latest - chain.lookbackBlocks);
    }
    let detected = 0;
    while (cs.lastScannedBlock < latest) {
      const from = cs.lastScannedBlock + 1;
      const to = Math.min(latest, from + chain.chunkBlocks - 1);
      const logs = await this.rpc(chain, 'eth_getLogs', [{
        address: chain.contract,
        fromBlock: '0x' + from.toString(16),
        toBlock: '0x' + to.toString(16),
        topics: [TRANSFER_TOPIC, null, padTopicAddress(chain.address)],
      }]);
      for (const log of logs || []) {
        const t = {
          txHash: log.transactionHash,
          logIndex: Number(BigInt(log.logIndex || '0x0')),
          blockNumber: Number(BigInt(log.blockNumber)),
          from: log.topics && log.topics[1]
            ? '0x' + log.topics[1].slice(-40).toLowerCase() : null,
          valueRaw: BigInt(log.data || '0x0').toString(),
        };
        if (await this._matchTransfer(chain, state, t)) detected++;
      }
      cs.lastScannedBlock = to;
    }
    let credited = 0;
    for (const inv of Object.values(state.invoices)) {
      if ((inv.chain || 'bep20') !== chain.key) continue;
      if (inv.status !== 'detected' || !inv.txHash) continue;
      inv.confirmationsSeen = Math.max(0, latest - inv.txBlock + 1);
      if (inv.confirmationsSeen >= chain.confirmations) {
        if (await this._creditInvoice(chain, inv)) credited++;
      }
    }
    return { latest, lastScannedBlock: cs.lastScannedBlock, detected, credited };
  }

  // ---------- Solana watcher ----------

  async _solanaTokenAccount(chain, state) {
    const cs = state.chains.solana = state.chains.solana || {};
    if (cs.tokenAccount) return cs.tokenAccount;
    const res = await this.rpc(chain, 'getTokenAccountsByOwner',
      [chain.address, { mint: chain.contract }, { encoding: 'jsonParsed' }]);
    const acct = res && res.value && res.value[0] && res.value[0].pubkey;
    if (acct) cs.tokenAccount = acct;
    return acct || null; // no USDT account yet: nothing can have arrived
  }

  async _pollSolana(chain, state) {
    const cs = state.chains.solana = state.chains.solana || {};
    const tokenAccount = await this._solanaTokenAccount(chain, state);
    if (!tokenAccount) return { latest: null, detected: 0, credited: 0, note: 'no token account' };
    const latestSlot = await this.rpc(chain, 'getSlot', [{ commitment: 'finalized' }]);
    const sigs = await this.rpc(chain, 'getSignaturesForAddress',
      [tokenAccount, { limit: 50, commitment: 'finalized',
        ...(cs.lastSignature ? { until: cs.lastSignature } : {}) }]) || [];
    let detected = 0;
    // Oldest first so matching order is deterministic.
    for (const sigInfo of [...sigs].reverse()) {
      if (sigInfo.err) continue;
      const tx = await this.rpc(chain, 'getTransaction',
        [sigInfo.signature, { encoding: 'jsonParsed', commitment: 'finalized',
          maxSupportedTransactionVersion: 0 }]);
      if (!tx || !tx.meta) continue;
      // Net USDT delta for our token account from pre/post balances.
      const keys = (tx.transaction.message.accountKeys || [])
        .map((k) => (typeof k === 'string' ? k : k.pubkey));
      const idx = keys.indexOf(tokenAccount);
      const bal = (list) => {
        const b = (list || []).find((x) => x.accountIndex === idx && x.mint === chain.contract);
        return b ? BigInt(b.uiTokenAmount.amount) : 0n;
      };
      const delta = bal(tx.meta.postTokenBalances) - bal(tx.meta.preTokenBalances);
      if (delta <= 0n) continue;
      const t = {
        txHash: sigInfo.signature, logIndex: 0,
        blockNumber: sigInfo.slot, from: null, valueRaw: delta.toString(),
      };
      if (await this._matchTransfer(chain, state, t)) detected++;
    }
    if (sigs.length) cs.lastSignature = sigs[0].signature;
    let credited = 0;
    for (const inv of Object.values(state.invoices)) {
      if (inv.chain !== 'solana') continue;
      if (inv.status !== 'detected' || !inv.txHash) continue;
      // Signatures were fetched at finalized commitment, so a detected
      // Solana payment is already final; slot distance is informational.
      inv.confirmationsSeen = Math.max(chain.confirmations,
        latestSlot - inv.txBlock + 1);
      if (await this._creditInvoice(chain, inv)) credited++;
    }
    return { latest: latestSlot, detected, credited };
  }

  // ---------- shared match + credit ----------

  async _matchTransfer(chain, state, t) {
    // A tx can fund exactly one invoice, ever (replay guard).
    const used = Object.values(state.invoices).some((i) =>
      i.txHash === t.txHash && (i.txLogIndex || 0) === (t.logIndex || 0));
    if (used) return false;
    const inv = Object.values(state.invoices).find((i) =>
      (i.chain || 'bep20') === chain.key && i.status !== 'paid' && !i.txHash &&
      (i.amountRaw || i.amountWei) === t.valueRaw &&
      this.now() - i.createdAtMs < 24 * 3600 * 1000);
    if (!inv) return false; // unmatched amount: not ours to credit
    inv.txHash = t.txHash;
    inv.txLogIndex = t.logIndex;
    inv.txBlock = t.blockNumber;
    inv.fromAddress = t.from;
    if (inv.status === 'expired') inv.paidLate = true;
    inv.status = 'detected';
    await this.notifier.notify(
      `👀 Zorva crypto payment detected (${chain.label}): ${inv.amountUsdt} USDT ` +
      `from ${inv.customerId}, waiting ${chain.confirmations} confirmations. Tx ${t.txHash}`);
    return true;
  }

  async _creditInvoice(chain, inv) {
    const result = this.walletStore.credit({
      customerId: inv.customerId, email: inv.email,
      amountKobo: inv.creditKobo,
      reference: `crypto:${chain.key}:${inv.txHash}:${inv.txLogIndex || 0}`,
      channel: `crypto_usdt_${chain.key}`, event: 'crypto.invoice.paid',
    });
    inv.status = 'paid';
    inv.paidAt = new Date(this.now()).toISOString();
    if (result.credited) {
      await this.notifier.notify(
        `💰 Zorva wallet funded by crypto (${chain.label}): ${inv.amountUsdt} USDT ` +
        `(₦${inv.creditNgn.toLocaleString('en-NG')}) by ${inv.customerId}. ` +
        `New balance ₦${(result.wallet.balanceKobo / 100).toLocaleString('en-NG')}. Tx ${inv.txHash}`);
    }
    return true;
  }

  async pollOnce(chainKey) {
    if (this._polling) return { skipped: 'already polling' };
    const targets = chainKey
      ? [this.chains[normalizeNetwork(chainKey)]].filter(Boolean)
      : Object.values(this.chains).filter((c) => c.address);
    if (!targets.length) return { skipped: 'not configured' };
    this._polling = true;
    try {
      const state = this.store.load();
      this._expireOld(state);
      const perChain = {};
      let detected = 0; let credited = 0;
      for (const chain of targets) {
        if (!chain.address) { perChain[chain.key] = { skipped: 'not configured' }; continue; }
        try {
          perChain[chain.key] = chain.type === 'solana'
            ? await this._pollSolana(chain, state)
            : await this._pollEvm(chain, state);
        } catch (e) {
          perChain[chain.key] = { error: e.message };
        }
        detected += perChain[chain.key].detected || 0;
        credited += perChain[chain.key].credited || 0;
        this.store.save(state); // persist progress per chain
      }
      const first = perChain[targets[0].key] || {};
      return { detected, credited, perChain,
        latest: first.latest, lastScannedBlock: first.lastScannedBlock };
    } finally {
      this._polling = false;
    }
  }

  startPoller(log = console.log) {
    const active = this.configuredNetworks();
    if (!active.length) {
      log('[crypto] USDT watcher off — set ZORVA_USDT_BEP20_ADDRESS / ' +
        'ZORVA_USDT_POLYGON_ADDRESS / ' +
        'ZORVA_USDT_SOLANA_ADDRESS to enable');
      return null;
    }
    if (this._timer) return this._timer;
    log(`[crypto] USDT watcher on: ${active.map((n) => n.label).join(', ')}, ` +
      `poll ${this.pollIntervalMs}ms`);
    const tick = () => {
      this.pollOnce().catch((e) =>
        console.error(`[crypto] poll failed: ${e.message}`));
    };
    tick();
    this._timer = setInterval(tick, this.pollIntervalMs);
    if (this._timer.unref) this._timer.unref();
    return this._timer;
  }

  stopPoller() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }
}

module.exports = {
  CryptoPayments, CryptoStore, CHAINS, TRANSFER_TOPIC,
  USDT_BEP20_CONTRACT: CHAINS.bep20.contract,
  DEFAULT_RPC_URLS: CHAINS.bep20.rpcUrls,
  normalizeNetwork, isValidEvmAddress, isValidSolanaAddress,
  milliUsdToRaw, formatUsdt, padTopicAddress,
};
