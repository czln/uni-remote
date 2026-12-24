"""Unit tests for visible_age."""

from __future__ import annotations

import random
import unittest

from visible_age import visible_age

EXPECTED_KEYS = {
    "meanMs",
    "p50Ms",
    "p95Ms",
    "p99Ms",
    "over50Pct",
    "over100Pct",
    "peakMs",
}


class VisibleAgeTests(unittest.TestCase):
    def assert_metrics(self, actual: dict[str, float], expected: dict[str, float]) -> None:
        self.assertEqual(set(actual.keys()), EXPECTED_KEYS)
        for key, value in actual.items():
            self.assertIs(type(value), float, f"{key} should be float")
            self.assertAlmostEqual(value, expected[key], places=12, msg=key)

    def test_single_uniform_hold_and_initial_latency(self) -> None:
        res = visible_age([(0, 0), (100_000, 100_000)], 0, 100_000)
        self.assert_metrics(
            res,
            {
                "meanMs": 50.0,
                "p50Ms": 50.0,
                "p95Ms": 95.0,
                "p99Ms": 99.0,
                "over50Pct": 50.0,
                "over100Pct": 0.0,
                "peakMs": 100.0,
            },
        )

        # Frame presented at 20 ms with capture at 10 ms, held to 120 ms -> age in [10, 110) ms
        res2 = visible_age([(20_000, 10_000), (120_000, 120_000)], 20_000, 120_000)
        self.assert_metrics(
            res2,
            {
                "meanMs": 60.0,
                "p50Ms": 60.0,
                "p95Ms": 105.0,
                "p99Ms": 109.0,
                "over50Pct": 60.0,
                "over100Pct": 10.0,
                "peakMs": 110.0,
            },
        )

    def test_long_freeze_uses_continuous_time_not_frame_count(self) -> None:
        # 100 smooth 10 ms frames over [0, 1000 ms), then one 1000 ms freeze over [1000, 2000 ms).
        points = [(i * 10_000, i * 10_000) for i in range(100)]
        points.append((1_000_000, 1_000_000))
        points.append((2_000_000, 2_000_000))

        res = visible_age(points, 0, 2_000_000)
        self.assert_metrics(
            res,
            {
                "meanMs": 252.5,
                "p50Ms": 1000.0 / 101.0,
                "p95Ms": 900.0,
                "p99Ms": 980.0,
                "over50Pct": 47.5,
                "over100Pct": 45.0,
                "peakMs": 1000.0,
            },
        )

    def test_repeated_and_regressing_captures(self) -> None:
        # Same source image (capture=0) re-presented three times across [0, 60 ms).
        repeated = [(0, 0), (20_000, 0), (40_000, 0), (60_000, 60_000)]
        self.assert_metrics(
            visible_age(repeated, 0, 60_000),
            {
                "meanMs": 30.0,
                "p50Ms": 30.0,
                "p95Ms": 57.0,
                "p99Ms": 59.4,
                "over50Pct": 100.0 / 6.0,
                "over100Pct": 0.0,
                "peakMs": 60.0,
            },
        )

        # Capture timestamp regresses from 10 ms back to 5 ms at t=20 ms.
        # Ages: [0,10), [0,10), [15,25) ms -> total 30 ms.
        regressing = [(0, 0), (10_000, 10_000), (20_000, 5_000), (30_000, 30_000)]
        self.assert_metrics(
            visible_age(regressing, 0, 30_000),
            {
                "meanMs": 10.0,
                "p50Ms": 7.5,
                "p95Ms": 23.5,
                "p99Ms": 24.7,
                "over50Pct": 0.0,
                "over100Pct": 0.0,
                "peakMs": 25.0,
            },
        )

    def test_exact_percentile_crossing_gap_in_age_support(self) -> None:
        # Age support is [0, 10) ms (50%) U [110, 120) ms (50%), with a 100 ms gap [10, 110).
        # p50 hits the exact left edge of the gap (10.0 ms); p95 and p99 cross the gap.
        pts_gap_50 = [(100_000, 100_000), (110_000, 0), (120_000, 120_000)]
        self.assert_metrics(
            visible_age(pts_gap_50, 100_000, 120_000),
            {
                "meanMs": 60.0,
                "p50Ms": 10.0,
                "p95Ms": 119.0,
                "p99Ms": 119.8,
                "over50Pct": 50.0,
                "over100Pct": 50.0,
                "peakMs": 120.0,
            },
        )

        # Age support is [0, 19) ms (95%) U [200, 201) ms (5%), gap [19, 200).
        # Exact integer target prevents float drift from jumping p95 across the gap.
        pts_gap_95 = [(200_000, 200_000), (219_000, 19_000), (220_000, 220_000)]
        self.assert_metrics(
            visible_age(pts_gap_95, 200_000, 220_000),
            {
                "meanMs": (19 * 9.5 + 1 * 200.5) / 20.0,
                "p50Ms": 10.0,
                "p95Ms": 19.0,
                "p99Ms": 200.8,
                "over50Pct": 5.0,
                "over100Pct": 5.0,
                "peakMs": 201.0,
            },
        )

        # Age support is [0, 40) ms (40%) U [140, 200) ms (60%); p50 strictly crosses the gap.
        pts_gap_cross_50 = [(200_000, 200_000), (240_000, 100_000), (300_000, 300_000)]
        self.assert_metrics(
            visible_age(pts_gap_cross_50, 200_000, 300_000),
            {
                "meanMs": (40 * 20.0 + 60 * 170.0) / 100.0,
                "p50Ms": 150.0,
                "p95Ms": 195.0,
                "p99Ms": 199.0,
                "over50Pct": 60.0,
                "over100Pct": 60.0,
                "peakMs": 200.0,
            },
        )

    def test_out_of_window_points_clipping_and_large_timestamps(self) -> None:
        base = 1_700_000_000_000_000
        points = [
            (base + 0, base + 0),          # strictly before window
            (base + 10_000, base + 0),     # strictly before window
            (base + 20_000, base + 20_000),  # straddles start=60_000 -> clipped [40, 100) ms
            (base + 120_000, base + 120_000),  # straddles end=180_000 -> clipped [0, 60) ms
            (base + 220_000, base + 220_000),  # strictly after window
            (base + 500_000, base + 0),        # huge out-of-window age, must be ignored
        ]
        snapshot = list(points)
        res = visible_age(points, base + 60_000, base + 180_000)
        self.assertEqual(points, snapshot)  # pure function, no mutation
        self.assert_metrics(
            res,
            {
                "meanMs": 50.0,
                "p50Ms": 50.0,
                "p95Ms": 94.0,
                "p99Ms": 98.8,
                "over50Pct": 50.0,
                "over100Pct": 0.0,
                "peakMs": 100.0,
            },
        )

        # Single hold strictly bracketing the whole window [start, end)
        single_bracket = [(0, 0), (10_000, 5_000), (100_000, 90_000), (200_000, 200_000)]
        self.assert_metrics(
            visible_age(single_bracket, 25_000, 75_000),
            {
                "meanMs": 45.0,
                "p50Ms": 45.0,
                "p95Ms": 67.5,
                "p99Ms": 69.5,
                "over50Pct": 40.0,
                "over100Pct": 0.0,
                "peakMs": 70.0,
            },
        )

    def test_malformed_inputs_raise_value_error(self) -> None:
        valid_pts = [(0, 0), (100, 100)]
        bad_calls = [
            # Invalid windows
            (valid_pts, 50, 50),
            (valid_pts, 60, 50),
            (valid_pts, -1, 50),
            (valid_pts, 0, -1),
            # Non-int / bool start or end
            (valid_pts, False, 100),
            (valid_pts, 0, True),
            (valid_pts, 0.0, 100),
            (valid_pts, 0, 100.0),
            (valid_pts, "0", 100),
            (valid_pts, None, 100),
            # Non-bracketing points
            ([], 0, 10),
            ([(0, 0)], 0, 10),
            ([(10, 10), (100, 100)], 0, 100),
            ([(0, 0), (99, 99)], 0, 100),
            # Unsorted or duplicate presentation timestamps (including outside window)
            ([(0, 0), (50, 50), (50, 50), (100, 100)], 0, 100),
            ([(0, 0), (60, 60), (50, 50), (100, 100)], 0, 100),
            ([(0, 0), (100, 100), (120, 120), (120, 120)], 0, 100),
            # Future capture (inside and outside window)
            ([(0, 1), (100, 100)], 0, 100),
            ([(0, 0), (100, 101)], 0, 100),
            ([(0, 0), (100, 100), (200, 201)], 0, 100),
            # Negative or non-int/bool timestamps in points
            ([(-1, -1), (100, 100)], 0, 100),
            ([(0, -1), (100, 100)], 0, 100),
            ([(False, 0), (100, 100)], 0, 100),
            ([(0, True), (100, 100)], 0, 100),
            ([(0.0, 0), (100, 100)], 0, 100),
            ([(0, 0.0), (100, 100)], 0, 100),
            ([(0, "0"), (100, 100)], 0, 100),
            # Malformed containers and elements
            (None, 0, 100),
            (123, 0, 100),
            ("01", 0, 100),
            ({(0, 0), (100, 100)}, 0, 100),
            ([(0,), (100, 100)], 0, 100),
            ([(0, 0, 0), (100, 100)], 0, 100),
            (["00", "99"], 0, 100),
        ]
        for pts, start, end in bad_calls:
            with self.subTest(pts=pts, start=start, end=end):
                with self.assertRaises(ValueError):
                    visible_age(pts, start, end)

    def test_synthetic_traces_match_direct_cdf_definition(self) -> None:
        rng = random.Random(42)
        for _ in range(30):
            n = rng.randint(3, 40)
            pres = 0
            points = []
            for _ in range(n):
                pres += rng.randint(1, 80_000)
                cap = rng.randint(0, pres)
                points.append((pres, cap))
            start = rng.randint(points[0][0], points[-1][0] - 1)
            end = rng.randint(start + 1, points[-1][0])

            res = visible_age(points, start, end)
            clipped = [
                (max(p, start) - c, min(np, end) - c)
                for (p, c), (np, _) in zip(points, points[1:])
                if max(p, start) < min(np, end)
            ]
            window = end - start

            def cdf(age_us: float) -> float:
                return sum(max(0.0, min(age_us, hi) - lo) for lo, hi in clipped) / window

            for pct, key in ((0.50, "p50Ms"), (0.95, "p95Ms"), (0.99, "p99Ms")):
                q_us = res[key] * 1_000.0
                self.assertAlmostEqual(cdf(q_us), pct, places=11)
                self.assertLess(cdf(q_us - 1e-6), pct)

            self.assertAlmostEqual(
                res["over50Pct"],
                (1.0 - cdf(50_000.0)) * 100.0,
                places=11,
            )
            self.assertAlmostEqual(
                res["over100Pct"],
                (1.0 - cdf(100_000.0)) * 100.0,
                places=11,
            )
            self.assertAlmostEqual(res["peakMs"], max(hi for _, hi in clipped) / 1_000.0, places=12)
