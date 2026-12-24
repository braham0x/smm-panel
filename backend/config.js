'use strict';
// All configuration comes from environment variables. Nothing secret lives here.
// Copy .env.example to .env and fill in the real values on the server.

const path = require('node:path');

function envInt(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function envFloat(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

const config = {
  // Port the backend listens on.
  port: envInt('PORT', 4000),

  // Wholesale supplier. Default: SMMGen (chosen 2026-12-06, speed-tested
  // 2026-12-23). Switching supplier is a one-line change: set SUPPLIER_API_URL.
  supplierName: process.env.SUPPLIER_NAME || 'smmgen',
  supplierApiUrl: process.env.SUPPLIER_API_URL || 'https://my.smmgen.com/api/v2',
  // API key ONLY from the environment. Never hardcode it, never commit it.
  supplierApiKey: process.env.SUPPLIER_API_KEY || '',
  // 'form' = classic Perfect Panel (form-encoded POST). 'json' = panels that
  // take a JSON body (e.g. justanotherpanel.live uses /api/public/v2 + JSON).
  supplierApiFormat: (process.env.SUPPLIER_API_FORMAT || 'form').toLowerCase() === 'json' ? 'json' : 'form',
  supplierTimeoutMs: envInt('SUPPLIER_TIMEOUT_MS', 15000),

  // Retail pricing: Naira price = USD rate x MARKUP_MULTIPLIER x USD_NGN_RATE,
  // rounded up to the nearest PRICE_ROUND_NGN.
  // USD_NGN_RATE is a placeholder — update it to the current rate.
  markupMultiplier: envFloat('MARKUP_MULTIPLIER', 2.0),
  usdNgnRate: envFloat('USD_NGN_RATE', 1500),
  priceRoundNgn: envInt('PRICE_ROUND_NGN', 10),

  // How long a synced supplier catalogue is reused before re-fetching.
  servicesCacheTtlMs: envInt('SERVICES_CACHE_TTL_MS', 10 * 60 * 1000),

  // Browser origins allowed to call this backend (comma-separated).
  // Defaults to the live Zorva origins; never '*' in production.
  corsOrigin: process.env.CORS_ORIGIN || 'https://zorvahub.org,https://www.zorvahub.org',

  // Paystack (wallet funding: card checkout + dedicated virtual account).
  // Secret key ONLY from the environment. Never hardcode, commit, or log it.
  paystackSecretKey: process.env.PAYSTACK_SECRET_KEY || '',
  paystackPublicKey: process.env.PAYSTACK_PUBLIC_KEY || '',
  // Override only for tests (mock Paystack). Production: leave unset.
  paystackBaseUrl: process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co',
  // Where Paystack returns the customer after card checkout.
  paystackCallbackUrl: process.env.PAYSTACK_CALLBACK_URL || '',
  // Preferred bank for dedicated virtual accounts, e.g. 'wema-bank'.
  paystackDvaBank: process.env.PAYSTACK_DVA_BANK || '',
  minFundNgn: envInt('MIN_FUND_NGN', 100),
  maxFundNgn: envInt('MAX_FUND_NGN', 1000000),

  // Crypto wallet funding: USDT on BEP-20 / Polygon / Solana,
  // automated watcher. PUBLIC receive addresses only — never a private
  // key / seed phrase. Blank = that network disabled (route 503).
  // Polygon falls back to the BEP-20 address (one EVM wallet works
  // on both EVM chains) unless set separately.
  usdtAddresses: {
    bep20: process.env.ZORVA_USDT_BEP20_ADDRESS || '',
    polygon: process.env.ZORVA_USDT_POLYGON_ADDRESS || '',
    solana: process.env.ZORVA_USDT_SOLANA_ADDRESS || '',
  },
  // Public RPC endpoints per chain, comma-separated (blank = defaults).
  cryptoRpcUrls: {
    bep20: (process.env.BSC_RPC_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
    polygon: (process.env.POLYGON_RPC_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
    solana: (process.env.SOLANA_RPC_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
  },
  cryptoConfirmations: {
    bep20: envInt('CRYPTO_CONFIRMATIONS', 15),
    polygon: envInt('CRYPTO_CONFIRMATIONS_POLYGON', 64),
    solana: envInt('CRYPTO_CONFIRMATIONS_SOLANA', 32),
  },
  cryptoPollIntervalMs: envInt('CRYPTO_POLL_INTERVAL_MS', 15000),
  cryptoInvoiceExpiryMinutes: envInt('CRYPTO_INVOICE_EXPIRY_MINUTES', 30),

  // Support tickets: admin list/reply guard. Env only, min 16 chars,
  // fail-closed when unset (admin endpoints return 503).
  adminToken: process.env.ADMIN_TOKEN || '',
  supportRateLimitPerHour: envInt('SUPPORT_RATE_LIMIT_PER_HOUR', 5),

  // Telegram alerts on payment (optional; no-op if either is unset).
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramChatId: process.env.TELEGRAM_CHAT_ID || '',

  // Local order/wallet records live here (JSON files, no database needed).
  dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
};

module.exports = config;
