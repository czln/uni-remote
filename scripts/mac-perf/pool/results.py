"""Verify and summarize relative timings from the isolated NV12 pool trial."""
import argparse
import csv
import io
import math
from pathlib import Path
import re
from statistics import median
import sys

FIELDS = "id,dueUs,attemptUs,submitUs,encodedUs,readyUs,dropUs,bytes,key"
FPS, WARMUP, END, TICKS = 120, 2_000_000, 8_000_000, 1020
SECONDS = (END - WARMUP) // 1_000_000
NAME = re.compile(r"([0-9]{1,4})-(baseline|iosurface|vt)-([23])")
MAX_FILE = 192 * 1024


def due(i):
    return i * 1_000_000 // FPS


def read_row(line, index):
    cells = line.split(",")
    if len(cells) != 9 or any(v and not re.fullmatch(r"0|[1-9][0-9]{0,7}", v) for v in cells):
        raise ValueError("Unexpected timing column or non-integer")
    n, scheduled, attempt, submit, encoded, ready, dropped, size, key = [
        int(v) if v else None for v in cells]
    if (n != index + 1 or scheduled != due(index) or key not in (0, 1) or
            size is None or size > 8 * 1024 * 1024 + 3 * 4096 or
            any(t is not None and t > 28_000_000 for t in (submit, encoded, ready, dropped))):
        raise ValueError("Invalid schedule, size or bound")
    if attempt is not None and not scheduled <= attempt < due(index + 1):
        raise ValueError("Attempt outside its slot")
    if submit is None:
        if any(t is not None for t in (encoded, ready, dropped)) or size or key:
            raise ValueError("Output before submission")
    elif attempt is None or submit < attempt:
        raise ValueError("Invalid admission time")
    elif dropped is not None:
        if dropped < submit or encoded is not None or ready is not None or size or key:
            raise ValueError("Dropped frame metadata mismatch")
    elif not size or encoded is None or ready is None or not submit <= encoded <= ready:
        raise ValueError("Missing or unordered completion")
    return dict(due=scheduled, attempt=attempt, submit=submit, encoded=encoded,
                ready=ready, drop=dropped, size=size, key=key)


def totals(rows):
    return dict(accepted=sum(r["submit"] is not None for r in rows),
                ready=sum(r["ready"] is not None for r in rows),
                dropped=sum(r["drop"] is not None for r in rows),
                late=sum(r["attempt"] is None for r in rows),
                rejected=sum(r["attempt"] is not None and r["submit"] is None for r in rows))


def analyze(name, trace, report):
    match = NAME.fullmatch(name)
    if not match or not int(match[1]) or (match[2] == "baseline" and match[3] != "2"):
        raise ValueError("Trial name must be NN-(baseline|iosurface|vt)-(2|3)")
    index, pool, slots = int(match[1]), match[2], int(match[3])
    lines = trace.splitlines()
    if len(lines) != TICKS + 1 or lines[0] != FIELDS or len(trace) > MAX_FILE:
        raise ValueError("Wrong header or length")
    rows = [read_row(line, i) for i, line in enumerate(lines[1:])]
    all_counts = totals(rows)
    completed = [r for r in rows if r["ready"] is not None and WARMUP <= r["ready"] < END]
    expected = (f"POOL source={pool} slots={slots} codec=hevc width=3840 height=2160 fps=120 kbps=100000 "
                "images=12 ticks=1020 warmupUs=2000000 stopUs=8000000 " +
                " ".join(f"{k}={v}" for k, v in all_counts.items()) +
                f" steadyReady={len(completed)}")
    if report.splitlines() != [expected] or not completed:
        raise ValueError("Missing or inconsistent completion record")
    # Throughput bins are determined by callback completion, whereas the
    # latency cohort includes every scheduled steady-frame ID, even if its
    # callback only arrived after the end of the measurement window.
    cohort = [r for r in rows if WARMUP <= r["due"] < END]
    good = [r for r in cohort if r["ready"] is not None]
    if not good:
        raise ValueError("No completed inputs in steady cohort")
    result = dict(trial=index, source=pool, slots=slots, steadyReady=len(completed),
                  fps=round(len(completed) / SECONDS, 4),
                  mbps=round(sum(r["size"] for r in completed) * 8 / 1e6 / SECONDS, 4),
                  inputs=len(cohort), **totals(cohort))
    for key, first, last in [("wake", "due", "attempt"), ("admission", "attempt", "submit"),
                             ("vt", "submit", "encoded"), ("callback", "encoded", "ready"),
                             ("scheduled", "due", "ready")]:
        values = sorted(r[last] - r[first] for r in good)
        result[key + "P50Ms"] = median(values) / 1000
        result[key + "P95Ms"] = values[math.ceil(.95 * len(values)) - 1] / 1000
    return result


def read(path, limit):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        raise ValueError("Missing, linked or oversized record")
    return path.read_text(encoding="ascii")


def summarize(folder):
    csv_names = {p.stem for p in folder.glob("[0-9]*.csv")}
    reports = {p.stem for p in folder.glob("[0-9]*.txt")}
    if not csv_names or csv_names != reports or len(csv_names) > 256:
        raise ValueError("Missing CSV or completion record")
    rows = [analyze(name, read(folder / (name + ".csv"), MAX_FILE),
                    read(folder / (name + ".txt"), 512)) for name in sorted(csv_names)]
    if len(set(row["trial"] for row in rows)) != len(rows):
        raise ValueError("Duplicate trial number")
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=rows[0].keys(), lineterminator="\n")
    writer.writeheader()
    writer.writerows(sorted(rows, key=lambda row: row["trial"]))
    return output.getvalue()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--check", action="store_true",
                        help="Compare with summary.csv instead of writing to stdout")
    args = parser.parse_args()
    data = summarize(args.directory)
    if args.check:
        if data != read(args.directory / "summary.csv", MAX_FILE):
            raise ValueError("Mismatched pool summary")
        print(f"Verified {len(data.splitlines()) - 1} pool trials")
    else:
        sys.stdout.write(data)
