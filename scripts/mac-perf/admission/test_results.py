import unittest
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory

M=run_path(str(Path(__file__).with_name('results.py')))
P=M['pool']

def fixed(arm='A',overrides=None,kind='ADMISSION'):
    lines=[P['FIELDS']]
    for j in range(P['TICKS']):
        t=P['due'](j)
        current=[j+1,t,t+5,t+21,t+3000,t+3234,'',1000,int(not j)]
        if overrides:overrides(j,current)
        lines.append(','.join(map(str,current)))
    data=[P['read_row'](s,i) for i,s in enumerate(lines[1:])]
    num=sum(r['ready'] is not None and M['START']<=r['ready']<M['END'] for r in data)
    return '\n'.join(lines)+'\n',M['header'](arm,P['totals'](data),num,kind)

class AdmissionTests(unittest.TestCase):
    def test_order_balance(self):
        order=M['PLAN']
        self.assertEqual(len(order),32)
        for quarter in (order[:16],order[16:]):
            for arm in 'ABCD':
                for i in range(4):self.assertEqual(quarter[i::4].count(arm),1)
            pairs=[quarter[i:i+2] for i in range(16) if i%4!=3]
            self.assertEqual(len(set(pairs)),12)
            self.assertFalse(any(a==b for a,b in pairs))

    def test_periodic(self):
        values=M['measure'](1,'A',*fixed())
        self.assertEqual(values['fps'],120)
        self.assertEqual(values['scheduled'],720)
        self.assertEqual(values['mbps'],.96)
        self.assertEqual(values['totalP95Ms'],3.234)
        self.assertEqual(values['waitP95Ms'],.016)
        self.assertAlmostEqual(values['heldP95Ms'],3.234+.95*1000/120,places=5)
        self.assertEqual(values['heldOver50Pct'],0)

    def test_broken_counter_and_phase(self):
        raw,info=fixed()
        for alt in (info+info,info.replace('accepted=1020','accepted=1019'),info.replace('delayUs=0','delayUs=5')):
            with self.assertRaises(ValueError):M['measure'](1,'A',raw,alt)
        for alt in (raw.replace('attemptUs','bad'),raw[:-60],raw.replace('1,0,5,','1,0,9030,'),raw+'\n'):
            with self.assertRaises(ValueError):M['measure'](1,'A',alt,info)
        with self.assertRaises(ValueError):M['measure'](1,'B',raw,info)

    def test_submissions_cannot_exceed_capacity(self):
        def delay(i,x):
            if i==3:x[5]=x[1]+9900
        M['measure'](1,'A',*fixed('A',delay))
        with self.assertRaises(ValueError):M['measure'](1,'B',*fixed('B',delay))

    def test_cohort_and_throughput_are_different(self):
        def crossing(j,x):
            if j==239:x[5]=x[1]+9100
            if j==300:x[3:]=['','','','',0,0]
            if j==600:x[4:]=['','',x[1]+1200,0,0]
            if j==800:x[2:]=['','','','', '',0,0]
        x=M['measure'](1,'A',*fixed('A',crossing))
        self.assertEqual((x['ready'],x['complete'],x['rejected'],x['late'],x['dropped']),(717,718,1,1,1))


    def test_actual_clocks_and_header(self):
        raw,summary=fixed('B',kind='RETAIN')
        x=M['measure'](1,'B',raw,summary,'RETAIN')
        self.assertEqual(x['slots'],2)
        self.assertEqual(x['delayUs'],4000)
        self.assertAlmostEqual(x['heldP95Ms']-x['arrivalHeldP95Ms'],.005,places=6)
        self.assertEqual((x['pastNextDue'],x['tailDelivered'],x['overlapped']),(0,1,0))
        with self.assertRaises(ValueError):M['measure'](1,'B',raw,summary)
        with self.assertRaises(ValueError):M['measure'](1,'C',raw,summary,'RETAIN')

    def test_submit_after_real_replacement(self):
        def wait(i,x):
            if i==499:x[3:6]=[x[1]+8400,x[1]+10800,x[1]+10900]
            if i==500:x[2]=x[1]+80;x[3]=x[1]+90
        x=M['measure'](1,'A',*fixed('A',wait,'RETAIN'),'RETAIN')
        self.assertEqual((x['pastNextDue'],x['overlapped']),(1,1))
        with self.assertRaises(ValueError):
            M['measure'](1,'A',*fixed('A',lambda i,x: wait(i,x) if i==499 else None,'RETAIN'),'RETAIN')

    def test_overlap_minimum_and_tail(self):
        def overlapping(i,x):
            if i==239:x[3:6]=[x[1]+4400,x[1]+9400,x[1]+9450]
        with self.assertRaises(ValueError):
            M['measure'](1,'B',*fixed('B',overlapping,'RETAIN'),'RETAIN')
        x=M['measure'](1,'A',*fixed('A',overlapping,'RETAIN'),'RETAIN')
        self.assertEqual(x['overlapped'],1)
        def lost(i,x):
            if i==1019:x[3:]=['','','','',0,0]
        y=M['measure'](1,'A',*fixed('A',lost,'RETAIN'),'RETAIN')
        self.assertEqual(y['tailDelivered'],0)

    def test_conditional_bypass_for_a_new_frame(self):
        def replace(i,x):
            if i==239:x[3:6]=[x[1]+4400,x[1]+9400,x[1]+9450]
        raw,info=fixed('D',replace,'SELECT')
        x=M['measure'](1,'D',raw,info,'SELECT')
        self.assertEqual((x['delayUs'],x['overlapped']),(6500,1))
        with self.assertRaises(ValueError):M['measure'](1,'D',raw,info,'RETAIN')
        with self.assertRaises(ValueError):M['measure'](1,'A',raw,info,'invalid')

    def test_conditional_must_wait_for_older_frame(self):
        def early(i,x):
            if i==238:x[4:6]=[x[1]+18000,x[1]+18100]
            if i==239:x[4:6]=[x[1]+15300,x[1]+15400]
            if i==240:x[3:6]=[x[1]+1800,x[1]+4400,x[1]+4510]
        with self.assertRaises(ValueError):
            M['measure'](1,'D',*fixed('D',early,'SELECT'),'SELECT')

    def test_check_and_exact_files(self):
        with TemporaryDirectory() as d:
            root=Path(d);a=root/'raw';a.mkdir();output=root/'out'
            for index,arm in enumerate('ABCD',1):
                for suffix,data in zip(('csv','txt'),fixed(arm)):
                    (a/f'{index:02d}-{arm}.{suffix}').write_text(data)
            M['verify'](a,output,False,'ABCD')
            M['verify'](a,output,True,'ABCD')
            (output/'trials.csv').write_text('truncated')
            with self.assertRaises(ValueError): M['verify'](a,output,True,'ABCD')
            (a/'unknown').touch()
            with self.assertRaises(ValueError): M['analyze'](a,'ABCD')

if __name__=='__main__':unittest.main()
