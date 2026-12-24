"""Offline verification of fixed-target LAN encoder and renderer trials.

Run: python3 -B results.py ROOT NEW.csv TAG [TAG ...] [--check]
Only explicitly listed trials are read, in order. Groups A/B are the two
matched implementations, C/D swap one component. Synthetic source geometry
describes the virtual negotiation bounds. Width and height are stream pixels,
drawable dimensions are the real render target. The first two viewer ticks
are warmup. 'seconds' is the sum of remaining native viewer intervals.
Host rates and sendMbps use host intervals, never the viewer clock. Coverage
counts are rows with measurements. Last-ten-second snapshots (including their
sample counts) are never pooled. No input marker denotes a physical keypress.
echoOver20Ms counts slow replies; echoP95Ms uses nearest rank. The row-level
join is approximate because control delivery and counter reads are separate.
"""
import argparse
import csv
import io
import json
import math
from pathlib import Path
import re
from runpy import run_path
from statistics import median

# Load by filename so a caller's PYTHONPATH cannot change the sibling tools.
echo = run_path(str(Path(__file__).resolve().parents[1] / "echo_windows.py"))
lan = echo["lan"]
GROUPS = {("uni", "uni"): "A", ("sunshine", "moonlight"): "B",
          ("uni", "moonlight"): "C", ("sunshine", "uni"): "D"}
SIZES = {**lan["CAPTURE_SIZES"], **lan["NEAR_SIZES"]}
INFO = set("encoder renderer profile seconds firstMs width height fps kbps drawableWidth drawableHeight "
           "source sourceWidth sourceHeight sourceHz viewerResponsive senderResponsive marks".split())
TAG = re.compile(r"[a-z0-9]{1,22}")
COLUMNS = tuple(("elapsedMs intervalMs ageSamples width height fps captureFps encodeFps sendFps receiveFps "
                 "presentFps mbps sendMbps rtt controlRtt loss dropped freezes jitterMs bufferMs decodeMs "
                 "encodeMs processingMs assemblyMs packetQueueMs frameAgeMs frameAgeP95Ms presentWaitMs "
                 "lastFrameAgoMs frames jitterTargetMs codec powerEfficientEncoder powerEfficientDecoder "
                 "limitation transport captureMs captureDropped transitMs renderMs clockBoundMs "
                 "inputFrameMs inputFrameP95Ms inputSamples captureQueueMs transitP95Ms tcpPackets "
                 "tcpRetransmits tcpRetransmitBytes tcpBufferedBytes captureCoalesced presentIntervalMs "
                 "presentIntervalP95Ms presentIntervalMaxMs presentIntervalSamples").split()) + (
    lan["FEEDBACK"] + lan["RTT_WINDOW"] + lan["HOST_TIMING"] + tuple(lan["INPUT_COUNTS"]) +
    lan["DRAWABLE_SIZE"] + ("hostLateMs",) + lan["VISIBLE_AGE"])
HOST = lan["HOST_RATES"] + lan["HOST_TIMING"] + (
    "sendMbps", "captureDropped", "captureCoalesced", "powerEfficientEncoder", "targetKbps")
EXTRA = ("captureMs", "captureQueueMs", "encodeMs", "packetQueueMs", "mediaAckMs",
         "mediaAckP95Ms", "hostLateMs", "tcpBufferedBytes") + lan["TCP_COUNTS"]
COUNTER_LIMITS = dict.fromkeys(lan["TCP_COUNTS"], 2**53-1)
COUNTER_LIMITS["tcpBufferedBytes"] = 0xffffffff
SNAPSHOTS = {
    "ageSamples": ("frameAgeMs", "frameAgeP95Ms"),
    "inputSamples": ("inputFrameMs", "inputFrameP95Ms"),
    "rttSamples": ("rttP50Ms", "rttP95Ms", "rttMaxMs"),
    "presentIntervalSamples": ("presentIntervalMs", "presentIntervalP95Ms", "presentIntervalMaxMs"),
}


def check(condition):
    if not condition:
        raise ValueError("Invalid paired trial")


def metadata(raw):
    def unique(pairs):
        obj = dict(pairs)
        check(len(pairs) == len(obj) and set(obj) == INFO)
        return obj

    m = json.loads(raw, object_pairs_hook=unique)
    check(type(m) is dict)
    for key in INFO:
        if key in ("encoder", "renderer", "profile", "source"):
            check(type(m[key]) is str)
        elif key in ("viewerResponsive", "senderResponsive"):
            check(type(m[key]) is bool)
        elif key == "sourceHz":
            check(type(m[key]) in (int, float) and 0 < m[key] < 121)
        else:
            check(type(m[key]) is int)
    profile = m["profile"]
    check(profile in SIZES and (m["encoder"], m["renderer"]) in GROUPS)
    w, h = SIZES[profile]
    fps = 120 if profile.endswith("120") else 60
    kbps = (60000 if fps == 60 else 100000) if w*h > 4400000 else (40000 if fps == 60 else 60000)
    check((m["width"], m["height"], m["fps"], m["kbps"]) == (w, h, fps, kbps))
    check((m["drawableWidth"], m["drawableHeight"]) == (2560, 1600 if h == 1600 else 1440))
    check((m["sourceWidth"], m["sourceHeight"]) == ((2560, 1600) if h == 1600 else (3840, 2160)))
    window = profile in lan["CAPTURE_SIZES"]
    check(m["source"] == ("window" if window else "synthetic"))
    hz = 120 if h == 1600 or not window else 60
    check(abs(m["sourceHz"] - hz) < 1 if window else m["sourceHz"] == hz)
    check(12 <= m["seconds"] <= 40 and 1 <= m["marks"] <= 6*m["seconds"]+4 and 0 <= m["firstMs"] <= 75000)
    return m


def validate(rows, m):
    check(len(rows) == m["seconds"] and tuple(rows[0]) == COLUMNS)
    previous = 0
    for i, r in enumerate(rows, 1):
        check(r["codec"] == "H265" and r["powerEfficientDecoder"] == "true")
        check(all(r[k] == str(m[k]) for k in ("width", "height", *lan["DRAWABLE_SIZE"])))
        check(not any(r[k] for k in ("loss", "freezes", "jitterMs", "bufferMs", "jitterTargetMs")))
        for k, value in r.items():
            if value and k not in lan["ENUMS"]:
                limit = COUNTER_LIMITS.get(k, 1000000)
                check(len(value) <= 32 and float(value) <= limit)
                if k.endswith("Ms"):
                    check(float(value) <= 60000)
        check(r["elapsedMs"].isdigit() and 1000*i-250 <= int(r["elapsedMs"]) <= 1000*i+8000)
        dt = float(r["intervalMs"])
        check(1 <= dt <= 60000 if i == 1 else 500 <= dt <= 1500)
        check(all(float(r[k]) <= 1000 for k in ("presentFps", "receiveFps", "fps")))
        check(float(r["mbps"]) <= 10000 and r["dropped"].isdigit())
        frames = int(r["frames"])
        check(frames > 0 and abs(float(r["presentFps"])*dt/1000 - (frames-previous)) < .0001)
        previous = frames
        if r["hostSampleId"]:
            check(all(r[k] for k in HOST) and r["targetKbps"] == str(m["kbps"]))
            check(r["powerEfficientEncoder"] == "true" and float(r["sendMbps"]) <= 10000)
            check(max(int(r[k]) for k in ("captureDropped", "captureCoalesced")) <= 65535)
            check(all(float(r[k]) <= 1000 for k in lan["HOST_RATES"]))
        else:
            check(not any(r[k] for k in HOST+EXTRA))
        for count, fields in SNAPSHOTS.items():
            n = int(r[count])
            check(n <= 2048 and all(bool(r[k]) == bool(n) for k in fields))
            if n:
                values = [float(r[k]) for k in fields]
                check(values == sorted(values))
                if count == "presentIntervalSamples":
                    check(0 < values[0] and values[-1] <= 500)
        check(int(r["ageSamples"]) <= frames and int(r["presentIntervalSamples"]) < frames)
        check(not int(r["ageSamples"]) or (r["clockBoundMs"] and float(r["presentFps"]) > 0))
        check(not r["clockBoundMs"] or float(r["clockBoundMs"]) <= 20)
        check(bool(r["rtt"]) == bool(int(r["rttSamples"])))
        check(not r["rtt"] or float(r["rtt"]) <= float(r["rttMaxMs"]))
        check(not r["frameAgeP95Ms"] or float(r["frameAgeP95Ms"]) <= 10000)
        check(not r["inputFrameP95Ms"] or (float(r["inputFrameP95Ms"]) < 2000 and float(r["presentFps"]) > 0))
        check(int(r["inputSamples"]) <= int(r["inputMatched10s"]))
        check(sum(int(r[k]) for k in lan["INPUT_COUNTS"]) <= m["marks"])
    check(any(float(r["captureFps"] or 0) > 0 and float(r["presentFps"]) > 0 and
              float(r["frameAgeMs"] or 0) > 0 for r in rows))
    check(any(float(r["inputFrameMs"] or 0) > 0 for r in rows))


def independent(raw, rows):
    n = len(rows)
    replies = echo["observations"](raw)
    check(5*n <= len(replies) <= 10*n)
    check(all(int(r["ordinal"]) < 10*n for r in csv.DictReader(raw.splitlines())))
    check(all(ms <= t <= n*1000+8000 for t, ms in replies))
    # Match by reply time, not estimated send time. Remove the 80 ms grace
    # before history.push(), as in the existing application-window series.
    windows = list(echo["windows"](rows, replies))
    start, end = windows[0]["startMs"], windows[-1]["endMs"]
    rtt = sorted(ms for t, ms in replies if start < t <= end)
    check(len(rtt) == sum(w["echoSamples"] for w in windows))
    slow = sum(t > 20 for t in rtt)
    return dict(echoRows=sum(bool(w["echoSamples"]) for w in windows), echoSamples=len(rtt),
                echoP50Ms=median(rtt) if rtt else "", echoP95Ms=rtt[math.ceil(.95*len(rtt))-1] if rtt else "",
                echoMaxMs=max(rtt, default=""), echoOver20Ms=slow if rtt else "",
                echoOver20Pct=round(100*slow/len(rtt), 3) if rtt else "")


def summarize(tag, info, samples, echoes):
    check(TAG.fullmatch(tag))
    m = metadata(info)
    check(all('"' not in raw and all(32 <= ord(c) < 127 or c in "\r\n" for c in raw)
              and not any(not line for line in raw.splitlines()) for raw in (samples, echoes)))
    rows = list(lan["checked_rows"](samples))
    validate(rows, m)
    common = lan["stats"](samples, warmup=2, target_fps=m["fps"], expected_size=SIZES[m["profile"]])
    group = GROUPS[m["encoder"], m["renderer"]]
    result = dict(tag=tag, group=group, encoder=m["encoder"], renderer=m["renderer"], profile=m["profile"],
                  source=m["source"], sourceWidth=m["sourceWidth"], sourceHeight=m["sourceHeight"],
                  sourceHz=m["sourceHz"], drawableWidth=m["drawableWidth"], drawableHeight=m["drawableHeight"],
                  targetFps=m["fps"], kbps=m["kbps"], firstMs=m["firstMs"], marks=m["marks"],
                  viewerResponsive=int(m["viewerResponsive"]), senderResponsive=int(m["senderResponsive"]), **common)
    steady = rows[2:]
    host = [r for r in steady if r["hostSampleId"]]
    duration = sum(float(r["hostIntervalMs"]) for r in host)
    volume = sum(float(r["sendMbps"])*float(r["hostIntervalMs"]) for r in host)
    result.update(steadyRows=len(steady), hostRows=len(host), hostSeconds=round(duration/1000, 4) if host else "",
                  sendMbps=round(volume/duration, 3) if host else "",
                  hostLateRows=sum(bool(r["hostLateMs"]) for r in host),
                  ageRows=sum(bool(r["frameAgeMs"]) for r in steady),
                  visibleAgeRows=sum(bool(r["visibleAgeDurationMs"]) for r in steady),
                  inputRows=sum(bool(r["inputFrameMs"]) for r in steady))
    for k in ("renderMs", "assemblyMs", "packetQueueMs"):
        values = [float(r[k]) for r in steady if r[k]]
        result[k] = round(median(values), 3) if values else ""
    # The final snapshot is intentionally blank when stale, even if an
    # earlier overlapping window contained samples.
    for k in (*lan["INPUT_COUNTS"], "presentIntervalSamples", *SNAPSHOTS["presentIntervalSamples"]):
        result[k] = rows[-1][k]
    result.update(independent(echoes, rows))
    return result


def read(path, cap):
    check(not path.is_symlink() and path.is_file() and path.stat().st_size <= cap)
    return path.read_bytes().decode("ascii")


def gather(root, out, tags, verify=False):
    check(root.is_dir() and not root.is_symlink())
    check(0 < len(tags) <= 256 and all(TAG.fullmatch(t) for t in tags) and len(set(tags)) == len(tags))
    data = io.StringIO(newline="")
    for i, tag in enumerate(tags):
        folder = root / tag
        check(not folder.is_symlink() and folder.is_dir() and folder.resolve() != out.parent.resolve())
        check({f.name for f in folder.iterdir()} == {"info.json", "samples.csv", "echo.csv"})
        row = summarize(tag, read(folder/"info.json", 2048), read(folder/"samples.csv", 256*1024),
                        read(folder/"echo.csv", 32768))
        if not i:
            writer = csv.DictWriter(data, fieldnames=list(row), lineterminator="\n")
            writer.writeheader()
        writer.writerow(row)
    payload = data.getvalue().encode("ascii")
    if verify:
        check(read(out, len(payload)) == data.getvalue())
    else:
        with out.open("xb") as f:
            f.write(payload)


if __name__ == "__main__":
    class Parser(argparse.ArgumentParser):
        def error(self, message):
            self.exit(2, "Expected ROOT OUT.csv TAG [TAG ...] [--check].\n")

    parser = Parser(prog="results.py", description=__doc__, allow_abbrev=False)
    parser.add_argument("root", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("tags", nargs="+")
    parser.add_argument("--check", action="store_true", help="Recompute and compare the exact CSV bytes")
    args = parser.parse_args()
    try:
        gather(args.root, args.out, args.tags, args.check)
    except (ValueError, OSError, csv.Error, OverflowError, RecursionError):
        parser.exit(1, "Invalid LAN comparison, trial list or output.\n")
    print("Verified", len(args.tags), "paired trials")
