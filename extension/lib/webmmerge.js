/*
 * Zen Media Downloader — WebM video + audio merger (no dependencies, no re-encoding).
 *
 *   const blob = await WebMMerge.merge(videoBlob, audioBlob);
 *
 * Inputs: a video-only WebM (YouTube's VP9 streams: 1440p, 2160p, …) and an audio-only WebM
 * (YouTube's Opus streams). Output: one WebM with both tracks —
 *   EBML header, Segment { SeekHead, Info (with duration), Tracks (video + audio),
 *   Cues (one per video cluster, so players can seek), Clusters of both inputs interleaved by time }.
 * Video clusters are copied as Blob slices (never loaded into JS memory); audio clusters are small
 * and get their track number rewritten when both inputs use track 1.
 */
(function (root) {
  'use strict';

  const ID = {
    EBML: 0x1a45dfa3,
    Segment: 0x18538067,
    SeekHead: 0x114d9b74,
    Seek: 0x4dbb,
    SeekID: 0x53ab,
    SeekPosition: 0x53ac,
    Info: 0x1549a966,
    TimecodeScale: 0x2ad7b1,
    Duration: 0x4489,
    Tracks: 0x1654ae6b,
    TrackEntry: 0xae,
    TrackNumber: 0xd7,
    TrackUID: 0x73c5,
    TrackType: 0x83,
    Cues: 0x1c53bb6b,
    CuePoint: 0xbb,
    CueTime: 0xb3,
    CueTrackPositions: 0xb7,
    CueTrack: 0xf7,
    CueClusterPosition: 0xf1,
    Cluster: 0x1f43b675,
    Timecode: 0xe7,
    SimpleBlock: 0xa3,
    BlockGroup: 0xa0,
    Block: 0xa1,
    Void: 0xec,
    CRC32: 0xbf,
  };
  // Segment children that end an unknown-size Cluster.
  const TOP_LEVEL = new Set([ID.SeekHead, ID.Info, ID.Tracks, ID.Cues, ID.Cluster, 0x1254c367, 0x1043a770, 0x1941a469]);

  /* ------------------------------------------------------------- byte helpers */
  async function read(blob, start, end) {
    return new Uint8Array(await blob.slice(start, Math.min(end, blob.size)).arrayBuffer());
  }
  function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
  const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

  /* ----------------------------------------------------------- EBML decoding */
  function vintLen(first) {
    for (let i = 0; i < 8; i++) if (first & (0x80 >> i)) return i + 1;
    return 0;
  }
  function readId(b, p) {
    const len = vintLen(b[p]);
    if (!len || len > 4 || p + len > b.length) return null;
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + b[p + i];
    return { id: v, len };
  }
  function readSize(b, p) {
    const len = vintLen(b[p]);
    if (!len || p + len > b.length) return null;
    const mask = 0xff >> len;
    let v = b[p] & mask;
    let allOnes = v === mask;
    for (let i = 1; i < len; i++) {
      v = v * 256 + b[p + i];
      if (b[p + i] !== 0xff) allOnes = false;
    }
    return { size: allOnes ? -1 : v, len };
  }
  /** Element header at b[p]: {id, size (-1 = unknown), hdr (header length)} or null. */
  function header(b, p) {
    const id = readId(b, p);
    if (!id) return null;
    const sz = readSize(b, p + id.len);
    if (!sz) return null;
    return { id: id.id, size: sz.size, hdr: id.len + sz.len };
  }
  /** Children of an in-memory master element's data range. */
  function children(b, start, end) {
    const out = [];
    let p = start;
    while (p < end) {
      const h = header(b, p);
      if (!h) break;
      const dataStart = p + h.hdr;
      const dataEnd = h.size < 0 ? end : Math.min(end, dataStart + h.size);
      out.push({ id: h.id, start: p, dataStart, end: dataEnd });
      p = dataEnd;
    }
    return out;
  }
  function readUint(b, p, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + b[p + i];
    return v;
  }
  function readFloat(b, p, len) {
    const dv = new DataView(b.buffer, b.byteOffset + p, len);
    if (len === 4) return dv.getFloat32(0);
    if (len === 8) return dv.getFloat64(0);
    return 0;
  }

  /* ----------------------------------------------------------- EBML encoding */
  function idBytes(id) {
    const out = [];
    for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v % 256);
    return Uint8Array.from(out);
  }
  function sizeBytes(n, len) {
    let l = len;
    if (!l) {
      l = 1;
      while (l < 8 && n >= 2 ** (7 * l) - 1) l++;
    }
    const out = new Uint8Array(l);
    let v = n;
    for (let i = l - 1; i >= 0; i--) {
      out[i] = v % 256;
      v = Math.floor(v / 256);
    }
    out[0] |= 0x80 >> (l - 1);
    return out;
  }
  function uintBytes(n, len) {
    let l = len;
    if (!l) {
      l = 1;
      while (l < 8 && n >= 2 ** (8 * l)) l++;
    }
    const out = new Uint8Array(l);
    let v = n;
    for (let i = l - 1; i >= 0; i--) {
      out[i] = v % 256;
      v = Math.floor(v / 256);
    }
    return out;
  }
  const el = (id, data, sizeLen) => concat([idBytes(id), sizeBytes(data.length, sizeLen), data]);
  const uintEl = (id, n, len) => el(id, uintBytes(n, len));
  function floatEl(id, x) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, x);
    return el(id, b);
  }

  /* ------------------------------------------------------------ input parsing */
  async function unknownClusterEnd(blob, p, segEnd) {
    let pos = p;
    while (pos < segEnd) {
      const h = header(await read(blob, pos, pos + 16), 0);
      if (!h || h.size < 0 || TOP_LEVEL.has(h.id)) return pos;
      pos += h.hdr + h.size;
    }
    return segEnd;
  }

  async function parseInput(blob, label) {
    if (!blob || !blob.size) throw new Error(`${label}: empty file`);
    const head = await read(blob, 0, 64);
    const eb = header(head, 0);
    if (!eb || eb.id !== ID.EBML || eb.size < 0) throw new Error(`${label}: not a WebM file`);
    const ebmlEnd = eb.hdr + eb.size;
    const ebml = await read(blob, 0, ebmlEnd);
    const sh = header(await read(blob, ebmlEnd, ebmlEnd + 16), 0);
    if (!sh || sh.id !== ID.Segment) throw new Error(`${label}: no Segment`);
    const segData = ebmlEnd + sh.hdr;
    const segEnd = sh.size < 0 ? blob.size : Math.min(blob.size, segData + sh.size);

    // Top-level children of the Segment (headers only).
    const els = [];
    for (let p = segData; p < segEnd; ) {
      const h = header(await read(blob, p, p + 16), 0);
      if (!h) break;
      let end;
      if (h.size >= 0) end = Math.min(segEnd, p + h.hdr + h.size);
      else if (h.id === ID.Cluster) end = await unknownClusterEnd(blob, p + h.hdr, segEnd);
      else break;
      els.push({ id: h.id, start: p, dataStart: p + h.hdr, end, unknown: h.size < 0 });
      p = end;
    }

    const infoEl = els.find((e) => e.id === ID.Info);
    const tracksEl = els.find((e) => e.id === ID.Tracks);
    if (!infoEl || !tracksEl) throw new Error(`${label}: missing Info/Tracks`);

    const infoBytes = await read(blob, infoEl.dataStart, infoEl.end);
    let timecodeScale = 1000000;
    let duration = 0;
    for (const k of children(infoBytes, 0, infoBytes.length)) {
      if (k.id === ID.TimecodeScale) timecodeScale = readUint(infoBytes, k.dataStart, k.end - k.dataStart);
      else if (k.id === ID.Duration) duration = readFloat(infoBytes, k.dataStart, k.end - k.dataStart);
    }

    const tracksBytes = await read(blob, tracksEl.dataStart, tracksEl.end);
    const tracks = children(tracksBytes, 0, tracksBytes.length)
      .filter((k) => k.id === ID.TrackEntry)
      .map((k) => {
        const data = tracksBytes.slice(k.dataStart, k.end);
        const kids = children(data, 0, data.length);
        const get = (id) => kids.find((x) => x.id === id);
        const num = get(ID.TrackNumber);
        const type = get(ID.TrackType);
        const uid = get(ID.TrackUID);
        return {
          data,
          kids,
          number: num ? readUint(data, num.dataStart, num.end - num.dataStart) : 1,
          type: type ? readUint(data, type.dataStart, type.end - type.dataStart) : 0,
          uid: uid ? hex(data.slice(uid.dataStart, uid.end)) : '',
        };
      });
    if (!tracks.length) throw new Error(`${label}: no tracks`);

    // Clusters with their absolute timecode (first child, normally).
    const clusters = [];
    let lastTc = 0;
    for (const e of els) {
      if (e.id !== ID.Cluster) continue;
      const hb = await read(blob, e.dataStart, Math.min(e.end, e.dataStart + 64));
      let tc = null;
      for (const k of children(hb, 0, hb.length)) {
        if (k.id === ID.Timecode) {
          tc = readUint(hb, k.dataStart, k.end - k.dataStart);
          break;
        }
        if (k.id === ID.SimpleBlock || k.id === ID.BlockGroup) break;
      }
      if (tc == null) tc = lastTc;
      lastTc = tc;
      clusters.push({ ...e, tc });
    }
    if (!clusters.length) throw new Error(`${label}: no media clusters`);

    return { blob, label, ebml, infoBytes, timecodeScale, duration, tracks, clusters };
  }

  /* ------------------------------------------------------------- rebuilding */
  function rebuildEntry(track, number, newUid) {
    const parts = [];
    for (const k of track.kids) {
      if (k.id === ID.CRC32 || k.id === ID.Void) continue;
      if (k.id === ID.TrackNumber) parts.push(uintEl(ID.TrackNumber, number));
      else if (k.id === ID.TrackUID && newUid) parts.push(uintEl(ID.TrackUID, newUid, 8));
      else parts.push(track.data.slice(k.start, k.end));
    }
    return el(ID.TrackEntry, concat(parts));
  }

  function rebuildInfo(infoBytes, duration) {
    const parts = children(infoBytes, 0, infoBytes.length)
      .filter((k) => k.id !== ID.Duration && k.id !== ID.CRC32 && k.id !== ID.Void)
      .map((k) => infoBytes.slice(k.start, k.end));
    parts.push(floatEl(ID.Duration, duration));
    return el(ID.Info, concat(parts));
  }

  /** Rewrite the track number at the start of every (Simple)Block of an in-memory cluster. */
  function patchTrackNumbers(b, dataStart, from, to) {
    const fix = (p) => {
      if (b[p] === (0x80 | from)) b[p] = 0x80 | to;
    };
    for (const k of children(b, dataStart, b.length)) {
      if (k.id === ID.SimpleBlock) fix(k.dataStart);
      else if (k.id === ID.BlockGroup) {
        for (const g of children(b, k.dataStart, k.end)) if (g.id === ID.Block) fix(g.dataStart);
      }
    }
  }

  function buildSeekHead(pos) {
    const seek = (id, at) => el(ID.Seek, concat([el(ID.SeekID, idBytes(id)), uintEl(ID.SeekPosition, at, 8)]));
    return el(ID.SeekHead, concat([seek(ID.Info, pos.info), seek(ID.Tracks, pos.tracks), seek(ID.Cues, pos.cues)]));
  }

  function buildCues(points, track) {
    const cue = ({ tc, pos }) =>
      el(
        ID.CuePoint,
        concat([
          uintEl(ID.CueTime, tc, 8),
          el(ID.CueTrackPositions, concat([uintEl(ID.CueTrack, track, 1), uintEl(ID.CueClusterPosition, pos, 8)])),
        ])
      );
    return el(ID.Cues, concat(points.map(cue)), 8);
  }

  /* ----------------------------------------------------------------- public */
  async function merge(videoBlob, audioBlob) {
    const v = await parseInput(videoBlob, 'video');
    const a = await parseInput(audioBlob, 'audio');
    if (v.timecodeScale !== a.timecodeScale) throw new Error('Inputs use different timecode scales');

    const vt = v.tracks.find((t) => t.type === 1) || v.tracks[0];
    const at = a.tracks.find((t) => t.type === 2) || a.tracks[0];
    const vNum = vt.number;
    const aNum = at.number === vNum ? (vNum === 1 ? 2 : 1) : at.number;
    if (vNum > 126 || at.number > 126 || aNum > 126) throw new Error('Unsupported track numbers');
    const newUid = vt.uid && vt.uid === at.uid ? Math.floor(Math.random() * 2 ** 52) + 1 : 0;

    // Clusters: video as Blob slices, audio in memory (track number patched if needed).
    const vClusters = v.clusters.map((c) => {
      if (!c.unknown) return { tc: c.tc, video: true, parts: [videoBlob.slice(c.start, c.end)], size: c.end - c.start };
      const h = concat([idBytes(ID.Cluster), sizeBytes(c.end - c.dataStart, 8)]);
      return { tc: c.tc, video: true, parts: [h, videoBlob.slice(c.dataStart, c.end)], size: h.length + c.end - c.dataStart };
    });
    const aClusters = [];
    for (const c of a.clusters) {
      const data = await read(audioBlob, c.dataStart, c.end);
      const h = c.unknown ? concat([idBytes(ID.Cluster), sizeBytes(data.length, 8)]) : await read(audioBlob, c.start, c.dataStart);
      const bytes = concat([h, data]);
      if (aNum !== at.number) patchTrackNumbers(bytes, h.length, at.number, aNum);
      aClusters.push({ tc: c.tc, video: false, parts: [bytes], size: bytes.length });
    }

    const merged = [];
    for (let i = 0, j = 0; i < vClusters.length || j < aClusters.length; ) {
      if (j >= aClusters.length || (i < vClusters.length && vClusters[i].tc <= aClusters[j].tc)) merged.push(vClusters[i++]);
      else merged.push(aClusters[j++]);
    }

    const lastTc = Math.max(vClusters[vClusters.length - 1].tc, aClusters[aClusters.length - 1].tc);
    const duration = Math.max(v.duration || 0, a.duration || 0) || lastTc;

    const info = rebuildInfo(v.infoBytes, duration);
    const tracks = el(ID.Tracks, concat([rebuildEntry(vt, vNum, 0), rebuildEntry(at, aNum, newUid)]));

    // Fixed-width SeekHead/Cues: sizes are known before positions, so lay out once.
    const seekLen = buildSeekHead({ info: 0, tracks: 0, cues: 0 }).length;
    const cuesLen = buildCues(vClusters.map(() => ({ tc: 0, pos: 0 })), vNum).length;
    const pos = { info: seekLen, tracks: seekLen + info.length, cues: seekLen + info.length + tracks.length };
    let cursor = pos.cues + cuesLen;
    const points = [];
    for (const c of merged) {
      if (c.video) points.push({ tc: c.tc, pos: cursor });
      cursor += c.size;
    }
    const seekHead = buildSeekHead(pos);
    const cues = buildCues(points, vNum);
    if (seekHead.length !== seekLen || cues.length !== cuesLen) throw new Error('Internal layout error');

    const segmentHeader = concat([idBytes(ID.Segment), sizeBytes(cursor, 8)]);
    const parts = [v.ebml, segmentHeader, seekHead, info, tracks, cues];
    for (const c of merged) parts.push(...c.parts);
    return new Blob(parts, { type: 'video/webm' });
  }

  /** True when the Blob starts with an EBML header (WebM/Matroska). */
  async function isWebM(blob) {
    const b = await read(blob, 0, 4);
    return b.length === 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
  }

  const api = { merge, isWebM, _internal: { parseInput, header, children } };
  root.WebMMerge = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
