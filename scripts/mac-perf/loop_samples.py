"""Join optional LAN event-loop probes to untrimmed, anonymous session rows.

Viewer ordinal follows nativeStats delivery. Host reports can be missing or
backfilled: only hostSampleId identifies a match. Neither elapsed clock is
subtracted from the other. Tail counts are relative to the last exported ID.
"""
import argparse
import csv
import json
from pathlib import Path
import re
from runpy import run_path

lan = run_path(str(Path(__file__).with_name("lan-results.py")))
GROUP = re.compile(r"(?:capture[1-9][0-9]{0,15}-window|near[1-9][0-9]{0,15}-(?:motion|text))")
METRICS = ("ordinal", "elapsedMs", "intervalMs", "resolutionMs", "ticks",
           "p50Ms", "p95Ms", "maxMs", "utilization", "cpuMs")
FIELDS = {"role", "profile", "hostSampleId", *METRICS}
ROLES = ("viewer", "host")
SIZES = {**lan["CAPTURE_SIZES"], **lan["NEAR_SIZES"]}


def check(condition):
    if not condition:
        raise ValueError("Invalid or incomplete loop observations")


def number(x, maximum=210000, precision=1000):
    return (type(x) in (int, float) and 0 <= x <= maximum and
            abs(x * precision - round(x * precision)) < 1e-6)


def unique(pairs):
    check(len(pairs) == len(FIELDS) and set(dict(pairs)) == FIELDS)
    return dict(pairs)


def probes(log, profiles):
    series = {(p, r): [] for p in profiles for r in ROLES}
    for line in log.splitlines():
        if "UR_LOOP" not in line:
            continue
        check(line.startswith("UR_LOOP ") and len(line) < 1024)
        r = json.loads(line[8:], object_pairs_hook=unique)
        check(type(r) is dict and r["role"] in ROLES and type(r["profile"]) is str and r["profile"] in profiles)
        seq = series[r["profile"], r["role"]]
        n, sid = r["ordinal"], r["hostSampleId"]
        check(type(n) is int and 1 <= n <= 64)
        check(sid is None or (r["role"] == "host" and type(sid) is int and 1 <= sid <= n))
        start = seq[-1]["elapsedMs"] if seq else 0
        last = seq[-1]["ordinal"] if seq else 0
        end, dt = r["elapsedMs"], r["intervalMs"]
        check(n > last and number(end) and number(dt) and dt > 0 and end > start)
        # Two independently rounded endpoints and one rounded interval.
        check(abs(end - start - dt) <= .002 if n == last + 1 else end - start > dt)
        ticks = r["ticks"]
        check(type(r["resolutionMs"]) is int and r["resolutionMs"] == 1)
        check(type(ticks) is int and 0 <= ticks <= 2 * dt + 16)
        delays = [r[k] for k in ("p50Ms", "p95Ms", "maxMs")]
        check((all(number(d) for d in delays) and 0 < delays[0] <= delays[1] <= delays[2])
              if ticks else delays == [None] * 3)
        check(r["utilization"] is None or number(r["utilization"], 1, 1000000))
        check(r["cpuMs"] is None or number(r["cpuMs"], dt * 256 + 128))
        seq.append(r)
    check(all(series.values()))
    return series


def align(group, profile, raw, series):
    rows = list(lan["checked_rows"](raw))
    check(3 <= len(rows) <= 64 and set(rows[0]) in lan["FULL_EXPORTS"])
    viewer = {r["ordinal"]: r for r in series[profile, "viewer"]}
    host = {}
    host_rows = series[profile, "host"]
    for r in host_rows:
        sid = r["hostSampleId"]
        if sid is not None:
            check(not host or sid > next(reversed(host)))
            host[sid] = r
    result, used = [], set()
    for n, row in enumerate(rows, 1):
        check(row["transport"] == "metal" and (int(row["width"]), int(row["height"])) == SIZES[profile])
        sid = int(row["hostSampleId"]) if row["hostSampleId"] else None
        check(sid is None or sid <= 64)
        if sid:
            used.add(sid)
        item = dict(group=group, profile=profile, ordinal=n, hostSampleId=sid,
                    elapsedMs=int(row["elapsedMs"]), intervalMs=float(row["intervalMs"]),
                    frames=int(row["frames"]), presentFps=float(row["presentFps"]))
        check(0 < item["elapsedMs"] <= 210000 and item["intervalMs"] <= 210000 and
              item["frames"] <= 100000 and item["presentFps"] <= 1000)
        for role, record in (("viewer", viewer.get(n)), ("host", host.get(sid))):
            for k in METRICS:
                item[role + k[0].upper() + k[1:]] = record[k] if record else None
        result.append(item)
    unmatched = set(host) - used
    tail = sum(sid > max(used) for sid in unmatched) if used else 0
    counts = dict(group=group, profile=profile, rows=len(rows), viewerRecords=len(viewer),
                  hostRecords=len(host_rows), viewerMissing=sum(r["viewerOrdinal"] is None for r in result),
                  hostMissing=sum(r["hostOrdinal"] is None for r in result),
                  viewerTail=sum(n > len(rows) for n in viewer), hostTail=tail,
                  hostUnmatched=len(unmatched) - tail, hostFiltered=len(host_rows) - len(host))
    return result, counts


def read(path):
    check(not path.is_symlink() and path.is_file() and path.stat().st_size <= 4 * 1024 * 1024)
    return path.read_text(encoding="utf-8")


def gather(root, out, groups):
    check(root.is_dir() and not root.is_symlink() and not out.exists() and not out.is_symlink())
    check(0 < len(groups) <= 128 and len(set(groups)) == len(groups) and all(GROUP.fullmatch(g) for g in groups))
    samples, counts = [], []
    for group in groups:
        folder = root / group
        check(folder.is_dir() and not folder.is_symlink())
        profiles = {p.stem for p in folder.glob("*.csv")}
        check(profiles == set(lan["NEAR_SIZES"]) if group.startswith("near") else profiles in lan["CAPTURE_SETS"])
        series = probes(read(root / (group + ".log")), profiles)
        for profile in sorted(profiles):
            rows, summary = align(group, profile, read(folder / (profile + ".csv")), series)
            samples.extend(rows)
            counts.append(summary)
    out.mkdir(mode=0o700)
    for name, rows in (("samples.csv", samples), ("counts.csv", counts)):
        with (out / name).open("x", encoding="ascii", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=list(rows[0]), lineterminator="\n")
            writer.writeheader()
            writer.writerows(rows)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument("root", type=Path)
    cli.add_argument("out", type=Path)
    cli.add_argument("groups", nargs="+")
    args = cli.parse_args()
    try:
        gather(args.root, args.out, args.groups)
    except (OSError, ValueError, csv.Error, RecursionError, OverflowError):
        cli.exit(1, "Invalid fixture set, observation schema or output directory.\n")
