// Page-side half of the full-page screenshot. The service worker drives it one step at a time:
// prepare → wake(y)… → settled() → goTo(y) → ready({ first, foot }) → (capture) → … → restore().
//
// Nothing here guesses from pixels: the page itself knows what is pinned. Three rules keep every
// piece of it in the picture exactly once:
//   - position: sticky becomes relative, which keeps the element's own place and size, so it is
//     captured where it belongs and never follows the scroll;
//   - position: fixed is hidden after the first screen (a header belongs at the top, once);
//   - anything else that doesn't move when the page scrolls (a composer laid over an app's panel,
//     a bar moved by script) is found by scrolling and comparing, then treated like fixed.
// Exposes __tg.shot.
(() => {
  const tg = (globalThis.__tg ??= {});
  if (tg.shot) return;

  const OURS = new Set(['tucket-grab', 'tucket-grab-highlight']);
  const BIG = 0.6;             // of the scrolling area: a backdrop or an app shell, not a bar
  const IMAGE_BUDGET_MS = 30_000; // the most one capture spends waiting for images, all told

  let state = null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, 100);
  });

  // Every element, through shadow roots too: many sites keep their header or chat bar in one.
  function* elements(root = document.body) {
    if (!root) return;
    for (const el of root.querySelectorAll('*')) {
      if (OURS.has(el.localName)) continue;
      yield el;
      let shadow = el.shadowRoot;
      if (!shadow && el.localName.includes('-')) {
        try { shadow = chrome.dom?.openOrClosedShadowRoot?.(el); } catch { /* not a shadow host */ }
      }
      if (shadow) yield* elements(shadow);
    }
  }

  // contains() that sees through shadow roots.
  function holds(outer, inner) {
    for (let n = inner; n; n = n.parentNode || n.host) if (n === outer) return true;
    return false;
  }

  // ---------- what scrolls ----------

  // Tested, not read from CSS: nudge it and see if it moved. Pages lock the window in several ways
  // (overflow on html, on body, a full-window fixed shell), and CSS alone doesn't say what scrolls.
  function nudges(el) {
    const get = () => (el === window ? scrollY : el.scrollTop);
    const set = (y) => { if (el === window) window.scrollTo(0, y); else el.scrollTop = y; };
    const y = get();
    set(y + 64);
    let moved = get() !== y;
    if (!moved && y > 0) { set(y - 64); moved = get() !== y; }
    set(y);
    return moved;
  }

  // Docs sites and web apps often lock the window and scroll a panel (or <body> itself) instead.
  // The biggest one that really scrolls wins.
  function findInnerScroller() {
    let best = null;
    let bestArea = 0;
    for (const el of [document.body, ...elements()]) {
      if (!el || el.scrollHeight <= el.clientHeight + 40) continue;
      if (el.clientHeight < innerHeight * 0.4 || el.clientWidth < innerWidth * 0.4) continue;
      // overflow: hidden scrolls from script too (carousels, clipped wrappers); those aren't the page.
      const oy = getComputedStyle(el).overflowY;
      if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
      const area = el.clientWidth * el.clientHeight;
      if (area <= bestArea || !nudges(el)) continue;
      best = el;
      bestArea = area;
    }
    return best;
  }

  const root = () => document.scrollingElement || document.documentElement;
  const top = () => (state.scroller ? state.scroller.scrollTop : scrollY);

  // The part of the window that scrolls, in CSS px, less any sidebar laid over its edges.
  function area() {
    const el = state.scroller;
    const { left, right } = state.inset;
    if (!el) return { x: left, y: 0, w: (root().clientWidth || innerWidth) - left - right, h: innerHeight };
    const r = el.getBoundingClientRect();
    const x = Math.max(0, r.left + el.clientLeft);
    const y = Math.max(0, r.top + el.clientTop);
    return {
      x: x + left, y,
      w: Math.min(el.clientWidth, innerWidth - x) - left - right, h: Math.min(el.clientHeight, innerHeight - y),
    };
  }

  const solid = (el) => {
    const [, , , a = '1'] = getComputedStyle(el).backgroundColor.match(/[\d.]+/g) || [];
    return parseFloat(a) > 0.9 && getComputedStyle(el).backgroundColor !== 'transparent';
  };

  // A pinned sidebar can lie over the scrolling area instead of beside it (a fixed docs menu, a chat
  // app's drawer). Then the area is really what's left next to it. Only a solid, full-height panel
  // against an edge counts: an invisible holder for pop-ups must not cut the page.
  function findSidebars(stuck) {
    const view = area();
    for (const el of stuck) {
      const r = el.getBoundingClientRect();
      if (r.height < view.h * 0.8 || r.width > innerWidth * 0.45) continue;
      if (!solid(el) && !(el.firstElementChild && el.children.length === 1 && solid(el.firstElementChild))) continue;
      if (r.left <= view.x + 8 && r.right > view.x) state.inset.left = Math.max(state.inset.left, Math.ceil(r.right - view.x));
      else if (r.right >= view.x + view.w - 8 && r.left < view.x + view.w) state.inset.right = Math.max(state.inset.right, Math.ceil(view.x + view.w - r.left));
    }
  }

  function maxScroll() {
    const el = state.scroller || root();
    const view = state.scroller ? el.clientHeight : innerHeight;
    const total = state.scroller ? el.scrollHeight : Math.max(el.scrollHeight, document.body?.scrollHeight || 0);
    return Math.max(0, total - view);
  }

  // ---------- pinned things ----------

  function override(el, props) {
    let before = state.touched.get(el);
    if (!before) state.touched.set(el, before = new Map());
    for (const [prop, value] of Object.entries(props)) {
      if (!before.has(prop)) before.set(prop, [el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
      el.style.setProperty(prop, value, 'important');
    }
  }

  function undo(el) {
    for (const [prop, [value, priority]] of state.touched.get(el) || []) {
      if (value) el.style.setProperty(prop, value, priority);
      else el.style.removeProperty(prop);
    }
    state.touched.delete(el);
  }

  // Opacity as well as visibility: a child can set visibility: visible and show through.
  const hide = (el) => { override(el, { visibility: 'hidden', opacity: '0' }); state.hidden.add(el); };
  const show = (el) => { undo(el); state.hidden.delete(el); };

  // relative with no offsets leaves the element exactly where sticky would have put it unstuck, with
  // the same box, so nothing around it moves. Sticky always makes a stacking context; keep that.
  function unstick(el, cs) {
    override(el, {
      position: 'relative', top: 'auto', bottom: 'auto', left: 'auto', right: 'auto',
      ...(cs.zIndex === 'auto' ? { 'z-index': '0' } : {}),
    });
  }

  // One walk over the page: un-sticks, and lists everything positioned with where it sits now.
  function survey() {
    const found = [];
    for (const el of elements()) {
      const cs = getComputedStyle(el);
      const position = cs.position;
      if (position === 'sticky' || position === '-webkit-sticky') { unstick(el, cs); continue; }
      if (position === 'static' && cs.transform === 'none') continue;
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      found.push({ el, r, position });
    }
    return found;
  }

  // What stayed put while the page scrolled, outermost first. `before` is the survey taken before
  // the scroll. Things that contain the scroller are the app's frame; things bigger than most of it
  // are backdrops, and their children are judged on their own instead.
  function pinned(now, before, scrolledBy) {
    const view = area();
    const tops = new Map((before || []).map((f) => [f.el, f.r.top]));
    const out = [];
    for (const { el, r, position } of now) {
      if (state.scroller && holds(el, state.scroller)) continue;
      const fixed = position === 'fixed';
      const stayed = Math.abs(scrolledBy) > 40 && tops.has(el) && Math.abs(tops.get(el) - r.top) < 2;
      if (!fixed && !stayed) continue;
      const w = Math.min(r.right, view.x + view.w) - Math.max(r.left, view.x);
      const h = Math.min(r.bottom, view.y + view.h) - Math.max(r.top, view.y);
      if (w < 1 || h < 1) continue;          // beside the scrolling area: a sidebar, left alone
      if (out.some((p) => holds(p, el))) continue;
      if (w * h > view.w * view.h * BIG) {
        // A full-window layer is either behind the page (keep it) or on top of it, like a consent
        // wall (show it on the first screen, then get it out of the way).
        const at = document.elementFromPoint(view.x + view.w / 2, view.y + view.h / 2);
        if (!fixed || !at || !holds(el, at)) continue;
        state.wall = true;
      }
      out.push(el);
    }
    return out;
  }

  const low = (el) => {
    const r = el.getBoundingClientRect();
    const view = area();
    return r.top + r.height / 2 > view.y + view.h / 2;
  };

  // ---------- waiting for the page ----------

  // Run finished-looking animations straight to their end, so nothing is caught half faded in.
  // Endless ones (tickers, spinners) and scroll-driven ones carry on.
  function finishAnimations() {
    for (const a of document.getAnimations?.() || []) {
      try {
        if (a.timeline && a.timeline !== document.timeline) continue;
        if (a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish();
      } catch { /* not finishable */ }
    }
  }

  const loading = (img) => !img.complete && (img.currentSrc || img.src);

  // Images on screen (or, with everywhere, on the whole page) get a moment to arrive. One that
  // didn't make it in its own time is taken for dead, so it can't hold up every screen after.
  async function waitForImages(limit, everywhere = false) {
    const started = performance.now();
    const until = started + Math.min(limit, state.imageBudget);
    for (;;) {
      const waiting = [...document.images].filter((img) => {
        if (!loading(img) || state.dead.has(img)) return false;
        if (everywhere) return true;
        const r = img.getBoundingClientRect();
        return r.width > 1 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
      });
      if (!waiting.length) break;
      if (performance.now() > until) {
        if (!everywhere) for (const img of waiting) state.dead.add(img);
        break;
      }
      await sleep(60);
    }
    state.imageBudget -= performance.now() - started;
  }

  // ---------- steps ----------

  function prepare() {
    if (state) restore();
    state = {
      scroller: null, inset: { left: 0, right: 0 }, x: scrollX, y: scrollY, innerTop: 0,
      touched: new Map(),        // element → Map(property → [value, priority]) to put back
      hidden: new Set(), foot: new Set(), survey: null, surveyAt: 0, imageBudget: IMAGE_BUDGET_MS, dead: new WeakSet(),
      onKey: (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopImmediatePropagation();
        chrome.runtime.sendMessage({ type: 'shot:stop' }).catch(() => {});
      },
    };
    // Instant scrolling that lands where it's told (no smooth scrolling, snapping or anchoring),
    // and no backdrop glued to the window. Overlay scrollbars would show on every screen; classic
    // ones take up width, so those stay and are cropped off instead.
    const overlayBars = innerWidth - (root().clientWidth || innerWidth) < 1;
    const css = '*, *::before, *::after { scroll-behavior: auto !important; scroll-snap-type: none !important;'
      + ' overflow-anchor: none !important; background-attachment: scroll !important; }'
      + (overlayBars ? ' * { scrollbar-width: none !important; } *::-webkit-scrollbar { display: none !important; }' : '');
    try {
      state.sheet = new CSSStyleSheet();
      state.sheet.replaceSync(css);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, state.sheet];
    } catch {
      state.sheet = null;
      state.style = Object.assign(document.createElement('style'), { textContent: css });
      document.documentElement.append(state.style);
    }
    for (const img of document.images) if (img.loading === 'lazy') img.loading = 'eager';

    const windowScrolls = root().scrollHeight > innerHeight + 4 && nudges(window);
    state.scroller = windowScrolls ? null : findInnerScroller();
    state.innerTop = state.scroller ? state.scroller.scrollTop : 0;
    // Esc during a long capture stops it and keeps what's been captured so far.
    window.addEventListener('keydown', state.onKey, true);
    move(0);
    look();
    return measure();
  }

  function measure() {
    return {
      mode: state.scroller ? 'element' : 'window',
      viewportW: innerWidth, clientW: root().clientWidth || innerWidth,
      area: area(), max: maxScroll(),
    };
  }

  function move(y) {
    if (state.scroller) state.scroller.scrollTop = y;
    else window.scrollTo(0, y);
  }

  function look() {
    state.survey = survey();
    state.surveyAt = top();
  }

  // A quick visit on the first trip down, so lazy images and on-scroll content start loading.
  async function wake(y) {
    move(y);
    await nextFrame();
    return maxScroll();
  }

  // After that trip: wait for what it started, find what's pinned, and go back to the top.
  async function settled() {
    await waitForImages(8000, true);
    const now = survey();
    let stuck = pinned(now, state.survey, top() - state.surveyAt);
    move(0);
    await nextFrame();
    findSidebars(stuck);
    const view = area();
    stuck = stuck.filter((el) => { const r = el.getBoundingClientRect(); return r.right > view.x + 1 && r.left < view.x + view.w - 1; });
    // In an app the bar at the panel's foot (a composer) goes at the very end, once. On a web page
    // the bottom bars are chat bubbles and cookie notices, which are left out.
    for (const el of stuck) if (low(el) && state.scroller) state.foot.add(el);
    state.late = new Set(stuck.filter(low));
    look();
    return measure();
  }

  async function goTo(y) {
    look();
    move(y);
    await nextFrame();
    return { y: top(), max: maxScroll() };
  }

  // Right before each capture. first: keep the top bars, drop the ones at the foot. foot: the very
  // last look at an app, with its foot bar back; returns where that bar starts.
  async function ready({ first = false, foot = false } = {}) {
    if (foot) {
      for (const el of state.foot) show(el);
      await nextFrame();
      const view = area();
      const tops = [...state.foot].filter((el) => el.isConnected).map((el) => el.getBoundingClientRect().top);
      return { footTop: tops.length ? Math.max(view.y + view.h / 2, Math.min(...tops)) : null };
    }
    await waitForImages(5000);
    finishAnimations();
    // Twice, a frame apart: hiding one bar, or the page's own scroll handler, can reveal another.
    for (let pass = 0; pass < 2; pass++) {
      for (const el of pinned(survey(), state.survey, top() - state.surveyAt)) {
        if (first && !low(el)) continue;
        hide(el);
      }
      if (first) for (const el of state.late || []) if (el.isConnected) hide(el);
      await nextFrame();
    }
    finishAnimations();
    await nextFrame();
    return { y: top(), max: maxScroll(), wall: first && !!state.wall };
  }

  function restore() {
    if (!state) return;
    for (const el of [...state.touched.keys()]) undo(el);
    if (state.sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== state.sheet);
    state.style?.remove();
    window.removeEventListener('keydown', state.onKey, true);
    if (state.scroller) state.scroller.scrollTop = state.innerTop;
    window.scrollTo(state.x, state.y);
    state = null;
  }

  tg.shot = { prepare, wake, settled, goTo, ready, restore };
})();
