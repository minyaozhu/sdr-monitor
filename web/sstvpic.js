// SPDX-License-Identifier: GPL-3.0-or-later
// SSTV pictures in the browser: how much of one is picture, and Clean up (the file itself never changes).
//   await sstvPic.load(url) -> {raw, q: {rows, like}, best, clean()}      raw, clean(): canvases, transparent below the last line received
'use strict';
window.sstvPic = (function () {
  const canvas = (w, h) => Object.assign(document.createElement('canvas'), {width: w, height: h});
  // rows: share of the lines received. like: how alike pixels two lines apart are (noise 0 - 0.09, a faint picture from 0.13, a clear one 0.6)
  function measure(d, w, h) {
    const g = new Float32Array(w * h), got = []; let end = 0;
    for (let y = 0; y < h; y++) { let top = 0; for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; g[y * w + x] = (d[i] + d[i + 1] + d[i + 2]) / 3; top = Math.max(top, d[i], d[i + 1], d[i + 2]); } if (top > 12) { got.push(y); end = y + 1; } }
    let n = 0, a = 0, b = 0, aa = 0, bb = 0, ab = 0;
    for (let k = 2; k < got.length; k++) for (let x = 0; x < w; x++) { const p = g[got[k - 2] * w + x], q = g[got[k] * w + x]; n++; a += p; b += q; aa += p * p; bb += q * q; ab += p * q; }
    const v = Math.sqrt((aa * n - a * a) * (bb * n - b * b));
    return {rows: got.length / h, like: got.length > 20 && v > 0 ? (ab * n - a * b) / v : 0, end};
  }
  function median(p, w, h, r) {                            // (2r+1) x (2r+1), by a sliding histogram; p: 0..255
    const out = new Uint8ClampedArray(p.length), H = new Uint16Array(256);
    for (let y = 0; y < h; y++) {
      H.fill(0); const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r); let n = 0, m = 0, under = 0;      // under: values below m
      const add = (x) => { for (let j = y0; j <= y1; j++) { const v = p[j * w + x]; H[v]++; n++; if (v < m) under++; } }, drop = (x) => { for (let j = y0; j <= y1; j++) { const v = p[j * w + x]; H[v]--; n--; if (v < m) under--; } };
      for (let x = 0; x < r && x < w; x++) add(x);
      for (let x = 0; x < w; x++) {
        if (x + r < w) add(x + r); if (x - r > 0) drop(x - r - 1);
        const half = n >> 1; while (under > half) { m--; under -= H[m]; } while (under + H[m] <= half) { under += H[m]; m++; } out[y * w + x] = m;
      }
    }
    return out;
  }
  function clean(im, q) {                                  // brightness lightly, color more: the eye takes detail from brightness
    const {width: w, height: h, data: d} = im, n = w * h, Y = new Uint8ClampedArray(n), U = new Uint8ClampedArray(n), V = new Uint8ClampedArray(n), clear = q.like > 0.5;
    for (let i = 0; i < n; i++) { const r = d[4 * i], g = d[4 * i + 1], b = d[4 * i + 2]; Y[i] = 0.299 * r + 0.587 * g + 0.114 * b; U[i] = 128 - 0.1687 * r - 0.3313 * g + 0.5 * b; V[i] = 128 + 0.5 * r - 0.4187 * g - 0.0813 * b; }
    const y = median(Y, w, h, clear ? 1 : 2), u = median(U, w, h, clear ? 2 : 4), v = median(V, w, h, clear ? 2 : 4), o = new ImageData(w, h), e = o.data;
    for (let i = 0; i < n; i++) { const a = u[i] - 128, b = v[i] - 128; e[4 * i] = y[i] + 1.402 * b; e[4 * i + 1] = y[i] - 0.3441 * a - 0.7141 * b; e[4 * i + 2] = y[i] + 1.772 * a; e[4 * i + 3] = d[4 * i + 3]; }
    return o;
  }
  async function load(url) {
    const img = new Image(); img.src = url; await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight, raw = canvas(w, h), c = raw.getContext('2d', {willReadFrequently: true}); c.drawImage(img, 0, 0);
    const im = c.getImageData(0, 0, w, h), q = measure(im.data, w, h); let done = null;
    c.clearRect(0, q.end, w, h - q.end);
    return {raw, q, best: q.rows >= 0.5 && q.like >= 0.11,
            clean() { if (!done) { done = canvas(w, h); if (q.end) done.getContext('2d').putImageData(clean(c.getImageData(0, 0, w, q.end), q), 0, 0); } return done; }};
  }
  return {load};
})();
