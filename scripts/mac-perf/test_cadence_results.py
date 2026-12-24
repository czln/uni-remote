import json
from pathlib import Path
import unittest
from cadence_results import read_series, export, SERIES
from local_results import FLAGS, RATES, TIMES, COUNTS


def fixture(group):
    mode,order=SERIES[group]
    parts=[]
    for i,c in enumerate(order,1):
        parts.append(f"Trial {i} {c}")
        for j in range(1,13):
            row=dict.fromkeys(RATES+TIMES+COUNTS,0)
            row.update(dict.fromkeys(FLAGS,True))
            row.update(second=j,sourceMode=mode,width=2560,height=1600,hz=120,targetFps=60,targetKbps=40000,
                       sourceUpdates=120,sourceUpdateFps=120,intervalMs=1000,captureFps=100,
                       localAckFps=60,localAckFrames=60,encodeFps=60,captureQueueMs=90 if j<=2 else 3,
                       captureCoalesced=40,extra="must not be collected")
            parts.append(json.dumps(row))
    return "\n".join(parts)


class CadenceResults(unittest.TestCase):
    def test_orders_and_warmup(self):
        for group in SERIES:
            samples,summary=read_series(fixture(group),group)
            self.assertEqual((len(samples),len(summary)),(96,8))
            self.assertTrue(all("extra" not in r for r in samples+summary))
            for r in summary:
                self.assertEqual((r["captureQueueMsMedian1s"],r["sourceUpdates"],r["localAckFrames"],
                                  r["captureCoalesced"],r["samples"]),(3,1200,600,400,10))
            self.assertEqual("".join(r["variant"] for r in summary),SERIES[group][1])

    def test_invalid_trials(self):
        g="phase2"
        text=fixture(g)
        for bad in [text+"\nexcess",text.replace("Trial 1 c","Trial 1 a"),text[:-3],
                    text.replace('"targetFps": 60','"targetFps": 120',1),
                    text.replace('"hz": 120','"hz": 60',1)]:
            with self.assertRaises(ValueError):
                read_series(bad,g)
        for bad in [[],["phase1"]*2,["../unexpected"]]:
            with self.assertRaises(ValueError):
                export(Path.cwd(),Path.cwd(),bad)
