// SPDX-License-Identifier: GPL-3.0-or-later
// Noise reduction for speech, on the audio a page plays (recordings and transcripts are made elsewhere and stay as received).
//   const d = new Denoiser(12000); d.floor = 10;  out = d.run(Float32Array)      floor: the most it takes away, dB; 0 = off
// Any length goes in and the same length comes out, N samples late (43 ms at 12 kHz), also when off, so switching doesn't click.
// Per 23 Hz bin: how likely is speech there (Gerkmann & Hendriks 2012), then the log-spectral gain (Ephraim & Malah 1985).
// The noise is kept as a shape times one level. radiod's AGC turns the hiss up and down between words, all bins together:
// the level follows that within a few frames, where a noise estimate per bin would lag and let the hiss through.
'use strict';
class Denoiser {
  constructor(rate) {
    const N = this.N = 2 ** Math.round(Math.log2(rate * 0.043)), H = this.H = N / 4, K = this.K = N / 2 + 1;
    this.floor = 0; this.fps = rate / H;
    this.win = Float64Array.from({length: N}, (_, i) => Math.sin(Math.PI * (i + 0.5) / N));
    this.cos = Float64Array.from({length: N / 2}, (_, i) => Math.cos(2 * Math.PI * i / N)); this.sin = Float64Array.from({length: N / 2}, (_, i) => Math.sin(2 * Math.PI * i / N));
    this.in = new Float64Array(N); this.sum = new Float64Array(N); this.ready = new Float64Array(H); this.at = 0;
    this.re = new Float64Array(N); this.im = new Float64Array(N); this.p = new Float64Array(K); this.g = new Float64Array(K).fill(1);
    this.shape = new Float64Array(K); this.level = 1; this.frames = 0;
    this.was = new Float64Array(K); this.busy = new Float64Array(K).fill(0.5);      // was: the last frame's speech power, over the noise
  }
  run(x) {
    const out = new Float32Array(x.length), {N, H} = this;
    for (let i = 0; i < x.length; i++) {
      this.in[N - H + this.at] = x[i]; out[i] = this.ready[this.at];
      if (++this.at === H) { this.at = 0; this.frame(); }
    }
    return out;
  }
  fft(re, im) {
    const N = this.N;
    for (let i = 1, j = 0; i < N; i++) { let b = N >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let L = 2; L <= N; L *= 2) for (let h = L / 2, s = N / L, i = 0; i < N; i += L) for (let k = 0; k < h; k++) {
      const c = this.cos[k * s], d = -this.sin[k * s], a = i + k, b = a + h, r = re[b] * c - im[b] * d, m = re[b] * d + im[b] * c;
      re[b] = re[a] - r; im[b] = im[a] - m; re[a] += r; im[a] += m;
    }
  }
  frame() {
    const {N, H, K, re, im, win} = this;
    for (let i = 0; i < N; i++) { re[i] = this.in[i] * win[i]; im[i] = 0; }
    this.in.copyWithin(0, H); this.fft(re, im);
    for (let k = 0; k < K; k++) this.p[k] = re[k] * re[k] + im[k] * im[k] + 1e-9;
    this.gains();
    for (let k = 0; k < K; k++) { const g = this.floor ? this.g[k] : 1; re[k] *= g; im[k] *= -g; if (k && k < N / 2) { re[N - k] = re[k]; im[N - k] = -im[k]; } }
    this.fft(re, im);                                    // conjugated above: a forward FFT is the inverse
    for (let i = 0; i < N; i++) this.sum[i] += re[i] * win[i] / N / 2;
    this.ready.set(this.sum.subarray(0, H)); this.sum.copyWithin(0, H); this.sum.fill(0, N - H);
  }
  gains() {
    const {K, p, shape, was, busy, g} = this, n = this.frames++;
    if (n < 12) { for (let k = 0; k < K; k++) shape[k] += (p[k] - shape[k]) / (n + 1); g.fill(1); return; }
    // the level now: the quieter bins of those in the passband hold noise even while someone talks
    let top = 0; for (let k = 0; k < K; k++) if (shape[k] > top) top = shape[k];
    const r = []; for (let k = 2; k < K; k++) if (shape[k] > top * 0.003) r.push(p[k] / shape[k]);
    r.sort((a, b) => a - b);
    const now = Math.max(1e-6, r[Math.floor(r.length * 0.3)] / 0.357 || 1), step = 10 ** (4 / this.fps);         // it rises 40 dB/s at most: the AGC does 20
    this.level = Math.min(this.level * step, this.level * (now / this.level) ** 0.25);
    // Only their product counts, and left alone the two drift apart until they overflow (minutes): put the level back into the shape
    if (this.level > 2 || this.level < 0.5) { for (let k = 0; k < K; k++) shape[k] = Math.max(1e-12, shape[k] * this.level); this.level = 1; }
    const least = 10 ** (-this.floor / 20);
    for (let k = 0; k < K; k++) {
      const noise = shape[k] * this.level + 1e-9, post = Math.min(1e4, p[k] / noise);
      let speech = 1 / (1 + 32.6 * Math.exp(-Math.min(50, post * 0.969)));
      busy[k] += 0.02 * (speech - busy[k]); const learn = busy[k] > 0.97 ? Math.min(speech, 0.98) : speech;    // on for seconds without a break: a whistle, not a voice
      shape[k] += 0.1 * (1 - learn) * (p[k] / this.level - shape[k]);
      const prior = Math.max(0.003, 0.96 * was[k] + 0.04 * Math.max(0, post - 1)), w = prior / (1 + prior), v = Math.max(1e-4, w * post);
      const e1 = v < 1 ? -Math.log(v) - 0.57722 + v * (0.99999 - v * (0.24991 - v * (0.05520 - v * 0.00976))) : Math.exp(-v) / v * (v * v + 2.334733 * v + 0.250621) / (v * v + 3.330657 * v + 1.681534);
      const G = Math.min(1, w * Math.exp(0.5 * e1)); was[k] = G * G * post; g[k] = Math.max(least, G);
    }
  }
}
if (typeof module !== 'undefined') module.exports = Denoiser;
