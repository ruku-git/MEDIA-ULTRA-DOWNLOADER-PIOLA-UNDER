/*
 * Zen Media Downloader — TikTok module (isolated content-script world).
 *
 * Adds a native-looking "Download" action at the top of TikTok's action column (above the like
 * button) in every layout that has one:
 *   - "anchoring" feed (/, /foryou, /following…): a single shared action column overlays the
 *     active feed item; the active item id is read from the sibling more-menu button
 *     ([data-more-menu-item-id]).
 *   - video / photo detail pages (/@user/video/<id>, /@user/photo/<id>): one column per article.
 *   - "browse" modal (explore / search / profile grid): horizontal row of browse-* actions.
 * The button is a clone of the like button's wrapper, so it inherits TikTok's own classes (size,
 * circle background, hover/active states, light/dark colours) in each layout.
 *
 * Media data, in order: API responses captured by hook.js (any item list / item detail), the
 * page's __UNIVERSAL_DATA_FOR_REHYDRATION__ JSON, an on-demand same-origin fetch of
 * /@user/video/<id> (server-rendered JSON, works for videos and photo posts), then the DOM.
 */
(() => {
  'use strict';
  const ZMD = globalThis.ZMD;
  if (!ZMD || globalThis.__zmdTikTok) return;
  globalThis.__zmdTikTok = true;

  ZMD.setTheme('tiktok');
  const t = ZMD.t;

  /* ------------------------------------------------------------ selectors */
  const LIKE_SEL = '[data-e2e="like-icon"], [data-e2e="browse-like-icon"]';
  // Siblings that prove we reached the level of the action column.
  const SIBLING_SEL = [
    '[data-e2e$="comment-icon"]',
    '[data-e2e$="favorite-icon"]',
    '[data-e2e="undefined-icon"]',
    '[data-e2e$="share-icon"]',
    '[data-e2e$="share-group"]',
  ].join(', ');
  const COUNT_SEL = '[data-e2e$="-count"]';
  const BTN_CLASS = 'zmd-tt-dl';
  const ITEM_SEL = 'article, [data-e2e="recommend-list-item-container"], [data-e2e="browse-video"]';
  const AUTHOR_SEL = [
    'a[data-e2e="video-author-avatar"]',
    '[data-e2e="cinema-creator-avatar"] a[href^="/@"]',
    '[data-e2e="cinema-creator-identity"] a[href^="/@"]',
    'a[data-e2e="browse-user-avatar"]',
    '[data-e2e="browse-username"]',
    'a[href^="/@"]',
  ];

  /* ---------------------------------------------------------------- icons */
  // Filled 48×48 glyphs, same grid and weight as TikTok's action icons.
  const ICON_PATHS = [
    'M24 4a3 3 0 0 1 3 3v15.76l6.88-6.88a3 3 0 1 1 4.24 4.24l-12 12a3 3 0 0 1-4.24 0l-12-12a3 3 0 1 1 4.24-4.24L21 22.76V7a3 3 0 0 1 3-3Z',
    'M8 32a3 3 0 0 1 3 3v4h26v-4a3 3 0 1 1 6 0v5a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4v-5a3 3 0 0 1 3-3Z',
  ];
  const SKIP_SVG_ATTRS = new Set(['viewBox', 'viewbox', 'xmlns', 'aria-hidden', 'focusable', 'id', 'data-e2e', 'style']);

  function svgAttrsFrom(ref) {
    const attrs = {};
    if (ref) {
      for (const a of ref.attributes) if (!SKIP_SVG_ATTRS.has(a.name) && !a.name.startsWith('data-')) attrs[a.name] = a.value;
    }
    if (!attrs.width && !attrs.height) {
      attrs.width = '1em';
      attrs.height = '1em';
    }
    if (!attrs.fill) attrs.fill = 'currentColor';
    // The like button's own `color` can differ from the icon colour (browse modal: black text,
    // hard-coded white svg fill), so pin the reference icon's computed colour. CSS rules (e.g.
    // TikTok's hover colour with !important) still override this presentation attribute; theme
    // switches rebuild the button.
    if (ref && attrs.fill === 'currentColor' && !attrs.color) {
      try {
        const c = getComputedStyle(ref).color;
        if (c) attrs.color = c;
      } catch (_) {
        /* ignore */
      }
    }
    return attrs;
  }

  function makeIcon(attrs) {
    return ZMD.svg({ viewBox: '0 0 48 48', paths: ICON_PATHS, attrs: { ...attrs } });
  }

  function makeSpinner(attrs) {
    const paint = attrs.fill && attrs.fill !== 'none' ? attrs.fill : 'currentColor';
    const a = { ...attrs, fill: 'none', class: `${attrs.class ? `${attrs.class} ` : ''}zmd-spinning` };
    return ZMD.svg({
      viewBox: '0 0 48 48',
      attrs: a,
      paths: [
        { tag: 'circle', cx: 24, cy: 24, r: 17, fill: 'none', stroke: paint, 'stroke-width': 5, opacity: 0.3 },
        { d: 'M24 7a17 17 0 0 1 17 17', fill: 'none', stroke: paint, 'stroke-width': 5, 'stroke-linecap': 'round' },
      ],
    });
  }

  /* ================================================================ cache */
  const CACHE_MAX = 500;
  const cache = new Map(); // id -> {id, user, kind: 'video'|'photo', urls?: string[], images?: string[][]}

  function remember(entry) {
    if (!entry || !entry.id) return;
    const prev = cache.get(entry.id);
    if (prev && !hasMedia(entry)) {
      if (!prev.user && entry.user) prev.user = entry.user;
      return;
    }
    if (prev && !entry.user) entry.user = prev.user;
    cache.delete(entry.id);
    cache.set(entry.id, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  const hasMedia = (m) => !!m && (m.kind === 'photo' ? !!(m.images && m.images.length) : !!(m.urls && m.urls.length));

  const isHttp = (u) => typeof u === 'string' && /^https?:\/\//i.test(u);
  const uniq = (list) => [...new Set(list.filter(isHttp))];
  const listOf = (obj) => {
    if (!obj) return [];
    if (typeof obj === 'string') return [obj];
    return (obj.UrlList || obj.urlList || obj.url_list || []).filter(isHttp);
  };

  /** 'h264' = always prefer H.264, 'best' = always highest resolution, '' = auto. */
  function codecPref() {
    try {
      return localStorage.getItem('zmd-tiktok-codec') || '';
    } catch (_) {
      return '';
    }
  }

  /**
   * Ordered candidate URLs for a web-API `video` object: muxed (non-DASH) MP4 gears sorted by
   * resolution, then H.264 over H.265 at equal resolution, then bitrate; then playAddr; the
   * watermarked downloadAddr last.
   */
  function webVideoUrls(v) {
    const gears = [];
    for (const b of Array.isArray(v.bitrateInfo) ? v.bitrateInfo : []) {
      const pa = b && (b.PlayAddr || b.playAddr);
      if (!pa) continue;
      const fmt = String(b.Format || b.format || '').toLowerCase();
      if (fmt && fmt !== 'mp4') continue; // DASH gears are video-only
      const urls = listOf(pa);
      if (!urls.length) continue;
      const codec = String(b.CodecType || b.codecType || '').toLowerCase();
      const w = Number(pa.Width || pa.width || 0);
      const h = Number(pa.Height || pa.height || 0);
      gears.push({
        urls,
        res: Math.min(w, h) || w || h,
        h265: /265|hev|hvc|bytevc1/.test(codec),
        bitrate: Number(b.Bitrate || b.bitrate || 0),
      });
    }
    sortGears(gears);
    const out = [];
    for (const g of gears) out.push(...g.urls);
    out.push(...listOf(v.PlayAddrStruct), ...listOf(v.playAddr), ...listOf(v.downloadAddr));
    return uniq(out);
  }

  function awemeVideoUrls(v) {
    const gears = [];
    for (const b of Array.isArray(v.bit_rate) ? v.bit_rate : []) {
      const pa = b && b.play_addr;
      if (!pa) continue;
      const fmt = String(b.format || '').toLowerCase();
      if (fmt && fmt !== 'mp4') continue;
      const urls = listOf(pa);
      if (!urls.length) continue;
      const w = Number(pa.width || 0);
      const h = Number(pa.height || 0);
      gears.push({
        urls,
        res: Math.min(w, h) || w || h,
        h265: !!(b.is_h265 || b.is_bytevc1),
        bitrate: Number(b.bit_rate || 0),
      });
    }
    sortGears(gears);
    const out = [];
    for (const g of gears) out.push(...g.urls);
    out.push(...listOf(v.play_addr), ...listOf(v.play_addr_h264), ...listOf(v.download_addr));
    return uniq(out);
  }

  // Auto: H.264 plays everywhere (Windows needs a paid add-on for HEVC), so prefer it whenever it
  // reaches 720p; otherwise take the highest resolution even if it is HEVC.
  function sortGears(gears) {
    const pref = codecPref();
    const bestH264 = gears.reduce((m, g) => (g.h265 ? m : Math.max(m, g.res)), 0);
    const h264First = pref === 'h264' || (pref !== 'best' && bestH264 >= 720);
    gears.sort((a, b) => {
      if (h264First && a.h265 !== b.h265) return a.h265 ? 1 : -1;
      if (b.res !== a.res) return b.res - a.res;
      if (a.h265 !== b.h265) return a.h265 ? 1 : -1;
      return b.bitrate - a.bitrate;
    });
  }

  function imageUrls(list) {
    // Prefer JPEG renditions (widest compatibility), keep the rest as fallbacks.
    const urls = uniq(list);
    const jpeg = urls.filter((u) => /\.jpe?g$/i.test(u.split('?')[0]));
    return uniq([...jpeg, ...urls]);
  }

  /** Turn any item-looking JSON node into a compact cache entry (or null). */
  function compact(node) {
    // Web API / SSR shape.
    if (typeof node.id === 'string' && /^\d{8,}$/.test(node.id) && node.author && (node.video || node.imagePost)) {
      const user = typeof node.author === 'string' ? node.author : node.author.uniqueId || node.author.unique_id || '';
      const ip = node.imagePost;
      if (ip && Array.isArray(ip.images) && ip.images.length) {
        const images = ip.images
          .map((img) => imageUrls(listOf(img && (img.imageURL || img.displayImage || img.display_image))))
          .filter((a) => a.length);
        if (images.length) return { id: node.id, user, kind: 'photo', images };
      }
      if (node.video && typeof node.video === 'object') {
        return { id: node.id, user, kind: 'video', urls: webVideoUrls(node.video) };
      }
      return { id: node.id, user, kind: 'video', urls: [] };
    }
    // Mobile "aweme" shape (just in case some endpoint uses it).
    if (node.aweme_id && (node.video || node.image_post_info)) {
      const id = String(node.aweme_id);
      const user = (node.author && (node.author.unique_id || node.author.uniqueId)) || '';
      const ipi = node.image_post_info;
      if (ipi && Array.isArray(ipi.images) && ipi.images.length) {
        const images = ipi.images
          .map((img) => imageUrls(listOf(img && (img.display_image || img.owner_watermark_image))))
          .filter((a) => a.length);
        if (images.length) return { id, user, kind: 'photo', images };
      }
      if (node.video && typeof node.video === 'object') return { id, user, kind: 'video', urls: awemeVideoUrls(node.video) };
    }
    return null;
  }

  function ingest(json) {
    if (!json || typeof json !== 'object') return;
    ZMD.walk(json, (node) => {
      if (Array.isArray(node)) return true;
      const entry = compact(node);
      if (entry) {
        remember(entry);
        return false;
      }
      return true;
    });
  }

  const SCRIPT_RES = [
    /<script[^>]*\bid="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/,
    /<script[^>]*\bid="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/,
  ];

  function ingestHTML(html) {
    for (const re of SCRIPT_RES) {
      const m = re.exec(html);
      if (m) ingest(ZMD.parseJSON(m[1]));
    }
  }

  function ingestPageScripts() {
    for (const id of ['__UNIVERSAL_DATA_FOR_REHYDRATION__', 'SIGI_STATE']) {
      const el = document.getElementById(id);
      if (el && el.textContent) ingest(ZMD.parseJSON(el.textContent));
    }
  }

  ZMD.onResponse((url, json) => {
    if (/tiktok\.com\/(api|aweme)\//.test(url)) ingest(json);
  });
  ZMD.ready(ingestPageScripts);

  /** Signed CDN URLs carry an expiry (query `expire`/`x-expires`, or a hex path segment). */
  function expired(url) {
    if (!url) return true;
    const now = Date.now() / 1000 + 90;
    const q = /[?&](?:expire|x-expires)=(\d{9,11})/.exec(url);
    if (q) return Number(q[1]) < now;
    const p = /\/[0-9a-f]{32}\/([0-9a-f]{8})\//.exec(url);
    if (p) return parseInt(p[1], 16) < now;
    return false;
  }

  const fresh = (m) => hasMedia(m) && !expired(m.kind === 'photo' ? m.images[0][0] : m.urls[0]);

  const inflight = new Map();

  /** Media for an item id: cache first, else the server-rendered JSON of its page. */
  function getMedia(id, userHint) {
    const cached = cache.get(id);
    if (fresh(cached)) return Promise.resolve(cached);
    if (inflight.has(id)) return inflight.get(id);
    const path = `/@${encodeURIComponent(userHint || 'i')}/video/${id}`;
    const p = ZMD.page
      .fetch(location.origin + path, { credentials: 'include' })
      .then((res) => {
        if (res && res.ok && res.body) ingestHTML(res.body);
      })
      .catch((e) => ZMD.log('tiktok: page fetch failed', e))
      .then(() => {
        const m = cache.get(id);
        return hasMedia(m) ? m : cached || null;
      })
      .finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  }

  /* ======================================================= item resolution */
  function idsIn(scope) {
    const more = new Set();
    const xg = new Set();
    const links = new Set();
    for (const el of scope.querySelectorAll('[data-more-menu-item-id]')) {
      const v = el.getAttribute('data-more-menu-item-id');
      if (/^\d{8,}$/.test(v)) more.add(v);
    }
    for (const el of scope.querySelectorAll('[id^="xgwrapper-"]')) {
      const m = /-(\d{8,})$/.exec(el.id);
      if (m) xg.add(m[1]);
    }
    for (const a of scope.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]')) {
      const m = /\/(?:video|photo)\/(\d{8,})/.exec(a.getAttribute('href') || '');
      if (m) links.add(m[1]);
    }
    return [more, xg, links];
  }

  function userFrom(href) {
    const m = /^(?:https?:\/\/[^/]+)?\/@([^/?#]+)/.exec(href || '');
    if (!m) return '';
    try {
      return decodeURIComponent(m[1]);
    } catch (_) {
      return m[1];
    }
  }

  function userIn(scope) {
    if (!scope) return '';
    for (const sel of AUTHOR_SEL) {
      const el = scope.querySelector(sel);
      if (!el) continue;
      const u = el.tagName === 'A' ? userFrom(el.getAttribute('href')) : (el.textContent || '').trim().replace(/^@/, '');
      if (u) return u;
    }
    return '';
  }

  /** Item under the vertical centre of `el` (feed articles / browse modal). */
  function itemAt(el) {
    const r = el.getBoundingClientRect();
    const cy = r.top + r.height / 2;
    let best = null;
    let bestDist = Infinity;
    for (const it of document.querySelectorAll(ITEM_SEL)) {
      const ir = it.getBoundingClientRect();
      if (!ir.height || cy < ir.top || cy > ir.bottom) continue;
      const dist = Math.abs(ir.top + ir.height / 2 - cy);
      if (dist < bestDist) {
        best = it;
        bestDist = dist;
      }
    }
    return best;
  }

  /** Which post does this action column belong to? -> {id, user, scope} */
  function resolveTarget(root) {
    let node = root.parentElement;
    for (let depth = 0; node && node !== document.body && depth < 12; depth++, node = node.parentElement) {
      const sets = idsIn(node);
      const pick = sets.find((s) => s.size === 1);
      if (pick) return { id: [...pick][0], user: userIn(node), scope: node };
      if (sets.some((s) => s.size > 1)) break;
    }
    const it = itemAt(root);
    if (it) {
      const pick = idsIn(it).find((s) => s.size === 1);
      if (pick) return { id: [...pick][0], user: userIn(it), scope: it };
    }
    const m = /\/(?:video|photo)\/(\d{8,})/.exec(location.pathname);
    if (m) return { id: m[1], user: userFrom(location.pathname), scope: null };
    return { id: null, user: '', scope: it };
  }

  /** Element that holds the post's player / photo slides (for the DOM fallback). */
  function mediaScope(id, root) {
    if (id) {
      // `id` is digits only (validated by the regexes that produced it).
      const xg = document.querySelector(`[id^="xgwrapper-"][id$="-${id}"]`);
      if (xg) return xg.closest(ITEM_SEL) || xg.parentElement;
      const more = document.querySelector(`[data-more-menu-item-id="${id}"]`);
      const art = more && more.closest('article');
      if (art) return art;
    }
    return itemAt(root) || document.querySelector('[data-e2e="browse-video"]');
  }

  function domMedia(target, root) {
    const scope = mediaScope(target.id, root);
    if (!scope) return null;
    const base = { id: target.id || '', user: target.user || '' };
    // Photo slideshow (swiper): real slides only, in slide order.
    const slides = new Map();
    for (const slide of scope.querySelectorAll('.swiper-slide[data-swiper-slide-index]')) {
      const img = slide.querySelector('img');
      const idx = Number(slide.getAttribute('data-swiper-slide-index'));
      if (img && isHttp(img.currentSrc || img.src) && !slides.has(idx)) slides.set(idx, img.currentSrc || img.src);
    }
    let images = [...slides.entries()].sort((a, b) => a[0] - b[0]).map((e) => [e[1]]);
    if (!images.length) {
      images = uniq([...scope.querySelectorAll('img[class*="PhotoSlide"]')].map((i) => i.currentSrc || i.src)).map((u) => [u]);
    }
    if (images.length) return { ...base, kind: 'photo', images };
    const video = scope.querySelector('video');
    if (video) {
      const src = [video.currentSrc, video.src, ...[...video.querySelectorAll('source')].map((s) => s.src)].find(
        (u) => isHttp(u)
      );
      if (src) return { ...base, kind: 'video', urls: [src] };
    }
    return null;
  }

  /* ============================================================ download */
  const IMG_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'heic']);

  async function downloadVideo(media, user) {
    const filename = ZMD.filename(['tiktok', user, media.id], 'mp4');
    let lastError = null;
    for (const url of media.urls.slice(0, 3)) {
      try {
        const res = await ZMD.download([{ url, filename, via: 'fetch' }]);
        const r = res && Array.isArray(res.results) ? res.results[0] : null;
        if (r && r.error) throw new Error(r.error);
        return 1;
      } catch (e) {
        lastError = e;
        ZMD.log('tiktok: video candidate failed', url, e);
      }
    }
    throw lastError || new Error('download failed');
  }

  async function downloadPhotos(media, user) {
    const n = media.images.length;
    const build = (urls, i, alt) => {
      const url = urls[alt ? Math.min(1, urls.length - 1) : 0];
      let ext = ZMD.extFromUrl(url, 'jpg');
      if (!IMG_EXT.has(ext)) ext = 'jpg';
      return {
        url,
        filename: ZMD.filename(['tiktok', user, media.id, n > 1 ? i + 1 : null], ext),
        via: alt ? 'fetch' : 'direct',
      };
    };
    const first = media.images.map((urls, i) => build(urls, i, false));
    let failed = [];
    try {
      const res = await ZMD.download(first);
      const results = (res && res.results) || [];
      failed = first.map((_, i) => i).filter((i) => results[i] && results[i].error);
    } catch (e) {
      ZMD.log('tiktok: photo download failed, retrying via fetch', e);
      failed = first.map((_, i) => i);
    }
    if (failed.length) {
      const retry = failed.map((i) => build(media.images[i], i, true));
      const res = await ZMD.download(retry);
      const results = (res && res.results) || [];
      const stillFailed = results.filter((r) => r && r.error).length;
      if (stillFailed === retry.length && stillFailed === n) throw new Error('photo download failed');
    }
    return n;
  }

  /* ============================================================== button */
  const busy = new WeakSet();
  const parts = new WeakMap(); // root -> {icon, spinner, tip}

  function setBusy(root, on) {
    const p = parts.get(root);
    if (on) {
      busy.add(root);
      root.setAttribute('aria-busy', 'true');
    } else {
      busy.delete(root);
      root.removeAttribute('aria-busy');
    }
    if (p) {
      const cur = on ? p.icon : p.spinner;
      const next = on ? p.spinner : p.icon;
      if (cur.isConnected) cur.replaceWith(next);
      p.tip.refresh();
    }
  }

  async function onActivate(root) {
    if (busy.has(root)) return;
    ZMD.hideTooltip();
    const target = resolveTarget(root);
    setBusy(root, true);
    let progress = null;
    const slow = setTimeout(() => {
      progress = ZMD.toast(t('preparing'), { kind: 'progress' });
    }, 700);
    const finish = (msg, kind) => {
      clearTimeout(slow);
      if (progress) progress.update(msg, { kind, duration: 3500 });
      else ZMD.toast(msg, { kind });
    };
    try {
      let media = target.id ? await getMedia(target.id, target.user) : null;
      if (!hasMedia(media)) media = domMedia(target, root) || media;
      if (!hasMedia(media)) {
        finish(t('noMedia'), 'error');
        return;
      }
      const user = media.user || target.user || '';
      const id = media.id || target.id || String(Date.now());
      const job = { ...media, id };
      if (job.kind === 'photo') {
        const n = await downloadPhotos(job, user);
        finish(n > 1 ? t('startedN', { n }) : t('started'), 'success');
      } else {
        await downloadVideo(job, user);
        finish(t('started'), 'success');
      }
    } catch (e) {
      ZMD.log('tiktok: download failed', e);
      finish(t('failed'), 'error');
    } finally {
      setBusy(root, false);
    }
  }

  /** Walk up from the like button to the child of the action column that holds it. */
  function findSlot(like) {
    let node = like;
    for (let i = 0; i < 6; i++) {
      const parent = node.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) return null;
      if (parent.querySelector(SIBLING_SEL)) {
        if (parent.querySelectorAll(LIKE_SEL).length !== 1) return null;
        if (node.querySelector('video, [id^="xgwrapper-"]')) return null;
        return { slot: node, column: parent };
      }
      node = parent;
    }
    return null;
  }

  function pathFrom(root, el) {
    const path = [];
    for (let n = el; n && n !== root; n = n.parentElement) {
      if (!n.parentElement) return null;
      path.unshift(Array.prototype.indexOf.call(n.parentElement.children, n));
    }
    return path;
  }

  function follow(root, path) {
    let n = root;
    for (const i of path || []) {
      n = n && n.children[i];
      if (!n) return null;
    }
    return n;
  }

  function referenceSvg(column, like) {
    const plain = column.querySelector('[data-e2e$="comment-icon"] svg, [data-e2e$="share-icon"] svg');
    return plain || like.querySelector('svg') || column.querySelector('svg');
  }

  function build(like, slot, column) {
    const item = like.closest('button, [role="button"]');
    const itemInSlot = item && slot.contains(item) ? item : like;
    const likePath = pathFrom(slot, like);
    const itemPath = pathFrom(slot, itemInSlot);
    const attrs = svgAttrsFrom(referenceSvg(column, like));

    const root = slot.cloneNode(true);
    const cLike = (likePath && follow(root, likePath)) || root;
    const cItem = (itemPath && follow(root, itemPath)) || cLike;

    // Icon box = TUX icon button (feed / detail) or the svg's wrapper (browse modal).
    const oldSvg = cLike.querySelector('svg') || root.querySelector('svg');
    let box = oldSvg ? oldSvg.closest('[class*="tux-icon-button"]') || oldSvg.parentElement : null;
    if (!box || !root.contains(box)) box = root.querySelector('[class*="tux-icon-button"]') || cLike;

    // No counter under/next to our icon; the tooltip tells what it does.
    for (const c of root.querySelectorAll(COUNT_SEL)) c.remove();

    // Drop TikTok identities, analytics hooks and state from the clone.
    for (const el of [root, ...root.querySelectorAll('*')]) {
      for (const a of [...el.attributes]) {
        const n = a.name;
        if (
          n === 'id' ||
          n === 'data-e2e' ||
          n === 'title' ||
          n === 'href' ||
          n === 'disabled' ||
          n.startsWith('aria-') ||
          n.startsWith('data-key') ||
          n.startsWith('data-more') ||
          n.startsWith('data-zmd')
        ) {
          el.removeAttribute(n);
        }
      }
    }
    for (const el of root.querySelectorAll('button, a, [tabindex]')) {
      if (el === cItem) continue;
      el.setAttribute('tabindex', '-1');
      if (el.tagName === 'BUTTON') el.type = 'button';
    }

    // Swap the glyph (after the attribute cleanup so the svg keeps aria-hidden).
    const icon = makeIcon(attrs);
    const spinner = makeSpinner(attrs);
    box.replaceChildren(icon);

    // Same data-e2e suffix as the native items so TikTok's own `[data-e2e$="-icon"]` rules
    // (gap, hover colour, press scale) apply to our item too.
    cLike.setAttribute('data-e2e', 'zmd-download-icon');
    if (cItem.tagName === 'BUTTON') cItem.type = 'button';
    else {
      cItem.setAttribute('role', 'button');
      cItem.setAttribute('tabindex', '0');
    }
    cItem.setAttribute('aria-label', t('download'));
    root.classList.add(BTN_CLASS);
    root.dataset.zmdTt = '1';

    ZMD.isolate(root, () => onActivate(root));
    // Keep Space/Enter away from TikTok's global shortcuts (pause, like…), even on a <button>.
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
    });

    const vertical = /^column/.test(getComputedStyle(column).flexDirection || '');
    const tip = ZMD.tooltip(root, () => (busy.has(root) ? t('downloading') : t('download')), {
      theme: 'tiktok',
      placement: vertical ? 'left' : 'top',
      delay: 300,
      offset: 8,
    });
    parts.set(root, { icon, spinner, tip });

    // Warm the cache while the pointer rests on the button.
    let warm = 0;
    root.addEventListener('mouseenter', () => {
      clearTimeout(warm);
      warm = setTimeout(() => {
        const target = resolveTarget(root);
        if (target.id && !fresh(cache.get(target.id))) getMedia(target.id, target.user).catch(() => {});
      }, 250);
    });
    root.addEventListener('mouseleave', () => clearTimeout(warm));
    return root;
  }

  /* ============================================================ injection */
  let placed = new WeakMap(); // like element -> {btn, slot}

  function inject(like) {
    const found = findSlot(like);
    if (!found) return;
    const { slot, column } = found;
    const mine = [...column.children].filter((c) => c.classList.contains(BTN_CLASS));
    let btn = mine.shift() || null;
    mine.forEach((m) => m.remove());
    if (!btn) btn = build(like, slot, column);
    if (btn.nextElementSibling !== slot) column.insertBefore(btn, slot);
    placed.set(like, { btn, slot });
  }

  function scan() {
    for (const like of document.querySelectorAll(LIKE_SEL)) {
      const rec = placed.get(like);
      if (rec && rec.btn.isConnected && rec.btn.nextElementSibling === rec.slot && rec.slot.contains(like)) continue;
      inject(like);
    }
    // Remove buttons orphaned by a re-render (their like button is gone).
    for (const btn of document.querySelectorAll(`.${BTN_CLASS}`)) {
      const next = btn.nextElementSibling;
      if (!next || !(next.matches(LIKE_SEL) || next.querySelector(LIKE_SEL))) btn.remove();
    }
  }

  const schedule = ZMD.observe(scan);

  // TikTok switches light/dark by flipping data-tux-color-scheme on <html>; rebuild so the
  // cloned buttons pick up the new colours (e.g. hard-coded svg fills in the browse modal).
  try {
    new MutationObserver(() => {
      for (const btn of document.querySelectorAll(`.${BTN_CLASS}`)) btn.remove();
      placed = new WeakMap();
      schedule();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-tux-color-scheme'] });
  } catch (_) {
    /* ignore */
  }
})();
