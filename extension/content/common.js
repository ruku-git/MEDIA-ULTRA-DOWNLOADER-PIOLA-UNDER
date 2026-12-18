/*
 * Zen Media Downloader — shared runtime for the site modules (isolated content-script world).
 *
 * Exposes `globalThis.ZMD` with:
 *   - i18n            ZMD.t(key, vars), ZMD.addStrings({en:{}, es:{}}), ZMD.lang()
 *   - DOM helpers     ZMD.h(tag, props, ...children), ZMD.svg({viewBox, paths, attrs}),
 *                     ZMD.isolate(el, onActivate), ZMD.observe(fn), ZMD.onUrlChange(fn),
 *                     ZMD.ready(fn), ZMD.waitFor(fn, timeout)
 *   - UI widgets      ZMD.tooltip(el, text, opts), ZMD.toast(msg, opts), ZMD.menu(anchor, items, opts),
 *                     ZMD.setTheme(name)
 *   - Page bridge     ZMD.onResponse(fn), ZMD.page.fetch/get/callElement/callGlobal
 *   - Background      ZMD.download(items), ZMD.bgFetch(url, opts, as), ZMD.mergeDownload(job, onProgress)
 *   - Utilities       ZMD.walk(obj, visit), ZMD.parseJSON(text), ZMD.sanitize(str), ZMD.filename(parts, ext),
 *                     ZMD.extFromUrl(url, fallback), ZMD.sleep(ms), ZMD.log(...)
 *
 * Every visual widget carries `data-zmd-theme="<site>"` so each site's stylesheet can make it look
 * native (see common.css for the neutral defaults).
 */
(() => {
  'use strict';
  if (globalThis.ZMD) return;

  const ext = globalThis.browser || globalThis.chrome;
  const DEBUG = (() => {
    try {
      return localStorage.getItem('zmd-debug') === '1';
    } catch (_) {
      return false;
    }
  })();
  const log = (...a) => DEBUG && console.debug('[ZMD]', ...a);
  const warn = (...a) => console.warn('[ZMD]', ...a);

  /* ================================================================ i18n */
  const STRINGS = {
    en: {
      download: 'Download',
      downloadAll: 'Download all',
      downloading: 'Downloading…',
      downloadingPct: 'Downloading… {pct}%',
      preparing: 'Preparing download…',
      started: 'Download started',
      startedN: 'Downloading {n} files',
      done: 'Download complete',
      failed: "Couldn't download this media",
      noMedia: 'No downloadable media found',
      merging: 'Merging video and audio…',
      audioOnly: 'Audio only',
      video: 'Video',
      photo: 'Photo',
      quality: 'Quality',
      cancel: 'Cancel',
      cancelled: 'Download cancelled',
    },
    es: {
      download: 'Descargar',
      downloadAll: 'Descargar todo',
      downloading: 'Descargando…',
      downloadingPct: 'Descargando… {pct}%',
      preparing: 'Preparando descarga…',
      started: 'Descarga iniciada',
      startedN: 'Descargando {n} archivos',
      done: 'Descarga completa',
      failed: 'No se pudo descargar este contenido',
      noMedia: 'No se encontró contenido para descargar',
      merging: 'Uniendo video y audio…',
      audioOnly: 'Solo audio',
      video: 'Video',
      photo: 'Foto',
      quality: 'Calidad',
      cancel: 'Cancelar',
      cancelled: 'Descarga cancelada',
    },
    pt: {
      download: 'Baixar',
      downloadAll: 'Baixar tudo',
      downloading: 'Baixando…',
      downloadingPct: 'Baixando… {pct}%',
      preparing: 'Preparando download…',
      started: 'Download iniciado',
      startedN: 'Baixando {n} arquivos',
      done: 'Download concluído',
      failed: 'Não foi possível baixar',
      noMedia: 'Nenhuma mídia encontrada',
      merging: 'Juntando vídeo e áudio…',
      audioOnly: 'Somente áudio',
      video: 'Vídeo',
      photo: 'Foto',
      quality: 'Qualidade',
      cancel: 'Cancelar',
      cancelled: 'Download cancelado',
    },
    fr: {
      download: 'Télécharger',
      downloadAll: 'Tout télécharger',
      downloading: 'Téléchargement…',
      downloadingPct: 'Téléchargement… {pct} %',
      preparing: 'Préparation…',
      started: 'Téléchargement lancé',
      startedN: 'Téléchargement de {n} fichiers',
      done: 'Téléchargement terminé',
      failed: 'Impossible de télécharger',
      noMedia: 'Aucun média trouvé',
      merging: 'Fusion vidéo et audio…',
      audioOnly: 'Audio seul',
      video: 'Vidéo',
      photo: 'Photo',
      quality: 'Qualité',
      cancel: 'Annuler',
      cancelled: 'Téléchargement annulé',
    },
    de: {
      download: 'Herunterladen',
      downloadAll: 'Alle herunterladen',
      downloading: 'Wird heruntergeladen…',
      downloadingPct: 'Wird heruntergeladen… {pct} %',
      preparing: 'Download wird vorbereitet…',
      started: 'Download gestartet',
      startedN: '{n} Dateien werden geladen',
      done: 'Download abgeschlossen',
      failed: 'Download fehlgeschlagen',
      noMedia: 'Keine Medien gefunden',
      merging: 'Video und Audio werden zusammengefügt…',
      audioOnly: 'Nur Audio',
      video: 'Video',
      photo: 'Foto',
      quality: 'Qualität',
      cancel: 'Abbrechen',
      cancelled: 'Download abgebrochen',
    },
    it: {
      download: 'Scarica',
      downloadAll: 'Scarica tutto',
      downloading: 'Download in corso…',
      downloadingPct: 'Download in corso… {pct}%',
      preparing: 'Preparazione…',
      started: 'Download avviato',
      startedN: 'Download di {n} file',
      done: 'Download completato',
      failed: 'Impossibile scaricare',
      noMedia: 'Nessun contenuto trovato',
      merging: 'Unione di video e audio…',
      audioOnly: 'Solo audio',
      video: 'Video',
      photo: 'Foto',
      quality: 'Qualità',
      cancel: 'Annulla',
      cancelled: 'Download annullato',
    },
  };

  const lang = () =>
    String(document.documentElement.getAttribute('lang') || navigator.language || 'en')
      .toLowerCase()
      .split(/[-_]/)[0];

  function t(key, vars) {
    const table = STRINGS[lang()] || STRINGS.en;
    let s = table[key] ?? STRINGS.en[key] ?? key;
    if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? '').toString());
    return s;
  }

  function addStrings(map) {
    for (const [l, obj] of Object.entries(map || {})) STRINGS[l] = Object.assign(STRINGS[l] || {}, obj);
  }

  /* ========================================================= DOM helpers */
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /**
   * Hyperscript helper. Never uses innerHTML (Trusted Types safe).
   *   h('div', {className: 'a', style: {color: 'red'}, dataset: {x: 1}, attrs: {role: 'button'},
   *             on: {click: fn}, text: 'hi'}, child1, 'text child')
   */
  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null) continue;
      if (key === 'className') el.className = value;
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key === 'attrs') for (const [a, v] of Object.entries(value)) v != null && el.setAttribute(a, v);
      else if (key === 'on') for (const [ev, fn] of Object.entries(value)) el.addEventListener(ev, fn);
      else if (key === 'text') el.textContent = value;
      else el[key] = value;
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      el.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    }
    return el;
  }

  /**
   * Build an <svg> without innerHTML.
   *   ZMD.svg({viewBox: '0 0 24 24', paths: ['M0 0h24', {d: '...', fill: 'none'}, {tag: 'circle', cx: 12, ...}],
   *            attrs: {width: 24, height: 24, class: 'x'}})
   */
  function svg({ viewBox = '0 0 24 24', paths = [], attrs = {} } = {}) {
    const root = document.createElementNS(SVG_NS, 'svg');
    root.setAttribute('viewBox', viewBox);
    root.setAttribute('aria-hidden', 'true');
    root.setAttribute('focusable', 'false');
    for (const [k, v] of Object.entries(attrs)) v != null && root.setAttribute(k, String(v));
    const add = (parent, spec) => {
      const { tag = 'path', children: kids, ...a } = typeof spec === 'string' ? { d: spec } : spec;
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(a)) v != null && node.setAttribute(k, String(v));
      if (Array.isArray(kids)) kids.forEach((c) => add(node, c));
      parent.appendChild(node);
    };
    paths.forEach((p) => add(root, p));
    return root;
  }

  /**
   * Make `el` swallow pointer/click events so the site's own (React) handlers never see them,
   * and call onActivate(event) on click / Enter / Space.
   */
  function isolate(el, onActivate) {
    const stop = (e) => e.stopPropagation();
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'dblclick', 'auxclick']) {
      el.addEventListener(type, stop);
    }
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof onActivate === 'function') onActivate(e);
    });
    if (el.tagName !== 'BUTTON') {
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          if (typeof onActivate === 'function') onActivate(e);
        }
      });
    }
    return el;
  }

  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  const urlListeners = new Set();
  let lastHref = location.href;
  setInterval(() => {
    if (location.href !== lastHref) {
      const prev = lastHref;
      lastHref = location.href;
      for (const fn of urlListeners) {
        try {
          fn(location.href, prev);
        } catch (e) {
          warn(e);
        }
      }
    }
  }, 300);

  /** Called with (href, previousHref) whenever the SPA changes URL. */
  function onUrlChange(fn) {
    urlListeners.add(fn);
    return () => urlListeners.delete(fn);
  }

  /**
   * Run `fn` whenever the DOM changes (throttled) and on URL changes. Use it to (re)inject buttons.
   */
  function observe(fn, { throttle = 150 } = {}) {
    let timer = 0;
    const run = () => {
      timer = 0;
      try {
        fn();
      } catch (e) {
        warn(e);
      }
    };
    const schedule = () => {
      if (!timer) timer = setTimeout(run, throttle);
    };
    ready(() => {
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
      schedule();
    });
    onUrlChange(schedule);
    return schedule;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(fn, timeout = 5000, interval = 100) {
    const end = Date.now() + timeout;
    for (;;) {
      let v;
      try {
        v = await fn();
      } catch (_) {
        v = null;
      }
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(interval);
    }
  }

  /* ============================================================ widgets */
  let defaultTheme = '';
  const setTheme = (name) => {
    defaultTheme = name || '';
  };
  const themeOf = (opts) => (opts && opts.theme) || defaultTheme;

  /* ------------------------------------------------------------ tooltip */
  let tipEl = null;
  let tipTimer = 0;
  let tipOwner = null;

  function hideTip() {
    clearTimeout(tipTimer);
    tipOwner = null;
    if (tipEl) tipEl.classList.remove('zmd-tip--visible');
  }

  function placeFloating(floating, anchorRect, placement, offset) {
    const fr = floating.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const [side, align = 'center'] = placement.split('-');
    let top;
    let left;
    const alignX = () => {
      if (align === 'start') return anchorRect.left;
      if (align === 'end') return anchorRect.right - fr.width;
      return anchorRect.left + anchorRect.width / 2 - fr.width / 2;
    };
    const alignY = () => {
      if (align === 'start') return anchorRect.top;
      if (align === 'end') return anchorRect.bottom - fr.height;
      return anchorRect.top + anchorRect.height / 2 - fr.height / 2;
    };
    let actual = side;
    if (side === 'bottom') {
      top = anchorRect.bottom + offset;
      left = alignX();
      if (top + fr.height > vh - 4 && anchorRect.top - offset - fr.height > 4) {
        top = anchorRect.top - offset - fr.height;
        actual = 'top';
      }
    } else if (side === 'top') {
      top = anchorRect.top - offset - fr.height;
      left = alignX();
      if (top < 4) {
        top = anchorRect.bottom + offset;
        actual = 'bottom';
      }
    } else if (side === 'left') {
      left = anchorRect.left - offset - fr.width;
      top = alignY();
      if (left < 4) {
        left = anchorRect.right + offset;
        actual = 'right';
      }
    } else {
      left = anchorRect.right + offset;
      top = alignY();
      if (left + fr.width > vw - 4) {
        left = anchorRect.left - offset - fr.width;
        actual = 'left';
      }
    }
    left = Math.max(4, Math.min(left, vw - fr.width - 4));
    top = Math.max(4, Math.min(top, vh - fr.height - 4));
    floating.style.left = `${Math.round(left)}px`;
    floating.style.top = `${Math.round(top)}px`;
    floating.dataset.placement = actual;
  }

  /**
   * Native-looking hover tooltip.
   *   text: string | () => string
   *   opts: {theme, placement: 'bottom'|'top'|'left'|'right' (+ '-start'|'-end'), delay: ms, offset: px}
   * Returns {refresh(), hide()}; call refresh() after changing the text while it is visible.
   */
  function tooltip(target, text, opts = {}) {
    const { placement = 'bottom', delay = 400, offset = 6 } = opts;
    const show = () => {
      if (!target.isConnected) return;
      if (!tipEl) {
        tipEl = h('div', { className: 'zmd-tip', attrs: { role: 'tooltip' } });
        (document.body || document.documentElement).appendChild(tipEl);
      }
      if (!tipEl.isConnected) (document.body || document.documentElement).appendChild(tipEl);
      tipOwner = target;
      tipEl.dataset.zmdTheme = themeOf(opts);
      tipEl.textContent = typeof text === 'function' ? text() : text;
      tipEl.style.left = '-9999px';
      tipEl.style.top = '0px';
      tipEl.classList.add('zmd-tip--visible');
      placeFloating(tipEl, target.getBoundingClientRect(), placement, offset);
    };
    target.addEventListener('mouseenter', () => {
      clearTimeout(tipTimer);
      tipTimer = setTimeout(show, delay);
    });
    target.addEventListener('focus', () => {
      clearTimeout(tipTimer);
      tipTimer = setTimeout(show, delay);
    });
    for (const ev of ['mouseleave', 'blur', 'mousedown']) target.addEventListener(ev, hideTip);
    return {
      refresh() {
        if (tipOwner === target) show();
      },
      hide: hideTip,
    };
  }
  window.addEventListener('scroll', hideTip, { passive: true, capture: true });

  /* -------------------------------------------------------------- toast */
  let toastHost = null;

  /**
   * Show a toast. Only one toast is visible at a time; returns a handle to update it in place.
   *   opts: {theme, kind: 'info'|'success'|'error'|'progress', duration: ms (0 = sticky),
   *          progress: 0..1, action: {label, onClick}}
   */
  function toast(message, opts = {}) {
    if (!toastHost || !toastHost.isConnected) {
      toastHost = h('div', { className: 'zmd-toasts', attrs: { 'aria-live': 'polite' } });
      (document.body || document.documentElement).appendChild(toastHost);
    }
    toastHost.dataset.zmdTheme = themeOf(opts);
    toastHost.textContent = '';

    const text = h('span', { className: 'zmd-toast__text' });
    const bar = h('div', { className: 'zmd-toast__bar' }, h('div', { className: 'zmd-toast__fill' }));
    const actionBtn = h('button', { className: 'zmd-toast__action', type: 'button' });
    const el = h('div', { className: 'zmd-toast', attrs: { role: 'status' } }, text, actionBtn, bar);
    toastHost.appendChild(el);
    isolate(actionBtn, () => current.action && current.action.onClick && current.action.onClick());

    let timer = 0;
    let current = {};
    const handle = {
      update(msg, o = {}) {
        current = { ...current, ...o };
        if (msg != null) text.textContent = msg;
        el.dataset.kind = current.kind || 'info';
        const hasProgress = typeof current.progress === 'number';
        bar.style.display = hasProgress ? '' : 'none';
        if (hasProgress) bar.firstChild.style.width = `${Math.max(0, Math.min(1, current.progress)) * 100}%`;
        if (current.action && current.action.label) {
          actionBtn.textContent = current.action.label;
          actionBtn.style.display = '';
        } else actionBtn.style.display = 'none';
        clearTimeout(timer);
        const duration = current.duration ?? (current.kind === 'progress' ? 0 : 3500);
        if (duration > 0) timer = setTimeout(handle.close, duration);
        return handle;
      },
      close() {
        clearTimeout(timer);
        el.classList.remove('zmd-toast--visible');
        setTimeout(() => el.remove(), 250);
      },
    };
    handle.update(message, opts);
    requestAnimationFrame(() => el.classList.add('zmd-toast--visible'));
    return handle;
  }

  /* --------------------------------------------------------------- menu */
  let openMenu = null;

  /**
   * Popup menu anchored to an element.
   *   items: [{label, sub?, icon?: SVGElement, disabled?, onSelect()} | {separator: true} | {header: 'Title'}]
   *   opts: {theme, placement: 'bottom-start' | 'bottom-end' | 'top-start' | ..., offset}
   * Returns {close()}.
   */
  function menu(anchor, items, opts = {}) {
    if (openMenu) openMenu.close();
    const { placement = 'bottom-start', offset = 6 } = opts;
    const el = h('div', { className: 'zmd-menu', attrs: { role: 'menu' } });
    el.dataset.zmdTheme = themeOf(opts);
    for (const item of items) {
      if (item.separator) {
        el.appendChild(h('div', { className: 'zmd-menu__sep', attrs: { role: 'separator' } }));
        continue;
      }
      if (item.header) {
        el.appendChild(h('div', { className: 'zmd-menu__header', text: item.header }));
        continue;
      }
      const row = h(
        'button',
        { className: 'zmd-menu__item', type: 'button', attrs: { role: 'menuitem' }, disabled: !!item.disabled },
        item.icon ? h('span', { className: 'zmd-menu__icon' }, item.icon) : null,
        h(
          'span',
          { className: 'zmd-menu__labels' },
          h('span', { className: 'zmd-menu__label', text: item.label }),
          item.sub ? h('span', { className: 'zmd-menu__sub', text: item.sub }) : null
        ),
        item.badge ? h('span', { className: 'zmd-menu__badge', text: item.badge }) : null
      );
      isolate(row, () => {
        api.close();
        if (typeof item.onSelect === 'function') item.onSelect();
      });
      el.appendChild(row);
    }
    isolate(el);
    (document.body || document.documentElement).appendChild(el);
    placeFloating(el, anchor.getBoundingClientRect(), placement, offset);
    requestAnimationFrame(() => el.classList.add('zmd-menu--visible'));

    const onDoc = (e) => {
      if (!el.contains(e.target) && !anchor.contains(e.target)) api.close();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') api.close();
    };
    const onScroll = (e) => {
      if (!el.contains(e.target)) api.close();
    };
    setTimeout(() => {
      document.addEventListener('pointerdown', onDoc, true);
      document.addEventListener('keydown', onKey, true);
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', api.close);
    }, 0);
    const api = {
      el,
      close() {
        if (openMenu === api) openMenu = null;
        document.removeEventListener('pointerdown', onDoc, true);
        document.removeEventListener('keydown', onKey, true);
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', api.close);
        el.classList.remove('zmd-menu--visible');
        setTimeout(() => el.remove(), 150);
      },
    };
    openMenu = api;
    return api;
  }

  /* ========================================================= page bridge */
  const OUT = 'zmd:hook-out';
  const IN = 'zmd:hook-in';
  const responseListeners = new Set();
  const pending = new Map();
  let seq = 0;

  function parseJSON(text) {
    if (text == null) return null;
    if (typeof text !== 'string') return text;
    let s = text.trim();
    s = s.replace(/^for\s*\(;;\);/, '').replace(/^\)\]\}'/, '').trim();
    if (!s || (s[0] !== '{' && s[0] !== '[')) return null;
    try {
      return JSON.parse(s);
    } catch (_) {
      // Newline-delimited JSON (e.g. Instagram streamed GraphQL with @defer).
      const parts = [];
      for (const line of s.split(/\r?\n/)) {
        const l = line.trim();
        if (!l || (l[0] !== '{' && l[0] !== '[')) continue;
        try {
          parts.push(JSON.parse(l));
        } catch (_) {
          /* ignore */
        }
      }
      return parts.length ? parts : null;
    }
  }

  document.addEventListener(OUT, (event) => {
    let msg;
    try {
      msg = JSON.parse(event.detail);
    } catch (_) {
      return;
    }
    if (!msg) return;
    if (msg.kind === 'response') {
      if (!responseListeners.size) return;
      const json = parseJSON(msg.body);
      if (json == null) return;
      for (const fn of responseListeners) {
        try {
          fn(msg.url, json, msg.body);
        } catch (e) {
          warn('response listener failed', e);
        }
      }
    } else if (msg.kind === 'rpc-result') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.result);
    }
  });

  /** Subscribe to API responses captured from the page: fn(url, parsedJson, rawText). */
  function onResponse(fn) {
    responseListeners.add(fn);
    return () => responseListeners.delete(fn);
  }

  function callPage(method, args = [], timeout = 30000) {
    return new Promise((resolve, reject) => {
      const id = `zmd-${Date.now().toString(36)}-${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Page call timed out: ${method}`));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      document.dispatchEvent(new CustomEvent(IN, { detail: JSON.stringify({ id, method, args }) }));
    });
  }

  const page = {
    call: callPage,
    /** fetch() executed by the page (same origin, page cookies). Resolves {ok, status, url, body}. */
    fetch: (url, opts = {}) => callPage('fetch', [url, opts]),
    /** fetch() by the page, parsed as JSON (throws on HTTP error). */
    async fetchJSON(url, opts = {}) {
      const res = await callPage('fetch', [url, opts]);
      if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'} for ${url}`);
      return parseJSON(res.body);
    },
    /** Read a JSON-serialisable page global by dotted path. */
    get: (path) => callPage('getGlobal', [path]),
    /** Call element[method](...args) in the page world and return the JSON-cloned result. */
    callElement: (selector, method, args = []) => callPage('callElement', [selector, method, args]),
    /** Call a global function by dotted path in the page world. */
    callGlobal: (path, args = []) => callPage('callGlobal', [path, args]),
  };

  /* ========================================================= background */
  // "Not delivered" errors only: retrying these can't cause a duplicate download.
  const notDelivered = (e) => /receiving end does not exist|could not establish connection|service worker (?:is )?(?:not )?(?:ready|registered|inactive)/i.test(String((e && e.message) || e));

  async function send(msg) {
    // The background is a non-persistent event page that Firefox stops after ~30 s idle (about:debugging
    // shows "Stopped"). Keep it awake while a long request runs (e.g. a fetch-mode download)…
    const keepAlive = setInterval(() => {
      try {
        ext.runtime.sendMessage({ type: 'zmd:ping' }).catch(() => {});
      } catch (_) {
        /* ignore */
      }
    }, 10000);
    try {
      let res;
      for (let attempt = 0; ; attempt++) {
        try {
          res = await ext.runtime.sendMessage(msg);
          break;
        } catch (e) {
          // …and give it a moment to start up again if it was stopped when we called.
          if (attempt < 3 && notDelivered(e)) {
            await sleep(300 * (attempt + 1));
            continue;
          }
          const m = (e && e.message) || String(e);
          // Chrome/Edge: the extension was reloaded/updated; this orphaned content script can't talk to it.
          throw new Error(/context invalidated/i.test(m) ? 'Extension was updated - reload the page' : m);
        }
      }
      if (!res) throw new Error('No response from background');
      if (res.ok === false) throw new Error(res.error || 'Background error');
      return res;
    } finally {
      clearInterval(keepAlive);
    }
  }

  /**
   * Download one or more files through the browser's download manager.
   *   items: [{url, filename, headers?: {Name: value}, via?: 'direct'|'fetch'|'ranged', size?}]
   *   ('fetch' = background fetch with cookies; 'ranged' = background fetch in HTTP Range chunks.)
   * Referer headers for the known CDNs are added automatically by the background script.
   * Resolves {ok, results:[{id}|{error}]}.
   */
  function download(items) {
    const list = (Array.isArray(items) ? items : [items]).filter((i) => i && i.url);
    if (!list.length) return Promise.reject(new Error('Nothing to download'));
    return send({ type: 'zmd:download', items: list });
  }

  /**
   * Cross-origin fetch performed by the background script (bypasses CORS, adds known Referers).
   *   as: 'json' | 'text'
   */
  async function bgFetch(url, options = {}, as = 'json') {
    const res = await send({ type: 'zmd:fetch', url, options, as });
    return res.data;
  }

  /**
   * Download a video-only + audio-only pair (fragmented or plain MP4) and save them merged as one .mp4.
   *   job: {video: {url, size?}, audio: {url, size?}, filename}
   *   onProgress({phase: 'download'|'merge'|'save', loaded, total, pct})
   * Returns a Promise (with .cancel()) that resolves when the merged file has been handed to the
   * download manager.
   */
  function mergeDownload(job, onProgress) {
    let port;
    let pinger = 0;
    let settled = false;
    const promise = new Promise((resolve, reject) => {
      port = ext.runtime.connect({ name: 'zmd-merge' });
      const finish = (fn, v) => {
        if (settled) return;
        settled = true;
        clearInterval(pinger);
        try {
          port.disconnect();
        } catch (_) {
          /* ignore */
        }
        fn(v);
      };
      port.onMessage.addListener((msg) => {
        if (!msg) return;
        if (msg.type === 'progress') onProgress && onProgress(msg);
        else if (msg.type === 'done') finish(resolve, msg);
        else if (msg.type === 'error') finish(reject, new Error(msg.error || 'Merge failed'));
      });
      port.onDisconnect.addListener(() => finish(reject, new Error('Background disconnected')));
      port.postMessage({ type: 'start', job });
      // Keep the (non-persistent) background page alive while the job runs.
      pinger = setInterval(() => {
        try {
          port.postMessage({ type: 'ping' });
          ext.runtime.sendMessage({ type: 'zmd:ping' }).catch(() => {});
        } catch (_) {
          /* ignore */
        }
      }, 10000);
    });
    promise.cancel = () => {
      try {
        port && port.postMessage({ type: 'cancel' });
      } catch (_) {
        /* ignore */
      }
    };
    return promise;
  }

  // Background -> tab notifications (e.g. a download that failed after it started).
  try {
    ext.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'zmd:notify') {
        toast(msg.text || t(msg.key || 'failed'), { kind: msg.kind || 'error' });
      }
    });
  } catch (_) {
    /* ignore */
  }

  /* ========================================================== utilities */
  /** Iterative deep walk over plain JSON. visit(node, key, parent) may return false to skip children. */
  function walk(root, visit, maxDepth = 80) {
    const stack = [[root, null, null, 0]];
    const seen = new Set();
    while (stack.length) {
      const [node, key, parent, depth] = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node) || depth > maxDepth) continue;
      seen.add(node);
      if (visit(node, key, parent) === false) continue;
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          const v = node[i];
          if (v && typeof v === 'object') stack.push([v, i, node, depth + 1]);
        }
      } else {
        for (const k of Object.keys(node)) {
          const v = node[k];
          if (v && typeof v === 'object') stack.push([v, k, node, depth + 1]);
        }
      }
    }
  }

  /** Make a string safe to use as (part of) a file name on Windows/macOS/Linux. */
  function sanitize(str, max = 80) {
    const s = String(str ?? '')
      .normalize('NFKC')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*​-‏‪-‮⁦-⁩﻿]+/g, ' ')
      .replace(/[\s_]+/g, (m) => (m.includes('_') ? '_' : ' '))
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, '');
    const cut = Array.from(s).slice(0, max).join('').trim();
    return cut || 'media';
  }

  /** filename(['x', 'user', '12345', 2], 'mp4') -> "x_user_12345_2.mp4" */
  function filename(parts, extension) {
    const base = parts
      .filter((p) => p !== null && p !== undefined && p !== '')
      .map((p) => sanitize(p, 60))
      .join('_');
    return `${sanitize(base, 150)}.${String(extension || 'bin').replace(/^\./, '')}`;
  }

  function extFromUrl(url, fallback = 'mp4') {
    try {
      const u = new URL(url, location.href);
      const fmt = u.searchParams.get('format');
      if (fmt && /^[a-z0-9]{2,5}$/i.test(fmt)) return fmt.toLowerCase();
      const m = u.pathname.match(/\.([a-z0-9]{2,5})$/i);
      if (m) return m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    } catch (_) {
      /* ignore */
    }
    return fallback;
  }

  /*
   * After the extension is reloaded/updated (about:debugging → Reload), Firefox kills the previous
   * content scripts but leaves the buttons they injected in open tabs: dead buttons whose handlers are
   * gone, which the new instance would otherwise mistake for its own and never replace. Everything we
   * inject carries a "zmd-" class (site nodes never do), so clear it before the site modules run.
   */
  ready(() => {
    for (const el of document.querySelectorAll('[class*="zmd-"]')) {
      if (el.classList.contains('zmd-ig-host')) el.classList.remove('zmd-ig-host'); // 1.0.0 tagged an IG node
      else if (el.isConnected) el.remove();
    }
  });

  globalThis.ZMD = Object.freeze({
    version: '1.0.5',
    ext,
    log,
    warn,
    // i18n
    t,
    addStrings,
    lang,
    // DOM
    h,
    svg,
    isolate,
    ready,
    observe,
    onUrlChange,
    waitFor,
    sleep,
    // widgets
    setTheme,
    tooltip,
    hideTooltip: hideTip,
    toast,
    menu,
    // bridge
    onResponse,
    page,
    parseJSON,
    // background
    send,
    download,
    bgFetch,
    mergeDownload,
    // utils
    walk,
    sanitize,
    filename,
    extFromUrl,
  });
})();
