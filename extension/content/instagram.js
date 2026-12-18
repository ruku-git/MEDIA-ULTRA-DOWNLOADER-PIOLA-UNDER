/*
 * Zen Media Downloader — Instagram module (isolated content-script world).
 *
 * Injects a native-looking "Download" icon button:
 *   - in the action row of feed posts, the post modal and single post / reel pages
 *     (immediately left of the Save/bookmark button), and
 *   - at the top of the vertical action column of the Reels viewer (/reels/<code>/).
 *
 * Media data (the DOM only has blob: MSE videos) comes from, in order:
 *   1. API responses captured by hook.js (/graphql/query, /api/graphql, /api/v1/...),
 *   2. JSON embedded in the initial HTML (script[type="application/json"]),
 *   3. /api/v1/media/<id>/info/ fetched by the page (shortcode -> media id).
 *
 * Carousels: a click opens a small IG-style menu — "Only this one (i of n)" (the slide on screen) or
 * "Whole album (n)". Shift+click downloads the whole album directly.
 *
 * Placement: the button is inserted as a sibling of the Save button's slot (never inside it), because
 * that slot is IG's hover target for the "Collections" popover.
 */
(() => {
  'use strict';
  if (globalThis.__zmdInstagram || !globalThis.ZMD) return;
  globalThis.__zmdInstagram = true;

  const Z = globalThis.ZMD;
  Z.setTheme('instagram');

  Z.addStrings({
    en: { igTipAlbum: 'Download (album of {n})', igOne: 'Only this one ({i} of {n})', igAll: 'Whole album ({n})' },
    es: { igTipAlbum: 'Descargar (álbum de {n})', igOne: 'Solo esta ({i} de {n})', igAll: 'Álbum completo ({n})' },
    pt: { igTipAlbum: 'Baixar (álbum de {n})', igOne: 'Só esta ({i} de {n})', igAll: 'Álbum completo ({n})' },
    fr: { igTipAlbum: 'Télécharger (album de {n})', igOne: 'Seulement celle-ci ({i} sur {n})', igAll: 'Album complet ({n})' },
    de: { igTipAlbum: 'Herunterladen (Album mit {n})', igOne: 'Nur dieses ({i} von {n})', igAll: 'Ganzes Album ({n})' },
    it: { igTipAlbum: 'Scarica (album di {n})', igOne: 'Solo questa ({i} di {n})', igAll: 'Album completo ({n})' },
  });

  /* ============================================================ constants */
  const APP_ID = '936619743392459';
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const CODE_RE = /^[A-Za-z0-9_-]{5,}$/;
  const HREF_CODE_RE = /\/(?:p|reels?|tv)\/(?!audio\/)([A-Za-z0-9_-]{5,})/;
  const API_URL_RE = /\/(?:graphql\/query|api\/graphql|api\/v1\/)/;
  // Save icon: outline polygon (not saved) / filled path (saved). Language-agnostic.
  const SAVE_SEL = [
    'svg polygon[points="20 21 12 13.44 4 21 4 3 20 3 20 21"]',
    'svg path[d^="M20 22a.999.999 0 0 1-.687-.273"]',
  ].join(',');
  // Like heart (outline / filled) and comment bubble: they identify an action row or column.
  const LIKE_SEL = 'svg path[d^="M16.792 3.904A4.989"], svg path[d^="M34.6 3.1c-4.5"]';
  const SIGN_SEL = `${LIKE_SEL}, svg path[d^="M20.656 17.008"]`;
  const PLAYER_KEY_SEL = '[data-instancekey^="id-vpuid-"]';
  const CACHE_MAX = 800;
  const MISS_TTL = 60000;

  /* ===================================================== id <-> shortcode */
  function codeToId(code) {
    let id = 0n;
    for (const ch of String(code).slice(0, 11)) {
      const v = ALPHABET.indexOf(ch);
      if (v < 0) return null;
      id = id * 64n + BigInt(v);
    }
    return id > 0n ? id.toString() : null;
  }

  function idToCode(pk) {
    let n;
    try {
      n = BigInt(String(pk).split('_')[0]);
    } catch (_) {
      return null;
    }
    if (n <= 0n) return null;
    let s = '';
    while (n > 0n) {
      s = ALPHABET[Number(n % 64n)] + s;
      n /= 64n;
    }
    return s;
  }

  const codeFromHref = (href) => {
    const m = HREF_CODE_RE.exec(String(href || ''));
    return m ? m[1] : null;
  };
  const codeFromPath = () => codeFromHref(location.pathname);

  /* ============================================================ media cache */
  const cache = new Map(); // shortcode -> {code, pk, username, items:[{type, url, keys}], complete}
  const pkToCode = new Map();
  const misses = new Map(); // shortcode -> time of last failed resolution
  const inflight = new Map();
  const byPk = new Map(); // media pk -> entry (also covers story items, which may lack a shortcode)
  const reels = new Map(); // story reel id ("<userId>" | "highlight:<id>") -> {username, pks: [...] in order}

  const fileKey = (url) => {
    try {
      return new URL(url, location.href).pathname.split('/').pop() || '';
    } catch (_) {
      return '';
    }
  };
  const area = (w, h) => (Number(w) || 0) * (Number(h) || 0);

  /** Largest entry by width*height; ties keep the first one (IG lists the best first). */
  function pickLargest(list, wKey, hKey, urlKey) {
    let best = null;
    let bestArea = -1;
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || typeof c[urlKey] !== 'string' || !c[urlKey]) continue;
      const a = area(c[wKey], c[hKey]);
      if (a > bestArea) {
        best = c;
        bestArea = a;
      }
    }
    return best;
  }

  const userOf = (n) => (n.user && n.user.username) || (n.owner && n.owner.username) || '';
  const pkOf = (n) => {
    const p = n.pk != null ? String(n.pk) : String(n.id || '').split('_')[0];
    return /^\d+$/.test(p) ? p : null;
  };

  /* v1 / xdt shape: code, media_type, video_versions, image_versions2, carousel_media */
  function itemFromV1(n) {
    const cands = (n.image_versions2 && n.image_versions2.candidates) || [];
    const keys = [];
    for (const c of cands) if (c && c.url) keys.push(fileKey(c.url));
    if (n.display_uri) keys.push(fileKey(n.display_uri));
    const hasVideo = Array.isArray(n.video_versions) && n.video_versions.length > 0;
    if (n.media_type === 2 || hasVideo) {
      const v = pickLargest(n.video_versions, 'width', 'height', 'url');
      return { type: 'video', url: v ? v.url : null, keys };
    }
    const c = pickLargest(cands, 'width', 'height', 'url');
    return { type: 'photo', url: c ? c.url : n.display_uri || null, keys };
  }

  function mediaFromV1(node) {
    const kids = Array.isArray(node.carousel_media) ? node.carousel_media.filter((k) => k && typeof k === 'object') : [];
    const items = (kids.length ? kids : [node]).map(itemFromV1);
    const complete = items.every((i) => i.url) && !(node.media_type === 8 && !kids.length);
    return { code: node.code, pk: pkOf(node), username: userOf(node), items, complete };
  }

  /* Legacy GraphQL shape: shortcode, is_video, video_url, display_resources, edge_sidecar_to_children */
  function itemFromGql(n) {
    const res = Array.isArray(n.display_resources) ? n.display_resources : [];
    const keys = [];
    for (const r of res) if (r && r.src) keys.push(fileKey(r.src));
    if (n.display_url) keys.push(fileKey(n.display_url));
    if (n.is_video) return { type: 'video', url: n.video_url || null, keys };
    const best = pickLargest(res, 'config_width', 'config_height', 'src');
    return { type: 'photo', url: best ? best.src : n.display_url || null, keys };
  }

  function mediaFromGql(node) {
    const edges = node.edge_sidecar_to_children && node.edge_sidecar_to_children.edges;
    const kids = Array.isArray(edges) ? edges.map((e) => e && e.node).filter(Boolean) : [];
    const items = (kids.length ? kids : [node]).map(itemFromGql);
    const complete = items.every((i) => i.url) && !(/Sidecar/.test(node.__typename || '') && !kids.length);
    const pk = /^\d+$/.test(String(node.id || '')) ? String(node.id) : null;
    return { code: node.shortcode, pk, username: userOf(node), items, complete };
  }

  const score = (m) => (m.complete ? 1000 : 0) + m.items.filter((i) => i.url).length;

  function remember(m, alias) {
    if (!m || !m.items || !m.items.length) return;
    const code = alias || m.code;
    if (!CODE_RE.test(code || '')) return;
    const prev = cache.get(code);
    if (prev && score(prev) > score(m)) return; // never downgrade (e.g. grid thumbnail after full item)
    const entry = alias ? { ...m, code } : m;
    if (!entry.username && prev) entry.username = prev.username;
    cache.delete(code);
    cache.set(code, entry);
    if (entry.complete) misses.delete(code);
    if (entry.pk && !alias) {
      pkToCode.delete(entry.pk);
      pkToCode.set(entry.pk, code);
      if (pkToCode.size > CACHE_MAX) pkToCode.delete(pkToCode.keys().next().value);
    }
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  const isMediaNode = (n) => !!(n && typeof n === 'object' && pkOf(n) && (n.video_versions || n.image_versions2));

  /** Story reel ({id, items[], user}): keep the item order so the active progress bar maps to a pk. */
  function rememberReel(node) {
    const pks = node.items.map((it) => (it && typeof it === 'object' ? pkOf(it) : null)).filter(Boolean);
    if (!pks.length) return;
    const id = String(node.id);
    reels.delete(id);
    reels.set(id, { username: userOf(node) || userOf(node.items[0] || {}), pks });
    while (reels.size > 200) reels.delete(reels.keys().next().value);
  }

  function rememberPk(m) {
    if (!m.pk || !m.items.some((i) => i.url)) return;
    byPk.delete(m.pk);
    byPk.set(m.pk, m);
    while (byPk.size > CACHE_MAX) byPk.delete(byPk.keys().next().value);
  }

  function ingest(json) {
    if (!json || typeof json !== 'object') return;
    try {
      Z.walk(json, (node) => {
        if (Array.isArray(node)) return true;
        if (Array.isArray(node.items) && node.id != null && node.items.some(isMediaNode)) {
          rememberReel(node);
          return true; // keep walking: the items are media nodes
        }
        if (
          (typeof node.code === 'string' || node.product_type === 'story') &&
          (node.video_versions || node.image_versions2 || node.carousel_media)
        ) {
          const m = mediaFromV1(node);
          rememberPk(m);
          remember(m);
          return false; // carousel children are part of this item
        }
        if (
          typeof node.shortcode === 'string' &&
          (node.video_url || node.display_url || node.display_resources || node.edge_sidecar_to_children)
        ) {
          remember(mediaFromGql(node));
          return false;
        }
        return true;
      });
    } catch (e) {
      Z.log('ig: ingest failed', e);
    }
  }

  const hasMediaText = (s) =>
    typeof s === 'string' &&
    (s.includes('video_versions') || s.includes('image_versions2') || s.includes('display_resources') || s.includes('video_url'));

  // 1. API responses observed by hook.js (may be newline-delimited JSON -> array).
  Z.onResponse((url, json, raw) => {
    if (!API_URL_RE.test(url || '')) return;
    if (raw && !hasMediaText(raw)) return;
    ingest(json);
  });

  // 2. JSON embedded in the HTML (ScheduledServerJS / RelayPrefetchedStreamCache).
  const scannedScripts = new WeakSet();
  function scanEmbedded() {
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      if (scannedScripts.has(s)) continue;
      scannedScripts.add(s);
      const text = s.textContent;
      if (hasMediaText(text)) ingest(Z.parseJSON(text));
    }
  }
  Z.ready(() => setTimeout(scanEmbedded, 0));

  // 3. Media info endpoint, fetched as the page (same origin, user's cookies).
  function apiHeaders() {
    const headers = { 'X-IG-App-ID': APP_ID, 'X-Requested-With': 'XMLHttpRequest', 'X-ASBD-ID': '359341' };
    const csrf = /(?:^|;\s*)csrftoken=([^;]+)/.exec(document.cookie || '');
    if (csrf) headers['X-CSRFToken'] = decodeURIComponent(csrf[1]);
    try {
      const claim = sessionStorage.getItem('www-claim-v2');
      if (claim) headers['X-IG-WWW-Claim'] = claim;
    } catch (_) {
      /* ignore */
    }
    return headers;
  }

  async function fetchInfoById(id) {
    const json = await Z.page.fetchJSON(`https://www.instagram.com/api/v1/media/${id}/info/`, {
      method: 'GET',
      credentials: 'include',
      headers: apiHeaders(),
    });
    ingest(json);
    return json;
  }

  /** Story reel ("<userId>" or "highlight:<id>") with all its items, as the page would fetch it. */
  async function fetchReel(reelId) {
    const json = await Z.page.fetchJSON(
      `https://www.instagram.com/api/v1/feed/reels_media/?reel_ids=${encodeURIComponent(reelId)}`,
      { method: 'GET', credentials: 'include', headers: apiHeaders() }
    );
    ingest(json);
  }

  async function fetchInfo(code) {
    const id = codeToId(code);
    if (!id) return;
    const json = await fetchInfoById(id);
    const item = json && Array.isArray(json.items) ? json.items[0] : null;
    if (item && typeof item.code === 'string' && item.code !== code && cache.has(item.code)) {
      remember(cache.get(item.code), code); // long (private) shortcodes come back under a short code
    }
  }

  function resolveMedia(code) {
    const hit = cache.get(code);
    if (hit && hit.complete) return Promise.resolve(hit);
    if (inflight.has(code)) return inflight.get(code);
    const p = (async () => {
      scanEmbedded();
      let m = cache.get(code);
      if (m && m.complete) return m;
      try {
        await fetchInfo(code);
      } catch (e) {
        Z.log('ig: media info failed', code, e);
      }
      m = cache.get(code) || null;
      if (!m || !m.complete) misses.set(code, Date.now());
      return m;
    })().finally(() => inflight.delete(code));
    inflight.set(code, p);
    return p;
  }

  /* ================================================================ icons */
  const STROKE = {
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  };
  const icon = (paths) =>
    Z.svg({
      viewBox: '0 0 24 24',
      attrs: { width: 24, height: 24, class: 'zmd-ig-svg' },
      paths: paths.map((p) => (typeof p === 'string' ? { d: p, ...STROKE } : { ...STROKE, ...p })),
    });
  // Arrow down into a tray, drawn like IG's outline icons (24px, stroke 2, round joins).
  const downloadIcon = () => icon(['M12 3.5V15', 'M7.5 10.5 12 15l4.5-4.5', 'M3 15.5V18a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3v-2.5']);
  const allIcon = () => icon([{ tag: 'rect', x: 3, y: 7, width: 14, height: 14, rx: 3 }, 'M7 3h11a3 3 0 0 1 3 3v11', 'M10 10.5v6', 'M7.5 14l2.5 2.5 2.5-2.5']);
  const doneIcon = () => icon(['M4.5 12.5l5 5 10-11']);
  const spinnerIcon = () => {
    const s = icon([{ tag: 'circle', cx: 12, cy: 12, r: 9, opacity: 0.25 }, 'M21 12a9 9 0 0 0-9-9']);
    s.classList.add('zmd-spinning');
    return s;
  };

  /* ============================================================ contexts */
  /** The post that owns an action row: <article>, the modal dialog, or the largest ancestor with one row. */
  function postScope(host) {
    let el = host;
    let last = host;
    for (let d = 0; el && el !== document.body && el !== document.documentElement && d < 30; d++) {
      if (el.tagName === 'ARTICLE' || el.getAttribute('role') === 'dialog') return el;
      if (d > 1 && el.querySelectorAll(SAVE_SEL).length > 1) return last;
      last = el;
      el = el.parentElement;
    }
    return last;
  }

  /** The reel container that owns an action column (holds exactly one player). */
  function reelScope(col) {
    let el = col.parentElement;
    for (let d = 0; el && el !== document.body && d < 8; d++, el = el.parentElement) {
      const keys = el.querySelectorAll(PLAYER_KEY_SEL).length;
      const videos = el.querySelectorAll('video').length;
      if (keys > 1 || videos > 1) break;
      if (keys === 1 || videos === 1) return el;
    }
    return col.parentElement || col;
  }

  function uniqueLinkCode(scope) {
    const codes = new Set();
    for (const a of scope.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]')) {
      const c = codeFromHref(a.getAttribute('href'));
      if (c) codes.add(c);
      if (codes.size > 1) return null;
    }
    return codes.size === 1 ? [...codes][0] : null;
  }

  function timeLinkCode(scope) {
    for (const t of scope.querySelectorAll('a[href] time')) {
      const c = codeFromHref(t.closest('a').getAttribute('href'));
      if (c) return c;
    }
    return null;
  }

  function rowCode(scope) {
    if (scope.tagName === 'ARTICLE') return timeLinkCode(scope) || uniqueLinkCode(scope) || codeFromPath();
    // Modal / single post page: the URL is the post being shown.
    return codeFromPath() || timeLinkCode(scope) || uniqueLinkCode(scope);
  }

  function pkFromPlayerKey(key) {
    // "id-vpuid-<media pk><36-char uuid>"
    const m =
      /^id-vpuid-(\d+)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(key || '') ||
      /^id-vpuid-(\d+)/.exec(key || '');
    return m ? m[1] : null;
  }

  function mostlyVisible(el) {
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const visible = Math.min(r.bottom, vh) - Math.max(r.top, 0);
    return r.height > 0 && visible >= Math.min(r.height, vh) * 0.5;
  }

  function reelCode(ctx) {
    const keyEl = ctx.scope.querySelector(PLAYER_KEY_SEL);
    if (keyEl) {
      const pk = pkFromPlayerKey(keyEl.getAttribute('data-instancekey'));
      if (pk) return pkToCode.get(pk) || idToCode(pk);
    }
    const loc = codeFromPath();
    if (loc && /^\/reels?\//.test(location.pathname) && mostlyVisible(ctx.anchor)) return loc;
    return uniqueLinkCode(ctx.scope);
  }

  function contextFor(btn) {
    if (btn.classList.contains('zmd-ig-btn--story')) {
      const header = btn.parentElement;
      return header ? { mode: 'story', anchor: header, scope: storyScope(header) } : null;
    }
    if (btn.classList.contains('zmd-ig-btn--col')) {
      const col = btn.parentElement && btn.parentElement.parentElement;
      return col ? { mode: 'col', anchor: col, scope: reelScope(col) } : null;
    }
    const host = btn.parentElement;
    return host ? { mode: 'row', anchor: host, scope: postScope(host) } : null;
  }

  const codeFor = (ctx) => (ctx ? (ctx.mode === 'col' ? reelCode(ctx) : rowCode(ctx.scope)) : null);

  /* ======================================================= carousel index */
  function findCarousel(scope) {
    const lists = new Set();
    for (const li of scope.querySelectorAll('ul > li[style*="translateX"]')) lists.add(li.parentElement);
    let best = null;
    let bestW = 0;
    for (const ul of lists) {
      if (!ul.querySelector('img, video')) continue;
      let vp = ul.closest('[role="presentation"]');
      if (!vp || !scope.contains(vp)) vp = ul.parentElement;
      const w = vp.getBoundingClientRect().width;
      if (w >= 150 && w > bestW) {
        best = { ul, vp };
        bestW = w;
      }
    }
    return best;
  }

  /** Slides are absolutely positioned with translateX(index * width); the visible one wins. */
  function indexFromSlides(car) {
    const vr = car.vp.getBoundingClientRect();
    let best = null;
    let bestOverlap = 0;
    for (const li of car.ul.children) {
      const m = /translateX\((-?[\d.]+)px\)/.exec(li.getAttribute('style') || '');
      if (!m) continue;
      const r = li.getBoundingClientRect();
      if (r.width < 50) continue; // spacer
      const overlap = Math.min(r.right, vr.right) - Math.max(r.left, vr.left);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = { tx: parseFloat(m[1]), w: li.offsetWidth || r.width };
      }
    }
    return best && best.w ? Math.round(best.tx / best.w) : null;
  }

  /** Pagination dots: n tiny empty children, the active one carries an extra class. */
  function indexFromDots(car, n) {
    for (let el = car.vp, d = 0; el && d < 4; d++, el = el.parentElement) {
      for (const c of el.querySelectorAll('div')) {
        if (c.childElementCount !== n) continue;
        const kids = Array.from(c.children);
        const tiny = kids.every((k) => {
          const r = k.getBoundingClientRect();
          return !k.childElementCount && r.width > 0 && r.width <= 12 && r.height <= 12;
        });
        if (!tiny) continue;
        const lens = kids.map((k) => k.classList.length);
        const max = Math.max(...lens);
        if (lens.filter((l) => l === max).length === 1 && Math.min(...lens) < max) return lens.indexOf(max);
        const counts = new Map();
        kids.forEach((k) => counts.set(k.className, (counts.get(k.className) || 0) + 1));
        if (counts.size === 2 && n > 2) {
          const odd = kids.findIndex((k) => counts.get(k.className) === 1);
          if (odd >= 0) return odd;
        }
      }
    }
    return null;
  }

  /** Match the visible <img> file name against the items' image candidates. */
  function indexFromImages(scope, car, media) {
    const vr = car ? car.vp.getBoundingClientRect() : null;
    for (const img of (car ? car.ul : scope).querySelectorAll('img')) {
      const r = img.getBoundingClientRect();
      if (r.width < 100) continue;
      if (vr && Math.min(r.right, vr.right) - Math.max(r.left, vr.left) < r.width / 2) continue;
      const key = fileKey(img.currentSrc || img.src);
      if (!key) continue;
      const idx = media.items.findIndex((it) => it.keys && it.keys.includes(key));
      if (idx >= 0) return idx;
    }
    return null;
  }

  function currentIndex(ctx, media) {
    const n = media.items.length;
    if (n < 2) return 0;
    const ok = (i) => (Number.isInteger(i) && i >= 0 && i < n ? i : null);
    try {
      const car = findCarousel(ctx.scope);
      let i = null;
      if (car) i = ok(indexFromSlides(car));
      if (i == null && car) i = ok(indexFromDots(car, n));
      if (i == null) i = ok(indexFromImages(ctx.scope, car, media));
      if (i == null && codeFromPath() === media.code) {
        const p = parseInt(new URLSearchParams(location.search).get('img_index') || '', 10);
        i = ok(p - 1);
      }
      return i;
    } catch (e) {
      Z.log('ig: index detection failed', e);
      return null;
    }
  }

  /* ============================================================ actions */
  function setBusy(btn, busy, ok) {
    btn.dataset.busy = busy ? '1' : '';
    btn.setAttribute('aria-busy', busy ? 'true' : 'false');
    const box = btn.firstElementChild;
    if (!box) return;
    if (busy) box.replaceChildren(spinnerIcon());
    else if (ok) {
      box.replaceChildren(doneIcon());
      setTimeout(() => {
        if (btn.dataset.busy !== '1') box.replaceChildren(downloadIcon());
      }, 1600);
    } else box.replaceChildren(downloadIcon());
  }

  const menus = new WeakMap(); // button -> open ZMD.menu handle
  const menuIsOpen = (btn) => {
    const m = menus.get(btn);
    return !!(m && m.el.isConnected && m.el.classList.contains('zmd-menu--visible'));
  };

  /** Carousel: let the user pick the slide on screen or the whole album. */
  function showChoice(btn, ctx, media) {
    const n = media.items.length;
    const i = currentIndex(ctx, media);
    const items = [{ header: Z.t('download') }];
    if (i != null) {
      items.push({
        label: Z.t('igOne', { i: i + 1, n }),
        sub: media.items[i].type === 'video' ? Z.t('video') : Z.t('photo'),
        icon: downloadIcon(),
        onSelect: () => run(btn, { index: i }),
      });
    }
    items.push({ label: Z.t('igAll', { n }), icon: allIcon(), onSelect: () => run(btn, { all: true }) });
    const m = Z.menu(btn, items, { theme: 'instagram', placement: ctx.mode === 'col' ? 'left-start' : 'top-end' });
    menus.set(btn, m);
  }

  async function run(btn, opts = {}) {
    if (btn.dataset.busy === '1') return;
    Z.hideTooltip();
    if (!opts.all && typeof opts.index !== 'number' && menuIsOpen(btn)) {
      menus.get(btn).close(); // second click on the button closes its menu
      return;
    }
    const ctx = contextFor(btn);
    const code = codeFor(ctx);
    if (!code) {
      Z.toast(Z.t('noMedia'), { kind: 'error' });
      return;
    }
    setBusy(btn, true);
    let ok = false;
    try {
      const media = await resolveMedia(code);
      const all = media ? media.items : [];
      if (all.length > 1 && !opts.all && typeof opts.index !== 'number') {
        setBusy(btn, false);
        if (btn.isConnected) showChoice(btn, ctx, media);
        return;
      }
      let picks = all.map((it, i) => ({ it, i }));
      if (all.length > 1 && typeof opts.index === 'number' && picks[opts.index]) picks = [picks[opts.index]];
      picks = picks.filter((p) => p.it.url);
      if (!picks.length) {
        Z.toast(Z.t('noMedia'), { kind: 'error' });
        return;
      }
      const list = picks.map(({ it, i }) => ({
        url: it.url,
        filename: Z.filename(
          ['instagram', media.username, media.code, all.length > 1 ? i + 1 : null],
          Z.extFromUrl(it.url, it.type === 'video' ? 'mp4' : 'jpg')
        ),
      }));
      const res = await Z.download(list);
      const results = (res && res.results) || [];
      if (results.length && results.every((r) => r && r.error)) throw new Error(results[0].error);
      Z.toast(list.length > 1 ? Z.t('startedN', { n: list.length }) : Z.t('started'), { kind: 'success' });
      ok = true;
    } catch (e) {
      Z.log('ig: download failed', e);
      Z.toast(Z.t('failed'), { kind: 'error' });
    } finally {
      setBusy(btn, false, ok);
    }
  }

  function tipText(btn, tip) {
    try {
      const ctx = contextFor(btn);
      const code = codeFor(ctx);
      const media = code ? cache.get(code) : null;
      if (code && (!media || !media.complete) && !inflight.has(code) && !(Date.now() - (misses.get(code) || 0) < MISS_TTL)) {
        // Warm the cache while the user hovers, so the click is instant.
        resolveMedia(code)
          .then((m) => {
            if (m && m.items.length > 1) tip.refresh();
          })
          .catch(() => {});
      }
      if (media && media.items.length > 1) return Z.t('igTipAlbum', { n: media.items.length });
    } catch (e) {
      Z.log('ig: tooltip', e);
    }
    return Z.t('download');
  }

  function openMenu(btn, e) {
    const ctx = contextFor(btn);
    const code = codeFor(ctx);
    const media = code ? cache.get(code) : null;
    if (!media || media.items.length < 2) return; // keep the browser's menu
    e.preventDefault();
    e.stopPropagation();
    Z.hideTooltip();
    showChoice(btn, ctx, media);
  }

  /* ============================================================== stories */
  // /stories/<username>/<storyPk>/  or  /stories/highlights/<highlightId>/
  const STORY_RE = /^\/stories\/(?:highlights\/(\d+)|([^/]+)\/(\d+))/;

  function storyRoute() {
    const m = STORY_RE.exec(location.pathname);
    if (!m) return null;
    return m[1] ? { reelId: `highlight:${m[1]}` } : { username: decodeURIComponent(m[2]), pk: m[3] };
  }

  /**
   * The progress bars above the story header: finished segments are solid white, the active one
   * holds a fill element, upcoming ones are translucent. Returns {count, index|null}.
   */
  function storyProgress(header) {
    const box = header && header.parentElement;
    if (!box) return null;
    for (const row of box.children) {
      if (row === header || row.childElementCount < 1) continue;
      const h = row.getBoundingClientRect().height;
      if (!(h > 0 && h <= 6)) continue;
      const segs = Array.from(row.children);
      let index = segs.findIndex((s) => s.childElementCount > 0);
      if (index < 0) {
        const done = segs.filter((s) => /^rgb\(/.test(getComputedStyle(s).backgroundColor)).length;
        index = done < segs.length ? done : -1;
      }
      return { count: segs.length, index: index >= 0 ? index : null };
    }
    return null;
  }

  /** The story card (holds the media) that owns a header row. */
  function storyScope(header) {
    let el = header.parentElement;
    for (let d = 0; el && el !== document.body && d < 8; d++, el = el.parentElement) {
      if (el.querySelector('video, img') && el.getBoundingClientRect().height > 300) return el;
    }
    return header.parentElement || header;
  }

  function findReelWith(pk) {
    for (const reel of reels.values()) if (reel.pks.includes(pk)) return reel;
    return null;
  }

  function storyMedia(pk) {
    if (!pk) return null;
    const m = byPk.get(pk) || (pkToCode.has(pk) ? cache.get(pkToCode.get(pk)) : null);
    return m && m.items.some((i) => i.url) ? m : null;
  }

  /** Which story item is on screen: the active progress bar when it matches the reel, else the URL. */
  function pickStory(ctx, route) {
    const reel = route.reelId ? reels.get(route.reelId) : findReelWith(route.pk);
    const prog = storyProgress(ctx.anchor);
    if (reel && prog && prog.index != null && prog.count === reel.pks.length) return { pk: reel.pks[prog.index], reel };
    return { pk: route.pk || null, reel };
  }

  function largestSrc(img) {
    let best = img.currentSrc || img.src || '';
    let bestW = 0;
    for (const part of String(img.getAttribute('srcset') || '').split(',')) {
      const [url, w] = part.trim().split(/\s+/);
      const width = parseInt(w, 10) || 0;
      if (url && width > bestW) {
        best = url;
        bestW = width;
      }
    }
    return /^https?:/.test(best) ? best : null;
  }

  /** Last resort for photo stories: the picture on screen (videos are blob: and can't be used). */
  function storyFromDom(ctx, route) {
    for (const img of ctx.scope.querySelectorAll('img')) {
      if (img.getBoundingClientRect().width < 150) continue;
      const key = fileKey(img.currentSrc || img.src);
      for (const m of byPk.values()) if (key && m.items.some((it) => it.keys && it.keys.includes(key))) return m;
      const url = largestSrc(img);
      if (url) return { code: null, pk: null, username: route.username || '', items: [{ type: 'photo', url, keys: [] }], complete: true };
    }
    return null;
  }

  async function resolveStory(ctx) {
    const route = storyRoute();
    if (!route) return null;
    scanEmbedded();
    let { pk, reel } = pickStory(ctx, route);
    let media = storyMedia(pk);
    if (!media) {
      try {
        if (route.reelId && !reel) await fetchReel(route.reelId);
        else if (pk) await fetchInfoById(pk);
      } catch (e) {
        Z.log('ig: story fetch failed', e);
      }
      ({ pk, reel } = pickStory(ctx, route));
      media = storyMedia(pk);
    }
    if (!media && pk && route.reelId) {
      try {
        await fetchInfoById(pk);
      } catch (_) {
        /* ignore */
      }
      media = storyMedia(pk);
    }
    if (!media) media = storyFromDom(ctx, route);
    return media ? { media, reel, route } : null;
  }

  async function runStory(btn) {
    if (btn.dataset.busy === '1') return;
    Z.hideTooltip();
    const ctx = contextFor(btn);
    if (!ctx) return;
    setBusy(btn, true);
    let ok = false;
    try {
      const found = await resolveStory(ctx);
      const item = found && found.media.items.find((i) => i.url);
      if (!item) {
        Z.toast(Z.t('noMedia'), { kind: 'error' });
        return;
      }
      const { media, reel, route } = found;
      const user = media.username || (reel && reel.username) || route.username;
      const res = await Z.download([
        {
          url: item.url,
          filename: Z.filename(
            ['instagram', user, 'story', media.code || media.pk || route.pk],
            Z.extFromUrl(item.url, item.type === 'video' ? 'mp4' : 'jpg')
          ),
        },
      ]);
      const results = (res && res.results) || [];
      if (results.length && results.every((r) => r && r.error)) throw new Error(results[0].error);
      Z.toast(Z.t('started'), { kind: 'success' });
      ok = true;
    } catch (e) {
      Z.log('ig: story download failed', e);
      Z.toast(Z.t('failed'), { kind: 'error' });
    } finally {
      setBusy(btn, false, ok);
    }
  }

  function makeButton(mode) {
    const box = Z.h('span', { className: 'zmd-ig-btn__icon' }, downloadIcon());
    const btn = Z.h(
      'div',
      {
        className: `zmd-ig-btn zmd-ig-btn--${mode}`,
        attrs: { role: 'button', tabindex: '0', 'aria-label': Z.t('download') },
      },
      box
    );
    if (mode === 'story') {
      Z.tooltip(btn, () => Z.t('download'), { theme: 'instagram', placement: 'bottom', delay: 300, offset: 4 });
      Z.isolate(btn, () => runStory(btn)); // also keeps IG from pausing/skipping the story
      return btn;
    }
    const tip = Z.tooltip(btn, () => tipText(btn, tip), {
      theme: 'instagram',
      placement: mode === 'col' ? 'left' : 'bottom',
      delay: 300,
      offset: mode === 'col' ? 6 : 2,
    });
    Z.isolate(btn, (e) => run(btn, { all: !!(e && e.shiftKey) }));
    btn.addEventListener('contextmenu', (e) => openMenu(btn, e));
    return btn;
  }

  /* ============================================================ injection */
  const layoutOf = new WeakMap(); // anchor item -> 'row' | 'skip' | column element

  /** Reels viewer column: a narrow flex column holding the like/comment items. */
  function findColumn(start) {
    let item = start;
    for (let d = 0; d < 3 && item && item.parentElement; d++, item = item.parentElement) {
      const col = item.parentElement;
      if (col.childElementCount < 3) continue;
      const cs = getComputedStyle(col);
      if (!cs.display.includes('flex') || !cs.flexDirection.startsWith('column')) continue;
      const w = col.getBoundingClientRect().width;
      if (!col.querySelector(SIGN_SEL)) continue;
      if (w === 0) return 'pending';
      if (w <= 120) return col;
    }
    return null;
  }

  function isActionRow(host) {
    for (let el = host.parentElement, d = 0; el && d < 3; d++, el = el.parentElement) {
      if (el.querySelector(SIGN_SEL)) return true;
    }
    return false;
  }

  const bigIcon = (svgEl) => {
    const h = parseFloat(svgEl.getAttribute('height'));
    return Number.isFinite(h) ? h >= 20 : svgEl.getBoundingClientRect().height >= 20;
  };

  /**
   * The action row and the row child that holds the Save button. That child (the "slot") is IG's
   * hover target for the Collections popover, so our button must go next to it, never inside it.
   */
  function saveSlot(saveBtn) {
    let slot = saveBtn;
    for (let d = 0; d < 6 && slot.parentElement && slot.parentElement !== document.body; d++) {
      const parent = slot.parentElement;
      if (parent.querySelector(SIGN_SEL)) return { row: parent, slot };
      slot = parent;
    }
    return null;
  }

  function injectRow(saveBtn) {
    const found = saveSlot(saveBtn);
    if (!found) return;
    const { row, slot } = found;
    const existing = row.querySelector(':scope > .zmd-ig-btn');
    if (existing) {
      if (existing.nextElementSibling !== slot) row.insertBefore(existing, slot);
      return;
    }
    const btn = makeButton('row');
    const rowCs = getComputedStyle(row);
    const slotRect = slot.getBoundingClientRect();
    // IG spaces its icons 16px apart: our 8px padding + whatever the Save button lacks.
    const savePad = parseFloat(getComputedStyle(saveBtn).paddingInlineStart) || 0;
    const extra = Math.max(0, 8 - savePad);
    if (rowCs.display.includes('grid')) {
      // Two-column grid (actions | save): share the Save cell, offset to its left (see CSS).
      btn.classList.add('zmd-ig-btn--grid');
      btn.style.marginInlineEnd = `${Math.round(slotRect.width + extra)}px`;
    } else {
      if (extra) btn.style.marginInlineEnd = `${extra}px`;
      // Flex row with Save pushed to the far end: keep ours glued to it instead of floating mid-row.
      const prev = slot.previousElementSibling;
      const prevRect = prev && prev.getBoundingClientRect();
      if (rowCs.display.includes('flex') && prevRect && slotRect.left - prevRect.right > 24) {
        btn.classList.add('zmd-ig-btn--push');
      }
    }
    row.insertBefore(btn, slot);
    Z.log('ig: row button injected', row);
  }

  const isLight = (color) => {
    const m = /(\d+)\D+(\d+)\D+(\d+)/.exec(color || '');
    return !!m && +m[1] > 200 && +m[2] > 200 && +m[3] > 200;
  };

  function injectColumn(col, refItem) {
    if (col.querySelector(':scope > .zmd-ig-item')) return;
    const btn = makeButton('col');
    const item = Z.h('div', { className: 'zmd-ig-item' }, btn);
    // Same spacing as IG's icon-only items (Save / More).
    for (const sib of col.children) {
      const r = sib.getBoundingClientRect();
      if (r.height > 0 && r.height <= 32) {
        const mb = parseFloat(getComputedStyle(sib).marginBottom);
        if (mb > 0) item.style.marginBottom = `${mb}px`;
        break;
      }
    }
    col.insertBefore(item, col.firstElementChild);
    // Column drawn over the video (narrow layouts): follow IG's white-on-media icons.
    const ref = (refItem && refItem.querySelector('svg')) || col.querySelector('svg');
    if (ref) {
      const theirs = getComputedStyle(ref).color;
      if (theirs !== getComputedStyle(btn).color && isLight(theirs) && !isLight(getComputedStyle(btn).color)) {
        btn.classList.add('zmd-ig-btn--media');
      }
    }
    Z.log('ig: column button injected', col);
  }

  function place(anchorItem, controlBtn, allowRow) {
    let layout = layoutOf.get(anchorItem);
    if (layout === undefined) {
      const col = findColumn(anchorItem);
      if (col === 'pending') return;
      layout = col || (allowRow && isActionRow(anchorItem) ? 'row' : 'skip');
      layoutOf.set(anchorItem, layout);
    }
    if (layout === 'skip') return;
    if (layout === 'row') injectRow(controlBtn);
    else injectColumn(layout, anchorItem);
  }

  function scan() {
    for (const shape of document.querySelectorAll(SAVE_SEL)) {
      const svgEl = shape.ownerSVGElement || shape.closest('svg');
      if (!svgEl || !bigIcon(svgEl) || svgEl.closest('.zmd-ig-btn, .zmd-menu')) continue;
      const saveBtn = svgEl.closest('[role="button"], button');
      if (!saveBtn || !saveBtn.parentElement) continue;
      place(saveBtn.parentElement, saveBtn, true);
    }
    // Reels viewer without a Save button (e.g. logged out): anchor the column on the like heart.
    if (/^\/reels?\//.test(location.pathname)) {
      for (const shape of document.querySelectorAll(LIKE_SEL)) {
        const svgEl = shape.ownerSVGElement || shape.closest('svg');
        if (!svgEl || !bigIcon(svgEl)) continue;
        const likeBtn = svgEl.closest('[role="button"], button');
        if (!likeBtn || !likeBtn.parentElement) continue;
        place(likeBtn.parentElement, likeBtn, false);
      }
    }
    if (location.pathname.startsWith('/stories/')) injectStories();
  }

  /* ------------------------------------------------------------ stories */
  /** IG's "Options" icon: three dots drawn as three circles on one line (language-agnostic). */
  function isOptionsIcon(svgEl) {
    const dots = svgEl.querySelectorAll(':scope > circle');
    return dots.length === 3 && new Set(Array.from(dots, (c) => c.getAttribute('cy'))).size === 1;
  }

  /**
   * Story header row = [avatar · name · time] [mute · pause] [options]; ours goes right before the
   * options button, sized like mute/pause. Only the active story card has this row (side previews don't).
   */
  function injectStories() {
    const seen = new Set();
    for (const dot of document.querySelectorAll('svg > circle:first-of-type')) {
      const svgEl = dot.parentElement;
      if (seen.has(svgEl) || !isOptionsIcon(svgEl) || svgEl.closest('.zmd-ig-btn, .zmd-menu')) continue;
      seen.add(svgEl);
      const optBtn = svgEl.closest('[role="button"], button');
      const header = optBtn && optBtn.parentElement;
      if (!header || !storyProgress(header)) continue; // not a story header (e.g. a post's "…" menu)
      const existing = header.querySelector(':scope > .zmd-ig-btn--story');
      if (existing) {
        if (existing.nextElementSibling !== optBtn) header.insertBefore(existing, optBtn);
        continue;
      }
      const btn = makeButton('story');
      const ref = header.querySelector('svg');
      if (ref) btn.style.color = getComputedStyle(ref).color; // IG's white-on-media icon colour
      header.insertBefore(btn, optBtn);
      Z.log('ig: story button injected', header);
    }
  }

  Z.observe(scan);
})();
