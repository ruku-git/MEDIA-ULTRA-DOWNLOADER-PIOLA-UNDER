/*
 * Zen Media Downloader — background (Chromium MV3 service worker, Chrome / Edge).
 *
 * Same message protocol as the Firefox event page (see extension/background.js):
 *   {type: 'zmd:download', items: [{url, filename, headers?, via?: 'direct'|'fetch'|'ranged', size?}]} -> {ok, results}
 *   {type: 'zmd:fetch', url, options: {method, headers, body, credentials}, as: 'json'|'text'} -> {ok, status, data}
 *   {type: 'zmd:ping'} -> {ok}
 * Port 'zmd-merge':
 *   in  {type: 'start', job: {video: {url, size?}, audio: {url, size?}, filename}} | {type: 'cancel'} | {type: 'ping'}
 *   out {type: 'progress', phase, loaded, total, pct} | {type: 'done', downloadId, size} | {type: 'error', error, cancelled?}
 *
 * Chromium differences:
 *   - A service worker has no URL.createObjectURL, so everything that needs a Blob (fetch-to-save,
 *     ranged downloads, the MP4 merge) runs in an offscreen document (offscreen.js, reason BLOBS). It
 *     hands back a blob: URL, which is given to chrome.downloads.download and revoked afterwards.
 *   - No blocking webRequest: Referer / other forbidden headers are set with declarativeNetRequest
 *     session rules limited to extension-initiated requests (tabId -1 + initiator = this extension).
 *   - Async replies use sendResponse + `return true`.
 *   - The worker can be killed at any time: the watched-download map and blob URLs live in
 *     chrome.storage.session; content scripts keep it alive with pings while a job runs.
 */
'use strict';

const OFFSCREEN_PATH = 'offscreen.html';
const OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_PATH);
const SELF_ID = chrome.runtime.id;

/* ======================================================= request headers */

// Referer the CDNs expect (only applied to requests made by this extension).
const REFERERS = [
  {
    domains: [
      'tiktok.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com', 'tiktokv.com', 'tiktokv.us',
      'tiktokv.eu', 'byteoversea.com', 'ibytedtos.com', 'ibyteimg.com', 'muscdn.com',
    ],
    referer: 'https://www.tiktok.com/',
  },
  { domains: ['cdninstagram.com', 'fbcdn.net', 'instagram.com'], referer: 'https://www.instagram.com/' },
  { domains: ['twimg.com', 'x.com', 'twitter.com'], referer: 'https://x.com/' },
  { domains: ['googlevideo.com', 'youtube.com', 'ytimg.com'], referer: 'https://www.youtube.com/' },
];
const RESOURCE_TYPES = [
  'main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'image', 'other', 'script', 'stylesheet', 'font', 'ping',
];
// Only requests that do not come from a tab and were started by this extension.
const EXT_ONLY = { tabIds: [-1], initiatorDomains: [SELF_ID] };

// Headers fetch() is not allowed to set; injected through declarativeNetRequest instead.
const FORBIDDEN_HEADER = /^(referer|origin|user-agent|cookie|host|connection|sec-.*|proxy-.*)$/i;

let rulesReady = null;
function installRules() {
  if (!rulesReady) {
    rulesReady = (async () => {
      const addRules = REFERERS.map((r, i) => ({
        id: i + 1,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'set', value: r.referer }] },
        condition: { requestDomains: r.domains, resourceTypes: RESOURCE_TYPES, ...EXT_ONLY },
      }));
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: addRules.map((r) => r.id), addRules });
    })().catch((e) => {
      rulesReady = null;
      console.warn('[ZMD] could not install Referer rules:', errMsg(e));
    });
  }
  return rulesReady;
}

// Per-request header overrides (item.headers / bgFetch options) as short-lived, higher-priority
// session rules matching that exact URL.
const RULE_TTL = 10 * 60 * 1000;
let ruleSeq = 0;
async function setOverrides(url, headers) {
  const entries = Object.entries(headers || {}).filter(([, v]) => v != null);
  if (!entries.length) return;
  await installRules();
  const id = 1000 + ((Date.now() * 7 + ++ruleSeq) % 1000000000);
  const rule = {
    id,
    priority: 2,
    action: {
      type: 'modifyHeaders',
      requestHeaders: entries.map(([header, value]) => ({ header: header.toLowerCase(), operation: 'set', value: String(value) })),
    },
    condition: { urlFilter: `|${url}|`, resourceTypes: RESOURCE_TYPES, ...EXT_ONLY },
  };
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id], addRules: [rule] });
    setTimeout(() => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {}), RULE_TTL);
  } catch (e) {
    // e.g. a header Chrome refuses to modify: carry on without it.
    console.warn('[ZMD] header override not applied:', errMsg(e));
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  // Fresh install/update: drop stale per-URL rules, (re)create the Referer rules.
  try {
    const old = await chrome.declarativeNetRequest.getSessionRules();
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old.map((r) => r.id) });
  } catch (_) {
    /* ignore */
  }
  rulesReady = null;
  installRules();
});
chrome.runtime.onStartup.addListener(() => installRules());
installRules(); // every worker start (idempotent)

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function notify(tabId, key, text) {
  if (tabId == null || tabId < 0) return;
  chrome.tabs.sendMessage(tabId, { type: 'zmd:notify', key, text, kind: 'error' }).catch(() => {});
}

async function fetchRetry(url, init, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status >= 500 && i < tries - 1) lastErr = new Error(`HTTP ${res.status}`);
      else return res;
    } catch (e) {
      lastErr = e;
    }
    await sleep(600 * (i + 1));
  }
  throw lastErr;
}

/* ====================================================== offscreen document */

let creatingOffscreen = null;

async function hasOffscreen() {
  try {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [OFFSCREEN_URL] });
    return ctx.length > 0;
  } catch (_) {
    return false;
  }
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['BLOBS'],
        justification: 'Assemble downloaded media into Blobs (blob: URLs) and merge video and audio before saving.',
      })
      .catch((e) => {
        // Another caller (or a previous worker instance) created it first: that's fine.
        if (!/single offscreen|only one offscreen/i.test(errMsg(e))) throw e;
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

/** Send a command to the offscreen document, creating it first and retrying while it boots. */
async function offSend(msg) {
  await ensureOffscreen();
  let lastErr;
  for (let i = 0; i < 8; i++) {
    try {
      const res = await chrome.runtime.sendMessage(msg);
      if (res) return res;
      lastErr = new Error('No response from offscreen document');
    } catch (e) {
      lastErr = e;
      if (!/receiving end does not exist|could not establish connection/i.test(errMsg(e))) throw e;
    }
    await sleep(150 * (i + 1));
  }
  throw lastErr;
}

const offJobs = new Map(); // jobId -> {resolve, reject, onProgress}
let jobSeq = 0;

/**
 * Run a job in the offscreen document: {kind: 'blob', url, ranged, size, credentials} or
 * {kind: 'merge', video: {url, size}, audio: {url, size}}. Resolves {blobUrl, size}.
 * Completion arrives as a separate 'zmd-off:done' message (no long-lived message channel).
 */
function offJob(spec, { onProgress, signal } = {}) {
  const jobId = `j${Date.now().toString(36)}${++jobSeq}`;
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('cancelled'));
    let onAbort = null;
    const settle = (fn) => (v) => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      offJobs.delete(jobId);
      fn(v);
    };
    offJobs.set(jobId, { resolve: settle(resolve), reject: settle(reject), onProgress });
    if (signal) {
      onAbort = () => {
        offSend({ type: 'zmd-off:cancel', jobId }).catch(() => {});
        const job = offJobs.get(jobId);
        if (job) job.reject(new Error('cancelled'));
      };
      signal.addEventListener('abort', onAbort);
    }
    offSend({ type: 'zmd-off:start', jobId, spec }).then(
      (res) => {
        if (!res.ok) {
          const job = offJobs.get(jobId);
          if (job) job.reject(new Error(res.error || 'Offscreen job failed to start'));
        }
      },
      (e) => {
        const job = offJobs.get(jobId);
        if (job) job.reject(e);
      }
    );
  });
}

function revokeBlob(url) {
  if (url) offSend({ type: 'zmd-off:revoke', url }).catch(() => {});
}

function handleOffscreenEvent(msg) {
  const job = offJobs.get(msg.jobId);
  switch (msg.type) {
    case 'zmd-off:progress':
      if (job && job.onProgress) job.onProgress(msg);
      break;
    case 'zmd-off:done':
      if (!job) {
        revokeBlob(msg.blobUrl); // the worker restarted and nobody is waiting any more
      } else if (msg.ok) {
        job.resolve({ blobUrl: msg.blobUrl, size: msg.size });
      } else {
        job.reject(new Error(msg.error || 'Offscreen job failed'));
      }
      break;
    default:
      break; // 'zmd-off:hb' (heartbeat) only exists to keep this worker alive
  }
}

/* ============================================================ downloads */

const watched = new Map(); // downloadId -> {item, tabId}
const blobUrls = new Map(); // downloadId -> blob URL held by the offscreen document

async function sessionSet(obj) {
  try {
    await chrome.storage.session.set(obj);
  } catch (_) {
    /* storage.session unavailable */
  }
}
async function sessionGet(key) {
  try {
    return (await chrome.storage.session.get(key))[key] || null;
  } catch (_) {
    return null;
  }
}
async function sessionRemove(key) {
  try {
    await chrome.storage.session.remove(key);
  } catch (_) {
    /* ignore */
  }
}

async function remember(id, entry) {
  watched.set(id, entry);
  await sessionSet({ [`w${id}`]: entry });
}
async function recall(id) {
  return watched.get(id) || sessionGet(`w${id}`);
}
async function forget(id) {
  watched.delete(id);
  await sessionRemove(`w${id}`);
}

/** Hand a blob: URL (owned by the offscreen document) to the download manager. */
async function saveBlobUrl(blobUrl, filename) {
  try {
    const id = await chrome.downloads.download({
      url: blobUrl,
      filename: cleanFilename(filename),
      conflictAction: 'uniquify',
      saveAs: false,
    });
    blobUrls.set(id, blobUrl);
    await sessionSet({ [`b${id}`]: blobUrl });
    return { id };
  } catch (e) {
    revokeBlob(blobUrl);
    throw e;
  }
}

async function fetchAndSave(item) {
  await setOverrides(item.url, item.headers);
  const { blobUrl, size } = await offJob({ kind: 'blob', url: item.url, credentials: 'include' });
  if (!size) {
    revokeBlob(blobUrl);
    throw new Error('Empty response');
  }
  return saveBlobUrl(blobUrl, item.filename);
}

async function downloadOne(item, tabId) {
  const entry = { url: String(item.url), filename: cleanFilename(item.filename), headers: item.headers || null };
  await setOverrides(entry.url, entry.headers);
  if (item.via === 'ranged') {
    // Chunked Range requests (googlevideo throttles long plain GETs).
    const { blobUrl, size } = await offJob({ kind: 'blob', url: entry.url, ranged: true, size: Number(item.size) || 0 });
    if (!size) {
      revokeBlob(blobUrl);
      throw new Error('Empty response');
    }
    return saveBlobUrl(blobUrl, entry.filename);
  }
  if (item.via !== 'fetch' && /^https?:/i.test(entry.url)) {
    await installRules();
    try {
      const id = await chrome.downloads.download({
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

chrome.downloads.onChanged.addListener(async (delta) => {
  const state = delta.state && delta.state.current;
  if (!state || state === 'in_progress') return;

  const blobUrl = blobUrls.get(delta.id) || (await sessionGet(`b${delta.id}`));
  if (blobUrl) {
    blobUrls.delete(delta.id);
    await sessionRemove(`b${delta.id}`);
    setTimeout(() => revokeBlob(blobUrl), 5000);
  }

  const entry = await recall(delta.id);
  if (!entry) return;
  await forget(delta.id);
  if (state !== 'interrupted') return;

  // A direct download failed (403 without cookies/Referer, expired URL, …): retry via fetch.
  let error = (delta.error && delta.error.current) || '';
  try {
    const [info] = await chrome.downloads.search({ id: delta.id });
    if (info && info.error) error = info.error;
  } catch (_) {
    /* ignore */
  }
  if (/USER_CANCELED|USER_SHUTDOWN|FILE_/.test(error)) return;
  try {
    await chrome.downloads.erase({ id: delta.id });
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
  await installRules();
  await setOverrides(url, special);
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
  await setOverrides(video.url, video.headers);
  await setOverrides(audio.url, audio.headers);

  const { blobUrl, size } = await offJob(
    {
      kind: 'merge',
      video: { url: video.url, size: Number(video.size) || 0 },
      audio: { url: audio.url, size: Number(audio.size) || 0 },
    },
    {
      signal,
      onProgress: (m) => post({ type: 'progress', phase: m.phase, loaded: m.loaded, total: m.total, pct: m.pct }),
    }
  );
  if (signal.aborted) {
    revokeBlob(blobUrl);
    throw new Error('cancelled');
  }
  post({ type: 'progress', phase: 'save', loaded: size, total: size, pct: 100 });
  const { id } = await saveBlobUrl(blobUrl, filename || 'video.mp4');
  return { downloadId: id, size };
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'zmd-merge') return;
  if (port.sender && port.sender.id !== SELF_ID) return;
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
    if (msg.type !== 'start' || started) return; // 'ping' just keeps the worker alive
    started = true;
    runMerge(msg.job, ctrl.signal, post)
      .then((res) => post({ type: 'done', ...res }))
      .catch((e) => post({ type: 'error', error: ctrl.signal.aborted ? 'cancelled' : errMsg(e), cancelled: ctrl.signal.aborted }));
  });
});

/* ============================================================= messages */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  if (sender && sender.id && sender.id !== SELF_ID) return false;

  if (msg.type.startsWith('zmd-off:')) {
    if (sender && sender.url && sender.url.startsWith(OFFSCREEN_URL)) handleOffscreenEvent(msg);
    return false;
  }
  if (!msg.type.startsWith('zmd:')) return false;

  const tabId = sender && sender.tab ? sender.tab.id : -1;
  const reply = (promise) => {
    promise.then(sendResponse, (e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true; // keep the channel open for the async response
  };
  switch (msg.type) {
    case 'zmd:ping':
      sendResponse({ ok: true });
      return false;
    case 'zmd:download':
      return reply(handleDownload(msg.items, tabId));
    case 'zmd:fetch':
      return reply(handleFetch(msg));
    default:
      return false;
  }
});
