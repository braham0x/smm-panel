'use strict';
// Wallet ledger: data/wallets.json (no database, same pattern as orders.json).
// Balances are integer kobo. Every credit is idempotent by Paystack reference:
// a webhook delivered twice credits once. Writes are atomic (tmp + rename).

const fs = require('node:fs');
const path = require('node:path');

class WalletStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'wallets.json');
    fs.mkdirSync(dataDir, { recursive: true });
  }

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (d && typeof d === 'object') {
        d.wallets = d.wallets || {};
        d.processedReferences = d.processedReferences || {};
        d.unclaimedCredits = d.unclaimedCredits || [];
        return d;
      }
    } catch { /* fresh ledger */ }
    return { wallets: {}, processedReferences: {}, unclaimedCredits: [] };
  }

  save(state) {
    const tmp = this.file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  ensureWallet(state, customerId, email) {
    let w = state.wallets[customerId];
    if (!w) {
      w = {
        customerId,
        email: email || null,
        balanceKobo: 0,
        paystackCustomerCode: null,
        virtualAccount: null, // {accountNumber, accountName, bankName, bankSlug}
        transactions: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      state.wallets[customerId] = w;
    }
    if (email && !w.email) w.email = email;
    return w;
  }

  getWallet(customerId) {
    const state = this.load();
    return state.wallets[customerId] || null;
  }

  // Resolve which wallet a Paystack event belongs to.
  findCustomerId(state, { customerId, paystackCustomerCode, email, accountNumber }) {
    if (customerId && state.wallets[customerId]) return customerId;
    const all = Object.values(state.wallets);
    if (paystackCustomerCode) {
      const w = all.find((x) => x.paystackCustomerCode === paystackCustomerCode);
      if (w) return w.customerId;
    }
    if (accountNumber) {
      const w = all.find((x) => x.virtualAccount && x.virtualAccount.accountNumber === String(accountNumber));
      if (w) return w.customerId;
    }
    if (email) {
      const w = all.find((x) => x.email && x.email.toLowerCase() === String(email).toLowerCase());
      if (w) return w.customerId;
    }
    // Unknown customerId in metadata: still credit that id (it is our own id).
    return customerId || null;
  }

  // Credit a wallet. Returns {credited, duplicate, wallet, unclaimed}.
  credit({ customerId, email, paystackCustomerCode, accountNumber, amountKobo, reference, channel, event }) {
    if (!reference) throw new Error('credit: reference is required');
    if (!Number.isInteger(amountKobo) || amountKobo <= 0) {
      throw new Error('credit: amountKobo must be a positive integer');
    }
    const state = this.load();
    if (Object.prototype.hasOwnProperty.call(state.processedReferences, reference)) {
      const prev = state.processedReferences[reference];
      return { credited: false, duplicate: true, wallet: prev.customerId ? state.wallets[prev.customerId] : null };
    }
    const resolvedId = this.findCustomerId(state, { customerId, paystackCustomerCode, email, accountNumber });
    if (!resolvedId) {
      // Money arrived but we cannot tell whose it is. Record it, never drop it.
      state.unclaimedCredits.push({
        reference, amountKobo, email: email || null, channel: channel || null,
        event: event || null, at: new Date().toISOString(),
      });
      state.processedReferences[reference] = { customerId: null, amountKobo, at: new Date().toISOString() };
      this.save(state);
      return { credited: false, duplicate: false, unclaimed: true, wallet: null };
    }
    const wallet = this.ensureWallet(state, resolvedId, email);
    if (paystackCustomerCode && !wallet.paystackCustomerCode) {
      wallet.paystackCustomerCode = paystackCustomerCode;
    }
    wallet.balanceKobo += amountKobo;
    wallet.updatedAt = new Date().toISOString();
    wallet.transactions.push({
      reference, type: 'credit', amountKobo,
      channel: channel || null, event: event || null,
      balanceAfterKobo: wallet.balanceKobo,
      at: new Date().toISOString(),
    });
    state.processedReferences[reference] = {
      customerId: resolvedId, amountKobo, at: new Date().toISOString(),
    };
    this.save(state);
    return { credited: true, duplicate: false, wallet };
  }

  // Debit for an order. Idempotent by reference; never overdraws.
  debit({ customerId, amountKobo, reference, channel, event }) {
    if (!reference) throw new Error('debit: reference is required');
    if (!Number.isInteger(amountKobo) || amountKobo <= 0) throw new Error('debit: amountKobo must be a positive integer');
    const state = this.load();
    if (Object.prototype.hasOwnProperty.call(state.processedReferences, reference)) {
      const prev = state.processedReferences[reference];
      return { debited: false, duplicate: true, wallet: prev.customerId ? state.wallets[prev.customerId] : null };
    }
    const wallet = state.wallets[customerId];
    if (!wallet || wallet.balanceKobo < amountKobo) {
      return { debited: false, duplicate: false, insufficient: true,
        balanceKobo: wallet ? wallet.balanceKobo : 0, wallet: wallet || null };
    }
    wallet.balanceKobo -= amountKobo;
    wallet.updatedAt = new Date().toISOString();
    wallet.transactions.push({ reference, type: 'debit', amountKobo,
      channel: channel || null, event: event || null,
      balanceAfterKobo: wallet.balanceKobo, at: new Date().toISOString() });
    state.processedReferences[reference] = { customerId, amountKobo, at: new Date().toISOString() };
    this.save(state);
    return { debited: true, duplicate: false, wallet };
  }

  setPaystackCustomer(customerId, email, customerCode) {
    const state = this.load();
    const w = this.ensureWallet(state, customerId, email);
    if (customerCode && !w.paystackCustomerCode) w.paystackCustomerCode = customerCode;
    w.updatedAt = new Date().toISOString();
    this.save(state);
    return w;
  }

  setVirtualAccount(customerId, email, va, paystackCustomerCode) {
    const state = this.load();
    const w = this.ensureWallet(state, customerId, email);
    if (paystackCustomerCode && !w.paystackCustomerCode) w.paystackCustomerCode = paystackCustomerCode;
    if (va) {
      w.virtualAccount = {
        accountNumber: String(va.account_number || va.accountNumber || ''),
        accountName: va.account_name || va.accountName || null,
        bankName: (va.bank && va.bank.name) || va.bankName || null,
        bankSlug: (va.bank && va.bank.slug) || va.bankSlug || null,
      };
    }
    w.updatedAt = new Date().toISOString();
    this.save(state);
    return w;
  }
}

function publicWallet(wallet, customerId) {
  if (!wallet) {
    return {
      customerId, exists: false, balanceKobo: 0, balanceNgn: 0,
      virtualAccount: null, transactions: [],
    };
  }
  return {
    customerId: wallet.customerId,
    exists: true,
    email: wallet.email,
    balanceKobo: wallet.balanceKobo,
    balanceNgn: wallet.balanceKobo / 100,
    virtualAccount: wallet.virtualAccount,
    transactions: wallet.transactions.slice(-50),
  };
}

module.exports = { WalletStore, publicWallet };
