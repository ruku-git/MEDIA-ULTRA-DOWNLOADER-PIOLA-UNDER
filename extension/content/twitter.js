/*
 * Zen Media Downloader — X / Twitter module (isolated content-script world).
 *
 * Adds a native-looking "Download" button to the action bar of every post that has media,
 * right before the Bookmark button, with X's own hover halo, tooltip and toast look.
 *
 * Two DOM generations are supported:
 *   "xds"     — current x-web app (Tailwind + Base UI, <html data-theme>, [data-engagement-action]).
 *   "classic" — legacy react-native-web app (article[data-testid="tweet"], [data-testid="bookmark"]).
 *
 * Media sources, in order: GraphQL responses captured by hook.js (cached per tweet id),
 * the public syndication endpoint (through the background script), and finally the DOM.
 */
(() => {
  'use strict';
  const Z = globalThis.ZMD;
  if (!Z || globalThis.__zmdTwitterLoaded) return;
  globalThis.__zmdTwitterLoaded = true;

  Z.setTheme('x');

  /* ============================================================ constants */
  // x-web "share-ios" tray with the arrow mirrored to point down (matches X's current icon set).
  const ICON_XDS = [
    'M5 16c0 .72 0 1.2.03 1.56s.08.52.13.62q.23.43.66.66c.1.05.26.1.62.13.37.03.84.03 1.56.03h8c.72 0 1.2 0 1.56-.03s.52-.08.62-.13q.43-.23.66-.66c.05-.1.1-.26.13-.62.03-.37.03-.84.03-1.56v-2h2v2q.01 1.02-.04 1.72a4 4 0 0 1-.34 1.37 3.5 3.5 0 0 1-1.53 1.53c-.43.22-.89.3-1.37.34q-.7.05-1.72.04H8q-1.03.01-1.72-.04a4 4 0 0 1-1.37-.34 3.5 3.5 0 0 1-1.53-1.53 4 4 0 0 1-.34-1.37Q2.99 17.02 3 16v-2h2z',
    'M17.7 10.3l-1.4-1.42-3.3 3.3V2.34h-2v9.84l-3.3-3.3-1.4 1.42 5.7 5.7z',
  ];
  // Legacy share icon mirrored (classic UI).
  const ICON_CLASSIC = [
    'M12 16.41l-5.7-5.7 1.41-1.42L11 12.59V3h2v9.59l3.29-3.3 1.42 1.42-5.71 5.7zM21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z',
  ];
  const SPINNER = [
    { tag: 'circle', cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.25, opacity: 0.25 },
    {
      tag: 'circle',
      cx: 12,
      cy: 12,
      r: 9,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 2.25,
      'stroke-linecap': 'round',
      'stroke-dasharray': '14.14 42.41',
    },
  ];

  const ANCHOR_SEL = [
    '[data-engagement-action="bookmark"]',
    '[data-engagement-action="unbookmark"]',
    '[data-engagement-action="removeBookmark"]',
    '[data-testid="bookmark"]',
    '[data-testid="removeBookmark"]',
  ].join(',');
  const SHARE_SEL = '[data-engagement-action="share"]';
  const BTN_SEL = 'button,[role="button"]';
  const MEDIA_SEL = [
    'video',
    'img[src*="pbs.twimg.com/media/"]',
    'img[src*="pbs.twimg.com/ext_tw_video_thumb/"]',
    'img[src*="pbs.twimg.com/amplify_video_thumb/"]',
    'img[src*="pbs.twimg.com/tweet_video_thumb/"]',
    'a[href*="/photo/"]',
    'a[href*="/video/"]',
    '[data-testid="tweetPhoto"]',
    '[data-testid="videoPlayer"]',
    '[data-testid="videoComponent"]',
  ].join(',');
  const STRIP_ATTRS = [
    'id',
    'data-testid',
    'data-engagement-action',
    'aria-pressed',
    'aria-label',
    'aria-labelledby',
    'aria-describedby',
    'aria-haspopup',
    'aria-expanded',
    'aria-controls',
    'data-base-ui-tooltip-trigger',
    'data-base-ui-click-trigger',
    'data-popup-open',
    'data-slot',
    'data-state',
    'data-input-modality',
    'title',
    'href',
    'tabindex',
  ];
  const STATUS_RE = /^(?:https?:\/\/[^/]+)?\/([^/?#]+)(?:\/web)?\/status(?:es)?\/(\d{1,25})/;
  const CACHE_MAX = 4000;
  const HYDRATION_GRACE = 5000;

  /* ========================================================== media cache */
  /** tweetId -> {user, media: [{url, ext}], quotedId, retweetId} */
  const cache = new Map();

  function remember(id, data) {
    if (!id) return 0;
    const prev = cache.get(id);
    const entry = {
      user: data.user || (prev && prev.user) || null,
      media: data.media && data.media.length ? data.media : (prev && prev.media) || [],
      quotedId: data.quotedId || (prev && prev.quotedId) || null,
      retweetId: data.retweetId || (prev && prev.retweetId) || null,
    };
    if (!entry.media.length && !entry.quotedId && !entry.retweetId) return 0;
    if (prev) cache.delete(id); // refresh LRU position
    cache.set(id, entry);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return entry.media.length ? 1 : 0;
  }

  /** Media for a tweet id, following retweet / quote links when the tweet itself has none. */
  function lookup(id, depth = 0) {
    const e = id && cache.get(id);
    if (!e || depth > 3) return null;
    if (e.media.length) return { id, user: e.user, media: e.media };
    return (e.retweetId && lookup(e.retweetId, depth + 1)) || (e.quotedId && lookup(e.quotedId, depth + 1)) || null;
  }

  function photoOrig(src) {
    if (!src) return null;
    try {
      const u = new URL(src, location.href);
      if (!/(^|\.)twimg\.com$/.test(u.hostname)) return null;
      let fmt = u.searchParams.get('format');
      let path = u.pathname;
      const m = /^(.*?)\.([a-z0-9]{2,5})$/i.exec(path);
      if (m) {
        path = m[1];
        fmt = fmt || m[2];
      }
      fmt = String(fmt || 'jpg').toLowerCase();
      if (fmt === 'jpeg') fmt = 'jpg';
      if (fmt === 'webp' && !m) fmt = 'jpg'; // DOM thumbnails may be re-encoded; the original is jpg/png
      return { url: `${u.origin}${path}?format=${fmt}&name=orig`, ext: fmt };
    } catch (_) {
      return null;
    }
  }

  function pixelsFromUrl(url) {
    const m = /\/(\d{2,5})x(\d{2,5})\//.exec(url);
    return m ? Number(m[1]) * Number(m[2]) : 0;
  }

  function bestVariant(variants) {
    let best = null;
    let bestRate = -1;
    for (const v of Array.isArray(variants) ? variants : []) {
      const url = v && (v.url || v.src);
      const type = (v && (v.content_type || v.type)) || '';
      if (!url || (!/mp4/i.test(type) && !/\.mp4(\?|$)/i.test(url))) continue;
      const rate = Number(v.bitrate ?? v.bit_rate ?? 0) || pixelsFromUrl(url);
      if (rate > bestRate) {
        best = url;
        bestRate = rate;
      }
    }
    return best;
  }

  function mediaFromEntities(list) {
    const out = [];
    for (const m of Array.isArray(list) ? list : []) {
      if (!m || typeof m !== 'object') continue;
      if (m.type === 'video' || m.type === 'animated_gif') {
        const url = bestVariant(m.video_info && m.video_info.variants);
        if (url) out.push({ url, ext: 'mp4' });
      } else if (m.type === 'photo' || (!m.type && m.media_url_https)) {
        const p = photoOrig(m.media_url_https || m.media_url);
        if (p) out.push(p);
      }
    }
    return out;
  }

  /* ----------------------------------------------------- GraphQL ingest */
  const isId = (v) => typeof v === 'string' && /^\d{1,25}$/.test(v);

  function isTweetNode(n) {
    if (!isId(n.rest_id)) return false;
    if (n.__typename && /user|list|community|space|broadcast|card/i.test(n.__typename)) return false;
    if (n.core && typeof n.core.screen_name === 'string') return false; // new-schema User
    if (n.legacy && typeof n.legacy.screen_name === 'string') return false; // classic User
    return !!(n.legacy || n.media_entities2 || n.details || n.edit_control);
  }

  function pickMediaList(t) {
    const L = t.legacy || {};
    const candidates = [
      L.extended_entities && L.extended_entities.media,
      t.extended_entities && t.extended_entities.media,
      t.media_entities2,
      t.media_entities,
      t.mediaDetails,
      L.entities && L.entities.media,
    ];
    for (const c of candidates) {
      if (Array.isArray(c) && c.some((m) => m && m.type && (m.media_url_https || m.video_info))) return c;
    }
    return [];
  }

  function screenNameOf(t) {
    const ur = t.core && (t.core.user_results || t.core.user_result || t.core.user);
    const u = ur && (ur.result || ur);
    const sn = u && ((u.core && u.core.screen_name) || (u.legacy && u.legacy.screen_name) || u.screen_name);
    return sn || (t.user && t.user.screen_name) || null;
  }

  /** First tweet id found down a result/tweet wrapper chain. */
  function innerTweetId(v) {
    let cur = v;
    for (let i = 0; i < 5 && cur && typeof cur === 'object'; i++) {
      if (isId(cur.rest_id)) return cur.rest_id;
      cur = cur.result || cur.tweet || null;
    }
    return null;
  }

  function refIds(t) {
    let quoted = null;
    let retweet = null;
    const scanObj = (o) => {
      if (!o || typeof o !== 'object') return;
      for (const k of Object.keys(o)) {
        const v = o[k];
        if (/quoted_(status|post|tweet)_id/i.test(k) && isId(v)) quoted = quoted || v;
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        const isQ = /quot/i.test(k);
        const isR = !isQ && /retweeted_(status|post|tweet)|reposted_(status|post|tweet)/i.test(k);
        if (!isQ && !isR) continue;
        const id = innerTweetId(v);
        if (!id || id === t.rest_id) continue;
        if (isQ) quoted = quoted || id;
        else retweet = retweet || id;
      }
    };
    scanObj(t);
    scanObj(t.legacy);
    return { quoted, retweet };
  }

  function ingestGraphQL(json) {
    let added = 0;
    Z.walk(json, (node) => {
      if (!Array.isArray(node) && isTweetNode(node)) {
        const { quoted, retweet } = refIds(node);
        added += remember(node.rest_id, {
          user: screenNameOf(node),
          media: mediaFromEntities(pickMediaList(node)),
          quotedId: quoted,
          retweetId: retweet,
        });
      }
      return true;
    });
    return added;
  }

  /* --------------------------------------------------- syndication API */
  const syndToken = (id) => ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');

  function ingestSyndication(j, depth = 0) {
    if (!j || typeof j !== 'object' || depth > 2) return;
    const id = isId(j.id_str) ? j.id_str : null;
    const q = j.quoted_tweet && typeof j.quoted_tweet === 'object' ? j.quoted_tweet : null;
    if (id) {
      remember(id, {
        user: j.user && j.user.screen_name,
        media: mediaFromEntities(j.mediaDetails),
        quotedId: q && isId(q.id_str) ? q.id_str : null,
      });
    }
    if (q) ingestSyndication(q, depth + 1);
  }

  const withTimeout = (p, ms) =>
    Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

  const syndTried = new Set();

  async function fromSyndication(id) {
    if (!isId(id)) return null;
    if (!syndTried.has(id)) {
      syndTried.add(id);
      if (syndTried.size > 2000) syndTried.delete(syndTried.values().next().value);
      try {
        const url = `https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${syndToken(id)}`;
        ingestSyndication(await withTimeout(Z.bgFetch(url, {}, 'json'), 15000));
      } catch (e) {
        syndTried.delete(id); // allow a retry on the next click
        Z.log('twitter: syndication failed', id, e);
      }
    }
    return lookup(id);
  }

  /* ================================================================ DOM */
  function parseStatus(href) {
    const m = href && STATUS_RE.exec(href);
    if (!m) return null;
    let user = m[1];
    try {
      user = decodeURIComponent(user);
    } catch (_) {
      /* keep raw */
    }
    return { user: user && user !== 'i' ? user : null, id: m[2] };
  }

  /** Is `el` inside a quoted-post card (a nested div[role=link]) of `article`? */
  function inQuote(el, article) {
    const card = el.closest('div[role="link"]');
    return !!card && card !== article && article.contains(card);
  }

  function isOwn(el, article) {
    return el.closest('article') === article && !inQuote(el, article);
  }

  /** {user, id} of the post an action bar belongs to. */
  function mainStatus(article) {
    const host = article.closest('[data-href]');
    let s = host && parseStatus(host.getAttribute('data-href'));
    if (s) return s;
    const time = article.querySelector('a[href*="/status/"] time');
    if (time) {
      s = parseStatus(time.closest('a').getAttribute('href'));
      if (s) return s;
    }
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      if (!isOwn(a, article)) continue;
      s = parseStatus(a.getAttribute('href'));
      if (s) return s;
    }
    return parseStatus(location.pathname);
  }

  function keyOf(article) {
    const host = article.closest('[data-href]');
    if (host) return host.getAttribute('data-href');
    const time = article.querySelector('a[href*="/status/"] time');
    return time ? time.closest('a').getAttribute('href') : location.pathname;
  }

  /** Other post ids referenced inside the article (quoted posts), in DOM order. */
  function otherStatuses(article, mainId) {
    const out = [];
    for (const el of article.querySelectorAll('a[href*="/status/"], [data-href*="/status/"]')) {
      const s = parseStatus(el.getAttribute('href') || el.getAttribute('data-href'));
      if (s && s.id !== mainId && !out.some((x) => x.id === s.id)) out.push(s);
    }
    return out;
  }

  const isLiveVideo = (el) => el.tagName === 'VIDEO' && /pscp\.tv|periscope/i.test(el.getAttribute('poster') || '');

  function domHasMedia(article, ownOnly) {
    const first = article.querySelector(MEDIA_SEL);
    if (!first) return false;
    if (!ownOnly && !isLiveVideo(first)) return true;
    for (const el of article.querySelectorAll(MEDIA_SEL)) {
      if (!isLiveVideo(el) && (!ownOnly || isOwn(el, article))) return true;
    }
    return false;
  }

  function hasMedia(article) {
    if (domHasMedia(article, false)) return true;
    const s = mainStatus(article);
    return !!(s && lookup(s.id));
  }

  const mediaKey = (u) => {
    const m = /\/media\/([^.?/]+)/.exec(u || '');
    return m ? m[1] : u;
  };

  function nearVideo(img) {
    let el = img.parentElement;
    for (let i = 0; i < 4 && el; i++, el = el.parentElement) if (el.querySelector('video')) return true;
    return false;
  }

  /** Last resort: read media straight from the rendered post. */
  function fromDom(article, info) {
    const els = Array.from(article.querySelectorAll('video, img[src*="pbs.twimg.com/media/"]'));
    const posters = new Set(els.filter((e) => e.tagName === 'VIDEO' && e.poster).map((e) => mediaKey(e.poster)));
    const collect = (ownOnly) => {
      const media = [];
      const seen = new Set();
      for (const el of els) {
        if (ownOnly && !isOwn(el, article)) continue;
        let item = null;
        if (el.tagName === 'VIDEO') {
          const source = el.querySelector('source');
          const src = el.currentSrc || el.src || (source && source.src) || '';
          if (/^https:\/\/video\.twimg\.com\/.+\.mp4/i.test(src)) item = { url: src.split('#')[0], ext: 'mp4' };
        } else if (!posters.has(mediaKey(el.src)) && !nearVideo(el)) {
          item = photoOrig(el.src);
        }
        if (item && !seen.has(item.url)) {
          seen.add(item.url);
          media.push(item);
        }
      }
      return media;
    };
    let media = collect(true);
    if (media.length) return { id: info.id, user: info.user, media };
    media = collect(false);
    if (!media.length) return null;
    const q = otherStatuses(article, info.id)[0];
    return q ? { id: q.id, user: q.user, media } : { id: info.id, user: info.user, media };
  }

  async function resolveMedia(article, info) {
    const quoted = otherStatuses(article, info.id);
    let r = lookup(info.id);
    // Only fall back to a quoted post when the post itself shows no media of its own.
    if (!r && !domHasMedia(article, true)) {
      for (const q of quoted) if ((r = lookup(q.id))) break;
    }
    if (!r) r = await fromSyndication(info.id);
    if (!r) {
      for (const q of quoted.slice(0, 3)) if ((r = await fromSyndication(q.id))) break;
    }
    if (!r) r = fromDom(article, info);
    if (r && !r.user) {
      const q = r.id === info.id ? info : quoted.find((x) => x.id === r.id);
      r = { ...r, user: (q && q.user) || null };
    }
    return r;
  }

  /* ============================================================ button */
  const busy = new WeakSet();

  function setBusy(btn, on) {
    if (on) {
      busy.add(btn);
      btn.setAttribute('aria-busy', 'true');
    } else {
      busy.delete(btn);
      btn.removeAttribute('aria-busy');
    }
  }

  async function onActivate(btn) {
    if (busy.has(btn)) return;
    Z.hideTooltip();
    const article = btn.closest('article');
    const info = article && mainStatus(article);
    if (!info) {
      Z.toast(Z.t('noMedia'));
      return;
    }
    setBusy(btn, true);
    try {
      const r = await resolveMedia(article, info);
      if (!r || !r.media.length) {
        Z.toast(Z.t('noMedia'));
        return;
      }
      const n = r.media.length;
      const items = r.media.map((m, i) => ({
        url: m.url,
        filename: Z.filename(['x', r.user, r.id, n > 1 ? i + 1 : null], m.ext),
      }));
      const res = await Z.download(items);
      const results = (res && res.results) || [];
      if (results.length && results.every((x) => x && x.error)) throw new Error(results[0].error);
      Z.toast(n > 1 ? Z.t('startedN', { n }) : Z.t('started'), { kind: 'success' });
    } catch (e) {
      Z.log('twitter: download failed', e);
      Z.toast(Z.t('failed'), { kind: 'error' });
    } finally {
      setBusy(btn, false);
    }
  }

  function classicFg(group) {
    const ref = group.querySelector('[data-testid="reply"] [dir], [data-testid="reply"]');
    try {
      return ref ? getComputedStyle(ref).color : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Clone the bookmark slot so the button inherits X's own classes (size, spacing, xds hover halo,
   * focus ring), then turn it into ours.
   */
  function buildButton(slot, ui, group) {
    const root = slot.cloneNode(true);
    const all = [root, ...root.querySelectorAll('*')];
    for (const el of all) for (const a of STRIP_ATTRS) if (el.hasAttribute(a)) el.removeAttribute(a);

    const btn = root.matches(BTN_SEL) ? root : root.querySelector(BTN_SEL);
    if (!btn) return null;

    // Drop counters / labels (e.g. the bookmark count on the post detail page).
    const oldSvg = btn.querySelector('svg');
    for (const el of Array.from(btn.querySelectorAll('*'))) {
      if (!btn.contains(el) || el === oldSvg) continue;
      if (oldSvg && (el.contains(oldSvg) || oldSvg.contains(el))) continue;
      if (el.textContent.trim()) el.remove();
    }

    const attrs = {};
    if (oldSvg) {
      for (const a of Array.from(oldSvg.attributes)) {
        if (!/^(viewbox|aria-|role$|focusable$)/i.test(a.name)) attrs[a.name] = a.value;
      }
    } else {
      Object.assign(attrs, { width: '1.25em', height: '1.25em', fill: 'currentColor' });
    }
    attrs.class = `${attrs.class || ''} zmd-x-dl__icon`.trim();
    const icon = Z.svg({
      viewBox: '0 0 24 24',
      attrs,
      paths: [
        { tag: 'g', class: 'zmd-x-dl__glyph', children: (ui === 'xds' ? ICON_XDS : ICON_CLASSIC).map((d) => ({ d })) },
        { tag: 'g', class: 'zmd-x-dl__spin', children: SPINNER },
      ],
    });
    if (oldSvg) oldSvg.replaceWith(icon);
    else btn.appendChild(icon);

    if (ui === 'xds') {
      // A bookmarked post renders its button in the active (brand) colour; ours is always idle.
      if (btn.classList.contains('text-brand')) {
        btn.classList.remove('text-brand');
        btn.classList.add('text-secondary');
      }
    } else {
      // Classic hover is JS-driven through inline styles: neutralise them and let twitter.css drive it.
      for (const el of all) {
        if (el.style) {
          el.style.removeProperty('color');
          el.style.removeProperty('background-color');
        }
      }
      const dirEl = icon.closest('[dir]');
      const fg = dirEl && btn.contains(dirEl) ? dirEl : btn.firstElementChild || btn;
      fg.classList.add('zmd-x-dl__fg');
      const box = icon.parentElement;
      const halo = Array.from(box.children).find(
        (c) => c !== icon && c.tagName === 'DIV' && !c.childElementCount && !c.textContent.trim()
      );
      if (halo) halo.classList.add('zmd-x-dl__halo');
      else {
        box.classList.add('zmd-x-dl__iconbox');
        icon.before(Z.h('span', { className: 'zmd-x-dl__halo zmd-x-dl__halo--own', attrs: { 'aria-hidden': 'true' } }));
      }
      const color = classicFg(group);
      if (color) btn.style.setProperty('--zmd-x-fg', color);
    }

    root.classList.add('zmd-x-slot');
    btn.classList.add('zmd-x-dl');
    btn.dataset.zmdUi = ui;
    btn.setAttribute('aria-label', Z.t('download'));
    if (btn.tagName === 'BUTTON') btn.type = 'button';
    else {
      btn.setAttribute('role', 'button');
      btn.tabIndex = 0;
    }

    Z.isolate(btn, () => onActivate(btn));
    // Keep Enter / Space from reaching X's keyboard shortcuts (native button activation still happens).
    const guard = (e) => {
      if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
    };
    btn.addEventListener('keydown', guard);
    btn.addEventListener('keyup', guard);
    Z.tooltip(btn, () => Z.t('download'), {
      theme: 'x',
      placement: 'bottom',
      delay: 500,
      offset: ui === 'xds' ? 4 : 10,
    });
    return { root, btn };
  }

  /* ========================================================== injection */
  const states = new WeakMap(); // article -> {root, key, first}
  let retryTimer = 0;
  let rescan = () => {};

  function findAnchor(article) {
    for (const sel of [ANCHOR_SEL, SHARE_SEL]) {
      const el = article.querySelector(sel);
      if (!el) continue;
      if (el.closest('article') === article) return el;
      for (const other of article.querySelectorAll(sel)) if (other.closest('article') === article) return other;
    }
    return null;
  }

  /** Outermost single-child wrapper of the anchor inside the action bar (= one "cell" of the bar). */
  function slotOf(anchor, group, article) {
    let el = anchor;
    while (
      el.parentElement &&
      el.parentElement !== group &&
      el.parentElement !== article &&
      el.parentElement.childElementCount === 1
    ) {
      el = el.parentElement;
    }
    return el;
  }

  /** Avoid touching server-rendered markup before React has hydrated it (would cause a mismatch). */
  function isHydrated(el) {
    let raw;
    try {
      raw = el.wrappedJSObject;
    } catch (_) {
      return true;
    }
    // Chrome: no wrappedJSObject (isolated world can't see React's expandos) -> wait for load + a short grace.
    if (!raw) return document.readyState === 'complete' && performance.now() > 3000;
    try {
      return Object.keys(raw).some((k) => k.startsWith('__react'));
    } catch (_) {
      return true;
    }
  }

  function processArticle(article) {
    const st = states.get(article);
    const key = keyOf(article);
    if (st && st.root) {
      if (st.root.isConnected && article.contains(st.root) && st.key === key) return null;
      if (st.root.isConnected) st.root.remove(); // the element now shows another post
      st.root = null;
    }

    const anchor = findAnchor(article);
    if (!anchor) return null;
    const group = anchor.closest('[role="group"]') || article;
    const slot = slotOf(anchor, group, article);
    const container = slot.parentElement;
    if (!container) return null;

    const existing = Array.from(container.children).find((c) => c.classList.contains('zmd-x-slot'));
    if (existing) {
      states.set(article, { root: existing, key, first: st && st.first });
      return null;
    }
    if (!hasMedia(article)) return null;

    const first = (st && st.first) || Date.now();
    if (!isHydrated(container) && Date.now() - first < HYDRATION_GRACE) {
      states.set(article, { root: null, key, first });
      return 'defer';
    }

    const ui = anchor.hasAttribute('data-engagement-action') ? 'xds' : 'classic';
    const built = buildButton(slot, ui, group);
    if (!built) return null;
    container.insertBefore(built.root, slot);
    states.set(article, { root: built.root, key, first });
    return null;
  }

  function scan() {
    const list = document.getElementsByTagName('article');
    let deferred = false;
    for (let i = 0; i < list.length; i++) {
      try {
        if (processArticle(list[i]) === 'defer') deferred = true;
      } catch (e) {
        Z.log('twitter: inject failed', e);
      }
    }
    if (deferred && !retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = 0;
        rescan();
      }, 600);
    }
  }

  /* ============================================================== wiring */
  Z.onResponse((url, json, raw) => {
    if (!/\/graphql\/|\/i\/api\/|\/\/api\.(?:x|twitter)\.com\//.test(url)) return;
    if (typeof raw === 'string' && raw.indexOf('media_url_https') === -1) return;
    try {
      if (ingestGraphQL(json)) rescan();
    } catch (e) {
      Z.log('twitter: ingest failed', e);
    }
  });

  rescan = Z.observe(scan);
})();
