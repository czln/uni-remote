"""Offline cross-check of 32 fixed LAN trials and their 640 steady intervals.

python3 -B intervals.py ROOT PAIR_TRIALS.csv NEW_DIRECTORY [--check]

Viewer timing uses intervalMs for rate and duration. Echoes are sorted into
the approximate (previous elapsedMs - 80, elapsedMs - 80] arrival windows.
normal has replies all <=20 ms, slow has at least one >20 ms, missing has
none. No reply gives no estimate of latency or loss. Pooled rates use frame
increments and unrounded native durations. below95 is strict, before rounding.

rttMs is the latest valid video ping at the report, not an interval median.
clockValid describes the clock at the report only. transitP95Ms is measured
within an interval from eligible frames, which may predate clock expiry.
Host counters can have different sample times. No rolling P95 is pooled.
Grouped transitP95MedianMs is the median of available interval P95 values,
not a pooled frame distribution. The echo classes show coincidence only.
"""
import argparse
import csv
from decimal import Decimal
import io
from pathlib import Path
from runpy import run_path
from statistics import median

pair = run_path(str(Path(__file__).with_name("results.py")))
echo, read, check = (pair[key] for key in ("echo", "read", "check"))
PLAN = (
    ("prod4", "4k60", "window", "ABBABAAB"),
    ("prod16", "1600p120", "window", "ABBABAAB"),
    ("sim19", "1980p120", "synthetic", "BAABABBA"),
    ("sim4", "4k120", "synthetic", "ABBABAAB"),
)
CLASSES = ("normal", "slow", "missing")


def table(rows):
    data = io.StringIO(newline="")
    writer = csv.DictWriter(data, fieldnames=list(rows[0]), lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return data.getvalue()


def intervals(tag, expected, info, samples, echoes):
    """Read each input once. The trial and interval summaries share these bytes."""
    summary = pair["summarize"](tag, info, samples, echoes)
    check((summary["profile"], summary["source"], summary["group"]) == expected)
    check(summary["samples"] == 22 and summary["steadyRows"] == 20)
    check(summary["viewerResponsive"] == summary["senderResponsive"] == 1)
    frames = list(pair["lan"]["checked_rows"](samples))
    windows = echo["windows"](frames, echo["observations"](echoes))
    profile, source, group = expected
    target = summary["targetFps"]
    rows = []
    for ordinal, (prev, row, window) in enumerate(zip(frames[1:-1], frames[2:], windows, strict=True), 3):
        delta = int(row["frames"]) - int(prev["frames"])
        ms = Decimal(row["intervalMs"])
        rate = delta * 1000 / ms
        slow = window["echoOver20Ms"]
        kind = "missing" if not window["echoSamples"] else "slow" if slow else "normal"
        rows.append(dict(tag=tag, profile=profile, source=source, group=group, targetFps=target,
                         ordinal=ordinal, startMs=window["startMs"], endMs=window["endMs"],
                         intervalMs=ms, frames=delta, presentFps=round(float(rate), 6),
                         below95=int(rate < target * Decimal("0.95")), echoClass=kind,
                         echoSamples=window["echoSamples"], echoOver20Ms=slow, echoMaxMs=window["echoMaxMs"],
                         rttMs=row["rtt"], clockBoundMs=row["clockBoundMs"], clockValid=int(bool(row["clockBoundMs"])),
                         transitMs=row["transitMs"], transitP95Ms=row["transitP95Ms"],
                         transitValid=int(bool(row["transitP95Ms"])), receiveFps=row["receiveFps"],
                         decodeFps=row["fps"], viewerDropped=int(row["dropped"]), mbps=row["mbps"],
                         hostSampleId=row["hostSampleId"], hostIntervalMs=row["hostIntervalMs"],
                         hostSampleAgeMs=row["hostSampleAgeMs"], hostLateMs=row["hostLateMs"],
                         captureFps=row["captureFps"], encodeFps=row["encodeFps"], sendFps=row["sendFps"]))
    check(len(rows) == 20 and sum(r["frames"] for r in rows) == summary["frames"])
    check(sum(r["viewerDropped"] for r in rows) == summary["viewerDropped"])
    check(sum(r["echoSamples"] for r in rows) == summary["echoSamples"])
    check(sum(r["echoOver20Ms"] or 0 for r in rows) == (summary["echoOver20Ms"] or 0))
    return summary, rows


def grouped(rows):
    output = []
    for _, profile, source, _ in PLAN:
        for group in ("A", "B"):
            arm = [r for r in rows if (r["profile"], r["source"], r["group"]) == (profile, source, group)]
            check(len(arm) == 80 and len({r["targetFps"] for r in arm}) == 1)
            for kind in CLASSES:
                subset = [r for r in arm if r["echoClass"] == kind]
                replies = sum(r["echoSamples"] for r in subset)
                slow = sum(r["echoOver20Ms"] for r in subset) if replies else ""
                duration = sum(r["intervalMs"] for r in subset)
                frames = sum(r["frames"] for r in subset)
                low = sum(r["intervalMs"] for r in subset if r["below95"])
                transit = [float(r["transitP95Ms"]) for r in subset if r["transitValid"]]
                output.append(dict(profile=profile, source=source, group=group, targetFps=arm[0]["targetFps"],
                                   echoClass=kind, intervals=len(subset), trials=len({r["tag"] for r in subset}),
                                   durationMs=duration, frames=frames, echoSamples=replies, echoOver20Ms=slow,
                                   presentFps=round(float(frames*1000/duration), 6) if duration else "",
                                   below95TimeMs=low, below95TimePct=round(float(100*low/duration), 6) if duration else "",
                                   viewerDropped=sum(r["viewerDropped"] for r in subset),
                                   clockValidRows=sum(r["clockValid"] for r in subset),
                                   transitP95Rows=len(transit), transitP95MedianMs=median(transit) if transit else ""))
    check(sum(r["intervals"] for r in output) == len(rows))
    return output


def gather(root, trial_file, out, verify=False):
    check(root.is_dir() and not root.is_symlink())
    reference = read(trial_file, 131072)
    summaries, rows = [], []
    # Only the published predeclared labels can select folders. Never use a
    # path or an unvalidated tag from the supplied CSV to locate input files.
    for prefix, profile, source, order in PLAN:
        for pos, group in enumerate(order, 1):
            tag = f"{prefix}{pos:02d}"
            folder = root / tag
            check(folder.is_dir() and not folder.is_symlink() and not out.resolve().is_relative_to(folder.resolve()))
            check({f.name for f in folder.iterdir()} == {"info.json", "samples.csv", "echo.csv"})
            trial, steady = intervals(tag, (profile, source, group), read(folder/"info.json", 2048),
                                      read(folder/"samples.csv", 256*1024), read(folder/"echo.csv", 32768))
            summaries.append(trial)
            rows.extend(steady)
    check(reference == table(summaries) and len(rows) == 640)
    payload = {"intervals.csv": table(rows), "grouped.csv": table(grouped(rows))}
    if verify:
        check(out.is_dir() and not out.is_symlink())
        for name, text in payload.items():
            check(read(out/name, len(text)) == text)
    else:
        out.mkdir(mode=0o700)
        for name, text in payload.items():
            with (out/name).open("xb") as fp:
                fp.write(text.encode("ascii"))


if __name__ == "__main__":
    class Parser(argparse.ArgumentParser):
        def error(self, message):
            self.exit(2, "Expected ROOT PAIR_TRIALS.csv OUTPUT_DIR [--check].\n")

    parser = Parser(prog="intervals.py", description=__doc__, allow_abbrev=False)
    parser.add_argument("root", type=Path)
    parser.add_argument("trial_file", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        gather(args.root, args.trial_file, args.out, args.check)
    except (ValueError, OSError, csv.Error, OverflowError, RecursionError, RuntimeError):
        parser.exit(1, "Invalid paired measurements, trial list or output.\n")
    print("Verified 32 LAN trials, 640 steady intervals and 24 group rows")
