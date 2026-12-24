"""A same-clock, synthetic component comparison. No application or peer data."""
import argparse
import csv
import io
import math
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from credit_results import summarize, FIELDS, START, END
from drawable_results import timeline

SHAPES = {"4k":(3840,2160,2560,1440), "1600":(2560,1600,2560,1600)}
CONDITIONS = ("normal","controlled")
HEADER = re.compile(r"^COMBINED encoder=(uni|sunshine|burst) renderer=(uni|moonlight) "
                    r"scenario=(normal|controlled|swept) profile=(1600|4k) fps=(60|120) "
                    r"drawable=([0-9]+)x([0-9]+) decoded=(\d+) frames=(\d+)$", re.M)


def schedule(focus=False):
    # Two runs of each arm. Within each case, invert start order in
    # the second pair. Also compare single substitutions at 1600p120.
    pair = (("uni","uni"), ("sunshine","moonlight"))
    if focus:
        # Separate follow-up on tail latency after regular short holds.
        # Keep the original two repetitions and these four disjoint.
        for order in (pair,pair[::-1],pair[::-1],pair):
            for enc,renderer in order:
                yield enc,renderer,"controlled","1600",120
        return
    single = (("sunshine","uni"), ("uni","moonlight"))
    for i,(shape,fps) in enumerate([("1600",120),("4k",60),("1600",60),("4k",120)]):
        for j,scenario in enumerate(CONDITIONS):
            arms = pair + single if (shape,fps)==("1600",120) else pair
            arms = arms[::-1] if (i+j)%2 else arms
            for order in (arms,arms[::-1]):
                for enc,renderer in order:
                    yield enc,renderer,scenario,shape,fps


def records(raw, report, condition):
    labels = HEADER.findall(report)
    if len(labels)!=1 or report.count("COMBINED ")!=1:
        raise ValueError("No unique completion metadata")
    enc,renderer,scenario,shape,fps,w,h,decoded,shown=labels[0]
    fps,w,h,decoded,shown=map(int,(fps,w,h,decoded,shown))
    width,height,target_w,target_h=SHAPES[shape]
    if (enc,renderer,scenario,shape,fps)!=condition or (w,h)!=(target_w,target_h):
        raise ValueError("Mismatched trial or drawing geometry")
    if len(raw)>512*1024 or not 1<=shown<=decoded<=4096:
        raise ValueError("Invalid frame counts or length")
    reader=csv.DictReader(raw.splitlines())
    data=list(reader)
    if tuple(reader.fieldnames or ())!=FIELDS or len(data)!=shown:
        raise ValueError("Incomplete trace")
    # Validation here also checks every integer, capture/arrival/decode
    # order, time range, steady coverage, and recovery observation.
    every=251000 if scenario=="swept" else 250000
    summarize(data, fps, scenario!="normal",every=every)
    observed=set()
    unique=[]
    for r in data:
        c,received,done,submit,present=[int(r[k]) for k in FIELDS]
        if c in observed or present<submit or present>16400000:
            raise ValueError("Duplicate source or invalid presentation")
        observed.add(c)
        latest=int(unique[-1]["shownUs"]) if unique else -1
        if present<latest:
            raise ValueError("Out of order")
        if present!=latest:
            unique.append(r)
    stats=summarize(unique,fps,scenario!="normal",every=every)
    counts=timeline(data,fps)
    result=dict(encoder=enc,renderer=renderer,scenario=scenario,profile=shape,fps=fps,width=width,height=height,
                drawableWidth=w,drawableHeight=h,decoded=decoded,shown=shown,**counts,**stats)
    if abs(stats["presentFps"]-counts["distinctTimes"]*1e6/(END-START))>.00051:
        raise ValueError("Inconsistent presentation timeline")
    for start,end,key in [("captureUs","receivedUs","captureToReceive"),("receivedUs","decodedUs","decode"),
                          ("decodedUs","submittedUs","dispatch"),("submittedUs","shownUs","presentWait")]:
        values=sorted((int(r[end])-int(r[start]))/1000 for r in unique if START<=int(r["shownUs"])<END)
        result[key+"P50"]=round(statistics.median(values),4)
        result[key+"P95"]=values[math.ceil(len(values)*.95)-1]
    return result


def aggregate(rows,focus=False):
    expected=list(schedule(focus))
    repeats=4 if focus else 2
    if [tuple(r[k] for k in ("encoder","renderer","scenario","profile","fps")) for r in rows]!=expected:
        raise ValueError("Incomplete sequence")
    groups={}
    for row in rows:
        k=tuple(row[n] for n in ("encoder","renderer","scenario","profile","fps"))
        groups.setdefault(k,[]).append(row)
    result=[]
    for variants in groups.values():
        r=variants[0]
        if len(variants)!=repeats:
            raise ValueError("Wrong repetition count")
        summary={k:r[k] for k in ("encoder","renderer","scenario","profile","fps","width","height","drawableWidth","drawableHeight")}
        for key in ("presentFps","ageP50","ageP95","intervalP95","freshP50","freshP95",
                    "freshAfterLong","captureToReceiveP95","decodeP95","presentWaitP95"):
            values=[x[key] for x in variants if x[key]!=""]
            if values and len(values)!=repeats:
                raise ValueError("Incomplete measurements")
            summary[key]=round(statistics.median(values),4) if values else ""
        result.append(summary)
    return result


def csv_text(data):
    out=io.StringIO()
    writer=csv.DictWriter(out,fieldnames=list(data[0]),lineterminator="\n")
    writer.writeheader()
    writer.writerows(data)
    return out.getvalue()


def run(out, check_only,focus=False):
    if not check_only:
        out.mkdir(parents=True,exist_ok=False)
    samples=[]
    for trial, condition in enumerate(schedule(focus),1):
        enc,renderer,scenario,shape,fps=condition
        name=f"{trial:02d}-{enc}-{renderer}-{scenario}-{shape}-{fps}"
        path=out/(name+".csv")
        info=out/(name+".txt")
        if not check_only:
            print("Trial",name,flush=True)
            with path.open("x") as data, (out/(name+".log")).open("x") as log:
                subprocess.run(["./"+enc,renderer,scenario,str(fps),shape],stdout=data,stderr=log,check=True,timeout=39)
            log=(out/(name+".log")).read_text()
            matches=HEADER.findall(log)
            if len(matches)!=1 or log.count("COMBINED ")!=1:
                raise ValueError("Missing completion record")
            info.write_text(HEADER.search(log)[0]+"\n")
        row=records(path.read_text(),info.read_text(),condition)
        samples.append(dict(trial=trial,**row))
        if not check_only:
            print(row["presentFps"],row["ageP50"],row["ageP95"],row["freshP95"],flush=True)
    summary=aggregate(samples,focus)
    for filename,series in [("trials.csv",samples),("summary.csv",summary)]:
        data=csv_text(series)
        if check_only:
            if (out/filename).read_text()!=data:
                raise ValueError("Summary mismatch")
        else:
            with (out/filename).open("x") as target:
                target.write(data)
    print(f"Verified {len(samples)} trials and {len(summary)} matched summaries")


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("output",type=Path)
    p.add_argument("--check",action="store_true")
    p.add_argument("--repeat-high",action="store_true",
                   help="Separate 1600p120 delay follow-up in ABBA BAAB order")
    a=p.parse_args()
    os.umask(0o077)
    run(a.output,a.check,a.repeat_high)
