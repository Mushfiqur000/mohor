// Product catalog: loading, pricing, stock and colour helpers shared by every
// page. The server is the source of truth for prices at checkout; these helpers
// only drive display.
// v3: the catalog is kept in localStorage (stale-while-revalidate). Pages render
// immediately from the last copy and `onCatalogUpdate` fires if it changed.

import { api } from './api.js';
import { localized, t } from './i18n.js';
import { loadSettings, saleState, cachedSettings } from './settings.js';

export { loadSettings } from './settings.js';

const KEY = 'mohor:catalog:v3';
const FRESH_MS = 60 * 1000;
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const listeners = new Set();
let catalogPromise = null;
let catalogText = '';
let refreshing = null;

/** @typedef {{ id: string, title: any, description?: any, category: string, price: number, originalPrice: number,
 *  images: string[], thumbnail?: string, sizes: string[], colors?: any, sizeQuantities?: Record<string, number>,
 *  variantStock?: Record<string, number>, quantity: number, displayOrder: number, featured?: boolean, createdAt?: string,
 *  details?: any, materials?: any, care?: any, sizeMeasurements?: any, measurementsGuide?: any }} Product */

function readCache() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    if (!cached || !Array.isArray(cached.products) || Date.now() - cached.time > MAX_AGE_MS) return null;
    catalogText = JSON.stringify(cached.products);
    return cached;
  } catch { return null; }
}

function fetchCatalog(fresh) {
  return api.get('/api/products', { cache: fresh ? 'no-store' : 'default' }).then(list => {
    const products = Array.isArray(list) ? list : [];
    const text = JSON.stringify(products);
    const changed = text !== catalogText;
    catalogText = text;
    try { localStorage.setItem(KEY, JSON.stringify({ time: Date.now(), products })); } catch { /* quota */ }
    try { sessionStorage.removeItem('mohor:catalog:v2'); } catch { /* ignore */ }
    return { products, changed };
  });
}

function revalidate() {
  if (refreshing) return refreshing;
  refreshing = fetchCatalog(false).then(({ products, changed }) => {
    catalogPromise = Promise.resolve(products);
    if (changed) listeners.forEach(fn => { try { fn(products); } catch (error) { console.error(error); } });
  }).catch(() => {}).finally(() => { refreshing = null; });
  return refreshing;
}

/** @returns {Promise<Product[]>} */
export function loadProducts({ fresh = false } = {}) {
  if (catalogPromise && !fresh) return catalogPromise;
  if (!fresh) {
    const cached = readCache();
    if (cached) {
      catalogPromise = Promise.resolve(cached.products);
      if (Date.now() - cached.time > FRESH_MS) revalidate();
      return catalogPromise;
    }
  }
  catalogPromise = fetchCatalog(fresh).then(({ products, changed }) => {
    if (fresh && changed) listeners.forEach(fn => { try { fn(products); } catch (error) { console.error(error); } });
    return products;
  }).catch(error => { catalogPromise = null; throw error; });
  return catalogPromise;
}

/** Called with the new list whenever a background refresh finds changes. */
export function onCatalogUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export async function getProduct(id) {
  const list = await loadProducts().catch(() => []);
  return list.find(p => p.id === String(id)) || api.get(`/api/products?id=${encodeURIComponent(id)}`);
}

// ---- Pricing --------------------------------------------------------------

/** @param {Product} p */
export function pricing(p) {
  const sale = saleState();
  let price = Number(p.price) || 0;
  let original = Number(p.originalPrice) > price ? Number(p.originalPrice) : 0;
  if (!original && sale.active) { original = price; price = Math.round(price * (1 - sale.percent / 100)); }
  const percent = original ? Math.round((1 - price / original) * 100) : 0;
  return { price, original, percent, onSale: percent > 0, savings: original ? original - price : 0 };
}

// ---- Colours & stock ------------------------------------------------------

/** @returns {{ key: string, label: string, hex: string }[]} */
export function colorsOf(p) {
  const en = Array.isArray(p.colors) ? p.colors : (p.colors?.en || []);
  const bn = Array.isArray(p.colors) ? [] : (p.colors?.bn || []);
  return en.map((c, i) => {
    const key = typeof c === 'string' ? c : (c?.name?.en || c?.name || '');
    const label = typeof c === 'string' ? (localized({ en: c, bn: typeof bn[i] === 'string' ? bn[i] : c })) : localized(c?.name) || key;
    return { key, label, hex: typeof c === 'object' && /^#[0-9a-f]{3,8}$/i.test(c?.hex || '') ? c.hex : guessHex(key) };
  }).filter(c => c.key);
}

const NAMED = { maroon: '#6b1e2e', olive: '#6b6b2e', navy: '#1f2a44', black: '#1a1a1a', white: '#f6f3ee', red: '#b3261e',
  pink: '#e8a6b8', 'blush pink': '#e9b8c0', blue: '#2f5d8a', green: '#2f6b4f', yellow: '#e2b33c', mustard: '#c99a2e',
  purple: '#5b3a78', orange: '#d9772b', grey: '#8a8a8a', gray: '#8a8a8a', beige: '#d9c7a7', cream: '#efe5d2', brown: '#6d4c35',
  teal: '#2b7a78', magenta: '#a3246b', gold: '#b08d57', peach: '#f0b89a', lavender: '#b8a6d9', mint: '#a8d5ba', sky: '#8ec5e8' };
const guessHex = name => NAMED[String(name).toLowerCase()] || NAMED[String(name).toLowerCase().split(' ').pop()] || '#c8bfb3';

export function stockFor(p, size, color) {
  const sizeKey = String(size || 'Standard');
  const v = p.variantStock;
  if (v && color) {
    if (v[`${color}::${sizeKey}`] !== undefined) return Math.max(0, Number(v[`${color}::${sizeKey}`]) || 0);
    if (v[color]?.[sizeKey] !== undefined) return Math.max(0, Number(v[color][sizeKey]) || 0);
  }
  if (p.sizeQuantities?.[sizeKey] !== undefined) return Math.max(0, Number(p.sizeQuantities[sizeKey]) || 0);
  return Math.max(0, Number(p.quantity) || 0);
}

export function inStock(p) {
  const sizes = p.sizes?.length ? p.sizes : ['Standard'];
  const colors = colorsOf(p);
  const keys = colors.length ? colors.map(c => c.key) : [''];
  return keys.some(color => sizes.some(size => stockFor(p, size, color) > 0));
}

export const totalStock = p => {
  const sizes = p.sizes?.length ? p.sizes : ['Standard'];
  const colors = colorsOf(p);
  const keys = colors.length ? colors.map(c => c.key) : [''];
  if (p.variantStock && Object.keys(p.variantStock).length) return keys.reduce((s, c) => s + sizes.reduce((x, z) => x + stockFor(p, z, c), 0), 0);
  return sizes.reduce((s, z) => s + stockFor(p, z, ''), 0);
};

// ---- Display helpers ------------------------------------------------------

export const titleOf = p => localized(p?.title) || 'Untitled';
/** Every image of a product, primary photo first, without duplicates. */
export const imagesOf = p => {
  const images = Array.isArray(p?.images) ? p.images.filter(Boolean) : [];
  const primary = p?.thumbnail || images[0] || '';
  return primary ? [primary, ...images.filter(src => src !== primary)] : [];
};
export const imageOf = (p, index = 0) => imagesOf(p)[index] || imagesOf(p)[0] || '/assets/image-placeholder.svg';

const IMAGE_HOSTS = ['images.mohorclothing.com', 'images.mohor.me'];
/** Resized, re-encoded (WebP/AVIF) copy served by the Worker's /cdn-image route. */
export const cardImage = (source, width = 640) => {
  if (!source) return '/assets/image-placeholder.svg';
  try {
    const image = new URL(source);
    if (!IMAGE_HOSTS.includes(image.hostname.toLowerCase())) return source;
    const key = decodeURIComponent(image.pathname.replace(/^\/+/, ''));
    if (!key || key.split('/').includes('..')) return source;
    return `/cdn-image?${new URLSearchParams({ key, w: String(width) })}`;
  } catch {
    return source;
  }
};
export const cardImageSrcset = (source, widths = [320, 640, 960]) => {
  const small = cardImage(source, widths[0]);
  if (!small.startsWith('/cdn-image?')) return '';
  return widths.map(width => `${cardImage(source, width)} ${width}w`).join(', ');
};
/** Shared responsive image presets (kept identical to the Worker's server render). */
export const IMG = {
  card: { widths: [320, 640, 960], sizes: '(min-width: 1100px) 25vw, (min-width: 640px) 33vw, 50vw' },
  pdp: { widths: [640, 960, 1280], sizes: '(min-width: 900px) 55vw, 100vw' },
  thumb: { widths: [320], sizes: '80px' },
};
/** `src` + `srcset` + `sizes` for a preset. */
export const imgAttrs = (source, preset = IMG.card) => {
  const src = cardImage(source, preset.widths[0]);
  const srcset = cardImageSrcset(source, preset.widths);
  return { src, srcset, sizes: srcset ? preset.sizes : '' };
};
export const thumbImage = source => cardImage(source, 320);
export const productUrl = p => `/product?id=${encodeURIComponent(p.id)}`;

const BUILTIN_CATEGORIES = [
  { key: 'three-piece', order: 1, priority: 0, label: () => t('catThreePiece'), hint: () => t('catHintThreePiece') },
  { key: 'kurti', order: 3, priority: 0, label: () => t('catKurti'), hint: () => t('catHintKurti') },
  { key: 'khadi', order: 4, priority: 0, label: () => t('catKhadi'), hint: () => t('catHintKhadi') },
  { key: 'saree', order: 5, priority: 0, label: () => t('catSaree'), hint: () => t('catHintSaree') },
];
export const CATEGORIES = [...BUILTIN_CATEGORIES];

function buildCategories(settings) {
  const custom = Array.isArray(settings?.categories) ? settings.categories
    .filter(c => c && c.active !== false && typeof c.key === 'string' && typeof c.name?.en === 'string' && c.name.en.trim())
    .sort((a, b) => Number(a.displayOrder || 0) - Number(b.displayOrder || 0))
    .map(c => ({ key: c.key, order: Number(c.displayOrder) > 0 ? Number(c.displayOrder) : 999, priority: 1, imageUrl: c.imageUrl || '', label: () => localized(c.name) || c.key, hint: () => localized(c.hint) || '' })) : [];
  const configured = new Map(custom.map(category => [category.key, category]));
  const builtins = BUILTIN_CATEGORIES.map(category => configured.get(category.key)
    ? { ...category, ...configured.get(category.key) }
    : category);
  const seen = new Set(BUILTIN_CATEGORIES.map(c => c.key));
  CATEGORIES.splice(0, CATEGORIES.length, ...[...builtins, ...custom.filter(c => !seen.has(c.key))]
    .sort((a, b) => a.order - b.order || a.priority - b.priority));
  return CATEGORIES;
}
// Categories from the last visit are available synchronously.
buildCategories(cachedSettings());

export async function loadCategories({ fresh = false } = {}) {
  return buildCategories(await loadSettings({ fresh }));
}
/** Rebuilds CATEGORIES from settings that are already loaded (e.g. after an update). */
export const refreshCategories = settings => buildCategories(settings || cachedSettings());
export const categoryLabel = key => CATEGORIES.find(c => c.key === key)?.label() || (key ? key.replace(/-/g, ' ') : t('catOther'));

/** Case-insensitive search across both languages. */
export function matches(p, query) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [p.title?.en, p.title?.bn, p.title, p.category, categoryLabel(p.category), ...(p.seoKeywords || []),
    ...colorsOf(p).map(c => c.key)].filter(x => typeof x === 'string').join(' ').toLowerCase();
  return q.split(/\s+/).every(word => hay.includes(word));
}
