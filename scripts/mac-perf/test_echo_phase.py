import unittest

from echo_phase import PERIODS, summarize, width90


class TestEchoPhase(unittest.TestCase):
    def test_empty_single_duplicates_and_bounds(self) -> None:
        self.assertIsNone(width90([], 64.0))
        self.assertEqual(width90([42.0], 64.0), 0.0)
        self.assertEqual(width90([5.0] * 9 + [30.0], 64.0), 0.0)  # 9/10 identical
        src = [3.0, 1.0, 2.0]
        self.assertAlmostEqual(width90(src, 10.0), 2.0, places=9)
        self.assertEqual(src, [3.0, 1.0, 2.0])  # pure: no mutation
        self.assertAlmostEqual(width90((x for x in src), 10.0), 2.0, places=9)  # generator
        self.assertEqual(width90([0, 1e9], 1), 0.0)  # min period, max timestamp
        self.assertEqual(width90([0, 1e9], 1e6), 0.0)  # max period

    def test_circular_wrap_around(self) -> None:
        # 9 points span [9.8, 0.2] across period=10 seam; 5.0 is outlier
        ts = [9.8, 9.9, 10.0, 10.1, 10.2, 20.0, 29.85, 29.95, 30.05, 5.0]
        self.assertAlmostEqual(width90(ts, 10.0), 0.4, places=9)

    def test_uniform_and_clustered(self) -> None:
        p = 64.0
        uniform = [i * p / 100.0 for i in range(100)]
        self.assertAlmostEqual(width90(uniform, p), 89.0 * p / 100.0, places=9)
        # 18 tight points in [12.0, 12.2] + 2 outliers
        clustered = [i * 65.536 + 12.0 + (i % 3) * 0.1 for i in range(18)] + [40.0, 50.0]
        self.assertAlmostEqual(width90(clustered, 65.536), 0.2, places=9)

    def test_thresholds(self) -> None:
        # ms==20 is fast (20 pts -> float); ms>20 is slow (19 pts -> None)
        fast_20 = [(i * 64.0, 20.0) for i in range(20)]
        slow_19 = [(i * 64.0, 20.001) for i in range(19)]
        res = summarize(fast_20 + slow_19)
        self.assertEqual(len(res), 6)
        for (_, per) in res:
            self.assertIs(type(per), float)
        for p in PERIODS:
            self.assertEqual(res[(False, p)][0], 20)
            self.assertIsNotNone(res[(False, p)][1])
            self.assertEqual(res[(True, p)], (19, None))
        # Boundary values 0 and 1e9; 20 slow pts now yield numeric width
        res2 = summarize(fast_20[:19] + slow_19 + [(1e9, 1e9)])
        for p in PERIODS:
            self.assertEqual(res2[(False, p)], (19, None))
            self.assertEqual(res2[(True, p)][0], 20)
            self.assertIsNotNone(res2[(True, p)][1])
        self.assertEqual(summarize([(0.0, 0.0)])[(False, 64.0)], (1, None))

    def test_control_periods(self) -> None:
        # Slow replies phase-locked to 65.536ms; control periods 64/66 disperse them
        slow = [(k * 65.536 + (k % 5) * 0.05, 25.0) for k in range(200)]
        fast = [(k * 65.536 / 200.0, 10.0) for k in range(200)]
        res = summarize(slow + fast)
        self.assertEqual(res[(True, 65.536)][0], 200)
        self.assertLessEqual(res[(True, 65.536)][1], 0.25)
        self.assertGreater(res[(True, 64.0)][1], 50.0)
        self.assertGreater(res[(True, 66.0)][1], 50.0)
        self.assertGreater(res[(False, 65.536)][1], 50.0)

    def test_invalid_inputs(self) -> None:
        bad_periods = [True, False, 0, 0.99, -64, 1e6 + 1, float("nan"), float("inf"), float("-inf"), 10**400, "64", None]
        for p in bad_periods:
            with self.assertRaises(ValueError):
                width90([], p)  # must validate period even when empty
            with self.assertRaises(ValueError):
                width90([1.0], p)
        bad_vals = [True, False, -0.1, 1e9 + 1, float("nan"), float("inf"), float("-inf"), 10**400, -10**400, "1", None, 1 + 0j]
        for v in bad_vals:
            with self.assertRaises(ValueError):
                width90([v], 64.0)
            with self.assertRaises(ValueError):
                summarize([(v, 1.0)])
            with self.assertRaises(ValueError):
                summarize([(1.0, v)])
        for bad_seq in [None, 123, "", "12"]:
            with self.assertRaises(ValueError):
                width90(bad_seq, 64.0)
            with self.assertRaises(ValueError):
                summarize(bad_seq)
        for bad_pair in [(1.0,), (1.0, 2.0, 3.0), "ab", 123]:
            with self.assertRaises(ValueError):
                summarize([bad_pair])


if __name__ == "__main__":
    unittest.main()
