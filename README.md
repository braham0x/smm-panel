# Zorva / ZPay — Dev Handoff

Last updated: 2026-12-23. Owner: Braham (github.com/braham0x).

**Zorva** is an SMM panel (followers/views/likes, accounts & pages, Telegram
subscribers) live at **https://zorvahub.org** (Cloudflare Pages, project
`zorva`). **ZPay** is the reusable crypto payment brand/method built for it
(US customers + international), intended for reuse on other products.
A future ZPay idea (not built): multi-currency card for Nigerians paying
internationally (EUR/GBP/rupee/HKD etc.).

## Current state (2026-12-23)

- Site live on zorvahub.org + www, policy pages (Terms/Privacy/Refund),
  support@zorvahub.org (Cloudflare Email Routing -> owner's Gmail).
- Approved retail prices per 1,000: IG likes ₦500, IG followers ₦3,500,
  YouTube views ₦1,200, TikTok views ₦400, X views ₦150.
- Supplier: **SMMGen** (Perfect Panel `/api/v2`, form format). Speed test:
  YouTube views delivered fast (+674 of 1,000 in ~6 min); IG/X unconfirmed.
- **Paystack** chosen for NGN (card + dedicated virtual account). Signup
  done, compliance/activation pending (~3 days), **test mode only**.
  Test checkout verified end-to-end. Dedicated NUBAN blocked until
  Paystack enables it (403 feature_unavailable; email support@paystack.com).
  Fees passed to customer: card 1.5%+₦100 (cap ₦2,000, ₦100 waived
  <₦2,500), transfer/DVA 1% cap ₦300.
- **ZPay crypto**: automated USDT watcher, BEP-20 / Polygon / Solana
  (Base dropped — bridged USDT, not official Tether). Unique-amount
  invoices, official-contract-only matching (fake tokens ignored),
  confirmations, idempotent wallet credit, Telegram alerts.
  Official USDT contracts shown on site:
  - BEP-20 `0x55d398326f99059fF775485246999027B3197955`
  - Polygon `0xc2132D05D31c914a87C6611C10748AEb04B58e8F`
  - Solana `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`
- **Support**: ticket system + instant FAQ auto-replies + Telegram alerts
  (`backend/support.js`, `backend/docs/support-and-fraud.md`).
- Tests: 65 passing (Paystack 15 + crypto 13 + support 16 + supplier 21),
  mocked RPC/APIs, no live money in tests.

## Not live yet / TODO

1. Backend on always-on HTTPS host (watcher + webhook must run 24/7).
2. Wallet debit on order placement (server-side balance check/deduct).
3. Site frontend wired to backend fund/order/support endpoints.
4. Owner's public USDT receive addresses (EVM + Solana) in env.
5. Paystack live keys after compliance + DVA enablement; webhook URL set.
6. $1-2 live ZPay test per network; 48h drop check on speed-test orders.
7. Accounts & Pages / Telegram subs: coming-soon/manual until first
   paying customers — do not build deep manual features yet.

## Layout

- `site/index.html` — exported storefront (single file, deploy to
  Cloudflare Pages; source is a Muse web artifact, slug `smm-panel`).
- `backend/` — plain Node.js, zero dependencies. See `backend/README.md`.
  - `server.js` routes, `supplier.js` SMMGen client, `paystack.js`,
    `wallet.js` ledger, `crypto.js` ZPay watcher, `support.js`,
    `notify.js` Telegram, `config.js` env config.
  - `backend/test/run-tests.sh` runs the suite.
- `assets/zorva-logo.png` — logo (white Z/ZORVA on navy).

## Run / deploy

```sh
cd backend && cp .env.example .env   # fill env, NEVER commit .env
node server.js                       # PORT env, default 4000
bash test/run-tests.sh
```

Site: `python3 scripts/deploy-site.py` deploys `site/` to Cloudflare
Pages project `zorva` (custom domains zorvahub.org, www.zorvahub.org).
IMPORTANT: `_headers`, `_redirects` and `_worker.js` must be sent as
filename multipart fields on the deployment request, NOT as manifest
assets, or they silently stop applying (verified 2027-01-01).
`site/_worker.js` (advanced mode) 301s www -> apex and reproduces
`_headers`/`_redirects`, which Pages stops applying in advanced mode —
keep all three in sync.

## Env vars (names only — values never in repo/chat)

Supplier: `SUPPLIER_NAME/API_URL/API_KEY/API_FORMAT/TIMEOUT_MS`,
`MARKUP_MULTIPLIER`, `USD_NGN_RATE`, `PRICE_ROUND_NGN`.
Paystack: `PAYSTACK_SECRET_KEY/PUBLIC_KEY/CALLBACK_URL/DVA_BANK`,
`MIN_FUND_NGN`, `MAX_FUND_NGN`.
ZPay: `ZORVA_USDT_BEP20_ADDRESS/POLYGON_ADDRESS/SOLANA_ADDRESS`
(public addresses only, never keys/seeds), `BSC_RPC_URLS`,
`POLYGON_RPC_URLS`, `SOLANA_RPC_URLS`, `CRYPTO_CONFIRMATIONS*`,
`CRYPTO_POLL_INTERVAL_MS`, `CRYPTO_INVOICE_EXPIRY_MINUTES`.
Support/admin: `ADMIN_TOKEN`, `SUPPORT_RATE_LIMIT_PER_HOUR`.
Alerts: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
Server: `PORT`, `CORS_ORIGIN`, `DATA_DIR`.

## Rules for devs

- Secrets in env only. Never commit `.env`, `backend/data*`, keys, tokens.
- No fake inventory/prices; no fake payment success states.
- Customers never asked for password/seed/OTP. Support never asks either.
- Order IDs `ZRV-`, support tickets `ZRV-SUP-`.
