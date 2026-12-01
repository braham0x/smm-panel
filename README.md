# SMM Panel

A social media services panel: buy followers, likes, views, comments and Telegram subscribers, plus a marketplace for social media accounts. Customers pay by bank transfer or crypto.

## Parts

- **Storefront** — the public website. Built as a Muse web artifact (slug `smm-panel`). It has a 20-service catalogue priced in Naira per 1,000, an accounts marketplace, and an order + tracking flow.
- **Backend** — `backend/` (plain Node.js, zero dependencies). Talks to a wholesale SMM supplier's API (standard Perfect Panel `/api/v2`) and forwards customer orders automatically, polls order status, and applies the Naira markup. See [backend/README.md](backend/README.md).

## How orders flow

- **Manual mode (default, no backend needed):** the customer places an order, gets an order ID, pays by bank transfer or crypto, and sends payment proof on WhatsApp/Telegram. The owner fulfils it by hand.
- **Auto mode:** set `window.SMM_API_BASE` on the storefront to the backend URL and the site loads the live catalogue from the backend, sends orders straight to the supplier, and tracks live status.

## Connecting a real supplier

The backend is configured for JustAnotherPanel by default; switching supplier is a one-line `SUPPLIER_API_URL` change. It needs a supplier account, an API key (env var only, never in code), and a funded balance. Full steps in [backend/README.md](backend/README.md). The backend needs a small always-on host (VPS, Render/Railway free tier) — it cannot run on a static page, and the API key must never go in the frontend.
