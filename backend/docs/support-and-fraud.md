# Zorva — customer support + anti-fake-token safeguards

Built 2026-12-23. Backend only for now; the site form that calls these
endpoints is a separate step.

## Support system (what exists)

| Piece | Detail |
| --- | --- |
| Create ticket | `POST /api/support/tickets` `{name, email, orderId?, category, message}` → `201` ticket + instant `autoReply` |
| Customer status | `GET /api/support/tickets/:id?email=` — id + matching email, wrong email = 404 (no existence leak) |
| Admin list | `GET /api/admin/support/tickets?status=&category=&limit=&offset=` |
| Admin read/reply | `GET` / `PATCH /api/admin/support/tickets/:id` `{message?, status?, priority?}` |
| Admin guard | `ADMIN_TOKEN` env (min 16 chars), `Authorization: Bearer …`, timing-safe compare, **fail-closed**: unset = 503, wrong = 401 |
| Storage | `data/support-tickets.json`, atomic writes |
| Alert | Every new ticket fires the Telegram notifier (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`); no-op if unset |
| Abuse limits | 5 tickets/hour/email (`SUPPORT_RATE_LIMIT_PER_HOUR`), honeypot field, link cap, length caps |

Categories: `deposit_not_reflecting`, `wrong_network`, `fake_token`
(all auto-priority **high**), `order_drop_refill`, `order_status`,
`account`, `other`. If a customer picks `other`, the category is
detected from the message text so the auto-reply still matches.

### Instant auto-replies (FAQ)

Every ticket immediately returns a canned answer for its category, so
customers are helped even when Braham is offline:

- **Deposit not reflecting** — confirmation times per network, exact
  unique amount rule, "do not send again", what to send support
  (method/amount/network/tx hash or Paystack reference).
- **Order drop / refill** — refill eligibility depends on service
  bought, send order id + link + start/current count, don't reorder
  the same link during a refill.
- **Wrong network** — not auto-credited, may be unrecoverable, send
  network/amount/tx hash/address, beware "recovery" scammers.
- **Fake token** — lists the official USDT contract per chain (below),
  fake = no credit/no conversion, don't interact with suspicious tokens.
- **Order status / account / other** — timelines, what info to include.

Every auto-reply repeats: support never asks for seed phrase, password
or OTP.

## Anti-fake-token safeguards (already enforced in `crypto.js`)

The core rule: **a token's name/symbol/logo prove nothing — only the
contract address does.** Anyone can mint a worthless token called
"USDT". The watcher therefore never looks at names:

1. **Official contract only, per chain.** EVM watcher queries
   `eth_getLogs` with `address = <official USDT contract>` — transfers
   of any other token literally never reach the matcher. Solana watcher
   reads balance deltas for the official mint only.
   - BEP-20 (BSC): `0x55d398326f99059fF775485246999027B3197955`
   - Polygon: `0xc2132D05D31c914a87C6611C10748AEb04B58e8F` (canonical
     Polygon USDT; symbol shown as USDT0 since Aug 2025)
   - Solana: `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`
2. **Exact unique amount.** Each invoice is base + random 0.001–0.999
   suffix (pay exactly `10.437` USDT). Only an exact-amount transfer
   from the official contract matches an invoice; suffixes stay
   reserved 24h so a late payment can't match someone else's invoice.
3. **Confirmations before credit.** BEP-20 15, Polygon 64,
   Solana finalised commitment — a reorged/fake-confirmed transfer
   never credits.
4. **Idempotent credit** by `crypto:<chain>:<txHash>:<logIndex>` —
   replaying or re-polling the same transfer credits once.
5. **Public address only on the server.** No private key/seed anywhere
   in the backend, so even a server compromise cannot move funds.
6. **No-credit policy, stated up front** (FAQ + invoice instructions):
   wrong network, wrong amount, or non-official token = no automatic
   credit. Wrong-network recovery only if funds landed in a wallet
   Zorva controls on that network, minus network fees, no guarantees;
   fake tokens are never convertible/refundable.

### Known gaps / next hardening steps

- **Unmatched real payments are silent.** A real USDT transfer with a
  wrong amount (or after 24h) currently matches nothing and alerts
  nobody. Next: alert on any official-USDT transfer to the receive
  address that matches no invoice, so support can reconcile manually
  instead of the customer discovering it.
- **Address-poisoning / lookalike addresses:** customers should be
  told to copy the address from the invoice only and verify the full
  address, never from transaction history or a DM.
- **Admin token** is a single shared secret: rotate it if it ever
  leaks, keep it out of chat/git, and put the backend behind HTTPS
  before exposing admin routes publicly.
- Ticket data contains names/emails/messages: back up `data/`, and
  delete resolved tickets older than ~12 months.
- If ticket spam appears despite rate limits, add a CAPTCHA on the
  site form (backend limits stay as the second layer).

## Support SLA flow (recommended)

1. **Instant (0 min):** auto-reply FAQ on ticket creation.
2. **First human reply:** target ≤2 hours, 08:00–22:00 WAT;
   deposit/payment tickets first (they're auto-flagged high priority
   and ping Telegram immediately).
3. **Resolution targets:** deposit tracing same day; refill requested
   within 24h of counts being provided; wrong-network verdict
   (recoverable or not) within 48h.
4. **Escalation:** anything involving money stuck >24h, a suspected
   scam/impersonator, or a supplier failure gets a same-day decision —
   credit, refund to wallet, or a clear written no with the reason.
5. Close the loop on the ticket itself (status `resolved`), so the
   customer can see the outcome with id + email — not only in chat.

## Telegram channel/group recommendation

- **Public channel (announcements only):** price changes, downtime,
  new services, official links pinned. One-way = no scam replies in
  public, and it doubles as proof the business is alive.
- **Support stays on tickets** (traceable, tied to order/payment),
  with the bot alerting Braham privately on each new ticket. A public
  support *group* is not recommended at launch: scammers join, copy
  admin names/photos, and DM customers "support" messages asking for
  seed phrases/extra payments — the #1 fraud pattern for panels.
- If a group is added later: admins never DM first, never ask for
  seed/password/OTP/extra payment, official handles pinned, and any
  "support" contact not listed on zorvahub.org is fake. State this on
  the site and in the channel description.
- Publish exactly one support route on the site (ticket form +
  support@zorvahub.org) so customers can spot impersonators.

## Setup checklist

1. Set `ADMIN_TOKEN` (long random string) in the backend env.
2. Set `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` so tickets ping you.
3. Site step (separate): support form → `POST /api/support/tickets`,
   show the auto-reply + ticket id, status lookup by id + email.
4. Tests: `node test/support-test.js` (16 checks, mocked, no live calls).
