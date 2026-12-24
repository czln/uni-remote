"""HEVC 120 FPS synthetic near-4K sweep. No desktop or network input.

The first deadline is 2 us in exported data. Zero remains the absent-time
sentinel used in run.py. "submit_us" precedes encoder admission, not the
actual VT call. --check recomputes timings and checks PSNR syntax and range
only. The temporary bitstream is deleted and PSNR cannot be regenerated.
"""
import argparse
import csv
import io
import math
import os
from pathlib import Path
import re
import runpy
import signal
import subprocess
import sys
import tempfile

implementation = runpy.run_path(str(Path(__file__).with_name("run.py")))
summarize, quality = implementation["summarize"], implementation["quality"]
SHAPES = ((3456, 1944), (3520, 1980), (3584, 2016))
FPS, KBPS, SECONDS = 120, 100000, 8
OFFSET, MAX_TRACE = 2, 128 * 1024
FIELDS = "id,due_us,submit_us,accepted,ready_us,bytes,key"


def schedule():
    # Each resolution sees ABBA BAAB. Every implementation gets two
    # ascending and two descending sweeps of exactly the same three sizes.
    for turn, arm in enumerate("ABBABAAB", 1):
        mode = "uni" if arm == "A" else "sunshine"
        for w, h in (SHAPES if turn % 2 else SHAPES[::-1]):
            yield turn, mode, w, h


def file_name(turn, mode, width, height):
    return f"{turn:02d}-{mode}-{width}x{height}.csv"


def relative_trace(text, *, exported=False):
    if len(text) > MAX_TRACE:
        raise ValueError("Oversized encoder trace")
    lines = text.splitlines()
    if len(lines) != FPS * SECONDS + 1 or lines[0] != FIELDS:
        raise ValueError("Missing or malformed timing series")
    out = [FIELDS]
    origin, last_submit, count = 0, 0, 0
    for index, line in enumerate(lines[1:]):
        cells = line.split(",")
        if len(cells) != 7 or not all(re.fullmatch(r"0|[1-9][0-9]{0,19}", c) for c in cells):
            raise ValueError("Expected unsigned integers")
        seq, due, submit, accepted, ready, size, key = map(int, cells)
        if index == 0:
            origin = due
            if origin < OFFSET or (exported and origin != OFFSET):
                raise ValueError("Bad origin")
        if (seq != index + 1 or due != origin + index * 1_000_000 // FPS or
                max(due, submit, ready) >= 2 ** 64 or accepted > 1 or key > 1 or
                size > 9 * 1024 * 1024 or max(submit, ready) > origin + 40_000_000):
            raise ValueError("Wrong sequence, time range or frame fields")
        if submit:
            # The conversion to an integer mach tick can round down by
            # a fractional microsecond on some systems.
            if submit + 1 < due or submit < last_submit:
                raise ValueError("Invalid submission clock")
            last_submit = submit
        if ((accepted and not submit) or (ready and (not accepted or ready < submit)) or
                bool(ready) != bool(size) or (not ready and key)):
            raise ValueError("Inconsistent callback or size")
        if ready and index >= FPS:
            count += 1
        base = origin - OFFSET
        out.append(f"{seq},{due-base},{submit-base if submit else 0},{accepted},"
                   f"{ready-base if ready else 0},{size},{key}")
    if not count:
        raise ValueError("Empty steady interval")
    return "\n".join(out) + "\n"


def read_text(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_TRACE:
        raise ValueError("Missing, linked or oversized file")
    return path.read_text(encoding="ascii")


def make_summary(condition, path, score):
    turn, mode, w, h = condition
    if (not re.fullmatch(r"[1-9][0-9]{0,2}(?:\.[0-9]{1,3})?|0\.[0-9]{1,3}", str(score)) or
            not 0 < float(score) <= 100):
        raise ValueError("Invalid luma PSNR")
    data = summarize(path, FPS, SECONDS)
    if (not data["frames"] or not data["fps"] or
            not all(v is None or (math.isfinite(v) and v >= 0) for v in data.values())):
        raise ValueError("Invalid timing aggregate")
    return dict(turn=turn, mode=mode, width=w, height=h, target=FPS, kbps=KBPS,
                codec="hevc", seconds=SECONDS, **data, psnr_db=float(score))


def measure(program, out, condition):
    turn, mode, w, h = condition
    path = out / file_name(*condition)
    params = ["hevc", *map(str, (w, h, FPS, KBPS, SECONDS))]
    # Neither unmodified monotonic stamps nor the encoder's messages go
    # into the output directory. Only the checked relative CSV is written.
    with tempfile.TemporaryDirectory(prefix=".synthetic-", dir=out) as tmp:
        stream = Path(tmp) / "trial.hevc"
        result = subprocess.run([program, mode, *params, stream], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=40)
        if stream.is_symlink() or not stream.is_file() or not 0 < stream.stat().st_size <= 384 * 1024 * 1024:
            raise ValueError("Missing or oversized temporary stream")
        trace = relative_trace(result.stdout.decode("ascii"))
        with path.open("x", encoding="ascii") as f:
            f.write(trace)
        # run.py checks ffmpeg's status and frame count, imposes a 100 s
        # decode timeout, and waits up to another 10 s for source regeneration.
        score = quality(program, params, path, stream)
    return make_summary(condition, path, score)


def serialize(rows):
    out = io.StringIO()
    writer = csv.DictWriter(out, fieldnames=rows[0].keys(), lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return out.getvalue()


def verify(out):
    expected = list(schedule())
    if out.is_symlink() or not out.is_dir() or (
            {f.name for f in out.iterdir()} != {"summary.csv", *(file_name(*c) for c in expected)}):
        raise ValueError("Unexpected or incomplete set of trial files")
    report = read_text(out / "summary.csv")
    recorded = list(csv.DictReader(io.StringIO(report)))
    if len(recorded) != len(expected):
        raise ValueError("Unexpected summary length")
    rebuilt = []
    for condition, record in zip(expected, recorded):
        path = out / file_name(*condition)
        raw = read_text(path)
        if raw != relative_trace(raw, exported=True):
            raise ValueError("Trace was not normalized")
        rebuilt.append(make_summary(condition, path, record.get("psnr_db")))
    if report != serialize(rebuilt):
        raise ValueError("Summary mismatch")
    print("Verified 24 relative traces and timings. PSNR range only; no video retained.")


def run(program, out):
    program = program.absolute()
    if program.is_symlink() or not program.is_file() or not os.access(program, os.X_OK):
        raise ValueError("Expected a local executable")
    out.mkdir(mode=0o700, parents=True, exist_ok=False)
    # Keep the encoder and regenerated luma on the same input. Suppress
    # inherited tuning overrides and FFmpeg's optional disk report.
    for k in tuple(os.environ):
        if k.startswith("UR_TEST_") or k == "FFREPORT":
            del os.environ[k]
    os.environ["UR_MOTION"] = "1"
    with (out / "summary.csv").open("x", encoding="ascii", newline="") as summary:
        writer = None
        for condition in schedule():
            print("Trial", file_name(*condition), flush=True)
            row = measure(program, out, condition)
            if writer is None:
                writer = csv.DictWriter(summary, fieldnames=row.keys(), lineterminator="\n")
                writer.writeheader()
            writer.writerow(row)
            summary.flush()
            print(row["fps"], row["p50_ms"], row["p95_ms"], row["mbps"], row["psnr_db"], flush=True)
    verify(out)


def stop(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    p.add_argument("--check", action="store_true")
    p.add_argument("program", type=Path, nargs="?")
    p.add_argument("out", type=Path)
    a = p.parse_args()
    if (a.program is None) != a.check:
        p.error("use PROGRAM NEW_DIRECTORY or --check DIRECTORY")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)
    try:
        verify(a.out) if a.check else run(a.program, a.out)
    except (ArithmeticError, OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        # Suppress external tool stderr, local paths and absolute timestamps.
        print("Near-4K trial failed:", type(exc).__name__, file=sys.stderr)
        sys.exit(1)
