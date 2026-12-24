import unittest
from drawable_results import timeline


class DrawableTimes(unittest.TestCase):
    def test_actual_times_may_be_shared(self):
        times=[1999999,2000000,2000000,2004166,2008333,16000000]
        def events():
            return (dict(shownUs=str(t)) for t in reversed(times))
        self.assertEqual(timeline(events(),120),
            dict(steadyPresentations=4,distinctTimes=3,subHalfPeriod=2))
        self.assertEqual(timeline(events(),60)["subHalfPeriod"],3)

    def test_incomplete_exposure(self):
        with self.assertRaises(ValueError):
            timeline([dict(shownUs="2000000"),dict(shownUs="16000000")],120)
