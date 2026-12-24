# Zorva SEO — zorvahub.org (2026-12-23)

## Audit findings (live + export)
- Live title: `Zorva — Instant Followers, Views & Aged Accounts in Naira` — decent, missing "SMM panel" + "Nigeria" keywords.
- Meta description present but long (~240 chars, truncated in results) and says "activation pending" — remove once live, it kills clicks.
- Missing: canonical, Open Graph, Twitter card, robots meta, JSON-LD schema.
- `/robots.txt` and `/sitemap.xml` currently return the homepage HTML (SPA fallback) — files prepared in `site/`, must deploy as real files.
- One H1, 12 H2 — structure OK. Single-page site = one URL to rank; anchors don't rank separately.
- Page is 1.2MB single HTML (inlined logo) — slow on Nigerian mobile data; compress/extract images later.

## Exact tags to apply via artifact edit (replace title + description, add rest in <head>)
```html
<title>Zorva SMM Panel Nigeria — Buy Followers & Views in Naira</title>
<meta name="description" content="Buy Instagram followers, TikTok, YouTube and X views in Naira on Zorva, Nigeria's instant SMM panel. Fund by bank transfer, card or USDT. No password needed." />
<link rel="canonical" href="https://zorvahub.org/" />
<meta name="robots" content="index, follow" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="Zorva" />
<meta property="og:title" content="Zorva SMM Panel Nigeria — Buy Followers & Views in Naira" />
<meta property="og:description" content="Instant Instagram, TikTok, YouTube and X boosts priced in Naira. Fund by bank transfer, card or ZPay USDT. No password needed." />
<meta property="og:url" content="https://zorvahub.org/" />
<meta property="og:image" content="https://zorvahub.org/og-image.png" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="Zorva SMM Panel Nigeria — Buy Followers & Views in Naira" />
<meta name="twitter:description" content="Instant Instagram, TikTok, YouTube and X boosts priced in Naira. No password needed." />
<meta name="twitter:image" content="https://zorvahub.org/og-image.png" />
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"Organization","name":"Zorva","url":"https://zorvahub.org/","logo":"https://zorvahub.org/og-image.png","email":"support@zorvahub.org","description":"Nigerian SMM panel: instant followers, views and likes for Instagram, TikTok, YouTube and X, priced in Naira."}
</script>
<script type="application/ld+json">
{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[
{"@type":"Question","name":"Do you need my password?","acceptedAnswer":{"@type":"Answer","text":"Never. Every Zorva service runs off your public username or post link."}},
{"@type":"Question","name":"How do I pay?","acceptedAnswer":{"@type":"Answer","text":"Fund your Zorva wallet by Paystack bank transfer or card, or pay with ZPay USDT on BEP-20, Polygon or Solana."}},
{"@type":"Question","name":"How fast does delivery start?","acceptedAnswer":{"@type":"Answer","text":"Delivery starts within minutes once payment is confirmed, at the speed shown on each service."}}]}
</script>
```
Note: FAQ schema must match visible FAQ text; update if FAQ wording changes. No fake ratings/reviews schema — Google penalises it.

## Deploy (parent/dev)
Deploy `site/` as folder (index.html + _headers + robots.txt + sitemap.xml + og-image.png), not single-file upload, or robots/sitemap/og-image won't exist. Verify after: `curl https://zorvahub.org/robots.txt` returns text, not HTML.

## Braham must do — Google Search Console (free, ~10 min)
1. search.google.com/search-console → Add property → Domain → `zorvahub.org`
2. Copy TXT record → Cloudflare → zorvahub.org → DNS → Add TXT → paste → Verify in Search Console
3. Sitemaps → submit `sitemap.xml`
4. URL Inspection → `https://zorvahub.org/` → Request indexing
5. Same for Bing Webmaster Tools (import from Search Console, 2 clicks)
Expect: brand search "Zorva / zorvahub" ranking in days; keyword rankings take weeks-months. Nobody honest guarantees page 1.

## Keywords (realistic tiers)
- Brand (win first): zorva, zorvahub, zorva smm panel
- Money (competitive, months): smm panel nigeria, buy instagram followers nigeria, buy tiktok views nigeria, buy youtube views nigeria, cheapest smm panel nigeria, buy followers with naira
- Long-tail (faster): buy instagram likes nigeria bank transfer, smm panel that accepts usdt, telegram subscribers nigeria, buy x views nigeria
- Later pages needed to rank each: separate landing pages per service (/buy-instagram-followers-nigeria/ etc.) — single page can only target a few terms.

## Content + backlinks (no blackhat)
- Blog/guides on-site: "How to buy Instagram followers in Nigeria safely", price-comparison posts, reseller guide. 2/month, real answers.
- Social profiles linking home: X, Instagram, TikTok, Telegram channel, YouTube — same name Zorva, link zorvahub.org.
- Nigerian business directories + Product Hunt-type listings; guest posts on marketing blogs.
- Reviews: ask real customers, post screenshots with permission. Never buy backlinks/fake reviews — Google spam updates wipe panels doing that.
- Ads later: Google Ads restricts fake-engagement services (likely disapproved); TikTok/Meta ads also risky. Organic + Telegram/WhatsApp communities safer.
