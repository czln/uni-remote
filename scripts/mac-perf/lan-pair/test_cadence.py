"""Synthetic temporary inputs only. No video, network or subprocess."""
import csv
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import unittest

api = run_path(str(Path(__file__).with_name("cadence.py")))
fake = run_path(str(Path(__file__).with_name("test_results.py")))
gather, schedule = api["gather"], api["schedule"]


def populate(root, profile="1440p120", pilot=False, duo=False, change=None):
    for label in schedule(profile, pilot, duo):
        dest = root/label["tag"]
        dest.mkdir()
        meta, rows, echoes = fake["series"](profile, seconds=22)
        meta["senderResponsive"] = True
        arm = label["arm"]
        n = label["block"]
        counter = f"CADENCE {arm} 0 0 0\n" if arm != "C" else f"CADENCE C {2000+n} {n} {n*12}\n"
        if change:
            change(label, meta, rows, echoes)
        for file, raw in zip(("info.json", "samples.csv", "echo.csv", "cadence.txt"),
                             (*fake["data"](meta, rows, echoes), counter), strict=True):
            (dest/file).write_bytes(raw.encode("ascii"))


def read(directory, name):
    with (directory/(name+".csv")).open(encoding="ascii", newline="") as f:
        return list(csv.DictReader(f))


class CadenceTests(unittest.TestCase):
    def test_orders(self):
        self.assertEqual([t["tag"] for t in schedule("1440p120")],
                         ("c14a01 c14b02 c14c03 c14b04 c14c05 c14a06 c14c07 c14a08 c14b09 "
                          "c14c10 c14b11 c14a12 c14b13 c14a14 c14c15 c14a16 c14c17 c14b18").split())
        self.assertEqual([t["tag"] for t in schedule("1980p120", pilot=True)], ["p19a01", "p19b02", "p19c03"])
        self.assertEqual([t["tag"] for t in schedule("1440p120", duo=True)],
                         "d14a01 d14b02 d14b03 d14a04 d14b05 d14a06 d14a07 d14b08".split())
        for args in (("4k120",), ("1440p120", True, True)):
            with self.assertRaises(ValueError):
                list(schedule(*args))

    def test_canonical_counters(self):
        parse = api["deadlines"]
        for arm in "AB":
            self.assertEqual(set(parse(arm, f"CADENCE {arm} 0 0 0\n").values()), {""})
        self.assertEqual(parse("C", "CADENCE C 4000 4000 55\n"),
                         dict(submitted=4000, late=4000, maxLateUs=55, latePct=100))
        self.assertEqual(parse("C", "CADENCE C 1 0 0\n")["latePct"], 0)
        for word in ("0 0 0", "1 2 3", "1 0 3", "4001 0 0", "1.0 0 0", "+1 0 0", "1 -1 5", "1 0 -9",
                     "01 0 0", "1 00 0", "1 1 02", "1  1 1", "1 1 18446744073709551616", "2 0 0 1"):
            with self.subTest(word=word), self.assertRaises(ValueError):
                parse("C", f"CADENCE C {word}\n")
        for arm, bad in (("B", "CADENCE C 5 1 1\n"), ("B", "CADENCE B 1 0 0\n"), ("A", "CADENCE A 0 0 0"),
                         ("A", "CADENCE A 0 0 0\r\n"), ("A", "CADENCE A 0 0 0\n\n"),
                         ("A", "CADENCE A 0 0 0\nCADENCE A 0 0 0\n"), ("C", "CADENCE C 80 1 3x\n")):
            with self.assertRaises(ValueError):
                parse(arm, bad)

    def test_full_pairing_and_summaries(self):
        def change(label, meta, rows, echoes):
            offset = {"A": 0, "B": -1, "C": 2}[label["arm"]]
            rows[0]["dropped"] = 48
            rows[2].update(presentWaitMs=0, dropped=1)
            rows[3]["presentWaitMs"] = 30
            rows[4]["presentWaitMs"] = 3
            rows[-1].update(frameAgeP95Ms=22+offset, inputFrameP95Ms=31+offset, visibleAgeP95Ms=44+offset,
                            presentIntervalP95Ms=18+offset, presentIntervalMaxMs=30+offset)
            if label["tag"] == "c14a01":
                rows[-1].update(inputFrameMs="", inputFrameP95Ms="", inputSamples=0)
            if label["tag"] == "c14b02":
                echoes[:] = [(i, t, 20.001 if t == 3000 else ms) for i, t, ms in echoes]
            if label["tag"] == "c14c05":
                echoes[:] = [(i, t, ms) for i, t, ms in echoes if not 4000 < t <= 5000]

        with TemporaryDirectory() as d:
            root = Path(d)
            out = root/"result"
            populate(root, change=change)
            gather(root, out, "1440p120")
            gather(root, out, "1440p120", verify=True)
            self.assertEqual([len(read(out, n)) for n in ("trials", "intervals", "summary", "groups", "pairs", "paired")],
                             [18, 360, 3, 9, 12, 4])
            trials = read(out, "trials")
            self.assertEqual({r["group"] for r in trials}, {"A"})
            self.assertEqual({r["arm"] for r in trials}, set("ABC"))
            self.assertEqual({r["kbps"] for r in trials}, {"60000"})
            for row in trials:
                self.assertEqual((float(row["presentWaitMs"]), float(row["presentWaitMeanMs"]),
                                  row["presentWaitRows"]), (3, 11, "3"))
                self.assertEqual(row["viewerDropped"], "1")
            a, b, c = read(out, "summary")
            for r in (a, b):
                self.assertEqual((r["submitted"], r["submittedN"], r["lateTotal"], r["maxLateUsPeak"]), ("", "0", "", ""))
            self.assertEqual((c["submittedTotal"], c["lateTotal"], c["maxLateUsPeak"]), ("12021", "21", "72"))
            self.assertAlmostEqual(float(c["latePctOverall"]), 2100/12021, places=6)
            self.assertEqual(a["inputFrameP95MsN"], "5")
            self.assertEqual(a["viewerDroppedTotal"], "6")
            self.assertEqual(a["tcpRetransmitsTotal"], "")
            for r in read(out, "pairs"):
                expected = -1 if r["comparison"] == "B-A" else 2
                for key in ("presentIntervalP95Ms", "presentIntervalMaxMs", "frameAgeP95Ms", "visibleAgeP95Ms"):
                    self.assertEqual(float(r[key+"Delta"]), expected)
                self.assertEqual(r["inputFrameP95MsDelta"] == "", r["block"] == "1")
                self.assertNotIn("lateDelta", r)
            pairs = read(out, "paired")
            self.assertEqual([r["pairs"] for r in pairs], ["6", "5", "6", "5"])
            self.assertEqual([r["inputFrameP95MsDeltaN"] for r in pairs], ["5", "5", "5", "4"])
            self.assertEqual([r["frameAgeP95MsDelta"] for r in pairs], ["-1.0", "-1.0", "2.0", "2.0"])
            self.assertNotIn("submitted", read(out, "intervals")[0])

    def test_duo_and_pilot(self):
        def change(label, meta, rows, echoes):
            rows[2].update(intervalMs=800, elapsedMs=2880, presentFps=75, dropped=1)
            rows[3].update(intervalMs=1200, presentFps=50, dropped=2)
            echoes[:] = [(i, t, 21 if t in (2125, 3000) else 20 if t == 4875 else ms) for i, t, ms in echoes]

        for pilot in (True, False):
            with self.subTest(pilot=pilot), TemporaryDirectory() as d:
                root = Path(d)
                out = root/"result"
                populate(root, "1980p120", pilot, not pilot, change)
                gather(root, out, "1980p120", pilot, not pilot)
                gather(root, out, "1980p120", pilot, not pilot, verify=True)
                self.assertEqual({r["kbps"] for r in read(out, "trials")}, {"100000"})
                self.assertEqual(len(read(out, "pairs")), 2 if pilot else 4)
                self.assertEqual([r["arm"] for r in read(out, "summary")], list("ABC" if pilot else "AB"))
                self.assertEqual([r["comparison"] for r in read(out, "paired")],
                                 ["B-A", "B-A", "C-A", "C-A"] if pilot else ["B-A", "B-A"])
                for r in read(out, "paired"):
                    if r["subset"] == "fullyNormal":
                        self.assertEqual((r["pairs"], r["presentFpsDelta"]), ("0", ""))
                normal, slow, missing = read(out, "groups")[:3]
                self.assertEqual((float(slow["presentFps"]), int(slow["viewerDropped"])), (60, 3 if pilot else 12))
                self.assertEqual(int(slow["intervals"]), 2 if pilot else 8)
                self.assertEqual(missing["presentFps"], "")
                self.assertEqual(normal["echoOver20Ms"], "0")

    def test_refuse_wrong_identity_metadata_and_extra_files(self):
        for field, value in (("source", "window"), ("kbps", 100000), ("seconds", 21), ("senderResponsive", False),
                             ("renderer", "moonlight"), ("encoder", "sunshine")):
            with self.subTest(field=field), TemporaryDirectory() as d:
                root = Path(d)
                populate(root, pilot=True, change=lambda label, m, r, e: m.update({field: value}))
                with self.assertRaises(ValueError):
                    gather(root, root/"out", "1440p120", pilot=True)
                self.assertFalse((root/"out").exists())

    def test_reject_tampering_and_links(self):
        with TemporaryDirectory() as d:
            root = Path(d)
            out = root/"result"
            populate(root, pilot=True)
            gather(root, out, "1440p120", pilot=True)
            (out/"summary.csv").write_bytes(b"broken")
            with self.assertRaises(ValueError):
                gather(root, out, "1440p120", pilot=True, verify=True)
            extra = root/"p14c03"/"extra"
            extra.touch()
            with self.assertRaises(ValueError):
                gather(root, root/"other", "1440p120", pilot=True)
            extra.unlink()
            path = root/"p14c03"/"cadence.txt"
            path.unlink()
            path.symlink_to(root/"p14a01"/"cadence.txt")
            with self.assertRaises(ValueError):
                gather(root, root/"other", "1440p120", pilot=True)
            self.assertFalse((root/"other").exists())


if __name__ == "__main__":
    unittest.main()
