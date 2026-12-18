/*
 * Zen Media Downloader — YouTube module (www.youtube.com: /watch and /shorts/<id>).
 *
 * Adds a native-looking download button:
 *   - watch page: in the actions row, immediately left of the like/dislike segmented button
 *     (inserted as a sibling of #top-level-buttons-computed inside ytd-menu-renderer, so Polymer's
 *     own stamping of that container is never disturbed);
 *   - Shorts: at the top of the player's action column, above the like button.
 *
 * Stream URLs come from InnerTube /youtubei/v1/player called from the page (same origin, no
 * cookies) with clients that still return plain `url` fields. Every client's adaptive streams are
 * probed past the first megabyte, because clients without a PO token are served only the first
 * ~1 MB (verified live 2026-11-29 for ANDROID_VR / ANDROID / IOS).
 */
(() => {
  'use strict';
  const Z = globalThis.ZMD;
  if (!Z || globalThis.__zmdYouTubeLoaded) return;
  globalThis.__zmdYouTubeLoaded = true;

  /* ===================================================================== config */
  /**
   * InnerTube clients tried in order. Edit here when YouTube changes things.
   * Live check 2026-11-29 (visitorData required, credentials omitted):
   *   VISIONOS   -> OK, plain URLs, adaptive avc1/vp9 + m4a, full speed, no 1 MB cap.  <- primary
   *   ANDROID_VR -> OK + plain URLs, but adaptive capped at ~1 MB (403 after). 1.62.x/1.60.x: bot check.
   *   ANDROID    -> OK + plain URLs, adaptive capped, progressive itag 18 NOT capped.
   *   IOS        -> OK + plain URLs, adaptive capped.
   *   TVHTML5 / WEB / MWEB / WEB_EMBEDDED / *_SIMPLY* -> unplayable or ciphered (not usable).
   */
  const CLIENTS = [
    {
      name: 'VISIONOS',
      id: 101,
      version: '0.1',
      context: { deviceMake: 'Apple', deviceModel: 'RealityDevice14,1', osName: 'visionOS', osVersion: '1.3.21O771' },
    },
    {
      name: 'ANDROID_VR',
      id: 28,
      version: '1.65.10',
      context: {
        deviceMake: 'Oculus',
        deviceModel: 'Quest 3',
        androidSdkVersion: 32,
        osName: 'Android',
        osVersion: '12L',
        userAgent:
          'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
      },
    },
    {
      name: 'ANDROID',
      id: 3,
      version: '20.10.38',
      context: {
        androidSdkVersion: 30,
        osName: 'Android',
        osVersion: '11',
        userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip',
      },
    },
    {
      name: 'IOS',
      id: 5,
      version: '20.10.4',
      context: {
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82',
        userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
      },
    },
  ];

  const CACHE_TTL = 5 * 60 * 1000; // resolved formats per videoId (URLs themselves live ~6 h)
  const PROBE_AT = 1200000; // byte offset used to detect the ~1 MB "no PO token" cap
  const SINGLE_MAX = 40 * 1024 * 1024; // prefer a progressive file over merging only below this size

  Z.setTheme('youtube');
  Z.addStrings({
    en: {
      ytLoading: 'Getting qualities…',
      ytSaving: 'Saving…',
      ytLive: "Live streams can't be downloaded",
      ytUnavailable: "This video can't be downloaded",
    },
    es: {
      ytLoading: 'Obteniendo calidades…',
      ytSaving: 'Guardando…',
      ytLive: 'No se pueden descargar transmisiones en vivo',
      ytUnavailable: 'Este video no se puede descargar',
    },
    pt: {
      ytLoading: 'Obtendo qualidades…',
      ytSaving: 'Salvando…',
      ytLive: 'Não é possível baixar transmissões ao vivo',
      ytUnavailable: 'Este vídeo não pode ser baixado',
    },
    fr: {
      ytLoading: 'Récupération des qualités…',
      ytSaving: 'Enregistrement…',
      ytLive: 'Impossible de télécharger un direct',
      ytUnavailable: 'Cette vidéo ne peut pas être téléchargée',
    },
    de: {
      ytLoading: 'Qualitäten werden geladen…',
      ytSaving: 'Wird gespeichert…',
      ytLive: 'Livestreams können nicht heruntergeladen werden',
      ytUnavailable: 'Dieses Video kann nicht heruntergeladen werden',
    },
    it: {
      ytLoading: 'Recupero qualità…',
      ytSaving: 'Salvataggio…',
      ytLive: 'Non è possibile scaricare le dirette',
      ytUnavailable: 'Questo video non può essere scaricato',
    },
  });

  const t = Z.t;

  /* =============================================================== page config */
  let cfgPromise = null;

  const currentId = () => {
    const m = location.pathname.match(/^\/shorts\/([\w-]{11})/);
    return m ? m[1] : new URLSearchParams(location.search).get('v') || '';
  };

  function pageConfig() {
    if (!cfgPromise) {
      cfgPromise = (async () => {
        const get = (key) => Z.page.callGlobal('ytcfg.get', [key]).catch(() => null);
        // Without visitorData every client answers "Sign in to confirm you're not a bot" (verified
        // live), and at document_start / right after a navigation ytcfg may not have it yet: wait.
        const read = async () => {
          const [visitor, ctx] = await Promise.all([get('VISITOR_DATA'), get('INNERTUBE_CONTEXT')]);
          const client = (ctx && ctx.client) || {};
          let visitorData = visitor || client.visitorData || '';
          if (!visitorData) {
            const pr = await pagePlayerResponse(currentId()).catch(() => null);
            visitorData = (pr && pr.responseContext && pr.responseContext.visitorData) || '';
          }
          return {
            visitorData,
            hl: client.hl || document.documentElement.lang || 'en',
            gl: client.gl || 'US',
          };
        };
        const cfg = (await Z.waitFor(async () => {
          const c = await read();
          return c.visitorData ? c : null;
        }, 6000, 250)) || (await read());
        if (!cfg.visitorData) cfgPromise = null; // try again next time
        return cfg;
      })();
    }
    return cfgPromise;
  }

  /* ================================================================ InnerTube */
  const textOf = (v) => {
    if (!v) return '';
    if (typeof v === 'string') return v;
    if (v.simpleText) return v.simpleText;
    if (Array.isArray(v.runs)) return v.runs.map((r) => r.text || '').join('');
    return '';
  };

  function reasonOf(ps) {
    if (!ps) return '';
    const err = ps.errorScreen && ps.errorScreen.playerErrorMessageRenderer;
    return String(ps.reason || (err && (textOf(err.reason) || textOf(err.subreason))) || '').trim();
  }

  async function callPlayer(client, videoId, cfg) {
    const body = {
      context: {
        client: Object.assign(
          {
            clientName: client.name,
            clientVersion: client.version,
            hl: cfg.hl,
            gl: cfg.gl,
            visitorData: cfg.visitorData || undefined,
            utcOffsetMinutes: -new Date().getTimezoneOffset(),
          },
          client.context
        ),
      },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    };
    const res = await Z.page.fetch('/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      credentials: 'omit',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': String(client.id),
        'X-YouTube-Client-Version': client.version,
      },
      body: JSON.stringify(body),
    });
    if (!res || !res.ok) throw new Error(`player HTTP ${res ? res.status : '?'}`);
    return Z.parseJSON(res.body);
  }

  /** Flatten a player response into [{itag, url, kind:'muxed'|'video'|'audio', container, codecs, ...}]. */
  function normalize(pr) {
    const sd = (pr && pr.streamingData) || {};
    const out = [];
    const add = (list, muxed) => {
      for (const f of list || []) {
        if (!f || typeof f.url !== 'string' || !f.url) continue;
        const m = String(f.mimeType || '').match(/^(\w+)\/([\w-]+)(?:;\s*codecs="([^"]*)")?/);
        if (!m) continue;
        let size = Number(f.contentLength) || 0;
        if (!size) {
          try {
            size = Number(new URL(f.url).searchParams.get('clen')) || 0;
          } catch (_) {
            /* ignore */
          }
        }
        const label = f.qualityLabel || '';
        const q = parseInt(label, 10) || Math.min(f.width || 0, f.height || 0) || f.height || 0;
        out.push({
          itag: f.itag,
          url: f.url,
          kind: muxed ? 'muxed' : m[1],
          container: m[2],
          codecs: (m[3] || '').toLowerCase(),
          q,
          label: label || (q ? `${q}p` : ''),
          fps: f.fps || 0,
          bitrate: f.averageBitrate || f.bitrate || 0,
          size,
          durMs: Number(f.approxDurationMs) || 0,
          drc: !!f.isDrc,
          defaultTrack: !f.audioTrack || f.audioTrack.audioIsDefault !== false,
          channels: f.audioChannels || 2,
        });
      }
    };
    add(sd.formats, true);
    add(sd.adaptiveFormats, false);
    return out;
  }

  const estSize = (f, durSec) =>
    f.size || (f.bitrate && (f.durMs || durSec * 1000) ? Math.round((f.bitrate * (f.durMs || durSec * 1000)) / 8000) : 0);

  /** false when the stream is cut off after ~1 MB (no PO token); true when fine or unknown. */
  async function probe(f) {
    if (!f || (f.size && f.size < PROBE_AT + 4096)) return true;
    try {
      const res = await Z.page.fetch(`${f.url}&range=${PROBE_AT}-${PROBE_AT + 1023}`, { credentials: 'omit' });
      if (!res) return true;
      return res.ok || res.status === 416;
    } catch (_) {
      return true; // CORS / network oddity: don't block on an inconclusive probe
    }
  }

  function probeTarget(list) {
    const big = list.filter((f) => !f.size || f.size >= PROBE_AT + 4096);
    big.sort((a, b) => (a.size || 9e15) - (b.size || 9e15));
    return big.find((f) => /^(avc1|av01|mp4a)/.test(f.codecs)) || big[0] || null;
  }

  async function pagePlayerResponse(videoId) {
    const tries = [
      () => Z.page.callElement('#movie_player', 'getPlayerResponse'),
      () => Z.page.callElement('#shorts-player', 'getPlayerResponse'),
      () => Z.page.get('ytInitialPlayerResponse'),
    ];
    for (const fn of tries) {
      try {
        const pr = await fn();
        if (pr && pr.videoDetails && pr.videoDetails.videoId === videoId) return pr;
      } catch (_) {
        /* ignore */
      }
    }
    return null;
  }

  class UserError extends Error {}

  async function doResolve(videoId) {
    const cfg = await pageConfig().catch(() => ({ hl: 'en', gl: 'US', visitorData: '' }));
    let title = '';
    let duration = 0;
    let reason = '';
    let live = false;
    let progressiveOnly = null;

    const consider = async (pr, source) => {
      const vd = (pr && pr.videoDetails) || {};
      if (vd.videoId && vd.videoId !== videoId) return null;
      title = title || vd.title || '';
      duration = duration || Number(vd.lengthSeconds) || 0;
      const ps = (pr && pr.playabilityStatus) || {};
      if (ps.status !== 'OK') {
        if (!reason) reason = reasonOf(ps);
        return null;
      }
      if (vd.isLive || vd.isUpcoming || ps.liveStreamability) {
        live = true;
        return null;
      }
      const formats = normalize(pr);
      if (!formats.length) return null;
      const adaptive = formats.filter((f) => f.kind !== 'muxed');
      const muxed = formats.filter((f) => f.kind === 'muxed');
      const info = (list) => ({ videoId, title: title || vd.title || videoId, duration, source, formats: list });
      if (adaptive.length && (await probe(probeTarget(adaptive)))) {
        const muxOk = muxed.length ? await probe(muxed[0]) : false;
        Z.log('youtube: resolved via', source, formats.length, 'formats');
        return info(muxOk ? formats : adaptive);
      }
      Z.log('youtube: adaptive streams capped for', source);
      if (!progressiveOnly && muxed.length && (await probe(muxed[0]))) progressiveOnly = info(muxed);
      return null;
    };

    for (const client of CLIENTS) {
      let pr;
      try {
        pr = await callPlayer(client, videoId, cfg);
      } catch (e) {
        Z.log('youtube: client failed', client.name, e && e.message);
        continue;
      }
      const res = await consider(pr, client.name);
      if (res) return res;
      if (live) break;
    }
    if (!live) {
      const own = await pagePlayerResponse(videoId);
      if (own) {
        const res = await consider(own, 'page');
        if (res) return res;
      }
    }
    if (live) throw new UserError(t('ytLive'));
    if (progressiveOnly) return progressiveOnly;
    throw new UserError(reason || t('ytUnavailable'));
  }

  const cache = new Map();

  function resolve(videoId) {
    const hit = cache.get(videoId);
    if (hit && Date.now() - hit.at < CACHE_TTL) return hit.promise;
    const promise = doResolve(videoId);
    const entry = { at: Date.now(), promise };
    cache.set(videoId, entry);
    promise.catch(() => cache.get(videoId) === entry && cache.delete(videoId));
    for (const [k, v] of cache) if (Date.now() - v.at > CACHE_TTL) cache.delete(k);
    return promise;
  }

  /* ================================================================== options */
  function pickAudio(formats) {
    const list = formats.filter((f) => f.kind === 'audio' && f.container === 'mp4' && /^mp4a/.test(f.codecs) && !f.drc);
    const score = (f) => (f.defaultTrack ? 8 : 0) + (f.channels <= 2 ? 4 : 0) + (f.itag === 140 ? 2 : 0);
    list.sort((a, b) => score(b) - score(a) || b.bitrate - a.bitrate);
    return list[0] || null;
  }

  /** Best Opus/WebM audio, paired with VP9/WebM video (YouTube's only source above 1080p). */
  function pickAudioWebm(formats) {
    const list = formats.filter((f) => f.kind === 'audio' && f.container === 'webm' && /^opus/.test(f.codecs) && !f.drc);
    const score = (f) => (f.defaultTrack ? 8 : 0) + (f.channels <= 2 ? 4 : 0) + (f.itag === 251 ? 2 : 0);
    list.sort((a, b) => score(b) - score(a) || b.bitrate - a.bitrate);
    return list[0] || null;
  }

  function fmtSize(bytes) {
    if (!bytes) return '';
    const mb = bytes / 1048576;
    const nf = (n, d) => {
      try {
        return new Intl.NumberFormat(document.documentElement.lang || undefined, { maximumFractionDigits: d }).format(n);
      } catch (_) {
        return n.toFixed(d);
      }
    };
    if (mb >= 1024) return `${nf(mb / 1024, 1)} GB`;
    return `${nf(mb, mb >= 10 ? 0 : 1)} MB`;
  }

  const sizeBadge = (ext, bytes, exact) => [ext, bytes ? `${exact ? '' : '~'}${fmtSize(bytes)}` : ''].filter(Boolean).join(' · ');

  function buildOptions(info) {
    const { formats, duration } = info;
    const audio = pickAudio(formats);
    const best = new Map(); // quality (e.g. 1080) -> best video-only mp4
    for (const f of formats) {
      if (f.kind !== 'video' || f.container !== 'mp4' || !f.q) continue;
      const codec = /^avc1/.test(f.codecs) ? 2 : /^av01/.test(f.codecs) ? 1 : 0;
      if (!codec) continue; // skip vp9-in-mp4 oddities; webm is already excluded above
      const score = codec * 1e12 + f.fps * 1e9 + f.bitrate;
      const cur = best.get(f.q);
      if (!cur || score > cur.score) best.set(f.q, { f, score });
    }
    const muxed = formats.filter((f) => f.kind === 'muxed' && f.container === 'mp4' && f.q);
    const qualities = [...new Set([...best.keys(), ...muxed.map((m) => m.q)])].sort((a, b) => b - a);
    const opts = [];
    for (const q of qualities) {
      const v = best.has(q) ? best.get(q).f : null;
      const m = muxed.filter((x) => x.q === q).sort((a, b) => b.bitrate - a.bitrate)[0];
      const mSize = m ? estSize(m, duration) : 0;
      if (m && (!v || !audio || (mSize && mSize <= SINGLE_MAX))) {
        opts.push({ type: 'single', fmt: m, label: m.label, ext: 'mp4', size: mSize, exact: !!m.size });
      } else if (v && audio) {
        const size = estSize(v, duration) + estSize(audio, duration);
        opts.push({ type: 'merge', video: v, audio, label: v.label, ext: 'mp4', size, exact: !!(v.size && audio.size) });
      }
    }
    // Above the best MP4 quality (1440p, 4K, 8K) YouTube only serves VP9 in WebM: offer those too,
    // merged with Opus audio into a .webm (the background picks the WebM merger by sniffing).
    const opus = pickAudioWebm(formats);
    const maxMp4 = qualities.length ? qualities[0] : 0;
    const vp9 = new Map();
    for (const f of formats) {
      if (f.kind !== 'video' || f.container !== 'webm' || !/^vp0?9/.test(f.codecs) || !(f.q > maxMp4)) continue;
      const score = f.fps * 1e9 + f.bitrate;
      const cur = vp9.get(f.q);
      if (!cur || score > cur.score) vp9.set(f.q, { f, score });
    }
    if (opus) {
      const tag = (q) => (q >= 4320 ? ' 8K' : q >= 2160 ? ' 4K' : '');
      const high = [...vp9.keys()].sort((a, b) => b - a).map((q) => {
        const v = vp9.get(q).f;
        const size = estSize(v, duration) + estSize(opus, duration);
        return { type: 'merge', video: v, audio: opus, label: `${v.label}${tag(q)}`, ext: 'webm', size, exact: !!(v.size && opus.size) };
      });
      opts.unshift(...high);
    }
    if (audio) {
      opts.push({ type: 'audio', fmt: audio, label: t('audioOnly'), ext: 'm4a', size: estSize(audio, duration), exact: !!audio.size });
    }
    return opts;
  }

  const fileName = (title, suffix, ext) => Z.filename([Z.sanitize(title || 'YouTube', 52) + (suffix ? ` (${suffix})` : '')], ext);

  /* ================================================================ downloads */
  const jobs = new Map(); // videoId -> {phase, frac, toast, promise, cancelled}

  function jobText(job) {
    if (!job) return t('download');
    if (job.phase === 'merge') return t('merging');
    if (job.phase === 'save') return t('ytSaving');
    if (typeof job.frac === 'number') return t('downloadingPct', { pct: Math.round(job.frac * 100) });
    return t('preparing');
  }

  async function startSingle(videoId, info, opt) {
    const f = opt.fmt;
    // `&range=0-N` makes googlevideo serve the whole file at full speed (a plain GET is throttled).
    // Files over ~10 MB go through the background in Range chunks (long single GETs get throttled).
    const big = f.size > 10 * 1024 * 1024;
    const url = f.size && !big ? `${f.url}&range=0-${f.size - 1}` : f.url;
    const name = fileName(info.title, opt.type === 'audio' ? '' : opt.label, opt.ext);
    const job = { phase: 'start' };
    jobs.set(videoId, job);
    refreshAll();
    try {
      const res = await Z.download([big ? { url, filename: name, via: 'ranged', size: f.size } : { url, filename: name }]);
      const r = res && res.results && res.results[0];
      if (r && r.error) throw new Error(r.error);
      Z.toast(t('started'), { kind: 'success' });
    } catch (e) {
      Z.log('youtube: download failed', e);
      Z.toast(t('failed'), { kind: 'error' });
    } finally {
      jobs.delete(videoId);
      refreshAll();
    }
  }

  async function startMerge(videoId, info, opt) {
    const { video, audio } = opt;
    const name = fileName(info.title, opt.label, opt.ext || 'mp4');
    const job = { phase: 'download', frac: null, cancelled: false };
    jobs.set(videoId, job);
    const cancel = () => {
      job.cancelled = true;
      if (job.promise) job.promise.cancel();
    };
    job.showToast = () => {
      job.toast = Z.toast(jobText(job), {
        kind: 'progress',
        progress: job.phase === 'download' ? job.frac ?? 0 : 1,
        action: { label: t('cancel'), onClick: cancel },
      });
    };
    job.showToast();
    refreshAll();
    let last = 0;
    try {
      job.promise = Z.mergeDownload(
        {
          video: { url: video.url, size: video.size || undefined },
          audio: { url: audio.url, size: audio.size || undefined },
          filename: name,
        },
        (p) => {
          if (!p || job.cancelled) return;
          job.phase = p.phase || 'download';
          let frac = null;
          if (p.total > 0 && typeof p.loaded === 'number') frac = p.loaded / p.total;
          else if (typeof p.pct === 'number') frac = p.pct > 1 ? p.pct / 100 : p.pct;
          job.frac = frac == null ? null : Math.max(0, Math.min(1, frac));
          const now = Date.now();
          if (now - last < 120 && job.phase === 'download') return;
          last = now;
          job.toast.update(jobText(job), { progress: job.phase === 'download' ? job.frac ?? 0 : 1 });
          refreshAll();
        }
      );
      await job.promise;
      job.toast.update(t('done'), { kind: 'success', progress: null, action: null, duration: 4000 });
    } catch (e) {
      Z.log('youtube: merge failed', e);
      if (job.cancelled) job.toast.update(t('cancelled'), { kind: 'info', progress: null, action: null, duration: 3000 });
      else job.toast.update(t('failed'), { kind: 'error', progress: null, action: null, duration: 5000 });
    } finally {
      jobs.delete(videoId);
      refreshAll();
    }
  }

  function start(videoId, info, opt) {
    if (jobs.has(videoId)) return;
    if (opt.type === 'merge') startMerge(videoId, info, opt);
    else startSingle(videoId, info, opt);
  }

  /* =================================================================== icons */
  const RING = 2 * Math.PI * 9;
  const svgAttrs = (extra) =>
    Object.assign({ width: 24, height: 24, style: 'pointer-events:none;display:block;width:100%;height:100%' }, extra);

  // Outlined circle + arrow: same visual weight as YouTube's 24px outline icons, but clearly
  // different from Premium's native offline "Download" glyph (arrow over a bar).
  const downloadIcon = () =>
    Z.svg({
      viewBox: '0 0 24 24',
      attrs: svgAttrs({ class: 'zmd-yt-glyph' }),
      paths: [
        {
          d: 'M12 2C6.477 2 2 6.477 2 12s4.477 10 10 10 10-4.477 10-10S17.523 2 12 2Zm0 2a8 8 0 110 16 8 8 0 010-16Z',
          'fill-rule': 'evenodd',
        },
        'M12 6.5a1 1 0 00-1 1v6.086l-2.293-2.293a1 1 0 10-1.414 1.414L12 17.414l4.707-4.707a1 1 0 10-1.414-1.414L13 13.586V7.5a1 1 0 00-1-1Z',
      ],
    });

  const ringIcon = (frac) =>
    Z.svg({
      viewBox: '0 0 24 24',
      attrs: svgAttrs({ class: frac == null ? 'zmd-yt-ring zmd-spinning' : 'zmd-yt-ring' }),
      paths: [
        { tag: 'circle', cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, opacity: 0.25 },
        {
          tag: 'circle',
          cx: 12,
          cy: 12,
          r: 9,
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': 2,
          'stroke-linecap': 'round',
          'stroke-dasharray': `${(RING * (frac == null ? 0.28 : Math.max(0.02, frac))).toFixed(2)} ${RING.toFixed(2)}`,
          transform: 'rotate(-90 12 12)',
          class: 'zmd-yt-arc',
        },
      ],
    });

  /* ========================================================= button building */
  const SCHEMES = {
    camel: {
      btn: ['ytSpecButtonShapeNextHost', 'ytSpecButtonShapeNextTonal', 'ytSpecButtonShapeNextMono', 'ytSpecButtonShapeNextIconButton'],
      size: { M: 'ytSpecButtonShapeNextSizeM', L: 'ytSpecButtonShapeNextSizeL' },
      sizeRe: /^ytSpecButtonShapeNextSize/,
      strip: /Segmented|IconLeading|IconTrailing|Disabled|Focused|CallToAction|Filled|Outline|ShapeNextText$/,
      bvm: 'ytSpecButtonViewModelHost',
      icon: 'ytSpecButtonShapeNextIcon',
      iconWrap: 'ytIconWrapperHost',
      iconShape: 'yt-icon-shape ytSpecIconShapeHost',
      tfs: 'ytSpecTouchFeedbackShapeHost ytSpecTouchFeedbackShapeTouchResponse',
      stroke: 'ytSpecTouchFeedbackShapeStroke',
      fill: 'ytSpecTouchFeedbackShapeFill',
      withLabel: 'ytSpecButtonShapeWithLabelHost',
      label: 'ytSpecButtonShapeWithLabelLabel',
      labelText:
        'ytAttributedStringHost ytAttributedStringWhiteSpacePreWrap ytAttributedStringTextAlignmentCenter ytAttributedStringWordWrapping',
    },
    kebab: {
      btn: [
        'yt-spec-button-shape-next',
        'yt-spec-button-shape-next--tonal',
        'yt-spec-button-shape-next--mono',
        'yt-spec-button-shape-next--icon-button',
      ],
      size: { M: 'yt-spec-button-shape-next--size-m', L: 'yt-spec-button-shape-next--size-l' },
      sizeRe: /--size-/,
      strip: /--segmented|--icon-leading|--icon-trailing|--disabled|--focused|--call-to-action|--filled|--outline|--text$/,
      bvm: 'yt-spec-button-view-model',
      icon: 'yt-spec-button-shape-next__icon',
      iconWrap: 'yt-icon-wrapper',
      iconShape: 'yt-icon-shape yt-spec-icon-shape',
      tfs: 'yt-spec-touch-feedback-shape yt-spec-touch-feedback-shape--touch-response',
      stroke: 'yt-spec-touch-feedback-shape__stroke',
      fill: 'yt-spec-touch-feedback-shape__fill',
      withLabel: 'yt-spec-button-shape-with-label',
      label: 'yt-spec-button-shape-with-label__label',
      labelText:
        'yt-core-attributed-string yt-core-attributed-string--white-space-pre-wrap yt-core-attributed-string--text-alignment-center yt-core-attributed-string--word-wrapping',
    },
  };

  const isSpecButton = (b) =>
    b && b.classList && (b.classList.contains('ytSpecButtonShapeNextHost') || b.classList.contains('yt-spec-button-shape-next'));
  const schemeOf = (ref) => (ref && ref.classList.contains('yt-spec-button-shape-next') ? SCHEMES.kebab : SCHEMES.camel);

  /** Tag to use for YouTube's decorative shape elements (only if the page didn't register them). */
  function shapeTag(tag) {
    try {
      if (window.customElements && window.customElements.get(tag)) return 'div';
    } catch (_) {
      /* ignore */
    }
    return tag;
  }

  function buttonClasses(ref, S, size) {
    const set = new Set();
    if (ref) for (const c of ref.classList) if (!S.strip.test(c) && !S.sizeRe.test(c) && !c.startsWith('zmd-')) set.add(c);
    for (const c of S.btn) set.add(c);
    set.add(S.size[size]);
    set.add('zmd-yt-btn');
    return [...set].join(' ');
  }

  /** <button> with the exact inner structure of YouTube's button-shape (icon, touch feedback, light). */
  function buildSpecButton(ref, S, size) {
    const iconSlot = Z.h('div', { className: 'zmd-yt-icon', style: { width: '100%', height: '100%', display: 'block', fill: 'currentcolor' } });
    iconSlot.appendChild(downloadIcon());
    const refIcon = ref && [...ref.children].find((c) => /ButtonShapeNextIcon|button-shape-next__icon/.test(c.className));
    const icon = Z.h(
      'div',
      { className: (refIcon && refIcon.className) || S.icon, attrs: { 'aria-hidden': 'true' } },
      Z.h(
        'span',
        { className: S.iconWrap, style: { width: '24px', height: '24px' } },
        Z.h('span', { className: S.iconShape, style: { display: 'block', width: '24px', height: '24px' } }, iconSlot)
      )
    );
    const tfs = document.createElement(shapeTag('yt-touch-feedback-shape'));
    tfs.className = S.tfs;
    tfs.setAttribute('aria-hidden', 'true');
    tfs.append(Z.h('div', { className: S.stroke }), Z.h('div', { className: S.fill }));
    const btn = Z.h(
      'button',
      { className: buttonClasses(ref, S, size), type: 'button', attrs: { 'aria-label': t('download'), 'aria-disabled': 'false' } },
      icon,
      tfs
    );
    const refLight = ref && ref.querySelector(':scope > yt-light-shape, :scope > [class*="LightShapeHost"]');
    if (refLight) {
      const light = document.createElement(shapeTag(refLight.localName));
      light.className = refLight.className;
      light.setAttribute('aria-hidden', 'true');
      for (const child of refLight.children) light.appendChild(Z.h('div', { className: child.className }));
      btn.appendChild(light);
    }
    return { btn, iconSlot };
  }

  /* ============================================================== registry */
  const entries = new Set();
  let menuState = null; // {api, anchor}

  function currentVideoId(entry) {
    const path = location.pathname;
    const short = path.match(/^\/shorts\/([\w-]{11})/);
    if (entry && entry.kind === 'shorts') return short ? short[1] : null;
    if (path === '/watch') {
      const v = new URLSearchParams(location.search).get('v');
      if (v) return v;
    }
    const wm = entry && entry.host.closest('ytd-watch-metadata');
    return (wm && wm.getAttribute('video-id')) || (short && short[1]) || null;
  }

  function tipText(entry) {
    const id = currentVideoId(entry);
    const job = id && jobs.get(id);
    if (job) return jobText(job);
    if (entry.loading && entry.loading === id) return t('ytLoading');
    return t('download');
  }

  function render(entry) {
    const id = currentVideoId(entry);
    const job = id && jobs.get(id);
    const loading = !job && entry.loading && entry.loading === id;
    let mode = 'idle';
    let frac = null;
    if (job) {
      frac = job.phase === 'download' && typeof job.frac === 'number' ? job.frac : null;
      mode = frac == null ? 'spin' : 'ring';
    } else if (loading) mode = 'spin';

    if (mode !== entry.mode || (mode === 'ring' && Math.abs((entry.frac || 0) - frac) >= 0.005)) {
      entry.iconSlot.replaceChildren(mode === 'idle' ? downloadIcon() : ringIcon(mode === 'ring' ? frac : null));
      entry.mode = mode;
      entry.frac = frac;
    }
    entry.host.dataset.zmdState = mode;
    if (mode === 'idle') entry.btn.removeAttribute('aria-busy');
    else entry.btn.setAttribute('aria-busy', 'true');
    const text = tipText(entry);
    entry.btn.setAttribute('aria-label', text);
    if (entry.labelText) {
      entry.labelText.textContent = mode === 'ring' ? `${Math.round(frac * 100)} %` : t('download');
    }
    entry.tip.refresh();
  }

  function refreshAll() {
    for (const e of entries) {
      if (!e.host.isConnected) entries.delete(e);
      else render(e);
    }
  }

  function closeMenu() {
    if (menuState) {
      try {
        menuState.api.close();
      } catch (_) {
        /* ignore */
      }
      menuState = null;
    }
  }

  const menuOpenFor = (btn) =>
    !!(menuState && menuState.anchor === btn && menuState.api.el.isConnected && menuState.api.el.classList.contains('zmd-menu--visible'));

  async function activate(entry) {
    const now = Date.now();
    if (now - (entry.lastActivate || 0) < 350) return;
    entry.lastActivate = now;
    Z.hideTooltip();

    if (menuOpenFor(entry.btn)) return closeMenu();
    const videoId = currentVideoId(entry);
    if (!videoId) return Z.toast(t('noMedia'), { kind: 'error' });

    const job = jobs.get(videoId);
    if (job) {
      if (job.showToast) job.showToast(); // bring the progress toast (with Cancel) back into view
      return;
    }

    entry.loading = videoId;
    render(entry);
    let info;
    try {
      info = await resolve(videoId);
    } catch (e) {
      entry.loading = null;
      render(entry);
      Z.toast(e instanceof UserError ? e.message : t('failed'), { kind: 'error', duration: 5000 });
      Z.log('youtube: resolve failed', e);
      return;
    }
    entry.loading = null;
    render(entry);
    if (!entry.btn.isConnected || currentVideoId(entry) !== videoId) return;

    const options = buildOptions(info);
    if (!options.length) return Z.toast(t('noMedia'), { kind: 'error' });
    const items = [{ header: t('quality') }];
    for (const opt of options) {
      items.push({
        label: opt.label,
        badge: sizeBadge(opt.ext.toUpperCase(), opt.size, opt.exact),
        onSelect: () => start(videoId, info, opt),
      });
    }
    closeMenu();
    const api = Z.menu(entry.btn, items, {
      theme: 'youtube',
      placement: entry.kind === 'shorts' ? 'left-start' : 'bottom-start',
      offset: 8,
    });
    api.el.classList.add(entry.kind === 'shorts' ? 'zmd-yt-menu--shorts' : 'zmd-yt-menu--watch');
    menuState = { api, anchor: entry.btn };
  }

  function register(entry) {
    entry.tip = Z.tooltip(entry.btn, () => tipText(entry), {
      theme: 'youtube',
      placement: entry.kind === 'shorts' ? 'left' : 'bottom',
      offset: entry.kind === 'shorts' ? 8 : 12,
    });
    Z.isolate(entry.host, () => activate(entry));
    // Warm the cache on hover so the menu opens instantly on click.
    entry.host.addEventListener('mouseenter', () => {
      const id = currentVideoId(entry);
      if (id && !jobs.has(id)) resolve(id).catch(() => {});
    });
    entries.add(entry);
    render(entry);
  }

  /* --------------------------------------------------------------- watch */
  function findWatchRef(menu) {
    const top = menu.querySelector(':scope > #top-level-buttons-computed');
    const scope = top || menu;
    const buttons = [...scope.querySelectorAll('button')].filter((b) => isSpecButton(b) && !b.closest('.zmd-yt-host'));
    return (
      buttons.find((b) => !b.closest('segmented-like-dislike-button-view-model, ytd-segmented-like-dislike-button-renderer')) ||
      buttons[buttons.length - 1] ||
      null
    );
  }

  /** Give our host the same box as the native button row so the icons line up vertically. */
  function alignWithRow(host, top) {
    const cs = getComputedStyle(top);
    const h = parseFloat(cs.height);
    if (h > 0) host.style.height = `${h}px`;
    host.style.marginBottom = cs.marginBottom;
  }

  function injectWatch() {
    for (const menu of document.querySelectorAll('ytd-watch-metadata #actions ytd-menu-renderer')) {
      const top = menu.querySelector(':scope > #top-level-buttons-computed');
      if (!top || !top.firstElementChild) continue; // row not stamped yet
      let host = menu.querySelector(':scope > .zmd-yt-watch');
      if (host) {
        if (host.nextElementSibling !== top) menu.insertBefore(host, top);
        alignWithRow(host, top);
        continue;
      }
      const ref = findWatchRef(menu);
      const S = schemeOf(ref);
      const { btn, iconSlot } = buildSpecButton(ref, S, 'M');
      const refBvm = ref && ref.parentElement && /button-view-model/i.test(ref.parentElement.localName) ? ref.parentElement : null;
      const bvm = Z.h('div', { className: (refBvm && refBvm.className) || S.bvm }, btn);
      host = Z.h('div', { className: 'zmd-yt-host zmd-yt-watch' }, bvm);
      menu.insertBefore(host, top);
      alignWithRow(host, top);
      register({ kind: 'watch', host, btn, iconSlot });
    }
  }

  /* -------------------------------------------------------------- shorts */
  function injectShorts() {
    if (!location.pathname.startsWith('/shorts/')) return;
    const bars = document.querySelectorAll(
      'ytd-shorts reel-action-bar-view-model, ytd-shorts ytd-reel-player-overlay-renderer #actions'
    );
    for (const bar of bars) {
      let host = bar.querySelector(':scope > .zmd-yt-shorts');
      if (host) {
        if (bar.firstElementChild !== host) bar.insertBefore(host, bar.firstElementChild);
        continue;
      }
      const ref = [...bar.querySelectorAll('button')].find(
        (b) => isSpecButton(b) && !b.closest('.zmd-yt-host') && !/Disabled|--disabled/.test(b.className)
      );
      if (!ref) continue; // not rendered yet
      const S = schemeOf(ref);
      const refWithLabel = ref.parentElement && ref.parentElement !== bar ? ref.parentElement : null;
      const refLabel = refWithLabel && refWithLabel.querySelector(`.${S.label.split(' ')[0]}`);
      const refText = refLabel && refLabel.firstElementChild;
      const refHost = ref.closest('button-view-model, yt-button-view-model, ytd-button-renderer');
      const { btn, iconSlot } = buildSpecButton(ref, S, /SizeL|--size-l/.test(ref.className) ? 'L' : 'M');
      const labelText = Z.h('span', {
        className: (refText && refText.className) || S.labelText,
        attrs: { role: 'text' },
        text: t('download'),
      });
      const wrap = Z.h(
        'div',
        { className: (refWithLabel && refWithLabel.className) || S.withLabel },
        btn,
        Z.h('div', { className: (refLabel && refLabel.className) || S.label }, labelText)
      );
      const hostClass =
        refHost && refHost.localName === 'button-view-model' && refHost.parentElement === bar
          ? refHost.className
          : `${S.bvm} ytwReelActionBarViewModelHostDesktopActionButton`;
      host = document.createElement('button-view-model');
      host.className = `${hostClass} zmd-yt-host zmd-yt-shorts`;
      host.appendChild(wrap);
      bar.insertBefore(host, bar.firstElementChild);
      register({ kind: 'shorts', host, btn, iconSlot, labelText });
    }
  }

  /* ================================================================== boot */
  function inject() {
    injectWatch();
    injectShorts();
  }

  const schedule = Z.observe(inject, { throttle: 200 });

  const onNavigate = () => {
    closeMenu();
    for (const e of entries) e.loading = null;
    schedule();
    refreshAll();
  };
  document.addEventListener('yt-navigate-finish', onNavigate);
  document.addEventListener('yt-page-data-updated', schedule);
  Z.onUrlChange(onNavigate);
})();
