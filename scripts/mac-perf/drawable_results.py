"""Compare measured drawable capacity in controlled TLS loopback experiments."""
import argparse
import csv
from pathlib import Path
import re
import sys
from credit_results import collect, START, END


def timeline(trace, fps):
    # Callback count alone can include multiple completions in a short display interval.
    shown = sorted(int(f["shownUs"]) for f in trace if START <= int(f["shownUs"]) < END)
    if len(shown)<2 or fps not in (60, 120):
        raise ValueError("Insufficient steady times or invalid FPS")
    return dict(steadyPresentations=len(shown),distinctTimes=len(set(shown)),
                subHalfPeriod=sum((t1-t0)*fps < 500000 for t0,t1 in zip(shown,shown[1:])))


def drawable_results(root, groups):
    output = []
    for group, row in zip((k for k in groups for _ in range(2)), collect(root,groups)):
        path = root/group
        if row["includesVT"] or row["slots"]!=(5 if row["profile"].endswith("120") else 3):
            raise ValueError("Non-default credit")
        manifest=path/"conditions.txt"
        log=(manifest if manifest.is_file() else root/(group+".log")).read_text()
        seen=re.findall(r"^DrawableTest ([23]) 2560x1600 2560x1600 (\d+) (\d+) (\d+) (\d+)\n"
                        r"Trace (1600p(?:60|120)) ",log,re.M)
        if (len(seen)!=2 or log.count("DrawableTest ")!=2 or seen[0][0]!=seen[1][0]
                or {s[-1] for s in seen}!={"1600p60","1600p120"}):
            raise ValueError("Unexpected Metal presentation bounds")
        counters=next(s for s in seen if s[-1]==row["profile"])
        with (path/"trace"/(row["profile"]+".csv")).open() as stream:
            timing=timeline(csv.DictReader(stream),120 if row["profile"].endswith("120") else 60)
        keys=("maxDrawables","overwritten","late","discarded","retry")
        item=dict(row,**timing,**dict(zip(keys,map(int,counters[:-1]))))
        output.append(item)
    return output


if __name__=="__main__":
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("root",type=Path)
    cli.add_argument("groups",nargs="+")
    options=cli.parse_args()
    rows=drawable_results(options.root,options.groups)
    writer=csv.DictWriter(sys.stdout,fieldnames=list(rows[0]),lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
