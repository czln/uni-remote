"""Time-align developer ICMP reply times with the application viewer's intervals."""
import argparse
import csv
import math
from pathlib import Path
import re
from runpy import run_path
import sys

lan=run_path(str(Path(__file__).with_name("lan-results.py")))
checked_rows=lan["checked_rows"]
FIELDS=("ordinal","replyElapsedMs","rttMs")
NAME=re.compile(r"(capture[1-9]\d*-window)-(1440p60|4k60|1600p60|1600p120)\.csv")


def observations(raw):
    reader=csv.DictReader(raw.splitlines())
    if tuple(reader.fieldnames or ())!=FIELDS:
        raise ValueError("Unexpected echo columns")
    ids=set()
    replies=[]
    for r in reader:
        if None in r or not all(re.fullmatch(r"[0-9]{1,5}(?:\.[0-9]{1,6})?", r[k] or "") for k in FIELDS):
            raise ValueError("Invalid anonymous echo")
        if not r["ordinal"].isdigit():
            raise ValueError("Non-integer sequence")
        seq,t,ms=int(r["ordinal"]),float(r["replyElapsedMs"]),float(r["rttMs"])
        if seq in ids or seq>=450 or t>53000 or ms>5000:
            raise ValueError("Invalid counter or timing")
        ids.add(seq)
        replies.append((t,ms))
    return replies


def windows(samples,replies,offset=0):
    # Native viewer statistics are posted 80 ms after reading the counters.
    # These boundaries are approximate: the IPC and clock read are separate.
    # Use consecutive ends rather than rounding to a nominal one-second epoch.
    for prev,row in zip(samples[1:],samples[2:]):
        start=float(prev["elapsedMs"])-80+offset
        end=float(row["elapsedMs"])-80+offset
        if end<=start:
            raise ValueError("Session time not increasing")
        rates=(int(row["frames"])-int(prev["frames"]))*1000/float(row["intervalMs"])
        rtts=sorted(ms for t,ms in replies if start<t<=end)
        if rates<0 or not math.isfinite(rates):
            raise ValueError("Invalid frame counters")
        result=dict(startMs=start,endMs=end,presentFps=round(rates,3),transitP95Ms=row["transitP95Ms"],
                    echoSamples=len(rtts),echoOver20Ms=sum(t>20 for t in rtts) if rtts else "",
                    echoMaxMs=max(rtts) if rtts else "")
        yield result


def aligned(frames,echoes,profile,offset=0):
    if not echoes or len(frames)<5 or profile not in lan["CAPTURE_SIZES"]:
        raise ValueError("Insufficient samples or unknown profile")
    columns=set(frames[0])
    if columns not in (*lan["FULL_EXPORTS"],lan["LATE_COLUMNS"]-{"hostLateMs"}):
        raise ValueError("Unexpected window timing schema")
    for row in frames:
        if (set(row)!=columns or row["transport"]!="metal" or
                (int(row["width"]),int(row["height"]))!=lan["CAPTURE_SIZES"][profile] or
                not all(row[k] for k in lan["DRAWABLE_SIZE"])):
            raise ValueError("Unexpected window size or timing schema")
    stats=list(windows(frames,echoes,offset))
    if not any(r["echoSamples"] for r in stats):
        raise ValueError("No overlapping steady interval")
    return stats


def matched(folder,offset=0,followup=False,animation=False):
    if followup and animation:
        raise ValueError("Select a single experiment")
    name="mac-echo-animation" if animation else "mac-echo-followup" if followup else "mac-echo"
    sources=sorted((folder/name).glob("*.csv"))
    if not sources:
        raise ValueError("No paired echoes")
    for path in sources:
        m=NAME.fullmatch(path.name)
        if not m:
            raise ValueError("Unexpected session name")
        session=(folder/"mac-sessions"/path.name).read_text()
        frames=list(checked_rows(session))
        echoes=observations(path.read_text())
        for row in aligned(frames,echoes,m[2],offset):
            yield dict(group=m[1],profile=m[2],**row)


if __name__=="__main__":
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("docs",type=Path)
    cli.add_argument("--offset",type=int,choices=(-50,0,50),default=0)
    group=cli.add_mutually_exclusive_group()
    group.add_argument("--animation",action="store_true",help="use the 120 Hz Core Animation window series")
    group.add_argument("--followup",action="store_true",help="use the separate 0.4.5 encoder comparisons")
    config=cli.parse_args()
    data=list(matched(config.docs,config.offset,config.followup,config.animation))
    writer=csv.DictWriter(sys.stdout,fieldnames=list(data[0]),lineterminator="\n")
    writer.writeheader()
    writer.writerows(data)
