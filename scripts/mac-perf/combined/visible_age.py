"""Exact continuous-time visible frame age metrics over a time window."""

from __future__ import annotations

from collections.abc import Iterable

_US_PER_MS = 1_000
_OVER_50_US = 50_000
_OVER_100_US = 100_000
_QUANTILE_PERCENTS = (50, 95, 99)


def _require_nonneg_int(value: object, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{name} must be a nonnegative integer")
    return value


def _validate_points(points: object) -> list[tuple[int, int]]:
    if isinstance(points, (str, bytes, bytearray, dict, set, frozenset)):
        raise ValueError("points must be a sequence of (presentation, capture) pairs")
    try:
        iterator = iter(points)  # type: ignore[arg-type]
    except TypeError as exc:
        raise ValueError("points must be iterable") from exc

    validated: list[tuple[int, int]] = []
    prev_pres = -1
    for item in iterator:
        if not isinstance(item, (tuple, list)) or len(item) != 2:
            raise ValueError("each point must be a (presentation, capture) pair")
        pres = _require_nonneg_int(item[0], "presentationMicroseconds")
        cap = _require_nonneg_int(item[1], "captureMicroseconds")
        if cap > pres:
            raise ValueError("captureMicroseconds cannot exceed presentationMicroseconds")
        if pres <= prev_pres:
            raise ValueError("presentationMicroseconds must be strictly ascending")
        validated.append((pres, cap))
        prev_pres = pres
    return validated


def visible_age(
    points: Iterable[tuple[int, int]],
    start: int,
    end: int,
) -> dict[str, float]:
    """Compute exact continuous-time visible frame age metrics over [start, end)."""
    start_us = _require_nonneg_int(start, "start")
    end_us = _require_nonneg_int(end, "end")
    if end_us <= start_us:
        raise ValueError("end must be strictly greater than start")

    pts = _validate_points(points)
    if len(pts) < 2 or pts[0][0] > start_us or pts[-1][0] < end_us:
        raise ValueError("points must bracket both start and end")

    window_us = end_us - start_us
    sum_2x = over50_us = over100_us = peak_us = 0
    deltas: dict[int, int] = {}

    for idx in range(len(pts) - 1):
        pres, cap = pts[idx]
        next_pres = pts[idx + 1][0]
        seg_start = pres if pres > start_us else start_us
        seg_end = next_pres if next_pres < end_us else end_us
        if seg_start >= seg_end:
            continue

        lo = seg_start - cap
        hi = seg_end - cap
        sum_2x += (lo + hi) * (hi - lo)
        if hi > peak_us:
            peak_us = hi
        if hi > _OVER_50_US:
            over50_us += hi - (lo if lo > _OVER_50_US else _OVER_50_US)
        if hi > _OVER_100_US:
            over100_us += hi - (lo if lo > _OVER_100_US else _OVER_100_US)
        deltas[lo] = deltas.get(lo, 0) + 1
        deltas[hi] = deltas.get(hi, 0) - 1

    targets = [p * window_us for p in _QUANTILE_PERCENTS]
    quantiles: list[float] = []
    target_idx = active = cum_us = prev_age = 0

    for age, delta in sorted(deltas.items()):
        if active > 0:
            next_cum = cum_us + active * (age - prev_age)
            scaled_next = 100 * next_cum
            while target_idx < len(targets) and targets[target_idx] <= scaled_next:
                rem = targets[target_idx] - 100 * cum_us
                quantiles.append((prev_age * 100 * active + rem) / (100 * _US_PER_MS * active))
                target_idx += 1
            if target_idx == len(targets):
                break
            cum_us = next_cum
        active += delta
        prev_age = age

    return {
        "meanMs": sum_2x / (2 * _US_PER_MS * window_us),
        "p50Ms": quantiles[0],
        "p95Ms": quantiles[1],
        "p99Ms": quantiles[2],
        "over50Pct": (100 * over50_us) / window_us,
        "over100Pct": (100 * over100_us) / window_us,
        "peakMs": peak_us / _US_PER_MS,
    }
