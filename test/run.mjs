// End-to-end checks against hostile fixture pages, in Chrome for Testing with the unpacked
// extension loaded. Writes screenshots, stitched captures and serialised SVGs to test/out/.
//
//   npm test                 all suites
//   npm test -- svgs shots   just those suites (palette, fonts, fontsource, svgs, panel, pick, shots, markup, shortcuts, tucket, screens)
//   HEADFUL=1 npm test       watch it run
//
// Two test-only changes to the build in test/.build, never shipped:
//  - host_permissions, because activeTab is only granted by a real toolbar click, which
//    automation can't make (the tests call the same togglePanel handler instead);
//  - the panel's shadow root is opened, so Puppeteer can reach inside it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { findChrome } from '../tools/chrome.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = process.env.TG_OUT || path.join(ROOT, 'test/out');
const EXT = path.join(ROOT, 'test/.build');
const EXPECTED_ID = 'ccjmgiaekhnnalcjcoilllnamfpenhlc';
const DPR = 2;
const suites = process.argv.slice(2);
const want = (name) => suites.length === 0 || suites.includes(name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(ok, label, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

// ---------- fixture server ----------

const TYPES = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.ttf': 'font/ttf' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  // The store screenshots' demo site answers as http://halo.audio/ (see --host-resolver-rules).
  if (/^(www\.)?halo\.audio/.test(req.headers.host || '') && url.pathname === '/') url.pathname = '/halo.html';
  if (url.pathname === '/tucket-icon.svg') {
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end(await fs.readFile(path.join(ROOT, 'tools/icon.svg')));
    return;
  }
  if (url.pathname === '/font/serif.ttf') {
    res.writeHead(200, { 'content-type': 'font/ttf' });
    res.end(await fs.readFile('/System/Library/Fonts/Supplemental/Georgia.ttf'));
    return;
  }
  const lazy = url.pathname.match(/^\/lazy\/(\d+)\.svg$/);
  if (lazy) {
    await sleep(120);
    const hue = (Number(lazy[1]) * 57) % 360;
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="240"><rect width="480" height="240" fill="hsl(${hue},70%,45%)"/><text x="240" y="135" font-size="36" text-anchor="middle" fill="#fff" font-family="sans-serif">lazy ${lazy[1]} loaded</text></svg>`);
    return;
  }
  try {
    const file = path.join(ROOT, 'test/fixtures', path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
    const data = await fs.readFile(file);
    const headers = { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' };
    // strict.html imitates GitHub-style CSP: no inline styles, no data: images.
    if (file.endsWith('strict.html')) headers['content-security-policy'] = "default-src 'self'; style-src 'self'; img-src 'self'; script-src 'self'";
    res.writeHead(200, headers);
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ---------- test build + browser ----------

await fs.rm(EXT, { recursive: true, force: true });
await fs.mkdir(OUT, { recursive: true });
for (const p of ['manifest.json', 'src', 'icons']) await fs.cp(path.join(ROOT, p), path.join(EXT, p), { recursive: true });
const manifest = JSON.parse(await fs.readFile(path.join(EXT, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['<all_urls>'];
await fs.writeFile(path.join(EXT, 'manifest.json'), JSON.stringify(manifest, null, 2));
const panelFile = path.join(EXT, 'src/content/panel.js');
const panelSrc = await fs.readFile(panelFile, 'utf8');
if (!panelSrc.includes("attachShadow({ mode: 'closed' })")) throw new Error('panel.js no longer attaches a closed shadow root; update the test build patch');
await fs.writeFile(panelFile, panelSrc.replace("attachShadow({ mode: 'closed' })", "attachShadow({ mode: 'open' })"));

// A throwaway profile, so the stand-in Tucket host can be registered in it (Chrome reads
// <profile>/NativeMessagingHosts on the Mac) without touching any real browser's setup.
const PROFILE = await fs.mkdtemp(path.join(os.tmpdir(), 'tucket-grab-test-'));
const browser = await puppeteer.launch({
  executablePath: await findChrome(),
  userDataDir: PROFILE,
  headless: !process.env.HEADFUL,
  pipe: true,
  defaultViewport: null,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--window-size=1280,860', `--force-device-scale-factor=${DPR}`,
    // Keep drawing while the Mac's display is asleep; otherwise every capture waits for it to wake.
    '--disable-gpu-vsync', '--disable-frame-rate-limit', '--disable-backgrounding-occluded-windows',
    `--host-resolver-rules=MAP *halo.audio 127.0.0.1:${server.address().port}`,
    // halo.audio is served over plain http from this machine: no https upgrade, no loopback block.
    '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2ForTypicallySecureUsers'],
});
const clipboardPerms = ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write'];
await browser.defaultBrowserContext().overridePermissions(`chrome-extension://${EXPECTED_ID}`, clipboardPerms).catch(() => {});
await browser.defaultBrowserContext().overridePermissions(BASE, clipboardPerms).catch(() => {});

const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/src/background.js'), { timeout: 15000 });
const worker = await swTarget.worker();
worker.on('console', (m) => console.log(`    [service worker] ${m.text()}`));
worker.on('error', (e) => console.log(`    [service worker error] ${e.message}`));
const extId = new URL(swTarget.url()).host;

const BUNDLES = {
  palette: ['src/shared/color.js', 'src/content/palette.js'],
  fonts: ['src/shared/color.js', 'src/shared/fonts.js', 'src/content/fonts.js'],
  svgs: ['src/shared/color.js', 'src/content/svgs.js'],
};

async function tg(tabId, bundle, fnPath, ...args) {
  return worker.evaluate(async (tabId, files, fnPath, args) => {
    await chrome.scripting.executeScript({ target: { tabId }, files });
    const [r] = await chrome.scripting.executeScript({
      target: { tabId }, args: [fnPath, args],
      func: (p, a) => { const [ns, fn] = p.split('.'); return globalThis.__tg[ns][fn](...a); },
    });
    return r?.result;
  }, tabId, BUNDLES[bundle], fnPath, args);
}

async function openFixture(name, { dark = false } = {}) {
  const page = await browser.newPage();
  // Always explicit: headless Chrome otherwise follows the Mac's own appearance.
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }]);
  await page.goto(`${BASE}/${name}`, { waitUntil: 'load' });
  await page.bringToFront();
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id, page.url());
  return { page, tabId };
}

// Exactly what a toolbar click does.
async function toggle(tabId) {
  await worker.evaluate(async (id) => globalThis.tucketGrab.togglePanel(await chrome.tabs.get(id)), tabId);
}

async function openPanel(page, tabId, tab) {
  await toggle(tabId);
  await page.waitForSelector('tucket-grab >>> .panel');
  if (tab) await clickIn(page, `[data-tab="${tab}"]`);
  await sleep(250);
}

const clickIn = (page, sel) => page.click(`tucket-grab >>> ${sel}`);
const inPanel = (page, fn, ...args) => page.evaluate((src, args) => {
  const root = document.querySelector('tucket-grab')?.shadowRoot;
  return root ? new Function('root', 'args', `return (${src})(root, ...args)`)(root, args) : null;
}, fn.toString(), args);
const clipboard = (page) => page.evaluate(() => navigator.clipboard.readText().catch((e) => `ERR ${e.message}`));

async function waitForCapture() {
  const target = await browser.waitForTarget((t) => t.url().includes('/src/capture/capture.html'), { timeout: 90000 });
  const page = await target.page();
  await page.waitForFunction(() => document.querySelectorAll('.part img').length && [...document.querySelectorAll('.part img')].every((i) => i.complete && i.naturalWidth), { timeout: 30000 });
  return page;
}

// Pull stitched parts out of the capture page, save them, and run pixel probes in-page.
async function readParts(capturePage, name, probe) {
  const parts = await capturePage.evaluate(async (probeSrc) => {
    const probeFn = probeSrc ? new Function('ctx', 'w', 'h', `return (${probeSrc})(ctx, w, h)`) : null;
    return Promise.all([...document.querySelectorAll('.part img')].map(async (img) => {
      const blob = await (await fetch(img.src)).blob();
      const data = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
      let probed = null;
      if (probeFn) {
        const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        probed = probeFn(ctx, img.naturalWidth, img.naturalHeight);
      }
      return { width: img.naturalWidth, height: img.naturalHeight, data, probed };
    }));
  }, probe ? probe.toString() : null);
  for (const [i, p] of parts.entries()) {
    await fs.writeFile(path.join(OUT, `${name}${parts.length > 1 ? `-${i + 1}` : ''}.png`), Buffer.from(p.data.split(',')[1], 'base64'));
  }
  return parts;
}

const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 8);
const hexOf = (c) => `#${[c.r, c.g, c.b].map((n) => n.toString(16).padStart(2, '0')).join('').toUpperCase()}`;

// ---------- suites ----------

console.log(`\nTucket Grab tests · ${BASE}`);
check(extId === EXPECTED_ID, 'extension ID is pinned by the manifest key', extId);

if (want('palette')) {
  console.log('\nPalette — marketing.html');
  const { page, tabId } = await openFixture('marketing.html');
  const result = await tg(tabId, 'palette', 'palette.scan');
  await fs.writeFile(path.join(OUT, 'palette.json'), JSON.stringify(result, null, 2));
  const hexes = new Set(result.colours.map(hexOf));
  for (const hex of ['#111827', '#6C6CF8', '#10B981', '#E0E7FF', '#1F2937']) check(hexes.has(hex), `palette has ${hex}`);
  const vars = Object.fromEntries(result.variables.map((v) => [v.name, v]));
  check(!!vars['--brand-500'], 'CSS variable --brand-500 found');
  check(!!vars['--brand-700'], 'oklch() variable --brand-700 resolved');
  check(!!vars['--accent'], 'bare-channel HSL variable --accent resolved');
  check(!vars['--radius'] && !vars['--space-4'], 'non-colour variables ignored');
  const brand = result.brand.map(hexOf);
  check(brand[0] === '#F3F4F6', 'Primary is the most-used colour (the grey sections)', brand.join(' '));
  check(brand[1] === '#6C6CF8' && result.brand[1].cta, 'Secondary is the CTA button colour', brand.join(' '));
  check(brand[2] === '#E0E7FF', 'Tertiary is the next most-used distinct colour', brand.join(' '));
  await page.close();

  console.log('\nPalette — cta.html (black buttons, loud cookie banner)');
  const cta = await openFixture('cta.html');
  const r2 = await tg(cta.tabId, 'palette', 'palette.scan');
  const b2 = r2.brand.map(hexOf);
  check(b2[0] === '#FFFFFF', 'Primary is white, the most-used colour', b2.join(' '));
  check(b2[1] === '#000000' && r2.brand[1].cta, 'Secondary is the black CTA, not the pink cookie button', b2.join(' '));
  check(b2[2] === '#FDE68A', 'Tertiary skips the near-white grey and finds the yellow band', b2.join(' '));
  await cta.page.close();
}

if (want('fonts')) {
  console.log('\nFonts — marketing.html');
  const { page, tabId } = await openFixture('marketing.html');
  await page.evaluate(() => document.fonts.ready);
  const result = await tg(tabId, 'fonts', 'fonts.scan');
  await fs.writeFile(path.join(OUT, 'fonts.json'), JSON.stringify({ ...result, used: result.used.map((f) => ({ ...f, sample: `${f.sample.length} bytes` })) }, null, 2));
  const by = Object.fromEntries(result.used.map((f) => [f.family, f]));
  check(by['Test Serif']?.kind === 'web', 'web font resolved as "Test Serif"', by['Test Serif']?.line);
  check(by['Courier New']?.kind === 'system', 'installed font resolved as "Courier New"', by['Courier New']?.line);
  check(by['system-ui']?.kind === 'generic', 'generic family reported as system-ui');
  check(!by['Never Used'], 'declared-but-unused font not listed as used');
  check(/^Test Serif · 64px\/\d+ · 400$/.test(by['Test Serif']?.line || ''), 'line format "Family · size/line · weight"', by['Test Serif']?.line);
  await page.close();
}

if (want('fontsource')) {
  console.log('\nFont sources — fonts.html (needs the network: Google Fonts + Fontsource)');
  const { page, tabId } = await openFixture('fonts.html');
  await page.evaluate(() => document.fonts.ready);
  await sleep(500);
  const { used } = await tg(tabId, 'fonts', 'fonts.scan');
  const by = Object.fromEntries(used.map((f) => [f.family, f]));
  check(by.Inter?.source === 'google', 'Inter is recognised as Google Fonts from the stylesheet URL', by.Inter?.source);
  check(by['Roboto Mono']?.source === 'self', 'self-hosted Roboto Mono is marked as the site’s own file', by['Roboto Mono']?.source);
  await openPanel(page, tabId, 'font');
  await page.waitForFunction(() => {
    const root = document.querySelector('tucket-grab')?.shadowRoot;
    return root && root.querySelectorAll('.pill.go').length >= 4;
  }, { timeout: 15000 }).catch(() => {});
  const links = await inPanel(page, (r) => Object.fromEntries([...r.querySelectorAll('.font')].map((f) => [f.querySelector('.sample').textContent, f.querySelector('.pill.go') ? `${f.querySelector('.pill.go').textContent} ${f.querySelector('.pill.go').href}` : ''])));
  check(/^Download free .*fonts\.google\.com\/specimen\/Inter$/.test(links.Inter || ''), 'Inter: Download free → Google Fonts', links.Inter);
  check(/^Download free .*fonts\.google\.com\/specimen\/Roboto\+Mono$/.test(links['Roboto Mono'] || ''), 'Roboto Mono: Fontsource knows it’s a free Google font', links['Roboto Mono']);
  check(/^Download free .*fonts\.google\.com\/specimen\/Lexend$/.test(links['Lexend Variable'] || ''), '“Lexend Variable” is still found as free Lexend', links['Lexend Variable']);
  check(/^Find to buy .*myfonts\.com\/search\?query=Acme%20Grotesk%20Pro$/.test(links['Acme Grotesk Pro'] || ''), 'unknown commercial font: Find to buy', links['Acme Grotesk Pro']);
  const sent = await worker.evaluate(async () => Object.keys((await chrome.storage.local.get('fontLookups')).fontLookups || {}));
  check(sent.includes('roboto-mono') && !sent.includes('inter'), 'only fonts the page doesn’t name get looked up', sent.join(', '));
  await page.screenshot({ path: path.join(OUT, 'panel-font-sources.png'), clip: { x: 1280 - 400, y: 0, width: 400, height: 860 } });
  await page.close();
}

if (want('svgs')) {
  console.log('\nSVG serialiser — svgs.html');
  const { page, tabId } = await openFixture('svgs.html');
  const { items } = await tg(tabId, 'svgs', 'svgs.scan');
  await fs.mkdir(path.join(OUT, 'svgs'), { recursive: true });
  for (const item of items) if (item.markup) await fs.writeFile(path.join(OUT, 'svgs', `${item.id}-${(item.name || item.source).replace(/\W+/g, '-')}.svg`), item.markup);
  await fs.writeFile(path.join(OUT, 'svgs.json'), JSON.stringify(items, null, 2));
  const find = (pred) => items.find((i) => i.markup && pred(i.markup, i));
  check(items.every((i) => !i.markup || !/currentcolor/i.test(i.markup)), 'no currentColor left in any output');
  const tri = find((m) => m.includes('M12 2 2 22h20z'));
  check(tri && /fill="#E11D48"/.test(tri.markup), 'currentColor icon resolved to #E11D48');
  const logo = find((m) => m.includes('M5 35 40 5 75 35z'));
  check(logo && /fill="#F97316"/.test(logo.markup) && /viewBox="0 0 80 40"/.test(logo.markup), 'page-stylesheet fill baked in, viewBox added');
  const heartUse = find((m, i) => i.source === 'Inline SVG' && m.includes('M12 21s'));
  check(heartUse && heartUse.markup.includes('#0EA5E9') && !heartUse.markup.includes('<use'), '<use> inlined with resolved colour');
  const grad = find((m) => m.includes('url(#brand-grad)'));
  check(grad && grad.markup.includes('<linearGradient'), 'out-of-tree gradient copied in');
  check(!!find((m) => m.includes('viewBox="0 0 1200 800"')), '<img> SVG file fetched');
  const decoded = await page.evaluate(async (markups) => Promise.all(markups.map(async (m) => {
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(m)}`;
    try { await img.decode(); return img.naturalWidth > 0; } catch { return false; }
  })), items.filter((i) => i.markup).map((i) => i.markup));
  check(decoded.every(Boolean), 'every SVG decodes standalone', `${decoded.filter(Boolean).length}/${decoded.length}`);
  await page.close();
}

if (want('panel')) {
  console.log('\nPanel — opens from the toolbar, four tabs, copies');
  const { page, tabId } = await openFixture('marketing.html');
  await openPanel(page, tabId, 'shot');
  check(await inPanel(page, (r) => r.querySelectorAll('[data-tab]').length) === 4, 'four tabs');
  check(await inPanel(page, (r) => [...r.querySelectorAll('[data-shot]')].map((b) => b.textContent.trim()).join('|')) === 'Full page|Visible area|Selected area', 'three screenshot types');

  // No Tucket pitch up front: the tools live on the screenshot result page.
  check(await inPanel(page, (r) => !r.querySelector('[data-tool]') && !/With Tucket/.test(r.textContent)), 'panel opens without the Tucket tools');

  // Colour: brand swatch copies a hex literal, format toggle switches to rgb().
  await clickIn(page, '[data-tab="colour"]');
  await page.waitForSelector('tucket-grab >>> .sw');
  const roles = await inPanel(page, (r) => [...r.querySelectorAll('.sw .role')].map((e) => e.textContent).join(','));
  check(roles === 'Primary,Secondary · CTA,Tertiary', 'primary, CTA secondary and tertiary shown', roles);
  await clickIn(page, '.sw');
  await sleep(250);
  const hex = await clipboard(page);
  check(/^#[0-9A-F]{6}$/.test(hex), 'brand swatch puts a hex literal on the clipboard', hex);
  await clickIn(page, '[data-format="rgb"]');
  await sleep(200);
  await clickIn(page, '.sw');
  await sleep(250);
  const rgb = await clipboard(page);
  check(/^rgb\(/.test(rgb), 'format toggle switches the output to rgb()', rgb);
  await clickIn(page, '[data-format="hex"]');

  // Font: list, then inspect a heading and copy its style.
  await clickIn(page, '[data-tab="font"]');
  await page.waitForSelector('tucket-grab >>> .font');
  const families = await inPanel(page, (r) => [...r.querySelectorAll('.font .sample')].map((e) => e.textContent));
  check(families.includes('Test Serif') && families.includes('Courier New'), 'font list shows the page’s families', families.join(', '));
  const sampleFont = await inPanel(page, (r) => [...r.querySelectorAll('.font .sample')].find((e) => e.textContent === 'Test Serif')?.style.fontFamily);
  check(/Test Serif/.test(sampleFont || ''), 'sample is set in the page’s own web font', sampleFont);
  await clickIn(page, '[data-act="inspect"]');
  const h1 = await (await page.$('h1')).boundingBox();
  let ctaClicked = false;
  await page.exposeFunction('__h1Clicked', () => { ctaClicked = true; });
  await page.evaluate(() => document.querySelector('h1').addEventListener('click', () => window.__h1Clicked()));
  await page.mouse.move(h1.x + 40, h1.y + h1.height / 2);
  await sleep(200);
  check(/Test Serif/.test(await inPanel(page, (r) => (r.querySelector('.tip').hidden ? '' : r.querySelector('.tip').textContent))), 'hovering text shows its font');
  await page.screenshot({ path: path.join(OUT, 'panel-font-inspect.png') });
  await page.mouse.click(h1.x + 40, h1.y + h1.height / 2);
  await sleep(250);
  check(/^Test Serif · 64px\/\d+ · 400$/.test(await clipboard(page)), 'clicking text copies its style line');
  check(!ctaClicked, 'the page never sees the click');

  // Esc leaves inspect, a second Esc closes; the toolbar handler toggles.
  await page.keyboard.press('Escape');
  check(await inPanel(page, (r) => r.querySelector('[data-act="inspect"]').getAttribute('aria-checked')) === 'false', 'Esc turns inspect off first');
  await page.keyboard.press('Escape');
  check(await page.evaluate(() => !document.querySelector('tucket-grab')), 'second Esc closes the panel');
  await toggle(tabId);
  await page.waitForSelector('tucket-grab');
  await toggle(tabId);
  await sleep(100);
  check(await page.evaluate(() => !document.querySelector('tucket-grab')), 'toolbar click toggles the panel closed');
  await page.close();

  // A page extensions can't touch: the per-tab popup explains.
  const blocked = await browser.newPage();
  await blocked.goto('chrome://version');
  const blockedTab = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]);
  const opened = browser.waitForTarget((t) => t.url().endsWith('/src/blocked/blocked.html'), { timeout: 5000 }).then(() => true, () => false);
  await worker.evaluate((tab) => globalThis.tucketGrab.togglePanel(tab), blockedTab);
  check(await opened, 'protected page gets the “can’t grab here” card');
  // The card clears its per-tab popup as it opens, so the next click on a normal page opens the panel.
  await sleep(300);
  check(await worker.evaluate((id) => chrome.action.getPopup({ tabId: id }), blockedTab.id) === '', 'and resets the toolbar for next time');
  // The popup itself can't be driven here; the same page opened in a tab can.
  const card = await browser.newPage();
  await card.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await card.setViewport({ width: 300, height: 316, deviceScaleFactor: DPR });
  await card.goto(`chrome-extension://${extId}/src/blocked/blocked.html`);
  check(await card.evaluate(() => !!document.querySelector('#shot') && !!document.querySelector('#pick')), 'and offers a screenshot and the colour picker there');
  await card.screenshot({ path: path.join(OUT, 'screen-locked-page.png') });
  await card.close();
  await blocked.close();

  // A page Grab can't script but may capture (its own welcome page stands in for chrome:// and
  // the Web Store, which need a real toolbar click): a full-page shortcut falls back to the
  // visible area and says why.
  const locked = await browser.newPage();
  await locked.goto(`chrome-extension://${extId}/src/welcome/welcome.html`);
  await locked.bringToFront();
  // Without the "tabs" permission the worker can't read an extension page's URL; it's the active tab.
  const lockedTab = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]);
  await worker.evaluate(async (tab) => globalThis.tucketGrab.runCommand('shot-full', tab), lockedTab);
  const lockedCapture = await waitForCapture();
  const lockedMeta = await lockedCapture.$eval('#page-meta', (e) => e.textContent);
  const lockedNotes = await lockedCapture.$eval('#notes', (e) => (e.hidden ? '' : e.textContent));
  check(lockedMeta.startsWith('Visible area'), 'on a locked page, a full-page shortcut takes the visible area', lockedMeta.split(' · ')[0]);
  check(/locks this page/.test(lockedNotes), 'and the result says why', lockedNotes.slice(0, 50));
  const lockedSize = await lockedCapture.$eval('.part img', (i) => i.naturalWidth);
  check(lockedSize === (await locked.evaluate(() => innerWidth)) * DPR, 'sharp at the screen’s pixel ratio', `${lockedSize}px`);
  await lockedCapture.close();
  await locked.close();
}

if (want('pick')) {
  console.log('\nSVG pick mode — svgs.html');
  const { page, tabId } = await openFixture('svgs.html');
  let pageClicks = 0;
  await page.exposeFunction('__svgClicked', () => { pageClicks++; });
  await page.evaluate(() => document.querySelector('.icon').addEventListener('click', () => window.__svgClicked()));
  await openPanel(page, tabId, 'svg');
  const icon = await (await page.$('.icon')).boundingBox();
  await page.mouse.move(icon.x + icon.width / 2, icon.y + icon.height / 2);
  await sleep(150);
  const label = await inPanel(page, (r) => (r.querySelector('.tag').hidden ? '' : r.querySelector('.tag').textContent));
  check(/^Icon · 24×24$/.test(label), 'hovering an SVG outlines it with its kind and size', label);
  await page.mouse.click(icon.x + icon.width / 2, icon.y + icon.height / 2);
  await sleep(400);
  const clip = await clipboard(page);
  check(clip.startsWith('<svg') && clip.includes('fill="#E11D48"'), 'click grabs the real SVG to the clipboard', clip.slice(0, 60));
  check(pageClicks === 0, 'the page never sees the click');
  check(await inPanel(page, (r) => !!r.querySelector('.preview svg')), 'grabbed SVG previews in the panel');
  const ghosts = await inPanel(page, (r) => [...r.querySelectorAll('.ghost')].filter((g) => !g.hidden).length);
  check(ghosts >= 8, 'every grabbable SVG on the page is outlined at once', `${ghosts} outlined`);
  const chevron = await page.evaluate(() => { const r = document.querySelector('.faded-chevron svg').getBoundingClientRect(); return { x: r.x, y: r.y }; });
  const ghostOnChevron = await inPanel(page, (r, c) => [...r.querySelectorAll('.ghost')].some((g) => { const b = g.getBoundingClientRect(); return !g.hidden && Math.abs(b.x - c.x) < 6 && Math.abs(b.y - c.y) < 6; }), chevron);
  check(!ghostOnChevron, 'an SVG faded out by its parent (a hover-only chevron) isn’t outlined');
  check(/\d+ SVGs on this page|more outlined/.test(await inPanel(page, (r) => r.querySelector('.body').textContent)), 'the panel says how many there are');
  await page.screenshot({ path: path.join(OUT, 'panel-svg-grabbed.png') });

  await clickIn(page, '[data-tab="colour"]');
  await sleep(200);
  check(await inPanel(page, (r) => r.querySelector('.ghosts').hidden || !r.querySelectorAll('.ghost').length), 'outlines clear when the SVG tab is left');
  await clickIn(page, '[data-tab="svg"]');
  await sleep(300);
  const img = await (await page.$('img[src*="illustration"]')).boundingBox();
  await page.mouse.click(img.x + 30, img.y + 30);
  await sleep(500);
  check((await clipboard(page)).includes('viewBox="0 0 1200 800"'), '<img> SVG file grabbed by clicking it');
  const bag = await page.evaluate(() => { const r = document.querySelector('.nav-bag svg').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await page.mouse.move(bag.x - 30, bag.y);
  await page.mouse.move(bag.x, bag.y, { steps: 4 });
  await sleep(150);
  const bagLabel = await inPanel(page, (r) => (r.querySelector('.tag').hidden ? '' : r.querySelector('.tag').textContent));
  check(/20×20/.test(bagLabel), 'an icon whose SVG ignores the pointer still outlines on hover', bagLabel);
  await page.mouse.click(bag.x, bag.y);
  await sleep(400);
  check((await clipboard(page)).includes('#0EA5E9'), 'and clicking grabs it', (await clipboard(page)).slice(0, 50));
  check(await inPanel(page, (r) => r.querySelectorAll('.thumb').length) === 3, 'every grab is listed');
  await page.close();

  console.log('\nStrict CSP — strict.html');
  const strict = await openFixture('strict.html');
  const cspErrors = [];
  strict.page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspErrors.push(m.text()); });
  await openPanel(strict.page, strict.tabId, 'colour');
  await sleep(400);
  const styled = await inPanel(strict.page, (r) => getComputedStyle(r.querySelector('.panel')).borderRadius);
  check(styled === '28px', 'panel is styled under a strict CSP', styled);
  await strict.page.screenshot({ path: path.join(OUT, 'panel-strict-csp.png') });
  check(cspErrors.length === 0, 'no CSP violations', cspErrors[0]?.slice(0, 80));
  await strict.page.close();
}

if (want('shots')) {
  console.log('\nFull-page screenshot — marketing.html (fixed header, sticky nav, lazy images, chat bubble)');
  {
    const { page, tabId } = await openFixture('marketing.html');
    const layout = await page.evaluate(() => ({
      scrollH: document.documentElement.scrollHeight,
      clientW: document.documentElement.clientWidth,
      lazyTops: [...document.querySelectorAll('img.lazy')].map((i) => ({ y: i.getBoundingClientRect().top + scrollY + 120, x: i.getBoundingClientRect().left + 240 })),
    }));
    await openPanel(page, tabId, 'shot');
    await clickIn(page, '[data-shot="full"]');
    const capture = await waitForCapture();
    const parts = await readParts(capture, 'shot-marketing', (ctx, w, h) => {
      const rgbAt = (x, y) => { const d = ctx.getImageData(x, y, 1, 1).data; return [d[0], d[1], d[2]]; };
      const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 8);
      let headerRows = 0, chatRows = 0;
      const chatX = w - (24 + 28) * 2;
      for (let y = 0; y < h; y += 1) {
        if (near(rgbAt(8, y), [17, 24, 39])) headerRows++;
        if (near(rgbAt(chatX, y), [16, 185, 129])) chatRows++;
      }
      // Where the panel floats (top right), the capture must show the page's dark header.
      return { headerRows, chatRows, underPanel: rgbAt(w - 200 * 2, 30 * 2) };
    });
    const total = parts.reduce((s, p) => s + p.height, 0);
    check(Math.abs(total - layout.scrollH * DPR) <= DPR * 2, 'stitched height matches the page at 2× DPR', `${total} vs ${layout.scrollH * DPR}`);
    check(parts[0].width === layout.clientW * DPR, 'width excludes the scrollbar, at DPR', `${parts[0].width}`);
    check(parts[0].probed.headerRows <= 64 * DPR + 4, 'fixed header appears once', `${parts[0].probed.headerRows} rows`);
    check(parts[0].probed.chatRows <= 56 * DPR + 4, 'fixed chat bubble appears once', `${parts[0].probed.chatRows} rows`);
    const [r, g, b] = parts[0].probed.underPanel;
    check(Math.abs(r - 17) < 8 && Math.abs(g - 24) < 8 && Math.abs(b - 39) < 8, 'the panel never appears in the capture', `${r},${g},${b}`);
    const lazy = await capture.evaluate(async (tops, dpr) => {
      const img = document.querySelector('.part img');
      const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return tops.map(({ x, y }) => [...ctx.getImageData(x * dpr, y * dpr, 1, 1).data.slice(0, 3)]);
    }, layout.lazyTops, DPR);
    check(lazy.every(([r, g, b]) => !(r === 221 && g === 221 && b === 221)), 'lazy images loaded before capture');
    const restored = await page.evaluate(() => ({ y: scrollY, header: getComputedStyle(document.querySelector('header')).visibility, nav: getComputedStyle(document.querySelector('nav.sub')).position }));
    check(restored.y === 0 && restored.header === 'visible' && restored.nav === 'sticky', 'page restored afterwards', JSON.stringify(restored));
    await page.bringToFront();
    check(await page.evaluate(() => document.querySelector('tucket-grab')?.style.display !== 'none'), 'panel comes back after the capture');

    // Export formats: save each one for real and check the bytes that land on disk.
    const downloads = path.join(OUT, 'downloads');
    await fs.rm(downloads, { recursive: true, force: true });
    await fs.mkdir(downloads, { recursive: true });
    const browserSession = await browser.target().createCDPSession();
    await browserSession.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    await capture.bringToFront();
    const MAGIC = {
      png: (b) => b[0] === 0x89 && b.subarray(1, 4).toString('latin1') === 'PNG',
      jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
      webp: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
      pdf: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
    };
    for (const [fmt, ext] of [['png', 'png'], ['jpeg', 'jpg'], ['webp', 'webp'], ['pdf', 'pdf']]) {
      await pickFormat(capture, fmt);
      check(await capture.$eval('#save-main', (b) => b.textContent) === `Save as ${fmt === 'jpeg' ? 'JPEG' : fmt === 'webp' ? 'WebP' : fmt.toUpperCase()}`, `the Save button now reads “Save as ${fmt.toUpperCase()}”`);
      let file = null;
      for (let i = 0; i < 60 && !file; i++) {
        await sleep(250);
        const names = await fs.readdir(downloads).catch(() => []);
        file = names.find((n) => n.endsWith(`.${ext}`) && !n.endsWith('.crdownload'));
      }
      if (!file) { check(false, `saves ${fmt.toUpperCase()}`, 'no file appeared'); continue; }
      const bytes = await fs.readFile(path.join(downloads, file));
      check(MAGIC[ext](bytes), `saves a real ${fmt.toUpperCase()} file`, `${file} · ${(bytes.length / 1e6).toFixed(1)} MB`);
      if (ext === 'pdf') {
        const text = bytes.subarray(0, 2000).toString('latin1') + bytes.subarray(-2000).toString('latin1');
        const media = text.match(/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/);
        check(/DCTDecode/.test(text) && /\/Type \/Page[^s]/.test(text) && /%%EOF/.test(text), 'the PDF has an image page and a proper trailer');
        check(media && Math.abs(Number(media[1]) - (parts[0].width / DPR) * 0.75) < 1, 'the PDF page is the page\u2019s real size in points', media?.slice(1).join(' × '));
      }
    }
    await capture.close();
    await page.close();
  }

  console.log('\nFull-page screenshot — body-scroll.html (window locked, <body> is the scroller)');
  {
    const { page, tabId } = await openFixture('body-scroll.html');
    await worker.evaluate(async (id) => globalThis.tucketGrab.runCommand('shot-full', await chrome.tabs.get(id)), tabId);
    const capture = await waitForCapture();
    const parts = await readParts(capture, 'shot-body-scroll', (ctx, w, h) => [...ctx.getImageData(w / 2, h - 40, 1, 1).data.slice(0, 3)]);
    const total = parts.reduce((s, p) => s + p.height, 0);
    check(Math.abs(total - 3000 * DPR) <= DPR * 2, 'the whole body is captured, not one screen', `${total / DPR}px of 3000`);
    check(near(parts.at(-1).probed, [0xd3, 0x54, 0x00]), 'it ends on the last band', parts.at(-1).probed.join(','));
    check(await page.evaluate(() => document.body.scrollTop) === 0, 'the body is scrolled back afterwards');
    await capture.close();
    await page.close();
  }

  console.log('\nFull-page screenshot — ledger.html (every row numbered; sidebars, snapping, shadow header, consent wall, late section)');
  {
    const { page, tabId } = await openFixture('ledger.html');
    await worker.evaluate(async (id) => globalThis.tucketGrab.runCommand('shot-full', await chrome.tabs.get(id)), tabId);
    const capture = await waitForCapture();
    const parts = await readParts(capture, 'shot-ledger', (ctx, w, h) => {
      const at = (x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
      const row = (x, y) => { const [r, g, b] = at(x, y); return Math.abs(b - 90) < 6 ? Math.round((r - 40) / 16) + 12 * Math.round((g - 40) / 16) : -1; };
      const bands = (x, rgb) => { let n = 0, on = false; for (let y = 0; y < h; y++) { const hit = at(x, y).every((v, i) => Math.abs(v - rgb[i]) < 10); if (hit && !on) n++; on = hit; } return n; };
      const rowH = Math.round(h / 120);
      const wrong = [];
      let words = 0;
      for (let n = 0; n < 120; n++) {
        const y0 = n * rowH;
        // Top, middle and foot of each row, on both edges of the page.
        for (const dy of [3, rowH / 2, rowH - 4]) for (const x of [20, w - 20]) if (row(x, Math.round(y0 + dy)) !== n) wrong.push(`${n}@${x < 50 ? 'left' : 'right'}`);
        const d = ctx.getImageData(Math.round(w * 0.45), y0 + Math.round(rowH * 0.25), 120, Math.round(rowH / 2)).data;
        let lit = false;
        for (let i = 0; i < d.length; i += 4) if (d[i] > 110) { lit = true; break; }
        if (lit) words++;
      }
      return { wrong: [...new Set(wrong)].slice(0, 8), words, side: bands(Math.round(w * (120 / (w / 2)) / 2) * 2, [255, 0, 200]), header: bands(Math.round(w * 0.7), [0, 229, 255]), wall: bands(Math.round(w / 2) - 260, [255, 214, 10]) };
    });
    check(parts.length === 1 && Math.abs(parts[0].height - 6000 * DPR) <= DPR * 2, 'the late section is in, at full height', `${parts.map((p) => p.height).join('+')} vs ${6000 * DPR}`);
    const p = parts[0].probed;
    check(p.wrong.length === 0, 'all 120 rows are there, in order, edge to edge', p.wrong.join(' '));
    check(p.words >= 118, 'text that fades in on scroll is caught fully visible', `${p.words}/120`);
    check(p.side === 1, 'the sticky sidebar appears once', `${p.side}`);
    check(p.header === 1, 'the header in a shadow root appears once', `${p.header}`);
    check(p.wall <= 1, 'the consent wall appears at most once', `${p.wall}`);
    const back = await page.evaluate(() => ({ side: getComputedStyle(document.querySelector('.side')).position, sheets: document.adoptedStyleSheets.length, wall: getComputedStyle(document.querySelector('.wall')).visibility }));
    check(back.side === 'sticky' && back.sheets === 0 && back.wall === 'visible', 'the page is put back exactly', JSON.stringify(back));
    await capture.close();
    await page.close();
  }

  console.log('\nStop part way — long.html (36,000px), Esc during the capture');
  {
    const { page, tabId } = await openFixture('long.html');
    await worker.evaluate(async (id) => globalThis.tucketGrab.runCommand('shot-full', await chrome.tabs.get(id)), tabId);
    // Wait for a few screens, then press Esc on the page.
    await worker.evaluate(() => new Promise((resolve) => {
      const on = (msg) => { if (msg?.type === 'shot:progress' && msg.progress.phase === 'capturing' && msg.progress.current >= 4) { chrome.runtime.onMessage.removeListener(on); resolve(); } };
      chrome.runtime.onMessage.addListener(on);
      setTimeout(resolve, 20000);
    }));
    await page.keyboard.press('Escape');
    const capture = await waitForCapture();
    const parts = await readParts(capture, 'shot-stopped');
    const total = parts.reduce((s, p) => s + p.height, 0) / DPR;
    check(total > 860 && total < 36000 - 1, 'stopping keeps what was captured so far', `${total}px of 36000`);
    const notes = await capture.$eval('#notes', (e) => (e.hidden ? '' : e.textContent));
    check(/Stopped early/.test(notes), 'the result page says it was stopped early', notes.slice(0, 60));
    check(await page.evaluate(() => scrollY) === 0, 'the page is scrolled back afterwards');
    await capture.close();
    await page.close();
  }

  console.log('\nFull-page screenshot — linkedin.html (revealed bar, sticky rail, messaging, 14k elements)');
  {
    if (process.env.TG_DEBUG) await worker.evaluate(() => { globalThis.TG_DEBUG_BAND = true; });
    const { page, tabId } = await openFixture('linkedin.html');
    const layout = await page.evaluate(() => ({ h: document.documentElement.scrollHeight, w: document.documentElement.clientWidth }));
    await openPanel(page, tabId, 'shot');
    await clickIn(page, '[data-shot="full"]');
    const capture = await waitForCapture();
    const parts = await readParts(capture, 'shot-linkedin', (ctx, w, h) => {
      const bands = (x, rgb) => {
        let n = 0, on = false;
        for (let y = 0; y < h; y++) {
          const d = ctx.getImageData(x, y, 1, 1).data;
          const hit = Math.abs(d[0] - rgb[0]) < 10 && Math.abs(d[1] - rgb[1]) < 10 && Math.abs(d[2] - rgb[2]) < 10;
          if (hit && !on) n++;
          on = hit;
        }
        return n;
      };
      return { w, h };
    });
    // Probe positions come from the live page, in CSS px, scaled to the capture.
    const spots = await page.evaluate(() => {
      const c = (sel) => { const r = document.querySelector(sel).getBoundingClientRect(); return { x: r.left + r.width / 2 + scrollX, y: r.top + scrollY }; };
      return { avatar: c('.avatar'), rail: c('.railmark') };
    });
    const counts = await capture.evaluate(async (spots, dpr) => {
      const img = document.querySelector('.part img');
      const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      const h = img.naturalHeight;
      const bands = (x, rgb) => {
        let n = 0, on = false;
        for (let y = 0; y < h; y++) {
          const d = ctx.getImageData(x, y, 1, 1).data;
          const hit = Math.abs(d[0] - rgb[0]) < 12 && Math.abs(d[1] - rgb[1]) < 12 && Math.abs(d[2] - rgb[2]) < 12;
          if (hit && !on) n++;
          on = hit;
        }
        return n;
      };
      return {
        mini: bands(Math.round(40 * dpr), [10, 102, 194]),
        avatar: bands(Math.round(spots.avatar.x * dpr), [195, 125, 22]),
        rail: bands(Math.round(spots.rail.x * dpr), [145, 89, 7]),
        msg: bands(img.naturalWidth - Math.round(100 * dpr), [5, 118, 66]),
      };
    }, spots, DPR);
    check(counts.mini <= 1, 'the scroll-revealed profile bar isn’t repeated', `${counts.mini} bands`);
    check(counts.avatar === 1, 'the top card appears once', `${counts.avatar} bands`);
    check(counts.rail === 1, 'the sticky right rail appears once', `${counts.rail} bands`);
    check(counts.msg <= 1, 'the Messaging bar appears at most once', `${counts.msg} bands`);
    check(Math.abs(parts[0].height - layout.h * DPR) <= DPR * 4, 'the capture is the page’s full height', `${parts[0].height} vs ${layout.h * DPR}`);
    await capture.close();
    await page.close();
  }

  console.log('\nFull-page screenshot — app.html (Gemini-shaped: sidebar, top bar, scrolling panel, composer)');
  {
    const { page, tabId } = await openFixture('app.html');
    const layout = await page.evaluate(() => {
      const m = document.querySelector('main');
      const r = m.getBoundingClientRect();
      return { panelH: m.scrollHeight, top: r.top, bottom: innerHeight - r.bottom, vw: innerWidth, vh: innerHeight };
    });
    await openPanel(page, tabId, 'shot');
    await clickIn(page, '[data-shot="full"]');
    const capture = await waitForCapture();
    const parts = await readParts(capture, 'shot-app', (ctx, w, h) => {
      const at = (x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
      const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 8);
      let sidebarRows = 0;
      for (let y = 0; y < h; y++) if (near(at(60, y), [30, 31, 32])) sidebarRows++;
      return { sidebarRows, topbar: at(600, 20), bottomBand: at(600, h - 10), midSidebar: at(60, Math.round(h * 0.6)) };
    });
    const expected = Math.round((layout.top + layout.panelH + layout.bottom) * DPR);   // the panel plus its bars
    check(parts[0].width === layout.vw * DPR, 'keeps the whole window width, sidebar included', `${parts[0].width} vs ${layout.vw * DPR}`);
    check(Math.abs(parts[0].height - expected) <= DPR * 2, 'expands the scrolling panel to its full height', `${parts[0].height} vs ${expected}`);
    check(near(parts[0].probed.topbar, [27, 28, 29]), 'the top bar is there, once', parts[0].probed.topbar.join(','));
    check(parts[0].probed.sidebarRows > parts[0].height * 0.9, 'the sidebar runs the whole height', `${parts[0].probed.sidebarRows}/${parts[0].height}`);
    check(near(parts[0].probed.midSidebar, [30, 31, 32]), 'sidebar colour carries past the first screen', parts[0].probed.midSidebar.join(','));
    check(near(parts[0].probed.bottomBand, [19, 19, 20]) || near(parts[0].probed.bottomBand, [30, 31, 32]), 'the composer bar sits at the bottom', parts[0].probed.bottomBand.join(','));
    const notes = await capture.evaluate(() => document.querySelector('#notes').textContent);
    check(/sidebar and bars/.test(notes), 'the capture page explains where the sidebar came from');
    await capture.close();
    await page.close();
  }

  console.log('\nFull-page screenshot — app-fixed.html (sidebar inside a full-window fixed shell)');
  {
    const { page, tabId } = await openFixture('app-fixed.html');
    await openPanel(page, tabId, 'shot');
    await clickIn(page, '[data-shot="full"]');
    const capture = await waitForCapture();
    const parts = await readParts(capture, 'shot-app-fixed', (ctx, w, h) => {
      const at = (x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
      const isMarker = (p) => Math.abs(p[0] - 255) < 10 && Math.abs(p[1] - 87) < 12 && Math.abs(p[2] - 34) < 12;
      // The rail's orange marker must appear exactly once, in one unbroken band.
      let bands = 0, rows = 0, inBand = false;
      for (let y = 0; y < h; y++) {
        const on = isMarker(at(120, y));
        if (on) rows++;
        if (on && !inBand) bands++;
        inBand = on;
      }
      let composerBands = 0, wasOn = false;
      for (let y = 0; y < h; y++) {
        const p = at(1200, y);
        const on = Math.abs(p[0] - 0) < 6 && Math.abs(p[1] - 184) < 6 && Math.abs(p[2] - 148) < 6;
        if (on && !wasOn) composerBands++;
        wasOn = on;
      }
      let blank = 0;
      for (let y = 0; y < h; y++) { const p = at(1200, y); if (p[0] > 250 && p[1] > 250 && p[2] > 250) blank++; }
      // The rail is 300px wide and lies 40px over the scrolling panel: its edge must run straight.
      const edge = [0.2, 0.5, 0.8].map((f) => at(590, Math.round(h * f)));
      return { bands, rows, composerBands, blank, edge, railMid: at(120, Math.round(h * 0.7)) };
    });
    const probe = parts[0].probed;
    check(probe.bands === 1, 'the sidebar appears once, not on every screen', `${probe.bands} bands, ${probe.rows} rows`);
    check(probe.composerBands <= 1, 'the composer appears once', `${probe.composerBands} bands`);
    check(probe.edge.every((c) => Math.abs(c[0] - 30) < 4 && Math.abs(c[2] - 32) < 4), 'a sidebar lying over the panel keeps its edge all the way down', probe.edge.map((c) => c.join(',')).join(' '));
    check(Math.abs(probe.railMid[0] - 30) < 6 && Math.abs(probe.railMid[1] - 31) < 6, 'the rail keeps its own background below the first screen', probe.railMid.join(','));
    check(probe.blank === 0, 'no blank strip anywhere in the image', `${probe.blank} rows`);
    await capture.close();
    await page.close();
  }

  console.log('\nFull-page screenshot — docs.html (inner scroll panel)');
  {
    const { page, tabId } = await openFixture('docs.html');
    const layout = await page.evaluate(() => ({ h: document.querySelector('main').scrollHeight, vw: innerWidth }));
    await openPanel(page, tabId, 'shot');
    await clickIn(page, '[data-shot="full"]');
    const capture = await waitForCapture();
    const parts = await readParts(capture, 'shot-docs', (ctx, w, h) => {
      let tocRows = 0;
      for (let y = 0; y < h; y++) { const d = ctx.getImageData(700, y, 1, 1).data; if (Math.abs(d[0] - 253) < 6 && Math.abs(d[1] - 230) < 6 && Math.abs(d[2] - 138) < 8) tocRows++; }
      return { tocRows };
    });
    check(Math.abs(parts[0].height - layout.h * DPR) <= DPR * 2, 'captured the whole scrolling panel', `${parts[0].height} vs ${layout.h * DPR}`);
    check(parts[0].width === layout.vw * DPR, 'kept the sidebar beside it', `${parts[0].width} vs ${layout.vw * DPR}`);
    check(parts[0].probed.tocRows > 20 && parts[0].probed.tocRows < 60 * DPR, 'sticky table of contents appears once', `${parts[0].probed.tocRows} rows`);
    await capture.close();
    await page.close();
  }

  console.log('\nVisible area and selected area — marketing.html');
  {
    const { page, tabId } = await openFixture('marketing.html');
    const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    await openPanel(page, tabId, 'shot');
    await clickIn(page, '[data-shot="visible"]');
    let capture = await waitForCapture();
    let parts = await readParts(capture, 'shot-visible');
    check(parts[0].width === vp.w * DPR && parts[0].height === vp.h * DPR, 'visible area is one viewport at DPR', `${parts[0].width}×${parts[0].height}`);
    await capture.close();

    await page.bringToFront();
    await page.waitForFunction(() => document.querySelector('tucket-grab')?.style.display !== 'none');
    await clickIn(page, '[data-shot="region"]');
    await page.waitForFunction(() => document.querySelectorAll('tucket-grab').length === 2);
    await sleep(200);
    await page.mouse.move(100, 150);
    await page.mouse.down();
    await page.mouse.move(300, 250, { steps: 5 });
    await page.mouse.move(500, 350, { steps: 5 });
    await page.mouse.up();
    capture = await waitForCapture();
    parts = await readParts(capture, 'shot-region');
    check(parts[0].width === 400 * DPR && parts[0].height === 200 * DPR, 'selected area matches the dragged rectangle', `${parts[0].width}×${parts[0].height}`);
    await capture.close();
    await page.close();
  }
}

// Saves the capture page's current image in a format and returns the bytes of the new file.
// The folder is emptied first: a second save of the same capture gets the same name, and the
// browser overwrites rather than renames when downloads are allowed this way.
async function saveAs(capture, dir, fmt, ext) {
  for (const n of await fs.readdir(dir).catch(() => [])) await fs.rm(path.join(dir, n), { force: true });
  await pickFormat(capture, fmt);
  for (let i = 0; i < 80; i++) {
    await sleep(200);
    const names = (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith(`.${ext}`) && !n.endsWith('.crdownload'));
    if (names.length) {
      await sleep(150);
      return fs.readFile(path.join(dir, names[0]));
    }
  }
  return null;
}

// "Save as ▾": picking a format in the menu saves in it straight away.
async function pickFormat(capture, fmt) {
  await capture.click('#save-more');
  await capture.waitForSelector('#save-menu:not([hidden])');
  await capture.click(`#save-menu [data-format="${fmt}"]`);
}

async function allowDownloads(dir) {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const session = await browser.target().createCDPSession();
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true });
}

if (want('markup')) {
  console.log('\nMarkup — box, blur and text on a capture, every format, undo');
  const { page, tabId } = await openFixture('marketing.html');
  await openPanel(page, tabId, 'shot');
  await clickIn(page, '[data-shot="visible"]');
  const capture = await waitForCapture();
  capture.on('console', (m) => { if (m.type() === 'error') console.log(`    [capture page] ${m.text()}`); });
  capture.on('pageerror', (e) => console.log(`    [capture page error] ${e.message}`));
  await capture.setViewport({ width: 1280, height: 1000, deviceScaleFactor: 1 });
  await capture.bringToFront();
  await capture.waitForFunction(() => document.querySelector('.stage canvas.marks')?.width > 0);
  const dir = path.join(OUT, 'markup');
  await allowDownloads(dir);

  const baseline = await saveAs(capture, dir, 'png', 'png');
  check(!!baseline, 'saves the unmarked capture first');

  const img = await (await capture.$('.stage img')).boundingBox();
  const natural = await capture.$eval('.stage img', (i) => ({ w: i.naturalWidth, h: i.naturalHeight }));
  const k = natural.w / img.width;                // image px per displayed px
  const css = img.width / (natural.w / DPR);      // displayed px per page CSS px
  const at = (cx, cy) => ({ x: img.x + cx * css, y: img.y + cy * css }); // page CSS px → screen

  // Box (default colour: red), around the button.
  await capture.click('[data-mark="box"]');
  let p1 = at(80, 180), p2 = at(420, 320);
  await capture.mouse.move(p1.x, p1.y); await capture.mouse.down();
  await capture.mouse.move(p2.x, p2.y, { steps: 6 }); await capture.mouse.up();
  const boxEdge = { x: Math.round((p1.x - img.x) * k), y: Math.round((((p1.y + p2.y) / 2) - img.y) * k) };

  // Blur over the "Screen 1" heading.
  await capture.click('[data-mark="blur"]');
  const b1 = at(460, 380), b2 = at(820, 560);
  await capture.mouse.move(b1.x, b1.y); await capture.mouse.down();
  await capture.mouse.move(b2.x, b2.y, { steps: 6 }); await capture.mouse.up();
  const blurRect = { x: Math.round((b1.x - img.x) * k), y: Math.round((b1.y - img.y) * k), w: Math.round((b2.x - b1.x) * k), h: Math.round((b2.y - b1.y) * k) };

  // Text.
  await capture.click('[data-mark="text"]');
  const t = at(900, 200);
  await capture.mouse.click(t.x, t.y);
  await capture.waitForSelector('.mark-text');
  await capture.keyboard.type('Look here');
  await capture.keyboard.press('Enter');
  const textAt = { x: Math.round((t.x - img.x) * k), y: Math.round((t.y - img.y) * k) };
  await capture.keyboard.press('Escape');
  check(await capture.$eval('#undo', (b) => !b.disabled), 'undo is available after marking');

  const marked = await saveAs(capture, dir, 'png', 'png');
  const probe = await capture.evaluate(async (a64, b64, boxEdge, blurRect, textAt) => {
    const load = async (b) => { const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b}`)).blob()); const c = new OffscreenCanvas(bmp.width, bmp.height); const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(bmp, 0, 0); return x; };
    const A = await load(a64), B = await load(b64);
    const px = (ctx, x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
    const distinct = (ctx, r) => { const d = ctx.getImageData(r.x, r.y, r.w, r.h).data; const s = new Set(); for (let i = 0; i < d.length; i += 4) s.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]); return s.size; };
    // Pixelated means every block is one flat colour. The blocks are the rect split into
    // ceil(size / 24) cells, so measure each cell with a little inset from its edges.
    const flatBlocks = (ctx, r) => {
      const cols = Math.ceil(r.w / 24), rows = Math.ceil(r.h / 24);
      const bw = r.w / cols, bh = r.h / rows;
      let checked = 0, flat = 0;
      for (let j = 0; j < rows; j += 2) {
        for (let i = 0; i < cols; i += 2) {
          const x = Math.ceil(r.x + i * bw + 3), y = Math.ceil(r.y + j * bh + 3);
          const w = Math.floor(bw - 6), h = Math.floor(bh - 6);
          if (w < 2 || h < 2) continue;
          const d = ctx.getImageData(x, y, w, h).data;
          let same = true;
          for (let n = 4; n < d.length && same; n += 4) same = Math.abs(d[n] - d[0]) <= 1 && Math.abs(d[n + 1] - d[1]) <= 1 && Math.abs(d[n + 2] - d[2]) <= 1;
          checked++;
          if (same) flat++;
        }
      }
      return { checked, flat };
    };
    const reds = (ctx, x, y, w, h) => { const d = ctx.getImageData(x, y, w, h).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 90 && d[i + 2] < 90) n++; return n; };
    return {
      edge: px(B, boxEdge.x, boxEdge.y),
      edgeBefore: px(A, boxEdge.x, boxEdge.y),
      distinctBefore: distinct(A, blurRect),
      distinctAfter: distinct(B, blurRect),
      blocks: flatBlocks(B, blurRect),
      blocksBefore: flatBlocks(A, blurRect),
      textReds: reds(B, textAt.x, textAt.y, 300, 120),
      textRedsBefore: reds(A, textAt.x, textAt.y, 300, 120),
    };
  }, baseline.toString('base64'), marked.toString('base64'), boxEdge, blurRect, textAt);
  const isRed = ([r, g, b]) => r > 200 && g < 90 && b < 90;
  check(isRed(probe.edge) && !isRed(probe.edgeBefore), 'the box is burned into the saved PNG', probe.edge.join(','));
  check(probe.blocks.flat === probe.blocks.checked && probe.blocksBefore.flat < probe.blocksBefore.checked,
    'blur turns the area into flat blocks in the file', `${probe.blocksBefore.flat}/${probe.blocksBefore.checked} flat before, ${probe.blocks.flat}/${probe.blocks.checked} after`);
  check(probe.distinctAfter < probe.distinctBefore, 'and loses the detail that was there', `${probe.distinctBefore} → ${probe.distinctAfter} colours`);
  check(probe.textReds > 40 && probe.textRedsBefore < 5, 'the text is burned in', `${probe.textReds} red pixels`);

  for (const [fmt, ext, mime] of [['jpeg', 'jpg', 'image/jpeg'], ['webp', 'webp', 'image/webp']]) {
    const bytes = await saveAs(capture, dir, fmt, ext);
    const edge = await capture.evaluate(async (b64, mime, e) => {
      const bmp = await createImageBitmap(await (await fetch(`data:${mime};base64,${b64}`)).blob());
      const c = new OffscreenCanvas(bmp.width, bmp.height); const x = c.getContext('2d'); x.drawImage(bmp, 0, 0);
      return [...x.getImageData(e.x, e.y, 1, 1).data.slice(0, 3)];
    }, bytes.toString('base64'), mime, boxEdge);
    check(edge[0] > 180 && edge[1] < 110 && edge[2] < 110, `marks survive ${fmt.toUpperCase()}`, edge.join(','));
  }
  const pdf = await saveAs(capture, dir, 'pdf', 'pdf');
  check(pdf && pdf.subarray(0, 5).toString('latin1') === '%PDF-', 'marked capture still saves as PDF');
  await capture.screenshot({ path: path.join(OUT, 'screen-markup.png') });

  for (let i = 0; i < 3; i++) await capture.click('#undo');
  check(await capture.$eval('#undo', (b) => b.disabled), 'three undos clear every mark');
  const undone = await saveAs(capture, dir, 'png', 'png');
  check(undone && Buffer.compare(undone, baseline) === 0, 'after undo the file is byte-for-byte the original');
  await capture.close();
  await page.close();
}

if (want('shortcuts')) {
  console.log('\nShortcuts — one per capture mode');
  const commands = JSON.parse(await fs.readFile(path.join(ROOT, 'manifest.json'), 'utf8')).commands;
  const suggested = Object.values(commands).filter((c) => c.suggested_key).length;
  check(suggested <= 4, 'within Chrome’s limit of four suggested shortcuts', `${suggested}`);
  // Chrome assigns suggested keys on a fresh install only (never on reload or update), so this
  // is what a new user, or a store reviewer, gets.
  const assigned = await worker.evaluate(async () => Object.fromEntries((await chrome.commands.getAll()).map((c) => [c.name, c.shortcut])));
  for (const name of Object.keys(commands)) check(!!assigned[name], `a fresh install binds ${name}`, assigned[name] || 'not set');
  for (const [command, label] of [['shot-full', 'Full page'], ['shot-visible', 'Visible area']]) {
    const { page, tabId } = await openFixture('marketing.html');
    await openPanel(page, tabId, 'colour');     // open on purpose: it must not end up in the capture
    await worker.evaluate(async (c, id) => globalThis.tucketGrab.runCommand(c, await chrome.tabs.get(id)), command, tabId);
    const capture = await waitForCapture();
    const meta = await capture.$eval('#page-meta', (e) => e.textContent);
    const parts = await readParts(capture, `shortcut-${command}`, (ctx, w) => [...ctx.getImageData(w - 200 * 2, 30 * 2, 1, 1).data.slice(0, 3)]);
    check(meta.startsWith(label), `${command} makes a ${label.toLowerCase()} capture`, meta.split(' · ')[0]);
    check(near(parts[0].probed, [17, 24, 39]), `${command}: the open panel isn’t in the capture`, parts[0].probed.join(','));
    await capture.close();
    await page.bringToFront();
    check(await page.evaluate(() => document.querySelector('tucket-grab')?.style.display !== 'none'), `${command}: the panel comes back afterwards`);
    await page.close();
  }
  const { page, tabId } = await openFixture('marketing.html');
  await worker.evaluate(async (id) => globalThis.tucketGrab.runCommand('shot-region', await chrome.tabs.get(id)), tabId);
  await page.waitForSelector('tucket-grab');
  await sleep(200);
  await page.mouse.move(200, 200); await page.mouse.down();
  await page.mouse.move(500, 360, { steps: 5 }); await page.mouse.up();
  const capture = await waitForCapture();
  const meta = await capture.$eval('#page-meta', (e) => e.textContent);
  check(meta.startsWith('Selected region'), 'shot-region makes a selected-area capture', meta.split(' · ')[0]);
  await capture.close();
  await page.close();
}

// Registers tools/fake-host.mjs as Tucket's bridge in the test profile. mode: "ok" or an error code.
const HOST_DIR = path.join(PROFILE, 'fake-tucket');
const HOST_MANIFEST = path.join(PROFILE, 'NativeMessagingHosts', 'com.arpitchandak.tucket.json');
async function installHost(mode = 'ok') {
  await fs.mkdir(HOST_DIR, { recursive: true });
  await fs.mkdir(path.dirname(HOST_MANIFEST), { recursive: true });
  const wrapper = path.join(HOST_DIR, 'tucket-bridge');
  await fs.writeFile(wrapper, `#!/bin/sh\nFAKE_HOST_DIR="${HOST_DIR}" exec "${process.execPath}" "${path.join(ROOT, 'tools/fake-host.mjs')}" "$@"\n`, { mode: 0o755 });
  await fs.writeFile(path.join(HOST_DIR, 'mode'), mode);
  await fs.writeFile(HOST_MANIFEST, JSON.stringify({
    name: 'com.arpitchandak.tucket', description: 'Fake Tucket bridge for tests', path: wrapper, type: 'stdio',
    allowed_origins: [`chrome-extension://${EXPECTED_ID}/`],
  }));
}
async function hostLog() {
  const text = await fs.readFile(path.join(HOST_DIR, 'log.jsonl'), 'utf8').catch(() => '');
  return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function visibleCapture(fixture = 'marketing.html') {
  const { page, tabId } = await openFixture(fixture);
  await worker.evaluate(async (id) => globalThis.tucketGrab.runCommand('shot-visible', await chrome.tabs.get(id)), tabId);
  const capture = await waitForCapture();
  capture.on('pageerror', (e) => console.log(`    [capture page error] ${e.message}`));
  await capture.setViewport({ width: 1280, height: 860, deviceScaleFactor: 1 });
  await capture.bringToFront();
  return { page, capture };
}

if (want('tucket')) {
  console.log('\nTucket — result page without Tucket');
  {
    await fs.rm(HOST_MANIFEST, { force: true });
    const { page, capture } = await visibleCapture();
    await capture.waitForSelector('#sync[data-state="off"]');
    check(await capture.$eval('#sync-label', (e) => e.textContent) === 'Not in Tucket', 'the sync badge shows a cross: not in Tucket');
    check(/You need Tucket/.test(await capture.$eval('#sync', (e) => e.title)), 'and says you need Tucket for it');
    const looks = await capture.$eval('[data-tool="ocr"]', (b) => { const cs = getComputedStyle(b); return { label: b.textContent.trim(), shadow: cs.boxShadow, bg: cs.backgroundColor, bar: getComputedStyle(document.querySelector('.top')).backgroundColor }; });
    check(looks.label === 'Extract text', 'the OCR tool is called “Extract text”', looks.label);
    check(/inset/.test(looks.shadow), 'tool buttons have a visible outline on the bar', looks.shadow.slice(0, 40));
    check(await capture.$eval('#save-main', (b) => b.textContent) === 'Save as PNG', 'one “Save as PNG ▾” control instead of Save plus a format row');
    check(!(await capture.$('#send-first')), 'no “Send to Tucket” button');
    // Reading text is free and works without Tucket, on this computer.
    const asked = [];
    capture.on('request', (r) => { if (/^https?:/.test(r.url())) asked.push(r.url()); });
    await capture.click('[data-tool="ocr"]');
    await capture.waitForSelector('#result[open] #result-text:not([hidden])', { timeout: 60000 });
    const own = await capture.evaluate(() => ({ text: document.querySelector('#result-text').value, meta: document.querySelector('#result-meta').textContent, upsell: document.querySelector('#upsell').open }));
    check(/fixed header/.test(own.text) && /Sticky sub-nav/.test(own.text) && /Screen 1/.test(own.text), 'Extract text works without Tucket', JSON.stringify(own.text.slice(0, 90)));
    check(!own.upsell && /on this computer/.test(own.meta), 'with no pitch, and says it stayed here', own.meta);
    check(asked.length === 0, 'and makes no network request', asked.join(' '));
    await capture.screenshot({ path: path.join(OUT, 'screen-capture-ocr-free.png') });
    await capture.click('#result-close');
    for (const [tool, title] of [['cutout', /scissors/]]) {
      await capture.click(`[data-tool="${tool}"]`);
      await capture.waitForSelector('#upsell[open]');
      const u = await capture.evaluate(() => ({
        title: document.querySelector('#upsell-title').textContent,
        first: document.querySelector('#upsell-perks li').dataset.perk,
        offer: document.querySelector('#upsell-offer').hidden ? '' : document.querySelector('#upsell-offer').textContent,
        href: document.querySelector('#upsell-cta').href,
      }));
      check(title.test(u.title), `${tool}: a friendly “sorry, that’s Tucket” pop-up`, u.title);
      check(u.first === tool, `${tool}: the perk they reached for comes first`, u.first);
      check(/20% off/.test(u.offer) && /offer=grab20/.test(u.href), `${tool}: the Grab discount is offered`, u.offer);
      await capture.click('#upsell-close');
      await capture.waitForFunction(() => !document.querySelector('#upsell').open);
    }
    await capture.click('#sync');
    await capture.waitForSelector('#upsell[open]');
    check(/no Tucket to save to/.test(await capture.$eval('#upsell-title', (e) => e.textContent)), 'tapping the cross explains syncing needs Tucket');
    await capture.keyboard.press('Escape');
    await capture.close();
    await page.close();
  }

  console.log('\nTucket — connected (stand-in host speaking the 1.3.9 protocol)');
  {
    await installHost('ok');
    await fs.rm(path.join(HOST_DIR, 'log.jsonl'), { force: true });
    const { page, capture } = await visibleCapture();
    const pageUrl = page.url();
    await capture.waitForSelector('#sync[data-state="synced"]', { timeout: 15000 });
    let log = await hostLog();
    const ingests = log.filter((e) => e.op === 'ingest');
    check(ingests.length === 1 && ingests[0].kind === 'image' && ingests[0].data?.width === 1280 * DPR, 'the capture lands in Tucket by itself, as an image', JSON.stringify(ingests[0]?.data));
    check(ingests[0]?.pageUrl === pageUrl && ingests[0]?.pageTitle === await page.title(), 'with the page’s address and title', `${ingests[0]?.pageTitle}`);
    check(/127\.0\.0\.1/.test(await capture.$eval('#sync', (e) => e.title)), 'the badge says which site it was filed under', await capture.$eval('#sync', (e) => e.title));
    check(/Connected to Tucket 1\.3\.9/.test(await capture.$eval('#footer', (e) => e.textContent)), 'the footer agrees: connected');
    await capture.screenshot({ path: path.join(OUT, 'screen-capture-synced.png') });

    await capture.click('[data-tool="ocr"]');
    await capture.waitForSelector('#result[open] #result-text:not([hidden])', { timeout: 15000 });
    const text = await capture.$eval('#result-text', (t) => t.value);
    check(text.startsWith(`Fake OCR of a ${1280 * DPR}×`), 'Extract text shows Tucket’s text here in Grab', text.split('\n')[0]);
    await sleep(300); // the sheet's rise animation
    await capture.screenshot({ path: path.join(OUT, 'screen-capture-ocr.png') });
    await capture.click('#result-close');

    await capture.click('[data-tool="cutout"]');
    await capture.waitForSelector('#result[open] #result-image:not([hidden])', { timeout: 15000 });
    const cut = await capture.$eval('#result-img', (i) => new Promise((r) => (i.complete ? r() : i.onload = r)).then(() => ({ w: i.naturalWidth, h: i.naturalHeight })));
    log = await hostLog();
    check(cut.w === 1280 * DPR, 'Remove background shows the cut-out here (a chunked reply, reassembled)', `${cut.w}×${cut.h}`);
    check(log.some((e) => e.op === 'removeBackground' && e.pageUrl === pageUrl), 'and sends the page along with it');
    await sleep(300); // the sheet's rise animation
    await capture.screenshot({ path: path.join(OUT, 'screen-capture-cutout.png') });
    await capture.click('#result-close');

    // Marks after syncing: the badge offers to save the marked version too.
    await capture.click('[data-mark="box"]');
    const img = await (await capture.$('.stage img')).boundingBox();
    await capture.mouse.move(img.x + 60, img.y + 60); await capture.mouse.down();
    await capture.mouse.move(img.x + 300, img.y + 200, { steps: 5 }); await capture.mouse.up();
    await capture.waitForSelector('#sync[data-state="edited"]');
    check(true, 'marking after it synced turns the badge into “Update Tucket”');
    await capture.click('#sync');
    await capture.waitForSelector('#sync[data-state="synced"]', { timeout: 15000 });
    check((await hostLog()).filter((e) => e.op === 'ingest').length === 2, 'clicking it saves the marked version');

    await capture.reload();
    await capture.waitForSelector('#sync[data-state="synced"]', { timeout: 15000 });
    check((await hostLog()).filter((e) => e.op === 'ingest').length === 2, 'reopening the result page doesn’t save it again');
    await capture.close();
    await page.close();
  }

  console.log('\nLong pages — reading them, WebP, and Tucket’s size limit');
  {
    await installHost('ok');
    await fs.rm(path.join(HOST_DIR, 'log.jsonl'), { force: true });
    const { page, tabId } = await openFixture('long.html');
    // Real words from top to bottom, between pictures heavy enough to put the PNG far over 25 MB.
    await page.evaluate(() => {
      document.body.textContent = '';
      for (let i = 1; i <= 12; i++) {
        const p = document.createElement('p');
        p.style.cssText = 'margin:0;padding:40px;height:120px;background:#fff;color:#111;font:20px/1.5 Georgia,serif';
        p.textContent = `Paragraph ${i} of twelve. The quick brown fox jumps over the lazy dog near marker number ${i * 111}.`;
        const c = document.createElement('canvas');
        c.width = 2560; c.height = 1300; c.style.cssText = 'display:block;width:100%;height:650px';
        const x = c.getContext('2d'), d = x.createImageData(2560, 1300);
        // A photo, near enough: soft shapes with grain, which PNG can't squeeze.
        for (let k = 0, n = 0; k < d.data.length; k += 4, n++) {
          const u = (n % 2560) / 2560, v = Math.floor(n / 2560) / 1300, g = () => (Math.random() - 0.5) * 36;
          d.data[k] = 120 + 80 * Math.sin(u * 5 + i) + g(); d.data[k + 1] = 120 + 70 * Math.cos(v * 4 + i) + g(); d.data[k + 2] = 130 + 60 * Math.sin((u + v) * 4) + g(); d.data[k + 3] = 255;
        }
        x.putImageData(d, 0, 0);
        document.body.append(p, c);
      }
    });
    await worker.evaluate(async (id) => globalThis.tucketGrab.runCommand('shot-full', await chrome.tabs.get(id)), tabId);
    const capture = await waitForCapture();
    await capture.setViewport({ width: 1280, height: 860, deviceScaleFactor: 1 });
    await capture.bringToFront();
    const size = await capture.$$eval('.part img', async (imgs) => Promise.all(imgs.map(async (i) => ({ w: i.naturalWidth, h: i.naturalHeight, mb: (await (await fetch(i.src)).blob()).size / 1048576 }))));
    check(size.length === 1 && size[0].h > 16383 && size[0].mb > 25, 'a tall, heavy page stays one picture', `${size[0].w}×${size[0].h}, ${size[0].mb.toFixed(0)} MB`);
    await capture.waitForFunction(() => ['synced', 'failed'].includes(document.querySelector('#sync').dataset.state), { timeout: 120000 });
    check(await capture.$eval('#sync', (e) => e.dataset.state) === 'synced', 'it still lands in Tucket, made small enough to fit', await capture.$eval('#sync', (e) => e.title));
    const sent = (await hostLog()).find((e) => e.op === 'ingest');
    check(sent && sent.data.bytes < 25 * 1048576, 'under Tucket’s 25 MB limit', `${(sent?.data.bytes / 1048576).toFixed(1)} MB ${sent?.data.type}`);
    await capture.click('[data-tool="ocr"]');
    await capture.waitForSelector('#result[open] #result-text:not([hidden])', { timeout: 180000 });
    const text = await capture.$eval('#result-text', (t) => t.value);
    const found = Array.from({ length: 12 }, (_, i) => new RegExp(`Paragraph ${i + 1} of twelve[^\\n]*${(i + 1) * 111}`).test(text)).filter(Boolean).length;
    check(found >= 11, 'every line on a long page is read, top to bottom', `${found}/12`);
    check(!(await hostLog()).some((e) => e.op === 'ocr'), 'by Grab itself: Tucket would shrink it past reading');
    await capture.click('#result-close');
    const dir = path.join(OUT, 'long');
    await allowDownloads(dir);
    await pickFormat(capture, 'webp');
    let webps = [];
    for (let i = 0; i < 80 && webps.length < 2; i++) { await sleep(400); webps = (await fs.readdir(dir)).filter((n) => n.endsWith('.webp')); }
    check(webps.length === 2, 'WebP saves as two pictures instead of failing', webps.join(', '));
    await capture.close();
    await page.close();
  }

  console.log('\nTucket — installed but not answering');
  {
    // A cold start: Tucket answers a few seconds late. The page waits and saves by itself.
    await installHost('app-not-running');
    let { page, capture } = await visibleCapture();
    await capture.waitForSelector('#sync[data-state="waiting"]', { timeout: 15000 });
    check(/Waiting for Tucket/.test(await capture.$eval('#sync-label', (e) => e.textContent)), 'while Tucket starts up, the badge says it’s waiting');
    await installHost('ok');
    await capture.waitForSelector('#sync[data-state="synced"]', { timeout: 20000 });
    check(true, 'and saves by itself once Tucket answers');
    await capture.close();
    await page.close();

    // Never answers: after the quiet retries, a manual Retry.
    await installHost('app-not-running');
    ({ page, capture } = await visibleCapture());
    await capture.waitForSelector('#sync[data-state="failed"]', { timeout: 60000 });
    check(/Retry/.test(await capture.$eval('#sync-label', (e) => e.textContent)), 'the badge offers a retry instead of a sales pitch');
    await installHost('ok');
    await capture.click('#sync');
    await capture.waitForSelector('#sync[data-state="synced"]', { timeout: 15000 });
    check(true, 'retry syncs once Tucket answers');
    await capture.close();
    await page.close();
    await fs.rm(HOST_MANIFEST, { force: true });
  }
}

// Source shots for the Chrome Web Store slides, on the halo.audio demo page. Opt-in:
// npm test -- store. A 960×600 window at 2×, so Grab's panel is large relative to the page and
// stays sharp when the slide shows the whole window. Also renders the promo tiles.
if (suites.includes('store')) {
  // STORE_SITE=apple shoots on the live apple.com instead (needs the network).
  const SITES = {
    halo: {
      url: 'http://www.halo.audio/', match: 'http://www.halo.audio/*', origin: 'http://www.halo.audio', out: 'store',
      prep: () => {},
      svgTarget: () => { const r = document.querySelector('.art svg').getBoundingClientRect(); return { x: r.x + r.width * 0.42, y: r.y + r.height * 0.5 }; },
      cta: () => { const r = document.querySelector('.hero .cta').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; },
      settle: 400,
      arrow: (cta) => [{ x: cta.x + cta.width + 250, y: cta.y - 110 }, { x: cta.x + cta.width + 18, y: cta.y - 8 }],
      ocr: async () => 'halo\nSpeakers  Sound  Story  Support\nPre-order\n\nSound,\nshaped.\n\nA speaker turned from one ring of oak.\nForty hours. Zero cables.\n\nPre-order · $249\nListen\n\nRated 4.9\n12,000 reviews\n40-hour battery\nOn a single charge\nBuilt to last\nSolid oak and steel\nCarbon neutral\nSince day one',
    },
    apple: {
      url: 'https://www.apple.com/', match: 'https://www.apple.com/*', origin: 'https://www.apple.com', out: 'store-apple',
      // The "choose your country" bar is for visitors outside the US; it isn't part of the page.
      // Closed with its own button, so the nav moves back up to the top.
      prep: () => { document.querySelector('#ac-ls-close')?.click(); window.scrollTo(0, 0); },
      // The shopping-bag icon in the nav: an ordinary SVG icon, not the Apple logo.
      svgTarget: () => {
        const svgs = [...document.querySelectorAll('nav svg, #globalnav svg')].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 8 && r.top >= 0 && r.top < 120);
        const r = svgs.sort((a, b) => b.x - a.x)[0];
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      },
      cta: () => {
        const a = [...document.querySelectorAll('a')].find((e) => /learn more/i.test(e.textContent) && e.getBoundingClientRect().top > 60 && e.getBoundingClientRect().bottom < innerHeight);
        const r = a.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      },
      // What's on screen: the nav, then the hero's lines once (its typing animation keeps
      // partial copies of the headline in the DOM), then its buttons.
      ocr: (page) => page.evaluate(() => {
        // The Apple logo is a picture, not text, so OCR wouldn't read it as a word.
        const nav = [...document.querySelectorAll('#globalnav .globalnav-link-text')].map((t) => t.textContent.trim()).filter((t) => t && t !== 'Apple').join('  ');
        const lines = (document.querySelector('main section')?.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8);
        const hero = lines.filter((l, i) => !lines.some((o, j) => j !== i && o.length > l.length && o.toLowerCase().includes(l.toLowerCase())))
          .filter((l, i, a) => a.findIndex((o) => o.toLowerCase() === l.toLowerCase()) === i);
        return `${nav}\n\n${hero.join('\n')}`;
      }),
      settle: 4500,
      hideGhostsAbove: 60,
      // An arrow from the empty space left of the button.
      arrow: (cta) => [{ x: cta.x - 230, y: cta.y + cta.height + 90 }, { x: cta.x - 18, y: cta.y + cta.height / 2 + 6 }],
    },
  };
  const STORE = SITES[process.env.STORE_SITE || 'halo'];
  console.log(`\nStore source shots — ${STORE.url}, 960×600 at 2×`);
  const W = 960, H = 600;
  const dir = path.join(OUT, STORE.out);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const shot = async (page, name) => {
    await page.screenshot({ path: path.join(dir, `${name}.png`) });
    check(true, `saved ${name}.png`);
  };
  const halo = async () => {
    const page = await browser.newPage();
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await page.setViewport({ width: W, height: H, deviceScaleFactor: DPR });
    await page.goto(STORE.url, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.bringToFront();
    const tabId = await worker.evaluate(async (match) => (await chrome.tabs.query({ url: match })).at(-1)?.id, STORE.match);
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(STORE.prep);
    await sleep(STORE.settle);
    return { page, tabId };
  };

  // Where the panel sits on halo.audio: top right by default; on the left for the SVG shot,
  // so the outlined hero art stays in view.
  const setPanelPos = (pos) => worker.evaluate(async (pos, origin) => {
    const { panelPos = {} } = await chrome.storage.local.get('panelPos');
    if (pos) panelPos[origin] = pos; else delete panelPos[origin];
    await chrome.storage.local.set({ panelPos });
  }, pos, STORE.origin);
  await installHost('ok');
  for (const [tab, name, wait] of [['colour', 'colours', 900], ['font', 'fonts', 1500], ['svg', 'svgs', 600]]) {
    await setPanelPos(tab === 'svg' ? { left: 28, top: 84 } : null);
    const { page, tabId } = await halo();
    await openPanel(page, tabId, tab);
    await sleep(wait);
    if (tab === 'svg') {
      const art = await page.evaluate(STORE.svgTarget);
      // Pointing at an SVG, like picking it; moved in from the side so the hover registers.
      await page.mouse.move(art.x - 40, art.y + 30);
      await page.mouse.move(art.x, art.y, { steps: 8 });
    }
    // Slide staging: Apple draws its nav words as SVGs, and a row of outlined words reads as
    // clutter on a store slide. Hide those outlines for this one shot.
    if (tab === 'svg' && STORE.hideGhostsAbove) {
      await inPanel(page, (r, y) => { for (const g of r.querySelectorAll('.ghost')) if (g.getBoundingClientRect().top < y) g.style.display = 'none'; }, STORE.hideGhostsAbove);
    }
    await sleep(300);
    await shot(page, name);
    // What the panel says, for the slide callouts.
    await fs.writeFile(path.join(dir, `${name}.txt`), await inPanel(page, (r) => r.querySelector('.panel').innerText));
    await page.close();
  }
  await setPanelPos(null);

  // The result page: a visible-area capture, synced to Tucket, with the buy button marked.
  const { page, tabId } = await halo();
  await fs.writeFile(path.join(HOST_DIR, 'ocr.txt'), await STORE.ocr(page));
  const cta = await page.evaluate(STORE.cta);
  await worker.evaluate(async (id) => globalThis.tucketGrab.runCommand('shot-visible', await chrome.tabs.get(id)), tabId);
  const capture = await waitForCapture();
  // Taller than the page's window, so the marked button clears the markup bar.
  await capture.setViewport({ width: W, height: 720, deviceScaleFactor: DPR });
  await capture.bringToFront();
  await capture.waitForSelector('#sync[data-state="synced"]', { timeout: 20000 });
  await capture.waitForFunction(() => document.querySelector('.stage canvas.marks')?.width > 0);
  await capture.evaluate(() => window.scrollTo(0, 0));
  const img = await (await capture.$('.stage img')).boundingBox();
  const k = img.width / W;
  const at = (x, y) => ({ x: img.x + x * k, y: img.y + y * k });
  await capture.click('[data-mark="box"]');
  let p1 = at(cta.x - 10, cta.y - 10), p2 = at(cta.x + cta.width + 10, cta.y + cta.height + 10);
  await capture.mouse.move(p1.x, p1.y); await capture.mouse.down();
  await capture.mouse.move(p2.x, p2.y, { steps: 6 }); await capture.mouse.up();
  await capture.click('[data-mark="arrow"]');
  [p1, p2] = STORE.arrow(cta).map((p) => at(p.x, p.y));
  await capture.mouse.move(p1.x, p1.y); await capture.mouse.down();
  await capture.mouse.move(p2.x, p2.y, { steps: 6 }); await capture.mouse.up();
  await capture.click('[data-mark="arrow"]'); // tool off, so no crosshair
  await capture.click('#sync'); // save the marked version, so the badge reads "In Tucket"
  await capture.waitForSelector('#sync[data-state="synced"]', { timeout: 20000 });
  await capture.mouse.move(W / 2, 716);
  await capture.evaluate(() => window.scrollTo(0, 0));
  await sleep(300);
  await shot(capture, 'screenshot');
  await capture.click('[data-tool="ocr"]');
  await capture.waitForSelector('#result[open] #result-text:not([hidden])', { timeout: 20000 });
  await sleep(500);
  await shot(capture, 'extract-text');
  await capture.close();
  await page.close();
  await fs.rm(HOST_MANIFEST, { force: true });

  // Promo art: the required small tile and the optional marquee.
  for (const [size, w, h, name] of [['small', 440, 280, 'promo-small-440x280'], ['marquee', 1400, 560, 'promo-marquee-1400x560']]) {
    const tile = await browser.newPage();
    await tile.setViewport({ width: w, height: h, deviceScaleFactor: DPR });
    await tile.goto(`${BASE}/store-tile.html?size=${size}`, { waitUntil: 'load' });
    await sleep(200);
    const file = path.join(dir, `${name}.png`);
    await tile.screenshot({ path: file });
    execFileSync('sips', ['-z', String(h), String(w), file], { stdio: 'ignore' });
    check(true, `saved ${name}.png`);
    await tile.close();
  }
}

// Zoomed-in source shots for the store slides, taken on the live trytucket.com (needs the
// network). Opt-in: npm test -- store-live. Writes 2× crops to test/out/store-live/.
if (suites.includes('store-live')) {
  console.log('\nStore source shots — trytucket.com, zoomed crops');
  const SITE = 'https://www.trytucket.com/';
  const dir = path.join(OUT, 'store-live');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const crop = async (page, name, r, pad = 0) => {
    const vp = page.viewport();
    const x = Math.max(0, Math.floor(r.x - pad)), y = Math.max(0, Math.floor(r.y - pad));
    const clip = { x, y, width: Math.min(vp.width, Math.ceil(r.x + r.width + pad)) - x, height: Math.min(vp.height, Math.ceil(r.y + r.height + pad)) - y };
    clip.y += await page.evaluate(() => scrollY);
    await page.screenshot({ path: path.join(dir, `${name}.png`), clip });
    check(true, `saved ${name}.png`, `${clip.width * DPR}×${clip.height * DPR}`);
  };
  const union = (...rs) => {
    const x = Math.min(...rs.map((r) => r.x)), y = Math.min(...rs.map((r) => r.y));
    return { x, y, width: Math.max(...rs.map((r) => r.x + r.width)) - x, height: Math.max(...rs.map((r) => r.y + r.height)) - y };
  };
  const rectOf = (page, sel) => page.evaluate((sel) => { const r = document.querySelector(sel)?.getBoundingClientRect(); return r && { x: r.x, y: r.y, width: r.width, height: r.height }; }, sel);
  const panelRect = (page) => inPanel(page, (root) => { const r = root.querySelector('.panel').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
  const site = async () => {
    const page = await browser.newPage();
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: DPR });
    await page.goto(SITE, { waitUntil: 'networkidle2' });
    await page.evaluate(() => document.fonts.ready);
    await sleep(1500);
    await page.bringToFront();
    const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ url: 'https://www.trytucket.com/*' })).at(-1)?.id);
    return { page, tabId };
  };
  const setPanelPos = (pos) => worker.evaluate(async (pos) => {
    const { panelPos = {} } = await chrome.storage.local.get('panelPos');
    if (pos) panelPos['https://www.trytucket.com'] = pos; else delete panelPos['https://www.trytucket.com'];
    await chrome.storage.local.set({ panelPos });
  }, pos);

  await installHost('ok');
  await setPanelPos(null);
  for (const [tab, name, wait] of [['colour', 'colours', 1200], ['font', 'fonts', 2500]]) {
    const { page, tabId } = await site();
    await openPanel(page, tabId, tab);
    await sleep(wait);
    const r = await panelRect(page);
    await crop(page, name, { x: r.x - 320, y: 0, width: r.width + 320, height: r.y + r.height + 36 });
    await page.close();
  }

  // SVG: the panel moved to the left, pointing at the "copy pasting is boring" sticker.
  {
    await setPanelPos({ left: 40, top: 64 });
    const { page, tabId } = await site();
    await openPanel(page, tabId, 'svg');
    await sleep(800);
    const sticker = await rectOf(page, 'img[src*="sticker-text"]');
    await page.mouse.move(sticker.x + sticker.width / 2, sticker.y + sticker.height / 2);
    await sleep(500);
    const r = await panelRect(page);
    await crop(page, 'svgs', union(r, sticker), 40);
    await page.close();
    await setPanelPos(null);
  }

  // The result page: the hero, with the CTA boxed, synced to Tucket; then Extract text.
  {
    const { page, tabId } = await site();
    const cta = await page.evaluate(() => {
      const a = [...document.querySelectorAll('a, button')].find((e) => /lifetime/i.test(e.textContent) && e.getBoundingClientRect().top < innerHeight);
      const r = a.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    const heroText = await page.evaluate(() => [...document.querySelectorAll('h1, h1 ~ p, main p')].slice(0, 2).map((e) => e.innerText.trim()).join('\n\n'));
    await fs.writeFile(path.join(HOST_DIR, 'ocr.txt'), `tucket\nTucket  Features  Pricing  FAQ\nGet Tucket\n\n${heroText}\n\nGet lifetime at $10\n\nhttps://www.trytucket.com/\ncopy pasting\nis boring`);
    await worker.evaluate(async (id) => globalThis.tucketGrab.runCommand('shot-visible', await chrome.tabs.get(id)), tabId);
    const capture = await waitForCapture();
    await capture.setViewport({ width: 1280, height: 800, deviceScaleFactor: DPR });
    await capture.bringToFront();
    await capture.waitForSelector('#sync[data-state="synced"]', { timeout: 20000 });
    await capture.waitForFunction(() => document.querySelector('.stage canvas.marks')?.width > 0);
    const img = await (await capture.$('.stage img')).boundingBox();
    const k = img.width / 1280;
    const at = (x, y) => ({ x: img.x + x * k, y: img.y + y * k });
    await capture.click('[data-mark="box"]');
    let p1 = at(cta.x - 12, cta.y - 10), p2 = at(cta.x + cta.width + 12, cta.y + cta.height + 10);
    await capture.mouse.move(p1.x, p1.y); await capture.mouse.down();
    await capture.mouse.move(p2.x, p2.y, { steps: 6 }); await capture.mouse.up();
    await capture.click('[data-mark="arrow"]');
    p1 = at(cta.x + cta.width + 190, cta.y + cta.height + 110); p2 = at(cta.x + cta.width + 24, cta.y + cta.height / 2 + 4);
    await capture.mouse.move(p1.x, p1.y); await capture.mouse.down();
    await capture.mouse.move(p2.x, p2.y, { steps: 6 }); await capture.mouse.up();
    await capture.click('[data-mark="arrow"]');
    await capture.click('#sync');
    await capture.waitForSelector('#sync[data-state="synced"]', { timeout: 20000 });
    await capture.mouse.move(5, 790);
    await sleep(300);
    const box = at(cta.x - 120, cta.y + cta.height + 160);
    const left = img.x + (cta.x - 260) * k;
    await crop(capture, 'screenshot', { x: left, y: 0, width: 1280 - left, height: box.y });
    await capture.click('[data-tool="ocr"]');
    await capture.waitForSelector('#result[open] #result-text:not([hidden])', { timeout: 20000 });
    await sleep(500);
    await crop(capture, 'extract-text', await rectOf(capture, '#result'), 36);
    await capture.close();
    await page.close();
  }
  await fs.rm(HOST_MANIFEST, { force: true });
}

if (want('screens')) {
  console.log('\nScreens for review — light and dark, busy and plain pages');
  for (const dark of [false, true]) {
    for (const fixture of ['marketing.html', 'docs.html']) {
      const { page, tabId } = await openFixture(fixture, { dark });
      await page.setViewport({ width: 1280, height: 860, deviceScaleFactor: DPR });
      if (fixture === 'marketing.html') await page.evaluate(() => window.scrollTo(0, 820));
      await openPanel(page, tabId);
      for (const tab of ['shot', 'font', 'colour', 'svg']) {
        await clickIn(page, `[data-tab="${tab}"]`);
        await sleep(tab === 'colour' || tab === 'font' ? 700 : 400);
        const name = `screen-${tab}-${fixture.replace('.html', '')}-${dark ? 'dark' : 'light'}`;
        await page.screenshot({ path: path.join(OUT, `${name}.png`), clip: { x: 1280 - 400, y: await page.evaluate(() => scrollY), width: 400, height: 860 } });
      }
      if (fixture === 'marketing.html') {
        await clickIn(page, '[data-tab="colour"]');
        await clickIn(page, '[data-act="all"]');
        await sleep(300);
        await page.screenshot({ path: path.join(OUT, `screen-colour-all-${dark ? 'dark' : 'light'}.png`), clip: { x: 1280 - 400, y: await page.evaluate(() => scrollY), width: 400, height: 860 } });
      }
      await page.close();
    }
  }
  const { page, tabId } = await openFixture('marketing.html');
  await openPanel(page, tabId, 'shot');
  await clickIn(page, '[data-shot="region"]');
  await page.waitForFunction(() => document.querySelectorAll('tucket-grab').length === 2);
  await page.mouse.move(420, 260);
  await page.mouse.down();
  await page.mouse.move(820, 520, { steps: 4 });
  await page.screenshot({ path: path.join(OUT, 'screen-region.png') });
  await page.mouse.up();
  const capture = await waitForCapture();
  await capture.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  await capture.waitForSelector('#sync[data-state="off"]');
  check(await capture.$eval('#upsell', (d) => !d.open), 'result page shows no Tucket pitch until a tool is tapped');
  await capture.screenshot({ path: path.join(OUT, 'screen-capture-page.png') });
  await capture.click('#save-more');
  await capture.screenshot({ path: path.join(OUT, 'screen-capture-save-menu.png') });
  await capture.keyboard.press('Escape');
  await capture.click('[data-tool="cutout"]');
  await capture.waitForSelector('#upsell[open]');
  await sleep(300);
  await capture.screenshot({ path: path.join(OUT, 'screen-capture-upsell.png') });
  await capture.click('#upsell-close');
  await capture.close();
  await page.close();
}

await browser.close();
server.close();
await fs.rm(PROFILE, { recursive: true, force: true }).catch(() => {});
console.log(failures ? `\n${failures} failed\n` : '\nAll passed\n');
process.exit(failures ? 1 : 0);
