import csv
import io
import unittest
from unittest.mock import patch

from loop_evidence import control, records


class Evidence(unittest.TestCase):
    def probes(self, values):
        stream = io.StringIO()
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(["ordinal", "replyElapsedMs", "rttMs"])
        for i, ms in enumerate(values):
            writer.writerow([i, (i + 1) * 120, ms])
        return stream.getvalue()

    def test_threshold_per_trial(self):
        sign = self.probes([1] * 100 + [20] * 13 + [21] * 7)
        dense = self.probes([1] * 80 + [54] * 40)
        first, second = control([("4k60", sign), ("1600p120", dense)])
        self.assertEqual(first["rttP50Ms"], 1)
        self.assertEqual(first["rttP95Ms"], 21)
        self.assertEqual(first["over20Ms"], 7)
        self.assertIsNone(first["slow65"])
        self.assertEqual(second["trial"], 2)
        self.assertEqual(second["over20Ms"], 40)
        self.assertGreater(second["slow65"], 0)

    def test_incomplete_or_impossible(self):
        for values in ([1] * 119, [135] + [5] * 119, [1] * 241):
            with self.assertRaises(ValueError):
                list(control([("4k60", self.probes(values))]))

    def test_non_probe_records_rejected(self):
        from pathlib import Path
        with patch('loop_evidence.loop.read', return_value="unrelated line\n"):
            with self.assertRaisesRegex(ValueError, "probe records"):
                next(records(Path("no-files")))


if __name__ == '__main__':
    unittest.main()
