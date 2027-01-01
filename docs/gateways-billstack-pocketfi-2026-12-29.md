# BillStack + PocketFi gateways (2026-12-29)

Added after Kora rejected Zorva (virtual phone numbers) and Paystack
restricted boosting. Both fail-closed: health shows configured:false and
Add Funds shows "Coming soon" until secrets are set. No signup/spend done.

## BillStack — dedicated account per customer
- Signup: https://www.billstack.co/auth/jwt/register (dashboard.billstack.co)
- Secret to add in Cloudflare Worker zorva-api: BILLSTACK_SECRET_KEY
  (Bill_Stack-SEC-KEY-... from Settings → API Keys). Optional var
  BILLSTACK_BANK = PROVIDUS,SAFEHAVEN,9PSB preference order with fallback
  (PALMPAY excluded: needs each customer's NIN/BVN).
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
- Flow: user enters first/last name + phone, taps "Get my account number"
  → POST /v2/thirdparty/generateVirtualAccount/ {reference:
  ZRV-BS-<customerId>, email, phone, firstName, lastName, bank} (correct
  endpoint per docs.billstack.co/create-account.md; the originally guessed
  /reserved-accounts 404'd live 2027-01-01, fixed + deployed same day;
  webhook dedupe uses transaction_ref/wiaxy_ref, since reference =
  merchant_reference = account reference) → account stored in
  gateway_accounts. Transfer any amount; signed PAYMENT_NOTIFICATION
  webhook (x-wiaxy-signature-256 HMAC-SHA256 of "{timestamp}.{rawBody}",
  timestamp ≤5min old) credits amount received, once per transaction ref.
- Caveat: no transaction-verify endpoint in public docs; crediting
  requires signature + merchant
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

- 2027-01-01: Braham removed Kora + PocketFi from deposit UI completely
  (not using them); deposit methods now BillStack bank transfer (default),
  Bank transfer virtual account, Card, ZPay USDT. Minimum fund already
  100 credits; default amount changed 2,500 → 100 with 100 preset for
  the ₦100 test.

## 2027-01-01 PalmPay fraud-flag on 9PSB account
- Braham's test account 6301002260 (9PSB, -Sarah Omogunloye): PalmPay
  blocked his ₦100 transfer, "account flagged for fraud". No public
  BillStack-specific reports found; likely sender-app risk scoring of
  tier-0/no-KYC 9PSB virtual accounts (name mismatch Sarah vs sender
  may add risk). Not proof BillStack/9PSB is fraudulent.
- Fix deployed: bank preference PROVIDUS > SAFEHAVEN > 9PSB with
  automatic fallback if a bank is not enabled for the merchant;
  existing 9PSB customers auto-upgrade on next "Get my account number"
  (same merchant reference; webhook credits by signed reference, so
  payments to either bank account credit). Tests 30/30.
- Next: Braham refreshes zorvahub.org, taps Get my account number
  (name/phone still filled), should get Providus (or Safehaven)
  account, retry ₦100 from PalmPay. If that also flags, try another
  sender app (OPay/bank) to isolate PalmPay, then BillStack support.

## Update 2027-01-01 (Braham feedback)
- No name/phone form: BillStack account auto-created from Zorva email
  (name derived from email local part; placeholder phone 08000000000,
  env BILLSTACK_DEFAULT_PHONE). If BillStack rejects placeholder, API
  returns 422 code=needs_phone and payment page asks phone only.
- Dedicated payment page #dashboard/pay-transfer: loading spinner, big
  amount + big account number, Copy account number / Copy all details,
  bank/name/amount rows, 8s balance polling + manual check, paid state,
  back button.
- Deposit page shows only BillStack bank transfer + ZPay USDT.
  Removed: Kora, PocketFi, Card, generic virtual-account options.

## Update 2027-01-01 Safehaven also flagged
- Braham retry: Safehaven account also blocked as flagged for fraud
  (Providus apparently not enabled, fallback gave Safehaven). Two banks
  flagged = merchant-level flag / incomplete KYC-activation / no-BVN-NIN
  tier-0 virtual accounts scored by sender bank, not bank choice.
  Placeholder phone + email-derived name may add risk.
- Next: Braham checks dashboard KYC/verification/settlement status,
  sends BillStack support message (in chat report), tries one transfer
  from non-PalmPay app to isolate sender. Do not re-add PocketFi UI
  without Braham say; PocketFi secrets not configured.

## Update 2027-01-01 webhook root cause: NO signature headers live
- Smartcash ₦101 (12:26 UTC) + Kuda ₦100 (12:32 UTC) into Safehaven
  6014849408 landed at BillStack, webhook fired, credits did not reflect.
  D1 ledger empty, balances 0.
- Added webhook_events log (migration 0008). Logged retries prove
  BillStack sends NO x-wiaxy-signature-256/timestamp/legacy headers live,
  despite docs. Payload otherwise matches parser exactly
  (merchant_reference, transaction_ref, amount, account.account_number).
- Fix: signed path unchanged; unsigned accepted only if
  merchant_reference + account_number match DB AND BillStack
  getVirtualAccount API confirms same. Bad signature still 401.
  Stale signed retries accepted (ledger idempotent by transaction_ref).
- Fallback POST /api/payments/billstack/check (auth): getVirtualAccount,
  credits any transaction list returned, returns balance. Site
  "I've sent it" calls it; payment page restores after refresh/return
  (was blank: payState only set via openPayPage).
- Other panels (FlashyPanels/Xpiria/VTU): same pattern — dedicated
  account per customer, any amount, webhook auto-credit, min ₦100,
  9PSB default no BVN. Mature platforms log/reconcile webhook attempts;
  now we do too. Fastsmslogs: no public deposit docs found (login-walled).

## Update 2027-01-01 BillStack fee pass-through
- Braham asked: percentage to BillStack, add on top? BillStack publishes
  no collection rate (site/docs checked). VTU evidence: Peyflex charges
  NGN53.75 flat per BillStack deposit, deducted from amount sent
  (likely NGN50 + 7.5% VAT); Xpiria/FlashyPanels standard = funding
  charge flat/% taken from credited amount, shown upfront.
- Implemented: BILLSTACK_FEE_KOBO=5375 configurable. Customer chooses
  credits, payment page "Send this amount" = credits + NGN53.75
  (100 -> NGN153.75, 1,000 -> NGN1,053.75, 10,000 -> NGN10,053.75).
  Webhook/check credit received - fee (any-amount safe), fee logged,
  health exposes feeNgn. Previously full amount credited, fee (if any)
  came out of Braham's settlement margin.
- Caveat: confirm actual fee in BillStack dashboard settlement for the
  NGN100/101 test transfers; adjust BILLSTACK_FEE_KOBO if different.
