"""Validate the phase-shifted experiment separately from the 250 ms series."""
from collections import Counter
from test_combined import trial
from sweep import analyze, metadata, plan, summary
import unittest


def sample(case):
    raw,report=trial(case)
    if case[0]=="burst":
        report+="BURST holds=54 coalesced=52 expired=2 pending=0\n"
    return raw,report


class SweepTests(unittest.TestCase):
    def test_order_and_groups(self):
        keys=list(plan())
        self.assertEqual(len(keys),60)
        self.assertEqual(Counter(Counter(keys).values()),Counter({2:4,6:6,4:4}))
        for size in ("1600","4k"):
            cases=[k[0] for k in keys if k[2:]==("swept",size,120)]
            self.assertEqual(len(set(tuple(cases[i:i+3]) for i in range(0,18,3))),6)
        rows=[analyze(*sample(k),k) for k in keys]
        result=summary(rows)
        self.assertEqual(len(result),14)
        for r in rows:
            self.assertEqual(r["freshSamples"],54 if r["scenario"]=="swept" else "")
            self.assertGreater(r["heldP95Ms"],r["ageP95"])
            self.assertEqual(r["merges"],52 if r["encoder"]=="burst" else "")
        with self.assertRaises(ValueError):
            summary(rows[:-1])
        with self.assertRaises(ValueError):
            summary(rows[::-1])
        rows[4]["heldP95Ms"]=""
        with self.assertRaises(ValueError):
            summary(rows)

    def test_metadata_is_branch_specific(self):
        case=("burst","uni","swept","1600",120)
        raw,info=sample(case)
        for corrupted in (info+info,info.replace("54","46"),info.replace("pending=0","pending=1"),
                          info.replace("swept","controlled"), info.splitlines()[0]+"\n", info+"noise\n"):
            with self.assertRaises(ValueError): analyze(raw,corrupted,case)
        with self.assertRaises(ValueError): metadata(info,"uni")
        line=info.splitlines()[0]+"\n"
        with self.assertRaises(ValueError): metadata(line,case[0])

    def test_recovery_uses_the_shifted_ticks(self):
        # There is a capture every 16.666 ms with a fixed 0.4 ms delay.
        # 250ms is an exact number of frames. 251ms spans many source phases.
        case=("uni","uni","swept","4k",60)
        result=analyze(*sample(case),case)
        self.assertGreater(result["freshP95"],14)
        self.assertLess(result["freshP95"],17.1)
        self.assertEqual(result["missedNextBlock"],0)
