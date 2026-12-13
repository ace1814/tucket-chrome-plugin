# Tesseract OCR, bundled

Reads text out of a screenshot on this computer, with no network. Used by `src/lib/ocr.js` when
Tucket isn't there to do it, and for pages too tall for Tucket's reader.

| File | From | Licence |
|---|---|---|
| `tesseract-core-simd-lstm.js`, `.wasm` | npm `tesseract.js-core` 6.1.2 (Tesseract 5 + Leptonica, compiled to WebAssembly), unmodified | Apache-2.0 (Tesseract), BSD-2-Clause (Leptonica) |
| `eng.traineddata.gz` | npm `@tesseract.js-data/eng` 1.0.0, `4.0.0_best_int` (tessdata_best English, integer), unmodified | Apache-2.0 |

Only the engine is used, not the `tesseract.js` wrapper: the wrapper can load itself from a CDN,
which the Chrome Web Store treats as remote code.
