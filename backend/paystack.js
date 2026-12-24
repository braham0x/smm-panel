'use strict';
// Paystack API client (zero dependencies, global fetch, injectable for tests).
// Secret key comes ONLY from the environment (config.js). Never logged,
// never returned to the browser. Card details never touch this server:
// customers pay on Paystack's hosted checkout (authorization_url).

const crypto = require('node:crypto');

class PaystackError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'PaystackError';
    this.status = status;
  }
}

class PaystackClient {
  constructor({ secretKey, baseUrl = 'https://api.paystack.co', fetchImpl, timeoutMs = 15000 }) {
    if (!secretKey) throw new Error('PaystackClient: secretKey is required');
    this.secretKey = secretKey;
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.fetchImpl = fetchImpl || fetch;
    this.timeoutMs = timeoutMs;
  }

  async request(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.fetchImpl(this.baseUrl + path, {
        method,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
          'Content-Type': 'application/json',
          'User-Agent': 'ZorvaBackend/1.0',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new PaystackError(`Paystack request timed out (${method} ${path})`, 504);
      }
      throw new PaystackError(`Could not reach Paystack (${method} ${path}): ${err.message}`, 502);
    } finally {
      clearTimeout(timer);
    }
    let data;
    const text = await res.text();
    try { data = JSON.parse(text); } catch {
      throw new PaystackError(`Paystack returned non-JSON (${method} ${path}, HTTP ${res.status})`, 502);
    }
    if (!res.ok || data.status === false) {
      const msg = data && data.message ? data.message : `HTTP ${res.status}`;
      throw new PaystackError(`Paystack rejected ${method} ${path}: ${msg}`,
        res.status === 401 ? 502 : (res.status >= 400 && res.status < 500 ? 400 : 502));
    }
    return data.data;
  }

  // Card (hosted checkout). amountKobo: integer kobo (₦1 = 100).
  // Returns {authorization_url, access_code, reference}.
  initializeTransaction({ email, amountKobo, reference, metadata, callbackUrl, channels }) {
    const body = {
      email,
      amount: amountKobo,
      currency: 'NGN',
      reference,
      channels: channels || ['card'],
    };
    if (metadata) body.metadata = metadata;
    if (callbackUrl) body.callback_url = callbackUrl;
    return this.request('POST', '/transaction/initialize', body);
  }

  // Returns customer object incl. customer_code.
  createCustomer({ email, firstName, lastName, phone, metadata }) {
    const body = { email };
    if (firstName) body.first_name = firstName;
    if (lastName) body.last_name = lastName;
    if (phone) body.phone = phone;
    if (metadata) body.metadata = metadata;
    return this.request('POST', '/customer', body);
  }

  // Dedicated Virtual Account for a Paystack customer_code.
  // preferred_bank e.g. 'wema-bank' | 'titan-paystack' (account must have DVA enabled).
  createDedicatedVirtualAccount({ customerCode, preferredBank }) {
    const body = { customer: customerCode };
    if (preferredBank) body.preferred_bank = preferredBank;
    return this.request('POST', '/dedicated_account', body);
  }

  // GET /transaction/verify/:reference -> transaction object (status, amount, ...)
  verifyTransaction(reference) {
    return this.request('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
  }
}

// Paystack signs webhook bodies: x-paystack-signature = HMAC-SHA512(rawBody, secretKey) hex.
// rawBody MUST be the exact bytes received (string or Buffer), not re-serialised JSON.
function verifyWebhookSignature(rawBody, signature, secretKey) {
  if (!signature || !secretKey) return false;
  const expected = crypto.createHmac('sha512', secretKey).update(rawBody).digest('hex');
  const a = Buffer.from(String(signature), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = { PaystackClient, PaystackError, verifyWebhookSignature };
