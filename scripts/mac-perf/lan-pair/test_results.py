"""CPU-only in-memory and temporary synthetic exports for results.py."""
import csv
import io
import json
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import unittest

api = run_path(str(Path(__file__).with_name("results.py")))
gather, summarize = api["gather"], api["summarize"]


def series(profile="1600p120", encoder="uni", renderer="uni", seconds=12):
    w, h = api["SIZES"][profile]
    fast = profile.endswith("120")
    own = profile.startswith("1600") or not fast
    meta = dict(encoder=encoder, renderer=renderer, profile=profile, seconds=seconds, firstMs=530,
                width=w, height=h, fps=120 if fast else 60,
                kbps=(100000 if fast else 60000) if w > 2560 else (60000 if fast else 40000),
                drawableWidth=2560, drawableHeight=1600 if h == 1600 else 1440,
                source="window" if own else "synthetic", sourceWidth=2560 if h == 1600 else 3840,
                sourceHeight=1600 if h == 1600 else 2160, sourceHz=120 if fast or h == 1600 else 60,
                viewerResponsive=True, senderResponsive=False, marks=seconds*5)
    rows = []
    for i in range(1, seconds+1):
        r = dict.fromkeys(api["COLUMNS"], "")
        r.update(transport="metal", codec="H265", powerEfficientEncoder="true", powerEfficientDecoder="true",
                 elapsedMs=i*1000+80, intervalMs=1000, width=w, height=h, drawableWidth=meta["drawableWidth"],
                 drawableHeight=meta["drawableHeight"], frames=60*i, dropped=int(i==1), fps=60, receiveFps=60,
                 presentFps=60, sendFps=60, captureFps=60, encodeFps=60, mbps=28, sendMbps=24,
                 targetKbps=meta["kbps"], captureDropped=0, captureCoalesced=0, hostSampleId=i, hostIntervalMs=1000,
                 hostSampleAgeMs=10, presentIntervalSamples=min(i, 10)*60-1, presentIntervalMs=16.66,
                 presentIntervalP95Ms=18, presentIntervalMaxMs=33, rttSamples=10, rtt=1,
                 rttP50Ms=1, rttP95Ms=2, rttMaxMs=5, inputSamples=5, inputMatched10s=5,
                 inputSuperseded10s=0, inputExpired10s=0, inputPending=0, inputFrameMs=21, inputFrameP95Ms=28,
                 ageSamples=min(i, 10)*60, clockBoundMs=0.2, frameAgeMs=15, frameAgeP95Ms=18,
                 visibleAgeP95Ms=30, visibleAgeOver50Pct=5, visibleAgeOver100Pct=0, visibleAgeDurationMs=min(i, 10)*990)
        rows.append(r)
    replies = [(i, i*125, 10 if i else 0) for i in range(8*seconds)]
    return meta, rows, replies


def csvtext(rows):
    buf = io.StringIO(newline="")
    writer = csv.DictWriter(buf, fieldnames=list(rows[0]), lineterminator="\r\n")
    writer.writeheader()
    writer.writerows(rows)
    return buf.getvalue()


def data(meta, rows, replies):
    echo = "ordinal,replyElapsedMs,rttMs\n" + "".join("%d,%.3f,%s\n" % v for v in replies)
    return json.dumps(meta)+"\n", csvtext(rows), echo


def run(*args):
    return summarize("m4k01", *data(*args))


def discard_host(row):
    for k in api["HOST"] + api["EXTRA"]:
        row[k] = ""


class Results(unittest.TestCase):
    def test_matching_profiles_and_groups(self):
        self.assertEqual(len(api["COLUMNS"]), 76)
        self.assertEqual(set(api["COLUMNS"]), api["lan"]["ALLOWED"])
        self.assertEqual(len(api["SIZES"]), 7)
        for p in api["SIZES"]:
            for (encoder, renderer), group in api["GROUPS"].items():
                s = run(*series(p, encoder, renderer))
                self.assertEqual((s["tag"], s["profile"], s["group"]), ("m4k01", p, group))
                self.assertEqual((s["viewerResponsive"], s["senderResponsive"]), (1, 0))
                self.assertEqual(s["drawableHeight"], 1600 if p.startswith("1600") else 1440)
                self.assertEqual((s["samples"], s["steadyRows"], s["hostRows"], s["seconds"]), (12,10,10,10))
        self.assertEqual(run(*series(seconds=40))["seconds"], 38)

    def test_sync_column_does_not_change_paired_statistics(self):
        meta, rows, echoes = series()
        old = run(meta, rows, echoes)
        for i, row in enumerate(rows):
            row["displaySync"] = ("", "false", "true")[i % 3]
        self.assertEqual(run(meta, rows, echoes), old)
        rows[0]["displaySync"] = "0"
        with self.assertRaises(ValueError):
            run(meta, rows, echoes)

    def test_flow_extension_preserves_profiles_and_requires_host_identity(self):
        meta, rows, echoes = series()
        old = run(meta, rows, echoes)
        for row in rows:
            row.update(dict.fromkeys(api["lan"]["FLOW_COLUMNS"][76:], ""))
            row.update(skipCredit=0, tcpPeakBufferedBytes=2000000, ackWaitP95Ms=1.2)
        self.assertEqual(run(meta, rows, echoes), old)
        discard_host(rows[2])
        with self.assertRaises(ValueError):
            run(meta, rows, echoes)

    def test_clocks_weighted_independently_and_warmup_removed(self):
        m, r, e = series()
        r[0].update(hostIntervalMs=1321, sendMbps=9700, mbps=7000, captureFps=5)
        r[2].update(intervalMs=800, presentFps=75, mbps=8, fps=75, elapsedMs=2880,
                    hostIntervalMs=1100, sendMbps=4, encodeFps=50, hostLateMs=4)
        r[3].update(intervalMs=1200, presentFps=50, mbps=48, fps=50, hostIntervalMs=900, sendMbps=44, encodeFps=70)
        out = run(m, r, e)
        self.assertEqual((out["frames"], out["presentFps"], out["viewerDropped"]), (600,60,0))
        self.assertEqual((out["hostSeconds"], out["hostLateRows"], out["encodeFps"]), (10,1,59.8))
        self.assertEqual((out["mbps"], out["sendMbps"], out["fps"]), (28.8,23.6,60))

    def test_no_imputed_rates_or_rolling_counters(self):
        m, r, e = series()
        for row in r[2:]:
            discard_host(row)
        end = r[-1]
        end.update(frameAgeMs="", frameAgeP95Ms="", ageSamples=0, inputFrameMs="", inputFrameP95Ms="",
                   inputSamples=0, inputMatched10s=9, inputExpired10s=3, inputPending=1)
        end.update(dict.fromkeys(api["lan"]["VISIBLE_AGE"], ""))
        out = run(m, r, e)
        self.assertEqual((out["hostRows"], out["visibleAgeRows"], out["ageRows"], out["inputRows"]), (0,9,9,9))
        for key in ("captureFps", "sendMbps", "visibleAgeP95Ms", "frameAgeP95Ms", "inputFrameP95Ms",
                    "tcpRetransmits", "targetKbps", "hostSeconds"):
            self.assertEqual(out[key], "", key)
        self.assertEqual((out["inputMatched10s"], out["inputExpired10s"], out["inputPending"]), ("9","3","1"))
        r[2].update(series()[1][2])
        r[2].update(sendMbps=0, tcpRetransmits=0)
        out = run(m, r, e)
        self.assertEqual((out["sendMbps"],out["hostRows"],out["tcpRetransmits"]), (0,1,"0"))

    def test_echo_edges_nearest_rank_and_outliers(self):
        m, r, e = series()
        # Exactly 80 retained. The left edge of steady is excluded, right edge is included.
        e[16] = (16,2000,800)
        e.extend([(96,12000,20), (97,12000.001,999)])
        for i in range(17, 21):
            e[i] = (i,125*i,50)
        e.reverse()
        out = run(m, r, e)
        self.assertEqual((out["echoSamples"], out["echoRows"], out["echoP95Ms"]), (80,10,20))
        self.assertEqual((out["echoOver20Ms"], out["echoOver20Pct"], out["echoMaxMs"]), (4,5,50))
        e = [(i, i*125, 0) for i in range(96)]
        out = run(m,r,e)
        self.assertEqual((out["echoOver20Ms"],out["echoP95Ms"]), (0,0))

    def test_gaps_do_not_become_zero(self):
        m, r, e = series()
        e = [(i, i*10, 0) for i in range(60)]
        out = run(m,r,e)
        self.assertEqual((out["echoSamples"], out["echoRows"]), (0,0))
        self.assertTrue(all(out[k] == "" for k in ("echoP95Ms", "echoOver20Ms", "echoOver20Pct")))
        for k in ("rtt","rttP50Ms","rttP95Ms","rttMaxMs"):
            r[-1][k] = ""
        r[-1]["rttSamples"] = 0
        result = run(m,r,e)
        self.assertEqual(result["rttP95Ms"], "")
        self.assertEqual(result["maxVideoRttMs"], 5)

    def test_metadata_rejection(self):
        m,r,e = series()
        for bad in (dict(encoder="bad"), dict(renderer=[]), dict(source="synthetic"), dict(sourceHz=119),
                    dict(fps=60), dict(sourceWidth=3840), dict(width=1024), dict(kbps=100000),
                    dict(drawableHeight=1440), dict(seconds=11), dict(firstMs=True), dict(marks=500),
                    dict(extra=0), dict(senderResponsive=1), dict(profile="unexpected"), dict(sourceHz=float("nan"))):
            with self.subTest(edit=bad), self.assertRaises(ValueError):
                run(dict(m, **bad), r, e)
        info, csvdata, echoes = data(m,r,e)
        with self.assertRaises(ValueError):
            summarize("trial", '{"marks":1,'+info[1:], csvdata, echoes)
        with self.assertRaises(ValueError):
            run(dict(m,seconds=13),r,e)

    def test_sample_rejection_even_during_warmup(self):
        for edit in (dict(captureFps="=1+1"), dict(captureFps="NaN"), dict(codec="H264"),
                     dict(powerEfficientDecoder="false"), dict(powerEfficientEncoder="false"),
                     dict(drawableWidth=2510), dict(inputSamples=6), dict(width=2400), dict(intervalMs=0),
                     dict(frames=0), dict(presentFps=10), dict(hostSampleId=""), dict(targetKbps=100000),
                     dict(rttP95Ms=9), dict(rtt=10), dict(inputFrameP95Ms=2000), dict(inputFrameMs=""), dict(visibleAgeOver100Pct=6), dict(visibleAgeDurationMs=""),
                     dict(presentIntervalSamples=900), dict(elapsedMs=50000), dict(hostIntervalMs="")):
            m,r,e = series()
            r[0].update(edit)
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                run(m,r,e)
        info, csvdata, echoes = data(*series())
        for bad in ("",csvdata.replace("width,height", "height,width"),csvdata.replace("codec,", "bad,"),
                    csvdata.replace("\r\n","\r\n\r\n"),csvdata.replace("H265", '"H265"')):
            with self.assertRaises(ValueError):
                summarize("trial", info, bad, echoes)

    def test_anonymous_echo_only(self):
        m,r,e = series()
        for bad in (e[0], (120,9100,1), (111,111,112), (112,21000,10), (108,4510,"nan")):
            with self.assertRaises(ValueError):
                run(m,r,e+[bad])
        with self.assertRaises(ValueError):
            run(m,r,e[:59])

    def test_order_exclusive_output_and_byte_comparison(self):
        with TemporaryDirectory() as name:
            root = Path(name)
            out = root/"new.csv"
            order = ["z2","a1"]
            for tag,renderer in zip(order,("moonlight","uni")):
                folder = root/tag
                folder.mkdir()
                for file, raw in zip(("info.json","samples.csv","echo.csv"), data(*series(renderer=renderer))):
                    (folder/file).write_bytes(raw.encode("ascii"))
            for labels in ([], ["a1","a1"], ["../a1"], ["a1","x-y"], ["A"], ["x"*23]):
                with self.assertRaises(ValueError):
                    gather(root,out,labels)
            self.assertFalse(out.exists())
            gather(root,out,order)
            self.assertEqual([r["tag"] for r in csv.DictReader(out.read_text().splitlines())],order)
            gather(root,out,order,True)
            with self.assertRaises(FileExistsError):
                gather(root,out,order)
            with self.assertRaises(ValueError):
                gather(root,out,list(reversed(order)),True)
            with self.assertRaises(ValueError):
                gather(root,root/"a1"/"new.csv",order)
            out.write_bytes(out.read_bytes().replace(b"\n",b"\r\n"))
            with self.assertRaises(ValueError):
                gather(root,out,order,True)
            (root/"a1"/"extra.txt").write_text("")
            with self.assertRaises(ValueError):
                gather(root,root/"bad.csv",order)
            (root/"za").symlink_to(root/"z2",target_is_directory=True)
            with self.assertRaises(ValueError):
                gather(root,root/"bad.csv",["za"])
            (root/"z2"/"info.json").unlink()
            (root/"z2"/"info.json").symlink_to(root/"a1"/"info.json")
            with self.assertRaises(ValueError):
                gather(root,root/"bad.csv",["z2"])
            self.assertFalse((root/"bad.csv").exists())


if __name__ == "__main__":
    unittest.main()
