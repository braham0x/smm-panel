# SMM Panel — supplier API backend

A small Node.js backend that connects the SMM panel storefront to a wholesale
supplier, so customer orders are forwarded automatically instead of being
fulfilled by hand. Zero dependencies — runs with plain `node`.

## How it works

```
Customer -> panel site -> this backend -> supplier /api/v2 (Perfect Panel API)
```

- The storefront is a static page: it can never hold the supplier API key.
- This server holds the key (from an environment variable only) and exposes a
  small JSON API the site calls.
- Orders are stored locally in `data/orders.json`: our order id (`SMM-XXXXXX`)
  mapped to the supplier order id, with live status pulled from the supplier.
- If the supplier is unreachable or returns an error, the endpoint fails with
  a clear error — never a fake success.

## Files

| File | What it does |
| --- | --- |
| `server.js` | HTTP API the site calls (`/api/orders`, `/api/services`, `/api/balance`, `/api/wallet/…`, …) |
| `supplier.js` | Generic `/api/v2` client: services, add, status, balance, refill, cancel |
| `paystack.js` | Paystack client: card checkout, customer, dedicated virtual account, verify, webhook HMAC |
| `wallet.js` | Wallet ledger (`data/wallets.json`), idempotent credits by reference |
| `crypto.js` | Automated USDT funding (BEP-20/Polygon/Solana): unique-amount invoices + chain watchers, auto-credit |
| `notify.js` | Optional Telegram payment alerts (no-op if env unset) |
| `support.js` | Support tickets + instant FAQ auto-replies, admin list/reply (`ADMIN_TOKEN`) |
| `docs/support-and-fraud.md` | Support SLA flow + anti-fake-token safeguards + Telegram channel guidance |
| `config.js` | All settings from environment variables (supplier URL, key, markup) |
| `mock-supplier.js` | Fake supplier for testing — no real money, no real orders |
| `test/test.js` | Supplier end-to-end tests (spawns mock + backend) |
| `test/paystack-test.js` | Paystack/wallet tests (mock Paystack + signed webhooks) |
| `.env.example` | Placeholder config — copy to `.env` and fill in on the server |
| `data/` | Local order records + services cache (created at runtime, git-ignored) |

## API the site uses

Base URL is whatever the backend is deployed at, e.g. `https://api.example.com`.

| Endpoint | What it does |
| --- | --- |
| `GET /api/health` | Server + supplier config status (never exposes the key) |
| `GET /api/services` | Supplier catalogue with Naira prices (markup applied) |
| `GET /api/balance` | Supplier wallet balance |
| `POST /api/orders` | Body `{service, link, quantity, contact?}` → `201` with the order record |
| `GET /api/orders/:id` | Live status from the supplier (updates the stored record) |
| `POST /api/orders/:id/cancel` | Cancel an unfinished order (refund of the undelivered part) |
| `POST /api/orders/:id/refill` | Request a refill for an eligible completed order |
| `POST /api/wallet/fund/card` | Body `{customerId, email, amountNgn}` → Paystack hosted checkout `authorizationUrl` |
| `POST /api/wallet/fund/virtual-account` | Body `{customerId, email, firstName?, lastName?, phone?}` → customer's permanent virtual account number |
| `GET /api/wallet/:customerId` | Wallet balance (`balanceNgn` + `balanceKobo`), virtual account, recent transactions |
| `POST /api/paystack/webhook` | Paystack only. HMAC-SHA512 verified; `charge.success` credits the wallet (idempotent by reference) |
| `POST /api/wallet/fund/crypto` | Body `{customerId, email, amountUsd, network}` (or `amountNgn`) → USDT invoice with unique exact amount + pay-to address |
| `GET /api/wallet/fund/crypto/:id` | Invoice status: `pending` → `detected` → `paid` (or `expired`), confirmations seen |
| `POST /api/support/tickets` | Body `{name, email, orderId?, category, message}` → ticket + instant FAQ auto-reply; Telegram alert |
| `GET /api/support/tickets/:id?email=` | Customer ticket status (id + matching email) |
| `GET /api/admin/support/tickets` | Admin list (`Authorization: Bearer $ADMIN_TOKEN`), filter `?status=&category=` |
| `PATCH /api/admin/support/tickets/:id` | Admin reply / status / priority (same auth) |

Order record shape:

```json
{
  "id": "SMM-K7Q2XA",
  "supplierOrderId": 900001,
  "service": 101,
  "serviceName": "Instagram Followers ...",
  "link": "https://instagram.com/testuser",
  "quantity": 1000,
  "chargeUsd": 0.438,
  "chargeNgn": 1320,
  "status": "Pending",
  "remains": 1000,
  "createdAt": "2026-12-01T15:00:00.000Z"
}
```

Order statuses: `Pending`, `In progress`, `Processing`, `Partial`,
`Completed`, `Canceled`.

### How the site decides: auto vs manual

The site checks `window.SMM_API_BASE` (set in a clearly marked CONFIG block
at the top of the page script; empty by default):

- **Set** (e.g. `window.SMM_API_BASE = 'https://api.example.com'`): checkout
  POSTs to the backend, services come from `/api/services`, and order tracking
  reads live status from `/api/orders/:id`. No bank-transfer proof step.
- **Empty / unset**: the current manual flow — order id, pay by bank transfer
  or crypto, send proof on WhatsApp/Telegram. The site works exactly as
  before with no backend running.

The API key is never in the site, never in a URL, never in logs.

## Paystack wallet funding (card + virtual account)

Chosen 2026-12-23. Customers fund a Zorva wallet first, then spend balance:

1. **Card:** site calls `POST /api/wallet/fund/card` → backend initialises a
   Paystack transaction → customer pays on Paystack's hosted checkout
   (card details never touch this server) → webhook credits the wallet.
2. **Bank transfer:** site calls `POST /api/wallet/fund/virtual-account` →
   customer gets a permanent Dedicated Virtual Account (DVA) number →
   transfers to it any time → Paystack `charge.success` webhook
   (`channel: dedicated_nuban`) credits the wallet automatically.
3. Webhook: signature verified (HMAC-SHA512 of raw body with the secret
   key), then the transaction is re-verified with Paystack before crediting.
   Credits are idempotent by reference — duplicate webhooks credit once.
   Unresolvable credits land in `unclaimedCredits` in `data/wallets.json`
   (never silently dropped) and fire a Telegram alert if configured.
4. Optional Telegram alert on every credit: set `TELEGRAM_BOT_TOKEN` +
   `TELEGRAM_CHAT_ID`.

Fees (Paystack published, checked 2026-12-23): local card 1.5% + ₦100
(₦100 waived under ₦2,500, capped ₦2,000); dedicated virtual account 1%
capped ₦300. No setup/monthly fee.

### Setup steps Braham must do (one-time)

1. Create a Paystack account at paystack.com with the business email.
2. Complete KYC / business verification in the dashboard (needed for live
   keys and for Dedicated Virtual Accounts). Add the settlement bank
   account the money should land in.
3. Settings → API Keys & Webhooks: copy the **test** secret/public keys
   first (`sk_test_…` / `pk_test_…`). Never paste keys in chat — they go
   into the server environment / secure entry only.
4. Enable Dedicated Virtual Accounts on the account (dashboard; if the
   option is missing, ask Paystack support to enable DVA — some accounts
   need it switched on, and a preferred bank e.g. `wema-bank` may be
   required: set `PAYSTACK_DVA_BANK`).
5. Deploy this backend on an always-on host with a public HTTPS URL, set
   env from `.env.example` (`PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`,
   `PAYSTACK_CALLBACK_URL`, `SUPPLIER_API_KEY`, optional Telegram vars).
6. In Paystack dashboard → Settings → API Keys & Webhooks, set the webhook
   URL to `https://<your-backend-domain>/api/paystack/webhook`.
7. Test in test mode: fund by test card, confirm wallet balance rises and
   duplicate webhook does not double-credit; create a virtual account.
8. Only then swap in live keys (`sk_live_…`), repeat webhook URL for live
   mode, and do one small real fund (₦500) by transfer + one by card.

## Crypto wallet funding (USDT: BEP-20 / Polygon / Solana, automated)

No manual confirmation and no private key on the server — only public
receive addresses. How a payment is matched to a customer when everyone
pays the same address: **unique exact amount**, per chain.

| Network | USDT contract / mint | Decimals | Confirmations | Notes |
| --- | --- | --- | --- | --- |
| BEP-20 (BSC) | `0x55d398326f99059fF775485246999027B3197955` | 18 | 15 | Binance-Peg USDT |
| Polygon | `0xc2132D05D31c914a87C6611C10748AEb04B58e8F` | 6 | 64 | Canonical Polygon USDT; symbol now **USDT0** (upgraded in place Aug 2025, same address/balance) |
| Solana | `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB` | 6 | finalized | Mint listed on tether.to/en/supported-protocols (verified 2026-12-23) |

1. Site calls `POST /api/wallet/fund/crypto {customerId, email, amountUsd,
   network}` (`network`: `bep20` | `polygon` | `solana`, default
   `bep20`) → invoice for base + random 0.001–0.999 suffix (fund $10 → pay
   exactly `10.437` USDT), 30-minute expiry, stored in
   `data/crypto-invoices.json`. Wallet credit = base USD × `USD_NGN_RATE`
   (suffix is identification only). Same suffix may repeat on other chains.
2. Background poller (every `CRYPTO_POLL_INTERVAL_MS`, default 15s) watches
   each configured chain via public RPC (no API key; endpoints fail over):
   EVM chains scan USDT `Transfer` logs to the receive address; Solana
   resolves the USDT token account (`getTokenAccountsByOwner`), polls its
   signatures at finalized commitment, and parses the exact balance delta.
3. Exact amount match → `detected`; after that chain's confirmations the
   wallet is credited idempotently by tx hash
   (`crypto:<chain>:<txHash>:<logIndex>`) + Telegram alert if configured.
   Duplicate polls never double-credit.
4. Late payments (after 30-min expiry, within 24h) still credit, flagged
   `paidLate`. Suffixes stay reserved 24h per chain so a late payment
   can't match a newer invoice.
5. Site polls `GET /api/wallet/fund/crypto/:id` for
   pending → detected (confirmations) → paid. `GET /api/health` lists
   configured networks.

Setup: one EVM wallet address covers BEP-20 + Polygon (set
`ZORVA_USDT_BEP20_ADDRESS`; override Polygon with
`ZORVA_USDT_POLYGON_ADDRESS` if wanted), plus
a Solana address in `ZORVA_USDT_SOLANA_ADDRESS`. Public addresses only —
never a seed phrase/private key on the server. Customers must send USDT
on the exact network they picked; wrong network/token won't be detected.
Note: the Solana wallet needs a USDT token account (it is created
automatically the first time USDT is received to it via most wallets/
exchanges; if none exists yet, send a tiny amount to it first).
Test each network with $1–2 from your own wallet before launch.

Tests: `node test/crypto-test.js` (mocked RPC for all chains, no live calls).

## Quick start (test with the mock supplier)

```sh
cd ~/workspace/smm-panel/backend
sh test/run-tests.sh        # supplier tests + Paystack/wallet tests
node test/paystack-test.js  # Paystack/wallet only (mock Paystack, signed webhooks)
```

This starts the mock supplier (port 4001, $25.00 test balance) and the
backend (port 4000) and checks: services sync + Naira markup, placing an
order, live status progressing to Completed, refill, cancel, rejection of
bad service ids / quantities / links, and the failure behaviour when the
supplier is down, the key is missing, or the key is wrong.

To play with it by hand:

```sh
# Terminal 1 — mock supplier
MOCK_PORT=4001 MOCK_API_KEY=test-key node mock-supplier.js

# Terminal 2 — backend pointed at the mock
PORT=4000 SUPPLIER_API_URL=http://127.0.0.1:4001/api/v2 \
  SUPPLIER_API_KEY=test-key SUPPLIER_NAME=mock node server.js

# Terminal 3 — try it
curl http://127.0.0.1:4000/api/services | head -c 500
curl http://127.0.0.1:4000/api/balance
curl -X POST http://127.0.0.1:4000/api/orders \
  -H 'Content-Type: application/json' \
  -d '{"service":101,"link":"https://instagram.com/testuser","quantity":1000}'
```

## Connecting a real supplier

1. **Supplier: SMMGen** (picked 2026-12-06, speed-tested 2026-12-23:
   YouTube views delivered in ~6 minutes). Default config now points at
   `https://my.smmgen.com/api/v2` with name `smmgen`; only the key is
   needed (`SUPPLIER_API_KEY`, environment only).
2. **Create an account** on the supplier's site.
3. **Get the API key** from the supplier dashboard (usually an "API" tab).
   Keys are shown once — save it somewhere safe, never in chat or in code.
4. **Deposit funds** (crypto is the practical route from Nigeria) — test with
   a small amount first.
5. **Set the environment variables** on the server (see `.env.example`) and
   start the backend. `SUPPLIER_API_KEY` comes only from the environment.
6. **Place one test order** on your own account through the backend and
   check it delivers, then set `window.SMM_API_BASE` on the site to the
   backend URL.

### Supplier endpoints — verification status (checked 2026-12-01)

| Supplier | API endpoint | Verified? |
| --- | --- | --- |
| JustAnotherPanel | `https://justanotherpanel.com/api/v2` (form-encoded POST, `key` + `action`) | Standard Perfect Panel format; the official docs page could not be opened directly, so treat as **unverified — confirm on first real order** |
| JustAnotherPanel (.live) | `https://www.justanotherpanel.live/api/public/v2` (JSON POST, `key` in body) | Docs page opened and read 2026-12-01. **Warning: `.live` is a different domain from `justanotherpanel.com` — only use it if you meant that site.** Set `SUPPLIER_API_FORMAT=json` for it. |
| SMMWiz | `https://smmwiz.com/api/v2` | Reported by multiple guides; the docs URL itself returned 404 when opened, so **unverified — confirm on first real order** |
| PRM4U | Assumed `https://prm4u.com/api/v2` (standard format) | No public API docs page found — **unverified** |

Switching supplier is a one-line change: set `SUPPLIER_API_URL` (and
`SUPPLIER_API_FORMAT` if the new supplier takes JSON instead of form data).
No code changes needed.

### Pricing

Naira price = supplier USD rate × `MARKUP_MULTIPLIER` × `USD_NGN_RATE`,
rounded up to the nearest `PRICE_ROUND_NGN`. Defaults: markup ×2.0, rate
₦1,500/$. **Update `USD_NGN_RATE` to the current rate** — the default is a
placeholder. Example: IG followers at $0.438/1k → 0.438 × 2.0 × 1500 =
₦1,314 → ₦1,320.

## Deployment

This backend needs a small always-on server — a static page cannot hold the
API key, and the key must never be shipped to the browser.

- **Do not host it on this VM for production**: the machine restarts about
  every 2 hours, which would drop the backend (and any in-flight requests).
- Cheap options: a small VPS (e.g. Hetzner/Contabo ~$4–5/month), or the free
  tier of Render / Railway / Fly.io. Run it with:
  `SUPPLIER_API_URL=... SUPPLIER_API_KEY=... node server.js`
  or use a process manager (`pm2` / `systemd`) so it restarts itself.
- Set `CORS_ORIGIN` to the panel site's origin in production instead of `*`.
- Keep `data/` on persistent disk — it holds the order records.

## Security notes

- The supplier API key lives only in the server's environment. It is never
  written to a file, never put in the frontend, never logged, and never
  returned by any endpoint.
- The backend never asks for, stores, or touches wallet seed phrases,
  exchange logins, or any other credential — only the supplier API key.
- Order records contain only the customer's link, quantity and contact
  string — no card/payment details. Card payment happens on Paystack's
  hosted checkout; the Paystack secret key lives only in the environment,
  is never logged, and webhook signatures are verified before crediting.
