"""Summarize the fixed-rate in-flight credit experiment, synthetic traces only."""
import argparse
import csv
import math
from pathlib import Path
import re
import statistics
import sys

FIELDS = ("captureUs", "receivedUs", "decodedUs", "submittedUs", "shownUs")
MAP = {"tall": ("1600p60", "1600p120"), "wide": ("1440p60", "4k60")}
START, END = 2_000_000, 16_000_000
LONG_PAUSE_END = 6_360_000


def p95(samples):
    return sorted(samples)[math.ceil(len(samples)*.95)-1]


def summarize(frames, fps, controlled=True, *, every=250000):
    if every not in (250000,251000):
        raise ValueError("Unsupported hold interval")
    # Extra frames past 16 seconds are used only to resolve the last recovery.
    if fps not in (60, 120) or not 1 <= len(frames) < 8192:
        raise ValueError("Incomplete trace")
    parsed = []
    for row in frames:
        if tuple(row) != FIELDS or any(not re.fullmatch(r"[0-9]{1,8}", v or "") for v in row.values()):
            raise ValueError("Invalid relative timestamp")
        capture, received, decoded, submitted, shown = [int(row[key]) for key in FIELDS]
        if not (capture<=received<=decoded<=submitted<=60_000_000 and decoded<=shown<=60_000_000):
            raise ValueError("Invalid timestamp order")
        parsed.append((shown, capture))
    points = sorted(parsed)
    if points[0][0] >= START or points[-1][0] < END:
        raise ValueError("Incomplete trace duration")
    measured = [(s, c) for s,c in points if START<=s<END]
    if len(measured)<2:
        raise ValueError("No steady measurements")
    ages = [(s-c)/1000 for s,c in measured]
    gaps = [(b[0]-a[0])/1000 for a,b in zip(measured,measured[1:])]
    slow = [gap for gap in gaps if gap > 2_000/fps]
    result = dict(presentFps=1000000*len(ages)/(END-START), ageP50=statistics.median(ages),
                  ageP95=p95(ages), ageMax=max(ages), intervalP95=p95(gaps), intervalMax=max(gaps),
                  overTwoPeriods=len(slow), overTwoPeriodsMs=sum(slow), freshP50="", freshP95="",
                  freshAfterLong="", freshSamples="", missedNextBlock="")
    if controlled:
        def fresh_at(resume):
            # Require capture after the queue reopens; returning an old queued
            # frame cannot satisfy this recovery measurement.
            for shown,captured in points:
                if captured>=resume:
                    return (shown-resume)/1000
            raise ValueError("Recovery observation missing")

        # Every 250ms except the overlapping block and the opening with
        # only 40ms of availability before the long stall starts.
        short = [fresh_at(resume) for resume in range(((START+every-1)//every)*every,END,every)
                 if not 6000000<=resume<=LONG_PAUSE_END]
        result.update(freshP50=statistics.median(short), freshP95=p95(short),
                      freshAfterLong=fresh_at(LONG_PAUSE_END), freshSamples=len(short),
                      missedNextBlock=sum(d>=(every-65000)/1000 for d in short))
    return {k:round(v,3) if isinstance(v,float) else v for k,v in result.items()}


def collect(root, runs):
    group = re.compile(r"replay([1-9][0-9]?)-(normal|controlled)-(tall|wide)-uni")
    if not runs or len(set(runs))!=len(runs):
        raise ValueError("Expected distinct experiments")
    output=[]
    for key in runs:
        m=group.fullmatch(key)
        if not m:
            raise ValueError("Unknown experiment")
        run, scenario, geometry=m.groups()
        # Public data archives keep only a numeric experiment manifest.
        manifest=root/key/"conditions.txt"
        log=(manifest if manifest.is_file() else root/(key+".log")).read_text()
        settings=re.findall(r"^Conditions ([0234579]) ([01]) ([01])$",log,re.M)
        if len(settings)!=1 or log.count("Loopback test "+key+" 16\n")!=1:
            raise ValueError("Missing run settings")
        cap,vt,reverse=map(int,settings[0])
        expected=MAP[geometry][::-1] if reverse else MAP[geometry]
        records=re.findall(r"^Trace (\w+) (\d+) setup-ms ([0-9]+\.[0-9]+)$",log,re.M)
        if tuple(row[0] for row in records)!=expected:
            raise ValueError("Unexpected profile order")
        for name,count,slack in records:
            fps=120 if name.endswith("120") else 60
            with (root/key/"trace"/(name+".csv")).open() as f:
                frames=list(csv.DictReader(f))
            if len(frames)!=int(count) or not 0<=float(slack)<=2:
                raise ValueError("Uncertain time anchor or missing frames")
            result = summarize(frames,fps,scenario=="controlled")
            output.append(dict(run=int(run),scenario=scenario,profile=name,slots=cap or (5 if fps==120 else 3),
                               includesVT=vt,reverse=reverse,setupMs=float(slack),**result))
    return output


if __name__=="__main__":
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("root",type=Path)
    cli.add_argument("groups",nargs="+")
    opts=cli.parse_args()
    rows=collect(opts.root,opts.groups)
    writer=csv.DictWriter(sys.stdout,fieldnames=list(rows[0]),lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
