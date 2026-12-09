# Changelog

## 3.0.0 — 2026-12
Speed, reliability and design upgrade — every v2 feature kept. Details in `docs/UPGRADE-v3.md`.
- Edge-cached pages and catalog (purged on admin edits and orders); one-round-trip schema check; atomic order writes.
- Server rendering fixed (it silently fell back to static pages) — product links now share with the right title, image and price.
- Header/footer render instantly; catalog and settings cached on the device; module preloading; self-hosted fonts; resized images everywhere; cards load extra photos on demand.
- Recorded WhatsApp orders (order ID, stock, alerts, tracking) with a send-on-WhatsApp step.
- Admin settings (WhatsApp, phone, email, delivery fees, free-delivery threshold) now drive the whole storefront; free-delivery progress in the bag and cart.
- Fixes: toasts behind sheets, false pop-up warning, account form wiped while loading, banner links, policy scroll jumps, 90 % sale mismatch, stale guest order status, new products not addable, CSP violation, missing security headers on server-rendered pages, stale JS after deploys.
- Refined design system: typography, header, cards, hero, trust row, categories, footer contact band, sheets and toasts; dark mode and Bangla polished.
- Service worker v3 (network-first pages and code, cached media, instant prefetched pages); admin sections load on demand.

## 2.0.0 — 2026-10
- Moved fully to Cloudflare Workers + D1; removed Firebase and Pages Functions.
- Telegram order alerts kept, sent from the main Worker (escaped HTML, non-blocking).
- New mobile-first design system, bottom tab bar, bilingual (EN/BN) UI, dark mode.
- Rebuilt every page; shop gains search, sort, filters and shareable URLs.
- Server-side pricing & stock, guest order tracking, policy acceptance at checkout.
- New admin: dashboard, orders (bulk, CSV, print), full product editor with variant stock and image upload, banners, settings, notifications, customers.
- Security: no secrets in repo, PBKDF2 passwords, expiring revocable tokens, rate limits, CSP.
- Clean URLs; twin `folder/index.html` pages removed; redirects for old links.
