import unittest
from echo_windows import observations,windows,aligned,lan

class EchoTests(unittest.TestCase):
    def test_no_overlap_missing_rows_and_shift(self):
        frames=[dict(elapsedMs=i*1000+80, intervalMs=1000, frames=n, transitP95Ms="5")
                for i,n in enumerate([1,61,117,177,235],1)]
        samples=[(2000,10),(2001,42),(2999,1),(3000,20),(4010,120)]
        result=list(windows(frames,samples))
        self.assertEqual([r["presentFps"] for r in result],[56,60,58])
        self.assertEqual([r["echoSamples"] for r in result],[3,0,1])
        self.assertEqual([r["echoOver20Ms"] for r in result],[1,"",1])
        self.assertEqual([r["echoMaxMs"] for r in result],[42,"",120])
        self.assertEqual([r["echoSamples"] for r in windows(frames,samples,50)],[2,1,0])

    def test_relative_numbers_only(self):
        header="ordinal,replyElapsedMs,rttMs\n"
        self.assertEqual(observations(header+"3,100.25,3.101\n0,101.66,1\n"),[(100.25,3.101),(101.66,1.)])
        for invalid in ("0,99,NaN","0,bad,1","0,100,4,extra","1,100,5\n1,101,3","0,70000,10",
                        "0,4,5001","12.5,2,0","0,1","450,2,4"):
            with self.assertRaises(ValueError):
                observations(header+invalid)

    def test_reject_timebase_or_fixture_mismatch(self):
        frames=[dict(dict.fromkeys(lan["ALLOWED"],""),transport="metal",width="2560",height="1600",
                     drawableWidth="2560",drawableHeight="1600",elapsedMs=str(i*1000+80),
                     intervalMs="1000",frames=str(i*60)) for i in range(1,6)]
        self.assertEqual([r["echoSamples"] for r in aligned(frames,[(3000,6)],"1600p60")],[1,0,0])
        with self.assertRaises(ValueError):
            aligned(frames,[(3100,5)],"4k60")
        with self.assertRaises(ValueError):
            aligned(frames,[(1000,5)],"1600p60")
        for change in (dict(transport="webrtc"),dict(drawableWidth=""),dict(width="3840"),dict(other="0")):
            with self.assertRaises(ValueError):
                aligned([dict(frames[0],**change)]+frames[1:],[(2700,6)],"1600p60")
        del frames[1]["hostSampleId"]
        with self.assertRaises(ValueError):
            aligned(frames,[(2700,6)],"1600p60")

    def test_late_column_does_not_shift_viewer_echo_boundaries(self):
        previous=lan["LATE_COLUMNS"]-{"hostLateMs"}
        self.assertEqual(len(previous),71)
        legacy=[dict(dict.fromkeys(previous,""),transport="metal",width="2560",height="1600",
                     drawableWidth="2560",drawableHeight="1600",elapsedMs=str(i*1000+80),
                     intervalMs="1000",frames=str(i*60),hostSampleId=str(i),
                     hostSampleAgeMs="0",hostIntervalMs="1000") for i in range(1,6)]
        current=[dict(r,hostLateMs=ms) for r,ms in zip(legacy, ("","","500","","1"))]
        replies=[(2999,6),(3000,20),(3001,10),(3456,40)]
        original=aligned(legacy,replies,"1600p60")
        self.assertEqual([r["echoSamples"] for r in original],[2,2,0])
        self.assertEqual(aligned(current,replies,"1600p60"),original)
        visible=[dict(r,**dict.fromkeys(lan["VISIBLE_AGE"],"")) for r in current]
        self.assertEqual(aligned(visible,replies,"1600p60"),original)
        for frames in [legacy[:2]+current[2:], current[:2]+legacy[2:], current[:2]+visible[2:],
                       [{k:v for k,v in r.items() if k!="codec"} for r in current]]:
            with self.assertRaises(ValueError):
                aligned(frames,replies,"1600p60")
