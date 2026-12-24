"""Verify recovery is measured against a newly captured frame."""
import unittest
from credit_results import FIELDS, collect, summarize

def sample(capture, shown):
    return dict(zip(FIELDS, map(str, (capture, capture, capture, shown, shown))))

class CreditTests(unittest.TestCase):
    def test_queued_frame_does_not_count_as_recovered(self):
        points = [sample(t, t+20_000) for t in range(0, 17_000_000, 10_000)
                  if not 6_040_000<=t<6_370_000]
        points.append(sample(6_050_000, 6_361_000))
        row = summarize(list(reversed(points)),120)
        self.assertEqual(row["freshAfterLong"],30)
        self.assertEqual(row["freshSamples"],54)
        self.assertEqual(row["missedNextBlock"],0)
        self.assertEqual(row["freshP50"],20)
        self.assertEqual(row["ageMax"],311)
        self.assertEqual(row["overTwoPeriods"],2)
        self.assertEqual(row["intervalMax"],311)

    def test_full_resolution_clock_bounds_and_phase(self):
        points = [sample(t,t+1000) for t in range(0, 16_500_000, 25_000)]
        row = summarize(points,60,False)
        self.assertEqual(row["presentFps"],40)
        self.assertEqual(row["overTwoPeriods"],0)
        self.assertEqual(row["freshSamples"],"")
        for broken in [points[:-40], points[85:], points+[sample(55,42)], points+[sample(1,60_000_001)]]:
            with self.assertRaises(ValueError):
                summarize(broken,60)
        with self.assertRaises(ValueError):
            summarize(points,30)

    def test_only_distinct_benchmark_names(self):
        for unsafe in ([], ["../replay3-controlled-wide-uni"], ["duplicate"]*2):
            with self.assertRaises(ValueError):
                collect(None,unsafe)
