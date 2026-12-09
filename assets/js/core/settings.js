// Store settings (delivery fees, sale, contact details, categories) with a
// stale-while-revalidate cache in localStorage: pages render instantly from the
// last known values and update when the network answers.

import { api } from './api.js';

const KEY = 'mohor:settings:v3';
const FRESH_MS = 60 * 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const listeners = new Set();

/** Contact details shown across the site. Admin → Settings → Contact overrides these. */
export const CONTACT = {
  whatsapp: '8801330113027',
  phone: '+8801330113027',
  phoneLabel: '+880 1330-113027',
  email: 'mohoorr@gmail.com',
  facebook: 'https://www.facebook.com/mohor0000',
  messenger: 'https://m.me/mohor0000',
  instagram: 'https://www.instagram.com/mohorclothings',
};

const read = () => {
  try {
    const cached = JSON.parse(localStorage.getItem(KEY) || 'null');
    return cached && cached.data && Date.now() - cached.time < MAX_AGE_MS ? cached : null;
  } catch { return null; }
};

let cache = read();
let current = cache?.data || {};
let pending = null;

const num = (value, fallback) => (Number.isFinite(Number(value)) && value !== '' && value !== null ? Number(value) : fallback);

function apply(settings) {
  current = settings && typeof settings === 'object' ? settings : {};
  const wa = String(current.whatsapp || '').replace(/\D/g, '');
  if (wa.length >= 11) CONTACT.whatsapp = wa.startsWith('0') ? `88${wa}` : wa;
  const phoneDigits = String(current.phone || '').replace(/\D/g, '');
  if (phoneDigits.length >= 11) {
    const local = phoneDigits.startsWith('880') ? phoneDigits.slice(2) : phoneDigits;
    CONTACT.phone = `+88${local}`;
    CONTACT.phoneLabel = /^01\d{9}$/.test(local) ? `+880 ${local.slice(1, 5)}-${local.slice(5)}` : `+88${local}`;
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(current.email || ''))) CONTACT.email = current.email;
}
apply(current);

/** Last known settings (synchronous; may be `{}` on a first visit). */
export const cachedSettings = () => current;

export function onSettingsUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn); }

function fetchSettings(fresh) {
  return api.get(fresh ? `/api/settings?fresh=${Date.now()}` : '/api/settings', { cache: fresh ? 'no-store' : 'default' }).then(settings => {
    const before = JSON.stringify(current);
    apply(settings);
    try { localStorage.setItem(KEY, JSON.stringify({ time: Date.now(), data: current })); } catch { /* quota */ }
    cache = { time: Date.now(), data: current };
    if (JSON.stringify(current) !== before) listeners.forEach(fn => { try { fn(current); } catch (error) { console.error(error); } });
    return current;
  });
}

/** Resolves with settings: instantly from cache when possible, refreshed in the background. */
export function loadSettings({ fresh = false } = {}) {
  if (fresh) return (pending = fetchSettings(true).catch(() => current));
  if (pending) return pending;
  if (cache) {
    if (Date.now() - cache.time > FRESH_MS) fetchSettings(false).catch(() => {});
    pending = Promise.resolve(current);
  } else {
    pending = fetchSettings(false).catch(() => { pending = null; return current; });
  }
  return pending;
}

/** Storewide sale currently running? Mirrors the server's rules. */
export function saleState(settings = current) {
  const percent = num(settings.discountPercent, 0);
  const active = Boolean(settings.saleActive) && percent > 0 && percent <= 90
    && (!settings.saleEndTime || Date.parse(settings.saleEndTime) > Date.now());
  return { active, percent: active ? percent : 0 };
}

/** Delivery fees from Admin → Settings (defaults ৳70 / ৳140). */
export function deliveryFees(settings = current) {
  return {
    inside: Math.max(0, num(settings.deliveryInside, 70)),
    outside: Math.max(0, num(settings.deliveryOutside, 140)),
    freeOver: Math.max(0, num(settings.freeDeliveryThreshold, 0)),
  };
}
