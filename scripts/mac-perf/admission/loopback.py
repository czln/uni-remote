"""Offline 4K120 comparison of two encoder admission policies on one computer.

All traffic, including the independent echo reference, was on IPv4 loopback.
These tables do not represent an inter-machine link or an M4 capture.

python3 -B scripts/mac-perf/admission/loopback.py ROOT OUTPUT [--pilot | --first-eight] [--check]

The tag selects the predeclared stimulus and admission arm (A original, B
candidate). The common component group is always A, Uni Remote at both ends.
Each trial has 22 reports including 2 warmup reports. Frame counts and rates
use native durations. Snapshots use the final rolling window, never an earlier
fallback or pooled percentile. receiveFps measures frames arriving per second,
not a measured arrival interval. presentInterval* is the presentation cadence.

summary.csv gives trial medians and available counts (suffix N). groups.csv
pools durations by independent echo reply class. pairs.csv subtracts A from B
within adjacent pairs regardless of order. paired.csv summarizes these deltas,
both overall and where all 40 steady windows had replies and none exceeded
20 ms. Zero such pairs leaves the estimates blank. Echoes describe correlation,
not causation. The input timings are probe markers, not injected input.
captureDropped and captureCoalesced are sums over the host reports received
during steady viewer intervals. See hostRows and hostSeconds for coverage.
TCP retransmits are cumulative connection counters including warmup.
"""
import argparse
import csv
from decimal import InvalidOperation
from pathlib import Path
from runpy import run_path
from statistics import median

api = run_path(str(Path(__file__).resolve().parents[1] / "lan-pair" / "intervals.py"))
read, check, table = (api[k] for k in ("read", "check", "table"))
BLOCKS = (("m", "ABBA"), ("t", "BAAB"), ("t", "ABBA"), ("m", "BAAB"),
          ("m", "BAAB"), ("t", "ABBA"), ("t", "BAAB"), ("m", "ABBA"))
PILOT = (("m", "AB"), ("t", "BA"))
PATTERNS = {"m": "motion", "t": "text"}
METRICS = tuple((
    "firstMs presentFps captureFps encodeFps sendFps receiveFps fps mbps sendMbps "
    "captureMs captureQueueMs encodeMs packetQueueMs transitMs transitP95MedianMs "
    "maxTransitP95Ms decodeMs assemblyMs renderMs presentWaitMs presentIntervalMs "
    "presentIntervalP95Ms presentIntervalMaxMs frameAgeMs frameAgeP95Ms visibleAgeP95Ms "
    "visibleAgeOver50Pct visibleAgeOver100Pct inputFrameMs inputFrameP95Ms clockBoundMs "
    "rtt rttP95Ms controlRtt mediaAckMs mediaAckP95Ms viewerDropped tcpRetransmits "
    "captureDropped captureCoalesced hostRows hostSeconds ageRows visibleAgeRows inputRows "
    "presentFpsP05 presentFpsMin below95TimePct echoP50Ms echoP95Ms echoMaxMs "
    "echoOver20Ms echoOver20Pct slowIntervals missingIntervals"
).split())


def schedule(pilot=False):
    trial = 0
    for block, (letter, order) in enumerate(PILOT if pilot else BLOCKS, 1):
        for arm in order:
            trial += 1
            tag = f"{'p' if pilot else 'h'}{letter}{arm.lower()}{trial:02d}"
            yield dict(tag=tag, trial=trial, block=block, pair=(trial+1)//2,
                       pattern=PATTERNS[letter], arm=arm)


def medians(rows, fields):
    output = {}
    for field in fields:
        values = [float(r[field]) for r in rows if r[field] != ""]
        output[field] = round(median(values), 6) if values else ""
        output[field+"N"] = len(values)
    return output


def summarize(trials, rows):
    summary, groups = [], []
    for pattern in PATTERNS.values():
        for arm in "AB":
            group = [t for t in trials if (t["pattern"], t["arm"]) == (pattern, arm)]
            observed = [r for r in rows if (r["pattern"], r["arm"]) == (pattern, arm)]
            check(group and len(observed) == 20*len(group))
            label = dict(pattern=pattern, arm=arm, targetFps=120, kbps=100000)
            summary.append(dict(**label, trials=len(group),
                                fullyNormal=sum(t["fullyNormal"] for t in group),
                                viewerDroppedTotal=sum(t["viewerDropped"] for t in group),
                                steadyFrames=sum(t["frames"] for t in group),
                                **medians(group, METRICS)))
            for kind in api["CLASSES"]:
                part = [r for r in observed if r["echoClass"] == kind]
                duration = sum(r["intervalMs"] for r in part)
                frames = sum(r["frames"] for r in part)
                low = sum(r["intervalMs"] for r in part if r["below95"])
                replies = sum(r["echoSamples"] for r in part)
                p95 = [float(r["transitP95Ms"]) for r in part if r["transitValid"]]
                groups.append(dict(**label, echoClass=kind, trials=len({r["tag"] for r in part}),
                                   intervals=len(part), durationMs=duration, frames=frames,
                                   presentFps=round(float(1000*frames/duration), 6) if duration else "",
                                   viewerDropped=sum(r["viewerDropped"] for r in part),
                                   below95TimeMs=low, below95TimePct=round(float(100*low/duration), 6) if duration else "",
                                   echoSamples=replies,
                                   echoOver20Ms=sum(r["echoOver20Ms"] for r in part) if replies else "",
                                   clockValidRows=sum(r["clockValid"] for r in part),
                                   transitP95Rows=len(p95), transitP95MedianMs=median(p95) if p95 else ""))
    check(sum(r["intervals"] for r in groups) == len(rows))
    return summary, groups


def pair_trials(trials):
    pairs, summary = [], []
    for x, y in zip(trials[::2], trials[1::2], strict=True):
        check({x["arm"], y["arm"]} == {"A", "B"} and x["trial"]+1 == y["trial"] and
              all(x[k] == y[k] for k in ("pattern", "pair", "block")))
        a, b = (x, y) if x["arm"] == "A" else (y, x)
        item = dict(pattern=a["pattern"], block=a["block"], pair=a["pair"], order=x["arm"]+y["arm"],
                    tagA=a["tag"], tagB=b["tag"], fullyNormal=int(a["fullyNormal"] and b["fullyNormal"]))
        for key in METRICS:
            item[key+"Delta"] = (round(float(b[key])-float(a[key]), 6)
                                 if a[key] != "" and b[key] != "" else "")
        pairs.append(item)
    for pattern in PATTERNS.values():
        for kind in ("all", "fullyNormal"):
            selected = [row for row in pairs if row["pattern"] == pattern and
                        (kind == "all" or row["fullyNormal"])]
            summary.append(dict(pattern=pattern, subset=kind, pairs=len(selected),
                                **medians(selected, (k+"Delta" for k in METRICS))))
    return pairs, summary


def gather(root, out, pilot=False, verify=False, first_eight=False):
    check(not (pilot and first_eight))
    check(root.is_dir() and not root.is_symlink() and not out.is_symlink())
    trials, rows = [], []
    plan = list(schedule(pilot))
    if first_eight:
        # Do not silently analyze an incomplete full run. Only the explicitly
        # stopped first two balanced blocks belong to this comparison.
        check(not any((root/m['tag']).exists() for m in plan[8:]))
        plan = plan[:8]
    for meta in plan:
        folder = root/meta["tag"]
        check(folder.is_dir() and not folder.is_symlink() and not out.resolve().is_relative_to(folder.resolve()))
        check({f.name for f in folder.iterdir()} == {"info.json", "samples.csv", "echo.csv"})
        samples = read(folder/"samples.csv", 256*1024)
        trial, steady = api["intervals"](meta["tag"], ("4k120", "synthetic", "A"),
                                        read(folder/"info.json", 2048), samples, read(folder/"echo.csv", 32768))
        for row, frame in zip(steady, list(api["pair"]["lan"]["checked_rows"](samples))[2:], strict=True):
            for key in ("captureDropped", "captureCoalesced"):
                row[key] = int(frame[key]) if frame[key] else ""
        for key in ("captureDropped", "captureCoalesced"):
            counts = [r[key] for r in steady if r[key] != ""]
            check(len(counts) == trial["hostRows"])
            trial[key] = sum(counts) if counts else ""
        check(trial["targetFps"] == 120 and trial["kbps"] == 100000)
        slow = sum(r["echoClass"] == "slow" for r in steady)
        missing = sum(r["echoClass"] == "missing" for r in steady)
        transit = [float(r["transitP95Ms"]) for r in steady if r["transitValid"]]
        trial.update(slowIntervals=slow, missingIntervals=missing, fullyNormal=int(not slow and not missing),
                     transitP95Rows=len(transit), transitP95MedianMs=median(transit) if transit else "")
        trials.append({**meta, **trial})
        rows.extend({**meta, **row} for row in steady)
    check(len(trials) == (4 if pilot else 8 if first_eight else 32) and len(rows) == len(trials)*20)
    summary, groups = summarize(trials, rows)
    pairs, paired = pair_trials(trials)
    tables = dict(trials=trials, intervals=rows, summary=summary, groups=groups, pairs=pairs, paired=paired)
    if verify:
        check(out.is_dir() and {f.name for f in out.iterdir()} == {k+".csv" for k in tables})
    else:
        out.mkdir(mode=0o700)
    for name, data in tables.items():
        payload = table(data)
        path = out/(name+".csv")
        if verify:
            check(read(path, len(payload)) == payload)
        else:
            with path.open("xb") as fp:
                fp.write(payload.encode("ascii"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(prog="loopback.py", description=__doc__, allow_abbrev=False)
    parser.add_argument("root", type=Path)
    parser.add_argument("out", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--pilot", action="store_true")
    mode.add_argument("--first-eight", action="store_true", help="Stopped after the first two complete blocks")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        gather(args.root, args.out, args.pilot, args.check, args.first_eight)
    except (ValueError, OSError, csv.Error, OverflowError, RecursionError, RuntimeError, InvalidOperation):
        parser.exit(1, "Invalid 4K120 loopback measurements or output.\n")
    print("Verified", 4 if args.pilot else 8 if args.first_eight else 32, "4K120 loopback trials and six result tables.")
