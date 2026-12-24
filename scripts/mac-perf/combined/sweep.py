"""Predefined 251 ms hold experiment. All timestamps are local, in us."""
import argparse
import csv
from pathlib import Path
import re
import statistics
import subprocess
import os

from runpy import run_path
from visible_age import visible_age

# The parent directory also contains an unrelated historical run.py.
base=run_path(str(Path(__file__).with_name("run.py")))
records,csv_text,HEADER,START,END=(base[k] for k in ("records","csv_text","HEADER","START","END"))

COUNTERS=re.compile(r"^BURST holds=([0-9]{1,5}) coalesced=([0-9]{1,5}) expired=([0-9]{1,5}) pending=([01])$",re.M)
ARMS={"A":("uni","uni"),"B":("sunshine","moonlight"),"C":("burst","uni")}


def plan():
    # Each 120 fps variant appears twice in each within-block position.
    # No mode changes while comparing the arms of a block.
    for i,shape in enumerate(("1600","4k")):
        fast=["ABC","CBA","BCA","ACB","CAB","BAC"]
        slow=["AB","BA","BA","AB"]
        control=["AC","CA"]
        for cond,rate,blocks in (("normal",120,control),("swept",120,fast),("swept",60,slow)):
            for block in (blocks[::-1] if i else blocks):
                for arm in block:
                    yield (*ARMS[arm],cond,shape,rate)


def metadata(log,arm):
    matches=HEADER.findall(log)
    if log.count("COMBINED ")!=1 or len(matches)!=1:
        raise ValueError("Missing completion")
    info=HEADER.search(log)[0]+"\n"
    hits=COUNTERS.findall(log)
    if len(hits)!=int(arm=="burst") or log.count("BURST ")!=len(hits):
        raise ValueError("Wrong instrumentation")
    if hits:
        total,skips,timeouts,remaining=map(int,hits[0])
        if total!=skips+timeouts+remaining or total>4096:
            raise ValueError("Inconsistent holds")
        info+=COUNTERS.search(log)[0]+"\n"
    return info


def analyze(raw,info,case):
    if metadata(info,case[0])!=info:
        raise ValueError("Unrecognized completion")
    result=records(raw,info,case)
    matches=COUNTERS.findall(info)
    counts=list(map(int,matches[0])) if matches else [""]*4
    result.update(dict(zip(("holds","merges","timeouts","pending"),counts)))
    # For duplicate presentation microseconds use the earliest captured source,
    # consistent with records(). Keep the preceding hold at the warmup cut.
    points=[]
    for r in csv.DictReader(raw.splitlines()):
        t,c=int(r['shownUs']),int(r['captureUs'])
        if not points or t!=points[-1][0]:
            points.append((t,c))
    for k,v in visible_age(points,START,END).items():
        result['held'+k[0].upper()+k[1:]]=round(v,6)
    if case[2]=="swept":
        if result['freshSamples']!=54:
            raise ValueError("Missing recovery observation")
        # The first newly presented image at or after each scheduled
        # reopening. This is not the image visible at the moment of reopening.
        pairs=[next((t,c) for t,c in points if t>=r)+(r,)
               for r in range(8*251000,END,251000) if not 6000000<=r<=6360000]
        if len(pairs)!=54: raise ValueError("Wrong timing windows")
        result.update(staleAtOpen=sum(c<r for t,c,r in pairs),
                      firstCaptureBeforeMs=statistics.median(r-c for t,c,r in pairs)/1000,
                      firstVisibleAfterMs=statistics.median(t-r for t,c,r in pairs)/1000)
    else:
        result.update(staleAtOpen="",firstCaptureBeforeMs="",firstVisibleAfterMs="")
    return result


def summary(items):
    names=("encoder","renderer","scenario","profile","fps")
    if [tuple(item[k] for k in names) for item in items]!=list(plan()):
        raise ValueError("Wrong trial order or missing rows")
    result=[]
    for cond in dict.fromkeys(plan()):
        batch=[r for r in items if tuple(r[k] for k in names)==cond]
        out=dict(zip(names,cond))
        out["repeats"]=len(batch)
        for field in ("presentFps","ageP50","ageP95","intervalP95","freshP95","freshAfterLong",
                      "heldMeanMs","heldP50Ms","heldP95Ms","heldP99Ms","heldOver50Pct","heldOver100Pct",
                      "firstCaptureBeforeMs","firstVisibleAfterMs","holds","merges","timeouts","staleAtOpen"):
            values=[r[field] for r in batch if r[field]!=""]
            if values and len(values)!=len(batch): raise ValueError("Missing results")
            out[field]=round(statistics.median(values),5) if values else ""
        result.append(out)
    return result


def run(root,check=False):
    if not check:
        if not all(Path(b).is_file() and not Path(b).is_symlink() and os.access(b,os.X_OK)
                   for b in ("uni","sunshine","burst")):
            raise ValueError("Build the separate 251 ms experiment first. See the measurements archive.")
        root.mkdir(parents=True,exist_ok=False)
    rows=[]
    for n,case in enumerate(plan(),1):
        binary,renderer,scenario,shape,fps=case
        tag=f"{n:02d}-{binary}-{renderer}-{scenario}-{shape}-{fps}"
        raw=root/(tag+".csv")
        info=root/(tag+".txt")
        if not check:
            print("Trial",tag,flush=True)
            log=root/(tag+".log")
            with log.open("x") as err,raw.open("x") as out:
                subprocess.run(["./"+binary,renderer,scenario,str(fps),shape],
                               stdout=out,stderr=err,check=True,timeout=39)
            with info.open("x") as fp:
                fp.write(metadata(log.read_text(),binary))
        row=analyze(raw.read_text(),info.read_text(),case)
        rows.append(dict(trial=n,**row))
        if not check:
            print(*(row[k] for k in ("presentFps","ageP95","heldP95Ms","freshP95","merges")),flush=True)
    matched=summary(rows)
    for name,items in [("trials.csv",rows),("summary.csv",matched)]:
        target=root/name
        data=csv_text(items)
        if check:
            if target.read_text()!=data: raise ValueError("Mismatched "+name)
        else:
            with target.open("x") as fp: fp.write(data)
    print("Verified",len(rows),"trials and",len(matched),"groups")


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("directory",type=Path)
    p.add_argument("--check",action="store_true")
    args=p.parse_args()
    os.umask(0o077)
    run(args.directory,args.check)
