"""In-memory unit tests for window_pairs.py."""

from __future__ import annotations

import csv
import io
import re
import unittest
from typing import Dict, List, Sequence
from unittest import mock

import window_pairs

FIXED_NUMBER_RE = re.compile(r"^-?\d+\.\d{4}$")

BASE_HEADER: List[str] = list(window_pairs.REQUIRED_COLUMNS) + ["extraNote"]


def _base_rows() -> List[Dict[str, str]]:
    """Return a valid, complete 16-row participating dataset in shuffled order."""
    raw_entries = [
        # 1440p60 (2560x1440): A={22,25}, B={23,24}
        ("capture22-window", "1440p60", "2560", "1440", "60.0", "60.0", "2.0", "12.0", "18.0", "0", "0", "0.0", "20.0", "SECRET_NOTE_1"),
        ("capture25-window", "1440p60", "2560", "1440", "60.0", "58.0", "2.5", "14.0", "20.0", "2", "1", "0.5", "22.0", "SECRET_NOTE_2"),
        ("capture23-window", "1440p60", "2560", "1440", "48.0", "50.0", "3.0", "15.0", "21.0", "1", "2", "1.0", "18.0", "SECRET_NOTE_3"),
        ("capture24-window", "1440p60", "2560", "1440", "52.0", "50.0", "3.5", "17.0", "25.0", "3", "4", "2.0", "20.0", "SECRET_NOTE_4"),
        # 4k60 (3840x2160): A={22,25}, B={23,24}
        ("capture22-window", "4k60", "3840", "2160", "54.0", "56.0", "5.0", "20.0", "30.0", "0", "0", "0.0", "40.0", "SECRET_NOTE_5"),
        ("capture25-window", "4k60", "3840", "2160", "58.0", "60.0", "5.5", "22.0", "32.0", "0", "0", "0.0", "42.0", "SECRET_NOTE_6"),
        ("capture23-window", "4k60", "3840", "2160", "56.0", "58.0", "4.5", "18.0", "28.0", "2", "1", "0.5", "38.0", "SECRET_NOTE_7"),
        ("capture24-window", "4k60", "3840", "2160", "56.0", "58.0", "4.5", "20.0", "30.0", "4", "3", "1.5", "40.0", "SECRET_NOTE_8"),
        # 1600p60 (2560x1600): A={26,29}, B={27,28}
        ("capture26-window", "1600p60", "2560", "1600", "59.0", "60.0", "3.0", "15.0", "22.0", "1", "0", "0.2", "25.0", "SECRET_NOTE_9"),
        ("capture29-window", "1600p60", "2560", "1600", "61.0", "60.0", "3.4", "15.5", "24.0", "1", "2", "0.4", "27.0", "SECRET_NOTE_10"),
        ("capture27-window", "1600p60", "2560", "1600", "48.0", "48.0", "3.1", "15.0", "23.0", "0", "0", "0.0", "24.0", "SECRET_NOTE_11"),
        ("capture28-window", "1600p60", "2560", "1600", "48.0", "48.0", "3.3", "15.5", "23.0", "0", "0", "0.0", "26.0", "SECRET_NOTE_12"),
        # 1600p120 (2560x1600): A={26,29}, B={27,28}
        ("capture26-window", "1600p120", "2560", "1600", "100.0", "110.0", "1.8", "8.0", "12.0", "0", "1", "1.5", "50.0", "SECRET_NOTE_13"),
        ("capture29-window", "1600p120", "2560", "1600", "100.0", "114.0", "2.2", "9.0", "14.0", "2", "3", "2.5", "54.0", "SECRET_NOTE_14"),
        ("capture27-window", "1600p120", "2560", "1600", "75.0", "80.0", "2.4", "10.0", "15.0", "4", "5", "3.0", "48.0", "SECRET_NOTE_15"),
        ("capture28-window", "1600p120", "2560", "1600", "85.0", "80.0", "2.6", "10.0", "17.0", "6", "7", "5.0", "50.0", "SECRET_NOTE_16"),
    ]
    rows = [dict(zip(BASE_HEADER, entry)) for entry in raw_entries]
    return list(reversed(rows))


def _render_csv(rows: Sequence[Dict[str, str]], fieldnames: Sequence[str] = BASE_HEADER) -> str:
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=fieldnames, lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


class WindowPairsTests(unittest.TestCase):
    def test_fair_comparison_ignores_unparticipating_and_extra_columns(self) -> None:
        rows = _base_rows()
        # Unparticipating rounds (including invalid values) must be ignored.
        rows.extend(
            [
                dict(
                    zip(
                        BASE_HEADER,
                        ("capture21-window", "1440p60", "999", "999", "NaN", "-5", "bad", "0", "0", "0", "0", "0", "0", "IGNORED_1"),
                    )
                ),
                dict(
                    zip(
                        BASE_HEADER,
                        ("capture30-window", "1600p120", "2560", "1600", "120", "120", "1", "5", "8", "0", "0", "0", "60", "IGNORED_2"),
                    )
                ),
                dict(
                    zip(
                        BASE_HEADER,
                        ("capture22-window", "1600p60", "1", "1", "-1", "-1", "-1", "-1", "-1", "-1", "-1", "-1", "-1", "WRONG_PAIR"),
                    )
                ),
                dict(
                    zip(
                        BASE_HEADER,
                        ("capture26-window", "4k60", "1", "1", "inf", "inf", "inf", "inf", "inf", "inf", "inf", "inf", "inf", "WRONG_PAIR_2"),
                    )
                ),
                dict(
                    zip(
                        BASE_HEADER,
                        ("capture22-window", "1080p60", "1920", "1080", "60", "60", "1", "5", "8", "0", "0", "0", "10", "UNLISTED_PROFILE"),
                    )
                ),
            ]
        )

        output = window_pairs.compare_csv(io.StringIO(_render_csv(rows)))
        self.assertNotIn("SECRET_NOTE", output)
        self.assertNotIn("capture22-window", output)
        self.assertNotIn("1080p60", output)

        parsed = list(csv.DictReader(io.StringIO(output)))
        self.assertEqual(
            [row["profile"] for row in parsed],
            ["1440p60", "4k60", "1600p60", "1600p120"],
        )

        # Output cells must contain only whitelisted profiles and fixed-format numbers.
        for row in parsed:
            self.assertEqual(tuple(row.keys()), window_pairs.OUTPUT_COLUMNS)
            self.assertIn(row["profile"], window_pairs.ALLOWED_PROFILES)
            for col, value in row.items():
                if col == "profile":
                    continue
                self.assertRegex(value, FIXED_NUMBER_RE)

        by_profile = {row["profile"]: row for row in parsed}

        self.assertEqual(
            by_profile["1440p60"],
            {
                "profile": "1440p60",
                "a_presentFps_median": "60.0000",
                "b_presentFps_median": "50.0000",
                "a_captureFps_median": "59.0000",
                "b_captureFps_median": "50.0000",
                "a_encodeMs_median": "2.2500",
                "b_encodeMs_median": "3.2500",
                "a_frameAgeMs_median": "13.0000",
                "b_frameAgeMs_median": "16.0000",
                "a_frameAgeP95Ms_median": "19.0000",
                "b_frameAgeP95Ms_median": "23.0000",
                "a_tcpRetransmits_median": "1.0000",
                "b_tcpRetransmits_median": "2.0000",
                "a_viewerDropped_median": "0.5000",
                "b_viewerDropped_median": "3.0000",
                "a_below95TimePct_median": "0.2500",
                "b_below95TimePct_median": "1.5000",
                "a_mbps_median": "21.0000",
                "b_mbps_median": "19.0000",
                "presentFps_ab_ratio": "1.2000",
                "captureFps_ab_ratio": "1.1800",
                "frameAgeP50_a_minus_b_ms": "-3.0000",
                "frameAgeP95_a_minus_b_ms": "-4.0000",
            },
        )
        self.assertEqual(by_profile["4k60"]["presentFps_ab_ratio"], "1.0000")
        self.assertEqual(by_profile["4k60"]["captureFps_ab_ratio"], "1.0000")
        self.assertEqual(by_profile["4k60"]["frameAgeP50_a_minus_b_ms"], "2.0000")
        self.assertEqual(by_profile["4k60"]["frameAgeP95_a_minus_b_ms"], "2.0000")

        self.assertEqual(by_profile["1600p60"]["presentFps_ab_ratio"], "1.2500")
        self.assertEqual(by_profile["1600p60"]["captureFps_ab_ratio"], "1.2500")
        self.assertEqual(by_profile["1600p60"]["frameAgeP50_a_minus_b_ms"], "0.0000")
        self.assertEqual(by_profile["1600p60"]["frameAgeP95_a_minus_b_ms"], "0.0000")

        self.assertEqual(by_profile["1600p120"]["presentFps_ab_ratio"], "1.2500")
        self.assertEqual(by_profile["1600p120"]["captureFps_ab_ratio"], "1.4000")
        self.assertEqual(by_profile["1600p120"]["frameAgeP50_a_minus_b_ms"], "-1.5000")
        self.assertEqual(by_profile["1600p120"]["frameAgeP95_a_minus_b_ms"], "-3.0000")

    def test_revised_runs_must_remain_separate(self):
        baseline = _base_rows()
        revised = _base_rows()
        for row in revised:
            row["group"] = "capture" + str(12 + int(row["group"][7:-7])) + "-window"
        combined = _render_csv(baseline + revised)
        self.assertEqual(window_pairs.compare_csv(io.StringIO(combined), revised=True),
                         window_pairs.compare_csv(io.StringIO(combined)))
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(_render_csv(baseline)), revised=True)
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(_render_csv(revised)))

    def test_045_alternating_refresh_modes_and_encoder_orders(self):
        columns=BASE_HEADER+["drawableWidth","drawableHeight"]
        base=_base_rows()
        expected=window_pairs.compare_csv(io.StringIO(_render_csv(base)))
        combined=[]
        for mode in ("linked","timer"):
            for r in base:
                n=int(r["group"][7:9])
                i=(n-22)%4
                if mode=="linked":
                    trial=n+44
                else:
                    # A moves to the two middle slots in the second block.
                    trial=(78 if n<26 else 74)+(1,0,3,2)[i]
                combined.append(dict(r,group=f"capture{trial}-window",drawableWidth="1152",drawableHeight="648"))
        all_rows=_render_csv(combined+base,columns)
        for mode in ("linked","timer"):
            self.assertEqual(window_pairs.compare_csv(io.StringIO(all_rows),followup=mode),expected)
            with self.assertRaises(ValueError):
                window_pairs.compare_csv(io.StringIO(all_rows),workspace=True,followup=mode)
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(all_rows),followup="unknown")

    def test_workspace_runs_never_mix_with_prior_viewports(self):
        workspace = _base_rows()
        for row in workspace:
            row["group"] = "capture" + str(32 + int(row["group"][7:-7])) + "-window"
            row.update(drawableWidth=row["width"], drawableHeight=row["height"])
        columns = BASE_HEADER + ["drawableWidth", "drawableHeight"]
        data = _render_csv(_base_rows() + workspace,columns)
        self.assertEqual(window_pairs.compare_csv(io.StringIO(data), workspace=True),
                         window_pairs.compare_csv(io.StringIO(data)))
        workspace[-1]["drawableWidth"] = "1120"
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(_render_csv(workspace,columns)),workspace=True)
        for args in (dict(revised=True,workspace=True),dict(revised=True)):
            with self.assertRaises(ValueError):
                window_pairs.compare_csv(io.StringIO(data), **args)
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(_render_csv(_base_rows())), workspace=True)

    def test_utf8_bom_header_accepted(self) -> None:
        csv_text = "\ufeff" + _render_csv(_base_rows())
        output = window_pairs.compare_csv(io.StringIO(csv_text))
        parsed = list(csv.DictReader(io.StringIO(output)))
        self.assertEqual(len(parsed), 4)

    def test_missing_or_duplicate_required_header_rejected(self) -> None:
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(""))

        rows = _base_rows()
        reduced_cols = [c for c in BASE_HEADER if c != "mbps"]
        reduced_rows = [{c: r[c] for c in reduced_cols} for r in rows]
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(_render_csv(reduced_rows, reduced_cols)))

        dup_header = ",".join(list(window_pairs.REQUIRED_COLUMNS) + ["mbps"]) + "\n"
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(dup_header))

    def test_missing_participating_row_rejected(self) -> None:
        rows = _base_rows()
        rows = [
            r
            for r in rows
            if not (r["group"] == "capture28-window" and r["profile"] == "1600p120")
        ]
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(_render_csv(rows)))

    def test_duplicate_participating_row_rejected(self) -> None:
        rows = _base_rows()
        rows.append(dict(rows[0]))
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(_render_csv(rows)))

    def test_dimension_validation(self) -> None:
        bad_cases = [
            ("1440p60", "1920", "1080"),
            ("4k60", "2560", "1440"),
            ("1600p60", "2560", "1440"),
            ("1600p120", "3840", "2160"),
            ("1440p60", "2560.0", "1440"),
            ("1440p60", "-2560", "1440"),
            ("1440p60", "2_560", "1440"),
        ]
        for profile, width, height in bad_cases:
            with self.subTest(profile=profile, width=width, height=height):
                rows = _base_rows()
                for row in rows:
                    if row["profile"] == profile:
                        row["width"] = width
                        row["height"] = height
                        break
                with self.assertRaises(ValueError):
                    window_pairs.compare_csv(io.StringIO(_render_csv(rows)))

    def test_metric_validation_and_no_raw_leakage(self) -> None:
        sentinel = "SENSITIVE_RAW_PAYLOAD_999"
        bad_values = [sentinel, "NaN", "inf", "-inf", "-0.01", "1_00", ""]
        for bad in bad_values:
            with self.subTest(bad=bad):
                rows = _base_rows()
                rows[0]["encodeMs"] = bad
                with self.assertRaises(ValueError) as ctx:
                    window_pairs.compare_csv(io.StringIO(_render_csv(rows)))
                self.assertNotIn(sentinel, str(ctx.exception))
                self.assertNotIn("SECRET_NOTE", str(ctx.exception))

    def test_zero_baseline_fps_rejected_while_zero_counts_allowed(self) -> None:
        rows = _base_rows()
        for row in rows:
            if row["profile"] == "1440p60" and row["group"] in ("capture23-window", "capture24-window"):
                row["presentFps"] = "0"
        with self.assertRaises(ValueError):
            window_pairs.compare_csv(io.StringIO(_render_csv(rows)))

        rows_neg_zero = _base_rows()
        for row in rows_neg_zero:
            if row["profile"] == "1600p120" and row["group"] in ("capture27-window", "capture28-window"):
                row["tcpRetransmits"] = "-0.0"
        output = window_pairs.compare_csv(io.StringIO(_render_csv(rows_neg_zero)))
        self.assertNotIn("-0.0000", output)
        parsed = {r["profile"]: r for r in csv.DictReader(io.StringIO(output))}
        self.assertEqual(parsed["1600p120"]["b_tcpRetransmits_median"], "0.0000")

    def test_malformed_participating_row_rejected(self) -> None:
        csv_text = _render_csv(_base_rows())
        lines = csv_text.splitlines()
        lines[1] = lines[1] + ",UNEXPECTED_EXTRA_CELL"
        with self.assertRaises(ValueError) as ctx:
            window_pairs.compare_csv(io.StringIO("\n".join(lines) + "\n"))
        self.assertNotIn("UNEXPECTED_EXTRA_CELL", str(ctx.exception))

    def test_cli_in_memory_success_and_safe_errors(self) -> None:
        valid_csv = _render_csv(_base_rows())
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch("builtins.open", return_value=io.StringIO(valid_csv)), mock.patch(
            "sys.stdout", stdout
        ), mock.patch("sys.stderr", stderr):
            code = window_pairs.main(["metrics.csv"])
        self.assertEqual(code, 0)
        self.assertEqual(stderr.getvalue(), "")
        self.assertEqual(len(list(csv.DictReader(io.StringIO(stdout.getvalue())))), 4)

        bad_rows = _base_rows()
        bad_rows[0]["mbps"] = "LEAK_TEST_SECRET_VALUE"
        bad_csv = _render_csv(bad_rows)
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch("builtins.open", return_value=io.StringIO(bad_csv)), mock.patch(
            "sys.stdout", stdout
        ), mock.patch("sys.stderr", stderr):
            code = window_pairs.main(["metrics.csv"])
        self.assertEqual(code, 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertNotIn("LEAK_TEST_SECRET_VALUE", stderr.getvalue())
        self.assertTrue(stderr.getvalue().startswith("error: "))

        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch(
            "builtins.open", side_effect=OSError("/private/secret/path.csv")
        ), mock.patch("sys.stdout", stdout), mock.patch("sys.stderr", stderr):
            code = window_pairs.main(["/private/secret/path.csv"])
        self.assertEqual(code, 1)
        self.assertNotIn("/private/secret/path.csv", stderr.getvalue())

        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch(
            "builtins.open",
            side_effect=UnicodeDecodeError("utf-8", b"\xff\xfe", 0, 1, "bad byte"),
        ), mock.patch("sys.stdout", stdout), mock.patch("sys.stderr", stderr):
            code = window_pairs.main(["metrics.csv"])
        self.assertEqual(code, 1)
        self.assertNotIn("bad byte", stderr.getvalue())

        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch("sys.stdout", stdout), mock.patch("sys.stderr", stderr):
            code = window_pairs.main([])
        self.assertEqual(code, 2)
        self.assertIn("usage:", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
