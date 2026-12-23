"""HEVC throughput and rate control probes against the same procedural source."""
import argparse
import csv
import os
from pathlib import Path
import subprocess
from run import summarize, quality

METHODS = [
    ("reference", {}),
    ("speed", {"UR_TEST_SPEED_HINT":"1"}),
    ("speed-real-timebase", {"UR_TEST_SPEED_HINT":"1", "UR_TEST_SPEED":"1"}),
    ("speed-short-timebase", {"UR_TEST_SPEED_HINT":"1", "UR_TEST_SPEED":"3"}),
    ("real-time", {"UR_TEST_RTC":"1"}),
    ("short-delay", {"UR_TEST_DELAY_LIMIT":"1"}),
    ("more-credit", {"UR_TEST_WAIT":"85"}),
    ("short-timebase", {"UR_TEST_SPEED":"3"}),
]


def main(args):
    out = args.out
    out.mkdir(parents=True,exist_ok=False)
    os.environ["UR_MOTION"]="1"
    with (out/"summary.csv").open("w",newline="") as summary:
        writer=None
        for n in range(1,args.rounds+1):
            for name,env in METHODS[::1 if n%2 else -1]:
                if args.short and name not in ("reference","speed","short-timebase"):
                    continue
                params=["hevc","3840","2160",str(args.fps),("100000" if args.fps==120 else "60000"),str(args.seconds)]
                path,stream=out/f"{n}-{name}.csv",out/f"{n}-{name}.hevc"
                options={key:v for key,v in os.environ.items() if not key.startswith("UR_TEST_")}
                options.update(env)
                with path.open("w") as f,(out/"messages.log").open("a") as log:
                    rc=subprocess.run([args.program,"uni",*params,stream],stderr=log,stdout=f,env=options,timeout=35).returncode
                if rc!=0:
                    print(n,name,"unavailable",rc,flush=True)
                    stream.unlink(missing_ok=True)
                    continue
                row=dict(run=n,mode=name,target=args.fps,**summarize(path,args.fps,args.seconds))
                row["psnr_db"]=quality(args.program,params,path,stream)
                stream.unlink()
                if not writer:
                    writer=csv.DictWriter(summary,fieldnames=row.keys(),lineterminator="\n")
                    writer.writeheader()
                writer.writerow(row)
                summary.flush()
                print(n,name,row["fps"],row["p50_ms"],row["p95_ms"],row["mbps"],row["psnr_db"],flush=True)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("program",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--fps",type=int,choices=(60,120),default=120)
    parser.add_argument("--seconds",type=int,choices=range(4,11),default=5)
    parser.add_argument("--rounds",type=int,choices=range(1,5),default=1)
    parser.add_argument("--short",action="store_true")
    main(parser.parse_args())
