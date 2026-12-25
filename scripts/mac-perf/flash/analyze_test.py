"""In-memory fixtures only. Run with python3 -B scripts/mac-perf/flash/analyze_test.py."""
import io
import json
import unittest
from copy import deepcopy

import analyze as a


def metric(n, value):
    return dict(n=n, sum=n*value, p50=value, p95=value, p99=value, max=value)


def record(spec, role):
    pulses = 13 if spec.duration == 1500 else 41
    m = {"ms": spec.duration, "counts": dict.fromkeys(a.AUTO, 0), "samples": {}, "visibleDurationMs": 0}
    c, s = m["counts"], m["samples"]
    n = 150 if spec.duration == 1500 else 425
    if role == "host":
        c.update(pulseApplied=pulses, captured=n, bytes=2_000_000, sent=n, hevc=n)
        s.update(hevcMs=metric(n, 5))
    else:
        c.update(pulseSent=pulses, received=n, bytes=2_000_000, decoded=n,
                 presented=n, intervals=n-1, ageValid=n, marks=pulses, echoed=pulses)
        m.update(clockCoverage=1, echoCoverage=1, visibleDurationMs=10*(n-1))
        s.update(frameIntervalMs=metric(n-1, 10), frameAgeMs=metric(n, 25),
                 clockUncertaintyMs=metric(n, 2), decodeToPresentMs=metric(n, 7),
                 echoMs=metric(pulses, 30), sharpness=metric(pulses, 96.4),
                 rttMs=metric(8, 3.5), drawableW=metric(n, 1920), drawableH=metric(n, 1080),
                 visibleAgeMs=dict(n=n-1, sum=30*10*(n-1), p50=30, p95=34.5, p99=34.9, max=35),
                 gpuMs=metric(n, 1), renderMs=metric(n, 3))
    mode, path = a.VARIANTS[spec.group]
    return dict(trial=spec.trial, phase=spec.phase, role=role, mode=mode, path=path,
                width=3840, height=2160, fps=spec.fps, runTag="abcd1234feedcafe", cpuPct=115.25,
                elapsedMs=spec.duration+.001, metrics=m)


def rows(profile):
    specs = list(a.schedule(profile))
    return [[record(spec, role) for spec in specs] for role in ("host", "viewer")]


def lines(data):
    return io.BytesIO("".join(json.dumps(dict(trialResult=row))+"\n" for row in data).encode())


def pair(host, viewer, profile=None, partial=False):
    return a.pair_rows(a.bounded_lines(lines(host)), a.bounded_lines(lines(viewer)), profile, partial)


class Check(unittest.TestCase):
    def test_flat_export_has_no_identifiers_and_no_fabricated_latency(self):
        import csv
        h, v = rows("full")
        profile, data = pair(h, v)
        self.assertEqual(profile, "full")
        data[0].vs.pop("echoMs")
        exported = a.csv_report(data)
        self.assertNotIn("runTag", exported)
        self.assertNotIn(v[0]["runTag"], exported)
        entries = list(csv.DictReader(io.StringIO(exported)))
        self.assertEqual(len(entries), 96)
        self.assertEqual(entries[0]["viewer.echoMs.p95"], "")
        self.assertEqual(float(entries[1]["viewer.echoMs.p95"]), 30)
        self.assertAlmostEqual(float(entries[0]["sendMbps"]), 16/4.25)
        self.assertEqual(len(entries[0]), len(exported.splitlines()[0].split(",")))
        self.assertNotIn(None, entries[0])

    def test_decimal_megabits_from_byte_counters_and_milliseconds(self):
        host, viewer = rows("full")
        host[0]["metrics"]["counts"]["bytes"] = 53_125_000
        viewer[0]["metrics"]["counts"]["bytes"] = 31_875_000
        profile, data = pair(host, viewer)
        self.assertAlmostEqual(data[0].mbps(True), 100)
        self.assertAlmostEqual(data[0].mbps(), 60)
        self.assertIn("100.00 / 60.00", a.report(profile, data))

    def test_schedules(self):
        for name, count in dict(pilot=40, full=96, codec=64, network=48).items():
            plan = list(a.schedule(name))
            self.assertEqual(len(plan), count)
            order = [(x.group, x.fps) for x in plan[::4]]
            self.assertEqual(order[:2], [("base", 60), ("base", 120)])
            if name != "pilot":
                self.assertEqual(order, order[::-1])
            profile, pairs = pair(*rows(name))
            self.assertEqual(profile, name)
            self.assertEqual(len(pairs), count)
            report = a.report(profile, pairs)
            self.assertNotIn("abcd1234feedcafe", report)
            self.assertIn("3840 × 2160", report)
            self.assertIn("1920 × 1080", report)
            self.assertIn("115.25", report)
            self.assertIn("可见帧龄", report)
            self.assertTrue(report.endswith("\n"))
            columns = None
            for line in report.splitlines():
                if not line.startswith("|"):
                    columns = None
                    continue
                columns = columns or line.count("|")
                self.assertEqual(line.count("|"), columns)

    def test_same_block_same_scene_and_quic_reference(self):
        host, viewer = rows("network")
        for spec, row in zip(a.schedule("network"), viewer):
            delay = 100*spec.block + spec.phase + spec.fps
            delay += {"base": 7, "quic": 5, "tcp": 12}[spec.group]
            echo = row["metrics"]["samples"]["echoMs"]
            row["metrics"]["samples"]["echoMs"] = metric(echo["n"], delay)
        _, data = pair(host, viewer)
        deltas = list(a.deltas(data))
        self.assertEqual(len(deltas), 48)
        pairs = list(a.comparisons(data))
        for (p, ref, other), result in zip(pairs, deltas):
            self.assertEqual(other.spec.group, ref)
            self.assertEqual(p.spec.block, other.spec.block)
            self.assertEqual(p.spec.fps, other.spec.fps)
            self.assertEqual(p.spec.phase, other.spec.phase)
            if p.spec.group == "quic":
                self.assertEqual(result[9], "-2.00" if ref == "base" else "-7.00")
            else:
                self.assertEqual(result[9], "+5.00")
        text = a.report("network", data)
        self.assertIn("167.00", text)
        self.assertIn("267.00", text)
        self.assertNotIn("217.00", text)  # no pooling across forward/reverse blocks

    def test_reverse_order_exposes_regression_instead_of_averaging_it_out(self):
        h, v = rows("full")
        for spec, row in zip(a.schedule("full"), v):
            if spec.group == "fresh":
                m = row["metrics"]
                m["samples"]["echoMs"] = metric(41, 22 if spec.block == 1 else 40)
        profile, data = pair(h, v)
        results = list(a.paired_view(data))
        self.assertEqual(len(results), 48)
        fresh = [entry for entry in results if entry[2] == "最新帧 相对 基线"]
        self.assertEqual(len(fresh), 8)
        self.assertTrue(all(entry[3] == "-8.00 / +10.00" for entry in fresh))
        self.assertIn("正反两轮对照", a.report(profile, data))
        self.assertNotIn("正反两轮对照", a.report(*pair(*rows("pilot"))))

    def test_reverse_order_with_missing_coverage_or_a_size_change(self):
        h, v = rows("network")
        # Reverse group and FPS order, keep scene order within each trial.
        last = v[-4]["metrics"]
        last["samples"]["drawableW"] = metric(425, 1918)
        _, data = pair(h, v)
        first = next(a.paired_view(data))
        self.assertEqual(first[-1], "尺寸或时间不可比")
        self.assertEqual(first[3:8], ["—"]*5)
        last["samples"]["drawableW"] = metric(425, 1920)
        last["counts"].update(echoed=18, echoMissed=23)
        last["echoCoverage"] = 18/41
        last["samples"]["echoMs"] = metric(18, 33)
        last["samples"]["sharpness"] = metric(18, 95)
        _, data = pair(h, v)
        first = next(a.paired_view(data))
        self.assertEqual(first[3], "—")
        self.assertEqual(first[4], "+0.00 / +0.00")

    def test_incomplete_prefix_is_never_silently_paired(self):
        host, viewer = rows("network")
        host, viewer = host[:-8], viewer[:-8]
        with self.assertRaises(ValueError):
            pair(host, viewer)
        with self.assertRaises(ValueError):
            pair(host, viewer, "network")
        with self.assertRaises(ValueError):
            pair(host, viewer, partial=True)
        profile, pairs = pair(host, viewer, "network", True)
        text = a.report(profile, pairs)
        self.assertIn("连续前缀", text)
        self.assertIn("缺对照", text)
        with self.assertRaises(ValueError):
            pair(host[:-1], viewer, "network", True)
        with self.assertRaises(ValueError):
            pair(host[1:], viewer[1:], "network", True)

    def test_cannot_mix_sessions_or_reorder_rows(self):
        h, v = rows("pilot")
        for bad in ([], h, v+v, v[::-1], [v[1], v[0]]+v[2:],
                    [dict(x, runTag="0"*16) for x in v], [dict(v[0], runTag="0"*16)]+v[1:]):
            with self.assertRaises(ValueError):
                pair(h, bad)
        with self.assertRaises(ValueError):
            pair(h, v, "codec")

    def test_schema_and_distribution_invariants(self):
        h, v = rows("pilot")
        def invalid(change):
            row = deepcopy(v[0])
            m = row["metrics"]
            change(row, m, m["counts"], m["samples"])
            with self.assertRaises(ValueError):
                pair(h[:1], [row], "pilot", True)
        for key, value in (("fps", 120), ("path", "quic"), ("mode", 1), ("height", 1200), ("width", 2160),
                           ("trial", False), ("cpuPct", float("nan")), ("phase", 9), ("role", "host"),
                           ("runTag", "SECRET"), ("address", 1), ("elapsedMs", 0)):
            invalid(lambda r, *_: r.update({key: value}))
        for key, value in (("pulseMissedSlots", 1), ("pulseFailures", 2), ("marks", 12), ("echoed", 99),
                           ("intervals", -1), ("ageMissing", 1), ("patches", 1), ("hevc", 1)):
            invalid(lambda _, m, c, s: c.update({key: value}))
        for key, value in (("ms", 0), ("echoCoverage", 0), ("visibleDurationMs", 1520), ("clockCoverage", True)):
            invalid(lambda _, m, c, s: m.update({key: value}))
        for key, value in (("sum", 1), ("n", 0), ("n", 13.5), ("n", 14), ("p50", 100), ("max", 60),
                           ("p95", float("inf")), ("p99", -1), ("sum", True)):
            invalid(lambda _, m, c, s: s["echoMs"].update({key: value}))
        invalid(lambda _, m, c, s: s.update(sharpness=metric(1, 101)))
        invalid(lambda _, m, c, s: s["visibleAgeMs"].update(sum=1e9))
        invalid(lambda _, m, c, s: s.pop("decodeToPresentMs"))
        invalid(lambda _, m, c, s: s.update(malicious=metric(1, 0)))
        invalid(lambda _, m, c, s: s.update(drawableW=metric(100, 0)))

    def test_missing_clock_and_echo_are_not_zero_latency(self):
        h, v = rows("pilot")
        m = v[0]["metrics"]
        m.update(echoCoverage=0, clockCoverage=0, visibleDurationMs=0)
        count = m["counts"]
        count.update(ageMissing=count["presented"], ageValid=0, partialIntervals=count["intervals"],
                     echoed=0, echoMissed=count["marks"])
        for key in ("sharpness", "echoMs", "frameAgeMs", "visibleAgeMs", "clockUncertaintyMs", "gpuMs"):
            del m["samples"][key]
        profile, data = pair(h, v)
        text = a.report(profile, data)
        self.assertIn("回显覆盖不足", text)
        self.assertIn("校时覆盖不足", text)
        self.assertIn("GPU、呈现或 RTT 缺测", text)
        self.assertIn("P95 样本少", text)
        first = list(a.deltas(data))[4]  # second fresh trial is 60 FPS
        self.assertEqual(first[7:11], ["—"]*4)

    def test_size_mismatch_and_valid_zeros(self):
        h, v = rows("codec")
        v[0]["metrics"]["samples"]["drawableW"] = metric(425, 1080)
        v[1]["metrics"]["samples"]["gpuMs"] = metric(425, 0)
        profile, data = pair(h, v)
        text = a.report(profile, data)
        self.assertIn("绘制尺寸未知或不一致", text)
        self.assertIn("425 · 0.00 / 0.00 / 0.00 / 0.00", text)
        self.assertIn("无实际分块", text)
        self.assertIn("无额外限流", text)

    def test_json_limits_and_no_metadata_in_errors(self):
        for raw in (b'{"trialResult":{},"trialResult":{}}', b'{"trialDone":1}', b'{}',
                    b'{"trialResult":{"secret":"PRIVATE"}}', b'{'*2000, b' '*200000, b'\xff'):
            with self.assertRaises(ValueError) as caught:
                a.read([raw], "host")
            self.assertNotIn("PRIVATE", str(caught.exception))

    def test_sparse_exact_quantile_rank_bounds(self):
        a.distribution("frameAgeMs", dict(n=5, sum=15, p50=3, p95=5, p99=5, max=5), 0)
        with self.assertRaises(ValueError):
            a.distribution("frameAgeMs", dict(n=5, sum=15, p50=3, p95=4, p99=5, max=5), 0)


if __name__ == "__main__":
    unittest.main()
