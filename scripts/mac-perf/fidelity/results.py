"""Validate held-out replay measurements against the original admission traces."""
import argparse
import csv
from io import StringIO
import math
from pathlib import Path
import re
from runpy import run_path
from statistics import median

POOL = run_path(str(Path(__file__).resolve().parents[1] / "pool" / "results.py"))
HEADER = "pattern,id,phase,originalBytes,originalKey,replayBytes,replayKey,ySquared,uvSquared,edges,edgeAbs"
PATTERNS = ("motion", "text")
PIXELS = 3840 * 2160
MAX_BYTES = 8 * 1024 * 1024 + 3 * 4096
NAME = re.compile(r"[0-9]{2}-[A-Z]")
REPORT = re.compile(r"FIDELITY pattern=(motion|text) accepted=([1-9][0-9]{0,3}) scored=([1-9][0-9]{0,2}) "
                    r"yPsnr=([0-9]{1,3}\.[0-9]{6}) uvPsnr=([0-9]{1,3}\.[0-9]{6}) edgeMAE=([0-9]{1,3}\.[0-9]{6})\n")
UINT = re.compile(r"0|[1-9][0-9]{0,11}")


def require(condition):
    if not condition:
        raise ValueError("Invalid quality replay evidence")


def read(path, limit):
    require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= limit)
    data = path.read_bytes()
    require(data.endswith(b"\n") and b"\r" not in data and len(data) <= limit)
    return data.decode("ascii")


def plan(source):
    """Only accept complete input schedules that can be reproduced without faking hardware drops."""
    lines = source.split("\n")
    require(len(lines) == POOL["TICKS"] + 2 and not lines[-1] and lines[0] == POOL["FIELDS"])
    rows = [POOL["read_row"](line, i) for i, line in enumerate(lines[1:-1])]
    accepted = [(i + 1, r) for i, r in enumerate(rows) if r["submit"] is not None]
    require(accepted and accepted[0][1]["key"] == 1 and all(r["drop"] is None for r in rows))
    require(all(a[1]["submit"] <= b[1]["submit"] for a, b in zip(accepted, accepted[1:])))
    cohort = [(i, r) for i, r in accepted if POOL["WARMUP"] <= r["due"] < POOL["END"]]
    require(cohort)
    return len(accepted), cohort


def psnr(count, squared):
    require(0 < squared <= count * 255 * 255)
    return 10 * math.log10(255. * 255. * count / squared)


def analyze(name, pattern, accepted, cohort, raw, report, edges_by_phase):
    require(NAME.fullmatch(name) and pattern in PATTERNS)
    lines = raw.split("\n")
    require(len(lines) == len(cohort) + 2 and lines[0] == HEADER and not lines[-1])
    check = REPORT.fullmatch(report)
    require(check and check[1] == pattern and int(check[2]) == accepted and int(check[3]) == len(cohort))
    phases = [0] * 12
    y = uv = edges = abs_error = encoded = original = identical = keys = 0
    edge_errors = []
    for (frame, observed), line in zip(cohort, lines[1:-1]):
        fields = line.split(",")
        require(len(fields) == 11 and fields[0] == pattern and all(UINT.fullmatch(x) for x in fields[1:]))
        index, phase, source_bytes, source_key, size, key, y2, uv2, count, loss = map(int, fields[1:])
        require(index == frame and phase == (frame - 1) % 12)
        require(source_bytes == observed["size"] and source_key == observed["key"])
        require(0 < size <= MAX_BYTES and source_key <= key <= 1)
        require(y2 <= PIXELS * 65025 and uv2 <= (PIXELS // 2) * 65025)
        require(0 < count <= PIXELS and loss <= count * 255 and loss * loss <= count * y2)
        require(edges_by_phase.setdefault((pattern, phase), count) == count)
        y += y2
        uv += uv2
        edges += count
        abs_error += loss
        edge_errors.append(loss / count)
        phases[phase] += 1
        encoded += size
        original += source_bytes
        identical += (source_bytes == size)
        keys += key
    total = len(cohort)
    samples = total * PIXELS
    luma, chroma, mae = psnr(samples, y), psnr(samples // 2, uv), abs_error / edges
    for expected, actual in zip((luma, chroma, mae), check.groups()[3:]):
        require(abs(float(actual) - expected) <= 0.000000501)
    # The text replay has a different source. Its byte counts cannot be tested
    # for correspondence against the admission run's textured source.
    return dict(name=name, arm=name[-1], pattern=pattern, accepted=accepted, scored=total,
                phaseMin=min(phases), phaseMax=max(phases), keys=keys, encodedBytes=encoded,
                nominalMbps=round(encoded * 8 / 6e6, 6),
                originalBytes=original if pattern == "motion" else "",
                byteDeltaPct=round(100 * (encoded - original) / original, 6) if pattern == "motion" else "",
                sameSizePct=round(100 * identical / total, 6) if pattern == "motion" else "",
                yPsnr=round(luma, 6), uvPsnr=round(chroma, 6), edgeMAE=round(mae, 6),
                edgeMAEP95=round(sorted(edge_errors)[math.ceil(.95 * total) - 1], 6))


def table(rows):
    out = StringIO()
    writer = csv.DictWriter(out, list(rows[0]), lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return out.getvalue().encode("ascii")


def tables(traces, raw, names, patterns=PATTERNS):
    require(0 < len(names) <= 99 and all(NAME.fullmatch(n) and int(n[:2]) > 0 for n in names))
    require(len({x[:2] for x in names}) == len(names))
    require(tuple(patterns) in (PATTERNS, ("motion",), ("text",)))
    require(all(p.is_dir() and not p.is_symlink() for p in (traces, raw)))
    expected = {f"{n}-{p}.{ext}" for n in names for p in patterns for ext in ("csv", "txt")}
    require({p.name for p in raw.iterdir()} == expected)
    results = []
    counts = {}
    for name in names:
        accepted, cohort = plan(read(traces / (name + ".csv"), POOL["MAX_FILE"]))
        for pattern in patterns:
            prefix = raw / f"{name}-{pattern}"
            results.append(analyze(name, pattern, accepted, cohort, read(prefix.with_suffix(".csv"), 128 * 1024),
                                   read(prefix.with_suffix(".txt"), 256), counts))
    summary = []
    for p in patterns:
        for arm in sorted({x["arm"] for x in results}):
            group = [x for x in results if x["arm"] == arm and x["pattern"] == p]
            row = dict(arm=arm, pattern=p, trials=len(group), scored=sum(x["scored"] for x in group))
            for k in ("nominalMbps", "byteDeltaPct", "sameSizePct", "yPsnr", "uvPsnr", "edgeMAE", "edgeMAEP95"):
                row[k] = round(median(x[k] for x in group), 6) if group[0][k] != "" else ""
            summary.append(row)
    return {"trials.csv": table(results), "summary.csv": table(summary)}


def verify(traces, raw, output, names, patterns=PATTERNS, check_only=False):
    data = tables(traces, raw, names, patterns)
    if check_only:
        require(output.is_dir() and not output.is_symlink())
        for name, contents in data.items():
            require(read(output / name, 128 * 1024).encode("ascii") == contents)
    else:
        output.mkdir(mode=0o700)
        for name, contents in data.items():
            with (output / name).open("xb") as dst:
                dst.write(contents)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("traces", type=Path)
    parser.add_argument("raw", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("names", nargs="+")
    parser.add_argument("--pattern", choices=("both", *PATTERNS), default="both")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        conditions = PATTERNS if args.pattern == "both" else (args.pattern,)
        verify(args.traces, args.raw, args.output, args.names, conditions, args.check)
        print("Verified", len(args.names) * len(conditions), "offline quality replays.")
    except (OSError, ValueError, csv.Error, OverflowError):
        parser.exit(1, "Inconsistent schedule, measurements or summaries.\n")
