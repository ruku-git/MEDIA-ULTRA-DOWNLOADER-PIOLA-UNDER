/*
 * Zen Media Downloader — background (Firefox MV3 event page).
 *
 * Messages (from content/common.js):
 *   {type: 'zmd:download', items: [{url, filename, headers?, via?: 'direct'|'fetch'}]} -> {ok, results}
 *   {type: 'zmd:fetch', url, options: {method, headers, body, credentials}, as: 'json'|'text'} -> {ok, status, data}
 *   {type: 'zmd:ping'} -> {ok}
 * Port 'zmd-merge':
 *   in  {type: 'start', job: {video: {url, size?}, audio: {url, size?}, filename}} | {type: 'cancel'} | {type: 'ping'}
 *   out {type: 'progress', phase, loaded, total, pct} | {type: 'done', downloadId, size} | {type: 'error', error}
 */
'use strict';

const ext = globalThis.browser || globalThis.chrome;
const EXT_ORIGIN = ext.runtime.getURL('');
const HOST_PATTERNS = ext.runtime.getManifest().host_permissions;

/* ======================================================= request headers */

// Referer the CDNs expect (only applied to requests made by this extension).
const REFERERS = [
  {
    re: /(^|\.)(tiktok\.com|tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|tiktokv\.com|tiktokv\.us|tiktokv\.eu|byteoversea\.com|ibytedtos\.com|ibyteimg\.com|muscdn\.com)$/,
    referer: 'https://www.tiktok.com/',
  },
  { re: /(^|\.)(cdninstagram\.com|fbcdn\.net|instagram\.com)$/, referer: 'https://www.instagram.com/' },
  { re: /(^|\.)(twimg\.com|x\.com|twitter\.com)$/, referer: 'https://x.com/' },
  { re: /(^|\.)(googlevideo\.com|youtube\.com|ytimg\.com)$/, referer: 'https://www.youtube.com/' },
];

// Headers fetch() is not allowed to set; injected through webRequest instead.
const FORBIDDEN_HEADER = /^(referer|origin|user-agent|cookie|host|connection|sec-.*|proxy-.*)$/i;
const overrides = new Map(); // url -> {lowercased header: value}

function setOverrides(url, headers) {
  const special = {};
  for (const [k, v] of Object.entries(headers || {})) if (v != null) special[k.toLowerCase()] = String(v);
  if (!Object.keys(special).length) return;
  overrides.set(url, special);
  setTimeout(() => overrides.delete(url), 10 * 60 * 1000);
}

ext.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.originUrl && !details.originUrl.startsWith(EXT_ORIGIN)) return undefined;
    let host;
    try {
      host = new URL(details.url).hostname;
    } catch (_) {
      return undefined;
    }
    const set = {};
    const rule = REFERERS.find((r) => r.re.test(host));
    if (rule) set.referer = rule.referer;
    const ov = overrides.get(details.url);
    if (ov) Object.assign(set, ov);
    if (!Object.keys(set).length) return undefined;
    const requestHeaders = details.requestHeaders.filter((h) => !(h.name.toLowerCase() in set));
    for (const [name, value] of Object.entries(set)) requestHeaders.push({ name, value });
    return { requestHeaders };
  },
  { urls: HOST_PATTERNS, tabId: -1 },
  ['blocking', 'requestHeaders']
);

/* ============================================================ utilities */

function cleanFilename(name) {
  const segs = String(name || 'download')
    .split(/[\\/]+/)
    .map((s) =>
      s
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, '_')
        .replace(/^[.\s]+|[.\s]+$/g, '')
        .slice(0, 180)
        .trim()
    )
    .filter((s) => s && s !== '.' && s !== '..')
    .map((s) => (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) ? `_${s}` : s));
  return segs.join('/') || 'download';
}

const errMsg = (e) => String((e && e.message) || e || 'Unknown error');

function notify(tabId, key, text) {
  if (tabId == null || tabId < 0) return;
  ext.tabs.sendMessage(tabId, { type: 'zmd:notify', key, text, kind: 'error' }).catch(() => {});
}

async function fetchRetry(url, init, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status >= 500 && i < tries - 1) {
        lastErr = new Error(`HTTP ${res.status}`);
      } else {
        return res;
      }
    } catch (e) {
      if (init && init.signal && init.signal.aborted) throw e;
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 600 * (i + 1)));
  }
  throw lastErr;
}

/** Read a Response body into Blob pieces, reporting bytes as they arrive. */
async function readBody(res, onChunk) {
  const pieces = [];
  let pending = [];
  let pendingBytes = 0;
  const flush = () => {
    if (pending.length) pieces.push(new Blob(pending));
    pending = [];
    pendingBytes = 0;
  };
  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending.push(value);
      pendingBytes += value.byteLength;
      onChunk(value.byteLength);
      if (pendingBytes >= 8 * 1024 * 1024) flush();
    }
  } else {
    const buf = new Uint8Array(await res.arrayBuffer());
    pending.push(buf);
    onChunk(buf.byteLength);
  }
  flush();
  return pieces;
}

/**
 * Download a URL into a Blob.
 *   ranged: use HTTP Range requests in chunks (needed for googlevideo to avoid throttling).
 */
async function fetchToBlob(url, { signal, onProgress, ranged = false, size = 0, credentials = 'include', chunkSize = 8 * 1024 * 1024 } = {}) {
  let loaded = 0;
  let total = size || 0;
  let type = '';
  const progress = (n) => {
    loaded += n;
    if (onProgress) onProgress(loaded, total);
  };

  if (!ranged) {
    const res = await fetchRetry(url, { credentials, cache: 'no-store', signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    type = res.headers.get('content-type') || '';
    total = Number(res.headers.get('content-length')) || total;
    if (/text\/html/i.test(type)) throw new Error('Server returned a web page instead of media');
    const pieces = await readBody(res, progress);
    return new Blob(pieces, { type });
  }

  const pieces = [];
  let start = 0;
  for (;;) {
    const end = (total ? Math.min(start + chunkSize, total) : start + chunkSize) - 1;
    const res = await fetchRetry(url, {
      credentials: 'omit',
      cache: 'no-store',
      signal,
      headers: { Range: `bytes=${start}-${end}` },
    });
    if (res.status === 416 && total && start >= total) break;
    if (res.status === 200) {
      // Server ignored the Range header: this response is the whole file.
      pieces.length = 0;
      loaded = 0;
      total = Number(res.headers.get('content-length')) || total;
      type = res.headers.get('content-type') || type;
      pieces.push(...(await readBody(res, progress)));
      break;
    }
    if (res.status !== 206) throw new Error(`HTTP ${res.status}`);
    const cr = res.headers.get('content-range') || '';
    const m = cr.match(/\/(\d+)\s*$/);
    if (m) total = Number(m[1]);
    type = type || res.headers.get('content-type') || '';
    let got = 0;
    pieces.push(...(await readBody(res, (n) => {
      got += n;
      progress(n);
    })));
    if (!got) break;
    start += got;
    if (total ? start >= total : got < end - (start - got) + 1) break;
  }
  return new Blob(pieces, { type });
}

/* ============================================================ downloads */

const blobUrls = new Map(); // downloadId -> object URL
const watched = new Map(); // downloadId -> {item, tabId}

async function remember(id, entry) {
  watched.set(id, entry);
  try {
    await ext.storage.session.set({ [`w${id}`]: entry });
  } catch (_) {
    /* storage.session unavailable */
  }
}
async function recall(id) {
  if (watched.has(id)) return watched.get(id);
  try {
    const key = `w${id}`;
    const got = await ext.storage.session.get(key);
    return got[key] || null;
  } catch (_) {
    return null;
  }
}
async function forget(id) {
  watched.delete(id);
  try {
    await ext.storage.session.remove(`w${id}`);
  } catch (_) {
    /* ignore */
  }
}

async function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  try {
    const id = await ext.downloads.download({ url, filename: cleanFilename(filename), conflictAction: 'uniquify', saveAs: false });
    blobUrls.set(id, url);
    return { id };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

async function fetchAndSave(item) {
  if (item.headers) setOverrides(item.url, item.headers);
  const blob = await fetchToBlob(item.url, {});
  if (!blob.size) throw new Error('Empty response');
  return saveBlob(blob, item.filename);
}

async function downloadOne(item, tabId) {
  const entry = { url: String(item.url), filename: cleanFilename(item.filename), headers: item.headers || null };
  if (entry.headers) setOverrides(entry.url, entry.headers);
  if (item.via === 'ranged') {
    // Chunked Range requests (googlevideo throttles long plain GETs).
    const blob = await fetchToBlob(entry.url, { ranged: true, size: Number(item.size) || 0 });
    if (!blob.size) throw new Error('Empty response');
    return saveBlob(blob, entry.filename);
  }
  if (item.via !== 'fetch' && /^https?:/i.test(entry.url)) {
    try {
      const id = await ext.downloads.download({
        url: entry.url,
        filename: entry.filename,
        conflictAction: 'uniquify',
        saveAs: false,
      });
      await remember(id, { item: entry, tabId });
      return { id };
    } catch (e) {
      console.warn('[ZMD] direct download refused, falling back to fetch:', errMsg(e));
    }
  }
  return fetchAndSave(entry);
}

async function handleDownload(items, tabId) {
  if (!Array.isArray(items) || !items.length) throw new Error('Nothing to download');
  const results = [];
  for (const item of items) {
    try {
      results.push(await downloadOne(item, tabId));
    } catch (e) {
      results.push({ error: errMsg(e) });
    }
  }
  const ok = results.some((r) => r.id != null);
  return ok ? { ok: true, results } : { ok: false, error: results[0].error, results };
}

ext.downloads.onChanged.addListener(async (delta) => {
  const state = delta.state && delta.state.current;
  if (!state || state === 'in_progress') return;

  if (blobUrls.has(delta.id)) {
    const url = blobUrls.get(delta.id);
    blobUrls.delete(delta.id);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  const entry = await recall(delta.id);
  if (!entry) return;
  await forget(delta.id);
  if (state !== 'interrupted') return;

  // A direct download failed (403 without cookies/Referer, expired URL, …): retry via fetch.
  let error = (delta.error && delta.error.current) || '';
  try {
    const [info] = await ext.downloads.search({ id: delta.id });
    if (info && info.error) error = info.error;
  } catch (_) {
    /* ignore */
  }
  if (/USER_CANCELED|USER_SHUTDOWN|FILE_/.test(error)) return;
  try {
    await ext.downloads.erase({ id: delta.id });
  } catch (_) {
    /* ignore */
  }
  try {
    await fetchAndSave(entry.item);
  } catch (e) {
    console.warn('[ZMD] fallback download failed:', errMsg(e));
    notify(entry.tabId, 'failed');
  }
});

/* ================================================================ fetch */

async function handleFetch({ url, options = {}, as = 'json' }) {
  const { headers = {}, method = 'GET', body, credentials = 'omit' } = options;
  const normal = {};
  const special = {};
  for (const [k, v] of Object.entries(headers)) (FORBIDDEN_HEADER.test(k) ? special : normal)[k] = v;
  setOverrides(url, special);
  const res = await fetchRetry(url, { method, headers: normal, body, credentials, cache: 'no-store' }, 2);
  const text = await res.text();
  let data = text;
  if (as === 'json') {
    try {
      data = JSON.parse(text.replace(/^for\s*\(;;\);/, '').replace(/^\)\]\}'/, ''));
    } catch (_) {
      data = null;
    }
  }
  if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}`, data };
  return { ok: true, status: res.status, data };
}

/* ================================================================ merge */

async function runMerge(job, signal, post) {
  const { video, audio, filename } = job || {};
  if (!video || !video.url || !audio || !audio.url) throw new Error('Invalid merge job');
  if (typeof MP4Merge === 'undefined') throw new Error('Merger not loaded');
  if (video.headers) setOverrides(video.url, video.headers);
  if (audio.headers) setOverrides(audio.url, audio.headers);

  let vLoaded = 0;
  let aLoaded = 0;
  let vTotal = Number(video.size) || 0;
  let aTotal = Number(audio.size) || 0;
  let last = 0;
  const report = (force) => {
    const now = Date.now();
    if (!force && now - last < 250) return;
    last = now;
    const loaded = vLoaded + aLoaded;
    const total = vTotal + aTotal;
    post({
      type: 'progress',
      phase: 'download',
      loaded,
      total,
      pct: total ? Math.min(100, Math.floor((loaded / total) * 100)) : null,
    });
  };

  const [vBlob, aBlob] = await Promise.all([
    fetchToBlob(video.url, {
      ranged: true,
      size: vTotal,
      signal,
      onProgress: (l, t) => {
        vLoaded = l;
        if (t) vTotal = t;
        report();
      },
    }),
    fetchToBlob(audio.url, {
      ranged: true,
      size: aTotal,
      signal,
      onProgress: (l, t) => {
        aLoaded = l;
        if (t) aTotal = t;
        report();
      },
    }),
  ]);
  report(true);
  if (signal.aborted) throw new Error('cancelled');

  post({ type: 'progress', phase: 'merge', loaded: vLoaded + aLoaded, total: vTotal + aTotal, pct: 100 });
  // YouTube's 1440p/2160p streams are VP9 in WebM (+ Opus audio); everything else is MP4.
  const webm = typeof WebMMerge !== 'undefined' && (await WebMMerge.isWebM(vBlob));
  const merged = webm ? await WebMMerge.merge(vBlob, aBlob) : await MP4Merge.merge(vBlob, aBlob);
  if (signal.aborted) throw new Error('cancelled');

  post({ type: 'progress', phase: 'save', loaded: merged.size, total: merged.size, pct: 100 });
  const { id } = await saveBlob(merged, filename || 'video.mp4');
  return { downloadId: id, size: merged.size };
}

ext.runtime.onConnect.addListener((port) => {
  if (port.name !== 'zmd-merge') return;
  const ctrl = new AbortController();
  let closed = false;
  let started = false;
  const post = (m) => {
    if (closed) return;
    try {
      port.postMessage(m);
    } catch (_) {
      /* ignore */
    }
  };
  port.onDisconnect.addListener(() => {
    closed = true;
    ctrl.abort();
  });
  port.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'cancel') {
      ctrl.abort();
      post({ type: 'error', error: 'cancelled', cancelled: true });
      return;
    }
    if (msg.type !== 'start' || started) return;
    started = true;
    runMerge(msg.job, ctrl.signal, post)
      .then((res) => post({ type: 'done', ...res }))
      .catch((e) => post({ type: 'error', error: ctrl.signal.aborted ? 'cancelled' : errMsg(e), cancelled: ctrl.signal.aborted }));
  });
});

/* ============================================================= messages */

ext.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('zmd:')) return undefined;
  const tabId = sender && sender.tab ? sender.tab.id : -1;
  const fail = (e) => ({ ok: false, error: errMsg(e) });
  switch (msg.type) {
    case 'zmd:ping':
      return Promise.resolve({ ok: true });
    case 'zmd:download':
      return handleDownload(msg.items, tabId).catch(fail);
    case 'zmd:fetch':
      return handleFetch(msg).catch(fail);
    default:
      return undefined;
  }
});
