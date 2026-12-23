// Captures a WordPress site from a Wayback Machine snapshot.
//
// What it saves (all in ./capture):
//   html-raw/       original server HTML of every page (untouched WordPress/Elementor markup)
//   html-rendered/  the DOM after JavaScript ran (wayback URLs removed)
//   screenshots/    full page at 1440 / 768 / 390 px
//   styles/         computed styles of visible elements per page and device
//   assets/         CSS, JS, fonts, images, video exactly as the site served them (raw, not rewritten)
//   pages.txt, pages-meta.json (title, description, og tags, h1), site-info.json (theme, plugins, forms, nav),
//   missing.txt (files the archive does not have)
//
// Run:  npm i playwright && npx playwright install chromium && node capture-wayback.js
// Optional: node capture-wayback.js cccpune.com 20251205002136
// Env: MAX_PAGES=300  CDX_MEDIA=0 (skip downloading every archived image/file, only what pages use)
// The script can be stopped and started again, it skips what is already saved.

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITE = (process.argv[2] || 'cccpune.com').replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '').toLowerCase();
const TS = process.argv[3] || '20251205002136';
const OUT = 'capture';
const MAX_PAGES = Number(process.env.MAX_PAGES || 300);
const CDX_MEDIA = process.env.CDX_MEDIA !== '0';
const SIZES = { desktop: 1440, tablet: 768, mobile: 390 };
const WB = 'https://web.archive.org';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const EXT = 'jpe?g|png|webp|gif|svg|avif|ico|mp4|webm|mp3|ogg|woff2?|ttf|otf|eot|css|js|pdf|json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bare = (h) => h.toLowerCase().replace(/^www\./, '');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------- wayback helpers ----------
const unwrap = (u) => {
  const m = u.match(/^https?:\/\/web\.archive\.org\/web\/\d+[a-z_]*\/(https?:\/+.+)$/i);
  return m ? m[1].replace(/^(https?:)\/+/, '$1//') : null;
};
const raw = (url) => `${WB}/web/${TS}id_/${url}`; // id_ = original bytes, no rewriting
const framed = (url) => `${WB}/web/${TS}if_/${url}`; // if_ = rendered page without the toolbar

let nextSlot = 0;
async function gate(gap = 300) {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + gap;
  if (at > now) await sleep(at - now);
}
let bpage = null; // a page on web.archive.org; all downloads run through the browser's own network stack
async function get(url, tries = 6) {
  let why = '';
  for (let i = 0; i < tries; i++) {
    await gate();
    if (bpage.isClosed()) { log('  browser is closed, stopping'); process.exit(1); }
    try {
      const r = await bpage.evaluate(async (u) => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 300000); // the archive is slow: wait up to 5 minutes per try
        try {
          const res = await fetch(u, { redirect: 'follow', signal: ctl.signal });
          const buf = new Uint8Array(await res.arrayBuffer());
          let bin = '';
          for (let k = 0; k < buf.length; k += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(k, k + 0x8000));
          return { status: res.status, ct: res.headers.get('content-type') || '', b64: btoa(bin) };
        } finally { clearTimeout(timer); }
      }, url);
      if (r.status === 429 || r.status >= 500) { why = `HTTP ${r.status}`; log(`  archive says ${r.status}, waiting before retry ${i + 1}/${tries}`); await sleep(15000 * (i + 1)); continue; }
      const body = Buffer.from(r.b64, 'base64');
      return { status: r.status, headers: { get: (h) => (h.toLowerCase() === 'content-type' ? r.ct : null) },
        arrayBuffer: async () => body, text: async () => body.toString('utf8'), json: async () => JSON.parse(body.toString('utf8')) };
    } catch (e) {
      why = `${e.name}: ${String(e.message).split('\n')[0]}`;
      await sleep(3000 * (i + 1));
    }
  }
  log(`  gave up (${why}) ${url}`);
  return null;
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const it = items[i++];
      try { await fn(it); } catch (e) { log('error', String(e.message || e).split('\n')[0]); }
    }
  }));
}

// ---------- paths ----------
function fileFor(rawUrl) {
  const u = new URL(rawUrl);
  let p = decodeURIComponent(u.pathname);
  if (p.endsWith('/')) p += 'index';
  const ext = path.extname(p);
  if (!ext && u.search) p += `__${crypto.createHash('md5').update(u.search).digest('hex').slice(0, 8)}`;
  p = p.split('/').map((s) => s.slice(0, 120)).join('/');
  return path.join(OUT, 'assets', bare(u.hostname), p);
}
const slugOf = (url) => new URL(url).pathname.replace(/^\/|\/$/g, '').replace(/[^a-z0-9]+/gi, '-').slice(0, 100) || 'home';

// ---------- state ----------
const missing = [];
const pages = new Map(); // key -> url
const pageQueue = [];
const assetSeen = new Set();
let assetPending = [];

function normPage(u) {
  try {
    const x = new URL(u);
    if (bare(x.hostname) !== SITE) return null;
    let p = x.pathname.replace(/\/{2,}/g, '/');
    if (/\.[a-z0-9]{2,5}$/i.test(p)) return null;
    if (!p.endsWith('/')) p += '/';
    if (/wp-(admin|login|json|content|includes|cron)|xmlrpc|\/feed\/|\/comments\/|\/embed\/|\/author\//i.test(p)) return null;
    return `https://${SITE}${p}`;
  } catch { return null; }
}
function addPage(u) {
  const n = normPage(u);
  if (!n) return;
  const key = n.toLowerCase();
  if (pages.has(key) || pages.size >= MAX_PAGES) return;
  pages.set(key, n);
  pageQueue.push(n);
}
function enqueue(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    if (!/^https?:$/.test(x.protocol) || x.hostname === 'web.archive.org') return;
    x.protocol = 'https:';
    const key = fileFor(x.href);
    if (assetSeen.has(key)) return;
    assetSeen.add(key);
    assetPending.push(x.href);
  } catch { /* ignore */ }
}
function addRef(ref, base) {
  if (/^(data:|#|about:|javascript:)/i.test(ref)) return;
  try { enqueue(new URL(ref, base).href); } catch { /* ignore */ }
}
function scanCss(text, base) {
  for (const m of text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) addRef(m[2].trim(), base);
  for (const m of text.matchAll(/@import\s+(?:url\()?\s*['"]([^'"]+)['"]/g)) addRef(m[1], base);
}
function scanHtml(text, base) {
  const t = text.replace(/\\\//g, '/');
  const abs = new RegExp(`https?://(?:www\\.)?${esc(SITE)}/[^\\s"'<>()\\\\,]+?\\.(?:${EXT})(?:\\?[^\\s"'<>()\\\\,]*)?`, 'gi');
  for (const m of t.matchAll(abs)) enqueue(m[0]);
  const rel = new RegExp(`["'(,\\s](/wp-(?:content|includes)/[^\\s"'<>()\\\\,]+?\\.(?:${EXT}))`, 'gi');
  for (const m of t.matchAll(rel)) addRef(m[1], base);
  for (const m of t.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) addRef(m[1].trim(), base);
  for (const m of t.matchAll(/<link[^>]+href=["']([^"']+)["']/gi)) {
    if (/\.(css|ico|png|jpe?g|svg|woff2?)(\?|$)|fonts\.googleapis/i.test(m[1])) addRef(m[1], base);
  }
}
function linksOf(text, base) {
  const out = [];
  for (const m of text.matchAll(/<a\s[^>]*href=["']([^"'#]+)["']/gi)) {
    try { out.push(new URL(m[1].replace(/&amp;/g, '&'), base).href); } catch { /* ignore */ }
  }
  return out;
}

// ---------- discovery ----------
async function cdxRows() {
  const q = `${WB}/cdx/search/cdx?url=${SITE}&matchType=domain&output=json&fl=original,mimetype,statuscode,timestamp&filter=statuscode:200&collapse=urlkey&limit=60000`;
  const r = await get(q, 3, 180000); // the index is slow, give it up to 3 minutes per try
  if (!r || r.status !== 200) { log(`CDX listing failed (${r ? 'HTTP ' + r.status : 'no response'}), continuing with crawling only`); return []; }
  try { const rows = await r.json(); rows.shift(); return rows; } catch { return []; }
}
async function sitemapUrls() {
  const found = [];
  for (const sm of ['wp-sitemap.xml', 'sitemap_index.xml', 'sitemap.xml', 'page-sitemap.xml', 'post-sitemap.xml']) {
    const r = await get(raw(`https://${SITE}/${sm}`), 2);
    if (!r || r.status !== 200) continue;
    const xml = await r.text();
    if (!/<loc>/i.test(xml)) continue;
    for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
      if (/\.xml$/i.test(m[1])) {
        const s = await get(raw(m[1]), 2);
        if (s && s.status === 200) for (const x of (await s.text()).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) found.push(x[1]);
      } else found.push(m[1]);
    }
  }
  return found;
}

// ---------- assets ----------
async function saveAsset(url) {
  const file = fileFor(url);
  if (fs.existsSync(file)) {
    if (/\.css$/i.test(file)) scanCss(fs.readFileSync(file, 'utf8'), url);
    return;
  }
  const r = await get(raw(url));
  if (!r || r.status !== 200) { missing.push(`${r ? r.status : 'ERR'} ${url}`); return; }
  const ct = r.headers.get('content-type') || '';
  const ext = path.extname(file).toLowerCase();
  if (/text\/html/.test(ct) && !['', '.html', '.htm', '.php'].includes(ext)) { missing.push(`NOT-ARCHIVED ${url}`); return; }
  const buf = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  if (ext === '.css') scanCss(buf.toString('utf8'), url);
}

// ---------- page capture ----------
const pageMeta = {};
let siteInfo = null;

function metaOf(html, url) {
  const pick = (re) => { const m = html.match(re); return m ? m[1].replace(/&amp;/g, '&').replace(/&#0?39;|&#8217;/g, "'").trim() : ''; };
  return {
    url,
    title: pick(/<title[^>]*>([\s\S]*?)<\/title>/i),
    description: pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i),
    canonical: pick(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']*)["']/i),
    ogTitle: pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i),
    ogImage: pick(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']*)["']/i),
    h1: pick(/<h1[^>]*>([\s\S]*?)<\/h1>/i).replace(/<[^>]+>/g, '').trim(),
  };
}

async function renderPage(page, url, slug) {
  const shots = Object.keys(SIZES).map((d) => `${OUT}/screenshots/${slug}-${d}.png`);
  const styleFiles = Object.keys(SIZES).map((d) => `${OUT}/styles/${slug}-${d}.json`);
  const needInfo = !siteInfo && slug === 'home';
  if (shots.every(fs.existsSync) && styleFiles.every(fs.existsSync) && fs.existsSync(`${OUT}/html-rendered/${slug}.html`) && !needInfo) return;

  for (const [device, width] of Object.entries(SIZES)) {
    await page.setViewportSize({ width, height: 900 });
    if (device === 'desktop') {
      log('  loading page (slow)...');
      try { await page.goto(framed(url), { waitUntil: 'domcontentloaded', timeout: 300000 }); } catch (e) { log('  load issue', String(e.message).split('\n')[0]); }
      await page.waitForLoadState('load', { timeout: 180000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(4000); // let sliders and fonts finish
    } else {
      await page.waitForTimeout(2500); // same page, just resized: no second download
    }
    try {
      for (let y = 0; y < Math.min(await page.evaluate(() => document.body.scrollHeight), 40000); y += 500) {
        await page.evaluate((v) => window.scrollTo(0, v), y);
        await page.waitForTimeout(250);
      }
      await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}); // images that started loading while scrolling
      await page.evaluate(() => window.scrollTo(0, 0));
    } catch { /* ignore */ }
    // Elementor hides animated blocks until its JS fires; show them so the screenshot has the full page
    await page.addStyleTag({ content: '.elementor-invisible{visibility:visible!important;opacity:1!important}#wm-ipp-base,#wm-ipp,#donato{display:none!important}' }).catch(() => {});
    await page.waitForTimeout(800);
    try { await page.screenshot({ path: shots[Object.keys(SIZES).indexOf(device)], fullPage: true }); } catch (e) { log('  screenshot failed', device); }

    const styles = await page.evaluate(() => {
      const props = ['font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'color', 'background-color', 'background-image',
        'padding', 'margin', 'border-radius', 'box-shadow', 'text-transform', 'text-align', 'transition', 'animation-name', 'display', 'position'];
      const skip = /^(html|head|script|style|meta|link|noscript|br|path|g|svg|defs|title)$/;
      const block = /^(img|a|button|input|textarea|select|section|header|footer|nav|h[1-6]|li|form|video|iframe|label|p)$/;
      return [...document.querySelectorAll('body, body *')].filter((el) => {
        const t = el.tagName.toLowerCase();
        if (skip.test(t) || !el.getClientRects().length || /^wm-/.test(el.id || '')) return false;
        const s = getComputedStyle(el);
        const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
        return own || block.test(t) || s.backgroundImage !== 'none' || (s.backgroundColor !== 'rgba(0, 0, 0, 0)' && s.backgroundColor !== 'transparent');
      }).map((el) => {
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return { tag: el.tagName.toLowerCase(), class: (el.getAttribute('class') || '').slice(0, 200), text: (el.innerText || '').slice(0, 40),
          x: Math.round(r.x), y: Math.round(r.y + scrollY), width: Math.round(r.width), height: Math.round(r.height),
          style: Object.fromEntries(props.map((p) => [p, s.getPropertyValue(p)])) };
      });
    });
    fs.writeFileSync(styleFiles[Object.keys(SIZES).indexOf(device)], JSON.stringify(styles));

    if (device === 'desktop') {
      let html = await page.content();
      html = html.replace(/<!-- BEGIN WAYBACK TOOLBAR INSERT -->[\s\S]*?<!-- END WAYBACK TOOLBAR INSERT -->/g, '')
        .replace(/<script[^>]+(?:archive\.org|_static)[^>]*>[\s\S]*?<\/script>/g, '')
        .replace(/https?:\/\/web\.archive\.org\/web\/\d+[a-z_]*\//g, '').replace(/\/web\/\d+[a-z_]*\/(?=https?:)/g, '');
      fs.writeFileSync(`${OUT}/html-rendered/${slug}.html`, html);
      if (needInfo) {
        const info = await page.evaluate(() => {
          const count = (arr) => arr.reduce((a, k) => ((a[k] = (a[k] || 0) + 1), a), {});
          return {
            generators: [...document.querySelectorAll('meta[name=generator]')].map((m) => m.content),
            bodyClass: document.body.className,
            stylesheets: [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => l.href),
            scripts: [...document.querySelectorAll('script[src]')].map((x) => x.src),
            iframes: [...document.querySelectorAll('iframe')].map((x) => x.src),
            forms: [...document.querySelectorAll('form')].map((f) => ({ action: f.action, cls: f.className, fields: [...f.elements].map((e) => `${e.tagName.toLowerCase()}:${e.type || ''}:${e.name || ''}`) })),
            widgets: count([...document.querySelectorAll('[data-widget_type]')].map((e) => e.getAttribute('data-widget_type'))),
            fontsUsed: count([...document.querySelectorAll('body *')].filter((e) => e.getClientRects().length).map((e) => getComputedStyle(e).fontFamily)),
            nav: [...document.querySelectorAll('header a, nav a')].map((a) => ({ text: a.textContent.trim().replace(/\s+/g, ' ').slice(0, 60), href: a.href })),
            footerText: (document.querySelector('footer') || {}).innerText || '',
          };
        });
        const clean = (u) => unwrap(u) || u;
        info.stylesheets = info.stylesheets.map(clean); info.scripts = info.scripts.map(clean); info.iframes = info.iframes.map(clean);
        info.forms = info.forms.map((f) => ({ ...f, action: clean(f.action) }));
        info.nav = info.nav.map((n) => ({ ...n, href: clean(n.href) }));
        siteInfo = info;
        fs.writeFileSync(`${OUT}/site-info.json`, JSON.stringify(info, null, 1));
      }
    }
  }
}

(async () => {
  for (const d of ['html-raw', 'html-rendered', 'screenshots', 'styles', 'assets']) fs.mkdirSync(path.join(OUT, d), { recursive: true });
  log(`Site: ${SITE}  Snapshot: ${TS}`);
  // Everything goes through a real browser, the same way your own browser reaches the archive.
  // HEADED=1 shows the browser window. CHROME=1 uses your installed Google Chrome (and its proxy/VPN settings).
  const browser = await chromium.launch({ headless: process.env.HEADED !== '1', ...(process.env.CHROME === '1' ? { channel: 'chrome' } : {}) });
  const ctx = await browser.newContext({ userAgent: UA });
  bpage = await ctx.newPage();
  bpage.setDefaultTimeout(300000);
  log('Opening web.archive.org (slow, can take a few minutes)...');
  try { await bpage.goto(`${WB}/robots.txt`, { waitUntil: 'domcontentloaded', timeout: 300000 }); }
  catch (e) { log(`Could not open web.archive.org in the browser: ${String(e.message).split('\n')[0]}`); await browser.close(); process.exit(1); }
  {
    const t = Date.now();
    log('Connection test: loading the home page snapshot...');
    const r = await get(raw(`https://${SITE}/`), 3);
    if (!r) { log('Connection test FAILED. The browser could not fetch the snapshot. Try again later or with HEADED=1.'); await browser.close(); process.exit(1); }
    log(`Connection test: HTTP ${r.status}, ${r.headers.get('content-type')}, ${Date.now() - t} ms`);
    if (r.status !== 200) log('  The archive did not return the page.');
  }

  // 1. find pages
  addPage(`https://${SITE}/`);
  const rows = await cdxRows();
  log(`CDX: ${rows.length} archived URLs`);
  for (const [orig, mime] of rows) {
    if (/text\/html/.test(mime) && !orig.includes('?')) addPage(orig);
    else if (CDX_MEDIA && bare(new URL(orig).hostname) === SITE && /(css|javascript|font|image|video|audio|pdf)/.test(mime) && !/\/wp-json\//.test(orig)) enqueue(orig);
  }
  for (const u of await sitemapUrls()) addPage(u);
  log(`Pages to capture so far: ${pageQueue.length}`);

  // 2. capture pages (also discovers more pages through links)
  const WORKERS = Number(process.env.WORKERS || 3);
  const SAMPLES = Number(process.env.SAMPLES || 2); // how many blog posts / archive pages to render fully (they share one template)
  const rendered = { post: 0, archive: 0 };
  let n = 0;
  let active = 0;

  const typeOf = (html) => {
    const cls = (html.match(/<body[^>]*class=["']([^"']*)["']/i) || [])[1] || '';
    if (/\bsingle-post\b/.test(cls)) return 'post';
    if (/\b(archive|category|tag|search|paged|blog)\b/.test(cls) && !/\bhome\b/.test(cls)) return 'archive';
    return 'page';
  };

  async function handle(page, url) {
    const slug = slugOf(url);
    n++;
    log(`[${n}/${n + pageQueue.length}] ${url}`);
    const rawFile = `${OUT}/html-raw/${slug}.html`;
    let html;
    if (fs.existsSync(rawFile)) html = fs.readFileSync(rawFile, 'utf8');
    else {
      const r = await get(raw(url));
      const ct = r ? r.headers.get('content-type') || '' : '';
      if (!r || r.status !== 200 || !/html/.test(ct)) { missing.push(`${r ? r.status : 'ERR'} PAGE ${url}`); return; }
      html = await r.text();
      fs.writeFileSync(rawFile, html);
    }
    pageMeta[slug] = metaOf(html, url);
    scanHtml(html, url);
    for (const l of linksOf(html, url)) addPage(l);
    const type = typeOf(html);
    if (type !== 'page') {
      if (rendered[type] >= SAMPLES) { log(`  ${type}: saved HTML only (same template as the samples)`); return; }
      rendered[type]++;
    }
    try { await renderPage(page, url, slug); } catch (e) { log('  render failed:', String(e.message).split('\n')[0]); missing.push(`RENDER-FAILED ${url}`); }
  }

  async function worker() {
    const page = await ctx.newPage();
    page.setDefaultTimeout(300000);
    page.on('response', (res) => {
      const o = unwrap(res.url());
      if (o && ['stylesheet', 'font', 'image', 'media', 'script'].includes(res.request().resourceType())) enqueue(o);
    });
    while (true) {
      const url = pageQueue.shift();
      if (!url) { if (active === 0) return; await sleep(500); continue; }
      active++;
      try { await handle(page, url); } catch (e) { log('  page failed:', String(e.message).split('\n')[0]); } finally { active--; }
    }
  }
  // the home page first, alone, so site-info.json is made once; then the rest in parallel
  const first = pageQueue.shift();
  if (first) { active++; const pg = await ctx.newPage(); pg.setDefaultTimeout(300000); pg.on('response', (res) => { const o = unwrap(res.url()); if (o && ['stylesheet', 'font', 'image', 'media', 'script'].includes(res.request().resourceType())) enqueue(o); }); try { await handle(pg, first); } finally { active--; await pg.close(); } }
  await Promise.all(Array.from({ length: WORKERS }, worker));
  fs.writeFileSync(`${OUT}/pages.txt`, [...pages.values()].join('\n'));
  fs.writeFileSync(`${OUT}/pages-meta.json`, JSON.stringify(pageMeta, null, 1));
  log('Pages done. Now downloading media (the browser stays open for this).');

  // 3. download every asset, original bytes (CSS is scanned for more files until nothing new appears)
  let round = 0;
  while (assetPending.length) {
    const batch = assetPending; assetPending = [];
    log(`Assets round ${++round}: ${batch.length} files`);
    let done = 0;
    await pool(batch, 6, async (u) => { await saveAsset(u); if (++done % 100 === 0) log(`  ${done}/${batch.length}`); });
  }

  fs.writeFileSync(`${OUT}/pages.txt`, [...pages.values()].join('\n'));
  fs.writeFileSync(`${OUT}/pages-meta.json`, JSON.stringify(pageMeta, null, 1));
  fs.writeFileSync(`${OUT}/missing.txt`, [...new Set(missing)].join('\n'));
  await browser.close();
  log(`Done. ${pages.size} pages, ${assetSeen.size} assets, ${new Set(missing).size} not available in the archive (see capture/missing.txt)`);
})();