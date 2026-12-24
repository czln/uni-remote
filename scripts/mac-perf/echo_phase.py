"""Check preselected periods in anonymized echo timings, without assigning causes."""
import math
from typing import Dict, Iterable, List, Optional, Tuple

PERIODS: Tuple[float, ...] = (65.536, 64.0, 66.0)
SLOW_MS = 20.0
MIN_SAMPLES = 20


def _num(x: object, lo: float, hi: float) -> float:
    if isinstance(x, bool) or not isinstance(x, (int, float)):  # reject bool and non-numbers
        raise ValueError("number expected")
    try:
        v = float(x)
    except OverflowError as exc:  # huge int overflow
        raise ValueError("numeric overflow") from exc
    if not math.isfinite(v) or v < lo or v > hi:  # reject NaN/Inf/out-of-range
        raise ValueError("value out of range")
    return v


def width90(times: Iterable[float], period: float) -> Optional[float]:
    p = _num(period, 1.0, 1e6)
    if isinstance(times, (str, bytes)):
        raise ValueError("iterable expected")
    try:
        it = iter(times)
    except TypeError as exc:
        raise ValueError("iterable expected") from exc
    phases: List[float] = []
    for t in it:
        r = _num(t, 0.0, 1e9) % p  # wrap into [0, p)
        phases.append(0.0 if r == p else r)
    n = len(phases)
    if n == 0:
        return None
    phases.sort()  # O(n log n)
    k = (9 * n + 9) // 10  # exact ceil(0.9 * n)
    ext = phases + [x + p for x in phases[: k - 1]]  # duplicate prefix for wrap-around
    best = min(ext[i + k - 1] - ext[i] for i in range(n))
    return 0.0 if best < 0.0 else (p if best > p else best)


def summarize(
    replies: Iterable[Tuple[float, float]],
) -> Dict[Tuple[bool, float], Tuple[int, Optional[float]]]:
    if isinstance(replies, (str, bytes)):
        raise ValueError("iterable expected")
    try:
        it = iter(replies)
    except TypeError as exc:
        raise ValueError("iterable expected") from exc
    groups: Dict[bool, List[float]] = {False: [], True: []}
    for item in it:
        if isinstance(item, (str, bytes)):
            raise ValueError("(t, ms) pair expected")
        try:
            t_raw, ms_raw = item
        except (TypeError, ValueError) as exc:
            raise ValueError("(t, ms) pair expected") from exc
        t = _num(t_raw, 0.0, 1e9)
        ms = _num(ms_raw, 0.0, 1e9)
        groups[ms > SLOW_MS].append(t)  # >20ms is slow, <=20ms is fast
    out: Dict[Tuple[bool, float], Tuple[int, Optional[float]]] = {}
    for is_slow in (False, True):
        ts = groups[is_slow]
        cnt = len(ts)
        for p in PERIODS:
            out[(is_slow, p)] = (cnt, width90(ts, p) if cnt >= MIN_SAMPLES else None)
    return out

def readout(folder, followup=False):
    from echo_windows import NAME, observations
    from math import ceil
    from statistics import median
    paths = sorted((folder / ("mac-echo-followup" if followup else "mac-echo")).glob("*.csv"))
    if not paths:
        raise ValueError("No timing series")
    for path in paths:
        match = NAME.fullmatch(path.name)
        if not match:
            raise ValueError("Unknown window profile")
        pairs = observations(path.read_text())
        if not pairs or any(ms > tick for tick, ms in pairs):
            raise ValueError("Inconsistent echo timing")
        times = sorted(ms for _, ms in pairs)
        received = summarize(pairs)
        # An estimated send time, not a timestamp taken by the transmitter.
        sent = summarize((tick-ms, ms) for tick, ms in pairs)
        result = dict(group=match[1], profile=match[2], replies=len(pairs),
                      rttP50Ms=median(times), rttP95Ms=times[ceil(.95*len(times))-1],
                      rttMaxMs=max(times), over20Ms=received[True, PERIODS[0]][0])
        for name, arc in (("slow65", received[True, PERIODS[0]]),
                          ("slow64", received[True, PERIODS[1]]),
                          ("slow66", received[True, PERIODS[2]]),
                          ("fast65", received[False, PERIODS[0]]),
                          ("estimatedSendSlow65", sent[True, PERIODS[0]])):
            result[name+"WidthMs"] = "" if arc[1] is None else round(arc[1], 3)
        yield result


if __name__ == "__main__":
    import argparse
    import csv
    from pathlib import Path
    import sys
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("docs", type=Path)
    cli.add_argument("--followup",action="store_true")
    args = cli.parse_args()
    records = list(readout(args.docs, args.followup))
    writer = csv.DictWriter(sys.stdout, fieldnames=list(records[0]), lineterminator="\n")
    writer.writeheader()
    writer.writerows(records)
