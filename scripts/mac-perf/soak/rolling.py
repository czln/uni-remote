"""Reconcile exports from a 1,840- or 5,440-report synthetic 1600p120 session.

Usage: python3 -B rolling.py INPUT_DIR NEW_OUT [--extended] [--check]
Only the named application CSVs and memory.csv are read. No connection,
identity, full-session output or file from the normal user profile is needed.

The 6 or 18 300-report buckets use measured native intervals after 40 reports of
warmup. An interval's presented count is a delta, its dropped count is already
a delta. P05 uses inclusive interpolation across interval rates. Sampling the
10-second rolling statistics every eleventh report keeps adjacent windows
from reusing the same frames. Skip a candidate if the native clock advanced
less than ten seconds. Window summaries cover available reports, not pooled
frames. All 300 reports contribute to single-interval stage summaries when
available. Longest slow runs are clipped at bucket edges. Missing private
memory measurements are excluded from that metric only.
"""
import argparse
import csv
from decimal import Decimal
import io
from pathlib import Path
import re
from runpy import run_path
from statistics import median, pstdev, quantiles

LAN = run_path(str(Path(__file__).resolve().parents[1] / "lan-results.py"))
REPORTS = (30, 300, 600, 900, 1200, 1500, 1800, 1840)
EXTENDED_REPORTS = REPORTS + tuple(range(2100, 5401, 300)) + (5440,)
CAP, WARMUP, SPAN, FPS = 1800, 40, 300, 120
MEMORY = ("mainPrivateKiB", "rendererPrivateKiB", "mainHeapBytes", "domNodes")
COLUMNS = LAN["VIEWER_COLUMNS"]
HOST = LAN["HOST_RATES"] + LAN["HOST_TIMING"] + (
    "sendMbps", "captureDropped", "captureCoalesced", "powerEfficientEncoder", "targetKbps")
HOST_FIELDS = frozenset(HOST + LAN["TCP_COUNTS"] + ("tcpBufferedBytes", "mediaAckMs", "mediaAckP95Ms",
    "captureMs", "captureQueueMs", "encodeMs", "packetQueueMs", "hostLateMs"))
SNAPSHOTS = {
    "ageSamples": ("frameAgeMs", "frameAgeP95Ms"),
    "inputSamples": ("inputFrameMs", "inputFrameP95Ms"),
    "rttSamples": ("rttP50Ms", "rttP95Ms", "rttMaxMs"),
    "presentIntervalSamples": ("presentIntervalMs", "presentIntervalP95Ms", "presentIntervalMaxMs"),
}


def check(ok):
    if not ok:
        raise ValueError("Invalid long-session evidence")


def read(file, limit):
    check(not file.is_symlink() and file.is_file() and 0 < file.stat().st_size <= limit)
    raw = file.read_bytes()
    check(len(raw) <= limit)
    return raw


def table(file, names, size, *, alternatives=()):
    raw = read(file, (size + 1) * 4096).decode("ascii").replace("\r\n", "\n")
    check('"' not in raw and "\r" not in raw)
    lines = raw.removesuffix("\n").split("\n")
    check(len(lines) == size+1)
    check(any(lines[0] == ",".join(fields) for fields in (names, *alternatives)))
    check(all(0 < len(line) <= 4096 and line.isprintable() for line in lines))
    return raw


def memory(file, total=REPORTS[-1]):
    raw = table(file, ("ordinal", *MEMORY, "hud"), total // 10)
    rows = []
    for i, r in enumerate(csv.DictReader(raw.splitlines()), 1):
        check(None not in r and None not in r.values() and r["ordinal"] == str(10*i) and r["hud"] == "1")
        row = {}
        for k in MEMORY:
            s = r[k]
            if k in MEMORY[:2] and not s:
                continue
            check(re.fullmatch(r"[1-9][0-9]{0,15}", s) and int(s) <= 2**53-1)
            row[k] = int(s)
        rows.append(row)
    return rows


def validate(r, previous):
    check(r["width"] == r["drawableWidth"] == "2560" and r["height"] == r["drawableHeight"] == "1600")
    check(r["codec"] == "H265" and r["transport"] == "metal" and r["powerEfficientDecoder"] == "true")
    check(not any(r[k] for k in ("loss", "freezes", "jitterMs", "bufferMs", "jitterTargetMs")))
    for k, v in r.items():
        if v and k not in LAN["ENUMS"]:
            limit = 2**53-1 if k in LAN["TCP_COUNTS"] + ("tcpBufferedBytes", "tcpPeakBufferedBytes") else (
                60000 if k.endswith("Ms") and k != "elapsedMs" else 10**7)
            check(len(v) <= 32 and float(v) <= limit)
    check(r["elapsedMs"].isdigit() and r["dropped"].isdigit() and float(r["mbps"]) <= 10000)
    dt = float(r["intervalMs"])
    frames = int(r["frames"])
    check(1 <= dt <= 60000 and frames >= previous)
    check(all(float(r[k]) <= 1000 for k in ("presentFps", "receiveFps", "fps")))
    check(abs(float(r["presentFps"])*dt/1000 - (frames-previous)) < .0001)
    if r["hostSampleId"]:
        check(all(r[k] for k in HOST) and r["powerEfficientEncoder"] == "true")
        check(all(float(r[k]) <= 1000 for k in LAN["HOST_RATES"]) and float(r["sendMbps"]) <= 10000)
        check(max(int(r[k]) for k in ("captureDropped", "captureCoalesced")) <= 65535)
        check(int(r["targetKbps"]) <= 60000 and int(r["hostSampleAgeMs"]) <= 2500)
    else:
        check(not any(r.get(k) for k in HOST_FIELDS.union(LAN["HOST_EXTENSIONS"])))
    for count, keys in SNAPSHOTS.items():
        n = int(r[count])
        check(n <= 2048 and all(bool(r[k]) == bool(n) for k in keys))
        if n:
            values = [float(r[k]) for k in keys]
            check(values == sorted(values))
            if count == "presentIntervalSamples":
                check(0 < values[0] and values[-1] <= 500)
    check(int(r["ageSamples"]) <= frames and int(r["presentIntervalSamples"]) <= max(0, frames-1))
    check(not int(r["ageSamples"]) or (r["clockBoundMs"] and float(r["presentFps"]) > 0))
    check(bool(r["rtt"]) == bool(int(r["rttSamples"])))
    check(not r["rtt"] or float(r["rtt"]) <= float(r["rttMaxMs"]))
    check(int(r["inputSamples"]) <= int(r["inputMatched10s"]))
    return frames


def backfill(old, base, fixed, successor):
    # history.mjs can replace only the previous *empty* host slot. All local
    # values, including viewer-measured time and control RTT, must stay exact.
    host = HOST_FIELDS.union(LAN["HOST_EXTENSIONS"])
    check(not any(old.get(k) for k in host))
    check(all(old[k] == fixed[k] for k in old if k not in host))
    check(fixed["hostLateMs"] and int(base["hostSampleId"])+1 == int(fixed["hostSampleId"])
          == int(successor["hostSampleId"])-1)
    check(int(base["hostSampleAgeMs"]) <= 500 and int(successor["hostSampleAgeMs"]) <= 500)
    check(all(750 <= float(row[k]) <= 1250 for row in (base, fixed, successor)
              for k in ("intervalMs", "hostIntervalMs")))
    # Renderer elapsed time and both ages are independently rounded to ms.
    gap = int(successor["elapsedMs"])-int(fixed["elapsedMs"])
    check(abs(gap-int(fixed["hostLateMs"])-int(fixed["hostSampleAgeMs"])) <= 2)


def append_export(timeline, end, rows):
    size = min(CAP, end)
    first = end - size
    overlap = len(timeline) - first
    # Every export after the first must overlap its predecessor. Compare the
    # entire suffix at its expected ordinal before adding newly seen rows.
    check(len(rows) == size and 0 <= overlap < size and (overlap or not timeline))
    amended = 0
    for j in range(overlap):
        i = first + j
        if timeline[i] != rows[j]:
            check(i == len(timeline)-1 and j > 0)
            backfill(timeline[i], rows[j-1], rows[j], rows[j+1])
            timeline[i] = rows[j]
            amended += 1
    timeline.extend(rows[overlap:])
    check(len(timeline) == end)
    return dict(ordinal=end, firstOrdinal=first+1, lastOrdinal=end, rows=size,
                expectedChunks=(size+31)//32, overlapRows=overlap,
                tailBackfills=amended, evictedRows=first)


def reconcile(root, extended=False):
    reports = EXTENDED_REPORTS if extended else REPORTS
    timeline, exports = [], []
    for end in reports:
        size = min(CAP, end)
        # The first snapshot selects the schema. Switching versions mid-run
        # would invalidate exact overlap comparisons and tail corrections.
        raw = table(root / f"s{end:04d}.csv", tuple(timeline[0]) if timeline else COLUMNS,
                    size, alternatives=() if timeline else LAN["VIEWER_SCHEMAS"][1:])
        rows = list(LAN["checked_rows"](raw, replay=True))
        exports.append(append_export(timeline, end, rows))
    check(len(timeline) == reports[-1] and exports[-1]["firstOrdinal"] == reports[-1]-CAP+1)
    frames = 0
    for row in timeline:
        frames = validate(row, frames)
    return timeline, exports


def summary(values):
    if not values:
        return 0, "", ""
    return len(values), round(median(values), 6), round(max(values), 6)


def bucket(i, timeline, mem):
    start = WARMUP + i*SPAN
    rows = timeline[start:start+SPAN]
    check(len(rows) == SPAN)
    durations = [Decimal(r["intervalMs"]) for r in rows]
    ms = sum(durations)
    increments = [int(r["frames"])-int(prev["frames"]) for r, prev in zip(rows, timeline[start-1:])]
    rates = [n*1000/float(dt) for n, dt in zip(increments, durations)]
    slow = []
    streak = longest = Decimal(0)
    for n, dt in zip(increments, durations):
        if n*100000 < 95*FPS*dt:
            slow.append(dt)
            streak += dt
            longest = max(longest, streak)
        else:
            streak = Decimal(0)
    drops = [int(r["dropped"]) for r in rows]
    result = dict(bucket=i+1, firstOrdinal=start+1, lastOrdinal=start+SPAN, reports=SPAN,
                  durationMs=round(float(ms), 6), frames=sum(increments),
                  presentFps=round(sum(increments)*1000/float(ms), 6),
                  intervalFpsMin=round(min(rates), 6), lowestFpsOrdinal=start+1+rates.index(min(rates)),
                  intervalFpsP05=round(quantiles(rates, n=20, method="inclusive")[0], 6),
                  intervalFpsStdDev=round(pstdev(rates), 6), below95Reports=len(slow),
                  below95TimeMs=round(float(sum(slow)), 6),
                  below95TimePct=round(float(100*sum(slow)/ms), 6), viewerDropped=sum(drops),
                  longestBelow95Ms=round(float(longest), 6),
                  intervalsWithDrops=sum(x > 0 for x in drops), maxDropsInInterval=max(drops),
                  maxDropsOrdinal=start+1+drops.index(max(drops)) if any(drops) else "",
                  hostRows=sum(bool(r["hostSampleId"]) for r in rows),
                  lateHostRows=sum(bool(r["hostLateMs"]) for r in rows))
    # Do not turn an absent host stream into zero drops.
    for k in ("captureDropped", "captureCoalesced"):
        observed = [int(r[k]) for r in rows if r[k]]
        result[k] = sum(observed) if observed else ""
    for k in ("captureQueueMs", "encodeMs", "transitP95Ms", "mediaAckP95Ms", "decodeMs", "presentWaitMs"):
        observed = [float(r[k]) for r in rows if r[k]]
        result[k+"Count"], result[k+"Median"], result[k+"Max"] = summary(observed)
    # Timings use the native sample clock, not renderer/IPC arrival time.
    elapsed = Decimal(0)
    sampled = []
    for ordinal, (row, dt) in enumerate(zip(rows, durations), 1):
        elapsed += dt
        if ordinal % 11 == 0 and elapsed >= 10000:
            sampled.append(row)
            elapsed = Decimal(0)
    result.update(candidateWindows=SPAN//11, sampledWindows=len(sampled))
    for field in ("frameAgeP95Ms", "visibleAgeP95Ms", "inputFrameP95Ms", "rttP95Ms",
                  "presentIntervalP95Ms", "presentIntervalMaxMs"):
        values = [float(r[field]) for r in sampled if r[field]]
        result[field+"Count"], result[field+"Median"], result[field+"Max"] = summary(values)
    # Durations are the valid closed intervals, not the whole nominal window.
    visible = [r for r in sampled if r["visibleAgeDurationMs"]]
    covered = sum(float(r["visibleAgeDurationMs"]) for r in visible)
    result["visibleAgeMeasuredMs"] = round(covered, 6)
    for key in ("visibleAgeOver50Pct", "visibleAgeOver100Pct"):
        result[key] = round(sum(float(r[key])*float(r["visibleAgeDurationMs"]) for r in visible)
                            / covered, 6) if covered else ""
    probes = mem[start//10:(start+SPAN)//10]
    check(len(probes) == SPAN//10)
    for key in MEMORY:
        vals = [r[key] for r in probes if key in r]
        result[key+"Count"], result[key+"Median"], result[key+"Max"] = summary(vals)
    return result


def csv_bytes(rows):
    buffer = io.StringIO(newline="")
    writer = csv.DictWriter(buffer, fieldnames=list(rows[0]), lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buffer.getvalue().encode("ascii")


def gather(root, out, verify=False, extended=False):
    check(root.is_dir() and not root.is_symlink() and not out.is_symlink())
    check(out.resolve() != root.resolve())
    rows, exports = reconcile(root, extended)
    mem = memory(root / "memory.csv", len(rows))
    count, remainder = divmod(len(rows)-WARMUP, SPAN)
    check(not remainder)
    tables = {"exports.csv": exports, "buckets.csv": [bucket(i, rows, mem) for i in range(count)]}
    if verify:
        check(out.is_dir() and {f.name for f in out.iterdir()} == set(tables))
    else:
        out.mkdir(mode=0o700)
    for name, records in tables.items():
        target, data = out / name, csv_bytes(records)
        if verify:
            check(read(target, len(data)) == data)
        else:
            with target.open("xb") as fp:
                fp.write(data)
    return len(exports), len(rows), count


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("root", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--extended", action="store_true", help="Require 21 exports through report 5440")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        snapshots, reports, segments = gather(args.root, args.out, args.check, args.extended)
    except (OSError, ValueError, ArithmeticError, csv.Error, RecursionError):
        parser.exit(1, "Invalid synthetic long-session data, memory series, or output directory.\n")
    print(f"Verified {snapshots} snapshots, {reports} reports and {segments} steady segments")
