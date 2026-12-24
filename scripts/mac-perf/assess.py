"""Recompute the matched component comparison. Never infer a full product result."""
import argparse
import csv
import math
from itertools import product
from pathlib import Path
from statistics import median


def read(path):
    with path.open(newline="") as stream:
        reader = csv.DictReader(stream)
        if not reader.fieldnames or len(reader.fieldnames) != len(set(reader.fieldnames)):
            raise ValueError("Missing or duplicate summary headers")
        rows = list(reader)
        if any(None in r or None in r.values() for r in rows):
            raise ValueError("Malformed component summary")
        return rows


def write(path, rows):
    with path.open("w", newline="") as stream:
        table = csv.DictWriter(stream, fieldnames=rows[0].keys(), lineterminator="\n")
        table.writeheader()
        table.writerows(rows)


def number(row, field):
    try:
        val = float(row.get(field))
    except (TypeError, ValueError, OverflowError) as err:
        raise ValueError("Missing or invalid " + field) from err
    if not math.isfinite(val) or val < 0:
        raise ValueError("Invalid value for " + field)
    return val


def count(row, key):
    value = str(row.get(key, ""))
    if not value.isascii() or not value.isdigit():
        raise ValueError("Missing or invalid count for " + key)
    return int(value)


def assess(data, stage, workload, rounds):
    if stage not in ("encode", "present") or not isinstance(rounds, int) or rounds < 1:
        raise ValueError("Invalid stage or rounds")
    encoder = stage == "encode"
    key = "mode" if encoder else "app"
    expected = "sunshine" if encoder else "moonlight"
    fields = (["fps", "p50_ms", "p95_ms", "scheduled_p50", "scheduled_p95", "mbps", "psnr_db"]
              if encoder else ["fps", "p50", "p95", "scheduled50", "scheduled95"])
    retina = encoder and workload in ("retina-motion", "retina-text")
    large = not encoder and workload=="retina-presentation"
    heights = {2560:1600,3024:1964} if (retina or large) else {2560:1440,3840:2160}
    drawables = {}
    codecs = ("hevc",) if retina else (("hevc", "h264") if encoder else ("NV12",))
    matrix = set(product(heights, (60, 120), codecs))
    sets, sample_counts = {}, {}
    for r in data:
        width, target = count(r, "width"), count(r, "target")
        group = (width, target, r.get("codec", "NV12"))
        if group not in matrix or r.get(key) not in ("uni", expected):
            raise ValueError("Unexpected comparison group")
        if encoder:
            if count(r, "height") != heights[width] or not count(r, "kbps"):
                raise ValueError("Unexpected encoder geometry or bit rate")
            samples = count(r, "inputs")
            if count(r, "rc") or sum(count(r, k) for k in ("frames", "late", "rejected", "dropped")) != samples:
                raise ValueError("Encoder run failed or source count inconsistent")
        else:
            samples = count(r, "shown") + count(r, "missed")
            if large:
                output = (count(r,"drawableWidth"), count(r,"drawableHeight"))
                if (count(r,"height")!=heights[width] or output[0]!=2560 or
                        abs(output[1]-heights[width]*output[0]/width)>1.5 or
                        output!=drawables.setdefault(width,output)):
                    raise ValueError("Mismatched Metal drawable geometry")
            if r.get("mode") != ("sync" if workload.split("-")[-1] == "sync" else "direct"):
                raise ValueError("Unexpected presentation mode")
        if not samples or samples != sample_counts.setdefault(group, samples):
            raise ValueError("Unmatched sample counts")
        if r[key] == expected and (not number(r, "fps") or (encoder and not number(r, "mbps"))):
            raise ValueError("No reference output")
        sets.setdefault(group, {}).setdefault(r[key], []).append(r)
    if set(sets) != matrix:
        raise ValueError("Incomplete matrix")
    for (width, fps, codec), pair in sorted(sets.items()):
        if set(pair) != {"uni", expected}:
            raise ValueError("Missing comparison")
        for rows in pair.values():
            if sorted(count(r,"run") for r in rows) != list(range(1, rounds + 1)):
                raise ValueError("Unmatched rounds")
        if encoder and len({r["kbps"] for rows in pair.values() for r in rows}) != 1:
            raise ValueError("Different target bit rates")
        values = {}
        for mode, rows in pair.items():
            values[mode] = [median(number(r,k) for r in rows) for k in fields]
        us, ref = values["uni"], values[expected]
        flags = []
        if us[0] < ref[0]*0.95:
            flags.append("fps")
        for i, label in [(1, "p50"), (2, "p95")]:
            if us[i] > ref[i] + 250/fps:
                flags.append(label)
        if encoder:
            if us[6] < ref[6] - 1:
                flags.append("psnr")
            if us[5] > ref[5] * 1.10:
                flags.append("bitrate")
        result = dict(stage=stage, workload=workload, width=width, target=fps, codec=codec,
                      rounds=rounds, reference=expected, targetKbps=pair["uni"][0].get("kbps",""))
        for name, values in [("uni", us), ("ref", ref)]:
            for i, label in enumerate(("Fps", "P50", "P95", "Schedule50", "Schedule95", "Mbps", "Psnr")):
                result[name+label] = round(values[i],4) if i < len(values) else ""
            which = "uni" if name == "uni" else expected
            result[name+"Skipped"] = sum(
                int(r["inputs"])-int(r["frames"]) if encoder else int(r["missed"]) for r in pair[which])
        result["fpsRatio"] = round(us[0]/ref[0],5)
        result["deltaP50"] = round(us[1]-ref[1],4)
        result["deltaP95"] = round(us[2]-ref[2],4)
        result["verdict"] = "+".join(flags) or "pass"
        yield result


def main(root, out, retina=False, retina_present=False):
    out.mkdir(parents=True, exist_ok=True)
    summary = []
    pairs = [
        ("encode", "bench/m4busy", "motion", 4),
        ("encode", "bench/m4scroll", "text", 4),
        ("present", "render/direct", "1280x720", 4),
        ("present", "render/large", "2304x1296", 2),
        ("present", "render/vsync", "1280x720-sync", 2),
    ]
    if retina:
        pairs = [("encode", "bench/retina-"+source, "retina-"+source, 4)
                 for source in ("motion", "text")]
    result = "mac-retina-components.csv" if retina else "mac-components.csv"
    if retina_present:
        pairs = [("present","render/native-size","retina-presentation",4)]
        result = "mac-retina-presentation.csv"
    for group, path, label, rounds in pairs:
        rows = read(root/path/"summary.csv")
        summary.extend(assess(rows, group, label, rounds))
    write(out/result, summary)
    issues = [r for r in summary if r["verdict"] != "pass"]
    print(len(summary)-len(issues), "of", len(summary), "groups meet component targets")
    for r in issues:
        print(r["workload"], r["width"], r["target"], r["codec"], r["verdict"])
    if issues:
        raise SystemExit(1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("work", type=Path)
    parser.add_argument("out", type=Path)
    family=parser.add_mutually_exclusive_group()
    family.add_argument("--retina", action="store_true")
    family.add_argument("--retina-present", action="store_true")
    config = parser.parse_args()
    main(config.work, config.out, config.retina, config.retina_present)
