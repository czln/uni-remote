"""Check the final Metal sync field without devices or the GUI."""
import csv
from io import StringIO
from pathlib import Path
from runpy import run_path
import unittest

lan = run_path(str(Path(__file__).with_name("lan-results.py")))
checked_rows = lan["checked_rows"]
columns = lan["SYNC_COLUMNS"]


def sample(names=columns, value="", transport="metal", **extra):
    cells = {"elapsedMs": "1000", "intervalMs": "1000", "frames": "120",
             "transport": transport, "displaySync": value, **extra}
    out = StringIO(newline="")
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(names)
    writer.writerow([cells.get(key, "") for key in names])
    return out.getvalue()


class DisplaySyncTests(unittest.TestCase):
    def test_native_extension_requires_metal_transport_and_complete_layout(self):
        native = lan["NATIVE_COLUMNS"]
        self.assertEqual((len(native), native[:94]), (101, lan["FLOW_COLUMNS"]))
        for broken in (native[:-1], native[:-2]+native[-2:][::-1], native[:93]+native[94:]):
            with self.assertRaises(ValueError):
                next(checked_rows(sample(broken)))
        for key, maximum in lan["NATIVE_LIMITS"].items():
            self.assertEqual(next(checked_rows(sample(native, **{key: maximum})))[key], str(maximum))
            self.assertEqual(next(checked_rows(sample(native, **{key: "0.25"})))[key], "0.25")
            for bad in (maximum+1, "-1", "=1", "NaN"):
                with self.subTest(key=key, bad=bad), self.assertRaises(ValueError):
                    next(checked_rows(sample(native, **{key: bad})))
            with self.assertRaises(ValueError):
                next(checked_rows(sample(native, **{key: "0", "transport": "webrtc"})))

    def test_flow_extension_accepts_exact_layout_and_valid_bounded_values(self):
        current = lan["FLOW_COLUMNS"]
        self.assertEqual((len(current), current[:77]), (94, columns))
        for broken in (current[:-1], current[:-2]+current[-2:][::-1], current[:76]+current[77:]):
            with self.assertRaises(ValueError):
                next(checked_rows(sample(broken)))
        self.assertNotIn("skipCredit", next(checked_rows(sample(columns))))
        for key, maximum in lan["FLOW_LIMITS"].items():
            self.assertEqual(next(checked_rows(sample(current, **{key: maximum})))[key], str(maximum))
            for value in [maximum+1, "=1", "-1"] + (["1.5"] if key in lan["COUNTS"] else []):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    next(checked_rows(sample(current, **{key: value})))

    def test_old_missing_and_explicit_false_are_distinct(self):
        self.assertEqual((len(columns), columns[-1]), (77, "displaySync"))
        self.assertEqual(set(columns[:-1]), lan["ALLOWED"])
        self.assertEqual(set(columns[:-5]), lan["LATE_COLUMNS"])
        for n in (72, 76):
            self.assertNotIn("displaySync", next(checked_rows(sample(columns[:n]))))
        for v in ("true", "false", ""):
            self.assertEqual(next(checked_rows(sample(value=v)))["displaySync"], v)

    def test_fail_closed_for_non_metal_or_other_boolean_spellings(self):
        for value in ("1", "0", "FALSE", "True", " false", "true ", "—", "=true", "null"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                next(checked_rows(sample(value=value)))
        for t in ("", "webrtc", "metal "):
            with self.subTest(transport=t), self.assertRaises(ValueError):
                next(checked_rows(sample(value="true", transport=t)))

    def test_only_a_complete_ordered_export_can_add_display_sync(self):
        for header in (columns[:-2]+columns[-1:], columns[:-5]+columns[-1:],
                       columns+columns[-1:], columns[:-2]+columns[-2:][::-1],
                       columns[:3]+columns[3:5][::-1]+columns[5:]):
            with self.subTest(header=header), self.assertRaises(ValueError):
                next(checked_rows(sample(header)))
        raw = sample(value="false")
        for broken in (raw.replace(",false\n", "\n"), raw.replace(",false\n", ",false,\n")):
            with self.assertRaises(ValueError):
                next(checked_rows(broken))
