"""Alternate identical generated frames with an idle or moving desktop.

The additional window only draws. Neither this script nor its two child
processes capture the screen. Note existing screen sharing separately.
"""
import argparse
import csv
import os
from pathlib import Path
import subprocess
import time
from run import summarize


def main(out, duration):
    out.mkdir(exist_ok=False)
    compare, pattern = "work/bench/compare", "work/bench/Stimulus"
    settings = dict(os.environ, UR_MOTION="1")
    with (out/"summary.csv").open("w", newline="") as summary:
        table = None
        for index, moving in enumerate([False, True, True, False], 1):
            scene = "scroll" if moving else "idle"
            stimulus = subprocess.Popen([pattern,str(2*duration+3)]) if moving else None
            try:
                time.sleep(1.2)
                for engine in (["uni","sunshine"] if index % 2 else ["sunshine","uni"]):
                    path = out/f"{index}-{scene}-{engine}.csv"
                    with path.open("w") as f, (out/"messages.log").open("a") as errors:
                        subprocess.run([compare,engine,"hevc","3840","2160","60","60000",str(duration)],
                                       check=True, env=settings, timeout=duration+8, stdout=f, stderr=errors)
                    if stimulus and stimulus.poll() is not None:
                        raise RuntimeError("The moving window closed early")
                    result = dict(index=index, scene=scene, engine=engine, **summarize(path,60,duration))
                    if not table:
                        table=csv.DictWriter(summary,fieldnames=result.keys(),lineterminator="\n")
                        table.writeheader()
                    table.writerow(result)
                    summary.flush()
                    print(index,scene,engine,result["fps"],result["p50_ms"],result["p95_ms"],flush=True)
            finally:
                if stimulus:
                    stimulus.wait(timeout=2*duration+7)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("out",type=Path)
    parser.add_argument("--seconds",type=int,choices=range(4,10),default=6)
    config=parser.parse_args()
    main(config.out,config.seconds)
