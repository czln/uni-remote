"""Synthetic offline checks for isolated capture/encoder runs."""
import csv
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from local_results import FLAGS, RATES, TIMES, collect, export


def fixture(high=False):
    w, h, hz, n = (2560, 1600, 120, 15) if high else (3840, 2160, 60, 14)
    modes = ["timer", "displayLink"] + (["double"] if high else [])
    lines = []
    for run in (0, 1):
        for mode in (reversed(modes) if run else modes):
            lines.append(f"RUN{run}-{mode}")
            for i in range(1, n+1):
                # Warmup has large outliers. The longest measured interval has zero output.
                frames = 1000 if i <= 2 else 0 if i == 3 else hz
                row = dict.fromkeys(FLAGS, True)
                row.update(dict.fromkeys(TIMES, 999 if i <= 2 else i))
                row.update(dict.fromkeys(RATES, frames))
                row.update(width=w, height=h, targetFps=hz, hz=hz, targetKbps=60000, second=i,
                           sourceMode="oversample" if mode == "double" else mode,
                           intervalMs=2000 if i == 3 else 1000, sourceUpdates=frames,
                           localAckFrames=frames, captureDropped=1, captureCoalesced=2,
                           unrelated="private marker")
                lines.append(json.dumps(row))
    return lines


class LocalResults(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.out = self.root/"results"

    def put(self, group, lines):
        (self.root/f"isolated-{group}.jsonl").write_text("\n".join(lines)+"\n")

    def test_export_and_summary(self):
        self.put("a1", fixture())
        self.put("c2", fixture(True))
        export(self.root, self.out, ["a1", "c2"])
        def read(name):
            text = (self.out/name).read_text()
            self.assertNotIn("unrelated", text)
            self.assertNotIn("private marker", text)
            return list(csv.DictReader(text.splitlines()))
        samples = read("mac-local-samples.csv")
        summary = read("mac-local.csv")
        self.assertEqual((len(samples), len(summary)), (146, 10))
        self.assertEqual([r["sourceMode"] for r in summary[4:]],
                         ["timer", "displayLink", "oversample", "oversample", "displayLink", "timer"])
        for r in summary:
            n, fps = (12, 60) if r["group"] == "a1" else (13, 120)
            self.assertEqual(int(r["samples"]), n)
            self.assertEqual(float(r["seconds"]), n+1)
            self.assertEqual(int(r["localAckFrames"]), fps*(n-1))
            self.assertEqual(int(r["captureDropped"]), n)
            self.assertEqual(int(r["captureCoalesced"]), n*2)
            for k in RATES:
                self.assertAlmostEqual(float(r[k]), fps*(n-1)/(n+1), places=4)
            for k in TIMES:
                self.assertEqual(float(r[k+"Median1s"]), (n+5)/2)

    def test_control_cannot_be_reported_as_a_paced_run(self):
        original = fixture()
        self.put("d1", original)
        with self.assertRaises(ValueError):
            collect(self.root, ["d1"])
        rows = [s if s.startswith("RUN") else json.dumps(dict(json.loads(s), uncapped=True)) for s in original]
        self.put("d1", rows)
        self.put("c1", rows)
        self.assertTrue(all(s["uncapped"] for s in collect(self.root, ["d1"])[1]))
        with self.assertRaises(ValueError):
            collect(self.root, ["c1"])

    def test_missing_fields_status_preset_and_values(self):
        lines = fixture()
        for key, value in [("active", 1), ("primary", False), ("constantTarget", False),
                           ("powerEfficientEncoder", False), ("sourceMode", "oversample"),
                           ("width", 2560), ("height", 1600), ("targetFps", 120), ("hz", 120),
                           ("targetKbps", 100000), ("intervalMs", 0), ("captureDropped", -1),
                           ("sourceUpdates", 0), ("localAckFrames", 0), ("captureFps", True),
                           ("encodeMs", None), ("encodeFps", float("nan")),
                           ("captureQueueMs", float("inf")), ("captureCoalesced", .5), ("second", 2)]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                bad = dict(json.loads(lines[1]), **{key: value})
                self.put("b1", [lines[0], json.dumps(bad), *lines[2:]])
                collect(self.root, ["b1"])
        bad = json.loads(lines[1])
        del bad["captureToDrainP95Ms"]
        self.put("b1", [lines[0], json.dumps(bad), *lines[2:]])
        with self.assertRaises(ValueError):
            collect(self.root, ["b1"])

    def test_reject_truncated_out_of_order_duplicate_and_unexpected_runs(self):
        lines = fixture()
        for bad in [lines[:-1], lines[1:], lines + [lines[0]], ["RUN1-timer", *lines[1:]],
                    [*lines[:30], "RUN1-timer", *lines[31:]], [lines[0], '{"active":true,"active":true}', *lines[2:]]]:
            self.put("b1", bad)
            with self.assertRaises(ValueError):
                export(self.root, self.out, ["b1"])
            self.assertFalse(self.out.exists())
        for groups in [[], ["a3"], ["../a1"], ["a1","a1"]]:
            with self.assertRaises(ValueError):
                collect(self.root, groups)


if __name__ == "__main__":
    unittest.main()
