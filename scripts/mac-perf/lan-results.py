"""Collect only fixed metric CSV and first-frame timings from completed LAN tests."""
import argparse
import csv
import math
from pathlib import Path
import re
from statistics import median, quantiles


HOST_RATES = ("captureFps", "encodeFps", "sendFps")
RATES = HOST_RATES + ("receiveFps", "fps", "mbps")
TIMES = ("captureMs", "captureQueueMs", "encodeMs", "transitMs", "decodeMs", "presentWaitMs", "rtt", "controlRtt")
FEEDBACK = ("mediaAckMs", "mediaAckP95Ms", "targetKbps")
RTT_WINDOW = ("rttP50Ms", "rttP95Ms", "rttMaxMs", "rttSamples")
HOST_TIMING = ("hostIntervalMs", "hostSampleAgeMs", "hostSampleId")
INPUT_COUNTS = {"inputMatched10s": 128, "inputSuperseded10s": 128, "inputExpired10s": 128, "inputPending": 32}
DRAWABLE_SIZE = ("drawableWidth", "drawableHeight")
VISIBLE_AGE = ("visibleAgeP95Ms", "visibleAgeOver50Pct", "visibleAgeOver100Pct", "visibleAgeDurationMs")
TCP_COUNTS = ("tcpPackets", "tcpRetransmits", "tcpRetransmitBytes")
LAST = ("width", "height", "frameAgeMs", "frameAgeP95Ms", "ageSamples", "clockBoundMs",
        "inputFrameMs", "inputFrameP95Ms", "inputSamples") + TCP_COUNTS
REQUIRED = set(RATES + TIMES + LAST) | {"elapsedMs", "intervalMs", "frames", "transport", "dropped"}
ENUMS = {"transport": {"metal"}, "codec": {"", "H265"}, "limitation": {""},
         "powerEfficientEncoder": {"", "true", "false"}, "powerEfficientDecoder": {"", "true", "false"},
         "displaySync": {"", "true", "false"}}
LATE_COLUMNS = REQUIRED | (set(ENUMS) - {"displaySync"}) | set(FEEDBACK + RTT_WINDOW + HOST_TIMING + DRAWABLE_SIZE) | set(INPUT_COUNTS) | {
    "presentFps", "sendMbps", "loss", "freezes", "jitterMs", "bufferMs", "processingMs", "assemblyMs",
    "packetQueueMs", "lastFrameAgoMs", "jitterTargetMs", "captureDropped", "renderMs", "transitP95Ms",
    "tcpBufferedBytes", "captureCoalesced", "presentIntervalMs", "presentIntervalP95Ms", "presentIntervalMaxMs", "presentIntervalSamples",
    "hostLateMs",
}
# Keep the historical 76-column set used to generate existing LAN fixtures.
ALLOWED = LATE_COLUMNS | set(VISIBLE_AGE)
VIEWER_COLUMNS = tuple(("elapsedMs intervalMs ageSamples width height fps captureFps encodeFps sendFps receiveFps "
                 "presentFps mbps sendMbps rtt controlRtt loss dropped freezes jitterMs bufferMs decodeMs "
                 "encodeMs processingMs assemblyMs packetQueueMs frameAgeMs frameAgeP95Ms presentWaitMs "
                 "lastFrameAgoMs frames jitterTargetMs codec powerEfficientEncoder powerEfficientDecoder "
                 "limitation transport captureMs captureDropped transitMs renderMs clockBoundMs "
                 "inputFrameMs inputFrameP95Ms inputSamples captureQueueMs transitP95Ms tcpPackets "
                 "tcpRetransmits tcpRetransmitBytes tcpBufferedBytes captureCoalesced presentIntervalMs "
                 "presentIntervalP95Ms presentIntervalMaxMs presentIntervalSamples").split()) + (
    FEEDBACK + RTT_WINDOW + HOST_TIMING + tuple(INPUT_COUNTS) +
    DRAWABLE_SIZE + ("hostLateMs",) + VISIBLE_AGE)
SYNC_COLUMNS = VIEWER_COLUMNS + ("displaySync",)
SKIP_REASONS = ("skipOther", "skipCredit", "skipLatest", "skipEncoder", "skipAdmission", "skipCodec")
HOST_FLOW = SKIP_REASONS + ("packetQueueP95Ms", "encodeP95Ms", "hostLoopLagMaxMs", "relayBlockedMs", "tcpPeakBufferedBytes")
VIEWER_FLOW = ("ackWaitP95Ms", "videoRttMaxMs", "viewerLoopLagMaxMs", "controlRttMaxMs", "controlRttAgeMs", "controlRttCount")
FLOW_COLUMNS = SYNC_COLUMNS + HOST_FLOW + VIEWER_FLOW
FLOW_LIMITS = {**dict.fromkeys(SKIP_REASONS, 65535), **dict.fromkeys(HOST_FLOW[len(SKIP_REASONS):-1], 30000),
               **dict.fromkeys(VIEWER_FLOW, 60000), "tcpPeakBufferedBytes": 0xffffffff, "controlRttCount": 1000}
HOST_NATIVE = ("hostCpuPct",)
VIEWER_NATIVE = ("viewerCpuPct", "intervalP99Ms", "visibleAgeP50Ms", "visibleAgeP99Ms",
                 "inputFrameP99Ms", "freezeMaxMs")
HOST_EXTENSIONS = HOST_FLOW + HOST_NATIVE
NATIVE_COLUMNS = FLOW_COLUMNS + HOST_NATIVE + VIEWER_NATIVE
NATIVE_LIMITS = {key: 60000 if key.endswith("Ms") else 6400 for key in HOST_NATIVE + VIEWER_NATIVE}
VIEWER_SCHEMAS = (VIEWER_COLUMNS, SYNC_COLUMNS, FLOW_COLUMNS, NATIVE_COLUMNS)
FULL_EXPORTS = (LATE_COLUMNS, ALLOWED, set(SYNC_COLUMNS), set(FLOW_COLUMNS), set(NATIVE_COLUMNS))
COUNTS = set(INPUT_COUNTS) | set(DRAWABLE_SIZE) | {"frames", "dropped", "ageSamples", "inputSamples", "width", "height", "targetKbps", "rttSamples", "hostSampleId", "hostLateMs",
          "tcpPackets", "tcpRetransmits", "tcpRetransmitBytes", "tcpBufferedBytes", "captureDropped", "captureCoalesced", "presentIntervalSamples"}
COUNTS.update((*SKIP_REASONS, "tcpPeakBufferedBytes", "controlRttCount"))
DECIMAL = re.compile(r"[0-9]+(?:\.[0-9]+)?(?:[eE][+\-]?[0-9]+)?")
PROFILES = {"1440p60", "1440p120", "4k60", "4k120"}
REPLAY_PROFILES = {"wide": {"1440p60", "4k60"}, "tall": {"1600p60", "1600p120"}}
CAPTURE_SETS = tuple(REPLAY_PROFILES.values())
CAPTURE_SIZES = {"1440p60": (2560, 1440), "4k60": (3840, 2160),
                 "1600p60": (2560, 1600), "1600p120": (2560, 1600)}
RETINA_SIZES = {"1600p60": (2560, 1600), "1600p120": (2560, 1600),
                "1964p60": (3024, 1964), "1964p120": (3024, 1964)}
NEAR_SIZES = {"1440p120": (2560, 1440), "1980p120": (3520, 1980), "4k120": (3840, 2160)}
RUN_NAME = re.compile(r"capture[1-9][0-9]*-window|(?:final|retina|near)[1-9][0-9]*-(?:motion|text)"
                      r"|real(?:-[a-z0-9]+)*|sustain(?:-[a-z0-9]+)+"
                      r"|replay[1-9][0-9]?-(?:normal|controlled)-(?P<geometry>tall|wide)-(?:uni|sunshine|adaptive)")


def checked_rows(raw, *, replay=False):
    reader = csv.DictReader(raw.splitlines())
    names = reader.fieldnames or []
    # Preserve older exports but reject partial, duplicated or reordered extensions.
    # Leave the reader's keys intact so missing and explicit false stay distinct.
    if "displaySync" in names:
        if tuple(names) not in VIEWER_SCHEMAS[1:]:
            raise ValueError("Invalid display synchronization schema")
        names = names[:len(VIEWER_COLUMNS)]
    # A loopback transport without an OS TCP handle has no packet counters.
    required = REQUIRED
    if replay and not any(k in names for k in (*TCP_COUNTS, "tcpBufferedBytes")):
        required = REQUIRED.difference(TCP_COUNTS)
    if not required <= set(names) <= ALLOWED or len(names) != len(set(names)):
        raise ValueError("Missing, unknown or duplicate metric columns")
    tail = FEEDBACK
    visible = bool(set(names).intersection(VISIBLE_AGE))
    if "hostLateMs" in names or visible:
        # Both extensions require the full preceding viewer schema. Never
        # read a partial or interleaved visible-age group, even if blank.
        if set(names) != (ALLOWED if visible else LATE_COLUMNS):
            raise ValueError("Incomplete viewer export schema")
        tail += RTT_WINDOW + HOST_TIMING + tuple(INPUT_COUNTS) + DRAWABLE_SIZE + ("hostLateMs",)
        if visible:
            tail += VISIBLE_AGE
    elif set(names).intersection(DRAWABLE_SIZE):
        tail += RTT_WINDOW + HOST_TIMING + tuple(INPUT_COUNTS) + DRAWABLE_SIZE
    elif set(names).intersection(INPUT_COUNTS):
        tail += RTT_WINDOW + HOST_TIMING + tuple(INPUT_COUNTS)
    elif set(names).intersection(HOST_TIMING):
        tail += RTT_WINDOW + HOST_TIMING
    elif set(names).intersection(RTT_WINDOW):
        tail += RTT_WINDOW
    if set(names).intersection(tail) and tuple(names[-len(tail):]) != tail:
        raise ValueError("Partial media feedback schema")
    previous, total, last_host_id = -1, 0, 0
    for row in reader:
        if None in row or None in row.values():
            raise ValueError("Malformed CSV row")
        # Validate every cell, including warmup, before medians or sums can mask errors.
        for key, value in row.items():
            if key in ENUMS:
                if value not in ENUMS[key]:
                    raise ValueError("Unexpected value for " + key)
            elif not value and key not in ("elapsedMs", "intervalMs", "frames"):
                continue
            elif not DECIMAL.fullmatch(value) or not math.isfinite(float(value)) or (
                    key in COUNTS and not value.isdigit()):
                raise ValueError("Invalid value for " + key)
            elif key == "targetKbps" and not 500 <= int(value) <= 160000:
                raise ValueError("Invalid target bitrate")
            elif key in ("mediaAckMs", "mediaAckP95Ms") and float(value) > 30000:
                raise ValueError("Invalid media acknowledgement duration")
            elif key in RTT_WINDOW and float(value) > (64 if key == "rttSamples" else 8000):
                raise ValueError("Invalid RTT sample")
            elif key in INPUT_COUNTS and int(value) > INPUT_COUNTS[key]:
                raise ValueError("Invalid input counter")
            elif key in FLOW_LIMITS and float(value) > FLOW_LIMITS[key]:
                raise ValueError("Invalid flow measurement")
            elif key in NATIVE_LIMITS and (row["transport"] != "metal" or float(value) > NATIVE_LIMITS[key]):
                raise ValueError("Invalid native measurement")
            elif key == "hostIntervalMs" and not 1 <= float(value) <= 60000:
                raise ValueError("Invalid host interval")
            elif key == "hostSampleAgeMs" and float(value) > 2500:
                raise ValueError("Invalid host sample age")
            elif key == "hostLateMs" and (not 1 <= int(value) <= 500 or not all(row[k] for k in HOST_TIMING)):
                raise ValueError("Invalid late host report")
            elif key == "hostSampleId":
                sample_id = int(value)
                if not last_host_id < sample_id <= 2**53 - 1:
                    raise ValueError("Invalid or repeated host sample ID")
                last_host_id = sample_id
        if any(row.get(k) for k in DRAWABLE_SIZE):
            for key, source in zip(DRAWABLE_SIZE, ("width", "height")):
                if not row[key] or not row[source] or not 1 <= int(row[key]) <= min(8192, int(row[source])):
                    raise ValueError("Invalid drawable size")
        if visible and any(row[k] for k in VISIBLE_AGE):
            if (not all(row[k] for k in VISIBLE_AGE) or row["transport"] != "metal" or
                    not row["clockBoundMs"] or float(row["presentFps"] or 0) <= 0 or
                    not all(1 <= int(row[k] or 0) <= 2048 for k in ("ageSamples", "presentIntervalSamples"))):
                raise ValueError("Missing visible age context")
            p95, over50, over100, duration = (float(row[k]) for k in VISIBLE_AGE)
            if not (0 <= p95 <= 10500 and 0 <= over100 <= over50 <= 100 and 0 < duration <= 10000):
                raise ValueError("Invalid visible age metrics")
        end, frames = float(row["elapsedMs"]), int(row["frames"])
        if end <= previous or frames < total or float(row["intervalMs"]) <= 0:
            raise ValueError("Session discontinuity")
        previous, total = end, frames
        yield row


def cadence(rows, warmup, target_fps):
    """Quantiles across sampled intervals, duration share weighted by interval length."""
    if target_fps is not None and (not math.isfinite(target_fps) or target_fps <= 0):
        raise ValueError("Invalid cadence target")
    rates, duration, slow = [], 0.0, 0.0
    # Only a pair of adjacent counter readings measures an interval, even with no warmup.
    for i in range(max(1, warmup), len(rows)):
        ms = float(rows[i]["intervalMs"])
        rate = (int(rows[i]["frames"]) - int(rows[i-1]["frames"])) * 1000 / ms
        if not math.isfinite(rate):
            raise ValueError("Invalid presentation rate")
        rates.append(rate)
        duration += ms
        if target_fps is not None and rate < target_fps * 0.95:
            slow += ms
    return dict(presentFpsP05=round(quantiles(rates, n=20, method="inclusive")[0], 3),
                presentFpsMin=round(min(rates), 3),
                cadenceTargetFps=target_fps if target_fps is not None else "",
                below95TimePct=round(100 * slow/duration, 3) if target_fps is not None else "")


def stats(raw, warmup=2, *, target_fps=None, expected_size=None, replay=False):
    rows = list(checked_rows(raw, replay=replay))
    if not isinstance(warmup, int) or warmup < 0 or len(rows) < warmup + 3:
        raise ValueError("Not a complete native session")
    if expected_size is not None:
        expected = tuple(map(str, expected_size))
        if any((r["width"], r["height"]) != expected for r in rows):
            raise ValueError("Unexpected captured resolution")
    measured = rows[warmup:]
    secs = sum(float(r["intervalMs"]) for r in measured) / 1000
    if not math.isfinite(secs) or secs <= 0:
        raise ValueError("Invalid measurement duration")
    frames = int(measured[-1]["frames"]) - (int(rows[warmup-1]["frames"]) if warmup else 0)
    result = dict(samples=len(rows), seconds=round(secs, 4), frames=frames, presentFps=round(frames/secs, 3))
    for k in RATES:
        valid = [r for r in measured if r[k]]
        weight = "intervalMs"
        if k in HOST_RATES and any(r.get("hostIntervalMs") for r in valid):
            # Empty rows are normal when the two sampling clocks drift. Never
            # splice viewer durations into a host-weighted metric.
            if not all(r["hostIntervalMs"] for r in valid):
                raise ValueError("Inconsistent host intervals for " + k)
            weight = "hostIntervalMs"
        result[k] = round(sum(float(r[k])*float(r[weight]) for r in valid) /
                          sum(float(r[weight]) for r in valid), 3) if valid else ""
    # These are medians of interval means, not quantiles of individual frames.
    for k in TIMES:
        values = [float(r[k]) for r in measured if r[k]]
        result[k] = round(median(values),3) if values else ""
    for k in LAST:
        result[k] = measured[-1].get(k, "")
    if "hostSampleId" in measured[0]:
        # Host reports are consumed once. Only cumulative connection counters
        # can use the last observed value when the viewer ticks again.
        for k in TCP_COUNTS:
            result[k] = next((r[k] for r in reversed(measured) if r.get(k)), "")
    # Only local drop counters have exactly the viewer's sampling boundaries.
    drops = [int(r["dropped"]) for r in measured if r["dropped"]]
    result["viewerDropped"] = sum(drops) if drops else ""
    result.update(cadence(rows, warmup, target_fps))
    if "targetKbps" in measured[0]:
        # Last sampled sender interval, not a session-wide average or percentile.
        # Retain a blank if that interval had no acknowledgement.
        for key in FEEDBACK:
            result[key] = measured[-1][key]
    if "rttSamples" in measured[0]:
        # Preserve the final ten-second snapshot. Do not add overlapping
        # heartbeat counts or compute percentiles of rolling percentiles.
        for key in RTT_WINDOW:
            result[key] = measured[-1][key]
    # Peaks across steady sampling rows. Rolling RTT windows may still include
    # warmup heartbeats. The largest interval P95 is not a session-wide P95.
    for field, peak in (("rttMaxMs", "maxVideoRttMs"), ("transitP95Ms", "maxTransitP95Ms")):
        result[peak] = max((float(r[field]) for r in measured if r.get(field)), default="")
    if VISIBLE_AGE[0] in measured[0]:
        # Closed presentation windows overlap. Keep just the last snapshot,
        # including blanks on a static desktop, without altering older reports.
        for field in VISIBLE_AGE:
            result[field] = measured[-1][field]
    if not all(v=="" or (math.isfinite(float(v)) and float(v)>=0) for v in result.values()):
        raise ValueError("Malformed metrics")
    return result


def target_for(group, profile, details):
    if profile == "desktop":
        return None
    target = 120 if profile.endswith("120") else 60
    # A real display can cap a request. Read negotiated fps, never the reported current fps.
    if group.startswith("real") and "negotiated" not in details:
        return None
    actual = re.search(r"\bfps['\"]?\s*:\s*(\d+)(?=[\s,}]|$)", details.partition("negotiated")[-1])
    if actual:
        return target if int(actual[1]) == target else None
    if "negotiated" in details:
        return None
    return target


def gather(root, groups, out):
    directory = out/"mac-sessions"
    directory.mkdir(parents=True,exist_ok=True)
    results=[]
    for group in groups:
        match = RUN_NAME.fullmatch(group)
        if not match:
            raise ValueError("Unexpected run name")
        logfile = (root/(group+".log")).read_text()
        # The first Sunshine loopback fixture combined stderr and stdout
        # before the harness added an explicit leading newline. Allow only
        # that exact progress prefix, never arbitrary text before a record.
        if match["geometry"] and group.endswith("-sunshine"):
            logfile = re.sub(r"^info VideoToolbox session timeline runs at (?:120 fps for a 60|240 fps for a 120)"
                             r" fps stream(?=(?:1600p120|1600p60|1440p60|4k60) first )", "", logfile, flags=re.M)
        timings = re.findall(r"^(\S+) first (\d+)\b(.*)$", logfile, re.M)
        profiles = {name for name, _, _ in timings}
        sizes, matrices = {}, ()
        geometry = match["geometry"]
        if geometry:
            markers = [s.split() for s in logfile.splitlines() if s.startswith("Loopback test")]
            if (len(markers) != 1 or len(markers[0]) != 4 or markers[0][:3] != ["Loopback", "test", group]
                    or not re.fullmatch(r"1[4-9]|[23][0-9]|40", markers[0][3])):
                raise ValueError("Unexpected loopback test header")
            sizes, matrices = CAPTURE_SIZES, (REPLAY_PROFILES[geometry],)
        elif group.startswith("capture"):
            sizes, matrices = CAPTURE_SIZES, CAPTURE_SETS
        elif group.startswith("near"):
            sizes, matrices = NEAR_SIZES, (set(NEAR_SIZES),)
        elif group.startswith("retina"):
            sizes, matrices = RETINA_SIZES, (set(RETINA_SIZES),)
        if not profiles or len(profiles) != len(timings):
            raise ValueError("Incomplete test "+group)
        if sizes:
            files = {path.stem for path in (root/group).glob("*.csv")}
            if profiles not in matrices or profiles != files:
                raise ValueError("Unexpected display profiles")
        elif (group.startswith("final") and profiles != PROFILES) or not profiles <= (PROFILES | {"desktop"}):
            raise ValueError("Unexpected test profiles")
        verified = []
        for profile, ms, details in timings:
            if (geometry or group.startswith(("retina","near"))) and "negotiated" in details:
                fields = re.findall(r"\b(width|height|fps)['\"]?\s*:\s*(\d+)(?=[\s,}]|$)",
                                    details.partition("negotiated")[-1])
                expected = dict(width=sizes[profile][0], height=sizes[profile][1],
                                fps=120 if profile.endswith("120") else 60)
                if any(int(value) != expected[key] for key, value in fields):
                    raise ValueError("Negotiated format does not match profile")
            raw = (root/group/(profile+".csv")).read_text()
            metrics = stats(raw, target_fps=target_for(group, profile, details),
                            expected_size=sizes.get(profile), replay=bool(geometry))
            # Large window comparisons must use the actual Metal texture,
            # not just the encoded input. Keep historical rows blank.
            if group.startswith(("capture", "retina", "near")):
                draw = re.findall(r"^Metal drawable " + re.escape(profile) + r" (\d+)x(\d+)$", logfile, re.M)
                if group.startswith("near") and not draw:
                    raise ValueError("Missing Metal size for large-window comparison")
                if draw:
                    stable = list(csv.DictReader(raw.splitlines()))[2:]
                    actual = {(r.get("drawableWidth"), r.get("drawableHeight")) for r in stable}
                    if len(draw) != 1 or actual != {draw[0]}:
                        raise ValueError("Inconsistent Metal output dimensions")
                    metrics["drawableWidth"], metrics["drawableHeight"] = draw[0]
            row = dict(group=group, profile=profile, firstMs=int(ms), **metrics)
            verified.append((profile, raw, row))
        # Export only after every profile in the group passed validation.
        for profile, raw, row in verified:
            (directory/(group+"-"+profile+".csv")).write_text(raw)
            results.append(row)
    with (out/"mac-lan.csv").open("w", newline="") as stream:
        # Historical runs predate feedback. A mixed archive needs the union
        # even when the first group contains only the older column set.
        columns = list(dict.fromkeys(k for result in results for k in result))
        writer = csv.DictWriter(stream, fieldnames=columns, lineterminator="\n")
        writer.writeheader()
        writer.writerows(results)
    for row in results:
        print(*(row[k] for k in ("group","profile","width","height","presentFps","frameAgeMs","frameAgeP95Ms",
                                  "inputFrameMs","inputFrameP95Ms","tcpRetransmits","viewerDropped")))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("groups", nargs="+")
    config = parser.parse_args()
    gather(config.root, config.groups, config.out)
