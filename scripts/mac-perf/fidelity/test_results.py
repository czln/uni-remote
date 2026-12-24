"""Small synthetic fixtures only. Never runs Replay or calls VideoToolbox."""
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import unittest

M = run_path(str(Path(__file__).with_name("results.py")))
P = M["POOL"]


def trace():
    lines = [P["FIELDS"]]
    for i in range(P["TICKS"]):
        t = P["due"](i)
        row = [i + 1, t, t + 10, t + 67, t + 3500, t + 3521, "", 1000, int(not i)]
        if i == 250:
            row[3:] = ["", "", "", "", 0, 0]
        if i == 500:
            row[2:] = ["", "", "", "", "", 0, 0]
        lines.append(",".join(map(str, row)))
    return "\n".join(lines) + "\n"


def data(pattern="motion"):
    pixels = M["PIXELS"]
    rows = [M["HEADER"]]
    for i in range(240, 960):
        if i not in (250, 500):
            rows.append(f"{pattern},{i+1},{i%12},1000,0,1010,0,{pixels},{2*pixels},123,123")
    report = (f"FIDELITY pattern={pattern} accepted=1018 scored=718 "
              "yPsnr=48.130804 uvPsnr=42.110204 edgeMAE=1.000000\n")
    return "\n".join(rows) + "\n", report


class ReplayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = trace()
        cls.count, cls.cohort = M["plan"](cls.source)

    def calculate(self, body, report, pattern="motion", counts=None):
        return M["analyze"]("01-A", pattern, self.count, self.cohort, body, report,
                            counts if counts is not None else {})

    def test_window_and_quality(self):
        entry = self.calculate(*data())
        self.assertEqual((entry["accepted"], entry["scored"], entry["phaseMin"], entry["phaseMax"]),
                         (1018, 718, 59, 60))
        self.assertEqual((entry["yPsnr"], entry["uvPsnr"], entry["edgeMAE"], entry["edgeMAEP95"]),
                         (48.130804, 42.110204, 1., 1.))
        self.assertEqual((entry["byteDeltaPct"], entry["sameSizePct"]), (1., 0.))

    def test_other_pattern_does_not_compare_bytes(self):
        entry = self.calculate(*data("text"), pattern="text")
        self.assertEqual((entry["originalBytes"], entry["byteDeltaPct"], entry["sameSizePct"]), ("", "", ""))

    def test_bad_admission(self):
        for bad in (self.source + "\n", self.source[:-1], self.source.replace("3521,,1000,1", "3521,,1000,0"),
                    self.source.replace("3500,3521,,1000,1", ",,3521,0,0"),
                    self.source.replace("1,0,10,67", "1,0,10,5")):
            with self.assertRaises(ValueError):
                M["plan"](bad)

    def test_phase_and_frame_match(self):
        raw, summary = data()
        for bad in (raw.replace("motion,241,0", "motion,241,1"), raw.replace("motion,241,0", "motion,242,0"),
                    raw.replace("motion", "text"), raw.replace("1000,0,1010", "1001,0,1010"),
                    raw.replace("1000,0,1010", "1000,0,0"), raw.replace("1000,0,1010", "1000,1,1010"),
                    raw.replace(",123,123", ",123,999999"), raw.replace(",123,123", ",123,123.0"),
                    raw.replace(",123,123", ",123,123", 1)[:-1], raw.replace(",123,123", ",124,123", 1)):
            with self.assertRaises(ValueError):
                self.calculate(bad, summary)

    def test_aggregate_and_fingerprint(self):
        raw, summary = data()
        for bad in (summary + "\n", summary.replace("accepted=1018", "accepted=1019"),
                    summary.replace("yPsnr=48.130804", "yPsnr=48.130810"),
                    summary.replace("edgeMAE=1.000000", "edgeMAE=1.011000")):
            with self.assertRaises(ValueError):
                self.calculate(raw, bad)
        with self.assertRaises(ValueError):
            self.calculate(raw, summary, counts={("motion", 2): 120})

    def test_folder_and_explicit_names(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            traces, raw, output = root / "source", root / "raw", root / "out"
            traces.mkdir()
            raw.mkdir()
            names = ["01-A", "02-D"]
            for name in names:
                (traces / f"{name}.csv").write_text(self.source)
                for pattern in M["PATTERNS"]:
                    body, report = data(pattern)
                    (raw / f"{name}-{pattern}.csv").write_text(body)
                    (raw / f"{name}-{pattern}.txt").write_text(report)
            M["verify"](traces, raw, output, names)
            M["verify"](traces, raw, output, names, check_only=True)
            for invalid in ([], ["../A"], names[:1], names + names, ["01-A", "01-D"]):
                with self.assertRaises(ValueError):
                    M["verify"](traces, raw, output, invalid, check_only=True)
            (output / "summary.csv").write_text("truncated\n")
            with self.assertRaises(ValueError):
                M["verify"](traces, raw, output, names, check_only=True)

    def test_no_linked_records(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "raw").write_text("line\n")
            (root / "link").symlink_to(root / "raw")
            with self.assertRaises(ValueError):
                M["read"](root / "link", 100)
            with self.assertRaises(ValueError):
                M["read"](root / "raw", 4)
            (root / "raw").write_bytes(b"record\r\n")
            with self.assertRaises(ValueError):
                M["read"](root / "raw", 100)


if __name__ == "__main__":
    unittest.main()
