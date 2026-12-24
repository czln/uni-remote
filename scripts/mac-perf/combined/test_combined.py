import csv
import io
from pathlib import Path
from runpy import run_path
import unittest

methods=run_path(str(Path(__file__).with_name("run.py")))
records=methods["records"]
schedule=methods["schedule"]
aggregate=methods["aggregate"]
FIELDS=methods["FIELDS"]


def trial(c,duplicate=False):
    enc,renderer,scenario,shape,fps=c
    out=io.StringIO()
    writer=csv.writer(out,lineterminator="\n")
    writer.writerow(FIELDS)
    n=0
    for i in range(1,164*fps//10):
        t=i*1000000//fps
        writer.writerow((t,t+100,t+200,t+300,t+400))
        n+=1
        if duplicate and i==fps*4:
            writer.writerow((t+1,t+101,t+201,t+301,t+400))
            n+=1
    w,h=methods["SHAPES"][shape][2:]
    report=(f"COMBINED encoder={enc} renderer={renderer} scenario={scenario} profile={shape} "
            f"fps={fps} drawable={w}x{h} decoded={n+3} frames={n}\n")
    return out.getvalue(),report


class CombinedTests(unittest.TestCase):
    def test_distinct_times_and_complete_tails(self):
        t=("uni","moonlight","controlled","1600",120)
        r=records(*trial(t,True),t)
        self.assertEqual(r["freshSamples"],54)
        self.assertEqual(r["presentFps"],120)
        self.assertEqual(r["steadyPresentations"],r["distinctTimes"]+1)
        self.assertEqual((r["ageP95"],r["captureToReceiveP50"],r["presentWaitP95"]),(.4,.1,.1))
        self.assertEqual(r["shown"]+3,r["decoded"])

    def test_run_metadata_and_records_must_match(self):
        t=("sunshine","uni","normal","4k",60)
        raw,header=trial(t)
        good=records(raw,header,t)
        self.assertEqual(good["freshP95"],"")
        self.assertEqual(good["drawableHeight"],1440)
        for mod in ("",header*2,header.replace("1440","1600"),header.replace("frames=","frames=4"),
                    header.replace("60 ","120 "),header.replace("sunshine","uni")):
            with self.assertRaises(ValueError):
                records(raw,mod,t)
        for bad in ("",raw.rstrip()[:-4],raw.replace("captureUs","test",1),raw.replace("16666","1+1",1),
                    raw.replace("17066","16877",1),raw.replace("33333,","16666,",1)):
            with self.assertRaises(ValueError):
                records(bad,header,t)

    def test_expected_full_design(self):
        conditions=list(schedule())
        self.assertEqual(len(conditions),40)
        labels=[dict(zip(("encoder","renderer","scenario","profile","fps"),c)) for c in conditions]
        for i in [1,15,38]:
            with self.assertRaises(ValueError):
                aggregate(labels[:i])
        self.assertTrue(all(conditions.count(c)==2 for c in conditions))
        self.assertEqual(len(set(conditions)),20)
        rows=[records(*trial(c),c) for c in conditions]
        self.assertEqual(len(aggregate(rows)),20)
        with self.assertRaises(ValueError):
            aggregate(rows[::-1])

    def test_recheck_is_separate_and_strict(self):
        conditions=list(schedule(True))
        self.assertEqual([a[0] for a in conditions],["uni","sunshine","sunshine","uni",
                                                     "sunshine","uni","uni","sunshine"])
        self.assertTrue(all(c[2:]==("controlled","1600",120) for c in conditions))
        rows=[records(*trial(c),c) for c in conditions]
        for i,j in enumerate((0,3,5,6)):
            rows[j]["ageP95"]=[31,17,25,85][i]
        summaries=aggregate(rows,True)
        self.assertEqual(len(summaries),2)
        self.assertEqual(summaries[0]["ageP95"],28)
        with self.assertRaises(ValueError):
            aggregate(rows)
        with self.assertRaises(ValueError):
            aggregate(rows[:-1],True)
        rows[2]["freshP95"]=""
        with self.assertRaises(ValueError):
            aggregate(rows,True)
