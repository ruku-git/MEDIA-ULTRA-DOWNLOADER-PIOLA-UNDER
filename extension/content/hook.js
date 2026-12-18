/*
 * Zen Media Downloader — page-world hook (runs in the MAIN world at document_start).
 *
 * 1. Observes the page's own fetch / XMLHttpRequest traffic and forwards the bodies of
 *    API responses that may contain media info to the isolated content script.
 * 2. Exposes a tiny RPC so the content script can run things "as the page"
 *    (same-origin fetch with the user's cookies, read page globals, call player APIs).
 *
 * Messages travel as JSON strings inside CustomEvents on `document`, which crosses the
 * Firefox Xray boundary safely in both directions.
 */
(() => {
  'use strict';
  try {
    if (window.__zmdHooked) return;
    Object.defineProperty(window, '__zmdHooked', { value: true, configurable: false });
  } catch (_) {
    return;
  }

  const OUT = 'zmd:hook-out'; // MAIN -> ISOLATED
  const IN = 'zmd:hook-in'; // ISOLATED -> MAIN
  const MAX_BODY = 25 * 1024 * 1024;

  const RULES = [
    {
      host: /(^|\.)(x|twitter)\.com$/,
      urls: [
        /\/i\/api\/graphql\//,
        /\/i\/api\/2\//,
        /\/i\/api\/1\.1\//,
        /^https:\/\/api\.(x|twitter)\.com\/(graphql|1\.1|2)\//,
        /\/graphql\/[^/]+\/(TweetDetail|TweetResultByRestId)/,
      ],
    },
    {
      host: /(^|\.)instagram\.com$/,
      urls: [/\/graphql\/query/, /\/api\/graphql/, /\/api\/v1\//, /\/ajax\/bulk-route-definitions/],
    },
    {
      host: /(^|\.)tiktok\.com$/,
      urls: [/\/api\//, /\/aweme\//],
    },
    {
      host: /(^|\.)youtube\.com$/,
      urls: [/\/youtubei\/v1\/(player|next|reel|browse)/],
    },
  ];

  const rule = RULES.find((r) => r.host.test(location.hostname));
  if (!rule) return;

  const emit = (obj) => {
    try {
      document.dispatchEvent(new CustomEvent(OUT, { detail: JSON.stringify(obj) }));
    } catch (_) {
      /* ignore */
    }
  };

  const toUrl = (input) => {
    try {
      if (typeof input === 'string') return new URL(input, location.href).href;
      if (input instanceof URL) return input.href;
      if (input && typeof input.url === 'string') return new URL(input.url, location.href).href;
      return new URL(String(input), location.href).href;
    } catch (_) {
      return '';
    }
  };

  const wanted = (url) => !!url && rule.urls.some((re) => re.test(url));

  const looksTextual = (contentType) =>
    !contentType || /json|javascript|text|x-protobuf-json/i.test(contentType);

  /* ---------------------------------------------------------------- fetch */
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    try {
      window.fetch = new Proxy(nativeFetch, {
        apply(target, thisArg, args) {
          const promise = Reflect.apply(target, thisArg, args);
          try {
            const url = toUrl(args[0]);
            if (wanted(url)) {
              promise
                .then((res) => {
                  try {
                    if (!res || res.type === 'opaque') return;
                    if (!looksTextual(res.headers.get('content-type'))) return;
                    const clone = res.clone();
                    clone
                      .text()
                      .then((body) => {
                        if (body && body.length < MAX_BODY) {
                          emit({ kind: 'response', url: res.url || url, status: res.status, body });
                        }
                      })
                      .catch(() => {});
                  } catch (_) {
                    /* ignore */
                  }
                })
                .catch(() => {});
            }
          } catch (_) {
            /* ignore */
          }
          return promise;
        },
      });
    } catch (_) {
      /* ignore */
    }
  }

  /* ------------------------------------------------------ XMLHttpRequest */
  const XHR = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XHR) {
    const urls = new WeakMap();
    try {
      XHR.open = new Proxy(XHR.open, {
        apply(target, thisArg, args) {
          try {
            urls.set(thisArg, toUrl(args[1]));
          } catch (_) {
            /* ignore */
          }
          return Reflect.apply(target, thisArg, args);
        },
      });
      XHR.send = new Proxy(XHR.send, {
        apply(target, thisArg, args) {
          try {
            const url = urls.get(thisArg);
            if (wanted(url)) {
              thisArg.addEventListener('load', function onLoad() {
                try {
                  let body;
                  const rt = this.responseType;
                  if (rt === '' || rt === 'text') body = this.responseText;
                  else if (rt === 'json') body = JSON.stringify(this.response);
                  else return;
                  if (body && body.length < MAX_BODY) {
                    emit({ kind: 'response', url: this.responseURL || url, status: this.status, body });
                  }
                } catch (_) {
                  /* ignore */
                }
              });
            }
          } catch (_) {
            /* ignore */
          }
          return Reflect.apply(target, thisArg, args);
        },
      });
    } catch (_) {
      /* ignore */
    }
  }

  /* ----------------------------------------------------------------- RPC */
  const safeClone = (value) => {
    if (value === undefined) return null;
    const seen = new WeakSet();
    try {
      return JSON.parse(
        JSON.stringify(value, (k, v) => {
          if (typeof v === 'function') return undefined;
          if (typeof v === 'bigint') return v.toString();
          if (v && typeof v === 'object') {
            if (v instanceof Node || v === window) return undefined;
            if (seen.has(v)) return undefined;
            seen.add(v);
          }
          return v;
        })
      );
    } catch (_) {
      return null;
    }
  };

  const getPath = (root, path) => {
    let cur = root;
    for (const part of String(path).split('.')) {
      if (cur == null) return undefined;
      cur = cur[part];
    }
    return cur;
  };

  const methods = {
    ping: () => 'pong',

    /** Same-origin (or CORS) fetch performed by the page itself, with its cookies. */
    async fetch(url, opts = {}) {
      const res = await nativeFetch.call(window, url, opts);
      const body = await res.text();
      return { ok: res.ok, status: res.status, url: res.url, body };
    },

    /** Read a (JSON-serialisable) global, e.g. "ytInitialPlayerResponse" or "ytcfg.data_". */
    getGlobal(path) {
      return safeClone(getPath(window, path));
    },

    /** Call a method on a DOM element, e.g. ("#movie_player", "getPlayerResponse"). */
    callElement(selector, method, args = []) {
      const el = document.querySelector(selector);
      if (!el || typeof el[method] !== 'function') return null;
      return safeClone(el[method](...args));
    },

    /** Call a global function by path, e.g. ("ytcfg.get", ["INNERTUBE_API_KEY"]). */
    callGlobal(path, args = []) {
      const parts = String(path).split('.');
      const name = parts.pop();
      const owner = parts.length ? getPath(window, parts.join('.')) : window;
      if (!owner || typeof owner[name] !== 'function') return null;
      return safeClone(owner[name](...args));
    },
  };

  document.addEventListener(IN, async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.detail);
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.id !== 'string') return;
    const fn = methods[msg.method];
    try {
      if (!fn) throw new Error('Unknown method: ' + msg.method);
      const result = await fn(...(Array.isArray(msg.args) ? msg.args : []));
      emit({ kind: 'rpc-result', id: msg.id, result: result === undefined ? null : result });
    } catch (err) {
      emit({ kind: 'rpc-result', id: msg.id, error: String((err && err.message) || err) });
    }
  });
})();
