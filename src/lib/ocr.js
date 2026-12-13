// Text out of a screenshot, on this computer and free: the bundled Tesseract engine. Full-page
// captures are tens of thousands of pixels tall, so they're read in slices cut between lines.

const SLICE = 2600;          // image px read at a time
const LOOK_BACK = 900;       // how far up from there to look for a gap between lines to cut at
const SMALL_WIDTH = 1700;    // captures from a 1× screen have tiny letters; they're doubled first
const WORD_CONFIDENCE = 30;  // below these it's an icon or a photo being mistaken for writing
const LINE_CONFIDENCE = 45;
const LOOSE_CONFIDENCE = 70; // the second look has no layout to lean on, so it has to be surer

const SLICE_LIMIT_MS = 25_000;  // a slice full of noise (a photo, a pattern) can keep the engine busy
const QUICK_MS = 5000;       // only a slice that read easily gets its second look

const READERS = Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 4) / 2)));

/** Reads a picture. onProgress(0…1). Resolves to the text, '' when there isn't any. */
export async function readText(blob, onProgress = () => {}) {
  const bmp = await createImageBitmap(blob);
  const cuts = findCuts(bmp);
  const count = cuts.length - 1;
  const pieces = new Array(count).fill('');
  let next = 0;
  let done = 0;
  // A few readers share the slices of a long page between them.
  const readers = Array.from({ length: Math.min(READERS, count) }, () => new Reader());
  try {
    await Promise.all(readers.map(async (reader) => {
      while (next < count) {
        const i = next++;
        const canvas = slice(bmp, cuts[i], cuts[i + 1]);
        const started = performance.now();
        const page = await reader.read(canvas, false);
        // The second look finds what a page layout skips: button labels, tags on pictures, light
        // words on colour.
        const loose = performance.now() - started < QUICK_MS ? await reader.read(outlines(canvas), true) : '';
        pieces[i] = toText(page, loose);
        onProgress(++done / count);
      }
    }));
    return pieces.filter(Boolean).join('\n\n');
  } finally {
    bmp.close();
    for (const r of readers) r.stop();     // each holds a couple of hundred megabytes while it's alive
  }
}

// The engine in its worker. A picture that takes too long is given up on, with a fresh worker for
// the next: there's no stopping the engine half way.
class Reader {
  constructor() { this.seq = 0; }

  stop() { this.worker?.terminate(); this.worker = null; }

  async read(canvas, loose) {
    const png = await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer();
    const id = ++this.seq;
    this.worker ||= new Worker(new URL('./ocr-worker.js', import.meta.url));
    let timer = 0;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => { this.stop(); resolve(''); }, SLICE_LIMIT_MS);
        this.worker.onmessage = ({ data }) => { if (data.id === id) (data.error ? reject(new Error(data.error)) : resolve(data.tsv)); };
        this.worker.onerror = (e) => reject(new Error(e.message || 'The text reader stopped.'));
        this.worker.postMessage({ id, png, loose }, [png]);
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

function slice(bmp, from, to) {
  const k = bmp.width < SMALL_WIDTH ? 2 : 1;
  const canvas = new OffscreenCanvas(bmp.width * k, (to - from) * k);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, from, bmp.width, to - from, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// The picture less a blurred copy of itself, dark on white: every letter comes out dark, whatever
// its colour and whatever it sat on.
function outlines(canvas) {
  const { width, height } = canvas;
  const edges = new OffscreenCanvas(width, height);
  const e = edges.getContext('2d');
  e.drawImage(canvas, 0, 0);
  e.globalCompositeOperation = 'difference';
  e.filter = 'blur(12px)';
  e.drawImage(canvas, 0, 0);
  const out = new OffscreenCanvas(width, height);
  const o = out.getContext('2d');
  o.filter = 'grayscale(1) brightness(2.2) invert(1)';
  o.drawImage(edges, 0, 0);
  return out;
}

// Where to cut: the emptiest row within reach of each slice's end, so no line is cut in half.
export function findCuts(bmp) {
  const cuts = [0];
  while (bmp.height - cuts.at(-1) > SLICE * 1.25) {
    const end = cuts.at(-1) + SLICE;
    const top = end - LOOK_BACK;
    const w = Math.max(1, Math.round(bmp.width / 4));
    const canvas = new OffscreenCanvas(w, LOOK_BACK);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, top, bmp.width, LOOK_BACK, 0, 0, w, LOOK_BACK);
    const { data } = ctx.getImageData(0, 0, w, LOOK_BACK);
    let best = LOOK_BACK - 1;
    let bestBusy = Infinity;
    const busy = [];
    for (let y = 0; y < LOOK_BACK; y++) {
      let n = 0;
      for (let x = 1; x < w; x++) {
        const i = (y * w + x) * 4;
        if (Math.abs(data[i] - data[i - 4]) + Math.abs(data[i + 1] - data[i - 3]) + Math.abs(data[i + 2] - data[i - 2]) > 60) n++;
      }
      busy.push(n);
    }
    // Judge a row with its neighbours: one quiet row can run through the middle of a letter.
    for (let y = LOOK_BACK - 7; y >= 6; y--) {
      let n = 0;
      for (let k = -6; k <= 6; k++) n += busy[y + k];
      if (n < bestBusy) { bestBusy = n; best = y; if (n === 0) break; }
    }
    cuts.push(top + best);
  }
  cuts.push(bmp.height);
  return cuts;
}

// Tesseract's table (one row per word, with its box and confidence) as paragraphs of lines, with
// icons and photos that were mistaken for writing left out.
function paragraphs(tsv, lineConfidence) {
  const out = [];
  let line = null;
  for (const row of tsv.split('\n')) {
    const c = row.split('\t');
    if (c[0] !== '5') continue;
    const text = c.slice(11).join('\t').trim();
    const confidence = parseFloat(c[10]);
    if (!text || confidence < WORD_CONFIDENCE) continue;
    const [x, y, w, h] = c.slice(6, 10).map(Number);
    const key = `${c[2]}.${c[3]}`;
    if (out.at(-1)?.key !== key) out.push({ key, lines: [] });
    if (line?.key !== `${key}.${c[4]}`) out.at(-1).lines.push(line = { key: `${key}.${c[4]}`, words: [] });
    line.words.push({ text, confidence, x, y, w, h });
  }
  for (const p of out) {
    p.lines = p.lines.filter(({ words }) => words.reduce((n, w) => n + w.confidence, 0) / words.length >= lineConfidence
      && /[\p{L}\p{N}]{2}/u.test(words.map((w) => w.text).join(' ')));
  }
  return out.filter((p) => p.lines.length).map((p) => {
    const words = p.lines.flatMap((l) => l.words);
    const x = Math.min(...words.map((w) => w.x));
    const y = Math.min(...words.map((w) => w.y));
    return { ...p, x, y, right: Math.max(...words.map((w) => w.x + w.w)), bottom: Math.max(...words.map((w) => w.y + w.h)) };
  });
}

const overlap = (a, b) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 0
  && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > Math.min(a.h, b.h) * 0.3;

/**
 * Both readings as one text: the page's paragraphs in reading order, plus words only the loose
 * reading found (a button's label, a tag on a picture), each put after the paragraph it sits under.
 */
export function toText(page, loose = '') {
  const found = paragraphs(page, LINE_CONFIDENCE);
  const taken = found.flatMap((p) => p.lines.flatMap((l) => l.words));
  for (const extra of paragraphs(loose, LOOSE_CONFIDENCE)) {
    extra.lines = extra.lines.filter((l) => !l.words.some((w) => taken.some((t) => overlap(w, t))));
    if (!extra.lines.length) continue;
    let after = -1;
    let best = Infinity;
    found.forEach((p, i) => {
      if (p.y > extra.y) return;
      const beside = p.right < extra.x || p.x > extra.right;
      const gap = Math.max(0, extra.y - p.bottom) + (beside ? 4000 : 0);
      if (gap <= best) { best = gap; after = i; }
    });
    found.splice(after + 1, 0, extra);
  }
  return found.map((p) => p.lines.map((l) => l.words.map((w) => w.text).join(' ')).join('\n')).join('\n\n');
}
