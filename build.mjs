// Builds the extension packages.
//
//   node build.mjs            -> both targets
//   node build.mjs firefox    -> dist/zen-media-downloader-<version>.xpi        (Firefox / Zen)
//   node build.mjs chromium   -> dist/chromium/  (unpacked, for "Load unpacked")
//                                dist/zen-media-downloader-chromium-<version>.zip (Chrome / Edge)
//
// Sources: extension/ is the Firefox build and the home of everything shared (content scripts,
// lib/). platform/chromium/ holds only what differs on Chromium (manifest, service worker,
// offscreen document, PNG icons); the Chromium package = platform/chromium + extension/content
// + extension/lib, with the version taken from extension/manifest.json.
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, rmSync, cpSync, existsSync } from 'node:fs';
import { join, relative, sep, dirname } from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';

const root = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const src = join(root, 'extension');
const chromiumSrc = join(root, 'platform', 'chromium');
const outDir = join(root, 'dist');
const version = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8')).version;
const targets = process.argv.slice(2).length ? process.argv.slice(2) : ['firefox', 'chromium'];

function listFiles(dir) {
  const files = [];
  (function walk(d) {
    for (const name of readdirSync(d).sort()) {
      if (name.startsWith('.')) continue;
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  })(dir);
  return files;
}

/** Zip a directory (deflate, forward-slash paths, UTF-8 names) — valid .xpi / Chrome Web Store zip. */
function zipDir(dir, outFile) {
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const files = listFiles(dir);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(relative(dir, file).split(sep).join('/'), 'utf8');
    const data = readFileSync(file);
    const comp = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, Buffer.concat([...locals, cd, end]));
  return files.length;
}

function buildFirefox() {
  const out = join(outDir, `zen-media-downloader-${version}.xpi`);
  const n = zipDir(src, out);
  console.log(`Firefox/Zen : ${relative(root, out)} (${n} files)`);
}

function buildChromium() {
  if (!existsSync(join(chromiumSrc, 'manifest.json'))) {
    console.log('Chromium    : skipped (platform/chromium/manifest.json not found)');
    return;
  }
  const stage = join(outDir, 'chromium');
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  cpSync(chromiumSrc, stage, { recursive: true });
  cpSync(join(src, 'content'), join(stage, 'content'), { recursive: true });
  cpSync(join(src, 'lib'), join(stage, 'lib'), { recursive: true });

  const manifestPath = join(stage, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.version = version;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  // Every file the manifest points at must exist in the package.
  const referenced = [
    manifest.background && manifest.background.service_worker,
    ...Object.values(manifest.icons || {}),
    ...(manifest.content_scripts || []).flatMap((cs) => [...(cs.js || []), ...(cs.css || [])]),
  ].filter(Boolean);
  const missing = referenced.filter((p) => !existsSync(join(stage, p)));
  if (missing.length) throw new Error(`Chromium manifest references missing files: ${missing.join(', ')}`);

  const zip = join(outDir, `zen-media-downloader-chromium-${version}.zip`);
  const n = zipDir(stage, zip);
  console.log(`Chrome/Edge : ${relative(root, stage)}${sep} (unpacked) + ${relative(root, zip)} (${n} files)`);
}

mkdirSync(outDir, { recursive: true });
for (const t of targets) {
  if (t === 'firefox') buildFirefox();
  else if (t === 'chromium') buildChromium();
  else throw new Error(`Unknown target "${t}" (use firefox and/or chromium)`);
}
