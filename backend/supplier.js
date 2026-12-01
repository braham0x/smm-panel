'use strict';
// Generic Perfect Panel /api/v2 client (zero dependencies, uses global fetch).
// Works with any supplier that speaks the standard: POST with `key` + `action`.
// Supports both the classic form-encoded format and the JSON format some
// panels use (e.g. justanotherpanel.live). The API key is supplied by the
// caller (from an environment variable) and is NEVER logged.

class SupplierError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'SupplierError';
    this.status = status;
  }
}

class SupplierClient {
  constructor({ apiUrl, apiKey, format = 'form', timeoutMs = 15000 }) {
    if (!apiUrl) throw new Error('SupplierClient: apiUrl is required');
    if (!apiKey) throw new Error('SupplierClient: apiKey is required');
    this.apiUrl = apiUrl;
    this.apiKey = apiKey;
    this.format = format === 'json' ? 'json' : 'form';
    this.timeoutMs = timeoutMs;
  }

  async request(action, params = {}) {
    const body = { key: this.apiKey, action, ...params };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res;
    try {
      const init = { method: 'POST', signal: controller.signal, headers: {} };
      if (this.format === 'json') {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      } else {
        init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = new URLSearchParams(
          Object.entries(body).map(([k, v]) => [k, String(v)])
        ).toString();
      }
      res = await fetch(this.apiUrl, init);
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new SupplierError(
          `Supplier request timed out after ${this.timeoutMs}ms (${action})`,
          504
        );
      }
      throw new SupplierError(`Could not reach supplier (${action}): ${err.message}`, 502);
    } finally {
      clearTimeout(timer);
    }

    let data;
    const text = await res.text();
    try {
      data = JSON.parse(text);
    } catch {
      throw new SupplierError(
        `Supplier returned a non-JSON response (${action}, HTTP ${res.status})`,
        502
      );
    }
    if (!res.ok) {
      const msg = data && data.error ? data.error : `HTTP ${res.status}`;
      throw new SupplierError(
        `Supplier rejected ${action}: ${msg}`,
        res.status === 401 ? 401 : 502
      );
    }
    if (data && typeof data === 'object' && data.error) {
      throw new SupplierError(`Supplier error on ${action}: ${data.error}`, 502);
    }
    return data;
  }

  // List every service: [{service, name, rate, min, max, type, category, refill, cancel, dripfeed}]
  services() {
    return this.request('services');
  }

  // Place an order. Returns {order, charge}.
  add(service, link, quantity) {
    return this.request('add', { service, link, quantity });
  }

  // One order: {charge, start_count, status, remains, currency}
  status(order) {
    return this.request('status', { order });
  }

  // Up to 100 orders at once: {<orderId>: {...}, ...}
  statuses(orders) {
    return this.request('status', { orders: orders.join(',') });
  }

  // {balance, currency}
  balance() {
    return this.request('balance');
  }

  // {refill} — new supplier order id for the refill.
  refill(order) {
    return this.request('refill', { order });
  }

  // {cancel} — the cancelled supplier order id.
  cancel(order) {
    return this.request('cancel', { order });
  }
}

module.exports = { SupplierClient, SupplierError };
