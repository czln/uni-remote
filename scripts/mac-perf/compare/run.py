"""Run on the same Apple Silicon host as the two encoders. No screen or LAN access."""
import argparse
import csv
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from statistics import median

PROFILES = [(2560,1440,60,40000), (2560,1440,120,60000),
            (3840,2160,60,60000), (3840,2160,120,100000)]
RETINA = [(2560,1600,60,40000), (2560,1600,120,60000),
          (3024,1964,60,60000), (3024,1964,120,100000)]


def summarize(path, fps, seconds):
    with path.open() as f:
        rows = [{k: int(v) for k, v in row.items()} for row in csv.DictReader(f)]
    if len(rows) != fps * seconds:
        raise ValueError("Incomplete source record")
    start = rows[0]["due_us"] + 1_000_000
    stop = start + (seconds-1)*1_000_000
    steady = rows[fps:]
    good = [r for r in steady if r["ready_us"]]
    def timing(key):
        t = sorted((r["ready_us"]-r[key])/1000 for r in good)
        return (round(median(t),3), round(t[math.ceil(len(t)*.95)-1],3)) if t else (None,None)
    p50,p95 = timing("submit_us")
    e50,e95 = timing("due_us")
    return dict(fps=round(sum(start<=r["ready_us"]<stop for r in rows)/(seconds-1),3),
                inputs=len(steady), frames=len(good),
                late=sum(not r["submit_us"] for r in steady),
                rejected=sum(r["submit_us"]>0 and not r["accepted"] for r in steady),
                dropped=sum(r["accepted"]>0 and not r["ready_us"] for r in steady),
                p50_ms=p50, p95_ms=p95, scheduled_p50=e50, scheduled_p95=e95,
                mbps=round(sum(r["bytes"] for r in good)*8/1_000_000/(seconds-1),3),
                first_ms=round((rows[0]["ready_us"]-rows[0]["due_us"])/1000,3) if rows[0]["ready_us"] else None)


def quality(program, params, path, stream):
    # Extract the luma plane without limited-range conversion. Regenerate exactly
    # the submitted images for returned indices, including gaps. No seeking.
    with path.open() as f:
        ids = [r["id"] for r in csv.DictReader(f) if int(r["ready_us"])]
    if not ids:
        return None
    with subprocess.Popen([program, "luma", *params], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as source:
        source.stdin.write(("\n".join(ids)+"\n").encode())
        source.stdin.close()
        ffmpeg = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
        result = subprocess.run([ffmpeg, "-v", "info", "-nostats", "-i", stream,
            "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{params[1]}x{params[2]}", "-i", "-",
            "-filter_complex", "[0:v]extractplanes=y,settb=1/30,setpts=N[a];"
            "[1:v]settb=1/30,setpts=N[b];[a][b]psnr=shortest=1",
            "-fps_mode", "passthrough", "-f", "null", "-"],stdin=source.stdout,
            capture_output=True, text=True, check=True, timeout=100)
        if source.wait(timeout=10):
            raise RuntimeError("Source regeneration failed")
        score = re.search(r"average:([0-9.]+)",result.stderr)
        n = re.search(r"frame=\s*(\d+)",result.stderr)
        if not n or int(n[1]) != len(ids) or not score:
            raise ValueError("Invalid PSNR output: "+result.stderr[-400:])
        return round(float(score[1]),3)


def run(args):
    if args.motion:
        os.environ["UR_MOTION"]="1"
    else:
        os.environ.pop("UR_MOTION",None)
    out = args.out
    out.mkdir(exist_ok=False, parents=True)
    summaries = out/"summary.csv"
    methods = ["sunshine", "uni"]
    if args.sweep:
        methods += ["base","fast","rtc","rtc2"]
    table = None
    for repeat in range(1,args.rounds+1):
        for w,h,fps,kbps in (RETINA if args.retina else PROFILES):
            if args.width and args.width!=w:
                continue
            for codec in (["hevc"] if args.retina else ["h264","hevc"] if args.hevc else ["h264"]):
                for mode in methods[::1 if repeat%2 else -1]:
                    if codec=="hevc" and mode.startswith("rtc"):
                        continue
                    params = [codec,*map(str,(w,h,fps,kbps,args.seconds))]
                    env = {k:v for k,v in os.environ.items() if not k.startswith("UR_TEST_")}
                    if args.wait is not None:
                        env["UR_TEST_WAIT"]=str(args.wait)
                    if mode in ("base","rtc"):
                        env["UR_TEST_SPEED"]="1"
                    if mode=="fast":
                        env["UR_TEST_SPEED"]="3"
                    if mode.startswith("rtc"):
                        env["UR_TEST_RTC"]="1"
                    name = f"{repeat}-{w}-{fps}-{codec}-{mode}"
                    path, stream = out/(name+".csv"), out/(name+"."+codec)
                    command = [args.program,"sunshine" if mode=="sunshine" else "uni",*params]
                    if args.quality:
                        command.append(stream)
                    with path.open("wb") as f, (out/"messages.log").open("a") as messages:
                        print("\n"+name,file=messages,flush=True)
                        rc = subprocess.run(command,stdout=f,stderr=messages,env=env,timeout=60).returncode
                    row = dict(run=repeat, width=w,height=h,target=fps,kbps=kbps,codec=codec,mode=mode,rc=rc)
                    row.update(summarize(path,fps,args.seconds))
                    row["psnr_db"] = quality(args.program,params,path,stream) if args.quality and not rc else None
                    if stream.is_file():
                        stream.unlink()
                    with summaries.open("a") as f:
                        writer = csv.DictWriter(f,fieldnames=row.keys())
                        if not table:
                            writer.writeheader()
                            table = True
                        writer.writerow(row)
                    print(name,row["fps"],row["p50_ms"],row["p95_ms"],row["mbps"],row["psnr_db"],flush=True)


if __name__ == "__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("program",type=Path)
    parser.add_argument("out",type=Path)
    parser.add_argument("--seconds",type=int,choices=range(3,13),default=8)
    parser.add_argument("--rounds",type=int,choices=range(1,7),default=4)
    parser.add_argument("--wait",type=int,choices=range(0,101))
    parser.add_argument("--width",type=int,choices=(2560,3840))
    parser.add_argument("--motion",action="store_true")
    parser.add_argument("--quality",action="store_true")
    parser.add_argument("--hevc",action="store_true")
    parser.add_argument("--sweep",action="store_true")
    parser.add_argument("--retina",action="store_true",help="HEVC only at 2560x1600 and 3024x1964")
    args=parser.parse_args()
    if args.retina and (args.width or args.sweep or args.hevc):
        parser.error("--retina selects its own HEVC profiles")
    run(args)
