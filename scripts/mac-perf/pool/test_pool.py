from pathlib import Path
from runpy import run_path
import unittest

trial = run_path(str(Path(__file__).with_name("results.py")))
analyze, due = trial["analyze"], trial["due"]


def fixture():
    lines = [trial["FIELDS"]]
    for i in range(trial["TICKS"]):
        t = due(i)
        # Every successful frame takes just over one period to complete.
        # The last warmup input therefore contributes to measured FPS.
        r = [i + 1, t, t, t + 5, t + 9010, t + 9050, "", 4000, int(i == 0)]
        if i == 240:
            r = [i + 1, t, "", "", "", "", "", 0, 0]
        if i == 241:
            r = [i + 1, t, t, "", "", "", "", 0, 0]
        if i == 959:
            r = [i + 1, t, t, t + 5, "", "", t + 9050, 0, 0]
        lines.append(",".join(map(str, r)))
    report = ("POOL source=vt slots=3 codec=hevc width=3840 height=2160 fps=120 kbps=100000 "
              "images=12 ticks=1020 warmupUs=2000000 stopUs=8000000 "
              "accepted=1018 ready=1017 dropped=1 late=1 rejected=1 steadyReady=718\n")
    return "\n".join(lines) + "\n", report


class PoolTests(unittest.TestCase):
    def test_hardware_and_gate_timings_are_separate(self):
        log, report = fixture()
        for source, n in [("baseline", 2), ("vt", 2), ("vt", 3), ("iosurface", 2), ("iosurface", 3)]:
            metadata = report.replace("source=vt slots=3", f"source={source} slots={n}")
            r = analyze(f"01-{source}-{n}", log, metadata)
            self.assertEqual((r["trial"], r["source"], r["slots"]), (1, source, n))
            self.assertEqual((r["late"], r["rejected"], r["dropped"]), (1, 1, 1))
            self.assertEqual((r["steadyReady"], r["ready"], r["inputs"]), (718, 717, 720))
            self.assertEqual(r["fps"], 119.6667)
            self.assertEqual((r["wakeP50Ms"], r["admissionP95Ms"]), (0, .005))
            self.assertEqual((r["vtP95Ms"], r["callbackP50Ms"], r["scheduledP95Ms"]),
                             (9.005, .04, 9.05))

    def test_invalid_or_ambiguous_metadata(self):
        log, report = fixture()
        for name in ("00-vt-3", "01-baseline-3", "01-VT-3", "01-vt-4", "../01-vt-3", "01-vt-2"):
            with self.assertRaises(ValueError):
                analyze(name, log, report)
        for bad in (report * 2, report.replace("718", "717"), report.replace("slots=3", "slots=2"),
                    report.replace("120", "121"), "", report.rstrip() + " extra"):
            with self.assertRaises(ValueError):
                analyze("1-vt-3", log, bad)

    def test_missing_or_corrupt_rows(self):
        log, report = fixture()
        lines = log.splitlines()

        def edit(frame, field, value):
            copy = lines[:]
            row = copy[frame].split(",")
            row[field] = value
            copy[frame] = ",".join(row)
            return "\n".join(copy)

        candidates = [log[1:], "\n".join(lines[:-1]), log + "\n", edit(1, 0, "01"),
                      edit(2, 1, "8332"), edit(2, 2, "16666"), edit(2, 3, ""),
                      edit(2, 4, "8334"), edit(2, 5, "17342"), edit(2, 6, "9999"),
                      edit(2, 7, "=0"), edit(2, 8, "2"), edit(241, 3, "2000001"),
                      edit(242, 4, "2009999"), edit(960, 7, "1"), edit(960, 6, "1")]
        for bad in candidates:
            with self.assertRaises(ValueError):
                analyze("01-vt-3", bad, report)
