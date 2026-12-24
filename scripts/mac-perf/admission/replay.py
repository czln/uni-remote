"""Replay M4 observations against the real C++ trigger without re-encoding.

Supply the compiled admission-trace command and a validated SELECT series.
The counter is the number of delivered inputs, not nominal absent source IDs.
The busy flag is inferred from completed copies. It cannot reconstruct network
credit, dropped reference frames or the callback's return time. This is a
detector check on recorded decisions, never a simulated performance score.
"""
import argparse
import csv
import io
import re
import subprocess
from pathlib import Path
from runpy import run_path


def check(condition):
    if not condition:
        raise ValueError("Invalid trial or replay")


def inputs(raw):
    submitted = seq = last = 0
    data = []
    for row in csv.DictReader(io.StringIO(raw)):
        check(not row["dropUs"])
        if not row["attemptUs"]:
            continue
        seq += 1
        if not row["submitUs"]:
            continue
        previous = last
        submit, ready = int(row["submitUs"]), int(row["readyUs"])
        last = max(ready, last)
        data.append(f'{seq} {row["attemptUs"]} {submit} {int(previous > submit)}\n')
        submitted += 1
    return "".join(data), submitted


def run(binary, root, output, verify):
    api = run_path(str(Path(__file__).resolve().with_name("results.py")))
    api["analyze"](root, kind="SELECT")
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(["tag", "accepted", "entries", "exits", "firstUs", "enabledAfter"])
    for i, arm in enumerate(api["PLAN"], 1):
        if arm not in ("A", "D"):
            continue
        tag = f"{i:02d}-{arm}"
        seq, submitted = inputs(api["pool"]["read"](root / (tag + ".csv"), api["pool"]["MAX_FILE"]))
        p = subprocess.run([str(binary.resolve(strict=True))], input=seq.encode("ascii"),
                           stdout=subprocess.PIPE, check=True, timeout=8)
        check(re.fullmatch(rb"[0-9]{1,5} [0-9]{1,4} [0-9]{1,4} [0-9]{1,8} [0-9]{1,5}\n", p.stdout))
        count, starts, stops, first, active = map(int, p.stdout.split())
        check(count == submitted and starts - stops in (0, 1) and
              starts <= active <= count and bool(starts) == bool(first))
        writer.writerow([tag, count, starts, stops, first or "", active])
    data = out.getvalue().encode("ascii")
    if verify:
        check(not output.is_symlink() and output.read_bytes() == data)
    else:
        with output.open("xb") as dst:
            dst.write(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("series", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    run(args.binary, args.series, args.output, args.check)
