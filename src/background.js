// Service worker. Opens the in-page panel from the toolbar, runs screenshots (they need
// captureVisibleTab, which only extension contexts have), and talks to Tucket over the bridge.
import { putCapture, pruneCaptures } from './lib/idb.js';
import * as tucket from './lib/tucket.js';

const PANEL_FILES = [
  'src/shared/color.js', 'src/shared/send.js', 'src/shared/fonts.js',
  'src/content/palette.js', 'src/content/fonts.js', 'src/content/svgs.js',
  'src/content/panel-css.js', 'src/content/panel.js',
];

const CAPTURE_GAP_MS = 520;      // Chrome allows two captureVisibleTab calls per second.
const SETTLE_MS = 250;           // Let the page's own scroll handlers run (LinkedIn debounces ~180ms).
const STEP = 0.85;               // Each screen gives its top 85%. Content at the very foot of a window is
                                 // often still fading in or loading; the next screen has it higher up.
const LAZY_STEP_MS = 120;        // Dwell per screen on the first trip down that wakes lazy content.
const MAX_FRAMES = 90;           // Infinite feeds never end; stop somewhere sensible.
const GROWTH = 1.6;              // A page may get this much taller while it's captured (late sections).
const MAX_CHUNK_HEIGHT = 32000;  // Past this, split into several images. Canvases go to 65,535 rows, but
const MAX_CHUNK_AREA = 120_000_000; // a service worker shouldn't hold more than about half a gigabyte.

let job = null;
let lastCaptureAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The browser sometimes never answers (a sleeping display, a page stuck on a dialog). Without a
// limit the capture would hang, and every one after it would be told one is already running.
function within(ms, promise, what) {
  let timer = 0;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('src/welcome/welcome.html') });
});

// ---------- toolbar → panel ----------

// During a capture, the toolbar icon (and the shortcuts) stop it instead: the panel is hidden then,
// and this is the always-visible way to say "that's enough of this very long page".
chrome.action.onClicked.addListener((tab) => {
  if (job && job.tabId === tab.id) { stopShot(); return; }
  togglePanel(tab);
});

function stopShot() {
  if (!job) return false;
  job.stopped = true;
  report({ ...job.progress, phase: job.progress.phase === 'loading' ? 'loading' : 'stopping' });
  return true;
}

async function togglePanel(tab) {
  try {
    const [probe] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => (globalThis.__tg?.panel ? globalThis.__tg.panel.toggle() : 'missing'),
    });
    if (probe?.result !== 'missing') return;
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: PANEL_FILES });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => globalThis.__tg.panel.open() });
  } catch {
    // chrome://, the Web Store, the new tab page: nothing can be injected, so explain in a popup.
    // blocked.html clears this per-tab popup again, so the next click on a normal page works.
    await chrome.action.setPopup({ tabId: tab.id, popup: 'src/blocked/blocked.html' });
    await chrome.action.openPopup({ windowId: tab.windowId }).catch(() => {});
  }
}

// ---------- keyboard shortcuts ----------

// Each capture mode has its own shortcut (rebindable at chrome://extensions/shortcuts). A shortcut
// grants activeTab exactly as a toolbar click does.
const COMMAND_MODES = { 'shot-full': 'full', 'shot-visible': 'visible', 'shot-region': 'region' };

chrome.commands.onCommand.addListener((command, tab) => runCommand(command, tab));

function runCommand(command, tab) {
  const mode = COMMAND_MODES[command];
  if (!mode || !tab?.id) return false;
  if (job) return stopShot();
  runShot({ mode, tabId: tab.id });
  return true;
}

// The automated tests can't click the toolbar or press a shortcut, so they call the same handlers.
globalThis.tucketGrab = { togglePanel, runCommand };

// ---------- messages ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg?.type) {
    case 'shot:start': {
      const tabId = msg.tabId ?? sender.tab?.id;
      if (job) {
        sendResponse({ ok: false, error: 'A capture is already running.' });
      } else if (tabId == null) {
        sendResponse({ ok: false, error: 'No page to capture.' });
      } else {
        sendResponse({ ok: true });
        runShot({ mode: msg.mode, tabId });
      }
      return;
    }
    case 'shot:cancel':
      if (job) job.cancelled = true;
      sendResponse({ ok: true });
      return;
    case 'shot:stop':
      sendResponse({ ok: stopShot() });
      return;
    case 'shot:status':
      sendResponse({ progress: job ? job.progress : null });
      return;
    case 'tucket:status':
      tucket.status({ fresh: !!msg.fresh }).then(sendResponse);
      return true;
    case 'tucket:send':
      sendToTucket(msg, sender).then(sendResponse);
      return true;
    case 'fonts:lookup':
      lookupFonts(msg.families || []).then(sendResponse);
      return true;
  }
});

async function sendToTucket({ kind, data, pageUrl, pageTitle }, sender) {
  const s = await tucket.status();
  if (s.state !== 'connected') return { ok: false };
  try {
    await tucket.request('ingest', {
      kind, data,
      pageUrl: pageUrl || sender.tab?.url || '',
      pageTitle: pageTitle || sender.tab?.title || '',
    });
    return { ok: true };
  } catch (err) {
    tucket.forget();
    return { ok: false, error: String(err?.message || err) };
  }
}

// ---------- font lookups ----------

// For web fonts the page doesn't say the source of (self-hosted), ask Fontsource whether the family
// is a free, open-licence font. Only the family name is sent — never the page. Answers are cached
// on this computer so each family is looked up at most once a month.
const FONTSOURCE_API = 'https://api.fontsource.org/v1/fonts/';
const LOOKUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOOKUP_CACHE_MAX = 500;

const fontId = (family) => family.toLowerCase().replace(/['"]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function lookupFonts(families) {
  const { fontLookups = {} } = await chrome.storage.local.get('fontLookups');
  const out = {};
  let changed = false;
  await Promise.all(families.slice(0, 20).map(async (family) => {
    const id = fontId(family);
    if (!id) return;
    const hit = fontLookups[id];
    if (hit && Date.now() - hit.at < LOOKUP_TTL_MS) { out[family] = hit.value; return; }
    try {
      // Sites rename variable builds ("Inter Variable", "sohne-var"); try the plain family too.
      const plain = id.replace(/-(variable|var|vf)$/, '');
      let value = null;
      for (const candidate of plain !== id ? [id, plain] : [id]) {
        const res = await fetch(FONTSOURCE_API + candidate, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
        if (res.status === 404) { value = { found: false }; continue; }
        if (!res.ok) { value = null; break; }
        const f = await res.json();
        value = { found: true, id: f.id || candidate, family: f.family || family, type: f.type || '', license: f.license || '' };
        break;
      }
      if (value) {
        out[family] = value;
        fontLookups[id] = { at: Date.now(), value };
        changed = true;
      }
    } catch { /* offline: no link rather than a wrong one */ }
  }));
  if (changed) {
    const entries = Object.entries(fontLookups).sort((a, b) => b[1].at - a[1].at).slice(0, LOOKUP_CACHE_MAX);
    await chrome.storage.local.set({ fontLookups: Object.fromEntries(entries) });
  }
  return out;
}

// ---------- plumbing ----------

function report(progress) {
  if (job) job.progress = progress;
  const tabId = job?.tabId;
  chrome.runtime.sendMessage({ type: 'shot:progress', progress }).catch(() => {});
  if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'shot:progress', progress }).catch(() => {});
  if (!tabId) return;
  if (progress.phase === 'capturing' || progress.phase === 'loading') {
    chrome.action.setTitle({ tabId, title: 'Capturing… click (or press Esc) to stop and keep what’s done' }).catch(() => {});
  }
  if (progress.phase === 'capturing' && progress.total > 1) {
    chrome.action.setBadgeBackgroundColor({ color: '#6C6CF8', tabId });
    chrome.action.setBadgeText({ text: `${Math.round((progress.current / progress.total) * 100)}%`, tabId });
  } else if (progress.phase === 'loading' || progress.phase === 'stitching') {
    chrome.action.setBadgeBackgroundColor({ color: '#6C6CF8', tabId });
    chrome.action.setBadgeText({ text: '…', tabId });
  }
}

async function inject(tabId, files) {
  await chrome.scripting.executeScript({ target: { tabId }, files });
}

async function call(tabId, path, ...args) {
  const running = chrome.scripting.executeScript({
    target: { tabId },
    args: [path, args],
    func: (path, args) => {
      const [ns, fn] = path.split('.');
      return globalThis.__tg[ns][fn](...args);
    },
  });
  // Choosing an area takes as long as the person likes; everything else should be quick.
  const [res] = await (path === 'region.select' ? running : within(45_000, running, 'PAGE_BUSY'));
  return res?.result;
}

// `before` runs after the rate-limit wait, right before the shot, so whatever it prepares on the
// page (hiding bars) can't be undone by the page in the meantime.
async function captureTab(tabId, windowId, before) {
  for (let attempt = 0; ; attempt++) {
    const wait = lastCaptureAt + CAPTURE_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    if (before) await before();
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) throw new Error('TAB_SWITCHED');
    lastCaptureAt = Date.now();
    try {
      return await within(8000, chrome.tabs.captureVisibleTab(windowId, { format: 'png' }), 'Failed to capture: no answer');
    } catch (err) {
      // Too soon after the last one, or a hiccup (the window was covered for a moment, the screen was
      // waking up): the next try usually works, and one bad frame shouldn't lose the capture.
      if (attempt < 4 && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota|readback|failed to capture|unknown error/i.test(String(err?.message))) {
        await sleep(600 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

async function toBitmap(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

async function crop(bmp, sx, sy, w, h) {
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, sx, sy, w, h, 0, 0, w, h);
  return { blob: await canvas.convertToBlob({ type: 'image/png' }), width: w, height: h };
}

function friendlyError(err) {
  const msg = String(err?.message || err);
  if (msg === 'TAB_SWITCHED') return 'You switched tabs, so the capture stopped. Stay on the page while it runs.';
  if (/cannot be scripted|Cannot access|chrome:\/\/|edge:\/\/|brave:\/\/|extensions gallery|permission/i.test(msg)) {
    return 'The browser doesn’t let extensions capture this page.';
  }
  if (msg === 'PAGE_BUSY') return 'The page stopped responding. Reload it and try again.';
  if (/frame .*removed|no tab with id|no frame with id|context invalidated/i.test(msg)) return 'The page changed while it was being captured. Try again once it has loaded.';
  if (/readback|failed to capture/i.test(msg)) return 'The browser couldn’t take the picture. Keep the window in view and try again.';
  return `Capture failed: ${msg}`;
}

// ---------- screenshots ----------

// Whether Grab may run code in this tab. chrome:// pages, the Web Store, other extensions' pages
// and the PDF viewer say no to every extension.
async function canScript(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: () => true });
    return true;
  } catch {
    return false;
  }
}

async function runShot({ mode, tabId }) {
  // Locked pages still allow a picture of what's on screen (Chrome lets activeTab capture them),
  // but nothing that needs the page itself: scrolling for a full page, or the region overlay.
  const notes = [];
  if (mode !== 'visible' && !(await canScript(tabId))) {
    notes.push(`The browser locks this page, so Grab took the visible area. ${mode === 'full' ? 'Full-page' : 'Selected-area'} screenshots work on ordinary websites.`);
    mode = 'visible';
  }
  job = { tabId, mode, cancelled: false, progress: { phase: 'starting', mode } };
  // Started from a shortcut, the panel may be open on the page: it must never be in the capture.
  // It comes back by itself when the capture reports done, cancelled or failed.
  // Wait two frames so the page has repainted without it before anything is captured.
  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => new Promise((done) => {
      if (!globalThis.__tg?.panel?.isOpen?.()) { done(); return; }
      globalThis.__tg.panel.hideForCapture();
      requestAnimationFrame(() => requestAnimationFrame(() => done()));
      setTimeout(done, 120);
    }),
  }).catch(() => {});
  report({ phase: 'starting', mode });
  // Writing a very tall image can take longer than the browser lets an idle worker live.
  const awake = setInterval(() => chrome.runtime.getPlatformInfo(), 15_000);
  let failed = '';
  try {
    const tab = await chrome.tabs.get(tabId);
    const result = mode === 'visible' ? await shootVisible(tab)
      : mode === 'region' ? await shootRegion(tab)
      : await shootFullPage(tab);
    if (!result) {
      report({ phase: 'cancelled', mode });
      return;
    }
    report({ phase: 'saving', mode });
    const id = crypto.randomUUID();
    await pruneCaptures();
    // A locked page can't be asked for its pixel ratio; the image width over the tab's says it.
    const [dpr] = await chrome.scripting.executeScript({ target: { tabId }, func: () => devicePixelRatio }).catch(() => [null]);
    const measured = mode === 'visible' && tab.width ? Math.round((result.parts[0].width / tab.width) * 100) / 100 : 0;
    await putCapture({
      id, mode, createdAt: Date.now(), pageUrl: tab.url, pageTitle: tab.title,
      dpr: dpr?.result || measured || 1, parts: result.parts, notes: [...notes, ...result.notes],
    });
    report({ phase: 'done', mode, id });
    await chrome.tabs.create({
      url: chrome.runtime.getURL(`src/capture/capture.html?id=${id}`),
      windowId: tab.windowId, // not the focused window: the user may have moved on to another
      index: tab.index + 1,
      openerTabId: tab.id,
    });
  } catch (err) {
    console.error('Tucket Grab capture failed', err);
    failed = friendlyError(err);
    report({ phase: 'error', mode, message: failed });
  } finally {
    clearInterval(awake);
    // From a shortcut there may be no panel to say what went wrong, so the toolbar icon does.
    chrome.action.setBadgeText({ text: failed ? '!' : '', tabId }).catch(() => {});
    chrome.action.setTitle({ tabId, title: failed || 'Tucket Grab' }).catch(() => {});
    if (failed) {
      chrome.action.setBadgeBackgroundColor({ color: '#D93B3B', tabId }).catch(() => {});
      setTimeout(() => chrome.action.setBadgeText({ text: '', tabId }).catch(() => {}), 8000);
    }
    job = null;
  }
}

async function shootVisible(tab) {
  report({ phase: 'capturing', mode: 'visible', current: 1, total: 1 });
  const bmp = await toBitmap(await captureTab(tab.id, tab.windowId));
  const part = await crop(bmp, 0, 0, bmp.width, bmp.height);
  bmp.close();
  return { parts: [part], notes: [] };
}

async function shootRegion(tab) {
  await inject(tab.id, ['src/content/region.js']);
  report({ phase: 'selecting', mode: 'region' });
  const rect = await call(tab.id, 'region.select');
  if (!rect) return null;
  report({ phase: 'capturing', mode: 'region', current: 1, total: 1 });
  const bmp = await toBitmap(await captureTab(tab.id, tab.windowId));
  const s = bmp.width / rect.viewportW;
  const sx = Math.max(0, Math.round(rect.x * s));
  const sy = Math.max(0, Math.round(rect.y * s));
  const w = Math.min(bmp.width - sx, Math.round(rect.w * s));
  const h = Math.min(bmp.height - sy, Math.round(rect.h * s));
  const part = await crop(bmp, sx, sy, w, h);
  bmp.close();
  return { parts: [part], notes: [] };
}

async function shootFullPage(tab) {
  const { id: tabId, windowId } = tab;
  await inject(tabId, ['src/content/screenshot.js']);
  let info = await call(tabId, 'shot.prepare');
  const notes = [];
  const STOPPED = 'Stopped early at your request, so the capture ends where it had reached.';

  try {
    // 1. One quick trip down the page so lazy images and on-scroll content load. Pages that grow as
    //    they're scrolled are followed, within reason.
    const view = info.area.h;
    const limit = Math.max(info.max * GROWTH, info.max + view * 3);
    let end = info.max;
    let loadedTo = Infinity;
    for (let i = 1, y = view; y < end + view && i < MAX_FRAMES && info.max > 0; i++, y += view) {
      if (job.cancelled) return null;
      // Stopped while loading: capture down to where loading got to (Esc again stops that too).
      if (job.stopped) { loadedTo = y; job.stopped = false; notes.push(STOPPED); break; }
      report({ phase: 'loading', mode: 'full', current: i, total: Math.ceil(end / view) });
      end = Math.min(limit, await call(tabId, 'shot.wake', Math.min(y, end)));
      await sleep(LAZY_STEP_MS);
    }
    if (info.max > 0) info = await call(tabId, 'shot.settled');
    let max = Math.min(info.max, loadedTo);
    const growTo = Math.min(Math.max(max * GROWTH, max + view * 3), loadedTo);

    // 2. Screen by screen. The page script has already dealt with anything pinned, so each screen
    //    is drawn exactly where it sits on the page, its foot left for the next one.
    let frames = 0;
    const screen = async (opts) => {
      await sleep(SETTLE_MS);
      frames++;
      const estimate = Math.max(frames, 1 + Math.ceil(max / (view * STEP)));
      report({
        phase: 'capturing', mode: 'full', current: frames, total: estimate,
        secondsLeft: Math.ceil(((estimate - frames + 1) * CAPTURE_GAP_MS) / 1000),
      });
      let at = null;
      const shot = await captureTab(tabId, windowId, async () => { at = await call(tabId, 'shot.ready', opts); });
      return { bmp: await toBitmap(shot), ...at };
    };

    const first = await screen({ first: true });
    const stitcher = new Stitcher(first.bmp, info);
    max = Math.min(growTo, Math.max(max, first.max));
    if (loadedTo === Infinity) max = Math.min(max, first.max);
    // With a consent wall or pop-up up, the first screen goes in whole, so the wall isn't cut off.
    await stitcher.drawFirst(first.bmp, max > 0.5 && !first.wall ? STEP : 1);
    first.bmp.close();
    if (max <= 0.5 && first.wall) notes.push('A pop-up is holding this page still, so only one screen could be captured. Close it and try again for the whole page.');

    let y = 0;
    const s = stitcher.scale;
    while (max - y > 0.5) {
      if (job.cancelled) return null;
      const stop = job.stopped ? STOPPED
        : frames >= MAX_FRAMES ? `This page is very long, so the capture stops after ${MAX_FRAMES} screens.` : '';
      if (stop && !notes.includes(stop)) notes.push(stop);
      // Aim where the last screen left off, on a whole device pixel so rows meet cleanly. Stopping
      // early takes that one last screen to finish the image properly.
      const target = Math.min(max, (stitcher.drawnBottom - stitcher.bandTop) / s);
      await call(tabId, 'shot.goTo', target);
      const cur = await screen({});
      const stuck = cur.y <= y + 0.5;
      max = Math.min(max === loadedTo ? max : growTo, cur.max);
      const last = stop || stuck || max - cur.y <= 0.5;
      await stitcher.add(cur.bmp, cur.y, last ? 1 : STEP);
      cur.bmp.close();
      y = cur.y;
      if (last) {
        if (!stop && !stuck && cur.max > max + 1 && loadedTo === Infinity) {
          notes.push('This page keeps loading more as it scrolls, so the capture ends here.');
        }
        break;
      }
    }

    // 3. An app's own frame: what sits under its panel, and the bar at the panel's foot, once.
    if (info.mode === 'element') {
      await sleep(CAPTURE_GAP_MS);
      const foot = await screen({ foot: true });
      await stitcher.addFoot(foot.bmp, foot.footTop);
      foot.bmp.close();
    }

    report({ phase: 'stitching', mode: 'full' });
    const parts = await stitcher.finish();
    if (parts.length > 1) notes.push(`The page is too tall for one image, so it’s split into ${parts.length} parts.`);
    if (info.mode === 'element' && max > 0) notes.push('This app scrolls inside a panel. The panel is expanded in full; the sidebar and bars around it come from the first screen.');
    return { parts, notes };
  } finally {
    await call(tabId, 'shot.restore').catch(() => {});
  }
}

// Draws screens onto one or more canvases as they arrive, so memory holds at most a couple of
// canvases, never every screen at once. Canvas row = screen row + that screen's scroll offset.
//
// `area` is the part of the window that scrolls: all of it on most web pages, the panel in an app.
// The first screen goes down whole; later ones add only that part, below what's already drawn. A
// sidebar beside it carries on in its own background colour rather than being repeated.
class Stitcher {
  constructor(first, info) {
    const s = this.scale = first.width / info.viewportW;
    const { x, y, w, h } = info.area;
    // A page's own width, without the window's scrollbar; an app keeps its whole window.
    this.w = info.mode === 'element' ? first.width : Math.min(first.width, Math.round(info.clientW * s));
    this.viewH = first.height;
    const left = Math.round(x * s);
    this.band = { x: left, w: Math.min(this.w - left, Math.round(w * s)) };
    this.bandTop = Math.round(y * s);
    this.bandBottom = Math.min(first.height, Math.round((y + h) * s));
    this.chunkH = Math.max(1, Math.min(MAX_CHUNK_HEIGHT, Math.floor(MAX_CHUNK_AREA / this.w)));
    this.open = [];   // { index, start, canvas, ctx }
    this.parts = [];
    this.drawnBottom = 0;
    this.off = 0;
  }

  // A canvas at least `rows` tall, growing as the page does.
  chunk(index, rows) {
    let c = this.open.find((o) => o.index === index);
    if (c && c.canvas.height >= rows) return c;
    const height = Math.min(this.chunkH, Math.max(rows, Math.ceil(rows * 1.5), this.viewH * 4));
    const canvas = new OffscreenCanvas(this.w, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('This page is too large for the browser to draw.');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, this.w, height);
    if (c) {
      ctx.drawImage(c.canvas, 0, 0);
      c.canvas.width = c.canvas.height = 0;       // give the memory back now, not at the next GC
      Object.assign(c, { canvas, ctx });
    } else {
      c = { index, start: index * this.chunkH, canvas, ctx };
      this.open.push(c);
    }
    return c;
  }

  eachChunk(from, to, draw) {
    for (let k = Math.floor(from / this.chunkH); k * this.chunkH < to; k++) {
      const start = k * this.chunkH;
      const a = Math.max(from, start);
      const b = Math.min(to, start + this.chunkH);
      if (b > a) draw(this.chunk(k, b - start), a, b);
    }
  }

  // Draw rows [from, to) of the canvas from `bmp`, whose row r lands on canvas row r + off.
  paint(bmp, off, from, to, x = 0, w = this.w) {
    if (w > 0) this.eachChunk(from, to, (c, a, b) => c.ctx.drawImage(bmp, x, a - off, w, b - a, x, a - c.start, w, b - a));
  }

  fill(colour, from, to, x, w) {
    if (w > 0) this.eachChunk(from, to, (c, a, b) => { c.ctx.fillStyle = colour; c.ctx.fillRect(x, a - c.start, w, b - a); });
  }

  // The commonest colour down a strip of a screen: a sidebar's background.
  columnColour(bmp, x, width) {
    const probe = new OffscreenCanvas(1, 64);
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, x + Math.floor(width / 2), this.bandTop, 1, Math.max(1, this.bandBottom - this.bandTop), 0, 0, 1, 64);
    const data = ctx.getImageData(0, 0, 1, 64).data;
    const counts = new Map();
    let best = '#ffffff';
    let bestN = 0;
    for (let i = 0; i < data.length; i += 4) {
      const hex = `#${[data[i], data[i + 1], data[i + 2]].map((n) => n.toString(16).padStart(2, '0')).join('')}`;
      const n = (counts.get(hex) || 0) + 1;
      counts.set(hex, n);
      if (n > bestN) { bestN = n; best = hex; }
    }
    return best;
  }

  // share: how much of the panel's height this screen gives (all of it when it's the last).
  async drawFirst(bmp, share) {
    this.paint(bmp, 0, 0, this.bandBottom);
    const { x, w } = this.band;
    this.left = x > 0 ? this.columnColour(bmp, 0, x) : null;
    this.right = x + w < this.w ? this.columnColour(bmp, x + w, this.w - x - w) : null;
    this.sidesTo = this.bandBottom;
    this.drawnBottom = Math.round(this.bandTop + (this.bandBottom - this.bandTop) * share);
  }

  async add(bmp, cssY, share) {
    const off = Math.round(cssY * this.scale);
    const from = this.drawnBottom;
    const to = off + Math.round(this.bandTop + (this.bandBottom - this.bandTop) * share);
    this.off = Math.max(this.off, off);
    if (to <= from) return;
    const { x, w } = this.band;
    // Only rows this screen really has; a page that jumped leaves its own colour, not a stretched row.
    this.paint(bmp, off, Math.max(from, off + this.bandTop), to, x, w);
    const side = Math.max(from, this.sidesTo);
    if (to > side) {
      if (this.left) this.fill(this.left, side, to, 0, x);
      if (this.right) this.fill(this.right, side, to, x + w, this.w - x - w);
      this.sidesTo = to;
    }
    this.drawnBottom = to;
    await this.flush(false);
  }

  // The foot of an app's window: its composer over the panel's last rows, then everything under the
  // panel across the full width.
  async addFoot(bmp, footTop) {
    if (footTop != null) {
      const row = Math.max(this.bandTop, Math.floor(footTop * this.scale));
      this.paint(bmp, this.off, this.off + row, this.off + this.bandBottom, this.band.x, this.band.w);
    }
    if (this.bandBottom < bmp.height) {
      this.paint(bmp, this.off, this.off + this.bandBottom, this.off + bmp.height);
      this.drawnBottom = this.off + bmp.height;
    }
  }

  async finish() {
    await this.flush(true);
    return this.parts;
  }

  // Finished canvases become PNGs. The app foot may still draw over the last screen's rows, so a
  // canvas is only finished once it's a whole window behind.
  async flush(all) {
    this.open.sort((a, b) => a.index - b.index);
    while (this.open.length && (all || this.open[0].start + this.chunkH <= this.drawnBottom - this.viewH)) {
      const c = this.open.shift();
      const used = Math.min(this.chunkH, this.drawnBottom - c.start);
      if (used <= 0) continue;
      let { canvas } = c;
      if (used < canvas.height) {
        canvas = new OffscreenCanvas(this.w, used);
        canvas.getContext('2d').drawImage(c.canvas, 0, 0);
        c.canvas.width = c.canvas.height = 0;
      }
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      this.parts.push({ blob, width: this.w, height: used });
      canvas.width = canvas.height = 0;
    }
  }
}
