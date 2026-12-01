'use strict';
// Fake Perfect Panel /api/v2 server for testing ONLY. No real money, no real
// orders — it pretends to be a wholesale supplier so the backend can be
// tested end-to-end before any real API key exists.
//
// Run:  MOCK_PORT=4001 MOCK_API_KEY=test-key node mock-supplier.js
// Accepts form-encoded and JSON bodies at POST /api/v2.
// Orders progress with time so status polling can be tested:
//   < 3s  -> Pending,   3-10s -> In progress,   > 10s -> Completed.

const http = require('node:http');

const PORT = Number.parseInt(process.env.MOCK_PORT || '4001', 10);
const API_KEY = process.env.MOCK_API_KEY || 'test-key';

// Realistic catalogue, priced like JustAnotherPanel (USD per 1,000).
const SERVICES = [
  { service: 101, name: 'Instagram Followers [Refill: No] [Max: 500K] [Start Time: 0 - 1 Hr] [Speed: Up to 50K/D]', rate: '0.438', min: 100, max: 50000, type: 'Default', category: 'Instagram', refill: false, cancel: true, dripfeed: true },
  { service: 102, name: 'Instagram Likes [Max: 200K] [Start Time: 1 Hour] [Speed: 50K/Day]', rate: '0.098', min: 50, max: 200000, type: 'Default', category: 'Instagram', refill: false, cancel: true, dripfeed: true },
  { service: 103, name: 'Instagram Video Views [Max: 1M] [Start Time: 0-1 Hour] [Speed: 1M/Day]', rate: '0.002', min: 100, max: 1000000, type: 'Default', category: 'Instagram', refill: false, cancel: true, dripfeed: false },
  { service: 104, name: 'TikTok Followers [Refill: No] [Max: 100K] [Start Time: 0 - 3 Hrs] [Speed: Up to 20K/D]', rate: '1.00', min: 100, max: 100000, type: 'Default', category: 'TikTok', refill: false, cancel: true, dripfeed: true },
  { service: 105, name: 'TikTok Views [10M] [Start Time: 0 - 2 Hrs]', rate: '0.023', min: 100, max: 10000000, type: 'Default', category: 'TikTok', refill: false, cancel: true, dripfeed: false },
  { service: 106, name: 'TikTok Likes [Max: 1M] [Start Time: 0 - 1 Hr] [Speed: Up to 10K/D]', rate: '0.32', min: 50, max: 1000000, type: 'Default', category: 'TikTok', refill: false, cancel: true, dripfeed: true },
  { service: 107, name: 'YouTube Subscribers [Refill: HIGH DROP - NO REFILL] [Max: 50K] [Start Time: 1 Hour] [Speed: 20K/Day]', rate: '3.13', min: 100, max: 50000, type: 'Default', category: 'YouTube', refill: false, cancel: false, dripfeed: false },
  { service: 108, name: 'YouTube Views [ADS] [WW] [Max: 1000M] [Start Time: 0 - 48 Hours] [Speed: 1M/Day]', rate: '0.256', min: 1000, max: 10000000, type: 'Default', category: 'YouTube', refill: false, cancel: true, dripfeed: false },
  { service: 109, name: 'Facebook Page Likes [Refill: 30D] [Max: 2M] [Start Time: 0 - 6 Hrs] [Speed: Up to 100K/Day]', rate: '0.395', min: 100, max: 2000000, type: 'Default', category: 'Facebook', refill: true, cancel: true, dripfeed: true },
  { service: 110, name: 'X (Twitter) Followers [Refill: No] [Max: 100K] [Start Time: 0-1 Hrs] [Speed: Up to 50K/D]', rate: '1.49', min: 100, max: 100000, type: 'Default', category: 'X (Twitter)', refill: false, cancel: true, dripfeed: true },
  { service: 111, name: 'Telegram Channel Members [Refill: 30D] [Max: 100K] [Start Time: 0 - 1 Hr] [Speed: Up to 20K/D]', rate: '0.54', min: 100, max: 100000, type: 'Default', category: 'Telegram', refill: true, cancel: true, dripfeed: true },
  { service: 112, name: 'Telegram Post Views [Max: 1M] [Start Time: 0 - 1 Hr] [Speed: 1M/Day]', rate: '0.01', min: 100, max: 1000000, type: 'Default', category: 'Telegram', refill: false, cancel: true, dripfeed: false },
];

let balance = 25.0;
let nextOrderId = 900001;
const orders = new Map(); // id -> order record

function progress(order) {
  if (order.status === 'Canceled') return order;
  const ageMs = Date.now() - order.createdAt;
  if (ageMs > 10000) {
    order.status = 'Completed';
    order.remains = 0;
  } else if (ageMs > 3000) {
    order.status = 'In progress';
    order.remains = Math.ceil(order.quantity * 0.4);
  } else {
    order.status = 'Pending';
    order.remains = order.quantity;
  }
  return order;
}

function statusPayload(order) {
  progress(order);
  return {
    charge: order.charge.toFixed(3),
    start_count: order.startCount,
    status: order.status,
    remains: String(order.remains),
    currency: 'USD',
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseBody(raw, contentType) {
  if ((contentType || '').includes('application/json')) {
    try { return JSON.parse(raw || '{}'); } catch { return {}; }
  }
  const out = {};
  for (const [k, v] of new URLSearchParams(raw || '')) out[k] = v;
  return out;
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/api/v2') {
    return send(res, 404, { error: 'Not found. Mock supplier only serves POST /api/v2.' });
  }
  const body = parseBody(await readBody(req), req.headers['content-type']);
  // The key is checked but never logged.
  if (body.key !== API_KEY) {
    return send(res, 401, { error: 'Invalid API key' });
  }
  const action = body.action;

  if (action === 'services') {
    return send(res, 200, SERVICES);
  }

  if (action === 'balance') {
    return send(res, 200, { balance: balance.toFixed(3), currency: 'USD' });
  }

  if (action === 'add') {
    const serviceId = Number.parseInt(body.service, 10);
    const quantity = Number.parseInt(body.quantity, 10);
    const svc = SERVICES.find((s) => s.service === serviceId);
    if (!svc) return send(res, 200, { error: 'Service not found' });
    if (!Number.isInteger(quantity) || quantity < svc.min || quantity > svc.max) {
      return send(res, 200, { error: `Quantity must be between ${svc.min} and ${svc.max}` });
    }
    if (!body.link || typeof body.link !== 'string') {
      return send(res, 200, { error: 'Link is required' });
    }
    const charge = (Number.parseFloat(svc.rate) * quantity) / 1000;
    if (charge > balance) return send(res, 200, { error: 'Insufficient balance' });
    balance -= charge;
    const id = nextOrderId++;
    orders.set(id, {
      order: id, service: serviceId, link: body.link, quantity,
      charge, createdAt: Date.now(), status: 'Pending', remains: quantity, startCount: 100,
    });
    console.log(`[mock] add service=${serviceId} qty=${quantity} -> order ${id} charge $${charge.toFixed(3)}`);
    return send(res, 200, { order: id, charge: charge.toFixed(3) });
  }

  if (action === 'status') {
    if (body.orders) {
      const out = {};
      for (const rawId of String(body.orders).split(',')) {
        const id = Number.parseInt(rawId.trim(), 10);
        const order = orders.get(id);
        out[id] = order ? statusPayload(order) : { error: 'Order not found' };
      }
      return send(res, 200, out);
    }
    const id = Number.parseInt(body.order, 10);
    const order = orders.get(id);
    if (!order) return send(res, 200, { error: 'Order not found' });
    return send(res, 200, statusPayload(order));
  }

  if (action === 'refill') {
    const id = Number.parseInt(body.order, 10);
    const order = orders.get(id);
    if (!order) return send(res, 200, { error: 'Order not found' });
    const svc = SERVICES.find((s) => s.service === order.service);
    progress(order);
    if (!svc || !svc.refill || order.status !== 'Completed') {
      return send(res, 200, { error: 'Refill not available for this order' });
    }
    const newId = nextOrderId++;
    orders.set(newId, {
      order: newId, service: order.service, link: order.link, quantity: order.quantity,
      charge: 0, createdAt: Date.now(), status: 'Pending', remains: order.quantity, startCount: 100,
    });
    console.log(`[mock] refill order ${id} -> new order ${newId}`);
    return send(res, 200, { refill: newId });
  }

  if (action === 'cancel') {
    const id = Number.parseInt(body.order, 10);
    const order = orders.get(id);
    if (!order) return send(res, 200, { error: 'Order not found' });
    const svc = SERVICES.find((s) => s.service === order.service);
    progress(order);
    if (!svc || !svc.cancel || order.status === 'Completed' || order.status === 'Canceled') {
      return send(res, 200, { error: 'Cancel not available for this order' });
    }
    const refund = (order.charge * order.remains) / order.quantity;
    balance += refund;
    order.status = 'Canceled';
    order.remains = 0;
    console.log(`[mock] cancel order ${id}, refunded $${refund.toFixed(3)}`);
    return send(res, 200, { cancel: id });
  }

  return send(res, 200, { error: `Unknown action: ${action}` });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] mock supplier listening on http://127.0.0.1:${PORT}/api/v2`);
});
