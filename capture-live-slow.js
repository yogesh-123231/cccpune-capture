// Saves screenshots, HTML, CSS, fonts, images and computed styles of every page.
// Run:  npm i playwright && npx playwright install chromium && node capture.js
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const START = process.argv[2] || 'https://cccpune.com/';
const OUT = 'capture';
const SIZES = { desktop: 1440, tablet: 768, mobile: 390 };
const host = (u) => new URL(u).hostname.replace(/^www\./, '');
const slug = (u) => new URL(u).pathname.replace(/^\/|\/$/g, '').replace(/[^a-z0-9]+/gi, '-') || 'home';

(async () => {
  for (const d of ['screenshots', 'html', 'styles', 'assets']) fs.mkdirSync(path.join(OUT, d), { recursive: true });
  const browser = await chromium.launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(300000);
  const saved = new Set();
  const failed = [];

  page.on('response', async (res) => {
    const url = res.url();
    if (res.status() >= 400) failed.push(`${res.status()} ${url}`);
    if (!['stylesheet', 'font', 'image', 'media'].includes(res.request().resourceType()) || saved.has(url)) return;
    saved.add(url);
    try {
      const u = new URL(url);
      let file = path.join(OUT, 'assets', u.hostname, decodeURIComponent(u.pathname));
      if (u.hostname === 'fonts.googleapis.com') file += `-${saved.size}.css`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, await res.body());
    } catch { /* redirects have no body */ }
  });

  const queue = [START];
  const seen = new Set(queue);
  // Extra page discovery: sitemaps and the WordPress REST API (finds pages that are not linked in the menu)
  const origin = new URL(START).origin;
  const addUrl = (u) => { const c = u.split('#')[0].split('?')[0]; if (c.startsWith(origin) && !seen.has(c) && !/\.(jpe?g|png|webp|gif|pdf|zip|xml)$/i.test(c)) { seen.add(c); queue.push(c); } };
  for (const sm of ['/sitemap_index.xml', '/wp-sitemap.xml', '/sitemap.xml']) {
    try {
      const r = await context.request.get(origin + sm, { timeout: 120000 });
      if (!r.ok()) continue;
      let xml = await r.text();
      const subs = [...xml.matchAll(/<loc>([^<]+\.xml)<\/loc>/g)].map((m) => m[1]);
      for (const sub of subs) { try { xml += await (await context.request.get(sub, { timeout: 120000 })).text(); } catch {} }
      [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).forEach(addUrl);
      break;
    } catch {}
  }
  for (const type of ['pages', 'posts']) {
    try {
      const r = await context.request.get(`${origin}/wp-json/wp/v2/${type}?per_page=100&_fields=link`, { timeout: 120000 });
      if (r.ok()) (await r.json()).forEach((x) => addUrl(x.link));
    } catch {}
  }
  while (queue.length) {
    const url = queue.shift();
    const name = slug(url);
    console.log(url);
    try {
      for (const [device, width] of Object.entries(SIZES)) {
        await page.setViewportSize({ width, height: 900 });
        const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 300000 });
        if (res && res.status() >= 400) failed.push(`${res.status()} ${url}`);
        await page.waitForLoadState('load', { timeout: 180000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 90000 }).catch(() => {});
        await page.waitForTimeout(5000);
        // scroll so lazy images and animations appear
        for (let y = 0; y < await page.evaluate(() => document.body.scrollHeight); y += 600) {
          await page.evaluate((v) => window.scrollTo(0, v), y);
          await page.waitForTimeout(500);
        }
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForTimeout(6000);
        await page.screenshot({ path: `${OUT}/screenshots/${name}-${device}.png`, fullPage: true });
        const styles = await page.evaluate(() => {
          const props = ['font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'color',
            'background-color', 'padding', 'margin', 'border-radius', 'box-shadow'];
          return [...document.querySelectorAll('body, body *')]
            .filter((el) => el.getClientRects().length)
            .map((el) => {
              const s = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return {
                tag: el.tagName.toLowerCase(),
                class: el.getAttribute('class') || '',
                text: (el.innerText || '').slice(0, 60),
                width: Math.round(r.width),
                height: Math.round(r.height),
                style: Object.fromEntries(props.map((p) => [p, s.getPropertyValue(p)])),
              };
            });
        });
        fs.writeFileSync(`${OUT}/styles/${name}-${device}.json`, JSON.stringify(styles, null, 1));
      }
      fs.writeFileSync(`${OUT}/html/${name}.html`, await page.content());
      const links = await page.$$eval('a[href]', (as) => as.map((a) => a.href));
      for (const link of links) {
        if (!link.startsWith('http') || host(link) !== host(START)) continue;
        const clean = link.split('#')[0].split('?')[0];
        if (/\.(jpe?g|png|webp|gif|pdf|zip)$/i.test(clean) || /wp-(admin|login)/.test(clean) || seen.has(clean)) continue;
        seen.add(clean);
        queue.push(clean);
      }
    } catch (err) {
      failed.push(`${url} ${err.message.split('\n')[0]}`);
    }
  }
  try {
    await page.goto(START, { waitUntil: 'domcontentloaded' });
    const info = await page.evaluate(() => ({
      generator: document.querySelector('meta[name=generator]')?.content,
      stylesheets: [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => l.href),
      scripts: [...document.querySelectorAll('script[src]')].map((x) => x.src),
      iframes: [...document.querySelectorAll('iframe')].map((x) => x.src),
      forms: [...document.querySelectorAll('form')].map((f) => ({ action: f.action, cls: f.className })),
      bodyClass: document.body.className,
    }));
    fs.writeFileSync(`${OUT}/site-info.json`, JSON.stringify(info, null, 1));
  } catch {}
  fs.writeFileSync(`${OUT}/pages.txt`, [...seen].join('\n'));
  fs.writeFileSync(`${OUT}/broken.txt`, [...new Set(failed)].join('\n'));
  await browser.close();
  console.log(`Done: ${seen.size} pages saved in ./${OUT}`);
})();
