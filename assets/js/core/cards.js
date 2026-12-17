// Product card + quick-add sheet, shared by home, shop, wishlist and related.
// v3: a card ships with its first photo only; extra photos are created on demand
// (hover on desktop, swipe / autoplay on touch), so a grid no longer downloads
// every photo of every product up front. The Worker renders identical markup.

import { html, safeUrl, on } from './dom.js';
import { t } from './i18n.js';
import { money } from './format.js';
import { pricing, inStock, titleOf, imagesOf, imgAttrs, thumbImage, IMG, productUrl, colorsOf, stockFor, categoryLabel, totalStock, getProduct } from './catalog.js';
import * as wish from './wishlist.js';
import * as bag from './cart.js';
import { icon, sheet, toast } from './ui.js';
import { track } from './analytics.js';
import { prefersReducedMotion } from './dom.js';

const PLACEHOLDER = '/assets/image-placeholder.svg';

/** @param {any} p @param {{ eager?: boolean, coverImage?: string }} [opts] */
export function productCard(p, { eager = false, coverImage = '' } = {}) {
  const { price, original, percent } = pricing(p);
  const available = inStock(p);
  const stock = totalStock(p);
  const saved = wish.has(p.id);
  const gallery = imagesOf(p);
  const slides = coverImage
    ? [coverImage, ...gallery.filter(image => image !== coverImage).slice(0, 5)]
    : gallery.slice(0, 6);
  if (!slides.length) slides.push(PLACEHOLDER);
  const first = imgAttrs(slides[0], IMG.card);
  const colors = colorsOf(p).slice(0, 5);
  const title = titleOf(p);
  return html`
    <article class="card${available ? '' : ' is-soldout'}" data-id="${p.id}">
      <div class="card-media" data-card-slider${slides.length > 1 ? html` data-images="${JSON.stringify(slides.slice(1))}"` : ''}>
        <a class="card-media-link" href="${productUrl(p)}" aria-label="${title}">
          <div class="card-slides"><img class="card-slide is-active" data-slide="0" src="${safeUrl(first.src, PLACEHOLDER)}"${first.srcset ? html` srcset="${first.srcset}" sizes="${first.sizes}"` : ''} alt="${title}" loading="${eager ? 'eager' : 'lazy'}" decoding="async" width="600" height="800"></div>
        </a>
        ${slides.length > 1 ? html`<div class="card-slider-dots" aria-label="${title} images">
          ${slides.map((_, i) => html`<button type="button" class="card-slider-dot${i === 0 ? ' is-active' : ''}" data-slider-dot="${i}" aria-label="${t('pdpImage', { n: i + 1, m: slides.length })}" aria-current="${i === 0}"></button>`)}
        </div>` : ''}
        <span class="card-badges">
          ${!available ? html`<span class="badge badge-ink">${t('soldOut')}</span>`
            : percent ? html`<span class="badge badge-sale">−${percent}%</span>` : ''}
          ${available && stock > 0 && stock <= 3 ? html`<span class="badge badge-soft">${t('onlyLeft', { n: stock })}</span>` : ''}
        </span>
      </div>
      <button class="card-wish${saved ? ' is-on' : ''}" type="button" data-wish="${p.id}" aria-pressed="${saved}" aria-label="${t('navWishlist')}">${icon('heart', 20)}</button>
      <div class="card-info">
        <p class="card-cat">${categoryLabel(p.category)}</p>
        <h3 class="card-title"><a href="${productUrl(p)}">${title}</a></h3>
        <div class="card-row">
          <p class="price"><span class="price-now">${money(price)}</span>${original ? html` <s class="price-was">${money(original)}</s>` : ''}</p>
          ${colors.length > 1 ? html`<span class="card-swatches" aria-hidden="true">${colors.map(c => html`<i style="--sw:${/^#[0-9a-f]{3,8}$/i.test(c.hex) ? c.hex : '#ccc'}"></i>`)}</span>` : ''}
        </div>
      </div>
      ${available ? html`<button class="card-add" type="button" data-quick="${p.id}" aria-label="${t('addToBag')}">${icon('plus', 18)}</button>` : ''}
    </article>`;
}

const canHover = () => matchMedia('(hover: hover) and (pointer: fine)').matches;
const lightData = () => {
  const c = navigator.connection;
  return Boolean(c && (c.saveData || /(^|-)2g$/.test(c.effectiveType || '')));
};

/** Wires wishlist, quick-add and photo sliders inside a grid. `getProducts` returns the current list. */
export function bindCards(root, getProducts) {
  if (!root) return;
  const sliders = new WeakMap();
  const autoplay = !prefersReducedMotion() && !lightData() && !canHover();

  const setupSlider = (media, cardIndex = 0) => {
    if (sliders.has(media)) return;
    let extra = [];
    try { extra = JSON.parse(media.dataset.images || '[]'); } catch { extra = []; }
    const trackEl = media.querySelector('.card-slides');
    const first = trackEl?.querySelector('[data-slide="0"]');
    if (!trackEl || !first || !extra.length) { sliders.set(media, null); return; }
    const dots = [...media.querySelectorAll('[data-slider-dot]')];
    const total = extra.length + 1;
    let index = 0;
    let wanted = 0;
    let startTimer = 0;
    let slideTimer = 0;
    let visible = true;

    const slide = i => {
      if (i === 0) return first;
      let img = trackEl.querySelector(`[data-slide="${i}"]`);
      if (!img) {
        const attrs = imgAttrs(extra[i - 1], IMG.card);
        img = document.createElement('img');
        img.className = 'card-slide';
        img.dataset.slide = String(i);
        img.alt = '';
        img.decoding = 'async';
        img.width = 600; img.height = 800;
        if (attrs.srcset) { img.srcset = attrs.srcset; img.sizes = attrs.sizes; }
        img.src = safeUrl(attrs.src, PLACEHOLDER);
        trackEl.append(img);
      }
      return img;
    };
    const show = next => {
      const i = (next + total) % total;
      wanted = i;
      const img = slide(i);
      const apply = () => {
        if (wanted !== i) return;
        index = i;
        trackEl.querySelectorAll('.card-slide').forEach(s => s.classList.toggle('is-active', s === img));
        dots.forEach((dot, k) => { dot.classList.toggle('is-active', k === i); dot.setAttribute('aria-current', String(k === i)); });
      };
      if (img.complete && img.naturalWidth) apply(); else img.addEventListener('load', apply, { once: true });
    };
    const stop = () => { clearTimeout(startTimer); clearInterval(slideTimer); startTimer = 0; slideTimer = 0; };
    const start = () => {
      stop();
      if (!autoplay || !visible || document.hidden) return;
      // Stagger cards so a grid does not animate as one block.
      startTimer = setTimeout(() => {
        if (!visible || document.hidden) return;
        show(index + 1);
        slideTimer = setInterval(() => show(index + 1), 5000);
      }, 5000 + ((cardIndex % 4) * 1500));
    };
    media.addEventListener('pointerenter', e => { if (e.pointerType === 'mouse') { stop(); show(1); } });
    media.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') show(0); });
    let startX = null;
    trackEl.addEventListener('touchstart', e => { startX = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
    trackEl.addEventListener('touchend', e => {
      if (startX === null) return;
      const delta = e.changedTouches[0].clientX - startX;
      startX = null;
      if (Math.abs(delta) > 40) { show(index + (delta < 0 ? 1 : -1)); start(); }
    }, { passive: true });
    dots.forEach(dot => dot.addEventListener('click', e => {
      e.preventDefault(); e.stopPropagation();
      show(Number(dot.dataset.sliderDot)); start();
    }));
    sliders.set(media, { stop, start, setVisible(value) { visible = value; value ? start() : stop(); } });
    start();
  };

  const visibility = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
    entries.forEach(entry => sliders.get(entry.target)?.setVisible(entry.isIntersecting));
  }, { threshold: 0.15 }) : null;
  const scan = () => root.querySelectorAll('[data-card-slider]').forEach((media, i) => {
    if (sliders.has(media)) return;
    setupSlider(media, i);
    if (sliders.get(media)) visibility?.observe(media);
  });
  new MutationObserver(scan).observe(root, { childList: true, subtree: true });
  scan();
  document.addEventListener('visibilitychange', () => {
    root.querySelectorAll('[data-card-slider]').forEach(media => {
      const slider = sliders.get(media);
      if (document.hidden) slider?.stop(); else slider?.start();
    });
  });

  on(root, 'click', '[data-wish]', (e, btn) => {
    e.preventDefault();
    const now = wish.toggle(btn.dataset.wish);
    btn.classList.toggle('is-on', now);
    btn.setAttribute('aria-pressed', String(now));
    toast(now ? t('wishlistAdded') : t('wishlistRemoved'), { type: 'success', action: now ? { label: t('navWishlist'), href: '/wishlist' } : undefined });
    if (now) track('AddToWishlist', { contents: [{ id: btn.dataset.wish, quantity: 1 }] });
  });
  on(root, 'click', '[data-quick]', async (e, btn) => {
    e.preventDefault();
    let product = getProducts().find(p => p.id === btn.dataset.quick);
    if (!product) {
      // Server-rendered cards can be tapped before the catalog has loaded.
      try { product = await getProduct(btn.dataset.quick); } catch { toast(t('errorGeneric'), { type: 'error' }); return; }
    }
    if (product) openQuickAdd(product);
  });
}

/** Size/colour picker in a bottom sheet. */
export function openQuickAdd(p) {
  const colors = colorsOf(p);
  const sizes = p.sizes?.length ? p.sizes : ['Standard'];
  const state = { color: colors.length === 1 ? colors[0].key : (colors.find(c => sizes.some(s => stockFor(p, s, c.key) > 0))?.key || ''), size: '' };
  if (sizes.length === 1 && stockFor(p, sizes[0], state.color) > 0) state.size = sizes[0];
  const { price, original } = pricing(p);

  const s = sheet({ id: 'quick-add', side: 'bottom', title: t('addToBag') });
  const render = () => {
    s.setBody(html`
      <div class="qa-head">
        <img src="${safeUrl(thumbImage(imagesOf(p)[0]), PLACEHOLDER)}" alt="" width="72" height="96">
        <div><p class="qa-title">${titleOf(p)}</p>
          <p class="price"><span class="price-now">${money(price)}</span>${original ? html` <s class="price-was">${money(original)}</s>` : ''}</p>
          <a class="link" href="${productUrl(p)}">${t('viewDetails')}</a></div>
      </div>
      ${colors.length ? html`<fieldset class="opt"><legend>${t('color')}: <b>${colors.find(c => c.key === state.color)?.label || '—'}</b></legend>
        <div class="swatches">${colors.map(c => html`<button type="button" class="swatch${c.key === state.color ? ' is-on' : ''}" data-color="${c.key}" style="--sw:${c.hex}" aria-label="${c.label}" aria-pressed="${c.key === state.color}"></button>`)}</div></fieldset>` : ''}
      <fieldset class="opt"><legend>${t('size')}</legend>
        <div class="sizes">${sizes.map(size => {
          const n = stockFor(p, size, state.color);
          return html`<button type="button" class="size${size === state.size ? ' is-on' : ''}" data-size="${size}" ${n ? '' : 'disabled'} aria-pressed="${size === state.size}">${size}${n && n <= 3 ? html`<small>${t('onlyLeft', { n })}</small>` : ''}</button>`;
        })}</div></fieldset>`);
    s.setFooter(html`<button class="btn btn-primary btn-block" type="button" data-qa-add ${state.size ? '' : 'disabled'}>${state.size ? t('addToBag') : t('chooseSize')}</button>`);
  };
  render();
  s.el.onclick = async e => {
    const color = e.target.closest('[data-color]');
    const size = e.target.closest('[data-size]');
    if (color) { state.color = color.dataset.color; if (state.size && !stockFor(p, state.size, state.color)) state.size = ''; render(); }
    if (size) { state.size = size.dataset.size; render(); }
    const addBtn = e.target.closest('[data-qa-add]');
    if (addBtn && !addBtn.disabled) {
      addBtn.disabled = true;
      const result = await bag.add({ id: p.id, size: state.size, color: state.color, qty: 1, product: p });
      if (!result.ok) { addBtn.disabled = false; toast(result.reason === 'stock' ? t('onlyLeft', { n: result.available || 0 }) : t('errorGeneric'), { type: 'error' }); return; }
      s.close();
      track('AddToCart', { value: price, contents: [{ id: p.id, quantity: 1 }] });
      toast(t('added'), { type: 'success', action: { label: t('viewBag'), href: '/cart' } });
    }
  };
  s.open();
}

export function renderGrid(el, products, opts = {}) {
  if (!el) return;
  el.innerHTML = products.map((p, i) => String(productCard(p, {
    eager: i < (opts.eagerCount ?? 2),
    coverImage: opts.coverImageFor?.(p) || '',
  }))).join('');
}
