# BillStack + PocketFi gateways (2026-12-29)

Added after Kora rejected Zorva (virtual phone numbers) and Paystack
restricted boosting. Both fail-closed: health shows configured:false and
Add Funds shows "Coming soon" until secrets are set. No signup/spend done.

## BillStack — dedicated account per customer
- Signup: https://www.billstack.co/auth/jwt/register (dashboard.billstack.co)
- Secret to add in Cloudflare Worker zorva-api: BILLSTACK_SECRET_KEY
  (Bill_Stack-SEC-KEY-... from Settings → API Keys). Optional var
  BILLSTACK_BANK = 9PSB (default) / SAFEHAVEN / PROVIDUS / PALMPAY.
- Public key received from Braham 2027-01-01 and wired as plain var
  BILLSTACK_PUBLIC_KEY (wrangler.toml + deploy.py VARS + cfg), deployed;
  health shows billstack {configured:true, publicKeySet:true} after Braham
  added BILLSTACK_SECRET_KEY secret 2027-01-01. BillStack rejected the
  workers.dev webhook (must be on zorvahub.org/subdomain), so custom
  domain api.zorvahub.org was attached to zorva-api 2027-01-01 and
  https://api.zorvahub.org/api/health verified live. Remaining: Braham
  pastes webhook URL below in BillStack dashboard, then ₦100 test
  (create account, transfer, confirm credit + account-name display).
- Webhook URL to set in BillStack dashboard:
  https://api.zorvahub.org/api/payments/billstack/webhook
- Flow: user taps "Get my account number" → POST /reserved-accounts
  {reference: ZRV-BS-<customerId>, email, bank} → account stored in
  gateway_accounts. Transfer any amount; signed PAYMENT_NOTIFICATION
  webhook (x-wiaxy-signature-256 HMAC-SHA256 of "{timestamp}.{rawBody}",
  timestamp ≤5min old) credits amount received, once per transaction ref.
- Caveat: public docs did not expose a transaction-verify endpoint or the
  exact create-account body; crediting requires signature + merchant
  reference + stored account-number match. First live test: create account,
  send ₦100, confirm credit + Telegram alert; if create call errors, the
  API's own message is surfaced to fix the payload.

## PocketFi — hosted bank-transfer checkout
- Signup: https://pocketfi.ng (business verification; API keys in
  Settings → API Keys, webhooks in Settings → Webhooks)
- Secrets: POCKETFI_SECRET_KEY + POCKETFI_BUSINESS_ID (both required).
- Webhook URL: https://api.zorvahub.org/api/payments/pocketfi/webhook
- Flow: user enters name+phone (PocketFi requires them) → POST
  /checkout/request → redirect to payment_link; pending payment stored.
  Webhook (HTTP_POCKETFI_SIGNATURE HMAC-SHA512 raw body) and return-verify
  both re-confirm via POST /checkout/confirm; credit only on success
  status + exact amount match, once per payment_id.
- Docs fee evidence: virtual-account fee 0.9% capped (VAT excl.) — confirm
  in dashboard at signup before pricing promises.

## Skipped
- PaymentPoint: no official developer docs found (only third-party VTU
  guides; needs BVN/NIN per those). Not integrated — do not guess.
- TransactPay: official docs exist (transactpay.readme.io) but auth/
  webhook-signature/verify details were not fully verified this pass.
  Candidate next if BillStack/PocketFi onboarding fails.

## Tests
worker/test/worker-test.mjs: 29/29 pass incl. BillStack account+webhook
credit-once/bad-sig/stale-timestamp, PocketFi init/webhook/verify
credit-once/amount-mismatch/bad-sig, both unconfigured 503 + health false.
Migration 0007_gateway_payments.sql applied live via deploy.py.
