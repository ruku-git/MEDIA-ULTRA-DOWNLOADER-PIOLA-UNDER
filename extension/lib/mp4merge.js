/*
 * Zen Media Downloader — MP4 video + audio merger (no dependencies, no re-encoding).
 *
 *   const blob = await MP4Merge.merge(videoBlob, audioBlob);
 *
 * Inputs: one video-only and one audio-only ISO-BMFF file, either
 *   - fragmented MP4 (moov+mvex, then moof/mdat pairs) — this is what YouTube DASH serves, or
 *   - plain MP4 (moov with sample tables + mdat).
 * Output: a single MP4 Blob with both tracks (video = track 1, audio = track 2).
 *   - fragmented inputs -> fragmented output, fragments interleaved by decode time, plus an
 *     `mfra` random-access index and a correct duration (mvhd/mehd/tkhd) so players can seek.
 *   - plain inputs -> plain output, chunk offsets (stco/co64) rewritten.
 * Media payloads are never copied into JS memory: the result Blob references slices of the inputs.
 */
(function (root) {
  'use strict';

  /* ------------------------------------------------------------ binary helpers */
  const u24 = (b, o) => (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
  const u32 = (b, o) => b[o] * 16777216 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
  const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
  const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  function w32(b, o, v) {
    b[o] = (v >>> 24) & 255;
    b[o + 1] = (v >>> 16) & 255;
    b[o + 2] = (v >>> 8) & 255;
    b[o + 3] = v & 255;
  }
  function w64(b, o, v) {
    const hi = Math.floor(v / 4294967296);
    w32(b, o, hi >>> 0);
    w32(b, o + 4, (v - hi * 4294967296) >>> 0);
  }
  function wcc(b, o, s) {
    for (let i = 0; i < 4; i++) b[o + i] = s.charCodeAt(i);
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
  function makeBox(type, ...parts) {
    const body = concat(parts);
    const out = new Uint8Array(8 + body.length);
    w32(out, 0, out.length);
    wcc(out, 4, type);
    out.set(body, 8);
    return out;
  }
  const fullHeader = (version, flags = 0) => Uint8Array.of(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255);
  const be32 = (v) => {
    const b = new Uint8Array(4);
    w32(b, 0, v);
    return b;
  };
  const be64 = (v) => {
    const b = new Uint8Array(8);
    w64(b, 0, v);
    return b;
  };
  const hdrLen = (b, o = 0) => (u32(b, o) === 1 ? 16 : 8);

  async function read(blob, start, end) {
    return new Uint8Array(await blob.slice(start, end).arrayBuffer());
  }

  /* ---------------------------------------------------------------- box parsing */

  /** Scan top-level boxes of a Blob without loading payloads. */
  async function scanTop(blob) {
    const out = [];
    const size = blob.size;
    let off = 0;
    while (off + 8 <= size) {
      const head = await read(blob, off, Math.min(off + 16, size));
      let boxSize = u32(head, 0);
      const type = fourcc(head, 4);
      let hdr = 8;
      if (boxSize === 1) {
        if (head.length < 16) break;
        boxSize = u64(head, 8);
        hdr = 16;
      } else if (boxSize === 0) {
        boxSize = size - off;
      }
      if (!/^[\x20-\x7e]{4}$/.test(type) || boxSize < hdr) break;
      if (off + boxSize > size) {
        if (type === 'mdat') boxSize = size - off; // truncated tail: keep what we have
        else break;
      }
      out.push({ type, start: off, size: boxSize, hdr, end: off + boxSize });
      off += boxSize;
    }
    return out;
  }

  /** Scan boxes inside an in-memory buffer range (no copies). */
  function scan(b, start, end) {
    const out = [];
    let o = start;
    while (o + 8 <= end) {
      let size = u32(b, o);
      const type = fourcc(b, o + 4);
      let hdr = 8;
      if (size === 1) {
        if (o + 16 > end) break;
        size = u64(b, o + 8);
        hdr = 16;
      } else if (size === 0) size = end - o;
      if (size < hdr || o + size > end) break;
      out.push({ type, start: o, end: o + size, hdr });
      o += size;
    }
    return out;
  }

  const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex']);

  /** Parse into an editable tree: containers get `children`, leaves keep a private copy in `bytes`. */
  function parseTree(b, start, end) {
    return scan(b, start, end).map((bx) => {
      if (CONTAINERS.has(bx.type)) return { type: bx.type, children: parseTree(b, bx.start + bx.hdr, bx.end) };
      return { type: bx.type, bytes: b.slice(bx.start, bx.end) };
    });
  }
  const serialize = (node) => (node.bytes ? node.bytes : makeBox(node.type, ...node.children.map(serialize)));
  const child = (node, type) => (node && node.children ? node.children.find((c) => c.type === type) : undefined);
  const kids = (node, type) => (node && node.children ? node.children.filter((c) => c.type === type) : []);
  const path = (node, ...types) => types.reduce((n, t) => (n ? child(n, t) : undefined), node);

  /* ---------------------------------------------------------- field accessors */
  // All accessors take a leaf's `bytes` (whole box incl. header).
  function mvhdInfo(b) {
    const c = hdrLen(b) + 4;
    return b[c - 4] === 1
      ? { timescale: u32(b, c + 16), duration: u64(b, c + 20) }
      : { timescale: u32(b, c + 8), duration: u32(b, c + 12) };
  }
  function setMvhd(b, duration, nextTrackId) {
    const c = hdrLen(b) + 4;
    if (b[c - 4] === 1) w64(b, c + 20, duration);
    else w32(b, c + 12, Math.min(duration, 0xffffffff));
    w32(b, b.length - 4, nextTrackId);
  }
  function tkhdId(b) {
    const c = hdrLen(b) + 4;
    return b[c - 4] === 1 ? u32(b, c + 16) : u32(b, c + 8);
  }
  function setTkhd(b, id, duration) {
    const c = hdrLen(b) + 4;
    if (b[c - 4] === 1) {
      w32(b, c + 16, id);
      if (duration != null) w64(b, c + 24, duration);
    } else {
      w32(b, c + 8, id);
      if (duration != null) w32(b, c + 16, Math.min(duration, 0xffffffff));
    }
  }
  function tkhdDuration(b) {
    const c = hdrLen(b) + 4;
    return b[c - 4] === 1 ? u64(b, c + 24) : u32(b, c + 16);
  }
  function mdhdTimescale(b) {
    const c = hdrLen(b) + 4;
    return b[c - 4] === 1 ? u32(b, c + 16) : u32(b, c + 8);
  }
  const hdlrType = (b) => fourcc(b, hdrLen(b) + 8);
  const trexId = (b) => u32(b, hdrLen(b) + 4);
  const trexDefaultDuration = (b) => u32(b, hdrLen(b) + 12);
  const setTrexId = (b, id) => w32(b, hdrLen(b) + 4, id);

  function rescaleElst(b, from, to) {
    if (!from || !to || from === to) return;
    const c = hdrLen(b) + 4;
    const v = b[c - 4];
    const n = u32(b, c);
    let p = c + 4;
    for (let i = 0; i < n; i++) {
      if (v === 1) {
        w64(b, p, Math.round((u64(b, p) * to) / from));
        p += 20;
      } else {
        const d = u32(b, p);
        if (d !== 0xffffffff) w32(b, p, Math.min(0xffffffff, Math.round((d * to) / from)));
        p += 12;
      }
    }
  }

  function trackInfo(trak) {
    return {
      id: tkhdId(child(trak, 'tkhd').bytes),
      timescale: mdhdTimescale(path(trak, 'mdia', 'mdhd').bytes),
      handler: hdlrType(path(trak, 'mdia', 'hdlr').bytes),
    };
  }

  function ftypBrands(b) {
    if (!b) return [];
    const out = [];
    const h = hdrLen(b);
    out.push(fourcc(b, h));
    for (let o = h + 8; o + 4 <= b.length; o += 4) out.push(fourcc(b, o));
    return out;
  }
  function makeFtyp(sourceFtyp, required) {
    const brands = [...required];
    for (const br of ftypBrands(sourceFtyp)) if (br !== 'dash' && /^[\x20-\x7e]{4}$/.test(br) && !brands.includes(br)) brands.push(br);
    const body = new Uint8Array(8 + brands.length * 4);
    wcc(body, 0, 'isom');
    w32(body, 4, 0x200);
    brands.forEach((br, i) => wcc(body, 8 + i * 4, br));
    return makeBox('ftyp', body);
  }

  /* -------------------------------------------------------------- input loading */
  async function loadInput(blob, label, wantHandler) {
    if (!blob || !blob.size) throw new Error(`${label}: empty file`);
    const tops = await scanTop(blob);
    const moovBox = tops.find((t) => t.type === 'moov');
    if (!moovBox) throw new Error(`${label}: not an MP4 file (no moov box)`);
    const ftypBox = tops.find((t) => t.type === 'ftyp');
    const moovBytes = await read(blob, moovBox.start, moovBox.end);
    const moov = { type: 'moov', children: parseTree(moovBytes, moovBox.hdr, moovBytes.length) };
    const traks = kids(moov, 'trak');
    if (!traks.length) throw new Error(`${label}: no tracks`);
    const trak = traks.find((t) => trackInfo(t).handler === wantHandler) || traks[0];
    const info = trackInfo(trak);
    const mvhd = child(moov, 'mvhd');
    const fragmented = !!child(moov, 'mvex') && tops.some((t) => t.type === 'moof');
    let trex = null;
    if (child(moov, 'mvex')) {
      const trexes = kids(child(moov, 'mvex'), 'trex');
      trex = trexes.find((t) => trexId(t.bytes) === info.id) || trexes[0] || null;
    }
    return {
      blob,
      label,
      tops,
      moov,
      trak,
      info,
      trex,
      fragmented,
      movie: mvhdInfo(mvhd.bytes),
      ftyp: ftypBox ? await read(blob, ftypBox.start, ftypBox.end) : null,
    };
  }

  /* ------------------------------------------------------------ fragmented path */
  function inspectMoof(b, trexDur) {
    const info = { seqPos: -1, trafs: [] };
    for (const box of scan(b, hdrLen(b), b.length)) {
      if (box.type === 'mfhd') {
        info.seqPos = box.start + box.hdr + 4;
      } else if (box.type === 'traf') {
        const traf = { idPos: -1, basePos: -1, tfdt: null, duration: 0 };
        let defDur = trexDur || 0;
        for (const tb of scan(b, box.start + box.hdr, box.end)) {
          const c = tb.start + tb.hdr;
          if (tb.type === 'tfhd') {
            const flags = u24(b, c + 1);
            traf.idPos = c + 4;
            let p = c + 8;
            if (flags & 0x1) {
              traf.basePos = p;
              p += 8;
            }
            if (flags & 0x2) p += 4;
            if (flags & 0x8) defDur = u32(b, p);
          } else if (tb.type === 'tfdt') {
            traf.tfdt = b[c] === 1 ? u64(b, c + 4) : u32(b, c + 4);
          } else if (tb.type === 'trun') {
            const flags = u24(b, c + 1);
            const count = u32(b, c + 4);
            let p = c + 8;
            if (flags & 0x1) p += 4;
            if (flags & 0x4) p += 4;
            const per = (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
            if (flags & 0x100) {
              for (let i = 0; i < count && p + i * per + 4 <= tb.end; i++) traf.duration += u32(b, p + i * per);
            } else {
              traf.duration += count * defDur;
            }
          }
        }
        info.trafs.push(traf);
      }
    }
    return info;
  }

  async function collectFragments(input, newId) {
    const units = [];
    const { tops, blob } = input;
    const trexDur = input.trex ? trexDefaultDuration(input.trex.bytes) : 0;
    let running = 0;
    for (let i = 0; i < tops.length; i++) {
      const t = tops[i];
      if (t.type !== 'moof') continue;
      let j = i + 1;
      while (j < tops.length && tops[j].type !== 'mdat' && tops[j].type !== 'moof') j++;
      const mdat = j < tops.length && tops[j].type === 'mdat' ? tops[j] : null;
      const moof = await read(blob, t.start, t.end);
      const info = inspectMoof(moof, trexDur);
      const first = info.trafs[0];
      if (!first) continue;
      const raw = first.tfdt != null ? first.tfdt : running;
      const duration = Math.max(...info.trafs.map((tr) => tr.duration), 0);
      running = raw + duration;
      for (const tr of info.trafs) if (tr.idPos >= 0) w32(moof, tr.idPos, newId);
      const gapEnd = mdat ? mdat.start : t.end;
      units.push({
        input,
        newId,
        srcStart: t.start,
        moof,
        info,
        mdat,
        gap: gapEnd > t.end ? [t.end, gapEnd] : null,
        raw,
        duration,
        time: raw / input.info.timescale,
        length: moof.length + (gapEnd - t.end) + (mdat ? mdat.size : 0),
      });
    }
    const end = units.reduce((m, u) => Math.max(m, u.raw + u.duration), 0);
    return { units, duration: end };
  }

  function mdatHeader(mdat) {
    const h = new Uint8Array(mdat.hdr);
    if (mdat.hdr === 16) {
      w32(h, 0, 1);
      wcc(h, 4, 'mdat');
      w64(h, 8, mdat.size);
    } else {
      w32(h, 0, Math.min(mdat.size, 0xffffffff));
      wcc(h, 4, 'mdat');
    }
    return h;
  }

  function buildTfra(trackId, entries) {
    const body = new Uint8Array(16 + entries.length * 19);
    body[0] = 1; // version 1: 64-bit time & offset; flags 0
    w32(body, 4, trackId);
    w32(body, 8, 0); // traf/trun/sample number sizes: 1 byte each
    w32(body, 12, entries.length);
    let p = 16;
    for (const e of entries) {
      w64(body, p, e.time);
      w64(body, p + 8, e.offset);
      body[p + 16] = 1;
      body[p + 17] = 1;
      body[p + 18] = 1;
      p += 19;
    }
    return makeBox('tfra', body);
  }

  async function mergeFragmented(v, a) {
    const movieTs = v.movie.timescale || 1000;
    const vf = await collectFragments(v, 1);
    const af = await collectFragments(a, 2);
    if (!vf.units.length || !af.units.length) throw new Error('No media fragments found');

    const vDur = Math.round((vf.duration * movieTs) / v.info.timescale);
    const aDur = Math.round((af.duration * movieTs) / a.info.timescale);
    const total = Math.max(vDur, aDur);

    // --- moov
    const mvhd = { type: 'mvhd', bytes: child(v.moov, 'mvhd').bytes.slice() };
    setMvhd(mvhd.bytes, total, 3);

    const vTrak = v.trak;
    setTkhd(child(vTrak, 'tkhd').bytes, 1, vDur);
    const aTrak = a.trak;
    setTkhd(child(aTrak, 'tkhd').bytes, 2, aDur);
    const aElst = path(aTrak, 'edts', 'elst');
    if (aElst) rescaleElst(aElst.bytes, a.movie.timescale, movieTs);

    const vTrex = { type: 'trex', bytes: v.trex.bytes.slice() };
    setTrexId(vTrex.bytes, 1);
    const aTrex = { type: 'trex', bytes: a.trex.bytes.slice() };
    setTrexId(aTrex.bytes, 2);
    const mehd = { type: 'mehd', bytes: makeBox('mehd', fullHeader(1), be64(total)) };
    const mvex = { type: 'mvex', children: [mehd, vTrex, aTrex] };

    const keep = v.moov.children.filter((c) => !['mvhd', 'trak', 'mvex', 'iods'].includes(c.type));
    const moov = serialize({ type: 'moov', children: [mvhd, vTrak, aTrak, mvex, ...keep] });
    const ftyp = makeFtyp(v.ftyp, ['isom', 'iso6', 'mp41']);

    // --- interleave fragments by decode time
    const units = [];
    let i = 0;
    let j = 0;
    while (i < vf.units.length || j < af.units.length) {
      if (j >= af.units.length || (i < vf.units.length && vf.units[i].time <= af.units[j].time)) units.push(vf.units[i++]);
      else units.push(af.units[j++]);
    }

    const parts = [ftyp, moov];
    let cursor = ftyp.length + moov.length;
    const tfra = { 1: [], 2: [] };
    units.forEach((u, idx) => {
      if (u.info.seqPos >= 0) w32(u.moof, u.info.seqPos, idx + 1);
      for (const tr of u.info.trafs) {
        if (tr.basePos >= 0) w64(u.moof, tr.basePos, cursor + (u64(u.moof, tr.basePos) - u.srcStart));
      }
      tfra[u.newId].push({ time: u.raw, offset: cursor });
      parts.push(u.moof);
      if (u.gap) parts.push(u.input.blob.slice(u.gap[0], u.gap[1]));
      if (u.mdat) {
        parts.push(mdatHeader(u.mdat));
        parts.push(u.input.blob.slice(u.mdat.start + u.mdat.hdr, u.mdat.end));
      }
      cursor += u.length;
    });

    const tfraV = buildTfra(1, tfra[1]);
    const tfraA = buildTfra(2, tfra[2]);
    const mfraSize = 8 + tfraV.length + tfraA.length + 16;
    parts.push(makeBox('mfra', tfraV, tfraA, makeBox('mfro', fullHeader(0), be32(mfraSize))));

    return new Blob(parts, { type: 'video/mp4' });
  }

  /* ----------------------------------------------------------------- plain path */
  function chunkOffsetBox(trak) {
    const stbl = path(trak, 'mdia', 'minf', 'stbl');
    if (!stbl) throw new Error('Missing stbl');
    const node = child(stbl, 'stco') || child(stbl, 'co64');
    if (!node) throw new Error('Missing chunk offsets');
    return { stbl, node };
  }

  function readOffsets(node) {
    const b = node.bytes;
    const c = hdrLen(b) + 4;
    const n = u32(b, c);
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = node.type === 'co64' ? u64(b, c + 4 + i * 8) : u32(b, c + 4 + i * 4);
    return out;
  }

  function writeOffsets(stbl, node, offsets, forceCo64) {
    const needs64 = forceCo64 || offsets.some((o) => o > 0xffffffff);
    if (needs64) {
      const body = new Uint8Array(8 + offsets.length * 8);
      w32(body, 4, offsets.length);
      offsets.forEach((o, i) => w64(body, 8 + i * 8, o));
      const fresh = { type: 'co64', bytes: makeBox('co64', body) };
      stbl.children[stbl.children.indexOf(node)] = fresh;
      return fresh;
    }
    const b = node.bytes;
    const c = hdrLen(b) + 4;
    offsets.forEach((o, i) => w32(b, c + 4 + i * 4, o));
    return node;
  }

  function mergePlain(v, a) {
    const movieTs = v.movie.timescale || 1000;
    const aDur = Math.round((a.movie.duration * movieTs) / (a.movie.timescale || movieTs));
    const total = Math.max(v.movie.duration, aDur);

    const mvhd = { type: 'mvhd', bytes: child(v.moov, 'mvhd').bytes.slice() };
    setMvhd(mvhd.bytes, total, 3);
    setTkhd(child(v.trak, 'tkhd').bytes, 1, null);
    const aTkhd = child(a.trak, 'tkhd').bytes;
    const aTkDur = tkhdDuration(aTkhd);
    setTkhd(aTkhd, 2, aTkDur === 0xffffffff ? null : Math.round((aTkDur * movieTs) / (a.movie.timescale || movieTs)));
    const aElst = path(a.trak, 'edts', 'elst');
    if (aElst) rescaleElst(aElst.bytes, a.movie.timescale, movieTs);

    const vMdats = v.tops.filter((t) => t.type === 'mdat');
    const aMdats = a.tops.filter((t) => t.type === 'mdat');
    const dataSize = [...vMdats, ...aMdats].reduce((s, m) => s + m.size, 0);

    const vCO = chunkOffsetBox(v.trak);
    const aCO = chunkOffsetBox(a.trak);
    const vOld = readOffsets(vCO.node);
    const aOld = readOffsets(aCO.node);

    const keep = v.moov.children.filter((c) => !['mvhd', 'trak', 'mvex', 'iods'].includes(c.type));
    const ftyp = makeFtyp(v.ftyp, ['isom', 'iso2', 'mp41']);
    const buildMoov = () => serialize({ type: 'moov', children: [mvhd, v.trak, a.trak, ...keep] });

    let force64 = false;
    if (ftyp.length + buildMoov().length + dataSize > 0xfffffff0) {
      force64 = true;
      vCO.node = writeOffsets(vCO.stbl, vCO.node, vOld, true);
      aCO.node = writeOffsets(aCO.stbl, aCO.node, aOld, true);
    }
    const headerSize = ftyp.length + buildMoov().length;

    let cursor = headerSize;
    const place = (mdats) =>
      mdats.map((m) => {
        const r = { m, newStart: cursor };
        cursor += m.size;
        return r;
      });
    const vPlaced = place(vMdats);
    const aPlaced = place(aMdats);
    const remap = (old, placed) =>
      old.map((o) => {
        const hit = placed.find((p) => o >= p.m.start && o < p.m.end) || placed[0];
        return o - hit.m.start + hit.newStart;
      });
    writeOffsets(vCO.stbl, vCO.node, remap(vOld, vPlaced), force64);
    writeOffsets(aCO.stbl, aCO.node, remap(aOld, aPlaced), force64);

    const moov = buildMoov();
    if (ftyp.length + moov.length !== headerSize) throw new Error('Internal layout error');

    const parts = [ftyp, moov];
    for (const p of vPlaced) parts.push(mdatHeader(p.m), v.blob.slice(p.m.start + p.m.hdr, p.m.end));
    for (const p of aPlaced) parts.push(mdatHeader(p.m), a.blob.slice(p.m.start + p.m.hdr, p.m.end));
    return new Blob(parts, { type: 'video/mp4' });
  }

  /* --------------------------------------------------------------------- public */
  async function merge(videoBlob, audioBlob) {
    const v = await loadInput(videoBlob, 'video', 'vide');
    const a = await loadInput(audioBlob, 'audio', 'soun');
    if (v.fragmented && a.fragmented) {
      if (!v.trex || !a.trex) throw new Error('Fragmented input without trex');
      return mergeFragmented(v, a);
    }
    if (!v.fragmented && !a.fragmented) return mergePlain(v, a);
    throw new Error('Cannot merge a fragmented file with a non-fragmented one');
  }

  const api = { merge, _internal: { scanTop, scan, parseTree, inspectMoof } };
  root.MP4Merge = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
