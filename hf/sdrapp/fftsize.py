# SPDX-License-Identifier: GPL-3.0-or-later
"""Bin widths radiod can compute cheaply.

For bins wider than 200 Hz radiod runs an FFT of (sample rate / bin width) samples, whatever that comes to. FFTW is fast
when that length is made of small factors and more than ten times slower when it has a big prime one: 482,583 = 3 x 160,861
took 18 ms, 480,200 took 1.4 ms. Narrower bins are fine as they are: radiod picks a good length for those itself.
"""
CROSSOVER_HZ = 200.0          # radiod's DEFAULT_CROSSOVER


def good(n: int) -> bool:
    """Factors of 2, 3, 5 and 7 only."""
    for p in (2, 3, 5, 7):
        while n % p == 0:
            n //= p
    return n == 1


def good_bin(bin_hz: float, rate_hz: float) -> float:
    """The nearest width at or above bin_hz with a good FFT length: under 1% wider as a rule, 4% at the widest zooms."""
    if bin_hz <= CROSSOVER_HZ:
        return bin_hz
    n = max(1, int(rate_hz / bin_hz * (1 + 1e-9)))
    while not good(n):
        n -= 1
    return rate_hz / n


def fit(lo: float, hi: float, bins: int, rate_hz: float, top_hz: float = None):
    """(centre, bin width) of a channel of `bins` bins that covers [lo, hi]. With top_hz (HF) it also stays inside
    0 to top_hz: radiod leaves bins outside that empty, and past the top loses half the picture with them."""
    center, bin_hz = (lo + hi) / 2, good_bin((hi - lo) / bins, rate_hz)
    if top_hz is not None and bin_hz > (hi - lo) / bins:
        half = bins * bin_hz / 2
        center = max(half, min(center, top_hz - half))
    return center, bin_hz
