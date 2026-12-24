"""Alternate two actual Metal render paths. Only synthetic pixel buffers are submitted."""
import argparse
import csv
import math
import os
from pathlib import Path
import re
import statistics
import subprocess

# Width -> (input height, required SDL and Metal texture dimensions).
RETINA = {2560: (1600, 2560, 1600), 3024: (1964, 2560, 1662)}


def metrics(path, fps, seconds):
    with path.open() as f:
        reader = csv.DictReader(f)
        if reader.fieldnames != ["id", "due_us", "start_us", "shown_us"]:
            raise ValueError("Invalid frame columns")
        rows = []
        for i, row in enumerate(reader, 1):
            if None in row or any(not value or not value.isascii() or not value.isdecimal()
                                  for value in row.values()):
                raise ValueError("Invalid frame counter")
            values = {key: int(value) for key, value in row.items()}
            if (values["id"] != i or not values["start_us"] or
                    (values["shown_us"] and values["shown_us"] < values["start_us"]) or
                    (rows and (rows[-1]["due_us"] >= values["due_us"] or
                               rows[-1]["start_us"] > values["start_us"]))):
                raise ValueError("Invalid frame order")
            rows.append(values)
    if len(rows) != fps*seconds:
        raise ValueError("Truncated renderer run")
    timed = rows[fps:]
    shown = [row for row in timed if row["shown_us"]]
    if not shown:
        raise ValueError("No steady presentations")

    def timing(field):
        data = sorted((r["shown_us"]-r[field])/1000 for r in shown)
        return round(statistics.median(data), 3), round(data[math.ceil(len(data)*.95)-1], 3)

    p50, p95 = timing("start_us")
    wall50, wall95 = timing("due_us")
    duration = max(seconds-1, (timed[-1]["start_us"]-timed[0]["start_us"])/1_000_000+1/fps)
    return dict(shown=len(shown), missed=len(timed)-len(shown), fps=round(len(shown)/duration,3),
                p50=p50, p95=p95, scheduled50=wall50, scheduled95=wall95)


def retina_geometry(log, width):
    sdl = re.findall(r"^Drawable ([0-9]+)x([0-9]+), panel max [0-9]+ Hz$", log, re.M)
    textures = re.findall(r"^Verified texture ([0-9]+)x([0-9]+) for ([0-9]+)x([0-9]+)$", log, re.M)
    if len(sdl) != 1 or len(textures) != 1 or width not in RETINA:
        raise ValueError("Missing or ambiguous drawable geometry")
    height, out_w, out_h = RETINA[width]
    if (tuple(map(int, sdl[0])) != (out_w, out_h) or
            tuple(map(int, textures[0])) != (out_w, out_h, width, height)):
        raise ValueError("Incomparable SDL or Metal dimensions")
    return dict(height=height, drawableWidth=out_w, drawableHeight=out_h)


def main(args):
    if args.retina and args.sync != "direct":
        raise ValueError("Retina comparison requires direct presentation")
    env = os.environ.copy()
    if args.retina:
        for name in ("UR_BIG", "UR_MOTION"):
            env.pop(name, None)
    args.out.mkdir(exist_ok=False)
    # A partial pair, wrong texture size or unavailable steady interval must
    # not leave a successful-looking summary. Preserve frame CSVs and logs.
    pending = args.out/"summary.partial"
    with pending.open("x", newline="") as summary:
        writer = None
        for r in range(args.rounds):
            for w in (RETINA if args.retina else (2560, 3840)):
                for fps in (60, 120):
                    for app in (["moonlight","uni"] if r%2==0 else ["uni","moonlight"]):
                        name = f"{r+1}-{w}-{fps}-{args.sync}-{app}"
                        csvfile, logfile = args.out/(name+".csv"), args.out/(name+".log")
                        cmd = ["./present",app,args.sync,str(w),str(fps),str(args.seconds)]
                        if args.retina:
                            cmd.append("--retina")
                        with csvfile.open("x") as data, logfile.open("x") as logs:
                            subprocess.run(cmd, timeout=args.seconds+20, stdout=data, stderr=logs,
                                           env=env, check=True)
                        row = dict(run=r+1,width=w,target=fps,mode=args.sync,app=app)
                        row.update(metrics(csvfile,fps,args.seconds))
                        if args.retina:
                            row.update(retina_geometry(logfile.read_text(), w))
                        if writer is None:
                            writer = csv.DictWriter(summary,fieldnames=row.keys(),lineterminator="\n")
                            writer.writeheader()
                        writer.writerow(row)
                        summary.flush()
                        print(name,row["fps"],row["p50"],row["p95"],flush=True)
    pending.rename(args.out/"summary.csv")


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("out",type=Path)
    parser.add_argument("--rounds",type=int,choices=range(1,7),default=4)
    parser.add_argument("--seconds",type=int,choices=range(3,16),default=6)
    parser.add_argument("--sync",choices=("sync","direct"),default="direct")
    parser.add_argument("--retina",action="store_true",help="2560x1600 and 3024x1964, direct Metal")
    args=parser.parse_args()
    if args.retina and args.sync!="direct":
        parser.error("--retina requires --sync direct")
    main(args)
