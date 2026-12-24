"""Offline 120 FPS presentation scheduling comparison on a real LAN.

python3 -B cadence.py ROOT OUTPUT PROFILE [--pilot | --duo] [--check]
The component group is A throughout. The independent presentation arm is
A immediate, B synchronized or C CAMetalDisplayLink. Every session has 22
reports with the first two removed from interval rates. Final rolling
statistics are kept as reported, never pooled or replaced when missing.
presentIntervalMs is the median interval. presentWaitMs follows results.py
(median of per-report averages). presentWaitMeanMs is the arithmetic mean
of the available report averages, without assuming every frame was eligible.
TCP counters and C-only deadline totals include warmup. A and B have no
deadline measurements. There are no per-second deadline counters.

summary.csv reports the median across sessions, with N denoting available
sessions. groups.csv pools unrounded durations by independent echo class.
pairs.csv gives B-A and C-A in the same block irrespective of order.
paired.csv summarizes available differences across all blocks and also for
pairs with echo replies in all 40 steady windows and no replies over 20 ms.
Independent echoes show coincidence only. Input markers are synthetic.
"""
import argparse
import csv
from decimal import InvalidOperation
from pathlib import Path
import re
from runpy import run_path
from statistics import mean, median

api = run_path(str(Path(__file__).with_name("intervals.py")))
check, read, table = (api[k] for k in ("check", "read", "table"))
PROFILES = {"1440p120": "14", "1980p120": "19"}
BLOCKS = ("ABC", "BCA", "CAB", "CBA", "BAC", "ACB")
DUO = ("AB", "BA", "BA", "AB")
REPORT = re.compile(r"CADENCE ([ABC]) (0|[1-9][0-9]{0,3}) (0|[1-9][0-9]{0,3}) (0|[1-9][0-9]{0,19})\n")
FILES = {"info.json", "samples.csv", "echo.csv", "cadence.txt"}
DEADLINES = ("submitted", "late", "maxLateUs", "latePct")
METRICS = tuple((
    "presentFps presentFpsP05 presentFpsMin below95TimePct "
    "presentIntervalMs presentIntervalP95Ms presentIntervalMaxMs presentIntervalSamples "
    "frameAgeMs frameAgeP95Ms ageSamples visibleAgeP95Ms visibleAgeDurationMs "
    "visibleAgeOver50Pct visibleAgeOver100Pct inputFrameMs inputFrameP95Ms inputSamples "
    "presentWaitMs presentWaitMeanMs presentWaitRows renderMs decodeMs captureQueueMs encodeMs transitMs "
    "firstMs captureFps encodeFps sendFps receiveFps fps mbps sendMbps "
    "viewerDropped tcpRetransmits tcpRetransmitBytes clockBoundMs rttP95Ms maxTransitP95Ms "
    "echoP50Ms echoP95Ms echoMaxMs echoSamples echoOver20Ms echoOver20Pct slowIntervals "
    "missingIntervals hostRows ageRows visibleAgeRows inputRows"
).split())
# These fields retain their native semantics per report, including rolling
# percentiles and cumulative TCP counters. Do not sum them across intervals.
EXTRA = tuple((
    "presentIntervalMs presentIntervalP95Ms presentIntervalMaxMs presentIntervalSamples "
    "frameAgeMs frameAgeP95Ms ageSamples inputFrameMs inputFrameP95Ms inputSamples "
    "visibleAgeP95Ms visibleAgeDurationMs visibleAgeOver50Pct visibleAgeOver100Pct "
    "presentWaitMs renderMs decodeMs captureQueueMs encodeMs tcpRetransmits tcpRetransmitBytes"
).split())


def schedule(profile, pilot=False, duo=False):
    check(profile in PROFILES and not (pilot and duo))
    prefix = ("p" if pilot else "d" if duo else "c") + PROFILES[profile]
    trial = 0
    for block, order in enumerate(("ABC",) if pilot else DUO if duo else BLOCKS, 1):
        for arm in order:
            trial += 1
            yield dict(tag=f"{prefix}{arm.lower()}{trial:02d}", trial=trial, block=block, order=order, arm=arm)


def deadlines(arm, raw):
    match = REPORT.fullmatch(raw)
    check(match is not None and match[1] == arm)
    submitted, late, maximum = map(int, match.groups()[1:])
    if arm != "C":
        check(submitted == late == maximum == 0)
        return dict.fromkeys(DEADLINES, "")
    check(0 < submitted <= 4000 and 0 <= late <= submitted and maximum < 2**64)
    check(late > 0 or maximum == 0)
    return dict(submitted=submitted, late=late, maxLateUs=maximum, latePct=round(100*late/submitted, 6))


def load_trial(root, out, profile, meta):
    tag = meta["tag"]
    folder = root/tag
    check(folder.is_dir() and not folder.is_symlink() and not out.resolve().is_relative_to(folder.resolve()))
    check({f.name for f in folder.iterdir()} == FILES)
    counts = deadlines(meta["arm"], read(folder/"cadence.txt", 64))
    samples = read(folder/"samples.csv", 256*1024)
    trial, rows = api["intervals"](tag, (profile, "synthetic", "A"), read(folder/"info.json", 2048),
                                   samples, read(folder/"echo.csv", 32768))
    check(trial["targetFps"] == 120)
    frames = list(api["pair"]["lan"]["checked_rows"](samples))[2:]
    for row, frame in zip(rows, frames, strict=True):
        row.update({k: frame[k] for k in EXTRA})
    waits = [float(row["presentWaitMs"]) for row in rows if row["presentWaitMs"] != ""]
    slow = sum(r["echoClass"] == "slow" for r in rows)
    missing = sum(r["echoClass"] == "missing" for r in rows)
    trial.update(slowIntervals=slow, missingIntervals=missing, fullyNormal=int(not slow and not missing),
                 presentWaitMeanMs=round(mean(waits), 6) if waits else "", presentWaitRows=len(waits))
    return {**meta, **trial, **counts}, [{**meta, **r} for r in rows]


def medians(rows, fields):
    output = {}
    for key in fields:
        values = [r[key] for r in rows if r[key] != ""]
        samples = values if all(type(v) is int for v in values) else list(map(float, values))
        output[key] = round(median(samples), 6) if samples else ""
        output[key+"N"] = len(samples)
    return output


def summarize(trials, rows):
    summary, groups = [], []
    for arm in sorted({t["arm"] for t in trials}):
        selected = [t for t in trials if t["arm"] == arm]
        steady = [r for r in rows if r["arm"] == arm]
        check(len(steady) == 20*len(selected))
        label = dict(profile=selected[0]["profile"], arm=arm, targetFps=120, kbps=selected[0]["kbps"])
        counts = dict.fromkeys(("submittedTotal", "lateTotal", "maxLateUsPeak", "latePctOverall"), "")
        if arm == "C":
            submitted = sum(t["submitted"] for t in selected)
            late = sum(t["late"] for t in selected)
            counts.update(submittedTotal=submitted, lateTotal=late, maxLateUsPeak=max(t["maxLateUs"] for t in selected),
                          latePctOverall=round(100*late/submitted, 6))
        retransmits = [int(t["tcpRetransmits"]) for t in selected if t["tcpRetransmits"] != ""]
        summary.append(dict(**label, trials=len(selected), fullyNormal=sum(t["fullyNormal"] for t in selected),
                            viewerDroppedTotal=sum(t["viewerDropped"] for t in selected),
                            tcpRetransmitsTotal=sum(retransmits) if retransmits else "",
                            **counts, **medians(selected, METRICS+DEADLINES)))
        for kind in api["CLASSES"]:
            part = [r for r in steady if r["echoClass"] == kind]
            duration = sum(r["intervalMs"] for r in part)
            frames = sum(r["frames"] for r in part)
            low = sum(r["intervalMs"] for r in part if r["below95"])
            replies = sum(r["echoSamples"] for r in part)
            groups.append(dict(**label, echoClass=kind, trials=len({r["tag"] for r in part}),
                               intervals=len(part), durationMs=duration, frames=frames,
                               presentFps=round(float(1000*frames/duration), 6) if duration else "",
                               viewerDropped=sum(r["viewerDropped"] for r in part),
                               below95TimeMs=low, below95TimePct=round(float(100*low/duration), 6) if duration else "",
                               echoSamples=replies,
                               echoOver20Ms=sum(r["echoOver20Ms"] for r in part) if replies else "",
                               clockValidRows=sum(r["clockValid"] for r in part)))
    check(sum(r["intervals"] for r in groups) == len(rows))
    return summary, groups


def pair_trials(trials):
    pairs, summary = [], []
    for block in sorted({r["block"] for r in trials}):
        members = [t for t in trials if t["block"] == block]
        order = "".join(t["arm"] for t in members)
        check(order in BLOCKS+DUO and all(t["order"] == order for t in members))
        check(len({t["profile"] for t in members}) == 1)
        arms = {r["arm"]: r for r in members}
        base = arms["A"]
        for name in sorted(arms.keys()-{"A"}):
            alt = arms[name]
            item = dict(profile=base["profile"], block=block, order=order, comparison=name+"-A",
                        baseTag=base["tag"], altTag=alt["tag"], fullyNormal=int(base["fullyNormal"] and alt["fullyNormal"]))
            # Deadline statistics have no A baseline. Never infer a difference.
            for key in METRICS:
                item[key+"Delta"] = (round(float(alt[key])-float(base[key]), 6)
                                     if base[key] != "" and alt[key] != "" else "")
            pairs.append(item)
    for comparison in sorted({r["comparison"] for r in pairs}):
        for kind in ("all", "fullyNormal"):
            selected = [p for p in pairs if p["comparison"] == comparison and
                        (kind == "all" or p["fullyNormal"])]
            summary.append(dict(profile=trials[0]["profile"], comparison=comparison, subset=kind, pairs=len(selected),
                                **medians(selected, (k+"Delta" for k in METRICS))))
    return pairs, summary


def gather(root, out, profile, pilot=False, duo=False, verify=False):
    check(root.is_dir() and not root.is_symlink() and not out.is_symlink())
    trials, rows = [], []
    for meta in schedule(profile, pilot, duo):
        trial, steady = load_trial(root, out, profile, meta)
        trials.append(trial)
        rows.extend(steady)
    check(len(trials) == (3 if pilot else 8 if duo else 18) and len(rows) == 20*len(trials))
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
    parser = argparse.ArgumentParser(prog="cadence.py", description=__doc__, allow_abbrev=False)
    parser.add_argument("root", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("profile", choices=tuple(PROFILES))
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--pilot", action="store_true")
    selection.add_argument("--duo", action="store_true")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        gather(args.root, args.out, args.profile, args.pilot, args.duo, args.check)
    except (ValueError, OSError, csv.Error, OverflowError, RecursionError, RuntimeError, InvalidOperation):
        parser.exit(1, "Invalid cadence measurements or output.\n")
    print("Verified", 3 if args.pilot else 8 if args.duo else 18, "cadence trials and six result tables.")
