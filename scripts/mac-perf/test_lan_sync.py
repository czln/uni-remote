"""Check the final Metal sync field without devices or the GUI."""
import csv
from io import StringIO
from pathlib import Path
from runpy import run_path
import unittest

lan = run_path(str(Path(__file__).with_name("lan-results.py")))
checked_rows = lan["checked_rows"]
columns = lan["SYNC_COLUMNS"]


def sample(names=columns, value="", transport="metal"):
    cells = {"elapsedMs": "1000", "intervalMs": "1000", "frames": "120",
             "transport": transport, "displaySync": value}
    out = StringIO(newline="")
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(names)
    writer.writerow([cells.get(key, "") for key in names])
    return out.getvalue()


class DisplaySyncTests(unittest.TestCase):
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
