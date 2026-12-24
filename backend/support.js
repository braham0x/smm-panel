'use strict';
/**
 * Zorva customer support tickets.
 *
 * Customers create a ticket (name/email/order id/category/message) and get
 * an instant canned FAQ answer for the common cases (deposit not
 * reflecting, order drop/refill, wrong network, fake token) so most people
 * are helped immediately, even when nobody is online. Every ticket also
 * fires a Telegram alert (notify.js, no-op if unset) so Braham sees it.
 * Admin list/reply is guarded by ADMIN_TOKEN (env only, timing-safe
 * compare, fail-closed when unset). Customers check status with
 * ticket id + the email they used — no account/password needed.
 *
 * Storage: data/support-tickets.json (atomic tmp+rename writes, same
 * pattern as wallet.js/crypto.js). Zero dependencies.
 */

const fs = require('node:fs');
const path = require('node:path');
const nodeCrypto = require('node:crypto');
const { CHAINS } = require('./crypto');

const CATEGORIES = {
  deposit_not_reflecting: { label: 'Deposit not reflecting', priority: 'high' },
  wrong_network: { label: 'Sent on wrong network', priority: 'high' },
  fake_token: { label: 'Fake / wrong token sent', priority: 'high' },
  order_drop_refill: { label: 'Order dropped / refill', priority: 'medium' },
  order_status: { label: 'Order status / delivery', priority: 'medium' },
  account: { label: 'Account / wallet', priority: 'medium' },
  other: { label: 'Other', priority: 'low' },
};
const CATEGORY_ALIASES = {
  deposit: 'deposit_not_reflecting', payment: 'deposit_not_reflecting',
  funding: 'deposit_not_reflecting', 'deposit-not-reflecting': 'deposit_not_reflecting',
  refill: 'order_drop_refill', drop: 'order_drop_refill',
  dropped: 'order_drop_refill', 'order-drop': 'order_drop_refill',
  wrongnetwork: 'wrong_network', 'wrong-network': 'wrong_network',
  fake: 'fake_token', 'fake-token': 'fake_token', scam: 'fake_token',
  order: 'order_status', delivery: 'order_status', status: 'order_status',
  wallet: 'account',
};
const STATUSES = ['open', 'answered', 'waiting_customer', 'resolved', 'closed'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];

function normalizeCategory(v) {
  if (!v) return 'other';
  const key = String(v).trim().toLowerCase().replace(/\s+/g, '_');
  if (CATEGORIES[key]) return key;
  return CATEGORY_ALIASES[key] || CATEGORY_ALIASES[key.replace(/_/g, '-')] || null;
}

// Guess the category from the message when the customer picked "other" —
// the canned answer is only useful if it matches their actual problem.
function detectCategory(message) {
  const m = String(message || '').toLowerCase();
  if (/\b(fake|scam|wrong token|not real usdt|impersonat)/.test(m)) return 'fake_token';
  if (/wrong (network|chain)|sent.*(erc ?20|trc ?20).*instead|network.*wrong/.test(m)) return 'wrong_network';
  if (/(deposit|payment|transfer|fund|paid|sent).*(not|never|haven'?t|no).*(reflect|credit|show|arriv|receiv)|not reflecting|balance.*(not|still)/.test(m)) return 'deposit_not_reflecting';
  if (/\b(drop|dropped|dropping|refill|decreas|went down|lost followers|lost views)/.test(m)) return 'order_drop_refill';
  if (/\b(order|delivery|delivered|stuck|pending|in progress|how long)/.test(m)) return 'order_status';
  return null;
}

function officialContractsText() {
  return Object.values(CHAINS)
    .map((c) => `• ${c.label}: ${c.contract}`)
    .join('\n');
}

const FAQ = {
  deposit_not_reflecting: () => [
    'Thanks — most deposits credit automatically, so please check these first:',
    '1. Crypto: wallet credits after confirmations (BEP-20 ~45s, Polygon ~2-3 min, Solana ~1 min once finalised). The amount must be the EXACT unique amount on your invoice (e.g. 10.437 USDT) on the network you selected — a different amount or network cannot be matched automatically.',
    '2. Card/transfer: credits when Paystack confirms; usually under a few minutes.',
    '3. Do NOT send the payment again — a second payment creates a second credit problem, not a faster one.',
    'If it has been longer than 30 minutes, reply on this ticket with: payment method, amount, network (if crypto) and the transaction hash / Paystack reference. We will trace it. Never send your seed phrase, password or OTP — support will never ask.',
  ].join('\n'),
  order_drop_refill: () => [
    'Drops can happen when the platform removes low-quality accounts/views.',
    '1. If your service included refill, we can request a refill for the dropped amount — reply with your order id, the link, start count and current count.',
    '2. Please do not place a new order for the same link while a refill is being processed; overlapping orders can cancel each other out.',
    '3. Refill eligibility and period depend on the service bought; services sold as "no refill" cannot be refilled, but tell us anyway and we will check what is possible.',
    'We will confirm on this ticket once the refill is requested.',
  ].join('\n'),
  wrong_network: () => [
    'Important: USDT sent on a network different from the one on your invoice is NOT detected or credited automatically, and in some cases cannot be recovered at all.',
    'Do not send another payment yet. Reply on this ticket with: the network you actually sent on, amount, transaction hash, and the address you sent to.',
    'If the funds landed in a wallet we control on that network, recovery may be possible (a network fee may apply and it can take time). If they went to an address/network we do not control, nobody — including us — can reverse a blockchain transaction.',
    'Never pay anyone who promises to "reverse" or "unlock" the transaction, and never share your seed phrase.',
  ].join('\n'),
  fake_token: () => [
    'Anyone can create a token named "USDT" — the name/symbol proves nothing. Zorva only credits the OFFICIAL USDT contract on each network:',
    officialContractsText(),
    'Transfers of any other token (even one called USDT with the same logo) are worthless, are not credited, and cannot be converted or refunded by us.',
    'If you received a suspicious token, do not approve/swap/interact with it and never enter your seed phrase on a site it links to.',
    'If you believe you sent real USDT, reply with the network + transaction hash and we will verify the contract on-chain.',
  ].join('\n'),
  order_status: () => [
    'Most orders start within minutes; completion time depends on quantity and the service (views/likes are usually fastest, followers slower).',
    'Check your order status with your order id first. If it has been stuck with no movement for over 24 hours, reply here with the order id and link and we will chase the supplier or refund the undelivered part to your wallet.',
    'Please do not reorder the same link while an order is still in progress.',
  ].join('\n'),
  account: () => [
    'For wallet/account issues, tell us the email on the account and what you expected vs what you see (balance, order id, or error message/screenshot text).',
    'Never share your password, OTP or seed phrase — Zorva support will never ask for them, in tickets, Telegram or anywhere else.',
  ].join('\n'),
  other: () => [
    'Thanks, your ticket is in. A human will reply here — deposit/payment problems are answered first.',
    'To speed things up, add your order id or payment reference/transaction hash if you have one. Never share passwords, OTPs or seed phrases.',
  ].join('\n'),
};

function faqAnswer(category) {
  return (FAQ[category] || FAQ.other)();
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}
function notFound(message) {
  return Object.assign(new Error(message), { status: 404 });
}

function validateTicketInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object.');
  }
  // Honeypot: real form leaves this empty; bots fill every field.
  if (body.website) throw badRequest('Invalid submission.');
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100) throw badRequest('name is required (max 100 chars).');
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw badRequest('A valid email is required.');
  }
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (message.length < 5) throw badRequest('message is required (at least 5 chars).');
  if (message.length > 4000) throw badRequest('message is too long (max 4000 chars).');
  if ((message.match(/https?:\/\//g) || []).length > 3) {
    throw badRequest('Too many links in message.');
  }
  let category = normalizeCategory(body.category);
  if (category === null) {
    throw badRequest(`Unknown category. Use one of: ${Object.keys(CATEGORIES).join(', ')}.`);
  }
  if (category === 'other') category = detectCategory(message) || 'other';
  let orderId = null;
  if (body.orderId !== undefined && body.orderId !== null && body.orderId !== '') {
    orderId = String(body.orderId).trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(orderId)) throw badRequest('orderId format is invalid.');
  }
  return { name, email, message, category, orderId };
}

// Timing-safe admin token check. Fail closed: no/short configured token
// means admin endpoints are disabled, never open.
function isAdminToken(provided, configured) {
  if (!configured || String(configured).length < 16) return false;
  if (!provided || typeof provided !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(String(configured));
  return a.length === b.length && nodeCrypto.timingSafeEqual(a, b);
}

class SupportStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'support-tickets.json');
    fs.mkdirSync(dataDir, { recursive: true });
  }
  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (d && typeof d === 'object') {
        d.tickets = d.tickets || {};
        return d;
      }
    } catch { /* fresh */ }
    return { tickets: {} };
  }
  save(state) {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

class SupportTickets {
  constructor({ dataDir, notifier, now = () => Date.now(), rateLimitPerHour = 5 } = {}) {
    this.store = new SupportStore(dataDir);
    this.notifier = notifier || { enabled: false, notify: async () => ({ sent: false }) };
    this.now = now;
    this.rateLimitPerHour = Math.max(1, rateLimitPerHour | 0);
    this._recentByEmail = new Map(); // email -> [timestamps] (in-memory)
  }

  _checkRateLimit(email) {
    const t = this.now();
    const recent = (this._recentByEmail.get(email) || [])
      .filter((ts) => t - ts < 3600 * 1000);
    if (recent.length >= this.rateLimitPerHour) {
      throw Object.assign(
        new Error('Too many tickets from this email in the last hour. Reply on your existing ticket instead.'),
        { status: 429 });
    }
    recent.push(t);
    this._recentByEmail.set(email, recent);
  }

  _newId(state) {
    for (let i = 0; i < 20; i++) {
      const id = 'ZRV-SUP-' + nodeCrypto.randomBytes(8).toString('hex').toUpperCase();
      if (!state.tickets[id]) return id;
    }
    throw new Error('Could not allocate ticket id');
  }

  async createTicket(body) {
    const input = validateTicketInput(body);
    this._checkRateLimit(input.email);
    const state = this.store.load();
    const t = this.now();
    const autoReply = faqAnswer(input.category);
    const ticket = {
      id: this._newId(state),
      name: input.name,
      email: input.email,
      orderId: input.orderId,
      category: input.category,
      categoryLabel: CATEGORIES[input.category].label,
      priority: CATEGORIES[input.category].priority,
      status: 'open',
      messages: [
        { from: 'customer', body: input.message, at: new Date(t).toISOString() },
        { from: 'system', body: autoReply, at: new Date(t).toISOString() },
      ],
      createdAt: new Date(t).toISOString(),
      updatedAt: new Date(t).toISOString(),
      firstResponseAt: null,
      resolvedAt: null,
    };
    state.tickets[ticket.id] = ticket;
    this.store.save(state);
    await this.notifier.notify(
      `🎫 Zorva support ticket ${ticket.id} [${ticket.priority}] ${ticket.categoryLabel}\n` +
      `From: ${ticket.name} <${ticket.email}>${ticket.orderId ? ` · Order ${ticket.orderId}` : ''}\n` +
      `${input.message.slice(0, 800)}`);
    return { ...ticket, autoReply };
  }

  // Customer lookup: id + matching email, else null (no existence leak).
  getTicketForCustomer(id, email) {
    if (!id || !email) return null;
    const ticket = this.store.load().tickets[String(id).trim()];
    if (!ticket) return null;
    if (ticket.email !== String(email).trim().toLowerCase()) return null;
    return ticket;
  }

  adminList({ status, category, limit = 50, offset = 0 } = {}) {
    let tickets = Object.values(this.store.load().tickets);
    if (status) {
      if (!STATUSES.includes(status)) throw badRequest(`Unknown status. Use: ${STATUSES.join(', ')}.`);
      tickets = tickets.filter((t) => t.status === status);
    }
    if (category) {
      const cat = normalizeCategory(category);
      if (!cat) throw badRequest(`Unknown category. Use: ${Object.keys(CATEGORIES).join(', ')}.`);
      tickets = tickets.filter((t) => t.category === cat);
    }
    tickets.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const total = tickets.length;
    const lim = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
    const off = Math.max(0, Number.parseInt(offset, 10) || 0);
    return { total, tickets: tickets.slice(off, off + lim) };
  }

  adminGet(id) {
    return this.store.load().tickets[String(id || '').trim()] || null;
  }

  // Admin reply and/or status/priority change. A reply moves the ticket to
  // 'answered' unless an explicit status is given.
  async adminUpdate(id, body = {}) {
    const state = this.store.load();
    const ticket = state.tickets[String(id || '').trim()];
    if (!ticket) throw notFound(`Ticket ${id} not found.`);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (message.length > 4000) throw badRequest('message is too long (max 4000 chars).');
    let status = body.status;
    if (status !== undefined) {
      if (!STATUSES.includes(status)) throw badRequest(`Unknown status. Use: ${STATUSES.join(', ')}.`);
    } else if (message) {
      status = 'answered';
    }
    if (body.priority !== undefined && !PRIORITIES.includes(body.priority)) {
      throw badRequest(`Unknown priority. Use: ${PRIORITIES.join(', ')}.`);
    }
    if (!message && status === undefined && body.priority === undefined) {
      throw badRequest('Provide message, status and/or priority.');
    }
    const t = this.now();
    if (message) {
      ticket.messages.push({ from: 'support', body: message, at: new Date(t).toISOString() });
      if (!ticket.firstResponseAt) ticket.firstResponseAt = new Date(t).toISOString();
    }
    if (status !== undefined) {
      ticket.status = status;
      ticket.resolvedAt = (status === 'resolved' || status === 'closed')
        ? new Date(t).toISOString() : null;
    }
    if (body.priority !== undefined) ticket.priority = body.priority;
    ticket.updatedAt = new Date(t).toISOString();
    state.tickets[ticket.id] = ticket;
    this.store.save(state);
    return ticket;
  }
}

module.exports = {
  SupportTickets, SupportStore, CATEGORIES, STATUSES, PRIORITIES,
  normalizeCategory, detectCategory, faqAnswer, validateTicketInput,
  isAdminToken, officialContractsText,
};
