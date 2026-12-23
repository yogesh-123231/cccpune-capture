// Downloads ONLY the media/assets (CSS, JS, fonts, images, video) for pages that capture-wayback.js already saved.
// It reads capture/html-raw and capture/html-rendered, finds every file they use, follows CSS to find fonts and
// background images, and saves the original bytes to capture/assets (same folder layout as capture-wayback.js).
//
// Run (in the same folder that has the "capture" folder):  node capture-media.js
// Optional: node capture-media.js cccpune.com 20251205002136
// Env: CONC=8 (parallel downloads; lower it to 4 if you see many 429)  HEADED=1  CHROME=1
//      ALL=1 also downloads every other media file the archive lists for the domain (slower, usually not needed)
// Safe to stop and run again: files already saved are skipped.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITE = (process.argv[2] || 'cccpune.com').replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '').toLowerCase();
const TS = process.argv[3] || '20251205002136';
const OUT = 'capture';
const CONC = Number(process.env.CONC || 8);
const WB = process.env.WB_BASE || 'https://web.archive.org';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const EXT = 'jpe?g|png|webp|gif|svg|avif|ico|mp4|webm|mp3|ogg|woff2?|ttf|otf|eot|css|js|pdf';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bare = (h) => h.toLowerCase().replace(/^www\./, '');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const raw = (url) => `${WB}/web/${TS}id_/${url}`;

function fileFor(rawUrl) {
  const u = new URL(rawUrl);
  let p = decodeURIComponent(u.pathname);
  if (p.endsWith('/')) p += 'index';
  const ext = path.extname(p);
  if (!ext && u.search) p += `__${crypto.createHash('md5').update(u.search).digest('hex').slice(0, 8)}`;
  p = p.split('/').map((s) => s.slice(0, 120)).join('/');
  return path.join(OUT, 'assets', bare(u.hostname), p);
}

// ---------- queue ----------
const seen = new Set();
const queue = [];
const missing = [];
let saved = 0, skipped = 0, active = 0, pauseUntil = 0;

function enqueue(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    if (!/^https?:$/.test(x.protocol) || x.hostname === 'web.archive.org') return;
    x.protocol = 'https:';
    if (/\/wp-json\/|\/xmlrpc|\/feed\/?$/.test(x.pathname)) return;
    const key = fileFor(x.href);
    if (seen.has(key)) return;
    seen.add(key);
    if (/\.css$/i.test(x.pathname)) queue.unshift(x.href); // CSS first: it reveals fonts and background images
    else queue.push(x.href);
  } catch { /* ignore */ }
}
function addRef(ref, base) {
  ref = ref.trim();
  if (!ref || /^(data:|#|about:|javascript:|mailto:|tel:)/i.test(ref)) return;
  try { enqueue(new URL(ref, base).href); } catch { /* ignore */ }
}
function scanCss(text, base) {
  for (const m of text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) addRef(m[2], base);
  for (const m of text.matchAll(/@import\s+(?:url\()?\s*['"]([^'"]+)['"]/g)) addRef(m[1], base);
}
function scanHtml(text, base) {
  const t = text.replace(/\\\//g, '/');
  const abs = new RegExp(`https?://(?:www\\.)?${esc(SITE)}/[^\\s"'<>()\\\\,]+?\\.(?:${EXT})(?:\\?[^\\s"'<>()\\\\,]*)?`, 'gi');
  for (const m of t.matchAll(abs)) enqueue(m[0]);
  const rel = new RegExp(`["'(,\\s](/wp-(?:content|includes)/[^\\s"'<>()\\\\,]+?\\.(?:${EXT}))`, 'gi');
  for (const m of t.matchAll(rel)) addRef(m[1], base);
  for (const m of t.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) addRef(m[1], base);
  for (const m of t.matchAll(/<(?:img|source|video|audio|script|iframe)[^>]+(?:src|data-src|data-lazy-src|poster)=["']([^"']+)["']/gi)) {
    if (new RegExp(`\\.(${EXT})(\\?|$)`, 'i').test(m[1])) addRef(m[1], base);
  }
  for (const m of t.matchAll(/(?:srcset|data-srcset|data-lazy-srcset)=["']([^"']+)["']/gi)) {
    for (const part of m[1].split(',')) addRef(part.trim().split(/\s+/)[0], base);
  }
  for (const m of t.matchAll(/<link[^>]+href=["']([^"']+)["']/gi)) {
    if (/\.(css|ico|png|jpe?g|svg|woff2?)(\?|$)|fonts\.googleapis/i.test(m[1])) addRef(m[1], base);
  }
}

// ---------- download through the browser ----------
let bpage = null;
async function get(url, tries = 6) {
  let why = '';
  for (let i = 0; i < tries; i++) {
    const wait = pauseUntil - Date.now();
    if (wait > 0) await sleep(wait);
    if (bpage.isClosed()) { log('browser is closed, stopping'); process.exit(1); }
    try {
      const r = await bpage.evaluate(async (u) => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 240000);
        try {
          const res = await fetch(u, { redirect: 'follow', signal: ctl.signal });
          const buf = new Uint8Array(await res.arrayBuffer());
          let bin = '';
          for (let k = 0; k < buf.length; k += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(k, k + 0x8000));
          return { status: res.status, ct: res.headers.get('content-type') || '', b64: btoa(bin) };
        } finally { clearTimeout(timer); }
      }, url);
      if (r.status === 429 || r.status >= 500) {
        why = `HTTP ${r.status}`;
        pauseUntil = Math.max(pauseUntil, Date.now() + 10000 * (i + 1)); // everyone waits when the archive asks us to slow down
        if (i === 0) log(`  archive says ${r.status}: pausing all downloads ~10-20 s (if this repeats, run with CONC=4)`);
        continue;
      }
      return { status: r.status, ct: r.ct, body: Buffer.from(r.b64, 'base64') };
    } catch (e) {
      why = `${e.name}: ${String(e.message).split('\n')[0]}`;
      await sleep(2000 * (i + 1));
    }
  }
  return { status: 0, why };
}

async function saveAsset(url) {
  const file = fileFor(url);
  if (fs.existsSync(file)) {
    skipped++;
    if (/\.css$/i.test(file)) scanCss(fs.readFileSync(file, 'utf8'), url);
    return;
  }
  const r = await get(raw(url));
  if (r.status !== 200) { missing.push(`${r.status || 'ERR ' + (r.why || '')} ${url}`); return; }
  const ext = path.extname(file).toLowerCase();
  if (/text\/html/.test(r.ct) && !['', '.html', '.htm', '.php'].includes(ext)) { missing.push(`NOT-ARCHIVED ${url}`); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, r.body);
  saved++;
  if (ext === '.css') scanCss(r.body.toString('utf8'), url);
}

(async () => {
  if (!fs.existsSync(`${OUT}/html-raw`)) { console.log('Folder capture/html-raw not found. Run this in the folder that contains the "capture" folder.'); process.exit(1); }

  // 1. find every file the saved pages use
  for (const dir of ['html-raw', 'html-rendered']) {
    if (!fs.existsSync(`${OUT}/${dir}`)) continue;
    for (const f of fs.readdirSync(`${OUT}/${dir}`)) {
      const slug = f.replace(/\.html$/, '');
      const base = `https://${SITE}/${slug === 'home' ? '' : slug.replace(/-/g, '-') + '/'}`;
      scanHtml(fs.readFileSync(`${OUT}/${dir}/${f}`, 'utf8'), `https://${SITE}/`);
      void base;
    }
  }
  // CSS already on disk (from an earlier run) may point to more files
  const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) : [];
  for (const f of walk(`${OUT}/assets`)) {
    if (!/\.css$/i.test(f)) continue;
    const rel = path.relative(`${OUT}/assets`, f).split(path.sep);
    const host = rel.shift();
    scanCss(fs.readFileSync(f, 'utf8'), `https://${host}/${rel.join('/')}`);
  }
  log(`Found ${queue.length} files to download`);

  // 2. open the browser
  const browser = await chromium.launch({ headless: process.env.HEADED !== '1', ...(process.env.CHROME === '1' ? { channel: 'chrome' } : {}) });
  const ctx = await browser.newContext({ userAgent: UA });
  bpage = await ctx.newPage();
  bpage.setDefaultTimeout(300000);
  log('Opening web.archive.org...');
  try { await bpage.goto(`${WB}/robots.txt`, { waitUntil: 'domcontentloaded', timeout: 300000 }); }
  catch (e) { log(`Could not open web.archive.org: ${String(e.message).split('\n')[0]}`); await browser.close(); process.exit(1); }

  // 3. optional: every media file the archive lists for the domain
  if (process.env.ALL === '1') {
    const r = await get(`${WB}/cdx/search/cdx?url=${SITE}&matchType=domain&output=json&fl=original,mimetype&filter=statuscode:200&collapse=urlkey&limit=60000`);
    if (r.status === 200) {
      try {
        const rows = JSON.parse(r.body.toString('utf8')); rows.shift();
        for (const [o, m] of rows) if (/(css|javascript|font|image|video|audio|pdf)/.test(m)) enqueue(o);
        log(`ALL=1: queue is now ${queue.length}`);
      } catch { log('could not read the archive file list'); }
    }
  }

  // 4. download in parallel; CSS files add more files to the queue as they arrive
  const t0 = Date.now();
  let lastLog = 0;
  async function worker() {
    while (true) {
      const url = queue.shift();
      if (!url) { if (active === 0) return; await sleep(200); continue; }
      active++;
      try { await saveAsset(url); } catch (e) { missing.push(`ERR ${url} ${String(e.message).split('\n')[0]}`); } finally { active--; }
      const done = saved + skipped + missing.length;
      if (done - lastLog >= 100) {
        lastLog = done;
        const rate = (saved / ((Date.now() - t0) / 60000)).toFixed(0);
        log(`  ${done} done (${saved} saved, ${skipped} already there, ${missing.length} missing), ${queue.length} left, ~${rate} files/min`);
      }
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  await browser.close();

  fs.writeFileSync(`${OUT}/missing-media.txt`, [...new Set(missing)].join('\n'));
  log(`Done. ${saved} saved, ${skipped} were already there, ${new Set(missing).size} not in the archive (capture/missing-media.txt).`);
})();