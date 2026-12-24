"""Compare alternating Uni Remote (A) and Sunshine (B) encoders on the same stack."""
import csv
import io
import math
import re
import sys
from statistics import median

# Rounds in A, B, B, A order. Compare identical negotiated profiles only.
PROFILES = {
    "1440p60": (2560, 1440, 22), "4k60": (3840, 2160, 22),
    "1600p60": (2560, 1600, 26), "1600p120": (2560, 1600, 26),
}
ALLOWED_PROFILES = frozenset(PROFILES)
METRICS = ("presentFps", "captureFps", "encodeMs", "frameAgeMs", "frameAgeP95Ms",
           "tcpRetransmits", "viewerDropped", "below95TimePct", "mbps")
REQUIRED_COLUMNS = ("group", "profile", "width", "height") + METRICS
OUTPUT_COLUMNS = (("profile",) + tuple(f"{arm}_{key}_median" for key in METRICS for arm in "ab") +
                  ("presentFps_ab_ratio", "captureFps_ab_ratio",
                   "frameAgeP50_a_minus_b_ms", "frameAgeP95_a_minus_b_ms"))


def metric(value):
    if not value or not re.fullmatch(r"-?[0-9]+(?:\.[0-9]+)?(?:[eE][+\-]?[0-9]+)?", value):
        raise ValueError("invalid metric")
    number = float(value)
    if not math.isfinite(number) or number < 0:
        raise ValueError("invalid metric")
    return number


def compare_csv(stream, *, revised=False, workspace=False, followup=None):
    if int(revised)+int(workspace)+int(followup is not None)>1 or followup not in (None,"linked","timer"):
        raise ValueError("select one test generation")
    # The second 0.4.5 block reverses both screen and encoder order.
    shift = 44 if followup else 32 if workspace else 12 if revised else 0
    starts = {name: (100-start if followup=="timer" else start+shift)
              for name,(_,_,start) in PROFILES.items()}
    pairs = ((1, 2), (0, 3)) if followup=="timer" else ((0, 3), (1, 2))
    workspace = workspace or bool(followup)
    reader = csv.DictReader(stream, strict=True)
    fields = reader.fieldnames or []
    if fields:
        fields[0] = fields[0].lstrip("\ufeff")
    if any(fields.count(key) != 1 for key in REQUIRED_COLUMNS):
        raise ValueError("invalid header")
    selected = {(f"capture{n}-window", profile): (str(w), str(h))
                for profile, (w, h, _) in PROFILES.items() for n in range(starts[profile], starts[profile]+4)}
    samples = {}
    textures = {}
    if workspace and any(fields.count(k)!=1 for k in ("drawableWidth","drawableHeight")):
        raise ValueError("missing drawable dimensions")
    for row in reader:
        key = row["group"], row["profile"]
        if key not in selected:
            continue
        if key in samples or None in row or (row["width"], row["height"]) != selected[key]:
            raise ValueError("ambiguous measurement")
        if workspace:
            axes = row["drawableWidth"], row["drawableHeight"]
            if not all(v and v.isascii() and v.isdecimal() and 0<int(v)<=int(upper)
                       for v, upper in zip(axes,selected[key])):
                raise ValueError("invalid drawable dimensions")
            if textures.setdefault(row["profile"], axes)!=axes:
                raise ValueError("incomparable Metal output")
        values = {name: metric(row[name]) for name in METRICS}
        if values["below95TimePct"] > 100 or any(not values[k].is_integer() for k in ("tcpRetransmits","viewerDropped")):
            raise ValueError("invalid percentage or counter")
        samples[key] = values
    if samples.keys() != selected.keys():
        raise ValueError("incomplete comparison")
    output = io.StringIO()
    writer = csv.writer(output, lineterminator="\n")
    writer.writerow(OUTPUT_COLUMNS)
    for profile, start in starts.items():
        arms = [{k: median(samples[(f"capture{start+i}-window", profile)][k] for i in pair)
                 for k in METRICS} for pair in pairs]
        a, b = arms
        if not b["presentFps"] or not b["captureFps"]:
            raise ValueError("missing baseline")
        numbers = [arm[k] for k in METRICS for arm in arms]
        numbers.extend([a[k]/b[k] for k in ("presentFps", "captureFps")])
        numbers.extend([a[k]-b[k] for k in ("frameAgeMs", "frameAgeP95Ms")])
        if not all(math.isfinite(x) for x in numbers):
            raise ValueError("invalid result")
        writer.writerow([profile] + [f"{round(n, 4) or 0:.4f}" for n in numbers])
    return output.getvalue()


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    revised = args[:1] == ["--revised"]
    workspace = args[:1] == ["--workspace"]
    followup = {"--linked-045":"linked","--timer-045":"timer"}.get(args[0]) if args else None
    if revised or workspace or followup:
        args = args[1:]
    if len(args) != 1 or args[0].startswith("-"):
        print("usage: python3 window_pairs.py [--revised|--workspace|--linked-045|--timer-045] metrics.csv", file=sys.stderr)
        return 2
    try:
        with open(args[0], encoding="utf-8-sig", newline="") as handle:
            output = compare_csv(handle, revised=revised, workspace=workspace, followup=followup)
    except (OSError, ValueError, csv.Error):
        print("error: invalid or incomplete window comparison", file=sys.stderr)
        return 1
    sys.stdout.write(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
