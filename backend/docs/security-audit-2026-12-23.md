# Zorva / ZPay security audit — 2026-12-23

Scope: backend/, site export, live zorvahub.org headers, GitHub repo file list.
Suite after fixes: 78 passed, 0 failed (incl. new test/security-test.js, 13).
Not pushed to GitHub (separate approval). Site fixes are in site/index.html +
export copy only — artifact source must get same esc() changes or next
export/redeploy overwrites them.

## Fixed

### Critical
1. **Free orders** — POST /api/orders placed supplier orders with no auth and
   no payment, draining the SMMGen balance. Now: customerId required,
   server-computed price (client price ignored), wallet debit before
   supplier call, auto-refund on supplier failure, 402 if insufficient,
   Idempotency-Key replay returns same order without double debit.
   Cancel refunds wallet once after supplier confirms.

### High
2. **Supplier balance public** — GET /api/balance now admin-token only.
3. **Wallet leak** — GET /api/wallet/:id exposed email, virtual account
   number and transactions to anyone guessing a customerId. Now requires
   matching email or admin token; wrong email = 404.
4. **Order ownership** — GET/cancel/refill any order by 6-char Math.random
   id. Now owner customerId or admin; ids are ZRV- + 12 hex (crypto random).
5. **Wallet hijack via fund endpoints** — fund card/DVA/crypto with someone
   else's customerId + different email refused; Paystack customer code no
   longer overwritten by a later request.
6. **CORS `*` default** — default allowlist zorvahub.org + www; reflect only
   allowlisted Origin. API security headers: CSP default-src 'none',
   nosniff, frame DENY, no-referrer, no-store.
7. **No rate limits** — per-IP limits: global 600/h, orders 20/h, fund 30/h,
   support 10/h (+ existing 5/h/email), admin-auth failures 20/h,
   wallet/ticket reads capped. Body 64KB cap already existed; added
   JSON content-type enforcement (415), header/request timeouts.
8. **Site XSS** — supplier service name/category/start/speed, cart
   title/detail, track-order id/status were injected via innerHTML
   unescaped. Now esc() everywhere (double-esc at source removed).

### Medium
9. Health endpoint leaked supplier name/URL — booleans only now.
10. Paystack webhook: verify response must match reference + NGN currency +
    sane integer amount; metadata customerId validated. (HMAC timing-safe
    + verify + idempotent credit were already correct.)
11. Crypto: tx replay guard (one tx funds one invoice ever), max 10 pending
    invoices per customer, public invoice no longer exposes customerId.
    Official-contract-only matching, exact unique amount, confirmations
    were already correct — fake tokens cannot credit.
12. Support ticket ids 32-bit → 64-bit random.
13. Strict integer parsing (quantity "1000abc" refused), link URL parsed,
    credentials/private hosts refused, reserved customerIds
    (__proto__/constructor/prototype) refused.
14. Atomic orders.json writes; unique tmp names for wallet writes.
15. Live site headers: only nosniff + referrer-policy present, ACAO `*`,
    no CSP/HSTS/X-Frame-Options. Added site/_headers for Cloudflare Pages
    (CSP, HSTS, frame DENY, permissions-policy) — takes effect only when
    deploy includes _headers; current deploy helper uploads index.html only.

## Checked, already OK
- Secrets: none in GitHub repo (tracked files scanned; only placeholder
  `sk_live_…` in README). .env/data gitignored. Keys env-only, never logged.
- Dependencies: zero npm dependencies — no supply-chain surface.
- No SQL anywhere (JSON files) — no SQLi. No file paths from user input —
  no path traversal. Admin token timing-safe, fail-closed.
- Wallet credit idempotent by reference; debit now likewise, no overdraw.
  Single-process sync writes are race-safe; **multi-instance hosting would
  break the JSON ledger — run exactly one backend instance** until a real DB.

## Remaining / before launch
1. **No real user auth.** customerId+email is a bearer-ish identifier, not
   login. Anyone who learns both can spend that wallet. Build accounts
   (email OTP/password + session) before real money; until then treat
   customerId as a secret and generate it server-side random, never let
   users pick guessable ids.
2. Site admin preview gate accepts any 4+ char password (local demo only,
   labelled) — remove from production site; it invites confusion/attacks.
3. Paystack fee accounting: wallet credits the full verified amount. If the
   customer pays amount+fee on top, the fee part must not become spendable
   balance — decide and implement before live keys.
4. Backend must sit behind HTTPS (reverse proxy / platform TLS); it binds
   127.0.0.1 plain HTTP by design. Set ADMIN_TOKEN 32+ random chars,
   CORS_ORIGIN exact, NODE_ENV=production on host.
5. Unmatched real USDT (wrong amount/late >24h) still silent — alert for
   manual reconciliation (already noted in support-and-fraud.md).
6. Refund on partial cancel: full-price refund on supplier cancel; if
   supplier partially delivered and keeps part charge, Zorva eats it.
   Reconcile with supplier charge on cancel when API exposes it.

## ZPay per-invoice deposit addresses (HD xpub) — design assessment
Not implemented; separate build. Verdict: **sound design, safer than static
address + unique-amount matching, if built as watch-only.**

- **Keys:** server holds only account-level **xpub** (EVM m/44'/60'/0') and
  Solana view key equivalent. No seed/private key ever on server, in env,
  or in chat. Braham keeps seed offline (hardware/paper); sweep/signing
  done from his wallet. Server compromise = privacy leak + invoice
  manipulation, **cannot steal funds** — same guarantee as today.
- **Privacy leak is the main xpub risk:** anyone with xpub can derive and
  watch every deposit address/balance forever. Treat xpub as sensitive
  (env secret, never in repo/site/logs), rotate to a fresh account if leaked.
  Never derive from an xpub whose seed also holds other funds.
- **Derivation:** one index per invoice, never reuse an address (reuse
  breaks matching + privacy). Persist index counter atomically with invoice
  creation; index reuse after crash = two customers, one address = miscredit.
  Gap limit: sweeps/recovery must scan beyond highest issued index.
- **Matching improves:** address itself identifies invoice, so exact-amount
  suffix trick can drop; accept >= invoiced amount, credit actual received
  (still official-contract-only + confirmations; fake tokens still ignored).
  Wrong-network sends to a derived EVM address are recoverable by Braham
  (same key controls BSC+Polygon) — better than static.
- **Watcher scaling:** EVM getLogs with many `to` topics: topic filter
  accepts a list of addresses (OR) — batch in chunks (e.g. 100-500
  addresses/query) or filter by contract only and match locally; public RPC
  rate limits become the bottleneck past ~thousands of open invoices.
  Solana: one token account per derived address = many accounts to poll;
  consider per-customer (not per-invoice) Solana address + amount matching,
  or a paid RPC/indexer. Prune expired invoice addresses from watch set
  after late-payment window (24h) to bound set size.
- **Sweep risk:** funds sit scattered across derived addresses until Braham
  sweeps; each sweep costs gas (BSC/Polygon cheap, but USDT sweep needs
  native gas in each address first — fund-then-sweep two txs per address).
  Batch sweeps weekly / above threshold; small deposits may cost more to
  sweep than they're worth — set minimum deposit accordingly. Until swept,
  balance is Braham's but fragmented; accounting must track per-address.
- **Abuse:** invoice spam now also burns derivation indexes/addresses —
  keep per-customer pending cap (added: 10) + IP rate limit (added).
