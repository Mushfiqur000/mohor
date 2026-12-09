# Mohor Clothings

Heritage womenswear from Sylhet. Mobile-first storefront and admin panel, running on **Cloudflare Workers + D1** (free plan).

**v3** — faster (edge cache, instant chrome, device caches, preloading), fixed server rendering and many bugs, refined design. See [docs/UPGRADE-v3.md](docs/UPGRADE-v3.md).

## Architecture
| Piece | Where |
|---|---|
| API (auth, products, cart, orders, admin, uploads, Telegram, Meta CAPI) | `_worker.js` |
| Config | `wrangler.jsonc`, `_headers` (CSP & security), `_redirects` |
| Design system | `assets/css/mohor.css` (+ `assets/css/pages/*`) |
| Shared front-end modules | `assets/js/core/*` (no build step, ES modules + JSDoc types); `assets/js/head.js` runs before first paint |
| Fonts | `assets/fonts/*` (self-hosted Fraunces, Work Sans, Hind Siliguri) |
| Pages | `*.html` + `assets/js/pages/*` |
| Admin | `/admin` |
| Offline / PWA | `sw.js`, `manifest.webmanifest` |

Pages: home, shop (search · sort · filter), product, cart, checkout, order success, order detail, orders & tracking,
account, login/sign-up, wishlist, about, policy, 404, admin.

## Setup
See **[docs/DEPLOY.md](docs/DEPLOY.md)**. Secrets are set in Cloudflare, never in this repo.

## Local dev
```sh
npx wrangler dev   # uses your D1 binding; add --remote for live data
```
