# Zorva API — Cloudflare Worker (free tier)

Rewrite of `../backend` (Node) for Cloudflare Workers + D1, so hosting is $0:
Workers free plan (100k req/day), D1 free plan, cron trigger every minute for
the ZPay crypto watcher. No server to rent, nothing sleeps.

## What's here
- `src/index.js` — whole API: auth (register/login, PBKDF2 + hashed session
  tokens; Google sign-in OAuth code+PKCE, JWKS-verified id_token), services catalogue (D1-cached), orders (wallet debit first at
  server price, refund on supplier failure/cancel, idempotency key),
  Paystack card + dedicated virtual account + HMAC webhook, ZPay USDT
  invoices + watcher (BEP-20/Polygon/Solana, unique exact amount,
  confirmations, replay-safe), support tickets + FAQ + admin, rate limits,
  CORS allowlist for zorvahub.org.
- `POST /api/manual-request` — Telegram Subscribers manual request
  (channel/target/current/contact/notes/ref) → D1 `manual_requests`
  (migration 0003) + Telegram alert via `notify()`. Site form posts it,
  copy-summary stays as fallback. Alert no-ops until
  TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID secrets are set.
- `migrations/0001_init.sql` + `0002_google_auth.sql` + `0003_manual_requests.sql`
  + `0004_virtual_numbers.sql` — D1 schema. Ledger reference = idempotency key;
  credit/debit are single D1 batch transactions, debit never overdraws.
- `test/worker-test.mjs` — local tests, real SQL via `node:sqlite` behind a
  D1-shaped adapter, mocked supplier/Paystack/RPC/GrizzlySMS. `npm test` (20 tests).
- `deploy.py` — deploy via Cloudflare API using the `custom.cloudflare`
  credential helper (no wrangler login needed).

## Customer auth change vs Node backend
Orders/wallet/funding now require `Authorization: Bearer <session token>`
from `/api/auth/register|login`. `customerId` in bodies is ignored/rejected
if it disagrees with the session — nobody can spend a guessed wallet.
Support tickets stay public (id + email lookup), admin routes use
`ADMIN_TOKEN`, supplier balance is admin-only.

## Deploy (once token has permissions, see below)
```bash
cd worker
python3 deploy.py            # creates D1, applies schema, uploads script,
                             # sets cron, enables workers.dev URL
# then set secrets (values never in code/chat):
#   SUPPLIER_API_KEY PAYSTACK_SECRET_KEY ADMIN_TOKEN
#   TELEGRAM_BOT_TOKEN TELEGRAM_CHAT_ID GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET
#   GRIZZLY_API_KEY
```
Or with wrangler: `wrangler d1 create zorva-db`, put the id in
`wrangler.toml`, `wrangler d1 migrations apply zorva-db --remote`,
`wrangler secret put <NAME>` x7, `wrangler deploy`.

After deploy: point Paystack webhook to `https://<worker>/api/paystack/webhook`,
site frontend API base to the worker URL (or route `api.zorvahub.org` to it —
needs Workers Routes permission + DNS record).

## Token permissions needed (blocker found 2026-12-23)
The saved Cloudflare token (Pages Edit + DNS Edit + Zone Read) gets:
- `GET /accounts/{id}/workers/scripts` → 200 (list only)
- `GET/POST /accounts/{id}/d1/database` → **401 Authentication error**
- `GET /accounts/{id}/storage/kv/namespaces` → **401**
- `GET /accounts/{id}/workers/subdomain` → **403**

Add to the token (Cloudflare dashboard → My Profile → API Tokens → edit
`zorva-hosting`, account = the zorvahub.org account):
- Account → **Workers Scripts → Edit**
- Account → **D1 → Edit**
- Account → **Workers KV Storage → Edit** (not used now, future-proof)
- Zone → **Workers Routes → Edit** (only for api.zorvahub.org custom domain)
Keep existing Pages Edit + DNS Edit + Zone Read. Then re-run `deploy.py`.

## Free-tier notes
- Cron runs every minute; EVM scan is chunk-bounded per run and progress
  persists in D1 `chain_state`, so it catches up over successive minutes.
- PBKDF2 60k iterations via WebCrypto; raise later if CPU headroom allows.
- D1 single-writer is fine at this scale; ledger stays integer kobo.

## Google sign-in setup (Braham, one-time)
1. https://console.cloud.google.com -> create/select project "Zorva".
2. APIs & Services -> OAuth consent screen: External, app name Zorva,
   support email, developer contact email; scopes openid/email/profile
   (default, non-sensitive); Publish app (else only test users can sign in).
3. APIs & Services -> Credentials -> Create credentials -> OAuth client ID
   -> Web application, name "Zorva Web".
   - Authorized JavaScript origin: https://zorvahub.org
   - Authorized redirect URI:
     https://zorva-api.abrahamomogunloye.workers.dev/api/auth/google/callback
4. Copy Client ID + Client secret into Worker secrets GOOGLE_CLIENT_ID and
   GOOGLE_CLIENT_SECRET (Cloudflare dashboard -> Workers -> zorva-api ->
   Settings -> Variables and Secrets -> Add -> Secret).
5. Verify: GET /api/health shows google.configured=true; site "Continue
   with Google" button links to
   https://zorva-api.abrahamomogunloye.workers.dev/api/auth/google/start
   and lands back on zorvahub.org/#login?token=<session> (or
   #login?error=google_unavailable|cancelled|failed).

## Virtual Numbers (GrizzlySMS)
- `GET /api/virtual-numbers/catalog|price`, `POST|GET /api/virtual-numbers/orders`,
  `GET /api/virtual-numbers/orders/:id` (polls code), `POST .../:id/cancel`.
- Price: supplier cost x3 markup, floor 150 credits, maxPrice capped at quote.
  Debit first (ledger ref `vn-order:<id>`), refund once (`vn-refund:<id>`) on
  supplier failure, cancel, or no code in 20 min (cron polls waiting orders).
- No `GRIZZLY_API_KEY` secret = Coming soon: catalog `configured:false`,
  buys 503, health `virtualNumbers.configured:false`. Set the secret in
  Cloudflare (Workers -> zorva-api -> Settings -> Variables and Secrets)
  to go live; no redeploy needed.
