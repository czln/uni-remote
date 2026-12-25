"""Recompute one-session HUD crossovers without live devices or GUI access.

python3 -B analyze.py ROOT OUTDIR TAG [TAG ...] [--check]

The 120 reports consist of 8 warmup reports and four blocks of 28.
A means HUD hidden, B means shown. Rates, drops and echo counts include
reports 5..28 of each block. Clock-aligned echoes belong to (start,end]
using adjacent viewer receipt times minus the 80 ms delivery grace.
Missing replies give no latency or loss estimate. Frame rates use native
intervals instead, with cumulative presentation deltas. Host rates use
their separate reporting intervals.

Rolling values are read ONLY at block reports 16 and 27. Snapshot medians
are medians of reported statistics, never pooled frame percentiles. Missing
values stay blank and each statistic includes its own coverage count.
Present wait and render medians are across per-report averages, with
their own coverage counts. They are not frame-pooled measurements either.
Each condition stays separate within every tagged run. Report ordinals are
one-based and refer to the original 120-row file, before any trimming.
"""
import argparse
import csv
from decimal import Decimal
import io
import json
import math
from pathlib import Path
import re
from runpy import run_path
from statistics import median


pair = run_path(str(Path(__file__).resolve().parents[1] / "lan-pair" / "results.py"))
lan, echo, read = (pair[k] for k in ("lan", "echo", "read"))
TAG = re.compile(r"[a-z0-9]{2,18}")
META = tuple("tag profile order seconds firstMs sourceHz width height fps drawableWidth drawableHeight "
             "liveExports chunkCount visibleSamples".split())
MODES = {"4k60": (3840, 2160, 60, {(2582, 1453), (2560, 1440)}),
         "1600p120": (2560, 1600, 120, {(2560, 1600)})}
WARMUP, LENGTH, SETTLE, PICKS = 8, 28, 4, (16, 27)
SNAPSHOTS = ("frameAgeMs", "frameAgeP95Ms", *lan["VISIBLE_AGE"], "inputFrameMs",
             "inputFrameP95Ms", "presentIntervalMs", "presentIntervalP95Ms",
             "presentIntervalMaxMs", "rttP95Ms")


def check(ok):
    if not ok:
        raise ValueError("Invalid HUD trial")


def metadata(raw, tag):
    def unique(pairs):
        obj = dict(pairs)
        check(len(pairs) == len(obj) and set(obj) == set(META))
        return obj

    m = json.loads(raw, object_pairs_hook=unique)
    check(type(m) is dict and TAG.fullmatch(tag) and m["tag"] == tag)
    check(m["order"] in ("ABBA", "BAAB") and type(m["profile"]) is str and m["profile"] in MODES)
    for name in META[3:]:
        if name in ("firstMs", "sourceHz"):
            check(type(m[name]) in (int, float) and math.isfinite(m[name]))
        else:
            check(type(m[name]) is int)
    w, h, fps, drawable = MODES[m["profile"]]
    check((m["width"], m["height"], m["fps"]) == (w, h, fps))
    check((m["drawableWidth"], m["drawableHeight"]) in drawable and abs(m["sourceHz"]-fps) < 1)
    check((m["seconds"], m["visibleSamples"], m["liveExports"], m["chunkCount"]) == (120, 120, 1, 4))
    check(0 <= m["firstMs"] <= 75000)
    return m


def observations(raw):
    # The original echo helper caps short runs at 45 s. Keep the same reply
    # schema and exact window assignment, extending just its sequence/span.
    reader = csv.reader(raw.splitlines())
    check(tuple(next(reader, [])) == echo["FIELDS"])
    ids, replies = set(), []
    for cells in reader:
        check(len(cells) == 3 and re.fullmatch(r"[0-9]{1,4}", cells[0]))
        check(all(re.fullmatch(r"[0-9]{1,6}(?:\.[0-9]{1,6})?", v) for v in cells[1:]))
        seq, t, ms = int(cells[0]), float(cells[1]), float(cells[2])
        check(seq not in ids and seq < 1250 and ms <= 5000 and ms <= t <= 130000)
        ids.add(seq)
        replies.append((t, ms))
    return sorted(replies)


def validate(raw, meta):
    rows = list(lan["checked_rows"](raw))
    check(len(rows) == 120 and tuple(rows[0]) in lan["VIEWER_SCHEMAS"])
    previous = 0
    for i, r in enumerate(rows):
        check((r["width"], r["height"]) == (str(meta["width"]), str(meta["height"])))
        if i >= WARMUP or r["drawableWidth"]:
            check(all(r[k] == str(meta[k]) for k in lan["DRAWABLE_SIZE"]))
        check(r["elapsedMs"].isdigit() and int(r["elapsedMs"]) <= 130000)
        for k, v in r.items():
            if v and k not in lan["ENUMS"]:
                check(len(v) <= 32 and float(v) <= pair["COUNTER_LIMITS"].get(k, 1000000))
                if k.endswith("Ms") and k != "elapsedMs":
                    check(float(v) <= 60000)
        dt, count = float(r["intervalMs"]), int(r["frames"])
        check(dt >= 1 and r["dropped"].isdigit())
        check(abs(count-previous-float(r["presentFps"])*dt/1000) < .0001)
        previous = count
        check(all(float(r[k]) <= 1000 for k in ("presentFps", "receiveFps", "fps")))
        check(float(r["mbps"]) <= 10000)
        if r["hostSampleId"]:
            check(all(r[k] for k in lan["HOST_TIMING"] + lan["HOST_RATES"]))
            check(all(float(r[k]) <= 1000 for k in lan["HOST_RATES"]))
        else:
            check(not any(r.get(k) for k in pair["HOST"] + pair["EXTRA"] + lan["HOST_EXTENSIONS"]))
        for k, fields in pair["SNAPSHOTS"].items():
            n = int(r[k] or 0)
            check(n <= 2048 and all(bool(r[f]) == bool(n) for f in fields))
            if n:
                values = [float(r[f]) for f in fields]
                check(values == sorted(values))
                if k == "presentIntervalSamples":
                    check(0 < values[0] and values[-1] <= 500)
        check(not r["ageSamples"] or not int(r["ageSamples"]) or r["clockBoundMs"])
        check(not r["clockBoundMs"] or float(r["clockBoundMs"]) <= 20)
        check(not r["frameAgeP95Ms"] or float(r["frameAgeP95Ms"]) <= 10000)
        check(not r["inputFrameP95Ms"] or float(r["inputFrameP95Ms"]) < 2000)
    check(100000 <= int(rows[-1]["elapsedMs"]) <= 130000)
    return rows


def rounded(value):
    return round(float(value), 6)


def weighted(rows, key, clock):
    valid = [r for r in rows if r[key]]
    duration = sum(Decimal(r[clock]) for r in valid)
    return rounded(sum(Decimal(r[key])*Decimal(r[clock]) for r in valid)/duration) if valid else ""


def aggregate(meta, rows, windows, replies, blocks):
    arm = meta["order"][blocks[0]-1]
    check(all(meta["order"][b-1] == arm for b in blocks))
    starts = [WARMUP+LENGTH*(b-1) for b in blocks]
    # Indices are zero-based here. Never count frames from a gap between
    # two separate measured spans, even for neighboring equal conditions.
    indices = [start+i for start in starts for i in range(SETTLE, LENGTH)]
    chosen = [start+p-1 for start in starts for p in PICKS]
    measured = [rows[i] for i in indices]
    delta = [int(rows[i]["frames"])-int(rows[i-1]["frames"]) for i in indices]
    durations = [Decimal(r["intervalMs"]) for r in measured]
    elapsed, frames = sum(durations), sum(delta)
    below = sum(t for t, n in zip(durations, delta) if n*1000 < t*meta["fps"]*Decimal("0.95"))
    host = [r for r in measured if r["hostSampleId"]]
    out = {k: meta[k] for k in META}
    if len(blocks) == 1:
        out.update(block=blocks[0], firstOrdinal=indices[0]+1, lastOrdinal=indices[-1]+1,
                   snapshot1Ordinal=chosen[0]+1, snapshot2Ordinal=chosen[1]+1)
    else:
        out.update(firstBlock=blocks[0], secondBlock=blocks[1])
    out.update(arm=arm, hudVisible=int(arm == "B"),
               intervals=len(measured), durationMs=rounded(elapsed), frames=frames,
               presentFps=rounded(frames*1000/elapsed), below95TimePct=rounded(100*below/elapsed),
               viewerDropped=sum(int(r["dropped"]) for r in measured),
               hostRows=len(host), hostDurationMs=rounded(sum(Decimal(r["hostIntervalMs"]) for r in host)),
               hostLateRows=sum(bool(r["hostLateMs"]) for r in host))
    for k in ("captureFps", "encodeFps", "sendFps", "receiveFps", "fps", "mbps"):
        out["decodeFps" if k == "fps" else k] = weighted(
            measured, k, "hostIntervalMs" if k in lan["HOST_RATES"] else "intervalMs")

    selected = [windows[i] for i in indices]
    latency = sorted(ms for start in starts for t, ms in replies
                     if windows[start+SETTLE]["startMs"] < t <= windows[start+LENGTH-1]["endMs"])
    n, slow = len(latency), sum(ms > 20 for ms in latency)
    check(n == sum(w["echoSamples"] for w in selected))
    check(slow == sum(w["echoOver20Ms"] or 0 for w in selected))
    out.update(echoRows=sum(bool(w["echoSamples"]) for w in selected),
               echoSlowRows=sum(bool(w["echoOver20Ms"]) for w in selected) if n else "",
               echoSamples=n, echoOver20Ms=slow if n else "", echoOver20Pct=rounded(100*slow/n) if n else "",
               echoP95Ms=latency[math.ceil(.95*n)-1] if n else "", echoMaxMs=max(latency, default=""))
    for key in ("presentWaitMs", "renderMs", "transitP95Ms"):
        values = [float(r[key]) for r in measured if r[key]]
        out[key+"Rows"] = len(values)
        out[key+"IntervalMedian"] = rounded(median(values)) if values else ""
    out["snapshots"] = len(chosen)
    for key in SNAPSHOTS:
        values = [float(rows[i][key]) for i in chosen if rows[i][key]]
        out[key+"Reports"] = len(values)
        out[key+"Median"] = rounded(median(values)) if values else ""
    return out


def summarize(tag, info, samples, echoes):
    meta = metadata(info, tag)
    check(all('"' not in s and all(32 <= ord(c) < 127 or c in "\r\n" for c in s)
              and all(s.splitlines()) for s in (samples, echoes)))
    rows, replies = validate(samples, meta), observations(echoes)
    windows = dict(enumerate(echo["windows"](rows, replies), 2))
    check(len(windows) == 118)
    # Keep the 10 s snapshots distinct even if the nominal timer slips.
    picks = [WARMUP+b*LENGTH+p-1 for b in range(4) for p in PICKS]
    for first, last in zip(picks, picks[1:]):
        check(sum(Decimal(r["intervalMs"]) for r in rows[first+1:last+1]) >= 10000)
    blocks = [aggregate(meta, rows, windows, replies, [i]) for i in range(1, 5)]
    summary = [aggregate(meta, rows, windows, replies,
                         [i for i, value in enumerate(meta["order"], 1) if value == arm]) for arm in "AB"]
    return blocks, summary


def table(rows):
    stream = io.StringIO(newline="")
    writer = csv.DictWriter(stream, fieldnames=tuple(rows[0]), lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return stream.getvalue()


def gather(root, out, tags, verify=False):
    check(root.is_dir() and not root.is_symlink() and 0 < len(tags) <= 256)
    check(len(set(tags)) == len(tags) and all(TAG.fullmatch(tag) for tag in tags))
    blocks, summary = [], []
    for tag in tags:
        folder = root/tag
        check(folder.is_dir() and not folder.is_symlink() and not out.resolve().is_relative_to(folder.resolve()))
        # memory.csv is an independent experiment. Never open it or look up
        # input names via metadata provided by a trial.
        block, result = summarize(tag, read(folder/"info.json", 2048), read(folder/"samples.csv", 512*1024),
                                  read(folder/"echo.csv", 65536))
        blocks.extend(block)
        summary.extend(result)
    files = {"blocks.csv": table(blocks), "summary.csv": table(summary)}
    if verify:
        check(out.is_dir() and not out.is_symlink())
        for name, data in files.items():
            check(read(out/name, len(data)) == data)
    else:
        out.mkdir(mode=0o700)
        for name, data in files.items():
            with (out/name).open("xb") as f:
                f.write(data.encode("ascii"))


if __name__ == "__main__":
    class Parser(argparse.ArgumentParser):
        def error(self, message):
            self.exit(2, "Expected ROOT OUTDIR TAG [TAG ...] [--check].\n")

    parser = Parser(prog="analyze.py", description=__doc__, allow_abbrev=False)
    parser.add_argument("root", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("tags", nargs="+")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        gather(args.root, args.out, args.tags, args.check)
    except (ValueError, OSError, csv.Error, ArithmeticError, RecursionError):
        parser.exit(1, "Invalid HUD data, trial list or output.\n")
    print("Verified", len(args.tags), "sessions,", 4*len(args.tags), "blocks and", 2*len(args.tags), "HUD groups")
