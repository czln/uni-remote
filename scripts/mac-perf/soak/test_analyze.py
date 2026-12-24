"""Synthetic-only tests. No app process, network, hardware, or archived trial."""
import csv
import json
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import unittest

api = run_path(str(Path(__file__).with_name("analyze.py")))
summarize, gather = api["summarize"], api["gather"]
pair = api["pair"]


def series(order="ABBA", tag="demo", tall=False):
    w, h, fps = (2560, 1600, 120) if tall else (3840, 2160, 60)
    dw, dh = (2560, 1600) if tall else (2582, 1453)
    info = dict(tag=tag, profile="1600p120" if tall else "4k60", order=order, seconds=120,
                firstMs=300, sourceHz=fps+.0000038, width=w, height=h, fps=fps, drawableWidth=dw,
                drawableHeight=dh, liveExports=1, chunkCount=4, visibleSamples=120)
    rows = []
    for n in range(1, 121):
        row = dict.fromkeys(pair["COLUMNS"], "")
        row.update(elapsedMs=1000*n+80, intervalMs=1000, frames=fps*n, presentFps=fps,
                   receiveFps=fps, fps=fps, mbps=52, width=w, height=h, drawableWidth=dw,
                   drawableHeight=dh, codec="H265", transport="metal", powerEfficientDecoder="true",
                   captureFps=fps, encodeFps=fps, sendFps=fps, targetKbps=52000, hostSampleAgeMs=310,
                   hostSampleId=n, hostIntervalMs=1000, dropped=1, clockBoundMs=1, ageSamples=fps,
                   frameAgeMs=20, frameAgeP95Ms=300, visibleAgeP95Ms=400, visibleAgeOver50Pct=20,
                   visibleAgeOver100Pct=1, visibleAgeDurationMs=9800, inputFrameMs=25,
                   inputFrameP95Ms=350, inputSamples=3, inputMatched10s=3, inputPending=0,
                   presentIntervalSamples=fps-1, presentIntervalMs=8, presentIntervalP95Ms=99,
                   presentIntervalMaxMs=195, rttSamples=1, rttP50Ms=5, rttP95Ms=5, rttMaxMs=5)
        rows.append(row)
    return info, rows, [(i, i*110, 4) for i in range(1, 1101)]


def raw(info, rows, replies):
    rtt = "ordinal,replyElapsedMs,rttMs\n"+"".join("%s,%s,%s\n" % r for r in replies)
    return json.dumps(info), api["table"](rows), rtt


def run(info, rows, replies):
    return summarize(info["tag"], *raw(info, rows, replies))


class Windows(unittest.TestCase):
    def test_optional_sync_does_not_change_hud_grouping(self):
        info, rows, replies = series()
        old = run(info, rows, replies)
        for i, row in enumerate(rows):
            row["displaySync"] = ("true", "", "false")[i % 3]
        self.assertEqual(run(info, rows, replies), old)
        rows[2]["displaySync"] = "n/a"
        with self.assertRaises(ValueError):
            run(info, rows, replies)

    def test_counter_edges_and_warmup(self):
        for order in ("ABBA", "BAAB"):
            for tall in (False, True):
                info, rows, replies = series(order=order, tall=tall)
                # Make excluded reports expensive and include an entire
                # transient even on the consecutive B/B or A/A boundary.
                frames = 0
                for n, r in enumerate(rows, 1):
                    b, j = divmod(n-9, 28)
                    included = b >= 0 and j >= 4
                    delta = 30+b if included else 230
                    frames += delta
                    r.update(frames=frames, presentFps=delta, dropped=b+1 if included else 90)
                blocks, summary = run(info, rows, replies)
                self.assertEqual("".join(b["arm"] for b in blocks), order)
                self.assertEqual([b["hudVisible"] for b in blocks], [int(x == "B") for x in order])
                for i, b in enumerate(blocks):
                    self.assertEqual((b["block"], b["firstOrdinal"], b["lastOrdinal"]),
                                     (i+1, 13+28*i, 36+28*i))
                    self.assertEqual((b["snapshot1Ordinal"], b["snapshot2Ordinal"]), (24+28*i, 35+28*i))
                    self.assertEqual((b["frames"], b["intervals"], b["presentFps"], b["viewerDropped"]),
                                     ((30+i)*24, 24, 30+i, (i+1)*24))
                self.assertEqual([(s["arm"], s["intervals"], s["viewerDropped"]) for s in summary],
                                 [("A", 48, 120), ("B", 48, 120)])

    def test_weighting_and_strict_threshold(self):
        m, rows, replies = series()
        # Viewer and host intervals deliberately disagree. Equal frame counts
        # do not imply equal presentation rates across two intervals.
        rows[12].update(intervalMs=1200, presentFps=50, elapsedMs=13081,
                        hostIntervalMs=800, captureFps=100, receiveFps=30)
        row = run(m, rows, replies)[0][0]
        self.assertEqual(row["durationMs"], 24200)
        self.assertEqual(row["hostDurationMs"], 23800)
        self.assertAlmostEqual(row["presentFps"], 24*60/24.2, places=5)
        self.assertAlmostEqual(row["below95TimePct"], 120/24.2, places=5)
        self.assertAlmostEqual(row["captureFps"], (60*23+100*.8)/23.8, places=5)
        self.assertAlmostEqual(row["receiveFps"], (60*23+30*1.2)/24.2, places=5)
        # Exactly 95% (57 of 60 in 1 s) is not below 95%.
        rows[12].update(intervalMs=1000, presentFps=57)
        for r in rows[12:]:
            r["frames"] -= 3
        self.assertEqual(run(m, rows, replies)[0][0]["below95TimePct"], 0)

    def test_only_designated_nonoverlapping_snapshots(self):
        m, rows, replies = series()
        for n, value in zip((24, 35, 52, 63, 80, 91, 108, 119), (20, 29, 30, 30, 32, 43, 51, 91)):
            rows[n-1].update(frameAgeP95Ms=value, visibleAgeP95Ms=value+7,
                             inputFrameP95Ms=value+14, presentIntervalP95Ms=value-7)
        blocks, (a, b) = run(m, rows, replies)
        self.assertEqual([x["frameAgeP95MsMedian"] for x in blocks], [24.5, 30, 37.5, 71])
        # The median of four snapshots is not the mean of the block medians.
        self.assertEqual((a["frameAgeP95MsMedian"], b["frameAgeP95MsMedian"]), (40, 31))
        self.assertEqual((a["visibleAgeP95MsMedian"], b["inputFrameP95MsMedian"],
                          b["presentIntervalP95MsMedian"]), (47, 45, 24))
        self.assertEqual((a["frameAgeP95MsReports"], b["snapshots"]), (4, 4))
        # Refuse a trial in which the real sample clock would overlap the
        # first pair of 10 s windows despite an 11-report index difference.
        for row in rows[24:35]:
            row.update(intervalMs=900, presentFps=60/.9)
        with self.assertRaises(ValueError):
            run(m, rows, replies)

    def test_missing_snapshots_are_not_zero_or_carried(self):
        m, rows, replies = series()
        for row in rows[12:36]:
            row.update(dict.fromkeys(pair["HOST"] + pair["EXTRA"], ""))
        for n in (24, 35):
            r = rows[n-1]
            r.update(inputSamples=0, inputFrameMs="", inputFrameP95Ms="")
            r.update(dict.fromkeys(pair["lan"]["VISIBLE_AGE"], ""))
        rows[12].update(presentWaitMs=4, renderMs=0)
        rows[19].update(presentWaitMs=10, renderMs=0)
        first = run(m, rows, replies)
        block, a = first[0][0], first[1][0]
        self.assertEqual((block["inputFrameP95MsReports"], block["inputFrameP95MsMedian"]), (0, ""))
        self.assertEqual((block["hostRows"], block["encodeFps"]), (0, ""))
        self.assertEqual((a["hostRows"], a["encodeFps"]), (24, 60))
        self.assertEqual((a["visibleAgeP95MsReports"], a["visibleAgeP95MsMedian"]), (2, 400))
        self.assertEqual(a["inputFrameP95MsReports"], 2)
        self.assertEqual((a["firstBlock"], a["secondBlock"]), (1, 4))
        self.assertEqual((a["presentWaitMsRows"], a["presentWaitMsIntervalMedian"]), (2, 7))
        self.assertEqual((a["renderMsRows"], a["renderMsIntervalMedian"]), (2, 0))
        self.assertEqual((a["transitP95MsRows"], a["transitP95MsIntervalMedian"]), (0, ""))

    def test_echo_alignment_threshold_and_no_reply(self):
        m, r, _ = series()
        e = [(0, 12000, 100), (44, 12000.001, 20), (450, 13000, 20.001),
             (800, 36000, 45), (999, 36000.01, 44), (1249, 120000, 10)]
        blocks, (a, b) = run(m, r, e)
        self.assertEqual((blocks[0]["echoSamples"], blocks[0]["echoRows"],
                          blocks[0]["echoSlowRows"], blocks[0]["echoOver20Ms"]), (3, 2, 2, 2))
        self.assertEqual((a["echoSamples"], a["echoMaxMs"], a["echoOver20Pct"]), (4, 45, 50))
        self.assertEqual((blocks[-1]["echoOver20Ms"], blocks[-1]["echoOver20Pct"]), (0, 0))
        self.assertEqual((b["echoSamples"], b["echoOver20Ms"], b["echoMaxMs"]), (0, "", ""))
        for bad in ((1250, 130000, 1), (999, 12000, 20), (500, 130001, 1), (1, 1000, 1020),
                    (500, "nan", 0), (500, 1100, "0,invalid")):
            with self.assertRaises(ValueError):
                run(m, r, e+[bad])

    def test_reject_bad_input_and_rogue_columns(self):
        m, rows, replies = series()
        alternate = dict(m, drawableWidth=2560, drawableHeight=1440)
        m2 = [dict(r, drawableWidth=2560, drawableHeight=1440) for r in rows]
        self.assertEqual(run(alternate, m2, replies)[0][0]["drawableWidth"], 2560)
        for change in [{"extra": True}, {"order": "AABB"}, {"visibleSamples": 119}, {"chunkCount": 3},
                       {"sourceHz": 120}, {"tag": ""}, {"profile": None}, {"liveExports": True}]:
            with self.assertRaises(ValueError):
                run({**m, **change}, rows, replies)
        info, samples, echoes = raw(m, rows, replies)
        with self.assertRaises(ValueError):
            summarize("demo", '{"tag":"demo",'+info[1:], samples, echoes)
        with self.assertRaises(ValueError):
            run(m, rows[:-1], replies)
        with self.assertRaises(ValueError):
            summarize("demo", info, samples.replace("elapsedMs,intervalMs", "intervalMs,elapsedMs"), echoes)
        for change in [{"newColumn": 5}, {"frames": 2}, {"elapsedMs": 0}, {"presentFps": 1},
                       {"width": 2560}, {"drawableHeight": 1440}, {"inputFrameMs": "NaN"}]:
            corrupted = [dict(r) for r in rows]
            corrupted[2].update(change)
            with self.assertRaises(ValueError):
                run(m, corrupted, replies)

    def test_directory_isolation_and_byte_for_byte_check(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, tall in (("demo", False), ("test2", True)):
                folder = root/name
                folder.mkdir()
                for filename, body in zip(("info.json", "samples.csv", "echo.csv"),
                                          raw(*series(tag=name, tall=tall))):
                    (folder/filename).write_text(body)
                (folder/"memory.csv").write_bytes(b"\xff")  # never parsed
            dest = root/"output"
            for names in ([], ["demo", "demo"], ["../demo"], ["Demo"], ["other"]):
                with self.assertRaises(ValueError):
                    gather(root, dest, names)
            names = ["test2", "demo"]
            gather(root, dest, names)
            gather(root, dest, names, True)
            rows = list(csv.DictReader((dest/"summary.csv").read_text().splitlines()))
            self.assertEqual([r["tag"] for r in rows], ["test2", "test2", "demo", "demo"])
            self.assertEqual(len((dest/"blocks.csv").read_text().splitlines()), 9)
            with self.assertRaises(ValueError):
                gather(root, dest, names[::-1], True)
            with self.assertRaises(FileExistsError):
                gather(root, dest, names)
            with (dest/"summary.csv").open("ab") as stream:
                stream.write(b" ")
            with self.assertRaises(ValueError):
                gather(root, dest, names, True)
            (root/"demo"/"info.json").unlink()
            (root/"demo"/"info.json").symlink_to(root/"test2"/"info.json")
            with self.assertRaises(ValueError):
                gather(root, dest, names)


if __name__ == "__main__":
    unittest.main()
