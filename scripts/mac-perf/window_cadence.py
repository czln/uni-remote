"""Validate and recompute six reversed-order LocalWindow 1600p120 trials.

samples.csv retains all 90 approved measurements. trials.csv uses seconds 3–15.
SCStream rates use scIntervalMs. Host and drain rates use the local sampler's
intervalMs (the fixture does not export the host's own reporting duration).
Each *Median1s is the median of available per-second statistics, never a pooled
frame percentile. Empty CSV values indicate missing measurements. Core
Animation commits never represent rendered frames.
"""
import argparse
import csv
import io
import json
import math
from pathlib import Path
from statistics import median

MODES = ("displayLink", "caAnimation", "timer")
PROFILE = dict(width=2560, height=1600, hz=120, targetFps=120, targetKbps=60000,
               primary=True, constantTarget=True, uncapped=False, powerEfficientEncoder=True, active=True)
PREFIXES = ("scCallback", "scCompleteCallback", "scDisplay")
DURATIONS = ("intervalMs", "scIntervalMs")
COUNTS = (
    "sourceCommits", "sourceUpdates", "captureDropped", "captureCoalesced", "localAckFrames",
    "scCallbacks", "scComplete", "scIdle", "scOther", "scMissingStatus", "scCompleteWithoutImage",
    "scDisplayValid", "scDisplayInvalid", "scDisplayFuture",
) + tuple(prefix + suffix for prefix in PREFIXES for suffix in ("Intervals", "Gaps"))
HOST_RATES = ("captureFps", "encodeFps", "sendFps", "sendMbps")
# A count and its reporting clock. Host rates have no exact count in these rows.
RATIOS = {
    "sourceUpdateFps": ("sourceUpdates", "intervalMs"),
    "localAckFps": ("localAckFrames", "intervalMs"),
    "scCallbackFps": ("scCallbacks", "scIntervalMs"),
    "scCompleteFps": ("scComplete", "scIntervalMs"),
}
HOST_TIMES = ("captureMs", "captureQueueMs", "encodeMs", "packetQueueMs", "mediaAckMs", "mediaAckP95Ms")
DRAIN_TIMES = ("captureToDrainP95Ms", "captureQueueP95Ms", "encodeP95Ms", "encodedToDrainP95Ms")
QUANTILES = (("P50Ms", 50), ("P95Ms", 95), ("MaxMs", 100))
SC_TIMES = tuple(prefix + suffix for prefix in PREFIXES for suffix, _ in QUANTILES)
TIMES = HOST_TIMES + DRAIN_TIMES + SC_TIMES
FIELDS = (("second", "sourceMode") + tuple(PROFILE) + DURATIONS + ("sourceCommitsTotal",)
          + COUNTS + tuple(RATIOS) + HOST_RATES + TIMES)
MAX_INPUT = 2 * 1024 * 1024


def require(ok):
    if not ok:
        raise ValueError("Invalid window cadence measurement")


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def number(value, maximum=2**53 - 1):
    # Python bool is a subclass of int, unlike the native JSON field types.
    return type(value) in (float, int) and 0 <= value <= maximum and math.isfinite(value)


def verify_intervals(row, prefix):
    n, gaps = row[prefix + "Intervals"], row[prefix + "Gaps"]
    require(gaps <= n)
    previous = 0
    previous_rank = 0
    for suffix, percent in QUANTILES:
        value = row[prefix + suffix]
        if not n:
            require(value is None)
            continue
        # LocalWindow uses nearest rank, with gaps >= 1.5 physical periods.
        rank = (n * percent + 99) // 100
        require(number(value, 60000) and value >= previous)
        require(prefix != "scDisplay" or value > 0)
        require(rank != previous_rank or value == previous)
        require((value * row["hz"] >= 1500) == (rank > n - gaps))
        previous, previous_rank = value, rank


def display_states(row, starts):
    """Possible validity of the last complete frame, across a sample cut.

    A valid display time produces an interval only when its predecessor was
    valid. Count invalid→valid transitions, then balance valid→invalid ones.
    The warmup predecessor is unknown. An invalid timestamp breaks the chain.
    """
    valid, invalid = row["scDisplayValid"], row["scDisplayInvalid"]
    rises = valid - row["scDisplayIntervals"]
    require(rises >= 0)
    ends = set()
    for start in starts:
        if valid and not start and not rises:
            continue
        for end in (0, 1):
            falls = start + rises - end
            if 0 <= falls <= invalid and (not invalid or not start or falls):
                ends.add(end)
    require(ends)
    return ends


def validate(row, mode, second, previous, starts):
    require(type(row) is dict and row.keys() == set(FIELDS))
    require(row["sourceMode"] == mode and type(row["second"]) is int and row["second"] == second)
    for key, value in PROFILE.items():
        # Physical frequency is a double, serialized as either 120 or 120.0.
        if key == "hz":
            require(number(row[key]) and row[key] == value)
        else:
            require(type(row[key]) is type(value) and row[key] == value)
    ca = mode == "caAnimation"
    for key in DURATIONS:
        require(number(row[key], 60000) and row[key] > 0)
    for key in COUNTS:
        if ca and key == "sourceUpdates":
            require(row[key] is None)
        else:
            require(type(row[key]) is int and 0 <= row[key] <= 512)
    total = row["sourceCommitsTotal"]
    require(type(total) is int and 0 < total <= 2**53 - 1 and total >= row["sourceCommits"])
    if previous is not None:
        require(total == previous + row["sourceCommits"])
    if ca:
        require(total == 1 and row["sourceCommits"] == 0)
    else:
        require(row["sourceUpdates"] == row["sourceCommits"] > 0)

    require(row["localAckFrames"] > 0 and row["scComplete"] > 0)
    require(row["scCallbacks"] == row["scComplete"] + row["scIdle"] + row["scOther"])
    require(row["scMissingStatus"] <= row["scOther"])
    require(row["scCompleteWithoutImage"] <= row["scComplete"])
    require(row["scDisplayValid"] + row["scDisplayInvalid"] == row["scComplete"])
    require(row["scDisplayFuture"] <= row["scDisplayValid"])
    # Sampling starts after the first encoded frame and a discarded snapshot.
    require(row["scCallbackIntervals"] == row["scCallbacks"])
    require(row["scCompleteCallbackIntervals"] == row["scComplete"])
    for prefix in PREFIXES:
        verify_intervals(row, prefix)

    for key, (count, clock) in RATIOS.items():
        if ca and key == "sourceUpdateFps":
            require(row[key] is None)
        else:
            require(number(row[key]) and math.isclose(row[key], row[count] * 1000 / row[clock],
                                                       rel_tol=1e-9, abs_tol=1e-7))
    for key in HOST_RATES:
        require(number(row[key]))
    require(row["captureFps"] > 0 and row["encodeFps"] > 0)
    require(bool(row["sendFps"]) == bool(row["sendMbps"]))
    for key in HOST_TIMES:
        require(row[key] is None or number(row[key], 30000))
    require((row["mediaAckMs"] is None) == (row["mediaAckP95Ms"] is None))
    for key in DRAIN_TIMES:
        require(number(row[key], 60000))
    require(all(row[k] <= row["captureToDrainP95Ms"] for k in DRAIN_TIMES[1:]))
    return display_states(row, starts)


def summarize(rows):
    measured = rows[2:]
    durations = {key: math.fsum(row[key] for row in measured) for key in DURATIONS}
    out = dict(trial=rows[0]["trial"], sourceMode=rows[0]["sourceMode"], **PROFILE,
               samples=len(measured), seconds=durations["intervalMs"] / 1000,
               scSeconds=durations["scIntervalMs"] / 1000)
    for key in COUNTS:
        out[key] = None if measured[0][key] is None else sum(row[key] for row in measured)
    # This is the final cumulative counter, including setup and warmup.
    out["sourceCommitsTotal"] = rows[-1]["sourceCommitsTotal"]
    for key, (count, clock) in RATIOS.items():
        out[key] = None if out[count] is None else out[count] * 1000 / durations[clock]
    for key in HOST_RATES:
        out[key] = math.fsum(row[key] * row["intervalMs"] for row in measured) / durations["intervalMs"]
    for key in TIMES:
        values = [r[key] for r in measured if r[key] is not None]
        out[key + "Median1s"] = median(values) if values else None
    return out


def read_series(text):
    lines = text.splitlines()
    require(len(lines) == 6 * 16)
    samples, trials, order = [], [], []
    for trial in range(1, 7):
        offset = (trial - 1) * 16
        choices = [mode for mode in MODES if lines[offset] == f"Trial {trial} {mode}"]
        require(len(choices) == 1)
        mode = choices[0]
        if trial <= 3:
            require(mode not in order)
            order.append(mode)
        else:
            require(mode == order[6 - trial])
        previous, states, rows = None, {0, 1}, []
        for second in range(1, 16):
            row = json.loads(lines[offset + second], object_pairs_hook=unique)
            states = validate(row, mode, second, previous, states)
            previous = row["sourceCommitsTotal"]
            # Fixed columns even when NSJSONSerialization shuffles its keys.
            rows.append(dict(trial=trial, **{k: row[k] for k in FIELDS}))
        samples.extend(rows)
        trials.append(summarize(rows))
    return samples, trials


def as_csv(rows):
    stream = io.StringIO(newline="")
    writer = csv.DictWriter(stream, fieldnames=tuple(rows[0]), lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return stream.getvalue().encode("ascii")


def export(source, output=None, check=False):
    require(source.is_file())
    with source.open("rb") as stream:
        data = stream.read(MAX_INPUT + 1)
    require(len(data) <= MAX_INPUT)
    samples, trials = read_series(data.decode("utf-8"))
    files = {"samples.csv": as_csv(samples), "trials.csv": as_csv(trials)}
    if check:
        if output is not None:
            require(output.is_dir() and not output.is_symlink())
            for name, expected in files.items():
                path = output / name
                require(path.is_file() and not path.is_symlink())
                with path.open("rb") as stream:
                    require(stream.read(len(expected) + 1) == expected)
        return
    require(output is not None)
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    for name, contents in files.items():
        with (output / name).open("xb") as stream:
            stream.write(contents)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "Expected [--check] input.jsonl [output-directory].\n")


def main(argv=None):
    parser = Parser(prog="window_cadence.py", description=__doc__, allow_abbrev=False)
    parser.add_argument("--check", action="store_true",
                        help="validate only, or also compare both existing CSVs when OUTPUT is provided")
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path, nargs="?", help="new directory unless --check is used")
    args = parser.parse_args(argv)
    if not args.check and args.output is None:
        parser.error("missing output")
    try:
        export(args.input, args.output, args.check)
    except (OSError, ValueError, RecursionError, OverflowError, csv.Error):
        parser.exit(1, "Invalid or incomplete measurements, unavailable output, or CSV mismatch.\n")


if __name__ == "__main__":
    main()
