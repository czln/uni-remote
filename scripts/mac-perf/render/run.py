"""Alternate two actual Metal render paths. Only synthetic pixel buffers are submitted."""
import argparse
import csv
import math
from pathlib import Path
import statistics
import subprocess
import sys

def metrics(path,fps,seconds):
    with path.open() as f:
        rows=[{k:int(v) for k,v in r.items()} for r in csv.DictReader(f)]
    if len(rows)!=fps*seconds:
        raise ValueError("Truncated renderer run")
    timed=rows[fps:]
    shown=[row for row in timed if row["shown_us"]]
    def timing(field):
        data=sorted((r["shown_us"]-r[field])/1000 for r in shown)
        return (round(statistics.median(data),3),round(data[math.ceil(len(data)*.95)-1],3))
    p50,p95=timing("start_us")
    wall50,wall95=timing("due_us")
    duration=max(seconds-1, (timed[-1]["start_us"]-timed[0]["start_us"])/1_000_000+1/fps)
    return dict(shown=len(shown),missed=len(timed)-len(shown),fps=round(len(shown)/duration,3),
                p50=p50,p95=p95,scheduled50=wall50,scheduled95=wall95)

def main(args):
    args.out.mkdir(exist_ok=False)
    with (args.out/"summary.csv").open("w") as summary:
        writer=None
        for r in range(args.rounds):
            for w,fps in [(2560,60),(2560,120),(3840,60),(3840,120)]:
                for app in (["moonlight","uni"] if r%2==0 else ["uni","moonlight"]):
                    name=f"{r+1}-{w}-{fps}-{args.sync}-{app}"
                    csvfile=args.out/(name+".csv")
                    with csvfile.open("w") as data,(args.out/(name+".log")).open("w") as logs:
                        subprocess.run(["./present",app,args.sync,str(w),str(fps),str(args.seconds)],
                                       timeout=args.seconds+20,stdout=data,stderr=logs,check=True)
                    row=dict(run=r+1,width=w,target=fps,mode=args.sync,app=app)
                    row.update(metrics(csvfile,fps,args.seconds))
                    if writer is None:
                        writer=csv.DictWriter(summary,fieldnames=row.keys())
                        writer.writeheader()
                    writer.writerow(row)
                    summary.flush()
                    print(name,row["fps"],row["p50"],row["p95"],flush=True)

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("out",type=Path)
    parser.add_argument("--rounds",type=int,choices=range(1,7),default=4)
    parser.add_argument("--seconds",type=int,choices=range(3,16),default=6)
    parser.add_argument("--sync",choices=("sync","direct"),default="direct")
    main(parser.parse_args())
