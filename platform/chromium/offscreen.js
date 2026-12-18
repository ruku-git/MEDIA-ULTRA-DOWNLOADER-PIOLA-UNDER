/*
 * Zen Media Downloader — offscreen document (Chromium).
 *
 * Service workers cannot create blob: URLs, so downloads that need a Blob run here:
 * fetch -> Blob (plain or HTTP-Range chunks), MP4 video+audio merge, blob: URL for chrome.downloads.
 * Only chrome.runtime is available in an offscreen document, so the service worker talks to us with:
 *   -> {type: 'zmd-off:start', jobId, spec: {kind: 'blob', url, ranged?, size?, credentials?}
 *                                        | {kind: 'merge', video: {url, size}, audio: {url, size}}}  (replied {ok})
 *   -> {type: 'zmd-off:cancel', jobId} | {type: 'zmd-off:revoke', url}
 *   <- {type: 'zmd-off:progress', jobId, phase, loaded, total, pct}
 *   <- {type: 'zmd-off:done', jobId, ok, blobUrl?, size?, error?}
 *   <- {type: 'zmd-off:hb'}   (heartbeat while a job runs, keeps the service worker awake)
 */
'use strict';

const errMsg = (e) => String((e && e.message) || e || 'Unknown error');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toBg = (msg) => chrome.runtime.sendMessage(msg).catch(() => {});

async function fetchRetry(url, init, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.status >= 500 && i < tries - 1) lastErr = new Error(`HTTP ${res.status}`);
      else return res;
    } catch (e) {
      if (init && init.signal && init.signal.aborted) throw e;
      lastErr = e;
    }
    await sleep(600 * (i + 1));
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

/** Download a URL into a Blob (ranged: HTTP Range chunks, needed for googlevideo). */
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

/* ------------------------------------------------------------------ jobs */

const jobs = new Map(); // jobId -> AbortController
let heartbeat = 0;

function syncHeartbeat() {
  if (jobs.size && !heartbeat) heartbeat = setInterval(() => toBg({ type: 'zmd-off:hb' }), 10000);
  else if (!jobs.size && heartbeat) {
    clearInterval(heartbeat);
    heartbeat = 0;
  }
}

async function runMerge(jobId, spec, signal) {
  const { video, audio } = spec;
  if (typeof MP4Merge === 'undefined') throw new Error('Merger not loaded');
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
    toBg({
      type: 'zmd-off:progress',
      jobId,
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
  toBg({ type: 'zmd-off:progress', jobId, phase: 'merge', loaded: vLoaded + aLoaded, total: vTotal + aTotal, pct: 100 });
  // YouTube's 1440p/2160p streams are VP9 in WebM (+ Opus audio); everything else is MP4.
  const webm = typeof WebMMerge !== 'undefined' && (await WebMMerge.isWebM(vBlob));
  const merged = webm ? await WebMMerge.merge(vBlob, aBlob) : await MP4Merge.merge(vBlob, aBlob);
  if (signal.aborted) throw new Error('cancelled');
  return merged;
}

async function runJob(jobId, spec) {
  const ctrl = new AbortController();
  jobs.set(jobId, ctrl);
  syncHeartbeat();
  try {
    let blob;
    if (spec.kind === 'merge') {
      blob = await runMerge(jobId, spec, ctrl.signal);
    } else if (spec.kind === 'blob') {
      blob = await fetchToBlob(spec.url, {
        signal: ctrl.signal,
        ranged: !!spec.ranged,
        size: Number(spec.size) || 0,
        credentials: spec.credentials || 'include',
      });
    } else {
      throw new Error(`Unknown job kind: ${spec.kind}`);
    }
    if (ctrl.signal.aborted) throw new Error('cancelled');
    const blobUrl = URL.createObjectURL(blob);
    toBg({ type: 'zmd-off:done', jobId, ok: true, blobUrl, size: blob.size });
  } catch (e) {
    toBg({ type: 'zmd-off:done', jobId, ok: false, error: ctrl.signal.aborted ? 'cancelled' : errMsg(e) });
  } finally {
    jobs.delete(jobId);
    syncHeartbeat();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('zmd-off:')) return false;
  if (sender.id !== chrome.runtime.id) return false;
  switch (msg.type) {
    case 'zmd-off:start':
      runJob(msg.jobId, msg.spec || {});
      sendResponse({ ok: true });
      return false;
    case 'zmd-off:cancel': {
      const ctrl = jobs.get(msg.jobId);
      if (ctrl) ctrl.abort();
      sendResponse({ ok: true });
      return false;
    }
    case 'zmd-off:revoke':
      try {
        URL.revokeObjectURL(msg.url);
      } catch (_) {
        /* ignore */
      }
      sendResponse({ ok: true });
      return false;
    default:
      return false; // our own outgoing 'progress' / 'done' / 'hb' messages are for the worker
  }
});
