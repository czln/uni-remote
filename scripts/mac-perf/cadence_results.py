"""Aggregate the fixed 120 Hz to 60 FPS local-window series."""
import argparse
import csv
import io
from pathlib import Path
from local_results import sample, summarize

# All clock sources are the fixture's own scrolling AppKit window, not desktop.
SERIES = {
    "phase1": ("displayLink", "abbabaab"),
    "phase2": ("displayLink", "caacacca"),
    "phase3": ("timer",       "accacaac"),
    "phase4": ("displayLink", "addadaad"),
    "phase5": ("timer",       "daadadda"),
}


def read_series(text, group):
    if group not in SERIES:
        raise ValueError("Unexpected series")
    mode, variants=SERIES[group]
    lines=iter(text.splitlines())
    preset=dict(sourceMode=mode,width=2560,height=1600,hz=120,targetFps=60,targetKbps=40000)
    all_rows,summary=[],[]
    for trial,variant in enumerate(variants,1):
        if next(lines,None)!=f"Trial {trial} {variant}":
            raise ValueError("Unexpected trial or order")
        identity=dict(series=group,trial=trial,variant=variant)
        rows=[sample(next(lines,""),preset,j) for j in range(1,13)]
        all_rows.extend(dict(identity,**row) for row in rows)
        summary.append(dict(identity,**preset,**summarize(rows[2:])))
    if next(lines,None) is not None:
        raise ValueError("Trailing records")
    return all_rows,summary


def csv_rows(rows):
    data=io.StringIO()
    writer=csv.DictWriter(data,fieldnames=list(rows[0]),lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return data.getvalue()


def export(folder,out,groups):
    if not groups or len(set(groups))!=len(groups) or any(g not in SERIES for g in groups):
        raise ValueError("Expected distinct experiments")
    rows,summary=[],[]
    for g in groups:
        raw,results=read_series((folder/(g+".jsonl")).read_text(),g)
        rows.extend(raw)
        summary.extend(results)
    out.mkdir(parents=True,exist_ok=True)
    (out/"mac-cadence-samples.csv").write_text(csv_rows(rows))
    (out/"mac-cadence.csv").write_text(csv_rows(summary))


if __name__=="__main__":
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folder",type=Path)
    cli.add_argument("output",type=Path)
    cli.add_argument("groups",nargs="+",choices=list(SERIES))
    args=cli.parse_args()
    export(args.folder,args.output,args.groups)
