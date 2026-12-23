"""Unit tests for audit_intervals.analyze using synthesized in-memory rows."""

import copy
import unittest
from typing import Dict, List

from audit_intervals import analyze, export_archive
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
import csv

EXPECTED_KEYS = {
    "total_intervals",
    "low_intervals",
    "low_ms_ratio",
    "longest_low_ms",
    "low_transit_p95_high",
    "low_transit_p95_observed",
    "low_encode_high",
    "low_encode_observed",
    "low_present_wait_high",
    "low_present_wait_observed",
    "low_tcp_retransmits_increased",
    "low_tcp_retransmits_observed",
    "low_rtt_p95_high",
    "low_rtt_p95_observed",
}


def _row(
    elapsed: str,
    interval: str,
    frames: str,
    *,
    present_fps: str = "60.0",
    rtt: str = "10.0",
    transit: str = "10.0",
    encode: str = "5.0",
    wait: str = "2.0",
    tcp: str = "0",
    **extra: str,
) -> Dict[str, str]:
    data = {
        "elapsedMs": elapsed,
        "intervalMs": interval,
        "frames": frames,
        "presentFps": present_fps,
        "rttP95Ms": rtt,
        "transitP95Ms": transit,
        "encodeMs": encode,
        "presentWaitMs": wait,
        "tcpRetransmits": tcp,
    }
    data.update(extra)
    return data


class TestAnalyzeIntervals(unittest.TestCase):
    def test_60fps_warmup_ignored_and_observations_counted(self) -> None:
        rows: List[Dict[str, str]] = [
            _row(
                "0", "0", "0",
                present_fps="0", rtt="99", transit="99", encode="99", wait="99", tcp="1",
                sessionId="sess-abc", region="us-east",
            ),
            _row(
                "1000", "1000", "10",
                present_fps="10", rtt="99", transit="99", encode="99", wait="99", tcp="5",
                sessionId="sess-abc", region="us-east",
            ),
            # Row 2: delta=57 in 1000ms -> 57.0 FPS == 95% of 60 -> NOT low
            _row(
                "2000", "1000", "67",
                present_fps="50", rtt="80", transit="80", encode="40", wait="40", tcp="7",
                sessionId="sess-abc",
            ),
            # Row 3: delta=56 -> LOW; all 5 observations exceed thresholds
            _row(
                "3000", "1000", "123",
                present_fps="60", rtt="33.34", transit="33.34", encode="16.67", wait="16.67", tcp="8",
                notes="spike",
            ),
            # Row 4: delta=56 -> LOW; all 5 observations at/below thresholds
            _row(
                "4000", "1000", "179",
                present_fps="56", rtt="33.33", transit="33.33", encode="16.66", wait="16.66", tcp="8",
            ),
            # Row 5: delta=60 -> OK (breaks streak)
            _row("5000", "1000", "239", tcp="8"),
            # Row 6: delta=85 in 1500ms -> 56.667 FPS -> LOW; all optional cells blank
            _row(
                "6500", "1500", "324",
                present_fps="", rtt="", transit="", encode="", wait="", tcp="",
            ),
        ]
        snapshot = copy.deepcopy(rows)
        result = analyze(rows, 60)

        self.assertEqual(rows, snapshot)
        self.assertEqual(set(result.keys()), EXPECTED_KEYS)
        for val in result.values():
            self.assertIsInstance(val, (int, float))
            self.assertNotIsInstance(val, bool)

        self.assertEqual(result["total_intervals"], 5)
        self.assertEqual(result["low_intervals"], 3)
        self.assertAlmostEqual(result["low_ms_ratio"], 3500.0 / 5500.0, places=9)
        self.assertEqual(result["longest_low_ms"], 2000.0)

        self.assertEqual(result["low_transit_p95_high"], 1)
        self.assertEqual(result["low_transit_p95_observed"], 2)
        self.assertEqual(result["low_encode_high"], 1)
        self.assertEqual(result["low_encode_observed"], 2)
        self.assertEqual(result["low_present_wait_high"], 1)
        self.assertEqual(result["low_present_wait_observed"], 2)
        self.assertEqual(result["low_tcp_retransmits_increased"], 1)
        self.assertEqual(result["low_tcp_retransmits_observed"], 2)
        self.assertEqual(result["low_rtt_p95_high"], 1)
        self.assertEqual(result["low_rtt_p95_observed"], 2)

    def test_120fps_thresholds_and_present_fps_ignored(self) -> None:
        rows = [
            _row("0", "0", "0", tcp="0"),
            _row("1000", "1000", "120", tcp="0"),
            # Exactly 95% of 120 = 114.0 FPS -> NOT low even with low presentFps
            _row("2000", "1000", "234", present_fps="70.0", rtt="50", transit="50", encode="20", wait="20", tcp="0"),
            # 113.0 FPS -> LOW even with high presentFps
            # frame=8.3333ms, 2*frame=16.6667ms
            _row(
                "3000", "1000", "347",
                present_fps="120.0", rtt="16.66", transit="16.67", encode="8.34", wait="8.33", tcp="1",
            ),
            # 113.0 FPS -> LOW, opposite boundary checks
            _row(
                "4000", "1000", "460",
                present_fps="119.9", rtt="16.67", transit="16.66", encode="8.33", wait="8.34", tcp="1",
            ),
        ]
        result = analyze(rows, 120)
        self.assertEqual(result["total_intervals"], 3)
        self.assertEqual(result["low_intervals"], 2)
        self.assertAlmostEqual(result["low_ms_ratio"], 2.0 / 3.0, places=9)
        self.assertEqual(result["longest_low_ms"], 2000.0)
        self.assertEqual(result["low_transit_p95_high"], 1)
        self.assertEqual(result["low_transit_p95_observed"], 2)
        self.assertEqual(result["low_encode_high"], 1)
        self.assertEqual(result["low_encode_observed"], 2)
        self.assertEqual(result["low_present_wait_high"], 1)
        self.assertEqual(result["low_present_wait_observed"], 2)
        self.assertEqual(result["low_tcp_retransmits_increased"], 1)
        self.assertEqual(result["low_tcp_retransmits_observed"], 2)
        self.assertEqual(result["low_rtt_p95_high"], 1)
        self.assertEqual(result["low_rtt_p95_observed"], 2)

    def test_missing_optional_columns_are_valid(self) -> None:
        # Omit rttP95Ms, tcpRetransmits, transitP95Ms, encodeMs completely
        rows = [
            {"elapsedMs": "0", "intervalMs": "0", "frames": "0", "presentWaitMs": "1"},
            {"elapsedMs": "1000", "intervalMs": "1000", "frames": "60", "presentWaitMs": "1"},
            {"elapsedMs": "2000", "intervalMs": "1000", "frames": "110", "presentWaitMs": "20.5"},
        ]
        result = analyze(rows, 60)
        self.assertEqual(set(result.keys()), EXPECTED_KEYS)
        self.assertEqual(result["total_intervals"], 1)
        self.assertEqual(result["low_intervals"], 1)
        self.assertEqual(result["low_ms_ratio"], 1.0)
        self.assertEqual(result["longest_low_ms"], 1000.0)
        self.assertEqual(result["low_transit_p95_observed"], 0)
        self.assertEqual(result["low_transit_p95_high"], 0)
        self.assertEqual(result["low_encode_observed"], 0)
        self.assertEqual(result["low_encode_high"], 0)
        self.assertEqual(result["low_present_wait_observed"], 1)
        self.assertEqual(result["low_present_wait_high"], 1)
        self.assertEqual(result["low_tcp_retransmits_observed"], 0)
        self.assertEqual(result["low_tcp_retransmits_increased"], 0)
        self.assertEqual(result["low_rtt_p95_observed"], 0)
        self.assertEqual(result["low_rtt_p95_high"], 0)

    def test_tcp_delta_uses_immediate_previous_second_only(self) -> None:
        rows = [
            _row("0", "0", "0", tcp="0"),
            _row("1000", "1000", "60", tcp="2"),
            # Row 2 uses row 1 baseline (3 > 2 -> observed & increased)
            _row("2000", "1000", "110", tcp="3"),
            # Row 3 missing tcp -> not observed
            _row("3000", "1000", "160", tcp=""),
            # Row 4 has tcp=5, but row 3 was missing -> cannot compare to previous second
            _row("4000", "1000", "210", tcp="5"),
        ]
        result = analyze(rows, 60)
        self.assertEqual(result["low_intervals"], 3)
        self.assertEqual(result["low_tcp_retransmits_observed"], 1)
        self.assertEqual(result["low_tcp_retransmits_increased"], 1)

    def test_unequal_intervals_ms_weighted_ratio_and_longest_streak(self) -> None:
        rows = [
            _row("0", "0", "0"),
            _row("1000", "1000", "60"),
            # 500ms low (28 frames -> 56 FPS)
            _row("1500", "500", "88"),
            # 1500ms ok (90 frames -> 60 FPS)
            _row("3000", "1500", "178"),
            # 1000ms low + 1000ms low -> streak 2000ms
            _row("4000", "1000", "228"),
            _row("5000", "1000", "278"),
        ]
        result = analyze(rows, 60)
        self.assertEqual(result["total_intervals"], 4)
        self.assertEqual(result["low_intervals"], 3)
        self.assertAlmostEqual(result["low_ms_ratio"], 2500.0 / 4000.0, places=9)
        self.assertEqual(result["longest_low_ms"], 2000.0)

    def test_empty_and_warmup_only_sessions(self) -> None:
        for rows in (
            [],
            [_row("0", "0", "0")],
            [_row("0", "0", "0"), _row("1000", "1000", "30")],
        ):
            result = analyze(rows, 60)
            self.assertEqual(set(result.keys()), EXPECTED_KEYS)
            self.assertEqual(result["total_intervals"], 0)
            self.assertEqual(result["low_intervals"], 0)
            self.assertEqual(result["low_ms_ratio"], 0.0)
            self.assertEqual(result["longest_low_ms"], 0.0)

    def test_validation_rejects_bad_targets_and_containers(self) -> None:
        rows = [_row("0", "0", "0"), _row("1000", "1000", "60")]
        for bad_target in (0, 30, 90, -60, 60.0, "60", True, False, None):
            with self.assertRaises(ValueError):
                analyze(rows, bad_target)  # type: ignore[arg-type]
        for bad_rows in ("abc", 123, None, [123]):
            with self.assertRaises(ValueError):
                analyze(bad_rows, 60)  # type: ignore[arg-type]

    def test_validation_time_interval_and_counter_invariants(self) -> None:
        # intervalMs=0 forbidden after row 0
        with self.assertRaises(ValueError):
            analyze([_row("0", "0", "0"), _row("1000", "0", "60")], 60)
        with self.assertRaises(ValueError):
            analyze(
                [_row("0", "0", "0"), _row("1000", "1000", "60"), _row("2000", "0", "120")],
                60,
            )
        # elapsedMs must strictly increase
        with self.assertRaises(ValueError):
            analyze([_row("1000", "0", "0"), _row("1000", "1000", "60")], 60)
        with self.assertRaises(ValueError):
            analyze([_row("1000", "0", "0"), _row("900", "1000", "60")], 60)
        # frames non-negative, integer, non-decreasing
        with self.assertRaises(ValueError):
            analyze([_row("0", "0", "-1")], 60)
        with self.assertRaises(ValueError):
            analyze([_row("0", "0", "1.5")], 60)
        with self.assertRaises(ValueError):
            analyze([_row("0", "0", "10"), _row("1000", "1000", "9")], 60)
        # tcpRetransmits non-negative, integer, non-decreasing (even across blank)
        with self.assertRaises(ValueError):
            analyze([_row("0", "0", "0", tcp="-1")], 60)
        with self.assertRaises(ValueError):
            analyze([_row("0", "0", "0", tcp="1.5")], 60)
        with self.assertRaises(ValueError):
            analyze(
                [_row("0", "0", "0", tcp="5"), _row("1000", "1000", "60", tcp=""), _row("2000", "1000", "120", tcp="4")],
                60,
            )

    def test_validation_non_empty_metrics_must_be_finite_non_negative(self) -> None:
        for field in ("presentFps", "rttP95Ms", "transitP95Ms", "encodeMs", "presentWaitMs"):
            for bad_val in ("-0.1", "nan", "inf", "-inf", "abc", "1_000"):
                bad_row = _row("0", "0", "0")
                bad_row[field] = bad_val
                with self.assertRaises(ValueError):
                    analyze([bad_row], 60)
        # Missing required fields
        for req in ("elapsedMs", "intervalMs", "frames"):
            missing = _row("0", "0", "0")
            del missing[req]
            with self.assertRaises(ValueError):
                analyze([missing], 60)
            blank = _row("0", "0", "0")
            blank[req] = "   "
            with self.assertRaises(ValueError):
                analyze([blank], 60)


class TestArchive(unittest.TestCase):
    def test_dynamic_only(self):
        data = "elapsedMs,intervalMs,frames\n" + "".join(f"{n*1000},1000,{n*60}\n" for n in range(1, 6))
        with TemporaryDirectory() as folder:
            root = Path(folder)
            for name in ("capture50-window-1600p120", "real-idle-desktop", "unrelated-session",
                         "replay1-normal-wide-uni-4k60"):
                (root / (name + ".csv")).write_text(data)
            out = StringIO()
            export_archive(root, out)
            result = list(csv.DictReader(StringIO(out.getvalue())))
            self.assertEqual([row["target"] for row in result], ["120", "60"])
            self.assertEqual([row["low_intervals"] for row in result], ["3", "0"])
            self.assertEqual([row["longest_low_ms"] for row in result], ["3000.0", "0.0"])

    def test_fail_before_any_output(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            dest = root / "capture53-window-4k60.csv"
            for text in ["elapsedMs,intervalMs,frames\n1000,1000,1\n",
                         "elapsedMs,intervalMs,frames,frames\n" + "1,1,1,1\n"*5]:
                dest.write_text(text)
                out = StringIO()
                with self.assertRaises(ValueError):
                    export_archive(root, out)
                self.assertEqual(out.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
