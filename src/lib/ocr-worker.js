// Runs the bundled Tesseract engine (src/vendor/tesseract) off the page's main thread.
// Message in: { id, png: ArrayBuffer, loose }. Message out: { id, tsv } or { id, error }.
// loose: look for words anywhere, instead of reading the picture as a laid-out page.
importScripts('../vendor/tesseract/tesseract-core-simd-lstm.js');

const VENDOR = new URL('../vendor/tesseract/', self.location.href);
let engine = null;

async function start() {
  const [core, data] = await Promise.all([
    TesseractCore({ locateFile: (f) => new URL(f, VENDOR).href, print() {}, printErr() {} }),
    fetch(new URL('eng.traineddata.gz', VENDOR)).then((r) => new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()),
  ]);
  core.FS.writeFile('./eng.traineddata', new Uint8Array(data));
  const api = new core.TessBaseAPI();
  if (api.Init(null, 'eng', 1) !== 0) throw new Error('The text reader couldn’t start.');
  return { core, api };
}

self.onmessage = async ({ data: { id, png, loose } }) => {
  try {
    engine ||= start();
    const { core, api } = await engine;
    core.FS.writeFile('/input', new Uint8Array(png));
    api.SetVariable('tessedit_pageseg_mode', loose ? '11' : '3');
    if (api.SetImageFile(1, 0) === 1) throw new Error('The picture couldn’t be read.');
    api.Recognize(null);
    self.postMessage({ id, tsv: api.GetTSVText(0) });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
