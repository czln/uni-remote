"""No production trials, network or devices. All exports are synthetic."""
import csv
from decimal import Decimal
from pathlib import Path
from runpy import run_path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

script = Path(__file__).with_name("intervals.py")
api = run_path(str(script))
fake = run_path(str(script.with_name("test_results.py")))
plan = (("prod4", "4k60", "window", "ABBABAAB"),
        ("prod16", "1600p120", "window", "ABBABAAB"),
        ("sim19", "1980p120", "synthetic", "BAABABBA"),
        ("sim4", "4k120", "synthetic", "ABBABAAB"))


def series(profile="4k60", group="A"):
    pair = ("uni", "uni") if group == "A" else ("sunshine", "moonlight")
    m, rows, replies = fake["series"](profile, *pair, seconds=22)
    m["senderResponsive"] = True
    return m, rows, replies


def detail(m, rows, replies, expected=("4k60", "window", "A")):
    return api["intervals"]("prod401", expected, *fake["data"](m, rows, replies))[1]


def varied():
    m, rows, replies = series()
    rows[2].update(intervalMs=800, elapsedMs=2880, presentFps=75, transitP95Ms=0, rtt=0, dropped=1)
    rows[3].update(intervalMs=1200, presentFps=50, transitP95Ms=30, dropped=2)
    replies = [(i, t, 65 if t in (2125, 3000) else ms)
               for i, t, ms in replies if not 4000 < t <= 5000]
    return m, rows, replies


def populate(root, trials):
    tags = []
    for prefix, profile, _, sequence in plan:
        for pos, group in enumerate(sequence, 1):
            tag = f"{prefix}{pos:02d}"
            folder = root/tag
            folder.mkdir()
            values = varied() if prefix == "prod4" and group == "A" else series(profile, group)
            for file, raw in zip(("info.json", "samples.csv", "echo.csv"), fake["data"](*values)):
                (folder/file).write_bytes(raw.encode("ascii"))
            tags.append(tag)
    fake["gather"](root, trials, tags)
    return tags


def read(path):
    with path.open(encoding="ascii", newline="") as f:
        return list(csv.DictReader(f))


class PairedIntervals(unittest.TestCase):
    def test_phase_arrival_open_left_closed_right(self):
        m, rows, _ = series()
        replies = [(i, i*10, 0) for i in range(115)]
        replies += [(115, 2000, 80), (116, 2000.001, 20), (117, 3000, 20),
                    (118, 3000.001, 20.000001), (119, 22000, 0), (120, 22000.001, 99)]
        data = detail(m, rows, replies[::-1])
        self.assertEqual([r["ordinal"] for r in data], list(range(3, 23)))
        self.assertEqual((data[0]["startMs"], data[0]["endMs"]), (2000, 3000))
        self.assertEqual((data[0]["echoSamples"], data[0]["echoOver20Ms"], data[0]["echoClass"]),
                         (2, 0, "normal"))
        self.assertEqual((data[1]["echoSamples"], data[1]["echoOver20Ms"], data[1]["echoClass"]),
                         (1, 1, "slow"))
        self.assertEqual((data[2]["echoMaxMs"], data[2]["echoOver20Ms"], data[2]["echoClass"]),
                         ("", "", "missing"))
        self.assertEqual((data[-1]["echoSamples"], data[-1]["echoMaxMs"]), (1, 0))

    def test_rate_below_threshold_uses_native_duration_without_rounding(self):
        m, rows, replies = series()
        # Exactly 95% at 60 fps, then just below 95% but indistinguishable
        # once rounded. 80 ms delivery offset never changes the rate.
        rows[2].update(presentFps=57, frames=177)
        rows[3].update(presentFps=57000/1000.000001, frames=234, intervalMs=1000.000001)
        for i in range(4, len(rows)):
            rows[i]["frames"] = 60*(i+1)-6
        for r in rows[2:]:
            r.update(ageSamples=1, presentIntervalSamples=1)
        data = detail(m, rows, replies)
        self.assertEqual([r["below95"] for r in data[:3]], [0, 1, 0])
        self.assertEqual([r["presentFps"] for r in data[:2]], [57, 57])

    def test_network_and_host_blanks_have_no_rolling_fallback(self):
        m, rows, replies = series()
        fake["discard_host"](rows[2])
        rows[2].update(rtt="", rttP50Ms="", rttP95Ms="", rttMaxMs="", rttSamples=0,
                       transitP95Ms=0, clockBoundMs="", ageSamples=0, frameAgeMs="", frameAgeP95Ms="")
        rows[2].update(dict.fromkeys(api["pair"]["lan"]["VISIBLE_AGE"], ""))
        rows[3].update(clockBoundMs=0, transitP95Ms="")
        rows[-1].update(frameAgeP95Ms=990, visibleAgeP95Ms=1000, rttMaxMs=7000)
        data = detail(m, rows, replies)
        self.assertEqual((data[0]["clockValid"], data[0]["transitValid"], data[0]["transitP95Ms"]), (0,1,"0"))
        self.assertEqual((data[1]["clockValid"], data[1]["transitValid"], data[1]["transitP95Ms"]), (1,0,""))
        self.assertTrue(all(data[0][k] == "" for k in ("rttMs","encodeFps","hostSampleId","hostIntervalMs")))
        self.assertTrue({"frameAgeP95Ms","visibleAgeP95Ms","rttMaxMs","inputFrameP95Ms"}.isdisjoint(data[-1]))

    def test_interval_end_time_is_not_the_fps_clock(self):
        m, rows, replies = series()
        for row in rows[2:]:
            row["elapsedMs"] += 45
        replies += [(176, 3025, 91)]
        rows[2]["dropped"] = 0
        interval = detail(m, rows, replies)[0]
        self.assertEqual(interval["endMs"] - interval["startMs"], 1045)
        self.assertEqual(interval["intervalMs"], 1000)
        self.assertEqual(interval["echoClass"], "slow")
        self.assertEqual(interval["presentFps"], 60)
        self.assertEqual(interval["frames"], 60)
        self.assertEqual(interval["viewerDropped"], 0)

    def test_source_order_metadata_and_invalid_cells_are_rejected(self):
        m, rows, replies = series()
        for change in (dict(senderResponsive=False), dict(viewerResponsive=False),
                       dict(encoder="sunshine"), dict(source="synthetic"), dict(seconds=21)):
            with self.subTest(change=change), self.assertRaises(ValueError):
                detail(dict(m, **change), rows, replies)
        with self.assertRaises(ValueError):
            detail(m, rows, replies, ("1600p120","window","A"))
        for name, value in [("transitP95Ms","=5"),("rtt","nan"),("dropped",1.2),
                            ("frames",59),("encodeFps","1e500"),("controlRtt","-1")]:
            bad = [r.copy() for r in rows]
            bad[0][name] = value
            with self.subTest(field=name), self.assertRaises(ValueError):
                detail(m, bad, replies)
        with self.assertRaises(ValueError):
            detail(m, rows, replies+[replies[1]])

    def test_all_groups_time_weights_and_missing_classes(self):
        self.assertEqual(api["PLAN"], plan)
        with TemporaryDirectory() as folder:
            root=Path(folder)
            trials,out=root/"trials.csv", root/"output"
            tags=populate(root,trials)
            api["gather"](root,trials,out)
            data = read(out/"intervals.csv")
            self.assertEqual(len(data),640)
            self.assertEqual([r["tag"] for r in data[::20]],tags)
            groups = read(out/"grouped.csv")
            self.assertEqual(len(groups),24)
            self.assertEqual(sum(int(g["intervals"]) for g in groups),640)
            self.assertEqual(sum(int(g["frames"]) for g in groups),38400)
            by = {(g["profile"],g["group"],g["echoClass"]):g for g in groups}
            slow=by["4k60","A","slow"]
            self.assertEqual((slow["trials"],slow["intervals"],slow["echoOver20Ms"]), ("4","8","8"))
            self.assertEqual(float(slow["presentFps"]),60)
            self.assertEqual(float(slow["below95TimeMs"]),4800)
            self.assertEqual(float(slow["below95TimePct"]),60)
            self.assertEqual(float(slow["transitP95MedianMs"]),15)
            self.assertEqual((slow["transitP95Rows"],slow["viewerDropped"]),("8","12"))
            missing=by["4k60","A","missing"]
            self.assertEqual((missing["intervals"], missing["echoSamples"], missing["echoOver20Ms"]), ("4","0",""))
            self.assertEqual(Decimal(missing["durationMs"]),4000)
            normal=by["4k60","B","normal"]
            self.assertEqual((normal["echoOver20Ms"],normal["transitP95MedianMs"]), ("0",""))
            self.assertEqual((normal["viewerDropped"],normal["transitP95Rows"]), ("0","0"))
            absent=by["1980p120","A","slow"]
            self.assertEqual((absent["presentFps"],absent["below95TimePct"],absent["trials"]), ("","","0"))
            self.assertEqual(float(by["4k120","B","normal"]["below95TimePct"]),100)
            api["gather"](root,trials,out,True)
            with self.assertRaises(FileExistsError):
                api["gather"](root,trials,out)
            for file in out.iterdir():
                raw=file.read_bytes()
                file.write_bytes(raw.replace(b"\n",b"\r\n"))
                with self.assertRaises(ValueError):
                    api["gather"](root,trials,out,True)
                file.write_bytes(raw)

    def test_cli_recomputes_reference_and_rejects_reordered_data_without_output(self):
        with TemporaryDirectory() as name:
            root=Path(name)
            trials,out=root/"trials.csv", root/"out"
            populate(root,trials)
            command=[sys.executable,"-B",str(script),str(root),str(trials),str(out)]
            for extra in ([],["--check"]):
                done=subprocess.run(command+extra, capture_output=True, check=True)
                self.assertIn(b"640",done.stdout)
            raw=trials.read_bytes()
            header,a,b,rest=raw.split(b"\n",3)
            for corrupted in (b"\n".join((header,b,a,rest)),raw.replace(b"prod401",b"../private"),
                              raw.replace(b"\n",b"\r\n"),raw.replace(b",530,",b",531,")):
                trials.write_bytes(corrupted)
                result=subprocess.run(command[:-1]+[str(root/"invalid")],capture_output=True)
                self.assertNotEqual(result.returncode,0)
                self.assertNotIn(str(root).encode(),result.stderr)
                self.assertFalse((root/"invalid").exists())
            trials.write_bytes(raw)
            with self.assertRaises(ValueError):
                api["gather"](root,trials,root/"prod401"/"extra")
            (root/"link").symlink_to(out,target_is_directory=True)
            with self.assertRaises(ValueError):
                api["gather"](root,trials,root/"link",True)
            (root/"prod401"/"extra").touch()
            with self.assertRaises(ValueError):
                api["gather"](root,trials,root/"extra")
            self.assertFalse((root/"extra").exists())


if __name__ == "__main__":
    unittest.main()
