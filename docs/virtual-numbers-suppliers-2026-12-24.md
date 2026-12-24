# Virtual Numbers suppliers — research 2026-12-24

Braham wants Zorva to sell virtual numbers: customer picks country + website/app,
gets a foreign number, receives SMS OTP, creates account. No signup/purchase done.
Site section added Coming soon (not orderable) same day.

Note: SMS-Activate closed Dec 2025. Sites still using that name = scam risk.
All prices USD per one-time activation, move hourly with stock. Credits: 1 = ₦1,
rate used ~₦1,477/$.

## Supplier ranking

### 1. GrizzlySMS (grizzlysms.com) — best first test
- 180+ countries, 2,300+ services. SMS-Activate-compatible API (getNumber/getStatus/
  setStatus), rentals too. Min top-up $3. Pay: card, e-wallets, crypto (USDT/BTC/etc),
  PayPal reported.
- Prices: floor ~$0.01–0.04 low-demand. Snapshots Dec 2026: US Facebook $0.077,
  US OpenAI $0.13, US TikTok $0.088, UK TikTok $0.01, UK Google $0.075,
  India WhatsApp $0.85, France Telegram $1.70, Philippines Facebook $0.063.
- Refund to balance if no code in ~20 min. No published success rates; Trustpilot
  low (~2/5, codes not arriving / slow refunds) — test small first.
- Why first: cheapest broad catalogue + $3 test + USDT top-up fits ZPay flow.

### 2. 5sim (5sim.net) — cheapest, public prices + success rates
- 150–180 countries, 1,100+ services. REST API (Bearer token) + SMS-Activate format.
  Public guest price API with delivery % per route — good for auto-pricing.
- Prices: floor $0.008. WhatsApp from $0.06, Telegram from $0.10 (cheap countries);
  US Google $0.38–0.45, UK WhatsApp $0.70, France Telegram $2.49, Poland Telegram $0.91.
- Pay: crypto (22 coins, ~0.55% fee) main route; cards limited (Nigeria/South Africa
  reported working). Min top-up ~$1. Not open to US/Russia residents (Braham in
  Nigeria fine). Numbers live 10–20 min. Refund if no code.
- Why second: great API/pricing transparency; card limits + no rentals.

### 3. HeroSMS (hero-sms.com) — SMS-Activate successor
- 180+ countries, 700+ services, activations + rentals (1/3/7 days, UK 30–180d).
  API same shape as SMS-Activate. Wholesale tiers up to ~40% off by top-up volume.
- Prices: floor $0.006. US Telegram $0.32, US Google $0.11, US TikTok $0.027,
  UK Telegram $0.37, UK Google $0.046. WhatsApp US ~$0.20–0.60.
- Pay: crypto mainly (BTC/ETH/USDT/LTC); cards/local methods unconfirmed publicly.
  Balance withdrawal fee 5%. Deposit/withdrawal complaints reported — test tiny.
- Why third: cheap + rentals, but trust complaints; verify with $3–5 before wiring.

### 4. SMSPool (smspool.net) — premium non-VoIP, strict sites
- 150+ countries, 1,200+ services, non-VoIP (real SIM) claim, REST API +
  SMS-Activate-compatible endpoint. Rentals US 28d $18, UK 30d $20.
- Prices much higher: US WhatsApp $1.56, US Telegram $0.76, US Google $0.48,
  UK WhatsApp/Telegram $1.80. Min deposit $3 card (Stripe) + crypto.
- Why fourth: use only as fallback pool for WhatsApp/Google where cheap VoIP fails;
  margin thin at Nigeria retail prices.

Others noted: SMS-Man (200+ countries, rentals 90d, from $0.05), OnlineSIM,
TextVerified (US only, from $0.25). Nigeria retail competitors already selling:
Gsubz (US WhatsApp ₦2,280, US Telegram ₦760, UK WhatsApp/Telegram ₦532),
Nata (from ₦70, WhatsApp cheapest ₦290, Google ₦90), WhoGoes (US WhatsApp ₦600,
Telegram ₦460, Google ₦350), ZapSMSVerify (from ₦30–50). Market exists, prices
in naira, auto-refund in 20 min is standard expectation.

## Suggested retail pricing (credits, 1 = ₦1)
Dynamic: retail = supplier cost × ~3, floor 150 credits, rounded. Examples:
- Cheap countries (IG/FB/TikTok codes, cost $0.01–0.05): 150–250 credits
- US/UK Telegram/Google (cost $0.10–0.40): 500–900 credits
- US/UK WhatsApp (cost $0.30–0.85 cheap pool): 1,200–2,500 credits
- Rentals later: US 7d ~5,000 credits, 30d ~9,000 (vs Nata ₦5,350/₦8,550 WhatsApp)
Charge credits only when code arrives; auto-refund credits if no code in 20 min
(matches supplier refund, avoids support load). Cap max price per order in API call.

## Risks
- ToS: many apps ban virtual numbers; accounts can be banned/re-verified later.
  Never promise account survival. One-time number cannot receive later codes —
  warn buyers, upsell rental.
- Banned/recycled numbers: some numbers already used/banned on target site;
  success rates 45–85% by service in tests. Auto-retry with new number (max 3)
  then refund credits.
- Refunds/chargebacks: customers will demand money back when code/account fails.
  Credits-only refunds, no cash-out (existing Zorva policy) contains this.
- Paystack grey area: OTP/virtual-number resale is fraud-adjacent in processor
  eyes (account creation abuse). Same risk class as Accounts & Pages/Netflix.
  Keep Virtual Numbers wording neutral ("SMS verification numbers"), consider
  ZPay/crypto-only for this category if Paystack compliance pushes back.
  Do not sell numbers for banks/payment/government verification.
- Supplier risk: balances are prepaid and non-refundable to bank; suppliers close
  (SMS-Activate did). Keep supplier balance low ($10–20), top up as sales come.
- Abuse: bulk account creation/fraud buyers. Rate-limit per user, log orders,
  block repeat abuse.

## Next decision for Braham
Approve $3–5 USDT test top-up on GrizzlySMS (or 5sim) to test 10–20 real
activations (US/UK WhatsApp, Telegram, Google) and measure success rate before
building the auto-delivery flow (pick country/service → deduct credits → API
number → poll code → show code / auto-refund). No test = keep Coming soon.


---

## Extension 2026-12-24 (same day, second pass) — more number suppliers + add-ons

No signup/purchase/spend. Prices are public snapshots, move hourly; many
comparison sites in this niche are SEO/affiliate pages — labelled
**unverified** where only such a source exists. Credits 1 = ₦1, ~₦1,477/$.
Existing top picks unchanged: GrizzlySMS first test, 5sim backup. Nothing
below beats them on price+API; SMSBower is the best *new* cheap backup,
TextVerified the best US non-VoIP rental lane, Nigeria resellers are
competitors/price benchmarks, not wholesale suppliers (except FastSMS/Gsubz
API, at retail-ish naira prices).

### (1) Additional virtual-number suppliers

| service | supplier | cost (US/UK WhatsApp/Telegram/Google) | quality signals | API | payment | verdict |
|---|---|---|---|---|---|---|
| One-time + rentals ≤90d, 16 rental countries, 200+ countries, 1,000+ services | SMS-Man (sms-man.com, since 2018) | Floor $0.05. Telegram-channel price posts (unverified date): US WhatsApp $1.36–1.55, US Google $0.57, US Telegram real-SIM $1.24–1.40, UK WhatsApp $0.62, UK FB $0.04/IG $0.05. Older snapshot: US WhatsApp $0.20–0.50 — stale, ignore | Established; competitor test claims 88–94% success (unverified, rival site). Dynamic pricing, low price often out of stock | SMS-Activate-compatible `api.sms-man.com/stubs/handler_api.php`, api_key | Cards, PayPal, crypto, regional (reported; not on homepage) | Backup only. US WhatsApp/Google far pricier than Grizzly/5sim; useful for obscure countries + 90d rentals |
| One-time 15-min + rentals 1/7/14/30d, 110+ countries | OnlineSIM (onlinesim.io, since 2013/2018) | Floor ~$0.01–0.05 low-demand, but premium routes: UK WhatsApp $3.50/code, rental from $3.39/day UK, WhatsApp from $0.21, Telegram from $0.75, Germany WhatsApp $5.23 / Google $1.44, France Telegram $5.50 (checked 18 Dec 2026) | Trustpilot ~2.0/5, 149 reviews; recycled-number complaints; charge only on SMS received (own claim) | Own REST API + webhooks | Cards, Apple/Google Pay, Alipay, crypto, Perfect Money | Skip for resale — 3–10× Grizzly on WhatsApp/Telegram. Only if a route is stocked out elsewhere |
| US-only non-VoIP (real SIM), one code + voice + rentals 1d–1yr, 2,400+ services | TextVerified (textverified.com, since 2018) | US WhatsApp $1.50, Telegram $0.75, Google $0.75, OpenAI $0.25 (13–17 Dec 2026); voice $2.50; rentals: WhatsApp 1d $1.90 / 7d $3.00 / 30d $4.80 / 1yr $48, Google 30d $3.00, Telegram 30d $6.40 | Trustpilot 2.2/5 (93 reviews) but long-running, SOC2 claim, credits only used if code arrives | REST API v2, bulk discounts, Chrome ext | Stripe cards, BTC/LTC/ETH/USDC/USDT/XMR | **Top pick for premium US lane**: sell as "US non-VoIP" at 3,000–4,000 credits/code, rentals 30d ~12,000 credits. Backup: SMSPool (already listed) |
| One-time marketplace, seller tiers gold/silver/bronze, temp mail too, 200+ countries claimed | SMSBower (smsbower.app/.org/.net; API docs smsbower.page — domain churn is a flag) | Floor $0.004, cluster $0.01–0.10. 17 Dec 2026 lowest non-virtual: US Telegram $0.53, US Google $0.10, US OpenAI $0.13, UK Telegram $0.27, UK Google $0.022, UK TikTok $0.007. WhatsApp US/UK not in snapshot — unverified | Trustpilot 2.6/5, only 11 reviews; no published success %; 25-min window, auto-refund to balance | SMS-Activate-style getNumber/getStatus + prices v1/v2/v3; Python/Node clients exist | Bank cards; USDT/TRX in API | **Best new cheap backup** after Grizzly/5sim — same API shape, so one integration covers all. Test $3–5 only; domain churn = keep balance tiny |
| One-time, 260+ countries, 200+ platforms | Tiger SMS (tiger-sms.com, since 2022) | Floor $0.03; popular $0.15–3.00 claimed; per-country prices behind signup — US/UK WhatsApp/Telegram/Google unverified | Trustpilot ~2.5–3.6/5, 44–53 reviews; uncredited-deposit complaints ($10, $100 USDT) Sep 2026; one test claims 2–3% delivery on worst routes (unverified, rival) | Bulk API, Telegram bot | Cards, PayPal, Alipay/WeChat, e-wallets, crypto; min top-up $1 | Skip — deposit-credit complaints + hidden prices. No advantage over SMSBower |
| One-time + private 30d US/CA rentals, 190+ countries, 500+ apps | PVACodes (pvacodes.com) | Floor $0.01 claimed / $0.15 starting on Capterra+G2 listings (conflict — unverified); top-up from $1–5, 3–15% bonus packs; US/UK WhatsApp/Telegram/Google not published | No independent reviews found; marketing is forum-spam/press-release style — weak signal | REST API, wholesale/reseller on request | Unverified (prepaid wallet) | Skip until a real price list + reviews exist. Do not prepay |
| One-time, Asia-leaning (China/SE Asia + US/UK/ZA only) | GetSMSCode (getsmscode.com) | $0.20–0.60/code; Google: China $0.20, UK $0.30, US $0.60 (API docs example) | Rated 1.4/5 by one review site (unverified); narrow coverage, no EU/LatAm/ME | Own API (project list, get number/code) | Prepaid, methods unverified | Skip — narrow + pricier than Grizzly on US Google |
| Nigeria retail resellers (benchmark, not wholesale) | Nata (nata.ng), Gsubz (gsubz.com), ZapSMSVerify, WhoGoes, FastSMS Verify (fastsmsverify.ng) | 24 Dec 2026: Nata from ₦70, WhatsApp cheapest ₦290 (ZA), Telegram ₦160 (Cameroon), Google ₦90 (Canada); US WhatsApp rental 7d ₦5,350 / 30d ₦8,550. Gsubz from ₦15.20, US WhatsApp ₦2,280, US Telegram ₦760, UK WhatsApp/Telegram ₦532. ZapSMSVerify from ₦30, US from ₦50. FastSMS: numbers+VTU+eSIM+USD cards, claims Developer V2 API + wholesale | Local trust, naira wallet, 20-min auto-refund standard. FastSMS/Gsubz API prices behind account — unverified; Gsubz API is mainly VTU (data/airtime), virtual-number API access unconfirmed | FastSMS: REST V2 claimed; Gsubz: `api.gsubz.com` (VTU; ask support for API level). Others: none public | Naira bank transfer/wallet | Use as retail price ceiling: Zorva must beat/match ₦532 UK WhatsApp, ₦760 US Telegram, ₦2,280 US WhatsApp. Buying from them = no margin. Only revisit FastSMS API if Grizzly/5sim top-up fails |

**Updated pick order:** 1) GrizzlySMS test, 2) 5sim, 3) SMSBower (same
SMS-Activate API, cheap UK), 4) TextVerified premium US non-VoIP + long
rentals, 5) SMS-Man obscure countries/90d rentals. OnlineSIM/Tiger/PVACodes/
GetSMSCode: no.

### (2) Other add-ons worth offering

Margin math: SMM wholesale is per-1,000 via standard API v2 (PerfectPanel
shape — same as SMMGen), so most rows are "add service IDs to existing
catalogue", near-zero build. Retail guide: 2.5–4× wholesale, floor ~150
credits/order. Demand: Nigeria = Telegram/WhatsApp-adjacent, music
(Audiomack/Spotify), TikTok live, VTU data; global = Discord/Reddit/Spotify,
proxies, traffic.

| service | supplier | cost | quality signals | API | payment | verdict |
|---|---|---|---|---|---|---|
| Discord members, Reddit members/upvotes, Spotify plays/followers, SoundCloud plays | Existing SMM wholesale (SMMGen if stocked; else any API-v2 panel — world medians 17 Dec 2026, PanelCompare) | Per 1k median: Discord offline members ~$7.8–8.2 (cheap listings $1.5–1.6), Reddit members $8.29, Reddit upvotes $28.12, Spotify plays $1.15, followers $0.75, monthly listeners $2.70, SoundCloud plays $1.87, followers $20.53. Floor listings far lower (Spotify from $0.05/1k, Discord from $1.49/1k) = bot quality | Drops common; Reddit fuzzes/removes votes; Spotify can flag artificial streams and remove tracks — warn, drip-feed only | API v2 standard | USDT/card via panel balance | **Add now** (catalogue only): Spotify/Audiomack plays (NG artists), Discord members, Reddit members. Upvotes: high price, low survival — list with warning or skip. SoundCloud followers too dear |
| Livestream viewers (TikTok/YouTube/Twitch/Kick) + comments | API-v2 panels | TikTok live viewers 30min $1.94/1k (one panel); Kick live 2h from $0.17/1k; Twitch from $0.03–0.14/1k floor. Comments: Kwai positive $0.79/1k floor; IG/YT custom comments typically $5–30/1k (unverified range) | Viewers vanish at stream end (expected); platforms may not count toward monetisation; comments drop/spam-flag | API v2, order after going live | USDT/card | **Add TikTok live viewers** — strong NG creator demand, sell per-30/60min packs (e.g. 100 viewers 1h ~800 credits). Comments: add custom-comment service, moderate text |
| Website traffic | API-v2 panels | From $0.08–0.16/1k floor, ~$0.57/1k typical listing | Bot traffic, ~0 conversions, can hurt analytics/AdSense (invalid traffic = AdSense ban risk) | API v2 | USDT/card | List cheap with "not for AdSense" warning, or skip. Low repeat demand |
| SEO backlinks | Panels/marketplaces (unverified pricing) | Spam-link packages pennies/link; real guest posts $30–300+ each (unverified) | Spam backlinks can trigger Google penalties; quality unverifiable pre-buy | Mostly manual | Crypto/card | **Skip** — support/refund pain, penalty risk to buyer, no API quality control |
| Google/Trustpilot reviews | Panel inventory vs specialist brokers | Panel $0.30–1.00/review, 10–30% 90-day survival, purged in 2–4 days; specialist $6–22/review (ReviewSell $9→$6.50 bulk; OrderBoosts $17–20) | Buying reviews violates Google policy + US FTC rule (since Oct 2024, penalties); profile can be restricted/publicly flagged | Manual/Telegram ordering, no clean API | Crypto/card | **Skip fake reviews.** Optional legit alternative: review-request tool (link/QR for real customers) — different product, low priority |
| Proxies (residential/mobile/ISP/datacenter) | Cheap resellers (e.g. TopStars/CrazyShops-type) vs legit (Decodo ex-Smartproxy, IPRoyal, Webshare, DataImpulse) | Reseller: residential ~$1.57–2.80/GB, mobile ~$2.05–5.60/GB, ISP ~$2.13/IP, datacenter ~$1.03–1.40. Legit: Decodo $4/GB PAYG ($3.75 @3GB), IPRoyal $7.35/GB non-expiring, Webshare $3.50/GB, DataImpulse $1/GB, Bright Data $8/GB + KYC | Cheap pools = shared/abused IPs, account-ban risk for buyers; legit = KYC, no reselling without agreement (unverified per vendor) | Resellers: instant credentials; legit: API but resale terms unclear | Crypto/card | **Add via reseller only**, small packs (1GB residential ~4,500 credits). Pairs with virtual numbers/accounts. Never promise "clean/undetectable" |
| Aged Gmail / email accounts | AccsMarket, account marketplaces (CrazyShops-type) | Fresh/PVA Gmail $0.40–0.85 bulk; aged 30d+ ~$1.15–1.21; old 2005–15 $2.66; junk tier $0.03 | 24–72h replacement only; Google suspends bulk-login accounts; recovery-email reclaim risk | Marketplace API varies; often manual delivery | Crypto/card | Already in Accounts & Pages lane — keep manual/coming-soon, aged Gmail as listed item with 48h replacement wording. Paystack grey-area same as numbers |
| Nigeria VTU: data/airtime/bills | VTUAgent, Gsubz API, DataMobile, Vtyield/ClubKonnect-type | API data: MTN 1GB ₦425–512, Airtel 1GB ₦356–974, Glo 1GB ₦348–424 (varies by plan/validity); airtime commission 1.5–2% | Instant delivery, auto-refund on failure (claimed); SME/CG plans can be revoked by networks | REST API, wallet-funded, webhooks (VTUAgent/Gsubz documented) | Naira bank transfer | **Strong NG add-on**: daily repeat demand, legit for Paystack, brings users who then buy boosts. Margin thin (₦50–150/GB) — volume play. Top pick VTUAgent (public API prices, no setup fee claimed), backup Gsubz |
| Travel eSIM/data | Airalo Partner API, eSIM Go, or via HasrinPay/Gsubz/FastSMS | Wholesale behind application; eSIM Go min top-up ~$1,000 (unverified, varies); Airalo: sell at/above retail, margin = retail−net price. NG 1GB/7d example ₦1,500 via HasrinPay docs | Legit product, support = activation failures; demand = travellers, small in NG | REST API, QR delivery | Card/bank; prepaid balance | Later, via aggregator (HasrinPay/Gsubz) to avoid $1k float. Not a launch item |
| Gift cards / game top-ups | Reloadly/Bitrefill-type APIs, TopStars-type resellers (762+ brands claimed) | Margin typically 1–5% (unverified); fraud/chargeback exposure high | Stolen-card / region-lock / already-redeemed complaints industry-wide; Paystack likely hostile | API available | Crypto/card | **Skip for now** — thin margin, fraud magnet. Game top-ups (PUBG/Free Fire UC/diamonds) via Gsubz-type API safer if demand shows |
| Verification-badge help (Meta Verified etc.) | Direct from Meta/X; "agents" reselling = scam-prone | Meta Verified is a direct subscription (~$12–15/mo web, varies by country — unverified); no legitimate wholesale/API | Anyone selling guaranteed badges is fraud/impersonation risk | None | — | **Skip.** At most a free help article: how to subscribe yourself. Never take money for a badge |
| Crypto exchange (buy/sell USDT for naira) | Own float / P2P | Spread 1–3% typical NG P2P (unverified) | **Regulated**: Nigeria VASP/SEC + bank-account freeze risk; Paystack will not touch it | — | — | **Skip.** Zorva Credits + ZPay deposit already covers the need without becoming an exchange |

### Priority order for Zorva
1. **Now, catalogue-only (existing SMMGen/API-v2):** TikTok live viewers,
   Spotify + Audiomack plays/followers, Discord members, Telegram/IG custom
   comments, website traffic (with AdSense warning).
2. **Next build:** Virtual numbers (Grizzly → 5sim → SMSBower failover,
   TextVerified premium US), proxies 1GB packs via reseller.
3. **Nigeria repeat-traffic build:** VTU data/airtime via VTUAgent/Gsubz API.
4. **Later/manual:** aged Gmail (existing Accounts lane), eSIM via aggregator.
5. **Never:** fake reviews, SEO spam backlinks, badge-selling, crypto
   exchange, gift cards (until fraud controls exist).

### Sources (accessed 24 Dec 2026)
- SMS-Man: smsping.net/en/guides/sms-man-alternative (checked 12 Nov 2026);
  onlinesim.com/platforms/smssman.html (checked 6 Dec 2026);
  telegram.dog/s/smsman_news price posts.
- OnlineSIM: onlinesim.io/verification-code/whatsapp, /telegram,
  /phone-number-verification/united-kingdom/whatsapp;
  sms-activater.com/reviews/onlinesim-io (prices 18 Dec 2026).
- TextVerified: verifywith.io/compare/verifywith-vs-textverified and
  smsrec.com/alternatives/textverified (13–17 Dec 2026);
  realsimnumbers.com/research/sms-verification-price-index-2026 (18 Oct 2026).
- SMSBower: smsrec.com/alternatives/smsbower (17 Dec 2026);
  proxies.sx/partners/sms-verification/smsbower (May 2026).
- Tiger SMS: sms-activater.com/reviews/tiger-sms-com; medialeto.com
  (20 Dec 2026); Trustpilot tiger-sms.com.
- PVACodes: capterra.com/p/10270445/PVA-Codes; g2.com/products/pva-codes
  (Nov 2026) — listings vendor-supplied, unverified.
- GetSMSCode: sms-activater.com/reviews/getsmscode-com (Sep 2026).
- Nigeria: nata.ng/virtual-numbers and gsubz.com/virtual-numbers
  (checked 24 Dec 2026); zapsmsverify.com.ng; fastsmsverify.ng;
  gsubz.com/api_doc.
- SMM add-ons: panelcompare.com census pages (17 Dec 2026 world medians);
  4xpanel.com/apps; 4snsplus.com/platforms; colibripanel.com/en/reddit;
  snssupporter.site; smmexclusive.net.
- Reviews: es.greviews.org/vs-smm-panels; reviewsell.com/products/
  google-reviews; orderboosts.com/pricing; rating-matters.com (19 Dec 2026).
- Proxies: altaitools.com (12 Dec 2026); topstars.io; crazyshops.store.
- Gmail accounts: portfolium.org bulk-Gmail roundups (affiliate, unverified
  prices); crazyshops.store live listings.
- VTU/eSIM: vtuagent.com/developer-api; datamobile.com.ng;
  vtyield.com comparison (Dec 2026, vendor-biased); hasrinpay.com/docs;
  cartapi.io Airalo vs eSIM Go (30 Nov 2026).
