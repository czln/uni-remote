#!/usr/bin/env python3
"""Measure transport + native decode and presentation, with no frame recording."""
import argparse
import csv
import ctypes
import functools
import io
import json
import math
from pathlib import Path
import re
import select
import subprocess
import time

ROOT = Path(__file__).resolve().parents[2]


@functools.lru_cache(maxsize=1)
def system_clock():
    tick = ctypes.CDLL("/usr/lib/libSystem.B.dylib").clock_gettime_nsec_np
    tick.argtypes = [ctypes.c_uint32]
    tick.restype = ctypes.c_uint64
    return tick


def now():
    return system_clock()(8) // 1000  # CLOCK_UPTIME_RAW


def sync(ssh):
    # Midpoint is an estimate. Use the lowest round trip to reduce scheduling error.
    with subprocess.Popen(ssh + ["clock"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, bufsize=1) as proc:
        samples = []
        for _ in range(30):
            start = now()
            proc.stdin.write("p\n")
            line = proc.stdout.readline()
            end = now()
            if not line:
                raise RuntimeError("Clock calibration failed")
            samples.append((end - start, (start + end) / 2 - int(line), int(line)))
            time.sleep(.005)
        proc.stdin.close()
        if proc.wait(timeout=6):
            raise RuntimeError("Clock helper failed")
        return min(samples)


def distribution(values):
    values = sorted(values)
    return {label:round(values[math.ceil(len(values) * q) - 1], 3)
            for label, q in (("p50", .5), ("p95", .95), ("p99", .99))} if values else None


def summarize(frames, before, after, first, last):
    uncertainty = max(before[0], after[0]) / 2000
    drift = abs(before[1] - after[1]) / 1000
    def align(host):
        t = (host - before[2]) / (after[2] - before[2])
        return host + (1-t) * before[1] + t * after[1]
    # First second includes process start, keyframe, shader setup and display wake.
    if after[2] <= before[2] or last - first <= 1_000_000:
        raise RuntimeError("Invalid measurement clock span")
    if any(not first <= r["capturedUS"] <= last for r in frames):
        raise RuntimeError("Capture timestamp outside the source interval")
    rows = [r for r in frames if r["capturedUS"] >= first + 1_000_000 and r["presentedUS"] > 0]
    rows.sort(key=lambda r:r["presentedUS"])
    if len(rows) < 2 or rows[-1]["presentedUS"] == rows[0]["presentedUS"]:
        raise RuntimeError("Not enough presented frames to estimate cadence")
    metrics = []
    prev = None
    for r in rows:
        p = r["presentedUS"]
        disp, cap = r["displayUS"], r["capturedUS"]
        enc, rx, dec = r["encodedUS"], r["receivedUS"], r["decodedUS"]
        if not (cap <= r["submitUS"] <= enc and rx <= dec <= p):
            raise RuntimeError("Non-monotonic local frame clock")
        metrics.append(dict(
            elapsedMs=(p-rows[0]["presentedUS"])/1000,
            displayOffsetMs=(cap-disp)/1000 if disp>0 else None,
            captureMs=(cap-disp)/1000 if 0 < disp <= cap else None,
            encodeMs=(enc-r["submitUS"])/1000,
            relayMs=(rx-align(enc))/1000,
            decodeMs=(dec-rx)/1000,
            renderMs=(p-dec)/1000,
            captureCallbackToPresentMs=(p-align(cap))/1000,
            sourceToPresentMs=(p-align(disp))/1000 if 0 < disp <= cap else None,
            presentIntervalMs=(p-prev)/1000 if prev is not None else None))
        prev=p
    # Count over the whole source interval, including a trailing period of
    # zero presentation (e.g. if a window became fully occluded mid-run).
    span = (last - first - 1_000_000) / 1e6
    result = {"totalRows":len(frames), "count":len(rows), "durationSec":round(span,3),
              "fps":round(len(rows)/span,2), "lastUnpresentedMs":round((last - rows[-1]["capturedUS"])/1000,2),
              "clockHalfRttMs":round(uncertainty,3), "offsetChangeMs":round(drift,3)}
    result.update({k:distribution([m[k] for m in metrics if m[k] is not None])
                   for k in metrics[0] if k != "elapsedMs"})
    result["displayValidCount"] = sum(m["captureMs"] is not None for m in metrics)
    # Some modes report the upcoming source refresh, after the capture callback.
    # A percentile of the few non-negative frames would be selection-biased.
    if result["displayValidCount"] != len(metrics):
        result["captureMs"] = None
        result["sourceToPresentMs"] = None
    return result, metrics


def check_counts(host, viewer, nrows):
    if not viewer or viewer.get("exit") != 0 or viewer.get("presented") != nrows:
        raise RuntimeError("Missing or incomplete viewer statistics")
    if host["input"] != host["output"] + host["skipped"] + host["dropped"]:
        raise RuntimeError("Incomplete encoder statistics")
    if (host["output"] != viewer["received"] or host["width"] != viewer["width"]
            or host["height"] != viewer["height"]):
        raise RuntimeError("Source and viewer streams disagree")
    finished = sum(viewer[k] for k in ("presented", "staleSkipped", "notDisplayed",
                                       "renderErrors", "invalidPresentationTime"))
    if viewer["decoded"] != finished:
        raise RuntimeError("Incomplete presentation statistics")


HEADER = b"index,displayUS,capturedUS,submitUS,encodedUS,receivedUS,decodedUS,presentedUS\n"


def stop_if_running(process):
    if process.poll() is None:
        process.kill()
        process.wait(timeout=4)


def stream(viewer_cmd, source_cmd, ready_timeout=8):
    # Compiling shaders and starting AppKit can take longer than the bounded
    # FIFO writer's deadline. Start the producer only after the reader signals
    # readiness. Pass the pipe directly, so Python never copies encoded frames.
    with subprocess.Popen(viewer_cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE) as viewer:
        try:
            ready, _, _ = select.select([viewer.stdout], [], [], ready_timeout)
            if not ready or viewer.stdout.readline(len(HEADER) + 1) != HEADER:
                raise RuntimeError("Viewer did not become ready")
            with subprocess.Popen(source_cmd, stdin=subprocess.DEVNULL, stdout=viewer.stdin,
                                  stderr=subprocess.PIPE) as producer:
                try:
                    viewer.stdin.close()
                    viewer.stdin = None  # only the producer owns the write end now
                    output, errors = viewer.communicate(timeout=72)
                    _, status = producer.communicate(timeout=8)
                finally:
                    stop_if_running(producer)
        finally:
            stop_if_running(viewer)
    status = status.decode(errors="replace")
    if producer.returncode or viewer.returncode:
        raise RuntimeError("Test failed: " + status[:1800] + errors[-900:].decode(errors="replace"))
    return (HEADER + output).decode("ascii"), errors.decode(errors="replace"), status


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("host", help="authorized SSH alias or user@host")
    ap.add_argument("directory", help="remote private temp directory containing relay.py")
    ap.add_argument("label", help="new local result identifier")
    ap.add_argument("settings", nargs=6, help="measure|generated width fps seconds low|standard mbps")
    ap.add_argument("--immediate", action="store_true")
    args = ap.parse_args()
    if (not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_@.-]*", args.host)
            or not re.fullmatch(r"/(?:private/)?tmp/uni-remote-perf\.[a-zA-Z0-9]+",args.directory)
            or not re.fullmatch(r"[A-Za-z0-9_-]+",args.label)
            or any(not re.fullmatch(r"[a-z0-9]+", a) for a in args.settings)):
        ap.error("Invalid test arguments")
    dest = ROOT / "work" / "native"
    csv_path = dest / (args.label + ".csv")
    json_path = dest / (args.label + ".json")
    if csv_path.exists() or json_path.exists():
        ap.error("Choose a new label to keep the previous measurement")
    ssh = ["ssh","-T","-o","StrictHostKeyChecking=yes","-o","BatchMode=yes",
           "-o","ConnectTimeout=5","-o","ServerAliveInterval=3","-o","ServerAliveCountMax=2",
           "-o","UpdateHostKeys=no","-o","ForwardAgent=no","-o","ClearAllForwardings=yes",args.host,
           "cd",args.directory,"&&","/usr/bin/python3","relay.py"]
    before = sync(ssh)
    cmd = [str(dest / "viewer")] + (["--immediate"] if args.immediate else [])
    output, errors, status = stream(cmd, ssh + args.settings)
    after = sync(ssh)
    host = next((json.loads(line[7:]) for line in status.splitlines() if line.startswith("RESULT ")), None)
    if not host:
        raise RuntimeError("Missing host measurement")
    rows = list(csv.DictReader(io.StringIO(output)))
    if not rows:
        raise RuntimeError("No viewer records")
    counters = next((json.loads(line[7:]) for line in errors.splitlines()
                     if line.startswith("RESULT ")), None)
    check_counts(host, counters, len(rows))
    summary, metrics = summarize([{k:int(v) for k,v in r.items()} for r in rows], before, after,
                                 counters.pop("sourceStartUS"), counters.pop("sourceEndUS"))
    summary["viewer"] = counters
    summary["source"] = host
    summary["settings"] = args.settings
    summary["displaySync"] = not args.immediate
    with csv_path.open("x") as out:
        writer=csv.DictWriter(out,fieldnames=list(metrics[0]))
        writer.writeheader()
        writer.writerows({k:round(v,3) if v is not None else "" for k,v in row.items()} for row in metrics)
    data=json.dumps(summary,indent=2)
    with json_path.open("x") as out:
        print(data,file=out)
    print(data)


if __name__ == "__main__":
    main()
