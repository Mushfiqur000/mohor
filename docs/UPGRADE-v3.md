# Mohor v3 — analysis, plan and upgrade notes

This release keeps every existing feature (storefront, bilingual UI, dark mode,
cart sync, guest tracking, admin studio, Telegram/SMS/Meta CAPI, uploads) and
fixes what made the site slow or buggy. No new secrets, bindings or build step.

## 1. What the analysis found

### Speed
| Problem (v2) | Effect |
|---|---|
| Worker responses were never cached (`s-maxage` does not cache Worker output) | every home/shop/product view and every `/api/products` call hit D1 |
| Schema check ran ~18 sequential D1 queries on every cold start | first visitor per isolate waited 1–2 s |
| `boot()` waited for `/api/settings` (and `/api/auth/me`) before drawing the header | blank header + serial network waterfall on every page |
| Home deferred loading products to an idle callback (up to 3.5 s) | products appeared late |
| ES modules discovered one import at a time | 4–5 round trips before code ran |
| Fonts injected late with `display=optional` | first visit showed fallback fonts; ৳ rendered as a box on some phones |
| Product gallery and 80 px thumbnails used full-size originals | megabytes per product page |
| Every card downloaded all its photos (hidden slides still load) | heavy grids on mobile data |
| Overlapping `_headers` rules joined two `Cache-Control` values | JS could stay cached ~7 days after a deploy (new HTML + old JS) |
| Service worker served stale JS/CSS first | same mixed-version risk |
| Meta Pixel (~100 KB) loaded immediately | competed with page code on phones |

### Bugs
- **Server rendering was silently broken**: the Worker fetched `/index.html`, `/product.html`, `/shop.html` from ASSETS, which (with `auto-trailing-slash`) answer with a 307 redirect — so SSR always fell back to the static pages. Shared product links on Facebook showed "Product — Mohor".
- Inline canonical script on the product page was blocked by the site's own CSP (console error).
- Worker-generated HTML had none of the security headers from `_headers`.
- Toasts appeared behind open sheets (bag, quick add) — invisible feedback.
- "Order via WhatsApp" always showed "Please allow pop-ups" (`window.open(..., 'noopener')` returns `null`).
- Admin → Settings contact details and delivery fees never reached the storefront (hard-coded).
- Account page re-rendered entirely when notifications/orders loaded, wiping profile edits.
- Banner button labelled "Shop now" ignored the configured banner link.
- Policy page chips called `scrollIntoView()` while reading, making the page jump.
- A product newer than the cached catalog could not be added to the bag ("Something went wrong") and showed as unavailable in the cart.
- Storewide sale of exactly 90 %: browser applied it, server did not.
- Guest order page showed a frozen "Pending" snapshot instead of the live status.
- Announcement countdown timers accumulated on every language switch.
- Unknown shop categories returned a bare unstyled page; SSR shop cards were unstyled and jumped on hydration.
- Analytics sent non-standard events (`Login`, `Share`) through the Conversions API relay (rejected with 400).
- Relative `og:url` / `og:image`, duplicate `og:type`, missing `/favicon.ico`, `tree.txt` publicly served.

## 2. The plan (implemented)
1. **Worker**: one-round-trip schema check; colo edge cache with stale-while-revalidate for `/`, `/shop`, `/product`, public catalog/settings/banners and the sitemap (tracking parameters such as `fbclid` do not fragment the cache); purge on every admin write and order; fix SSR asset fetching; security headers on Worker HTML; SSR markup identical to the browser's; atomic batched order writes; single-query cart pricing.
2. **Front-end core**: chrome renders instantly from cached settings; catalog and settings cached in `localStorage` (stale-while-revalidate) with live update events; request timeouts + one GET retry; prefetch-on-intent for links; toasts in the top layer; deferred pixel.
3. **Pages**: fix every bug above; settings-driven fees and contact details everywhere; recorded WhatsApp orders; responsive images everywhere.
4. **Loading**: self-hosted fonts with `swap` + preload, `modulepreload` for each page's module graph, pre-paint `head.js` (theme, language, reserved announcement space).
5. **Design**: refined design system (type, elevation, header, cards, hero, trust row, categories, footer contact band, sheets, toasts, free-delivery progress).
6. **Caching/offline**: non-overlapping `_headers`, service worker v3.

## 3. What changed, file by file
- `_worker.js` — edge cache + generation purge (≤3 cache writes per purge, safe for the free plan's 50 subrequests), batched schema, SSR fixes (`assetHtml`), `cardHtml()` shared markup, product SSR with responsive LCP preload + JSON-LD availability, styled 404 for unknown categories, security headers, batched order writes, `IN (...)` cart pricing, `/api/banners` URLs normalised, sitemap adds `/about` and `/policy`, 90 % sale fix, CAPI accepts `CompleteRegistration`/`Lead`. The Meta CAPI request line is unchanged.
- `assets/js/head.js` *(new)* — pre-paint theme/lang/announcement reservation.
- `assets/js/core/settings.js` *(new)* — settings cache, `CONTACT`, `deliveryFees()`, `saleState()`.
- `assets/js/core/catalog.js` — localStorage catalog cache, `onCatalogUpdate`, image presets (`imgAttrs`, `thumbImage`).
- `assets/js/core/layout.js` — instant chrome, footer contact band, free-delivery progress in the bag, prefetch on intent, timer fix.
- `assets/js/core/cards.js` — first photo only, more on demand; hover swap on desktop; quick add works before the catalog loads.
- `assets/js/core/api.js`, `analytics.js`, `ui.js`, `cart.js`, `i18n.js` — timeouts/retry, deferred pixel, top-layer toasts, cart fallbacks, new strings.
- Pages — home, shop, product, cart, checkout, order-success, order, account, wishlist, policy, about, 404, admin (lazy sections).
- `assets/css/mohor.css` + `pages/*.css` — design upgrade; fonts in `assets/fonts/`.
- `_headers`, `_redirects`, `sw.js`, `.assetsignore`, all `*.html` heads.

## 4. Deploy
1. Replace the repository contents with this folder (keep your `.git`). Nothing to configure: same Worker name, D1 binding, vars and secrets.
2. Commit and push (or `npx wrangler deploy`).
3. Check: `/api/health` → `{"ok":true}`; open a product link and view source — the `<title>` is the product name. Response header `X-Edge-Cache: HIT` appears from the second request on.
4. Sign in at `/admin`, change a price, reload the shop: the change shows immediately (the cache is purged on save; other regions refresh within ~30 s).

## 5. Maintenance notes
- When you change files in `assets/js` or `assets/css`, no version bump is needed (they revalidate). Bump `VERSION` in `sw.js` only if you change the service worker's caching rules.
- New fonts or images: put them in `assets/fonts/` or reference them under `/assets/`; fonts are cached for a year.
- Edge cache timings live at the top of the edge-cache section in `_worker.js` (`EDGE_FRESH`, `EDGE_KEEP`).
