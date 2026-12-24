"""Controller-free tests. No network, GUI, subprocess or real session required."""
import csv
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import unittest

here = Path(__file__).resolve().parent
api = run_path(str(here/"loopback.py"))
fake = run_path(str(here.parent/"lan-pair"/"test_results.py"))
gather = api["gather"]


def fixture():
    meta, rows, echoes = fake["series"]("4k120", seconds=22)
    meta["senderResponsive"] = True
    return meta, rows, echoes


def trial(root, tag, values):
    path = root/tag
    path.mkdir()
    for name, raw in zip(("info.json", "samples.csv", "echo.csv"), fake["data"](*values), strict=True):
        (path/name).write_bytes(raw.encode("ascii"))


def populate(root, pilot=True, mutate=None):
    for label in api["schedule"](pilot):
        values = fixture()
        if mutate:
            mutate(label, *values)
        trial(root, label["tag"], values)


def read(root, name):
    with (root/(name+".csv")).open(encoding="ascii", newline="") as f:
        return list(csv.DictReader(f))


class AdmissionLoopback(unittest.TestCase):
    def test_plan(self):
        self.assertEqual([s["tag"] for s in api["schedule"](True)], "pma01 pmb02 ptb03 pta04".split())
        full = list(api["schedule"]())
        self.assertEqual([s["tag"] for s in full],
                         ("hma01 hmb02 hmb03 hma04 htb05 hta06 hta07 htb08 "
                          "hta09 htb10 htb11 hta12 hmb13 hma14 hma15 hmb16 "
                          "hmb17 hma18 hma19 hmb20 hta21 htb22 htb23 hta24 "
                          "htb25 hta26 hta27 htb28 hma29 hmb30 hmb31 hma32").split())
        self.assertEqual([s["pair"] for s in full], [(i//2)+1 for i in range(32)])

    def test_explicit_short_run_does_not_hide_missing_or_extra_trials(self):
        with TemporaryDirectory() as d:
            root = Path(d)
            plan = list(api["schedule"]())
            out = root/"short"
            for meta in plan[:8]:
                trial(root, meta["tag"], fixture())
            with self.assertRaises(ValueError):
                gather(root, out)
            gather(root, out, first_eight=True)
            gather(root, out, first_eight=True, verify=True)
            self.assertEqual(len(read(out, "intervals")), 160)
            self.assertEqual(len(read(out, "pairs")), 4)
            trial(root, plan[8]["tag"], fixture())
            with self.assertRaises(ValueError):
                gather(root, out, first_eight=True, verify=True)

    def test_full_order_deltas_and_coverage(self):
        def tweak(label, meta, rows, echoes):
            if label["arm"] == "B":
                rows[-1].update(frameAgeP95Ms=16, inputFrameP95Ms=28.625, visibleAgeP95Ms=25)
                rows[4]["dropped"] = 2
                rows[0]["captureDropped"] = 99
                rows[5]["captureDropped"] = 7
                rows[6]["captureCoalesced"] = 10
                fake["discard_host"](rows[7])
            if label["tag"] == "hma01":
                rows[-1].update(inputFrameMs="", inputFrameP95Ms="", inputSamples=0)
                echoes[:] = [(j, t, 20.001 if t == 3000 else ms) for j, t, ms in echoes]
            if label["tag"] == "hma04":
                echoes[:] = [(j, t, ms) for j, t, ms in echoes if not 2000 < t <= 3000]

        with TemporaryDirectory() as d:
            root = Path(d)
            out = root/"study"
            populate(root, False, tweak)
            gather(root, out)
            gather(root, out, verify=True)
            self.assertEqual({name: len(read(out, name)) for name in ("trials", "intervals", "pairs", "paired",
                                                                       "summary", "groups")},
                             dict(trials=32, intervals=640, pairs=16, paired=4, summary=4, groups=12))
            self.assertEqual({r["group"] for r in read(out, "trials")}, {"A"})
            pairs = read(out, "pairs")
            self.assertEqual([r["order"] for r in pairs[:4]], ["AB", "BA", "BA", "AB"])
            for r in pairs:
                self.assertEqual((float(r["frameAgeP95MsDelta"]), float(r["viewerDroppedDelta"])), (-2, 2))
                self.assertEqual(float(r["visibleAgeP95MsDelta"]), -5)
                self.assertEqual(float(r["hostRowsDelta"]), -1)
                self.assertEqual(float(r["captureDroppedDelta"]), 7)
                self.assertEqual(float(r["captureCoalescedDelta"]), 10)
            self.assertEqual(pairs[0]["inputFrameP95MsDelta"], "")
            self.assertEqual(float(pairs[1]["inputFrameP95MsDelta"]), .625)
            all_motion, normal_motion, all_text, normal_text = read(out, "paired")
            self.assertEqual([r["pairs"] for r in (all_motion, normal_motion, all_text, normal_text)],
                             ["8", "6", "8", "8"])
            self.assertEqual(all_motion["inputFrameP95MsDeltaN"], "7")
            self.assertEqual(normal_motion["inputFrameP95MsDeltaN"], "6")
            a, b = read(out, "summary")[:2]
            self.assertEqual((a["inputFrameP95MsN"], a["fullyNormal"], a["viewerDroppedTotal"]), ("7", "6", "0"))
            self.assertEqual((b["inputFrameP95MsN"], b["fullyNormal"], b["viewerDroppedTotal"]), ("8", "8", "16"))

    def test_echo_windows_and_native_weights(self):
        def tweak(label, meta, rows, echoes):
            if label["tag"] == "pma01":
                rows[2].update(intervalMs=800, elapsedMs=2880, presentFps=75, dropped=1, transitP95Ms=0)
                rows[3].update(intervalMs=1200, presentFps=50, dropped=2, transitP95Ms=30)
                echoes[:] = [(j, t, 27 if t in (2125, 3000) else ms)
                             for j, t, ms in echoes if not 4000 < t <= 5000]
            elif label["tag"] == "ptb03":
                echoes[:] = [(j, t, 20 if t == 2125 else ms) for j, t, ms in echoes]
            for r in rows:
                r["captureQueueMs"] = ""

        with TemporaryDirectory() as d:
            root = Path(d)
            out = root/"study"
            populate(root, mutate=tweak)
            gather(root, out, pilot=True)
            gather(root, out, pilot=True, verify=True)
            normal, slow, missing, _, absent = read(out, "groups")[:5]
            self.assertEqual([r["intervals"] for r in (normal, slow, missing, absent)], ["17", "2", "1", "0"])
            self.assertEqual((float(slow["presentFps"]), float(slow["durationMs"]), slow["viewerDropped"]),
                             (60, 2000, "3"))
            self.assertEqual((float(slow["transitP95MedianMs"]), slow["transitP95Rows"]), (15, "2"))
            self.assertEqual((missing["echoSamples"], missing["echoOver20Ms"]), ("0", ""))
            self.assertEqual((absent["presentFps"], absent["below95TimePct"]), ("", ""))
            self.assertEqual([r["pairs"] for r in read(out, "paired")], ["1", "0", "1", "1"])
            self.assertEqual(read(out, "paired")[1]["presentFpsDelta"], "")
            self.assertTrue(all(r["captureQueueMs"] == "" and r["captureQueueMsN"] == "0"
                                for r in read(out, "summary")))

    def test_refuse_wrong_source_profile_bitrate_or_episode(self):
        for field, value in (("kbps", 60000), ("source", "window"), ("fps", 60), ("seconds", 21),
                             ("renderer", "moonlight"), ("encoder", "sunshine"), ("senderResponsive", False)):
            with self.subTest(field=field), TemporaryDirectory() as d:
                root = Path(d)
                populate(root, mutate=lambda label, meta, r, e: meta.update({field: value}))
                with self.assertRaises(ValueError):
                    gather(root, root/"out", pilot=True)
                self.assertFalse((root/"out").exists())

    def test_refuse_unexpected_files_symlinks_missing_files_and_modified_tables(self):
        with TemporaryDirectory() as d:
            root = Path(d)
            out = root/"out"
            populate(root)
            gather(root, out, pilot=True)
            path = out/"pairs.csv"
            data = path.read_bytes()
            path.write_bytes(data+b"x")
            with self.assertRaises(ValueError):
                gather(root, out, pilot=True, verify=True)
            path.write_bytes(data)
            (out/"unexpected").touch()
            with self.assertRaises(ValueError):
                gather(root, out, pilot=True, verify=True)
            (root/"pma01"/"extra").touch()
            with self.assertRaises(ValueError):
                gather(root, root/"other", pilot=True)
            (root/"pma01"/"extra").unlink()
            raw = root/"pma01"/"samples.csv"
            raw.unlink()
            with self.assertRaises(ValueError):
                gather(root, root/"other", pilot=True)
            raw.symlink_to(root/"pta04"/"samples.csv")
            with self.assertRaises(ValueError):
                gather(root, root/"other", pilot=True)
            self.assertFalse((root/"other").exists())

    def test_adjacent_pairing_required(self):
        x, y, z, w = api["schedule"](True)
        for wrong in ((x,), (x, z), (x, w), (x, dict(y, arm="A")), (x, dict(y, block=2))):
            with self.assertRaises(ValueError):
                api["pair_trials"](wrong)


if __name__ == "__main__":
    unittest.main()
