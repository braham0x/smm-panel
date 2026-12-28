# ZPay for Business — MVP (2026-12-25)

Other businesses accept USDT (BEP-20 / Polygon / Solana) through Zorva infrastructure.

## Flow
1. Merchant applies on zorvahub.org (ZPay for Business) or `POST /api/zpay/merchants/register` → pending, Telegram alert to Braham.
2. Braham approves: `POST /api/admin/zpay/merchants/:id/approve` (admin token) → `apiKey` (`zp_live_...`) + `webhookSecret` shown once. Only API-key hash stored.
3. Merchant creates invoice: `POST /api/zpay/invoices` Bearer API key `{amountUsd, network, reference, metadata?}` — idempotent on reference. Returns exact USDT amount + pay-to address (unique suffix matching, same watcher as Zorva credits).
4. Customer pays exact amount on chosen network. Watcher confirms (BSC 15, Polygon 64, Solana finalized).
5. Signed webhook `invoice.paid` to merchant webhookUrl, header `X-ZPay-Signature: sha256=<HMAC-SHA256(webhookSecret, rawBody)>`, retried with backoff up to 8 attempts via minute cron.
6. `GET /api/zpay/invoices`, `GET /api/zpay/invoices/:id`, `GET /api/zpay/balance`.

## Fees (proposal)
1% per paid invoice, min $0.10, deducted from settlement. No monthly fee, no setup fee in beta. Compare: card processors ~1.5%+; crypto gateways 0.5–1%. Raise/lower per merchant via `fee_bps`.

## Settlement
Manual in MVP: net balance tracked in `/api/zpay/balance`, Braham pays out to merchant payout address on request. Automated payout needs fresh-address/HD wallet + hot-wallet security design — phase 2.

## Risks / phase 2
- Shared receiving addresses + unique-amount matching: works, but fresh address per invoice is cleaner at volume.
- Custody: Zorva holds merchant funds until payout — trust + accounting discipline required; keep merchant ledger separate (done: merchant_id on invoices, never credits Zorva wallets).
- KYC/AML, prohibited businesses, refund policy: define before public launch. Manual onboarding controls this in beta.
- Dashboard: merchant self-serve login, key rotation, payout requests, test mode keys.
