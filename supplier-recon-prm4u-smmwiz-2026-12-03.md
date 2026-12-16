# Supplier recon — PRM4U + SMMWiz (2026-12-03)

Checked because JAP signup is blocked by a hidden referral-field requirement ("Referral field cannot be blank", no referral link exists). No account created, nothing paid. Both sites loaded fine, no CAPTCHA.

## PRM4U — prm4u.com
- Signup: https://prm4u.com/signup — Username, Email, Password, Confirm Password only. "Sign up with Google" option. **No referral needed** (no referral field, Terms mention none).
- Deposit (public only): "Cards, crypto and local banks" (local banks: India, China, Russia, Belarus). No coins named publicly; no minimum deposit stated. Only dollar figure shown: crypto top-ups from $100 get up to 15% extra — a bonus threshold, NOT a minimum.
- API: documented at https://prm4u.com/api — POST https://prm4u.com/api/v2, JSON, key param, actions services/add/status/balance/refill/cancel. Client libs linked (Python, Node, PHP, Go, cURL). Key location in dashboard not stated publicly ("create an account to get one").
- KYC: none mentioned publicly.
- Note: backend supplier.js (generic /api/v2 client) should work with this endpoint as-is; confirm on first real order.

## SMMWiz — smmwiz.com
- Signup: https://smmwiz.com/sign-up (also /signup) — Username, Email, **WhatsApp (required)**, First name, Last name, Password, Confirm Password. "Sign up with Google" option. **No referral needed.** More friction than PRM4U (WhatsApp + names required).
- Deposit (public only): UPI, Paytm, NetBanking, Cards, PayPal, Stripe, Crypto (BTC icon shown). No minimum verified publicly (FAQ has the question, answer in a collapsed disclosure). Terms: payments final, non-refundable; chargebacks may suspend.
- API: documented at https://smmwiz.com/api — POST https://smmwiz.com/api/v2, JSON, key param, actions services/add/status/balance/etc. Key "in your account or from the support team."
- KYC: none mentioned publicly.

## Bottom line
Neither has JAP's referral blocker. PRM4U is the simpler signup (4 fields). Deposit minimums + exact coins for both are only visible after login — verify on the first real account. PRM4U's $100 crypto figure is a bonus threshold, not a minimum; do not assume a few-dollar test deposit is possible until the deposit page is seen.
