// ==========================================================================
// MOHOR CLOTHINGS — Cloudflare Worker API (v2)
// Handles API requests plus dynamic SEO routes; other requests are served
// straight from static assets.
//
// Bindings
//   DB              D1 database (mohor-db)
//   ASSETS          static assets (this folder)
//   IMAGES          optional R2 bucket for product/banner uploads
// Secrets (wrangler secret put … / dashboard → Settings → Variables)
//   JWT_SECRET            required — signs login tokens
//   INVOICE_SECRET        optional long-lived key for invoice links; keep stable
//   ADMIN_PASSWORD        required — bootstrap/recovery password for ADMIN_EMAIL
//   TELEGRAM_BOT_TOKEN    order alerts to the owner
//   TELEGRAM_CHAT_ID
//   UPLOADER_SECRET / UPLOAD_SECRET
//                         optional — only if IMAGES is not bound and the legacy
//                         mohor-uploader worker is used instead
//   TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM_NUMBER   optional SMS
//   META_CAPI_TOKEN       optional — Meta Conversions API access token
// Vars (plain text)
//   ADMIN_EMAIL, PUBLIC_ORIGIN, R2_PUBLIC_URL, UPLOADER_URL, META_PIXEL_ID
// ==========================================================================

const JSON_FIELDS = new Set([
  'title', 'description', 'images', 'sizes', 'colors', 'sizeQuantities', 'variantStock',
  'sizeMeasurements', 'measurementsGuide', 'details', 'materials', 'care', 'seoKeywords',
  'items', 'data', 'cart_data',
]);

const PRODUCT_COLUMNS = {
  title: 'TEXT', description: 'TEXT', price: 'REAL', originalPrice: 'REAL', regularPrice: 'REAL',
  salePrice: 'REAL', onSale: 'INTEGER', category: 'TEXT', images: 'TEXT', thumbnail: 'TEXT',
  featuredImage: 'TEXT',
  sizes: 'TEXT', colors: 'TEXT', sizeQuantities: 'TEXT', variantStock: 'TEXT', sizeMeasurements: 'TEXT',
  measurementsGuide: 'TEXT', details: 'TEXT', materials: 'TEXT', care: 'TEXT', seoKeywords: 'TEXT',
  quantity: 'INTEGER', displayOrder: 'INTEGER', featured: 'INTEGER', status: 'TEXT',
  createdAt: 'TEXT', updatedAt: 'TEXT',
};

const SCHEMA = {
  users: {
    create: `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, name TEXT, phone TEXT, role TEXT DEFAULT 'customer',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    columns: { name: 'TEXT', phone: 'TEXT', role: 'TEXT', gender: 'TEXT', dob: 'TEXT', address: 'TEXT',
      status: 'TEXT', token_version: 'INTEGER DEFAULT 0', created_at: 'TEXT' },
  },
  products: {
    create: `CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY)`,
    columns: PRODUCT_COLUMNS,
  },
  orders: {
    create: `CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    columns: { id: 'TEXT', user_id: 'TEXT', user_email: 'TEXT', customer_name: 'TEXT', customer_phone: 'TEXT',
      delivery_address: 'TEXT', delivery_zone: 'TEXT', delivery_fee: 'REAL', items: 'TEXT', subtotal: 'REAL',
      discount: 'REAL', total_amount: 'REAL', status: 'TEXT', payment_method: 'TEXT', note: 'TEXT',
      channel: 'TEXT', created_at: 'TEXT', updated_at: 'TEXT' },
  },
  blocked_phones: {
    create: `CREATE TABLE IF NOT EXISTS blocked_phones (phone TEXT PRIMARY KEY, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    columns: {},
  },
  banners: {
    create: `CREATE TABLE IF NOT EXISTS banners (id TEXT PRIMARY KEY)`,
    columns: { title: 'TEXT', subtitle: 'TEXT', imageUrl: 'TEXT', link: 'TEXT', buttonText: 'TEXT',
      active: 'INTEGER', objectPosition: 'TEXT', displayOrder: 'INTEGER' },
  },
  settings: {
    create: `CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY)`,
    columns: { data: 'TEXT' },
  },
  notifications: {
    create: `CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
      title TEXT NOT NULL, message TEXT NOT NULL, type TEXT DEFAULT 'general', link TEXT,
      is_read INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    columns: {},
  },
  user_carts: {
    create: `CREATE TABLE IF NOT EXISTS user_carts (user_id TEXT PRIMARY KEY, cart_data TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
    columns: {},
  },
  rate_limits: {
    create: `CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
    columns: {},
  },
};

const ORDER_STATUSES = ['Pending', 'Confirmed', 'Shipped', 'Completed', 'Cancelled'];
const DEFAULT_SETTINGS = {
  deliveryInside: 70, deliveryOutside: 140, freeDeliveryThreshold: 0,
  saleActive: false, discountPercent: 0, bannerText: '', bannerBadge: '', saleEndTime: '',
  whatsapp: '8801330113027', phone: '+8801330113027', email: '',
  announcement: '', maxQtyPerItem: 10, categories: [],
};
const PBKDF2_ITERATIONS = 100000;
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;

// --------------------------------------------------------------------------
// Small utilities
// --------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = str => {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '='.repeat((4 - (s.length % 4)) % 4)), c => c.charCodeAt(0));
};
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));
const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');

function timingSafeEqual(a, b) {
  const x = typeof a === 'string' ? enc.encode(a) : a;
  const y = typeof b === 'string' ? enc.encode(b) : b;
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

const str = (value, max = 500) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const num = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
const isEmail = value => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(value);
const normalizeEmail = value => str(value, 254).toLowerCase();
const normalizePhone = value => {
  const digits = String(value || '').replace(/[^\d]/g, '');
  if (digits.startsWith('8801') && digits.length === 13) return '0' + digits.slice(3);
  return digits;
};
const isBdPhone = value => /^01[3-9]\d{8}$/.test(normalizePhone(value));
const safeLink = value => {
  const link = str(value, 500);
  if (!link) return '';
  if (link.startsWith('/') && !link.startsWith('//')) return link;
  if (link.startsWith('#')) return link;
  try {
    const parsed = new URL(link);
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.href : '';
  } catch { return ''; }
};
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function randomId(prefix, length = 8) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return prefix + [...bytes].map(b => alphabet[b % alphabet.length]).join('');
}

function parseRow(row) {
  if (!row) return row;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'string' && JSON_FIELDS.has(key)) {
      const trimmed = value.trim();
      if (/^[[{]/.test(trimmed)) {
        try { out[key] = JSON.parse(trimmed); continue; } catch { /* keep raw */ }
      }
    }
    out[key] = value;
  }
  return out;
}

const toDb = value => (value !== null && typeof value === 'object' ? JSON.stringify(value) : value);

// --------------------------------------------------------------------------
// Schema — idempotent, runs once per isolate. Adds any missing columns so
// the existing production tables keep their data.
// --------------------------------------------------------------------------

let schemaReady = null;
const tableColumns = new Map();

async function ensureSchema(env) {
  if (!schemaReady) schemaReady = migrateSchema(env).catch(error => { schemaReady = null; throw error; });
  return schemaReady;
}

// v3: the old version ran ~18 sequential D1 queries on every cold start. Now all
// CREATE IF NOT EXISTS + PRAGMA reads go in a single batch (one round trip); the
// rare ALTERs only run right after an upgrade adds a column.
async function migrateSchema(env) {
  const tables = Object.entries(SCHEMA);
  let infos;
  try {
    const results = await env.DB.batch([
      ...tables.map(([, def]) => env.DB.prepare(def.create)),
      ...tables.map(([table]) => env.DB.prepare(`PRAGMA table_info(${table})`)),
    ]);
    infos = results.slice(tables.length).map(result => result?.results || []);
    if (infos.length !== tables.length) throw new Error('unexpected batch result');
  } catch (error) {
    console.warn('Batched schema check failed, using sequential fallback:', error?.message || error);
    infos = [];
    for (const [table, def] of tables) {
      await env.DB.prepare(def.create).run();
      infos.push((await env.DB.prepare(`PRAGMA table_info(${table})`).all()).results || []);
    }
  }
  for (const [index, [table, def]] of tables.entries()) {
    const existing = new Set(infos[index].map(column => column.name));
    for (const [column, type] of Object.entries(def.columns)) {
      if (!existing.has(column)) {
        await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN "${column}" ${type}`).run();
        existing.add(column);
      }
    }
    tableColumns.set(table, existing);
  }
  // Legacy orders keyed by order_id: backfill the canonical id column.
  if (tableColumns.get('orders').has('order_id')) {
    await env.DB.prepare('UPDATE orders SET id = order_id WHERE id IS NULL').run();
  }
}

// --------------------------------------------------------------------------
// Crypto: PBKDF2 passwords (legacy SHA-256 hashes upgrade on login) and JWT
// --------------------------------------------------------------------------

async function pbkdf2(password, salt, iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(bits)}`;
}

/** @returns {Promise<{ ok: boolean, legacy: boolean }>} */
async function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored) return { ok: false, legacy: false };
  if (stored.startsWith('pbkdf2$')) {
    const [, iterations, salt, hash] = stored.split('$');
    const bits = await pbkdf2(password, unb64(salt), Number(iterations));
    return { ok: timingSafeEqual(new Uint8Array(bits), unb64(hash)), legacy: false };
  }
  if (/^[a-f0-9]{64}$/i.test(stored)) {
    const digest = hex(await crypto.subtle.digest('SHA-256', enc.encode(password)));
    return { ok: timingSafeEqual(digest, stored.toLowerCase()), legacy: true };
  }
  return { ok: false, legacy: false };
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function signJWT(payload, secret) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify({ ...payload, iat: now, exp: now + TOKEN_TTL_SECONDS })));
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(`${header}.${body}`));
  return `${header}.${body}.${b64url(signature)}`;
}

async function verifyJWT(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const valid = await crypto.subtle.verify('HMAC', await hmacKey(secret), b64urlDecode(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

// --------------------------------------------------------------------------
// Edge cache (v3). Worker responses are NOT cached by Cloudflare automatically,
// so public pages and catalog JSON used to hit D1 on every single request.
// They are now kept in the colo cache: fresh for EDGE_FRESH seconds, then served
// stale while one background refresh runs. Admin writes and orders purge them.
// --------------------------------------------------------------------------

const EDGE_NAMESPACE = '/__edge/v3';
const EDGE_FRESH = 30;
const EDGE_KEEP = 900;
const edgeRefreshing = new Set();
const edgeGenerations = new Map();

function edgeOrigins(c) {
  const origins = new Set([c.url.origin]);
  try {
    const configured = new URL(c.env.PUBLIC_ORIGIN || c.url.origin);
    origins.add(configured.origin);
    if (!/^[\d.]+$|^\[|^localhost$/.test(configured.hostname)) {
      const twin = new URL(configured.origin);
      twin.hostname = configured.hostname.startsWith('www.') ? configured.hostname.slice(4) : `www.${configured.hostname}`;
      origins.add(twin.origin);
    }
  } catch { /* ignore */ }
  return [...origins];
}

const edgeKey = (origin, keyPath) => new Request(`${origin}${EDGE_NAMESPACE}${keyPath}`, { method: 'GET' });

/**
 * Purging bumps a per-origin "generation" stored in the cache itself, so a write
 * costs a couple of cache operations however many products changed (the free
 * plan allows only 50 subrequests per request). Isolates re-read it every 5 s.
 */
async function edgeGeneration(cache, origin) {
  const known = edgeGenerations.get(origin);
  if (known && Date.now() - known.at < 5000) return known.value;
  let value = '';
  try { const hit = await cache.match(edgeKey(origin, '/__generation')); value = hit ? await hit.text() : ''; } catch { value = known?.value || ''; }
  // Without a stored generation, keys rotate every 15 minutes.
  if (!value) value = `t${Math.floor(Date.now() / (EDGE_KEEP * 1000))}`;
  edgeGenerations.set(origin, { value, at: Date.now() });
  return value;
}

async function storeEdge(cache, key, response) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', `public, max-age=${EDGE_KEEP}`);
  headers.set('X-Edge-Stored', String(Date.now()));
  headers.delete('Set-Cookie');
  headers.delete('Vary');
  await cache.put(key, new Response(await response.arrayBuffer(), { status: response.status, headers }));
}

/**
 * Serves `produce()` through the colo cache: fresh for EDGE_FRESH seconds, then
 * served stale while one background refresh runs. `finalize(headers)` sets what
 * the browser sees (cache policy, CORS, security headers).
 */
async function edgeCached(c, keyPath, produce, finalize) {
  const cache = globalThis.caches?.default;
  const shape = (response, state) => {
    if (!response) return response;
    const headers = new Headers(response.headers);
    headers.delete('X-Edge-Stored');
    finalize?.(headers);
    headers.set('X-Edge-Cache', state);
    return new Response(c.request.method === 'HEAD' ? null : response.body, { status: response.status, headers });
  };
  if (!cache) return shape(await produce(), 'BYPASS');
  let key;
  let hit = null;
  try {
    key = edgeKey(c.url.origin, `/g${await edgeGeneration(cache, c.url.origin)}${keyPath}`);
    hit = await cache.match(key);
  } catch { hit = null; }
  if (!key) return shape(await produce(), 'BYPASS');
  if (hit) {
    const age = (Date.now() - Number(hit.headers.get('X-Edge-Stored') || 0)) / 1000;
    if (age > EDGE_FRESH && !edgeRefreshing.has(key.url)) {
      edgeRefreshing.add(key.url);
      c.background(Promise.resolve().then(produce)
        .then(fresh => (fresh && fresh.status === 200 ? storeEdge(cache, key, fresh) : null))
        .finally(() => edgeRefreshing.delete(key.url)));
    }
    return shape(hit, age > EDGE_FRESH ? 'STALE' : 'HIT');
  }
  const response = await produce();
  if (response && response.status === 200 && response.body) {
    const [forBrowser, forCache] = response.body.tee();
    c.background(storeEdge(cache, key, new Response(forCache, { status: response.status, headers: response.headers })));
    return shape(new Response(forBrowser, { status: response.status, headers: response.headers }), 'MISS');
  }
  return shape(response, 'MISS');
}

/** Invalidates every cached page and catalog response (best effort, never throws). */
async function purgeEdge(c) {
  const cache = globalThis.caches?.default;
  if (!cache) return;
  const value = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await Promise.all(edgeOrigins(c).map(async origin => {
    try {
      await cache.put(edgeKey(origin, '/__generation'), new Response(value, { headers: { 'Cache-Control': 'public, max-age=31536000' } }));
      edgeGenerations.set(origin, { value, at: Date.now() });
    } catch (error) { console.error('Edge purge failed', origin, error?.message || error); }
  }));
}

const CSP = "default-src 'self'; script-src 'self' https://connect.facebook.net; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob: https:; connect-src 'self' https://www.facebook.com https://connect.facebook.net; frame-src https://www.facebook.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'; manifest-src 'self'; worker-src 'self'; upgrade-insecure-requests";
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': CSP,
};
/** HTML generated by the Worker does not receive the `_headers` rules, so it gets them here. */
function htmlHeaders(cacheControl = 'public, max-age=0, must-revalidate', extra = {}) {
  const headers = new Headers({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': cacheControl, ...extra });
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  return headers;
}
const applyHtmlPolicy = headers => {
  headers.set('Cache-Control', 'public, max-age=0, must-revalidate');
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
};

/**
 * Reads a static page through the ASSETS binding. With html_handling
 * "auto-trailing-slash", `/product.html` answers with a 307 to `/product`, which
 * silently disabled every server-rendered page in v2. Clean paths are used and
 * a redirect is followed (at most twice) for safety.
 */
async function assetHtml(env, request, cleanPath) {
  const headers = new Headers(request.headers);
  for (const name of ['If-None-Match', 'If-Modified-Since', 'Range']) headers.delete(name);
  let url = new URL(cleanPath, request.url);
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await env.ASSETS.fetch(new Request(url, { method: 'GET', headers, redirect: 'manual' }));
    const location = response.headers.get('Location');
    if (response.status >= 300 && response.status < 400 && location) { url = new URL(location, url); continue; }
    return response.ok ? response : null;
  }
  return null;
}

// --------------------------------------------------------------------------
// Request context
// --------------------------------------------------------------------------

function xmlEscape(value) {
  return String(value ?? '').replace(/[<>&'"]/g, char => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;',
  }[char]));
}

function imageUrlForWidth(source, width) {
  try {
    const image = new URL(source);
    if (!['images.mohorclothing.com', 'images.mohor.me'].includes(image.hostname.toLowerCase())) return source;
    const key = decodeURIComponent(image.pathname.replace(/^\/+/, ''));
    if (!key || key.split('/').includes('..')) return source;
    return `/cdn-image?key=${encodeURIComponent(key)}&w=${width}`;
  } catch {
    return source;
  }
}

function responsiveImageAttrs(source, widths = [320, 640, 960], sizes = '(min-width: 1100px) 25vw, (min-width: 640px) 33vw, 50vw') {
  const escapedSource = escapeHtml(source);
  const src = imageUrlForWidth(source, widths[0]);
  if (src === source) return `src="${escapedSource}"`;
  const srcset = widths.map(width => `${imageUrlForWidth(source, width)} ${width}w`).join(', ');
  return `src="${escapeHtml(src)}" srcset="${escapeHtml(srcset)}" sizes="${escapeHtml(sizes)}"`;
}

function responsiveImagePreload(source, widths, sizes) {
  const src = imageUrlForWidth(source, widths[0]);
  if (src === source) return `<link rel="preload" as="image" href="${escapeHtml(src)}" fetchpriority="high">`;
  const srcset = widths.map(width => `${imageUrlForWidth(source, width)} ${width}w`).join(', ');
  return `<link rel="preload" as="image" href="${escapeHtml(src)}" imagesrcset="${escapeHtml(srcset)}" imagesizes="${escapeHtml(sizes)}" fetchpriority="high">`;
}

async function resizedImage(request, env) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';
  const width = Number(url.searchParams.get('w'));
  if (!key || key.length > 512 || ![320, 640, 960, 1280, 1920].includes(width)
    || !/\.(?:avif|gif|jpe?g|png|webp)$/i.test(key)
    || key.includes('\\') || key.split('/').some(part => !part || part === '.' || part === '..')) {
    return new Response('Invalid image request', { status: 400 });
  }

  let base;
  try {
    base = new URL(env.R2_PUBLIC_URL || 'https://images.mohorclothing.com/');
  } catch {
    return new Response('Image storage is not configured', { status: 503 });
  }
  if (base.protocol !== 'https:' || !['images.mohorclothing.com', 'images.mohor.me'].includes(base.hostname.toLowerCase())) {
    return new Response('Image storage is not configured', { status: 503 });
  }
  const source = `${base.href.replace(/\/+$/, '')}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const accept = request.headers.get('Accept') || '';
  const imageOptions = { width, fit: 'scale-down', quality: 78 };
  if (/\bimage\/avif\b/i.test(accept)) imageOptions.format = 'avif';
  else if (/\bimage\/webp\b/i.test(accept)) imageOptions.format = 'webp';

  let response;
  try {
    response = await fetch(new Request(source, { headers: { Accept: accept || 'image/*' } }), {
      cf: { image: imageOptions },
    });
  } catch (error) {
    console.error('Image transformation failed', error?.stack || error);
    return Response.redirect(source, 307);
  }
  if (!response.ok) return Response.redirect(source, 307);
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  headers.set('Vary', 'Accept');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(request.method === 'HEAD' ? null : response.body, {
    status: response.status,
    headers,
  });
}

async function productSitemap(request, env) {
  const { results = [] } = await env.DB.prepare('SELECT * FROM products').all();
  const origin = publicOrigin(request, env);
  const products = results.map(row => normalizeProduct(row, env))
    .filter(product => product.status === 'active' && !isLegacyProductId(product.id));
  const categories = [...new Set(products.map(product => String(product.category || '').toLowerCase()).filter(Boolean))];
  const categoryUrls = categories.map(category => `<url><loc>${xmlEscape(`${origin}/shop?cat=${encodeURIComponent(category)}`)}</loc></url>`).join('');
  const urls = products.map(product => {
      const loc = `${origin}/product?id=${encodeURIComponent(product.id)}`;
      const images = [product.thumbnail, ...(Array.isArray(product.images) ? product.images : [])]
        .filter(Boolean)
        .filter((image, index, list) => list.indexOf(image) === index)
        .slice(0, 10)
        .map(image => `<image:image><image:loc>${xmlEscape(image)}</image:loc><image:title>${xmlEscape(`MOHOR Clothing - ${product.title?.en || product.title || product.id}`)}</image:title></image:image>`)
        .join('');
      return `<url><loc>${xmlEscape(loc)}</loc>${images}</url>`;
    }).join('');
  const staticUrls = ['/about', '/policy'].map(path => `<url><loc>${xmlEscape(`${origin}${path}`)}</loc></url>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"><url><loc>${xmlEscape(`${origin}/`)}</loc></url><url><loc>${xmlEscape(`${origin}/shop`)}</loc></url>${staticUrls}${categoryUrls}${urls}</urlset>`;
}

const CATEGORY_LABELS = { 'three-piece': 'Three-piece', kurti: 'Kurti', khadi: 'Khadi', saree: 'Saree' };
const CARD_WIDTHS = [320, 640, 960];
const CARD_SIZES = '(min-width: 1100px) 25vw, (min-width: 640px) 33vw, 50vw';
const PDP_WIDTHS = [640, 960, 1280];
const PDP_SIZES = '(min-width: 900px) 55vw, 100vw';
const HERO_WIDTHS = [640, 960, 1280, 1920];
const money = value => `৳${Math.round(Number(value) || 0).toLocaleString('en-IN')}`;
const ICON_HEART = '<svg class="icon " width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z"/></svg>';
const ICON_PLUS = '<svg class="icon " width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg>';

function categoryName(key, settings) {
  const custom = Array.isArray(settings?.categories) ? settings.categories.find(category => category?.key === key) : null;
  return custom?.name?.en || CATEGORY_LABELS[key] || (key ? String(key).replace(/-/g, ' ') : 'Other');
}

/** Mirrors catalog.js pricing() so server-rendered and browser-rendered prices match. */
function displayPricing(product, settings = {}) {
  let price = num(product.price);
  let original = num(product.originalPrice) > price ? num(product.originalPrice) : 0;
  const pct = num(settings.discountPercent);
  const saleRunning = settings.saleActive && pct > 0 && pct <= 90 && (!settings.saleEndTime || Date.parse(settings.saleEndTime) > Date.now());
  if (!original && saleRunning) { original = price; price = Math.round(price * (1 - pct / 100)); }
  const percent = original ? Math.round((1 - price / original) * 100) : 0;
  return { price, original, percent };
}

function totalStockOf(product) {
  const sizes = Array.isArray(product.sizes) && product.sizes.length ? product.sizes : ['Standard'];
  const colors = colorKeys(product);
  if (product.variantStock && typeof product.variantStock === 'object' && Object.keys(product.variantStock).length) {
    return (colors.length ? colors : ['']).reduce((sum, color) => sum + sizes.reduce((s, size) => s + stockFor(product, size, color), 0), 0);
  }
  return sizes.reduce((sum, size) => sum + stockFor(product, size, ''), 0);
}

function productImages(product, limit = 10) {
  return [product.thumbnail, ...(Array.isArray(product.images) ? product.images : [])]
    .filter(Boolean).filter((value, index, list) => list.indexOf(value) === index).slice(0, limit);
}

function colorSwatches(product) {
  const list = Array.isArray(product.colors) ? product.colors : (product.colors?.en || []);
  return list.slice(0, 5).map(c => (typeof c === 'object' && /^#[0-9a-f]{3,8}$/i.test(c?.hex || '') ? c.hex : '#c8bfb3'));
}

/** Same markup as assets/js/core/cards.js productCard(), so hydration causes no jump. */
function cardHtml(product, settings, { eager = false, coverImage = '' } = {}) {
  const title = String(product.title?.en || product.title || product.id);
  const id = escapeHtml(product.id);
  const url = `/product?id=${encodeURIComponent(product.id)}`;
  const gallery = productImages(product);
  const slides = coverImage
    ? [coverImage, ...gallery.filter(image => image !== coverImage).slice(0, 5)]
    : gallery.slice(0, 6);
  if (!slides.length) slides.push('/assets/image-placeholder.svg');
  const { price, original, percent } = displayPricing(product, settings);
  const available = productHasStock(product);
  const stock = totalStockOf(product);
  const swatches = colorSwatches(product);
  // First photo only; the browser adds the others on demand (see cards.js).
  const imgs = `<img class="card-slide is-active" data-slide="0" ${responsiveImageAttrs(slides[0], CARD_WIDTHS, CARD_SIZES)} alt="${escapeHtml(title)}" loading="${eager ? 'eager' : 'lazy'}" decoding="async" width="600" height="800">`;
  const extra = slides.length > 1 ? ` data-images="${escapeHtml(JSON.stringify(slides.slice(1)))}"` : '';
  const dots = slides.length > 1
    ? `<div class="card-slider-dots" aria-label="${escapeHtml(title)} images">${slides.map((_, index) => `<button type="button" class="card-slider-dot${index === 0 ? ' is-active' : ''}" data-slider-dot="${index}" aria-label="Image ${index + 1} of ${slides.length}" aria-current="${index === 0}"></button>`).join('')}</div>`
    : '';
  const badges = `${!available ? '<span class="badge badge-ink">Sold out</span>' : percent ? `<span class="badge badge-sale">−${percent}%</span>` : ''}${available && stock > 0 && stock <= 3 ? `<span class="badge badge-soft">Only ${stock} left</span>` : ''}`;
  return `<article class="card${available ? '' : ' is-soldout'}" data-id="${id}"><div class="card-media" data-card-slider${extra}><a class="card-media-link" href="${url}" aria-label="${escapeHtml(title)}"><div class="card-slides">${imgs}</div></a>${dots}<span class="card-badges">${badges}</span></div><button class="card-wish" type="button" data-wish="${id}" aria-pressed="false" aria-label="Wishlist">${ICON_HEART}</button><div class="card-info"><p class="card-cat">${escapeHtml(categoryName(product.category, settings))}</p><h3 class="card-title"><a href="${url}">${escapeHtml(title)}</a></h3><div class="card-row"><p class="price"><span class="price-now">${money(price)}</span>${original ? ` <s class="price-was">${money(original)}</s>` : ''}</p>${swatches.length > 1 ? `<span class="card-swatches" aria-hidden="true">${swatches.map(hexValue => `<i style="--sw:${hexValue}"></i>`).join('')}</span>` : ''}</div></div>${available ? `<button class="card-add" type="button" data-quick="${id}" aria-label="Add to bag">${ICON_PLUS}</button>` : ''}</article>`;
}

const absoluteUrl = (value, origin) => { try { return new URL(value, origin).href; } catch { return value; } };

async function productHtml(request, env) {
  const id = new URL(request.url).searchParams.get('id');
  if (id === null) return null;
  await ensureSchema(env);
  const [product, settings] = await Promise.all([getActiveProduct(id, env), getSettings(env)]);
  if (!product || product.status !== 'active') return productNotFound(request, env);
  const asset = await assetHtml(env, request, '/product');
  if (!asset) return null;
  const origin = publicOrigin(request, env);
  const title = String(product.title?.en || product.title || 'Product');
  const description = String(product.description?.en || `${title} — handcrafted by Mohor Clothings in Sylhet.`)
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
  const images = productImages(product);
  const image = images[0] ? absoluteUrl(images[0], origin) : `${origin}/assets/og-image.jpg`;
  const canonical = `${origin}/product?id=${encodeURIComponent(product.id)}`;
  const { price, original } = displayPricing(product, settings);
  const inStock = productHasStock(product);
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: title,
    sku: product.id,
    image: images.map(src => absoluteUrl(src, origin)),
    description,
    category: categoryName(product.category, settings),
    brand: { '@type': 'Brand', name: 'Mohor Clothings' },
    offers: {
      '@type': 'Offer', url: canonical, priceCurrency: 'BDT', price, itemCondition: 'https://schema.org/NewCondition',
      availability: inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      seller: { '@type': 'Organization', name: 'Mohor Clothings' },
    },
  };
  const gallery = (images.length ? images : ['/assets/image-placeholder.svg']).map((src, index, list) => `<button type="button" class="pdp-slide" data-zoom="${index}" aria-label="Zoom — image ${index + 1} of ${list.length}"><img ${responsiveImageAttrs(src, PDP_WIDTHS, PDP_SIZES)} alt="${escapeHtml(title)} — image ${index + 1} of ${list.length}" width="800" height="1000" loading="${index ? 'lazy' : 'eager'}" fetchpriority="${index ? 'auto' : 'high'}" decoding="async"></button>`).join('');
  const markup = `<div class="pdp ssr-pdp"><div class="pdp-gallery"><div class="pdp-track" id="pdp-track">${gallery}</div></div><div class="pdp-info"><nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a><span aria-hidden="true">/</span><a href="/shop?cat=${encodeURIComponent(product.category || '')}">${escapeHtml(categoryName(product.category, settings))}</a></nav><h1 class="display pdp-title">${escapeHtml(title)}</h1><p class="price pdp-price"><span class="price-now">${money(price)}</span>${original ? ` <s class="price-was">${money(original)}</s>` : ''}</p><p class="pdp-ssr-desc">${escapeHtml(description)}</p></div></div>`;
  const pageTitle = `${title} — Mohor Clothings`;
  let page = (await asset.text())
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(pageTitle)}</title>`)
    .replace(/<meta name="description" content="[^"]*">/i, `<meta name="description" content="${escapeHtml(description)}">`)
    .replace(/<link rel="canonical" href="[^"]*">/i, `<link rel="canonical" href="${escapeHtml(canonical)}">`)
    .replace(/<meta property="og:title" content="[^"]*">/i, `<meta property="og:title" content="${escapeHtml(pageTitle)}">`)
    .replace(/<meta property="og:description" content="[^"]*">/i, `<meta property="og:description" content="${escapeHtml(description)}">`)
    .replace(/<meta property="og:url" content="[^"]*">/i, `<meta property="og:url" content="${escapeHtml(canonical)}">`)
    .replace(/<meta property="og:image" content="[^"]*">/i, `<meta property="og:image" content="${escapeHtml(image)}">`)
    .replace(/<meta property="og:type" content="[^"]*">/i, '<meta property="og:type" content="product">')
    .replace('</head>', `${images[0] ? responsiveImagePreload(images[0], PDP_WIDTHS, PDP_SIZES) : ''}<meta property="og:image:alt" content="${escapeHtml(title)}"><meta name="twitter:image" content="${escapeHtml(image)}"><meta property="product:price:amount" content="${escapeHtml(price)}"><meta property="product:price:currency" content="BDT"><meta property="product:availability" content="${inStock ? 'in stock' : 'out of stock'}"><script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script></head>`);
  page = page.replace(/<!--pdp-->[\s\S]*?<!--\/pdp-->/, `<!--pdp-->${markup}<!--/pdp-->`)
    .replace('id="product-root" aria-busy="true"', 'id="product-root" aria-busy="false"');
  return new Response(page, { status: 200, headers: htmlHeaders() });
}

function isLegacyProductId(id) {
  return id === '1' || id === '2' || /^sample-/i.test(String(id || ''));
}

async function getActiveProduct(id, env) {
  if (!id || isLegacyProductId(id)) return null;
  await ensureSchema(env);
  const row = await env.DB.prepare('SELECT * FROM products WHERE id = ? LIMIT 1').bind(id).first();
  const product = row && normalizeProduct(row, env);
  return product?.status === 'active' ? product : null;
}

async function productNotFound(request, env) {
  const notFound = await assetHtml(env, request, '/404');
  return new Response(notFound ? notFound.body : '<!doctype html><title>Not found — Mohor</title><h1>Page not found</h1><p><a href="/shop">Shop the collection</a></p>', {
    status: 404,
    headers: htmlHeaders('public, max-age=60', { 'X-Robots-Tag': 'noindex' }),
  });
}

function productHasStock(product) {
  const sizes = Array.isArray(product.sizes) && product.sizes.length ? product.sizes : ['Standard'];
  const colors = colorKeys(product);
  return (colors.length ? colors : ['']).some(color => sizes.some(size => stockFor(product, size, color) > 0));
}

function bannerTitle(value) {
  return value && typeof value === 'object' ? value.en || value.bn || '' : String(value || '');
}

async function homeHtml(request, env) {
  await ensureSchema(env);
  const [{ results = [] }, { results: bannerRows = [] }, settings] = await Promise.all([
    env.DB.prepare('SELECT * FROM products').all(),
    env.DB.prepare('SELECT * FROM banners').all(),
    getSettings(env),
  ]);
  const banners = bannerRows.map(row => ({
    ...parseRow(row),
    active: row.active === null || row.active === undefined ? true : Boolean(num(row.active, 1)),
    displayOrder: num(row.displayOrder),
  })).filter(banner => banner.active && banner.imageUrl).sort((a, b) => a.displayOrder - b.displayOrder);
  const banner = banners[0];
  const bannerImage = banner ? publicImageUrl(banner.imageUrl, env) : '';
  const products = results.map(row => normalizeProduct(row, env))
    .filter(product => product.status === 'active' && !isLegacyProductId(product.id))
    .sort((a, b) => a.displayOrder - b.displayOrder || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const inStock = products.filter(productHasStock);
  const pool = inStock.length ? inStock : products;
  const featured = pool.filter(product => product.featured);
  const featuredProducts = (featured.length >= 4 ? featured : [...featured, ...pool.filter(product => !product.featured)]).slice(0, 8);
  const newestProducts = [...products]
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, 10);
  const asset = await assetHtml(env, request, '/');
  if (!asset) return null;
  let page = (await asset.text())
    .replace(/<div class="grid" id="featured-grid">\s*<\/div>/, `<div class="grid" id="featured-grid">${featuredProducts.map(product => cardHtml(product, settings, { coverImage: product.featuredImage })).join('')}</div>`)
    .replace(/<div class="rail" id="new-grid">\s*<\/div>/, `<div class="rail" id="new-grid">${newestProducts.map(product => cardHtml(product, settings)).join('')}</div>`);
  if (bannerImage) {
    const title = bannerTitle(banner.title);
    const subtitle = bannerTitle(banner.subtitle);
    const position = /^\d{1,3}% \d{1,3}%$/.test(banner.objectPosition || '') ? banner.objectPosition : '50% 50%';
    const hero = `<img id="hero-img" ${responsiveImageAttrs(bannerImage, HERO_WIDTHS, '100vw')} alt="${escapeHtml(title || 'Mohor Clothings collection')}" width="1920" height="731" fetchpriority="high" decoding="async" data-banner-url="${escapeHtml(bannerImage)}" style="object-position:${position}">`;
    const href = safeLink(banner.link) || '/shop';
    const label = bannerTitle(banner.buttonText) || 'Shop now';
    const copy = title || subtitle
      ? `<div class="hero-copy wrap" id="hero-copy">${title ? `<p class="hero-title">${escapeHtml(title)}</p>` : ''}${subtitle ? `<p class="hero-sub">${escapeHtml(subtitle)}</p>` : ''}<a class="btn btn-primary" href="${escapeHtml(href)}">${escapeHtml(label)}</a></div>`
      : '';
    page = page
      .replace('<section class="hero" id="hero"', '<section class="hero has-banner" id="hero"')
      .replace(/<img id="hero-img"[^>]*>/i, hero)
      .replace(/<link rel="preload" as="image"[^>]*>/i, responsiveImagePreload(bannerImage, HERO_WIDTHS, '100vw'));
    if (copy) page = page.replace(/<div class="hero-copy wrap" id="hero-copy" hidden>\s*<\/div>/, copy);
  }
  return new Response(page, { status: 200, headers: htmlHeaders() });
}

const shopCategories = url => [...new Set(
  [...url.searchParams.getAll('cat'), ...url.searchParams.getAll('category')]
    .flatMap(value => value.split(','))
    .map(value => value.trim().toLowerCase())
    .filter(Boolean),
)].sort();

async function shopHtml(request, env) {
  const url = new URL(request.url);
  await ensureSchema(env);
  const categories = shopCategories(url);
  const [{ results = [] }, settings] = await Promise.all([env.DB.prepare('SELECT * FROM products').all(), getSettings(env)]);
  const all = results.map(row => normalizeProduct(row, env))
    .filter(product => product.status === 'active' && !isLegacyProductId(product.id))
    .sort((a, b) => a.displayOrder - b.displayOrder || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const products = all.filter(product => !categories.length || categories.includes(String(product.category || '').toLowerCase()));
  let noindex = false;
  if (categories.length && !products.length) {
    const known = key => key === 'on-sale' || CATEGORY_LABELS[key]
      || all.some(product => String(product.category || '').toLowerCase() === key)
      || (Array.isArray(settings.categories) && settings.categories.some(category => category?.key === key));
    if (!categories.every(known)) return productNotFound(request, env);
    noindex = true;
  }
  const asset = await assetHtml(env, request, '/shop');
  if (!asset) return null;
  const origin = publicOrigin(request, env);
  const category = categories.join(',');
  const canonical = category ? `${origin}/shop?cat=${encodeURIComponent(category)}` : `${origin}/shop`;
  const label = categories.map(key => categoryName(key, settings)).join(', ');
  const title = label ? `${label} — Mohor Clothings` : 'Shop the collection — Mohor Clothings';
  // Same order as the browser's default "featured" sort, first page only.
  const ordered = products.map((product, index) => [product, index]).sort(([a, ia], [b, ib]) =>
    Number(productHasStock(b)) - Number(productHasStock(a)) || Number(Boolean(b.featured)) - Number(Boolean(a.featured))
    || (a.displayOrder || 0) - (b.displayOrder || 0) || ia - ib).map(([product]) => product);
  const cards = ordered.slice(0, 12).map((product, index) => cardHtml(product, settings, { eager: index < 4 })).join('');
  const page = (await asset.text())
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`)
    .replace(/<link rel="canonical" href="[^"]*">/i, `<link rel="canonical" href="${escapeHtml(canonical)}">`)
    .replace(/<meta property="og:url" content="[^"]*">/i, `<meta property="og:url" content="${escapeHtml(canonical)}">`)
    .replace(/<meta property="og:title" content="[^"]*">/i, `<meta property="og:title" content="${escapeHtml(title)}">`)
    .replace(/<div class="grid" id="shop-grid">\s*<\/div>/, `<div class="grid" id="shop-grid">${cards}</div>`);
  return new Response(page, { status: 200, headers: htmlHeaders(undefined, noindex ? { 'X-Robots-Tag': 'noindex' } : {}) });
}

function redirectResponse(location) {
  return new Response(null, { status: 301, headers: { Location: location, 'Cache-Control': 'public, max-age=3600' } });
}

function robotsText(request, env) {
  const origin = publicOrigin(request, env);
  return `User-agent: *\nAllow: /\nAllow: /api/products\nAllow: /api/banners\nAllow: /api/settings\nDisallow: /admin\nDisallow: /login\nDisallow: /api/\nDisallow: /account\nDisallow: /checkout\nDisallow: /order-success\nDisallow: /orders\nDisallow: /cart\nDisallow: /wishlist\nSitemap: ${origin}/sitemap.xml\n`;
}

function createContext(request, env, ctx) {
  const url = new URL(request.url);
  const configuredOrigin = env.PUBLIC_ORIGIN || url.origin;
  const allowedOrigins = new Set([configuredOrigin, url.origin]);
  const origin = request.headers.get('Origin');
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  const baseHeaders = () => {
    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      Vary: 'Origin',
    });
    if (origin && (allowedOrigins.has(origin) || url.origin === origin)) {
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      headers.set('Access-Control-Max-Age', '86400');
    }

    return headers;
  };

  const json = (body, status = 200, extra = {}) => {
    const headers = baseHeaders();
    for (const [k, v] of Object.entries(extra)) headers.set(k, v);
    return new Response(JSON.stringify(body), { status, headers });
  };

  async function body() {
    const type = request.headers.get('Content-Type') || '';
    if (!type.includes('application/json')) throw new HttpError(415, 'Expected JSON');
    const text = await request.text();
    if (text.length > 512 * 1024) throw new HttpError(413, 'Request too large');
    try { return text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, 'Invalid JSON'); }
  }

  /** Fixed-window limiter stored in D1. */
  async function rateLimit(bucket, limit, windowSeconds) {
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    const row = await env.DB.prepare('SELECT count, reset_at FROM rate_limits WHERE key = ?').bind(key).first();
    if (!row || row.reset_at < now) {
      await env.DB.prepare('INSERT OR REPLACE INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)')
        .bind(key, now + windowSeconds * 1000).run();
      // Expired windows are cleaned up occasionally, off the request path.
      if (Math.random() < 0.05) ctx.waitUntil(env.DB.prepare('DELETE FROM rate_limits WHERE reset_at < ?').bind(now).run().catch(() => {}));
      return;
    }
    if (row.count >= limit) throw new HttpError(429, 'Too many requests. Please wait a moment and try again.');
    await env.DB.prepare('UPDATE rate_limits SET count = count + 1 WHERE key = ?').bind(key).run();
  }

  let cachedUser;
  /** Resolves the bearer token against the database (role is never trusted from the token). */
  async function currentUser() {
    if (cachedUser !== undefined) return cachedUser;
    cachedUser = null;
    const auth = request.headers.get('Authorization') || '';
    if (!auth.startsWith('Bearer ')) return null;
    const payload = await verifyJWT(auth.slice(7), env.JWT_SECRET);
    if (!payload?.sub) return null;
    const user = await env.DB.prepare('SELECT * FROM users WHERE id = ? LIMIT 1').bind(payload.sub).first();
    if (!user || user.status === 'deleted') return null;
    if ((user.token_version || 0) !== (payload.tv || 0)) return null;
    cachedUser = user;
    return user;
  }

  async function requireUser() {
    const user = await currentUser();
    if (!user) throw new HttpError(401, 'Please sign in to continue.');
    return user;
  }

  async function requireAdmin() {
    const user = await requireUser();
    if (user.role !== 'admin') throw new HttpError(403, 'Admin access required.');
    return user;
  }

  const background = promise => ctx.waitUntil(Promise.resolve(promise).catch(e => console.error(e)));

  return { url, request, env, ip, json, body, rateLimit, currentUser, requireUser, requireAdmin, background, baseHeaders };
}

// --------------------------------------------------------------------------
// Domain helpers
// --------------------------------------------------------------------------

function publicUser(user) {
  return {
    id: user.id, email: user.email, name: user.name || '', phone: user.phone || '',
    gender: user.gender || '', dob: user.dob || '', address: user.address || '',
    role: user.role === 'admin' ? 'admin' : 'customer', createdAt: user.created_at || null,
  };
}

async function issueToken(env, user) {
  return signJWT({ sub: user.id, tv: user.token_version || 0 }, env.JWT_SECRET);
}

async function getSettings(env) {
  const row = await env.DB.prepare("SELECT * FROM settings WHERE id = 'storefront' LIMIT 1").first()
    || await env.DB.prepare('SELECT * FROM settings LIMIT 1').first();
  const parsed = parseRow(row || {});
  const { data, id, ...columns } = parsed;
  return { ...DEFAULT_SETTINGS, ...columns, ...(data && typeof data === 'object' ? data : {}) };
}

function publicOrigin(request, env) {
  return String(env.PUBLIC_ORIGIN || new URL(request.url).origin).replace(/\/+$/, '');
}

function invoiceSecret(env) {
  const secret = env.INVOICE_SECRET || env.JWT_SECRET;
  if (!secret || secret.length < 16) throw new HttpError(500, 'Server is not configured (invoice signing secret).');
  return secret;
}

async function invoiceSignature(id, key) {
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(`mohor-invoice-v1:${id}`)));
}

async function invoiceVerificationUrl(id, request, env, key) {
  const url = new URL('/verify-invoice', publicOrigin(request, env));
  url.searchParams.set('id', id);
  url.searchParams.set('sig', await invoiceSignature(id, key));
  return url.href;
}

function publicImageUrl(value, env) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const base = String(env.R2_PUBLIC_URL || '').replace(/\/+$/, '');
  if (!base) return raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const baseHost = new URL(base).hostname;
      if (isR2ImageHost(parsed.hostname, baseHost)) return `${base}/${parsed.pathname.replace(/^\/+/, '')}${parsed.search}`;
      return parsed.href;
    } catch { return ''; }
  }
  return `${base}/${raw.replace(/^\/+/, '')}`;
}

function imageKey(value, env = {}) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return raw.replace(/^\/+/, '');
  try {
    const parsed = new URL(raw);
    const configuredUrl = String(env.R2_PUBLIC_URL || '');
    const publicHost = configuredUrl ? new URL(configuredUrl).hostname : '';
    return publicHost && isR2ImageHost(parsed.hostname, publicHost) ? parsed.pathname.replace(/^\/+/, '') : raw;
  } catch { return ''; }
}

function isR2ImageHost(hostname, configuredHost) {
  return hostname === configuredHost
    || (hostname.toLowerCase().startsWith('images.') && configuredHost.toLowerCase().startsWith('images.'));
}

function normalizeProduct(row, env = {}) {
  const p = parseRow(row);
  // Legacy pricing fields → canonical price / originalPrice
  const regular = num(p.regularPrice);
  const sale = num(p.salePrice);
  let price = num(p.price);
  let originalPrice = num(p.originalPrice);
  if (!price && sale) price = sale;
  if (!price && regular) price = regular;
  if (!originalPrice && regular > price) originalPrice = regular;
  return {
    ...p,
    id: String(p.id),
    price,
    originalPrice: originalPrice > price ? originalPrice : 0,
    images: (Array.isArray(p.images) ? p.images : (p.images ? [String(p.images)] : []))
      .filter(i => typeof i === 'string').map(i => publicImageUrl(i, env)).filter(Boolean),
    thumbnail: publicImageUrl(p.thumbnail, env),
    featuredImage: publicImageUrl(p.featuredImage, env),
    sizes: Array.isArray(p.sizes) && p.sizes.length ? p.sizes.map(String) : ['Standard'],
    quantity: num(p.quantity),
    displayOrder: num(p.displayOrder),
    featured: Boolean(num(p.featured)),
    status: p.status || 'active',
  };
}

function colorKeys(product) {
  const list = Array.isArray(product.colors) ? product.colors : (product.colors?.en || []);
  return list.map(c => (typeof c === 'string' ? c : c?.name?.en || c?.name || '')).filter(Boolean);
}

function stockFor(product, size, color) {
  const sizeKey = String(size || 'Standard');
  const variants = product.variantStock;
  if (variants && typeof variants === 'object' && color) {
    if (variants[`${color}::${sizeKey}`] !== undefined) return Math.max(0, num(variants[`${color}::${sizeKey}`]));
    if (variants[color]?.[sizeKey] !== undefined) return Math.max(0, num(variants[color][sizeKey]));
  }
  if (product.sizeQuantities && product.sizeQuantities[sizeKey] !== undefined) {
    return Math.max(0, num(product.sizeQuantities[sizeKey]));
  }
  return Math.max(0, num(product.quantity));
}

/** Mutates stock in-place by delta (negative = sell). Returns the changed fields. */
function adjustStock(product, size, color, delta) {
  const sizeKey = String(size || 'Standard');
  const variants = product.variantStock && typeof product.variantStock === 'object' ? { ...product.variantStock } : null;
  const changed = {};
  if (variants && color && variants[`${color}::${sizeKey}`] !== undefined) {
    variants[`${color}::${sizeKey}`] = Math.max(0, num(variants[`${color}::${sizeKey}`]) + delta);
    changed.variantStock = variants;
  }
  if (product.sizeQuantities && product.sizeQuantities[sizeKey] !== undefined) {
    const sq = { ...product.sizeQuantities };
    sq[sizeKey] = Math.max(0, num(sq[sizeKey]) + delta);
    changed.sizeQuantities = sq;
  }
  changed.quantity = Math.max(0, num(product.quantity) + delta);
  Object.assign(product, changed);
  return changed;
}

/** Selling price for one unit, applying a storewide sale when the product has no own discount. */
function unitPrice(product, settings) {
  let price = product.price;
  const pct = num(settings.discountPercent);
  const saleRunning = settings.saleActive && pct > 0 && pct <= 90
    && (!settings.saleEndTime || Date.parse(settings.saleEndTime) > Date.now());
  if (saleRunning && !(product.originalPrice > product.price)) price = Math.round(price * (1 - pct / 100));
  return Math.max(0, Math.round(price));
}

function updateStmt(env, table, id, fields) {
  const available = tableColumns.get(table);
  const columns = Object.keys(fields).filter(c => available.has(c));
  if (!columns.length) return null;
  return env.DB.prepare(`UPDATE ${table} SET ${columns.map(c => `"${c}" = ?`).join(', ')} WHERE id = ?`)
    .bind(...columns.map(c => toDb(fields[c])), id);
}

async function updateRow(env, table, id, fields) {
  const stmt = updateStmt(env, table, id, fields);
  if (stmt) await stmt.run();
}

function insertStmt(env, table, fields) {
  const available = tableColumns.get(table);
  const columns = Object.keys(fields).filter(c => available.has(c) && fields[c] !== undefined);
  return env.DB.prepare(`INSERT INTO ${table} (${columns.map(c => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .bind(...columns.map(c => toDb(fields[c])));
}

async function insertRow(env, table, fields) {
  await insertStmt(env, table, fields).run();
}

function notificationStmt(env, { userId, title, message, type = 'general', link = '' }) {
  return env.DB.prepare('INSERT INTO notifications (id, user_id, title, message, type, link, is_read, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
    .bind('ntf_' + crypto.randomUUID(), userId, str(title, 120), str(message, 1000), str(type, 30) || 'general', safeLink(link), new Date().toISOString());
}

async function createNotification(env, notification) {
  await notificationStmt(env, notification).run();
}

function normalizeOrder(row) {
  const o = parseRow(row);
  return {
    id: o.id ?? o.order_id,
    userId: o.user_id ?? o.userId ?? null,
    userEmail: o.user_email ?? o.userEmail ?? null,
    customerName: o.customer_name ?? o.customerName ?? '',
    customerPhone: o.customer_phone ?? o.customerPhone ?? '',
    deliveryAddress: o.delivery_address ?? o.deliveryAddress ?? '',
    deliveryZone: o.delivery_zone ?? '',
    deliveryFee: num(o.delivery_fee),
    items: Array.isArray(o.items) ? o.items : [],
    subtotal: num(o.subtotal),
    discount: num(o.discount),
    totalAmount: num(o.total_amount ?? o.totalAmount ?? o.total),
    status: o.status || o.order_status || 'Pending',
    paymentMethod: o.payment_method || 'COD',
    note: o.note || '',
    channel: o.channel || 'website',
    createdAt: o.created_at ?? o.orderDate ?? o.order_date ?? null,
    updatedAt: o.updated_at ?? null,
  };
}

const orderSort = (a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0);

async function sendTelegram(env, html) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: html, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  if (!response.ok) console.error('Telegram error', response.status, await response.text());
}

function orderTelegramMessage(order, origin) {
  const items = order.items.map(i => `• ${escapeHtml(i.title)}${i.size ? ` — ${escapeHtml(i.size)}` : ''}${i.color ? ` / ${escapeHtml(i.color)}` : ''} × ${i.qty} = ৳${i.lineTotal}`).join('\n');
  return [
    '🛍️ <b>NEW ORDER — MOHOR</b>',
    '',
    `<b>Order:</b> <code>${escapeHtml(order.id)}</code>`,
    `<b>Customer:</b> ${escapeHtml(order.customerName)}`,
    `<b>Phone:</b> ${escapeHtml(order.customerPhone)}`,
    `<b>Address:</b> ${escapeHtml(order.deliveryAddress)}`,
    `<b>Zone:</b> ${escapeHtml(order.deliveryZone)}`,
    order.note ? `<b>Note:</b> ${escapeHtml(order.note)}` : '',
    '',
    items,
    '',
    `Subtotal: ৳${order.subtotal}`,
    order.discount ? `Discount: −৳${order.discount}` : '',
    `Delivery: ৳${order.deliveryFee}`,
    `<b>Total: ৳${order.totalAmount}</b> (${escapeHtml(order.paymentMethod)})`,
    order.userEmail ? `Account: ${escapeHtml(order.userEmail)}` : 'Guest checkout',
    `${origin}/admin`,
  ].filter(line => line !== '').join('\n');
}

async function sendSms(env, phone, message) {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_FROM_NUMBER) return;
  const local = normalizePhone(phone);
  if (!isBdPhone(local)) return;
  const body = new URLSearchParams({ To: `+88${local}`, From: env.TWILIO_FROM_NUMBER, Body: message });
  await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
}

async function sha256Hex(value) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(String(value).trim().toLowerCase())));
}

/** Server-side Meta Conversions API event. Silently skipped when not configured. */
async function sendMetaEvent(env, c, eventName, { eventId, value, contents, email, phone, sourceUrl } = {}) {
  if (!env.META_CAPI_TOKEN || !env.META_PIXEL_ID) return;
  const user_data = {
    client_ip_address: c.ip,
    client_user_agent: c.request.headers.get('User-Agent') || '',
  };
  if (email) user_data.em = [await sha256Hex(email)];
  if (phone) user_data.ph = [await sha256Hex('88' + normalizePhone(phone))];
  const event = {
    event_name: eventName, event_time: Math.floor(Date.now() / 1000), action_source: 'website',
    event_id: eventId, event_source_url: sourceUrl || c.env.PUBLIC_ORIGIN || new URL(c.request.url).origin, user_data,
    custom_data: value !== undefined ? { currency: 'BDT', value, contents, content_type: 'product' } : undefined,
  };
  await fetch(`https://graph.facebook.com/v19.0/${env.META_PIXEL_ID}/events?access_token=${encodeURIComponent(env.META_CAPI_TOKEN)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: [event] }),
  });
}

// --------------------------------------------------------------------------
// Route handlers
// --------------------------------------------------------------------------

const routes = [];
const route = (method, path, handler) => routes.push({ method, path, handler });

// ---- Health & config ------------------------------------------------------

route('GET', '/api/health', c => c.json({ ok: true, time: new Date().toISOString() }));

/** Browser-facing headers for edge-cached public JSON (CORS is re-applied per request). */
const publicJson = c => headers => {
  for (const name of ['Access-Control-Allow-Origin', 'Access-Control-Allow-Methods', 'Access-Control-Allow-Headers', 'Access-Control-Max-Age']) headers.delete(name);
  c.baseHeaders().forEach((value, key) => headers.set(key, value));
  headers.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
};

route('GET', '/api/settings', async c => {
  if (c.url.searchParams.has('fresh') || c.url.searchParams.has('adminFresh')) {
    await ensureSchema(c.env);
    return c.json(await getSettings(c.env));
  }
  return edgeCached(c, '/api/settings', async () => { await ensureSchema(c.env); return c.json(await getSettings(c.env)); }, publicJson(c));
});

route('PUT', '/api/settings', async c => {
  await c.requireAdmin();
  const input = await c.body();
  const current = await getSettings(c.env);
  const allowed = Object.keys(DEFAULT_SETTINGS);
  const next = { ...current };
  for (const key of allowed) {
    if (!(key in input)) continue;
    const def = DEFAULT_SETTINGS[key];
    if (key === 'categories') {
      const categories = Array.isArray(input[key]) ? input[key].slice(0, 100).map(category => ({
        key: str(category?.key, 80).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
        name: {
          en: str(category?.name?.en || category?.name, 120),
          bn: str(category?.name?.bn, 120),
        },
        hint: {
          en: str(category?.hint?.en, 180),
          bn: str(category?.hint?.bn, 180),
        },
        imageUrl: safeLink(category?.imageUrl, 1000),
        active: category?.active !== false,
        displayOrder: Math.max(0, num(category?.displayOrder)),
      })).filter(category => category.key && category.name.en) : [];
      const seen = new Set();
      next[key] = categories.filter(category => !seen.has(category.key) && (seen.add(category.key), true));
      continue;
    }
    next[key] = typeof def === 'number' ? Math.max(0, num(input[key], def))
      : typeof def === 'boolean' ? Boolean(input[key])
      : str(input[key], 500);
  }
  next.discountPercent = Math.min(90, next.discountPercent);
  const data = Object.fromEntries(allowed.map(k => [k, next[k]]));
  await c.env.DB.prepare("INSERT INTO settings (id, data) VALUES ('storefront', ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
    .bind(JSON.stringify(data)).run();
  await purgeEdge(c);
  return c.json({ success: true, settings: data });
});
route('POST', '/api/settings', c => routes.find(r => r.method === 'PUT' && r.path === '/api/settings').handler(c));

// ---- Auth -----------------------------------------------------------------

route('POST', '/api/auth/register', async c => {
  await c.rateLimit('register', 5, 3600);
  const input = await c.body();
  const email = normalizeEmail(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  const name = str(input.name, 100);
  const phone = normalizePhone(input.phone);
  if (!isEmail(email)) throw new HttpError(400, 'Please enter a valid email address.');
  if (password.length < 8 || password.length > 128) throw new HttpError(400, 'Password must be 8–128 characters.');
  if (!name) throw new HttpError(400, 'Please enter your name.');
  if (phone && !isBdPhone(phone)) throw new HttpError(400, 'Please enter a valid Bangladeshi mobile number.');
  if (email === normalizeEmail(c.env.ADMIN_EMAIL)) throw new HttpError(400, 'This email cannot be registered here.');
  const existing = await c.env.DB.prepare('SELECT id FROM users WHERE lower(email) = ?').bind(email).first();
  if (existing) throw new HttpError(409, 'An account with this email already exists. Please sign in.');
  const user = { id: 'usr_' + crypto.randomUUID(), email, password_hash: await hashPassword(password), name, phone,
    role: 'customer', status: 'active', token_version: 0, created_at: new Date().toISOString() };
  await insertRow(c.env, 'users', user);
  return c.json({ token: await issueToken(c.env, user), user: publicUser(user) }, 201);
});

route('POST', '/api/auth/login', async c => {
  await c.rateLimit('login', 10, 900);
  const input = await c.body();
  const email = normalizeEmail(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  if (!email || !password) throw new HttpError(400, 'Email and password are required.');
  let user = await c.env.DB.prepare('SELECT * FROM users WHERE lower(email) = ? LIMIT 1').bind(email).first();
  const isAdminEmail = c.env.ADMIN_EMAIL && email === normalizeEmail(c.env.ADMIN_EMAIL);

  let { ok, legacy } = user ? await verifyPassword(password, user.password_hash) : { ok: false, legacy: false };

  // Admin bootstrap/recovery: the ADMIN_PASSWORD secret always works for ADMIN_EMAIL.
  if (!ok && isAdminEmail && c.env.ADMIN_PASSWORD && timingSafeEqual(password, c.env.ADMIN_PASSWORD)) {
    if (!user) {
      user = { id: 'admin_super', email, password_hash: await hashPassword(password), name: 'Mohor Admin', phone: '',
        role: 'admin', status: 'active', token_version: 0, created_at: new Date().toISOString() };
      await insertRow(c.env, 'users', user);
    }
    ok = true; legacy = true;
  }
  if (!ok || !user || user.status === 'deleted') throw new HttpError(401, 'Incorrect email or password.');

  const updates = {};
  if (legacy) updates.password_hash = await hashPassword(password);
  if (isAdminEmail && user.role !== 'admin') updates.role = 'admin';
  if (Object.keys(updates).length) { await updateRow(c.env, 'users', user.id, updates); Object.assign(user, updates); }
  return c.json({ token: await issueToken(c.env, user), user: publicUser(user) });
});

route('GET', '/api/auth/me', async c => c.json({ user: publicUser(await c.requireUser()) }));

route('PUT', '/api/auth/me', async c => {
  const user = await c.requireUser();
  const input = await c.body();
  const name = str(input.name, 100);
  const phone = normalizePhone(input.phone);
  const gender = str(input.gender, 10);
  const dob = str(input.dob, 10);
  const address = str(input.address, 1000);
  if (!name) throw new HttpError(400, 'Please enter your name.');
  if (phone && !isBdPhone(phone)) throw new HttpError(400, 'Please enter a valid Bangladeshi mobile number.');
  if (gender && !['Female', 'Male', 'Other'].includes(gender)) throw new HttpError(400, 'Invalid gender.');
  if (dob && (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(Date.parse(dob)))) throw new HttpError(400, 'Invalid date of birth.');
  const updates = { name, phone, gender, dob, address };
  await updateRow(c.env, 'users', user.id, updates);
  return c.json({ user: publicUser({ ...user, ...updates }) });
});

route('POST', '/api/auth/change-password', async c => {
  await c.rateLimit('password', 10, 900);
  const user = await c.requireUser();
  const { currentPassword, newPassword } = await c.body();
  if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
    throw new HttpError(400, 'New password must be 8–128 characters.');
  }
  const { ok } = await verifyPassword(String(currentPassword || ''), user.password_hash);
  if (!ok) throw new HttpError(400, 'Current password is incorrect.');
  const updates = { password_hash: await hashPassword(newPassword), token_version: (user.token_version || 0) + 1 };
  await updateRow(c.env, 'users', user.id, updates);
  // Every other device is signed out; this one receives a fresh token.
  return c.json({ success: true, token: await issueToken(c.env, { ...user, ...updates }) });
});

route('POST', '/api/auth/logout-all', async c => {
  const user = await c.requireUser();
  await updateRow(c.env, 'users', user.id, { token_version: (user.token_version || 0) + 1 });
  return c.json({ success: true });
});

route('DELETE', '/api/auth/delete-account', async c => {
  const user = await c.requireUser();
  if (user.role === 'admin') throw new HttpError(400, 'The admin account cannot be deleted.');
  const { password } = await c.body();
  const { ok } = await verifyPassword(String(password || ''), user.password_hash);
  if (!ok) throw new HttpError(400, 'Password is incorrect.');
  await updateRow(c.env, 'users', user.id, { status: 'deleted', token_version: (user.token_version || 0) + 1 });
  await c.env.DB.prepare('DELETE FROM user_carts WHERE user_id = ?').bind(user.id).run();
  return c.json({ success: true });
});

// ---- Notifications --------------------------------------------------------

route('GET', '/api/notifications', async c => {
  const user = await c.requireUser();
  const { results = [] } = await c.env.DB.prepare(
    "SELECT * FROM notifications WHERE user_id IN (?, 'ALL') ORDER BY created_at DESC LIMIT 100",
  ).bind(user.id).all();
  return c.json({ notifications: results.map(n => ({ ...n, is_read: Boolean(n.is_read), link: safeLink(n.link) })) });
});

route('POST', '/api/notifications/mark-read', async c => {
  const user = await c.requireUser();
  const input = await c.body();
  if (input.markAll) {
    await c.env.DB.prepare("UPDATE notifications SET is_read = 1 WHERE user_id IN (?, 'ALL')").bind(user.id).run();
  } else if (input.notificationId) {
    await c.env.DB.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').bind(String(input.notificationId), user.id).run();
  } else throw new HttpError(400, 'notificationId or markAll is required.');
  return c.json({ success: true });
});

route('GET', '/api/admin/notifications', async c => {
  await c.requireAdmin();
  const { results = [] } = await c.env.DB.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 200').all();
  return c.json({ notifications: results });
});

route('POST', '/api/admin/notifications', async c => {
  await c.requireAdmin();
  const input = await c.body();
  const title = str(input.title, 120);
  const message = str(input.message, 1000);
  if (!title || !message) throw new HttpError(400, 'Title and message are required.');
  let target = str(input.targetUserId, 254) || 'ALL';
  if (target !== 'ALL' && target.includes('@')) {
    const recipient = await c.env.DB.prepare('SELECT id FROM users WHERE lower(email) = ? LIMIT 1').bind(normalizeEmail(target)).first();
    if (!recipient) throw new HttpError(404, 'No customer with that email.');
    target = recipient.id;
  }
  await createNotification(c.env, { userId: target, title, message, type: input.type, link: input.link });
  return c.json({ success: true });
});

route('DELETE', '/api/admin/notifications', async c => {
  await c.requireAdmin();
  const id = c.url.searchParams.get('id');
  if (!id) throw new HttpError(400, 'id is required.');
  await c.env.DB.prepare('DELETE FROM notifications WHERE id = ?').bind(id).run();
  return c.json({ success: true });
});

// ---- Cart sync ------------------------------------------------------------

route('GET', '/api/cart', async c => {
  const user = await c.requireUser();
  const row = await c.env.DB.prepare('SELECT cart_data, updated_at FROM user_carts WHERE user_id = ?').bind(user.id).first();
  let items = [];
  try { items = row ? JSON.parse(row.cart_data) : []; } catch { items = []; }
  return c.json({ items: Array.isArray(items) ? items : [], updatedAt: row?.updated_at || null });
});

route('PUT', '/api/cart', async c => {
  const user = await c.requireUser();
  const input = await c.body();
  const raw = Array.isArray(input.items) ? input.items : Array.isArray(input.cart) ? input.cart : [];
  const items = raw.slice(0, 50).map(i => ({
    id: str(String(i.id ?? ''), 80), size: str(i.size, 30), color: str(i.color, 60),
    qty: Math.min(99, Math.max(1, Math.floor(num(i.qty, 1)))),
  })).filter(i => i.id);
  await c.env.DB.prepare(`INSERT INTO user_carts (user_id, cart_data, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET cart_data = excluded.cart_data, updated_at = excluded.updated_at`)
    .bind(user.id, JSON.stringify(items), new Date().toISOString()).run();
  return c.json({ success: true });
});
route('POST', '/api/cart', c => routes.find(r => r.method === 'PUT' && r.path === '/api/cart').handler(c));

// ---- Products -------------------------------------------------------------

function sanitizeProductInput(input, env = {}) {
  const out = {};
  const i18n = value => (value && typeof value === 'object' && !Array.isArray(value)
    ? { en: str(value.en, 5000), bn: str(value.bn, 5000) }
    : { en: str(value, 5000), bn: str(value, 5000) });
  const i18nList = value => (value && typeof value === 'object' && !Array.isArray(value)
    ? { en: (value.en || []).map(v => str(v, 300)).filter(Boolean), bn: (value.bn || []).map(v => str(v, 300)).filter(Boolean) }
    : { en: (Array.isArray(value) ? value : []).map(v => str(v, 300)).filter(Boolean), bn: [] });
  const intMap = value => Object.fromEntries(Object.entries(value && typeof value === 'object' ? value : {})
    .slice(0, 400).map(([k, v]) => [str(k, 120), Math.max(0, Math.floor(num(v)))]));

  if ('title' in input) out.title = i18n(input.title);
  if ('description' in input) out.description = i18n(input.description);
  if ('measurementsGuide' in input) out.measurementsGuide = i18n(input.measurementsGuide);
  for (const key of ['details', 'materials', 'care']) if (key in input) out[key] = i18nList(input[key]);
  if ('category' in input) out.category = str(input.category, 60).toLowerCase();
  if ('price' in input) out.price = Math.max(0, Math.round(num(input.price)));
  if ('originalPrice' in input) out.originalPrice = Math.max(0, Math.round(num(input.originalPrice)));
  if ('images' in input) out.images = (Array.isArray(input.images) ? input.images : []).map(value => imageKey(value, env)).filter(Boolean).slice(0, 20);
  if ('thumbnail' in input) out.thumbnail = imageKey(input.thumbnail, env);
  if ('featuredImage' in input) out.featuredImage = imageKey(input.featuredImage, env);
  if ('sizes' in input) out.sizes = (Array.isArray(input.sizes) ? input.sizes : []).map(s => str(s, 30)).filter(Boolean).slice(0, 20);
  if ('colors' in input) {
    const clean = list => (Array.isArray(list) ? list : []).slice(0, 30).map(c => (typeof c === 'string'
      ? str(c, 60)
      : { name: { en: str(c?.name?.en ?? c?.name, 60), bn: str(c?.name?.bn ?? c?.name?.en ?? c?.name, 60) },
        hex: /^#[0-9a-f]{3,8}$/i.test(c?.hex || '') ? c.hex : '' })).filter(Boolean);
    out.colors = Array.isArray(input.colors) ? { en: clean(input.colors), bn: [] } : { en: clean(input.colors?.en), bn: (input.colors?.bn || []).map(v => str(v, 60)) };
  }
  if ('sizeMeasurements' in input && typeof input.sizeMeasurements === 'object') {
    out.sizeMeasurements = Object.fromEntries(Object.entries(input.sizeMeasurements || {}).slice(0, 20)
      .map(([k, v]) => [str(k, 30), typeof v === 'object' ? { en: str(v?.en, 300), bn: str(v?.bn, 300) } : str(v, 300)]));
  }
  if ('variantStock' in input) out.variantStock = intMap(input.variantStock);
  if ('sizeQuantities' in input) out.sizeQuantities = intMap(input.sizeQuantities);
  if ('quantity' in input) out.quantity = Math.max(0, Math.floor(num(input.quantity)));
  if ('seoKeywords' in input) out.seoKeywords = (Array.isArray(input.seoKeywords) ? input.seoKeywords : []).map(k => str(k, 60)).filter(Boolean).slice(0, 30);
  if ('displayOrder' in input) out.displayOrder = Math.floor(num(input.displayOrder));
  if ('featured' in input) out.featured = input.featured ? 1 : 0;
  if ('status' in input) out.status = ['active', 'draft', 'archived'].includes(input.status) ? input.status : 'active';
  // Keep the per-size totals consistent with the variant grid.
  if (out.variantStock && Object.keys(out.variantStock).length) {
    const sizes = out.sizes || [...new Set(Object.keys(out.variantStock).map(k => k.split('::')[1]).filter(Boolean))];
    out.sizeQuantities = Object.fromEntries(sizes.map(size => [size,
      Object.entries(out.variantStock).filter(([k]) => k.endsWith(`::${size}`)).reduce((s, [, v]) => s + v, 0)]));
    out.quantity = Object.values(out.variantStock).reduce((s, v) => s + v, 0);
  }
  // A new price clears legacy fields so they can't override it.
  if ('price' in out) { out.salePrice = null; out.regularPrice = null; out.onSale = null; }
  return out;
}

route('GET', '/api/products', async c => {
  const id = c.url.searchParams.get('id');
  // Only the admin list needs the signed-in user; the public catalog is edge-cached.
  const wantsAll = c.url.searchParams.get('all') === '1';
  if (wantsAll) await ensureSchema(c.env);
  const user = wantsAll ? await c.currentUser() : null;
  const includeHidden = user?.role === 'admin' && wantsAll;
  if (!includeHidden) {
    return edgeCached(c, id ? `/api/products?id=${encodeURIComponent(id)}` : '/api/products', async () => {
      await ensureSchema(c.env);
      if (id) {
        const row = await c.env.DB.prepare('SELECT * FROM products WHERE id = ? LIMIT 1').bind(id).first();
        const product = row && normalizeProduct(row, c.env);
        if (!product || product.status !== 'active') throw new HttpError(404, 'Product not found.');
        return c.json(product);
      }
      const { results = [] } = await c.env.DB.prepare('SELECT * FROM products').all();
      return c.json(results.map(row => normalizeProduct(row, c.env))
        .filter(p => p.status === 'active' && !isLegacyProductId(p.id))
        .sort((a, b) => a.displayOrder - b.displayOrder || String(b.createdAt || '').localeCompare(String(a.createdAt || ''))));
    }, publicJson(c));
  }
  if (id) {
    const row = await c.env.DB.prepare('SELECT * FROM products WHERE id = ? LIMIT 1').bind(id).first();
    const product = row && normalizeProduct(row, c.env);
    if (!product || (!includeHidden && product.status !== 'active')) throw new HttpError(404, 'Product not found.');
    return c.json(product, 200, { 'Cache-Control': includeHidden ? 'no-store' : 'public, max-age=60, s-maxage=300, stale-while-revalidate=600' });
  }
  const { results = [] } = await c.env.DB.prepare('SELECT * FROM products').all();
  const products = results.map(row => normalizeProduct(row, c.env))
    .filter(p => includeHidden || p.status === 'active')
    .sort((a, b) => a.displayOrder - b.displayOrder || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return c.json(products, 200, { 'Cache-Control': includeHidden ? 'no-store' : 'public, max-age=60, s-maxage=300, stale-while-revalidate=600' });
});

route('POST', '/api/products', async c => {
  await c.requireAdmin();
  const input = await c.body();
  const product = sanitizeProductInput(input, c.env);
  if (!product.title?.en) throw new HttpError(400, 'Product title is required.');
  if (!product.price) throw new HttpError(400, 'Product price is required.');
  const now = new Date().toISOString();
  const id = /^[\w-]{3,80}$/.test(input.id || '') ? input.id : 'prod_' + crypto.randomUUID().slice(0, 12);
  await insertRow(c.env, 'products', { id, status: 'active', displayOrder: 0, ...product, createdAt: now, updatedAt: now });
  await purgeEdge(c);
  return c.json({ success: true, id }, 201);
});

route('PUT', '/api/products', async c => {
  await c.requireAdmin();
  const input = await c.body();
  const id = String(input.id || c.url.searchParams.get('id') || '');
  if (!id) throw new HttpError(400, 'Product id is required.');
  const exists = await c.env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(id).first();
  if (!exists) throw new HttpError(404, 'Product not found.');
  await updateRow(c.env, 'products', id, { ...sanitizeProductInput(input, c.env), updatedAt: new Date().toISOString() });
  await purgeEdge(c);
  return c.json({ success: true, id });
});

route('DELETE', '/api/products', async c => {
  await c.requireAdmin();
  const id = c.url.searchParams.get('id');
  if (!id) throw new HttpError(400, 'Product id is required.');
  await c.env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
  await purgeEdge(c);
  return c.json({ success: true });
});

/** Bulk price/discount/order operations from the admin dashboard. */
route('POST', '/api/admin/products/bulk', async c => {
  await c.requireAdmin();
  const { ids, action, value } = await c.body();
  if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'Select at least one product.');
  const now = new Date().toISOString();
  for (const id of ids.slice(0, 500).map(String)) {
    const row = await c.env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
    if (!row) continue;
    const p = normalizeProduct(row, c.env);
    let fields = null;
    if (action === 'discount') {
      const pct = Math.min(90, Math.max(1, num(value)));
      const base = p.originalPrice > p.price ? p.originalPrice : p.price;
      fields = { originalPrice: base, price: Math.round(base * (1 - pct / 100)) };
    } else if (action === 'clear-discount') {
      if (p.originalPrice > p.price) fields = { price: p.originalPrice, originalPrice: 0 };
    } else if (action === 'status') {
      fields = { status: ['active', 'draft', 'archived'].includes(value) ? value : 'active' };
    } else if (action === 'reorder') {
      fields = { displayOrder: ids.indexOf(id) };
    } else if (action === 'delete') {
      await c.env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
      continue;
    } else throw new HttpError(400, 'Unknown bulk action.');
    if (fields) await updateRow(c.env, 'products', id, { ...fields, salePrice: null, regularPrice: null, onSale: null, updatedAt: now });
  }
  await purgeEdge(c);
  return c.json({ success: true });
});

// ---- Banners --------------------------------------------------------------

function sanitizeBanner(input) {
  return {
    title: str(input.title, 150), subtitle: str(input.subtitle, 300), imageUrl: safeLink(input.imageUrl),
    link: safeLink(input.link), buttonText: str(input.buttonText, 40), active: input.active === false || input.active === 0 ? 0 : 1,
    objectPosition: /^\d{1,3}% \d{1,3}%$/.test(input.objectPosition || '') ? input.objectPosition : '50% 50%',
    displayOrder: Math.floor(num(input.displayOrder)),
  };
}

route('GET', '/api/banners', async c => {
  const wantsAll = c.url.searchParams.get('all') === '1';
  if (wantsAll) await ensureSchema(c.env);
  const user = wantsAll ? await c.currentUser() : null;
  const all = user?.role === 'admin' && wantsAll;
  const load = async () => {
    await ensureSchema(c.env);
    const { results = [] } = await c.env.DB.prepare('SELECT * FROM banners').all();
    return results.map(b => ({ ...b, active: b.active === null || b.active === undefined ? true : Boolean(num(b.active, 1)), displayOrder: num(b.displayOrder) }))
      .filter(b => all || (b.active && b.imageUrl))
      // Public URLs match the server-rendered hero exactly, so the image is not downloaded twice.
      .map(b => (all ? b : { ...b, imageUrl: publicImageUrl(b.imageUrl, c.env) }))
      .sort((a, b) => a.displayOrder - b.displayOrder);
  };
  if (all) return c.json(await load(), 200, { 'Cache-Control': 'no-store' });
  return edgeCached(c, '/api/banners', async () => c.json(await load()), publicJson(c));
});

route('POST', '/api/banners', async c => {
  await c.requireAdmin();
  const banner = sanitizeBanner(await c.body());
  if (!banner.imageUrl) throw new HttpError(400, 'Banner image is required.');
  const id = 'bnr_' + crypto.randomUUID().slice(0, 12);
  await insertRow(c.env, 'banners', { id, ...banner });
  await purgeEdge(c);
  return c.json({ success: true, id }, 201);
});

route('PUT', '/api/banners', async c => {
  await c.requireAdmin();
  const input = await c.body();
  const id = String(input.id || c.url.searchParams.get('id') || '');
  if (!id) throw new HttpError(400, 'Banner id is required.');
  const existing = await c.env.DB.prepare('SELECT * FROM banners WHERE id = ?').bind(id).first();
  if (!existing) throw new HttpError(404, 'Banner not found.');
  await updateRow(c.env, 'banners', id, sanitizeBanner({ ...existing, ...input }));
  await purgeEdge(c);
  return c.json({ success: true });
});

route('DELETE', '/api/banners', async c => {
  await c.requireAdmin();
  const id = c.url.searchParams.get('id');
  if (!id) throw new HttpError(400, 'Banner id is required.');
  await c.env.DB.prepare('DELETE FROM banners WHERE id = ?').bind(id).run();
  await purgeEdge(c);
  return c.json({ success: true });
});

// ---- Orders ---------------------------------------------------------------

/**
 * Prices, stock and totals are computed here from D1 — the browser only says
 * which product/size/color and how many.
 */
async function priceCart(env, rawItems, zone) {
  if (!Array.isArray(rawItems) || !rawItems.length) throw new HttpError(400, 'Your cart is empty.');
  if (rawItems.length > 30) throw new HttpError(400, 'Too many items in one order.');
  const ids = [...new Set(rawItems.map(raw => String(raw?.id ?? '')).filter(Boolean))];
  const [settings, rows] = await Promise.all([
    getSettings(env),
    ids.length
      ? env.DB.prepare(`SELECT * FROM products WHERE id IN (${ids.map(() => '?').join(', ')})`).bind(...ids).all().then(r => r.results || [])
      : Promise.resolve([]),
  ]);
  const maxQty = Math.max(1, num(settings.maxQtyPerItem, 10));
  const products = new Map(ids.map(id => [id, null]));
  for (const row of rows) products.set(String(row.id), normalizeProduct(row, env));
  const items = [];
  const problems = [];
  for (const raw of rawItems) {
    const id = String(raw?.id ?? '');
    const qty = Math.floor(num(raw?.qty, 0));
    if (!id || qty < 1) continue;
    const product = products.get(id);
    if (!product || product.status !== 'active') { problems.push({ id, reason: 'unavailable' }); continue; }
    const size = product.sizes.includes(String(raw.size)) ? String(raw.size) : product.sizes.length === 1 ? product.sizes[0] : null;
    if (!size) { problems.push({ id, reason: 'size' }); continue; }
    const colors = colorKeys(product);
    const color = colors.includes(String(raw.color)) ? String(raw.color) : colors.length <= 1 ? (colors[0] || '') : null;
    if (color === null) { problems.push({ id, reason: 'color' }); continue; }
    const alreadyTaken = items.filter(i => i.id === id && i.size === size && i.color === color).reduce((s, i) => s + i.qty, 0);
    const available = stockFor(product, size, color) - alreadyTaken;
    if (available < qty) { problems.push({ id, size, color, reason: 'stock', available: Math.max(0, available) }); continue; }
    if (qty > maxQty) { problems.push({ id, reason: 'limit', available: maxQty }); continue; }
    const price = unitPrice(product, settings);
    items.push({
      id, title: product.title?.en || String(product.title || 'Item'), titleBn: product.title?.bn || '',
      image: product.thumbnail || product.images[0] || '', size, color, qty, price,
      originalPrice: Math.max(product.originalPrice, product.price), lineTotal: price * qty,
    });
  }
  if (problems.length) {
    const error = new HttpError(409, 'Some items in your cart changed. Please review your cart.');
    error.details = problems;
    throw error;
  }
  const subtotal = items.reduce((s, i) => s + i.lineTotal, 0);
  const original = items.reduce((s, i) => s + i.originalPrice * i.qty, 0);
  const inside = zone === 'inside';
  let deliveryFee = inside ? num(settings.deliveryInside, 70) : num(settings.deliveryOutside, 140);
  if (num(settings.freeDeliveryThreshold) > 0 && subtotal >= num(settings.freeDeliveryThreshold)) deliveryFee = 0;
  return { items, subtotal, discount: Math.max(0, original - subtotal), deliveryFee, total: subtotal + deliveryFee, products, settings };
}

route('POST', '/api/orders/quote', async c => {
  await c.rateLimit('quote', 120, 600);
  const input = await c.body();
  const zone = input.zone === 'inside' ? 'inside' : 'outside';
  try {
    const { items, subtotal, discount, deliveryFee, total } = await priceCart(c.env, input.items, zone);
    return c.json({ items, subtotal, discount, deliveryFee, total });
  } catch (error) {
    if (error.details) return c.json({ error: error.message, problems: error.details }, 409);
    throw error;
  }
});

route('POST', '/api/orders', async c => {
  await c.rateLimit('order', 6, 3600);
  const input = await c.body();
  await ensureSchema(c.env);
  const user = await c.currentUser();
  const name = str(input.customerName, 100);
  const phone = normalizePhone(input.customerPhone);
  const address = str(input.deliveryAddress, 500);
  const zone = input.deliveryZone === 'inside' ? 'inside' : 'outside';
  const note = str(input.note, 500);
  const channel = input.channel === 'whatsapp' ? 'whatsapp' : 'website';
  if (!name) throw new HttpError(400, 'Please enter your name.');
  if (!isBdPhone(phone)) throw new HttpError(400, 'Please enter a valid 11-digit mobile number (01XXXXXXXXX).');
  if (await c.env.DB.prepare('SELECT 1 FROM blocked_phones WHERE phone = ? LIMIT 1').bind(phone).first()) {
    throw new HttpError(403, 'Orders are not accepted from this phone number. Please contact MOHOR if you believe this is a mistake.');
  }
  if (address.length < 8) throw new HttpError(400, 'Please enter your full delivery address.');
  if (input.acceptPolicy !== true) throw new HttpError(400, 'Please accept the delivery & return policy.');

  let priced;
  let admin;
  try {
    [priced, admin] = await Promise.all([
      priceCart(c.env, input.items, zone),
      c.env.DB.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").first(),
    ]);
  } catch (error) {
    if (error.details) return c.json({ error: error.message, problems: error.details }, 409);
    throw error;
  }

  const now = new Date();
  const stamp = now.toISOString().slice(2, 10).replace(/-/g, '');
  const order = {
    id: randomId(`MH${stamp}-`, 5), userId: user?.id || null, userEmail: user?.email || null,
    customerName: name, customerPhone: phone, deliveryAddress: address,
    deliveryZone: zone === 'inside' ? 'Inside Sylhet City' : 'Outside Sylhet',
    deliveryFee: priced.deliveryFee, items: priced.items, subtotal: priced.subtotal, discount: priced.discount,
    totalAmount: priced.total, status: 'Pending', paymentMethod: 'Cash on Delivery', note, channel,
    createdAt: now.toISOString(),
  };
  const invoiceKey = await hmacKey(invoiceSecret(c.env));
  const receiptOrder = {
    ...order,
    invoiceVerificationUrl: await invoiceVerificationUrl(order.id, c.request, c.env, invoiceKey),
  };

  const writes = [insertStmt(c.env, 'orders', {
    id: order.id, ...(tableColumns.get('orders').has('order_id') ? { order_id: order.id } : {}),
    user_id: order.userId, user_email: order.userEmail, customer_name: name, customer_phone: phone,
    delivery_address: address, delivery_zone: order.deliveryZone, delivery_fee: order.deliveryFee,
    items: order.items, subtotal: order.subtotal, discount: order.discount, total_amount: order.totalAmount,
    status: 'Pending', payment_method: order.paymentMethod, note, channel,
    created_at: order.createdAt, updated_at: order.createdAt,
  })];

  // Reserve stock.
  const touched = new Map();
  for (const item of order.items) {
    const product = priced.products.get(item.id);
    touched.set(item.id, { ...(touched.get(item.id) || {}), ...adjustStock(product, item.size, item.color, -item.qty) });
  }
  for (const [id, fields] of touched) { const stmt = updateStmt(c.env, 'products', id, fields); if (stmt) writes.push(stmt); }

  if (user) {
    writes.push(notificationStmt(c.env, { userId: user.id, title: 'Order received',
      message: `Your order #${order.id} has been received and is under review. We will call you to confirm.`,
      type: 'order', link: `/order?id=${encodeURIComponent(order.id)}` }));
    writes.push(c.env.DB.prepare('DELETE FROM user_carts WHERE user_id = ?').bind(user.id));
  }
  if (admin) {
    writes.push(notificationStmt(c.env, { userId: admin.id, title: channel === 'whatsapp' ? 'New WhatsApp order' : 'New order',
      message: `${name} placed #${order.id} — ৳${order.totalAmount}`, type: 'order', link: '/admin#orders' }));
  }
  // v3: order row, stock and notifications are written atomically in one round trip.
  await c.env.DB.batch(writes);
  c.background(purgeEdge(c));

  const origin = c.env.PUBLIC_ORIGIN || c.url.origin;
  c.background(sendTelegram(c.env, orderTelegramMessage(order, origin)));
  c.background(sendSms(c.env, phone, `MOHOR: Your order #${order.id} (৳${order.totalAmount}) has been received. We will call you to confirm.`));
  c.background(sendMetaEvent(c.env, c, 'Purchase', {
    eventId: order.id, value: order.totalAmount, email: order.userEmail, phone,
    contents: order.items.map(i => ({ id: i.id, quantity: i.qty, item_price: i.price })), sourceUrl: `${origin}/cart`,
  }));

  return c.json({ success: true, order: receiptOrder }, 201);
});

route('GET', '/api/orders', async c => {
  const user = await c.requireUser();
  const id = c.url.searchParams.get('id');
  if (id) {
    const row = await c.env.DB.prepare('SELECT * FROM orders WHERE id = ? LIMIT 1').bind(id).first();
    const order = row && normalizeOrder(row);
    if (!order || (user.role !== 'admin' && order.userId !== user.id)) throw new HttpError(404, 'Order not found.');
    const key = await hmacKey(invoiceSecret(c.env));
    return c.json({
      order: {
        ...order,
        invoiceVerificationUrl: await invoiceVerificationUrl(order.id, c.request, c.env, key),
      },
    });
  }
  // Older rows may have been stored with the email instead of the id.
  const { results = [] } = await c.env.DB.prepare('SELECT * FROM orders WHERE user_id = ? OR (user_id IS NULL AND lower(user_email) = ?) OR user_id = ?')
    .bind(user.id, normalizeEmail(user.email), user.email).all();
  return c.json({ orders: results.map(normalizeOrder).sort(orderSort) });
});

/** Guest order tracking: needs both the order id and the phone used at checkout. */
route('POST', '/api/orders/track', async c => {
  await c.rateLimit('track', 20, 900);
  const { id, phone } = await c.body();
  const row = await c.env.DB.prepare('SELECT * FROM orders WHERE id = ? LIMIT 1').bind(str(id, 40)).first();
  const order = row && normalizeOrder(row);
  if (!order || normalizePhone(order.customerPhone) !== normalizePhone(phone)) {
    throw new HttpError(404, 'No order matches that ID and phone number.');
  }
  return c.json({ order });
});

route('GET', '/api/orders/verify', async c => {
  await c.rateLimit('invoice-verify', 60, 60);
  const id = c.url.searchParams.get('id') || '';
  const signature = c.url.searchParams.get('sig') || '';
  let valid = /^[A-Za-z0-9_-]{1,40}$/.test(id) && /^[A-Za-z0-9_-]{43}$/.test(signature);
  if (valid) {
    const key = await hmacKey(invoiceSecret(c.env));
    valid = await crypto.subtle.verify(
      'HMAC',
      key,
      b64urlDecode(signature),
      enc.encode(`mohor-invoice-v1:${id}`),
    );
  }
  const privateHeaders = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
  };
  if (!valid) return c.json({ verified: false }, 200, privateHeaders);

  const row = await c.env.DB.prepare(
    'SELECT id, created_at, status, payment_method, total_amount, customer_name, items FROM orders WHERE id = ? LIMIT 1',
  ).bind(id).first();
  if (!row) return c.json({ verified: false }, 200, privateHeaders);
  const order = normalizeOrder(row);
  return c.json({
    verified: true,
    invoice: {
      id: order.id,
      createdAt: order.createdAt,
      status: order.status,
      paymentMethod: order.paymentMethod,
      totalAmount: order.totalAmount,
      customerName: str(order.customerName, 100),
      items: order.items.slice(0, 30).map(item => ({
        title: str(item.title, 160),
        titleBn: str(item.titleBn, 160),
        size: str(item.size, 80),
      })),
    },
  }, 200, privateHeaders);
});

route('GET', '/api/admin/orders', async c => {
  await c.requireAdmin();
  await ensureSchema(c.env);
  const { results = [] } = await c.env.DB.prepare('SELECT * FROM orders').all();
  const { results: blockedRows = [] } = await c.env.DB.prepare('SELECT phone FROM blocked_phones').all();
  const blockedPhones = new Set(blockedRows.map(row => normalizePhone(row.phone)));
  const orders = results.map(normalizeOrder).sort(orderSort);
  const key = await hmacKey(invoiceSecret(c.env));
  return c.json({
    orders: await Promise.all(orders.map(async order => ({
      ...order,
      blockedPhone: blockedPhones.has(normalizePhone(order.customerPhone)),
      invoiceVerificationUrl: await invoiceVerificationUrl(order.id, c.request, c.env, key),
    }))),
  });
});

route('PUT', '/api/admin/blocked-phones', async c => {
  await c.requireAdmin();
  await ensureSchema(c.env);
  const input = await c.body();
  const phone = normalizePhone(input.phone);
  if (!isBdPhone(phone)) throw new HttpError(400, 'Please provide a valid BD mobile number.');
  if (input.blocked === true) {
    await c.env.DB.prepare('INSERT OR IGNORE INTO blocked_phones (phone, created_at) VALUES (?, ?)')
      .bind(phone, new Date().toISOString()).run();
  } else if (input.blocked === false) {
    await c.env.DB.prepare('DELETE FROM blocked_phones WHERE phone = ?').bind(phone).run();
  } else {
    throw new HttpError(400, 'Choose whether to block or unblock this phone number.');
  }
  return c.json({ success: true });
});

const STATUS_COPY = {
  Confirmed: ['Order confirmed', id => `Your MOHOR order #${id} is confirmed and is being prepared.`],
  Shipped: ['Order shipped', id => `Your MOHOR order #${id} has been handed to the courier and is on its way.`],
  Completed: ['Order delivered', id => `Your MOHOR order #${id} has been delivered. Thank you for choosing MOHOR!`],
  Cancelled: ['Order cancelled', id => `Your MOHOR order #${id} was cancelled. Contact us if you have any questions.`],
  Pending: ['Order pending', id => `Your MOHOR order #${id} is pending review.`],
};

async function setOrderStatus(c, id, status) {
  if (!ORDER_STATUSES.includes(status)) throw new HttpError(400, 'Invalid status.');
  const row = await c.env.DB.prepare('SELECT * FROM orders WHERE id = ? LIMIT 1').bind(id).first();
  if (!row) throw new HttpError(404, 'Order not found.');
  const order = normalizeOrder(row);
  if (order.status === status) return order;

  // Stock goes back when an order is cancelled, and is taken again if it is revived.
  const restoring = status === 'Cancelled' && order.status !== 'Cancelled';
  const retaking = order.status === 'Cancelled' && status !== 'Cancelled';
  if (restoring || retaking) {
    for (const item of order.items) {
      const prow = await c.env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(String(item.id)).first();
      if (!prow) continue;
      const product = normalizeProduct(prow, c.env);
      await updateRow(c.env, 'products', product.id, adjustStock(product, item.size, item.color, restoring ? num(item.qty) : -num(item.qty)));
    }
  }
  await updateRow(c.env, 'orders', id, { status, updated_at: new Date().toISOString() });
  if (restoring || retaking) c.background(purgeEdge(c));
  const [title, message] = STATUS_COPY[status];
  if (order.userId) {
    await createNotification(c.env, { userId: order.userId, title, message: message(id), type: 'order', link: `/order?id=${encodeURIComponent(id)}` });
  }
  if (status !== 'Pending') c.background(sendSms(c.env, order.customerPhone, `MOHOR: ${message(id)}`));
  return { ...order, status };
}

route('PUT', '/api/admin/orders', async c => {
  await c.requireAdmin();
  const input = await c.body();
  const ids = Array.isArray(input.ids) ? input.ids.map(String) : [String(input.id || '')];
  const status = str(input.status, 20);
  const updated = [];
  for (const id of ids.filter(Boolean).slice(0, 200)) updated.push(await setOrderStatus(c, id, status));
  return c.json({ success: true, orders: updated });
});
// Legacy admin path.
route('PUT', '/api/orders', c => routes.find(r => r.method === 'PUT' && r.path === '/api/admin/orders').handler(c));

route('DELETE', '/api/admin/orders', async c => {
  await c.requireAdmin();
  const id = c.url.searchParams.get('id');
  if (!id) throw new HttpError(400, 'Order id is required.');
  await c.env.DB.prepare('DELETE FROM orders WHERE id = ?').bind(id).run();
  return c.json({ success: true });
});

// ---- Admin: customers & dashboard -----------------------------------------

route('GET', '/api/admin/customers', async c => {
  await c.requireAdmin();
  const { results = [] } = await c.env.DB.prepare("SELECT * FROM users WHERE coalesce(status, 'active') != 'deleted' ORDER BY created_at DESC").all();
  const { results: orders = [] } = await c.env.DB.prepare('SELECT * FROM orders').all();
  const stats = new Map();
  for (const o of orders.map(normalizeOrder)) {
    if (!o.userId || o.status === 'Cancelled') continue;
    const s = stats.get(o.userId) || { orders: 0, spent: 0 };
    s.orders += 1; s.spent += o.totalAmount;
    stats.set(o.userId, s);
  }
  return c.json({ customers: results.map(u => ({ ...publicUser(u), ...(stats.get(u.id) || { orders: 0, spent: 0 }) })) });
});

route('PUT', '/api/admin/customers', async c => {
  const admin = await c.requireAdmin();
  const { id, role } = await c.body();
  if (!['admin', 'customer'].includes(role)) throw new HttpError(400, 'Invalid role.');
  if (id === admin.id) throw new HttpError(400, 'You cannot change your own role.');
  const target = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(String(id)).first();
  if (!target) throw new HttpError(404, 'Customer not found.');
  await updateRow(c.env, 'users', target.id, { role, token_version: (target.token_version || 0) + 1 });
  return c.json({ success: true });
});

route('GET', '/api/admin/stats', async c => {
  await c.requireAdmin();
  const { results: rows = [] } = await c.env.DB.prepare('SELECT * FROM orders').all();
  const orders = rows.map(normalizeOrder);
  const { results: productRows = [] } = await c.env.DB.prepare('SELECT * FROM products').all();
  const products = productRows.map(normalizeProduct);
  const users = await c.env.DB.prepare("SELECT count(*) AS n FROM users WHERE coalesce(status, 'active') != 'deleted'").first();
  const valid = orders.filter(o => o.status !== 'Cancelled');
  const byDay = {};
  const since = Date.now() - 30 * 864e5;
  for (const o of valid) {
    const t = Date.parse(o.createdAt || '');
    if (!t || t < since) continue;
    const day = new Date(t + 6 * 36e5).toISOString().slice(0, 10); // Asia/Dhaka
    byDay[day] = byDay[day] || { revenue: 0, orders: 0 };
    byDay[day].revenue += o.totalAmount; byDay[day].orders += 1;
  }
  const sold = {};
  for (const o of valid) for (const i of o.items) sold[i.id] = (sold[i.id] || 0) + num(i.qty);
  const lowStock = products.filter(p => p.status === 'active')
    .map(p => ({ id: p.id, title: p.title?.en || p.title, quantity: p.quantity }))
    .filter(p => p.quantity <= 3).sort((a, b) => a.quantity - b.quantity).slice(0, 20);
  return c.json({
    revenue: valid.reduce((s, o) => s + o.totalAmount, 0),
    orders: orders.length,
    pending: orders.filter(o => o.status === 'Pending').length,
    statusCounts: Object.fromEntries(ORDER_STATUSES.map(s => [s, orders.filter(o => o.status === s).length])),
    customers: users?.n || 0,
    products: products.length,
    averageOrder: valid.length ? Math.round(valid.reduce((s, o) => s + o.totalAmount, 0) / valid.length) : 0,
    byDay,
    topProducts: Object.entries(sold).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id, qty]) => {
      const p = products.find(x => x.id === id);
      return { id, qty, title: p?.title?.en || id };
    }),
    lowStock,
  });
});

route('POST', '/api/admin/telegram-test', async c => {
  await c.requireAdmin();
  if (!c.env.TELEGRAM_BOT_TOKEN || !c.env.TELEGRAM_CHAT_ID) throw new HttpError(400, 'TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID secrets are not set.');
  await sendTelegram(c.env, '✅ <b>MOHOR</b> — Telegram alerts are working.');
  return c.json({ success: true });
});

// ---- Image upload (admin) -------------------------------------------------

route('POST', '/api/admin/upload', async c => {
  await c.requireAdmin();
  const type = c.request.headers.get('Content-Type') || '';
  if (!/^image\/(webp|jpeg|png|avif|gif)$/.test(type)) throw new HttpError(415, 'Upload a WebP, JPEG, PNG, AVIF or GIF image.');
  const length = Number(c.request.headers.get('Content-Length') || 0);
  if (length > 8 * 1024 * 1024) throw new HttpError(413, 'Image must be under 8 MB.');
  const ext = type.split('/')[1].replace('jpeg', 'jpg');
  const base = str(c.url.searchParams.get('name'), 80).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'image';
  const key = `${base}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}.${ext}`;
  const publicBase = (c.env.R2_PUBLIC_URL || '').replace(/\/?$/, '/');

  if (c.env.IMAGES) {
    await c.env.IMAGES.put(key, c.request.body, { httpMetadata: { contentType: type, cacheControl: 'public, max-age=31536000, immutable' } });
    return c.json({ success: true, url: publicBase ? publicBase + key : key, key });
  }
  const uploaderSecret = c.env.UPLOADER_SECRET || c.env.UPLOAD_SECRET;
  if (c.env.UPLOADER_URL && uploaderSecret) {
    // Legacy path: forward to the separate mohor-uploader worker; its secret stays server-side.
    const target = new URL(c.env.UPLOADER_URL);
    target.searchParams.set('filename', key);
    const response = await fetch(target, {
      method: 'POST', body: c.request.body,
      headers: { 'Content-Type': type, Authorization: 'Bearer ' + uploaderSecret },
    });
    if (!response.ok) {
      const detail = response.status === 401
        ? 'Image uploader authentication is not configured correctly. Please contact the site administrator.'
        : `Uploader rejected the image (${response.status}).`;
      throw new HttpError(502, detail);
    }
    return c.json({ success: true, url: publicBase ? publicBase + encodeURIComponent(key) : key, key });
  }
  throw new HttpError(500, 'Image storage is not configured (bind an R2 bucket as IMAGES).');
});

// ---- Analytics relay ------------------------------------------------------

const BROWSER_EVENTS = new Set(['PageView', 'ViewContent', 'AddToCart', 'AddToWishlist', 'InitiateCheckout', 'Search', 'Contact', 'CompleteRegistration', 'Lead']);
route('POST', '/api/track', async c => {
  await c.rateLimit('track-event', 60, 60);
  const input = await c.body();
  if (!BROWSER_EVENTS.has(input.event)) throw new HttpError(400, 'Unsupported event.');
  c.background(sendMetaEvent(c.env, c, input.event, {
    eventId: str(input.eventId, 80), value: input.value !== undefined ? Math.max(0, num(input.value)) : undefined,
    contents: Array.isArray(input.contents) ? input.contents.slice(0, 20).map(i => ({ id: str(String(i.id), 80), quantity: Math.max(1, Math.floor(num(i.quantity, 1))) })) : undefined,
    sourceUrl: safeLink(input.url),
  }));
  return c.json({ success: true }, 202);
});
route('POST', '/capi', c => routes.find(r => r.method === 'POST' && r.path === '/api/track').handler(c));

// --------------------------------------------------------------------------
// Entry point
// --------------------------------------------------------------------------

export default {
  async fetch(request, env, ctx) {
    const c = createContext(request, env, ctx);
    const { url } = c;

    if ((url.pathname === '/verify-invoice' || url.pathname === '/verify-invoice/')
      && (request.method === 'GET' || request.method === 'HEAD')) {
      const pageUrl = new URL('/verify-invoice.html', url);
      const response = await env.ASSETS.fetch(new Request(pageUrl, { method: request.method }));
      const headers = new Headers(response.headers);
      headers.set('Cache-Control', 'no-store');
      headers.set('Referrer-Policy', 'no-referrer');
      headers.set('X-Robots-Tag', 'noindex, nofollow');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }

    if (url.pathname === '/sitemap.xml' && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        return await edgeCached(c, '/sitemap.xml', async () => {
          await ensureSchema(env);
          return new Response(await productSitemap(request, env), { status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8' } });
        }, headers => headers.set('Cache-Control', 'public, max-age=300'));
      } catch (error) {
        console.error('Sitemap generation failed', error?.stack || error);
        return new Response('Sitemap unavailable', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    }

    if (url.pathname === '/robots.txt' && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : robotsText(request, env), {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
      });
    }

    if (url.pathname === '/cdn-image' && (request.method === 'GET' || request.method === 'HEAD')) {
      return resizedImage(request, env);
    }

    if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        const response = await edgeCached(c, '/home', () => homeHtml(request, env), applyHtmlPolicy);
        if (response) return response;
      } catch (error) {
        console.error('Home rendering failed', error?.stack || error);
      }
    }

    if ((url.pathname === '/product' || url.pathname === '/product/') && !url.searchParams.has('id')) {
      return redirectResponse(`${publicOrigin(request, env)}/shop`);
    }
    if (url.pathname === '/product.html') {
      if (!url.searchParams.has('id')) return redirectResponse(`${publicOrigin(request, env)}/shop`);
      const product = await getActiveProduct(url.searchParams.get('id'), env);
      if (!product) {
        const notFound = await productNotFound(request, env);
        return request.method === 'HEAD'
          ? new Response(null, { status: notFound.status, headers: notFound.headers })
          : notFound;
      }
      return redirectResponse(`${publicOrigin(request, env)}/product?id=${encodeURIComponent(url.searchParams.get('id'))}`);
    }
    if (url.pathname === '/product/' && url.searchParams.has('id')) {
      const product = await getActiveProduct(url.searchParams.get('id'), env);
      if (!product) {
        const notFound = await productNotFound(request, env);
        return request.method === 'HEAD'
          ? new Response(null, { status: notFound.status, headers: notFound.headers })
          : notFound;
      }
      return redirectResponse(`${publicOrigin(request, env)}/product?id=${encodeURIComponent(url.searchParams.get('id'))}`);
    }
    if ((url.pathname === '/product' || url.pathname === '/product/') && url.searchParams.has('id')) {
      try {
        const id = url.searchParams.get('id') || '';
        const response = await edgeCached(c, `/product?id=${encodeURIComponent(id)}`, () => productHtml(request, env), applyHtmlPolicy);
        if (response) return response;
      } catch (error) {
        console.error('Product metadata generation failed', error?.stack || error);
        return new Response('Product temporarily unavailable', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
    }

    if ((url.pathname === '/shop' || url.pathname === '/shop/') && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        const categories = shopCategories(url);
        const response = await edgeCached(c, categories.length ? `/shop?cat=${encodeURIComponent(categories.join(','))}` : '/shop', () => shopHtml(request, env), applyHtmlPolicy);
        if (response) return response;
      } catch (error) {
        console.error('Shop rendering failed', error?.stack || error);
        return new Response('Shop temporarily unavailable', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
    }

    if (!url.pathname.startsWith('/api/') && url.pathname !== '/capi') {
      // Static assets normally never reach the worker; this is a safety net.
      const response = await env.ASSETS.fetch(request);
      const headers = new Headers(response.headers);
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
      if (/\.[a-f0-9]{8,}\.(?:css|js|webp|avif|woff2?)$/i.test(url.pathname)) {
        headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (url.pathname.startsWith('/assets/')) {
        headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      }
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: c.baseHeaders() });

    try {
      if (!env.JWT_SECRET || env.JWT_SECRET.length < 16) throw new HttpError(500, 'Server is not configured (JWT_SECRET).');
      // Blocks cross-site form posts against the cookie-less API as defence-in-depth.
      const origin = request.headers.get('Origin');
      if (request.method !== 'GET' && origin && origin !== url.origin && ![env.PUBLIC_ORIGIN, url.origin].filter(Boolean).includes(origin)) {
        throw new HttpError(403, 'Cross-origin request blocked.');
      }
      const path = url.pathname.replace(/\/+$/, '');
      // Public catalog reads are served from the edge cache; their handlers run
      // the schema check themselves only when they actually query D1.
      const edgeRead = (request.method === 'GET' || request.method === 'HEAD') && ['/api/products', '/api/settings', '/api/banners'].includes(path);
      if (!edgeRead) await ensureSchema(env);
      const match = routes.find(r => r.path === path && (r.method === request.method || (r.method === 'GET' && request.method === 'HEAD')));
      if (!match) {
        const known = routes.some(r => r.path === path);
        throw new HttpError(known ? 405 : 404, known ? 'Method not allowed.' : 'Not found.');
      }
      return await match.handler(c);
    } catch (error) {
      if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
      console.error('Unhandled API error', url.pathname, error?.stack || error);
      return c.json({ error: 'Something went wrong on our side. Please try again.' }, 500);
    }
  },
};
