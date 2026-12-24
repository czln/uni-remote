"""Independently reconstruct the 0.4.7 event-loop and idle-link summaries.

No live process, wall-clock values, networking, or input APIs.  Main-process
histograms are from Node/Electron and include a nominal 1 ms probe period.
"""
import argparse
import csv
import io
from math import ceil
from pathlib import Path
from statistics import median

import loop_samples as loop
from echo_windows import aligned, observations
from echo_phase import summarize as phases

RUNS = {
    92: ('1440p60', '4k60'),
    93: ('1600p60', '1600p120'),
    94: ('1600p120', '1600p60'),
    95: ('4k60', '1440p60'),
}
IDLE_ORDER = ('4k60', '1600p120', '1600p120', '4k60', '1600p120', '4k60', '4k60', '1600p120')


def control(tags):
    """Do not pool slow/fast trials. Intervals from each trial are dependent."""
    for index, (label, data) in enumerate(tags, 1):
        probes = observations(data)
        if not 120 <= len(probes) <= 240 or any(t > 25000 or value > t for t, value in probes):
            raise ValueError('Invalid idle measurement')
        times = sorted(ms for _,ms in probes)
        info = phases(probes)
        yield dict(trial=index, profile=label, replies=len(times),
                   rttP50Ms=median(times), rttP95Ms=times[ceil(len(times)*.95)-1],
                   rttMaxMs=max(times), over20Ms=info[True,65.536][0],
                   **{name:round(value,4) if value is not None else None for name,(_,value) in
                      zip(('slow65','slow64','slow66'),(info[True,p] for p in (65.536,64,66)))})


def records(docs):
    source = docs / 'mac-loop'
    result, counts = [], []
    for number, profiles in RUNS.items():
        group = f'capture{number}-window'
        lines = loop.read(source / (group+'.jsonl')).splitlines()
        if any(not line.startswith('{') for line in lines):
            raise ValueError('Expected only probe records')
        probes = loop.probes('\n'.join('UR_LOOP '+line for line in lines),profiles)
        for shape in profiles:
            key = group+'-'+shape+'.csv'
            csv_text = loop.read(docs / 'mac-sessions' / key)
            rows, metadata = loop.align(group,shape,csv_text,probes)
            if len(rows)!=24 or any(metadata[k] for k in ('hostMissing','viewerMissing')):
                raise ValueError('A comparison profile is incomplete')
            counts.append(metadata)
            frames=list(loop.lan['checked_rows'](csv_text))
            echoes=observations(loop.read(source / key))
            slots={dt:aligned(frames,echoes,shape,dt) for dt in (-50,0,50)}
            for i,r in enumerate(rows[2:]):
                w=slots[0][i]
                if not all(series[i]['echoSamples'] for series in slots.values()):
                    raise ValueError('A comparison interval has no echoes')
                rate=120 if shape.endswith('120') else 60
                if r['viewerMaxMs'] is None or r['hostMaxMs'] is None:
                    raise ValueError('Missing loop sample')
                result.append(dict(group=group, profile=shape, ordinal=r['ordinal'],
                    hostSampleId=r['hostSampleId'], startMs=w['startMs'],endMs=w['endMs'],
                    fps=w['presentFps'], below95=int(w['presentFps']<.95*rate),
                    echoMaxMs=w['echoMaxMs'], echoSamples=w['echoSamples'], echoOver20Ms=w['echoOver20Ms'],
                    slow=int(w['echoMaxMs']>20), slowEarlier=int(slots[-50][i]['echoMaxMs']>20),
                    slowLater=int(slots[50][i]['echoMaxMs']>20),
                    hostP95Ms=r['hostP95Ms'],hostMaxMs=r['hostMaxMs'],
                    viewerP95Ms=r['viewerP95Ms'],viewerMaxMs=r['viewerMaxMs'],
                    loopOverFrame=int(max(r['hostMaxMs'],r['viewerMaxMs'])>1000/rate)))
    yield 'mac-loop-counts.csv',counts
    yield 'mac-loop-intervals.csv',result
    tags = [(name, loop.read(source / f'trial{i}.csv')) for i,name in enumerate(IDLE_ORDER,1)]
    yield 'mac-loop-idle.csv',list(control(tags))


def verify(docs,check):
    for name, rows in records(docs):
        output=io.StringIO(newline='')
        writer=csv.DictWriter(output,list(rows[0]),lineterminator='\n')
        writer.writeheader()
        writer.writerows(rows)
        data=output.getvalue().encode('ascii')
        dest=docs / name
        if check:
            if dest.is_symlink() or dest.read_bytes()!=data:
                raise ValueError('Mismatched summary '+name)
        else:
            with dest.open('xb') as f:
                f.write(data)
        print(name,len(rows))


if __name__ == '__main__':
    p=argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    p.add_argument('docs',type=Path)
    p.add_argument('--check',action='store_true')
    a=p.parse_args()
    verify(a.docs,a.check)
