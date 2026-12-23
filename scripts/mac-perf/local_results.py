"""Offline local encoder measurements. Each *Median1s is the median across
one-second snapshots, including the P95 fields, never a pooled frame quantile.
"""
import argparse
import csv
import json
import math
from pathlib import Path
import re
from statistics import median


PRESETS = {"1": (3840, 2160, 60, 14, ("timer", "displayLink")),
           "2": (2560, 1600, 120, 15, ("timer", "displayLink", "double"))}
FLAGS = ("active", "primary", "constantTarget", "powerEfficientEncoder")
RATES = ("sourceUpdateFps", "captureFps", "encodeFps", "sendFps", "localAckFps", "sendMbps")
TIMES = ("captureMs", "captureQueueMs", "encodeMs", "packetQueueMs", "mediaAckMs",
         "captureQueueP95Ms", "encodeP95Ms", "mediaAckP95Ms", "encodedToDrainP95Ms", "captureToDrainP95Ms")
COUNTS = ("sourceUpdates", "localAckFrames", "captureDropped", "captureCoalesced")


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate field")
    return result


def sample(line, preset, second, uncapped=False):
    record = json.loads(line, object_pairs_hook=unique)
    expected = dict(preset, second=second, **dict.fromkeys(FLAGS, True))
    if not isinstance(record, dict) or record.get("uncapped", False) is not uncapped or any(type(record.get(k)) is not type(v) or record[k] != v
                                          for k, v in expected.items()):
        raise ValueError("Wrong preset, state, mode or second")
    row = {}
    for key in ("intervalMs",) + RATES + TIMES + COUNTS:
        n = record.get(key)
        if type(n) not in (int, float) or not 0 <= n <= 2**53-1 or (key in COUNTS and type(n) is not int):
            raise ValueError("Invalid or missing measurement")
        row[key] = n
    if not row["intervalMs"]:
        raise ValueError("Missing interval")
    for count, rate in [("sourceUpdates", "sourceUpdateFps"), ("localAckFrames", "localAckFps")]:
        if not math.isclose(row[count], row[rate]*row["intervalMs"]/1000, abs_tol=0.001):
            raise ValueError("Rate disagrees with frame count")
    # Construct new rows using only known fields. Never re-emit raw JSON or untrusted text.
    return dict(expected, uncapped=uncapped, **row)


def summarize(rows):
    duration = sum(r["intervalMs"] for r in rows)
    result = dict(samples=len(rows), seconds=round(duration/1000, 5))
    for k in RATES:
        result[k] = round(sum(r[k]*r["intervalMs"] for r in rows)/duration, 4)
    for k in TIMES:
        result[k+"Median1s"] = round(median(r[k] for r in rows), 5)
    for k in COUNTS:
        result[k] = sum(r[k] for r in rows)
    return result


def collect(root, groups):
    if not groups or len(groups) != len(set(groups)):
        raise ValueError("Expected distinct groups")
    samples, summary = [], []
    for group in groups:
        if not re.fullmatch(r"[a-z][12]", group):
            raise ValueError("Unexpected test group")
        w, h, fps, length, modes = PRESETS[group[-1]]
        lines = iter((root/("isolated-"+group+".jsonl")).read_text(encoding="utf-8").splitlines())
        for run in (0, 1):
            for mode in (reversed(modes) if run else modes):
                if next(lines, None) != f"RUN{run}-{mode}":
                    raise ValueError("Unexpected or missing segment")
                preset = dict(sourceMode="oversample" if mode == "double" else mode,
                              width=w, height=h, hz=fps, targetFps=fps, targetKbps=60000)
                key = dict(group=group, round=run, uncapped=group.startswith("d"))
                segment = [sample(next(lines, ""), preset, i, key["uncapped"]) for i in range(1, length+1)]
                samples.extend(dict(key, **row) for row in segment)
                summary.append(dict(key, **preset, **summarize(segment[2:])))
        if next(lines, None) is not None:
            raise ValueError("Extra data after final segment")
    return samples, summary


def export(root, out, groups):
    samples, summary = collect(root, groups)
    out.mkdir(parents=True, exist_ok=True)
    for name, rows in [("mac-local-samples.csv", samples), ("mac-local.csv", summary)]:
        with (out/name).open("w", encoding="utf-8", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=rows[0], lineterminator="\n")
            writer.writeheader()
            writer.writerows(rows)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("groups", nargs="+")
    args = parser.parse_args()
    try:
        export(args.root, args.out, args.groups)
    except (OSError, ValueError, RecursionError):
        parser.exit(1, "Invalid or incomplete local measurements or unavailable output.\n")
