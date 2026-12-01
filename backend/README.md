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
| `server.js` | HTTP API the site calls (`/api/orders`, `/api/services`, `/api/balance`, …) |
| `supplier.js` | Generic `/api/v2` client: services, add, status, balance, refill, cancel |
| `config.js` | All settings from environment variables (supplier URL, key, markup) |
| `mock-supplier.js` | Fake supplier for testing — no real money, no real orders |
| `test/test.js` | End-to-end tests (spawns mock + backend, checks everything) |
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

## Quick start (test with the mock supplier)

```sh
cd ~/workspace/smm-panel/backend
sh test/run-tests.sh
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

1. **Pick a supplier** (shortlist from research, 2026-12-01):
   - JustAnotherPanel (justanotherpanel.com) — cheapest proven source.
   - PRM4U (prm4u.com) — takes Binance Pay.
   - SMMWiz (smmwiz.com) — ~$1 minimum deposit, crypto accepted.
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
  string — no payment details. Customers still pay the panel owner directly
  (bank transfer / crypto) until a payment gateway is added.
