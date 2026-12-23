"""Pure-function interval auditor for sanitized interactive session telemetry."""

from collections.abc import Mapping, Sequence
import math
from typing import Dict, Optional, Union

Number = Union[int, float]
Row = Mapping[str, str]
_OPT_FLOATS = ("presentFps", "rttP95Ms", "transitP95Ms", "encodeMs", "presentWaitMs")
_THRESHOLDS = (
    ("transitP95Ms", "low_transit_p95_high", "low_transit_p95_observed", 2.0),
    ("encodeMs", "low_encode_high", "low_encode_observed", 1.0),
    ("presentWaitMs", "low_present_wait_high", "low_present_wait_observed", 1.0),
    ("rttP95Ms", "low_rtt_p95_high", "low_rtt_p95_observed", 2.0),
)


def _clean_text(raw: Optional[str], field: str, required: bool) -> Optional[str]:
    if raw is not None and not isinstance(raw, str):
        raise ValueError(f"field {field} must be a string")
    text = "" if raw is None else raw.strip()
    if not text:
        if required:
            raise ValueError(f"missing required field: {field}")
        return None
    if "_" in text:
        raise ValueError(f"invalid numeric format in {field}")
    return text


def _parse_float(raw: Optional[str], field: str, required: bool, allow_zero: bool = True) -> Optional[float]:
    text = _clean_text(raw, field, required)
    if text is None:
        return None
    try:
        val = float(text)
    except ValueError:
        raise ValueError(f"invalid numeric value in {field}") from None
    if not math.isfinite(val) or val < 0.0 or (not allow_zero and val == 0.0):
        raise ValueError(f"invalid numeric value in {field}")
    return 0.0 if val == 0.0 else val


def _parse_counter(raw: Optional[str], field: str, required: bool) -> Optional[int]:
    text = _clean_text(raw, field, required)
    if text is None:
        return None
    if not text.isascii() or not text.isdecimal() or len(text)>16:
        raise ValueError(f"invalid counter in {field}")
    val = int(text)
    if val < 0:
        raise ValueError(f"negative counter in {field}")
    return val


def analyze(rows: Sequence[Row], target: int) -> Dict[str, Number]:
    """Analyze post-warmup telemetry intervals against a 60 or 120 FPS target."""
    if isinstance(target, bool) or not isinstance(target, int) or target not in (60, 120):
        raise ValueError("target must be integer 60 or 120")
    if not isinstance(rows, Sequence) or isinstance(rows, (str, bytes, bytearray)):
        raise ValueError("rows must be a sequence of mappings")

    frame_ms, min_fps = 1000.0 / target, target * 0.95
    total_intervals = low_intervals = 0
    total_ms = low_ms = streak_ms = longest_low_ms = 0.0
    obs: Dict[str, int] = {
        "low_transit_p95_high": 0, "low_transit_p95_observed": 0,
        "low_encode_high": 0, "low_encode_observed": 0,
        "low_present_wait_high": 0, "low_present_wait_observed": 0,
        "low_tcp_retransmits_increased": 0, "low_tcp_retransmits_observed": 0,
        "low_rtt_p95_high": 0, "low_rtt_p95_observed": 0,
    }
    prev_elapsed: Optional[float] = None
    prev_frames: Optional[int] = None
    prev_tcp: Optional[int] = None
    last_tcp: Optional[int] = None

    for idx, row in enumerate(rows):
        if not isinstance(row, Mapping):
            raise ValueError(f"row {idx} must be a mapping")
        elapsed = _parse_float(row.get("elapsedMs"), "elapsedMs", True)
        interval = _parse_float(row.get("intervalMs"), "intervalMs", True, idx == 0)
        frames = _parse_counter(row.get("frames"), "frames", True)
        if elapsed is None or interval is None or frames is None:
            raise ValueError("missing required telemetry value")
        if prev_elapsed is not None and elapsed <= prev_elapsed:
            raise ValueError("elapsedMs must strictly increase")
        if prev_frames is not None and frames < prev_frames:
            raise ValueError("frames must be non-decreasing")

        opt = {k: _parse_float(row.get(k), k, False) for k in _OPT_FLOATS}
        tcp = _parse_counter(row.get("tcpRetransmits"), "tcpRetransmits", False)
        if tcp is not None and last_tcp is not None and tcp < last_tcp:
            raise ValueError("tcpRetransmits must be non-decreasing")
        if tcp is not None:
            last_tcp = tcp

        if idx >= 2 and prev_frames is not None:
            total_intervals += 1
            total_ms += interval
            if (frames - prev_frames) * 1000.0 < interval * min_fps:
                low_intervals += 1
                low_ms += interval
                streak_ms += interval
                longest_low_ms = max(longest_low_ms, streak_ms)
                for col, hi_key, obs_key, mult in _THRESHOLDS:
                    val = opt[col]
                    if val is not None:
                        obs[obs_key] += 1
                        obs[hi_key] += int(val > frame_ms * mult)
                if tcp is not None and prev_tcp is not None:
                    obs["low_tcp_retransmits_observed"] += 1
                    obs["low_tcp_retransmits_increased"] += int(tcp > prev_tcp)
            else:
                streak_ms = 0.0

        prev_elapsed, prev_frames, prev_tcp = elapsed, frames, tcp

    return {
        "total_intervals": total_intervals,
        "low_intervals": low_intervals,
        "low_ms_ratio": (low_ms / total_ms) if total_ms > 0.0 else 0.0,
        "longest_low_ms": longest_low_ms,
        **obs,
    }


def export_archive(folder, stream):
    """Only known dynamic workloads have a defensible frame-rate target."""
    import csv
    import re

    name = re.compile(r"(?:capture[1-9][0-9]*-window|(?:retina|final)[1-9][0-9]*-(?:motion|text)"
                      r"|replay[1-9][0-9]?-(?:controlled|normal)-(?:tall|wide)-(?:uni|sunshine|adaptive))"
                      r"-(?:4k|1440p|1600p|1964p)(60|120)")
    records = []
    for path in sorted(folder.glob("*.csv")):
        match = name.fullmatch(path.stem)
        if not match or not path.is_file() or path.is_symlink():
            continue
        with path.open(encoding="utf-8-sig", newline="") as raw:
            source = csv.DictReader(raw)
            headers = source.fieldnames or []
            rows = list(source)
        if not 5 <= len(rows) <= 1800 or len(headers) != len(set(headers)) or any(
                None in row or None in row.values() for row in rows):
            raise ValueError("Incomplete session")
        target = int(match[1])
        result = analyze(rows, target)
        result["longest_low_ms"] = round(result["longest_low_ms"], 3)
        result["low_ms_ratio"] = round(result["low_ms_ratio"], 6)
        records.append(dict(session=path.stem, target=target, **result))
    if not records:
        raise ValueError("No supported sessions")
    writer = csv.DictWriter(stream, list(records[0]), lineterminator="\n")
    writer.writeheader()
    writer.writerows(records)


if __name__ == "__main__":
    import argparse
    import sys
    from pathlib import Path

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    args = parser.parse_args()
    try:
        export_archive(args.folder, sys.stdout)
    except (ValueError, OSError, OverflowError):
        parser.error("Expected complete, numeric benchmark session files")
