"""Offline, deterministic verification of the 4K120 latest-frame admission study."""
import argparse
import csv
from io import StringIO
from math import ceil
from pathlib import Path
from runpy import run_path
from statistics import median

root=Path(__file__).resolve().parents[1]
pool=run_path(str(root/'pool/results.py'))
age=run_path(str(root/'combined/visible_age.py'))['visible_age']
POLICY={'A':(2,0),'B':(1,0),'C':(2,7000),'D':(2,5000)}
RETAIN={'A':(2,0),'B':(2,4000),'C':(2,7000),'D':(2,5500)}
SELECT={'A':(2,0),'B':(2,4000),'C':(2,5000),'D':(2,6500)}
KIND={'ADMISSION':POLICY, 'RETAIN':RETAIN, 'SELECT':SELECT}
SQUARE='ABDCBCADCDBADACB'
PLAN=SQUARE+SQUARE[::-1]
START,END=pool['WARMUP'],pool['END']
def check(condition):
    if not condition:
        raise ValueError('Incomplete or inconsistent admission evidence')

def header(arm,counts,count,kind="ADMISSION"):
    check(kind in KIND and arm in KIND[kind])
    slots,delay=KIND[kind][arm]
    return (f'{kind} arm={arm} slots={slots} delayUs={delay} codec=hevc width=3840 height=2160 fps=120 '
            'kbps=100000 images=12 ticks=1020 warmupUs=2000000 stopUs=8000000 '+
            ' '.join(f'{k}={v}' for k,v in counts.items())+f' steadyReady={count}\n')

def measure(index,arm,trace,report,kind="ADMISSION"):
    check(arm in POLICY and type(index) is int and index>0)
    lines=trace.splitlines()
    check(len(lines)==pool['TICKS']+1 and lines[0]==pool['FIELDS'])
    rows=[pool['read_row'](line,i) for i,line in enumerate(lines[1:])]
    all_counts=pool['totals'](rows)
    outputs=sorted((r for r in rows if r['ready'] is not None),key=lambda r:r['ready'])
    completed=[r for r in outputs if START<=r['ready']<END]
    check(completed and report==header(arm,all_counts,len(completed),kind))
    # Even if the next nominal tick has elapsed, the candidate must still
    # be the newest delivered source on the serial capture queue.
    prev_submit=None
    for r in rows:
        if r['attempt'] is None:continue
        if prev_submit is not None:check(prev_submit<=r['attempt'])
        prev_submit=r['submit']
    accepted=[r for r in rows if r['submit'] is not None]
    check(all(a['submit']<=b['submit'] for a,b in zip(accepted,accepted[1:])))
    # At the time of the (K+1)th submission at least one of the K callbacks
    # must have finished the instrumented copy or drop. Capacity is released
    # only after that callback returns.
    check(kind in KIND and arm in KIND[kind])
    slots,delay=KIND[kind][arm]
    inflight=[]
    last=0
    overlap=[]
    for r in accepted:
        active=[]
        for start,stop in inflight:
            if stop<=r['submit']:last=max(last,stop)
            else:active.append((start,stop))
        check(len(active)<slots)
        if active:
            # A recorded submit cannot precede the gate time. With two
            # slots, the earlier of the two releases permits this attempt.
            mark=max(last,active[0][0])
            limit=mark+delay
            immediate=(kind=='SELECT' and arm in ('C','D') and
                       (r['attempt']>=mark or r['attempt']+7500>limit))
            check(immediate or r['submit']>=limit)
            if START<=r['due']<END:overlap.append(active[0][1]-r['submit'])
        active.append((r['submit'],r['ready'] if r['ready'] is not None else r['drop']))
        inflight=active
    # Count actual output times for throughput; cohort by source for latency.
    cohort=[r for r in rows if START<=r['due']<END]
    good=[r for r in cohort if r['ready'] is not None]
    check(good and len(cohort)==720)
    seconds=(END-START)/1e6
    record=dict(trial=index,arm=arm,slots=slots,delayUs=delay,complete=len(completed),
                fps=round(len(completed)/seconds,6),mbps=round(sum(r['size'] for r in completed)*8/seconds/1e6,6),
                keys=sum(r['key'] for r in completed),scheduled=len(cohort),**pool['totals'](cohort))
    record['pastNextDue']=sum(r['submit']>=pool['due'](i+1)
        for i,r in enumerate(rows) if START<=r['due']<END and r['ready'] is not None)
    record['overlapped']=len(overlap)
    record['tailDelivered']=int(next(r for r in reversed(rows) if r['attempt'] is not None)['ready'] is not None)
    for name,a,b in [('arrival','due','attempt'),('wait','attempt','submit'),('hardware','submit','encoded'),
                     ('copy','encoded','ready'),('encode','submit','ready'),('capture','attempt','ready'),
                     ('total','due','ready')]:
        values=sorted((r[b]-r[a])/1000 for r in good)
        record[name+'P50Ms']=round(median(values),6)
        record[name+'P95Ms']=round(values[ceil(.95*len(values))-1],6)
    # The latest completed image ages until another one supersedes it.
    # An old completion cannot replace a newer source at the same instant.
    times=[]
    for r in outputs:
        t,c=r['ready'],r['due']
        if times and c<=times[-1][1]:continue
        if times and times[-1][0]==t:times.pop()
        times.append((t,c))
    record['outOfOrderOrTied']=len(outputs)-len(times)
    for key,val in age(times,START,END).items():
        record['held'+key[0].upper()+key[1:]]=round(val,6)
    by_due={r['due']:r['attempt'] for r in outputs}
    for key,val in age([(t,by_due[c]) for t,c in times],START,END).items():
        record['arrivalHeld'+key[0].upper()+key[1:]]=round(val,6)
    gaps=sorted((b[0]-a[0])/1000 for a,b in zip(times,times[1:]) if START<=b[0]<END)
    check(gaps)
    record['spacingP95Ms']=gaps[ceil(.95*len(gaps))-1]
    record['spacingMaxMs']=max(gaps)
    return record

def table(rows):
    buf=StringIO()
    out=csv.DictWriter(buf,list(rows[0]),lineterminator='\n')
    out.writeheader()
    out.writerows(rows)
    return buf.getvalue()

def analyze(folder,plan=PLAN,kind="ADMISSION"):
    check(folder.is_dir() and not folder.is_symlink())
    check(plan and len(plan)<=128 and set(plan)<=set(POLICY))
    names=[f'{i:02d}-{a}' for i,a in enumerate(plan,1)]
    expect={name+ext for name in names for ext in ('.csv','.txt')}
    check({p.name for p in folder.iterdir()}==expect)
    records=[]
    for i,(arm,name) in enumerate(zip(plan,names),1):
        records.append(measure(i,arm,pool['read'](folder/(name+'.csv'),pool['MAX_FILE']),
                               pool['read'](folder/(name+'.txt'),512),kind))
    result=[]
    for arm in dict.fromkeys(plan):
        batch=[r for r in records if r['arm']==arm]
        stats=dict(arm=arm,slots=batch[0]['slots'],delayUs=batch[0]['delayUs'],runs=len(batch))
        for k in ['fps','mbps','waitP50Ms','waitP95Ms','hardwareP50Ms','hardwareP95Ms',
                  'captureP50Ms','captureP95Ms','totalP50Ms','totalP95Ms','heldP50Ms','heldP95Ms',
                  'heldP99Ms','heldOver50Pct','spacingP95Ms','spacingMaxMs','arrivalP50Ms','arrivalP95Ms',
                  'arrivalHeldP50Ms','arrivalHeldP95Ms','arrivalHeldP99Ms','arrivalHeldOver50Pct']:
            stats[k]=round(median(r[k] for r in batch),6)
        for k in ['scheduled','ready','complete','late','rejected','dropped','outOfOrderOrTied',
                  'pastNextDue','overlapped','tailDelivered']:
            stats[k]=sum(r[k] for r in batch)
        stats['fpsMin']=min(r['fps'] for r in batch)
        stats['fpsMax']=max(r['fps'] for r in batch)
        result.append(stats)
    return {'summary.csv':table(result),'trials.csv':table(records)}

def verify(folder,output,check_only=False,plan=PLAN,kind="ADMISSION"):
    tables=analyze(folder,plan,kind)
    if check_only:
        check(output.is_dir() and not output.is_symlink())
        for k,v in tables.items():
            path=output/k
            check(path.is_file() and not path.is_symlink() and path.read_bytes()==v.encode('ascii'))
    else:
        output.mkdir(mode=0o700)
        for k,v in tables.items():
            with (output/k).open('x',encoding='ascii',newline='') as h:h.write(v)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('raw',type=Path)
    p.add_argument('out',type=Path)
    mode=p.add_mutually_exclusive_group()
    p.set_defaults(kind='ADMISSION')
    mode.add_argument('--retain',dest='kind',action='store_const',const='RETAIN',help='Replace on actual capture')
    mode.add_argument('--select',dest='kind',action='store_const',const='SELECT',help='Conditional second-slot delay')
    p.add_argument('--pilot',action='store_true')
    p.add_argument('--check',action='store_true')
    args=p.parse_args()
    try:
        run='ABCD' if args.pilot else PLAN
        verify(args.raw,args.out,args.check,run,args.kind)
        print('Verified',len(run),'admission traces.')
    except (OSError,ValueError,csv.Error,OverflowError):
        p.exit(1,'Invalid experiment files, timing or summaries.\n')
