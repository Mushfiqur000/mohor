// Meta Pixel (browser) + same-origin server relay (/capi → Conversions API), sharing
// event ids so Meta de-duplicates them. Purchase is sent by the server only.
// v3: the ~100 KB pixel script loads after the page is interactive (events are
// queued until then), and non-standard events use trackCustom without the relay.

const PIXEL_ID = '920711640501746';
const STANDARD = new Set(['PageView', 'ViewContent', 'AddToCart', 'AddToWishlist', 'InitiateCheckout', 'Search', 'Contact', 'CompleteRegistration', 'Lead']);
let queued = false;
let scriptRequested = false;

function stub() {
  if (queued || navigator.doNotTrack === '1') return queued;
  queued = true;
  /* eslint-disable */
  const f = window;
  if (!f.fbq) {
    const n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
    if (!f._fbq) f._fbq = n;
    n.push = n; n.loaded = true; n.version = '2.0'; n.queue = [];
    window.fbq('init', PIXEL_ID);
  }
  /* eslint-enable */
  const load = () => {
    if (scriptRequested) return;
    scriptRequested = true;
    const s = document.createElement('script');
    s.async = true;
    s.src = 'https://connect.facebook.net/en_US/fbevents.js';
    document.head.append(s);
  };
  const later = () => ('requestIdleCallback' in window ? requestIdleCallback(load, { timeout: 4000 }) : setTimeout(load, 2500));
  if (document.readyState === 'complete') later(); else addEventListener('load', later, { once: true });
  ['pointerdown', 'keydown', 'scroll'].forEach(type => addEventListener(type, load, { once: true, passive: true }));
  return queued;
}

/**
 * @param {string} event
 * @param {{ value?: number, contents?: { id: string, quantity: number }[], search_string?: string, [key: string]: any }} [data]
 */
export function track(event, data = {}) {
  try {
    if (!stub()) return;
    const eventId = `${event}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const custom = { ...data };
    if (data.value !== undefined) custom.currency = 'BDT';
    if (data.contents) { custom.content_ids = data.contents.map(c => c.id); custom.content_type = 'product'; }
    if (!STANDARD.has(event)) { window.fbq?.('trackCustom', event, custom); return; }
    window.fbq?.('track', event, custom, { eventID: eventId });
    const body = JSON.stringify({ event, eventId, value: data.value, contents: data.contents, url: location.href });
    const sent = navigator.sendBeacon?.('/capi', new Blob([body], { type: 'application/json' }));
    if (!sent) fetch('/capi', { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'application/json' } }).catch(() => {});
  } catch { /* analytics must never break the page */ }
}
