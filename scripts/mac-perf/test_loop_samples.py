"""Synthetic only. No devices, production inputs or prior logs."""
import csv
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import loop_samples as loops


def session(profile, ids=(1, None, 3, 4), *, legacy=False):
    lan = loops.lan
    tail = (*lan["FEEDBACK"], *lan["RTT_WINDOW"], *lan["HOST_TIMING"],
            *lan["INPUT_COUNTS"], *lan["DRAWABLE_SIZE"], "hostLateMs", *lan["VISIBLE_AGE"])
    out = StringIO()
    fields = [*sorted(lan["ALLOWED"] - set(tail)), *tail]
    writer = csv.DictWriter(out, fields[:-4] if legacy else fields)
    writer.writeheader()
    w, h = loops.SIZES[profile]
    for n, sid in enumerate(ids, 1):
        writer.writerow(dict(width=w, height=h, elapsedMs=n*1000+90, intervalMs=1000, transport="metal",
                             presentFps=60, frames=n*60, hostSampleId=sid, hostIntervalMs=1000 if sid else None,
                             hostSampleAgeMs=80 if sid else None))
    return out.getvalue()


def probe(profile, role, n):
    return dict(profile=profile, role=role, ordinal=n, hostSampleId=n if role == "host" else None,
                elapsedMs=n*1000 + (88 if role == "viewer" else 0),
                intervalMs=1088 if role == "viewer" and n == 1 else 1000,
                ticks=800, resolutionMs=1, p50Ms=1.152, p95Ms=1.58, maxMs=2.45,
                utilization=.03, cpuMs=1512.235)


def line(record):
    return "UR_LOOP " + json.dumps(record, separators=(",", ":")) + "\n"


def make_group(root, name, profiles):
    folder = root / name
    folder.mkdir()
    log = "unrelated private text\n"
    for profile in profiles:
        (folder / (profile + ".csv")).write_text(session(profile))
        for n in range(1, 6):
            log += line(probe(profile, "host", n))
            if n != 3:
                log += line(probe(profile, "viewer", n))
    (root / (name + ".log")).write_text(log)


class Loops(unittest.TestCase):
    def test_all_profiles_and_gaps(self):
        with TemporaryDirectory() as d:
            root = Path(d)
            names = ["capture92-window", "capture93-window", "near9-motion", "near10-text"]
            for name, profiles in zip(names, [*loops.lan["CAPTURE_SETS"], *[loops.lan["NEAR_SIZES"]]*2]):
                make_group(root, name, profiles)
            out = root / "anonymous"
            loops.gather(root, out, names)
            for f in out.iterdir():
                self.assertNotIn("private", f.read_text())
            rows = list(csv.DictReader((out / "samples.csv").read_text().splitlines()))
            self.assertEqual(len(rows), 40)
            self.assertEqual([r["viewerOrdinal"] for r in rows[:4]], ["1", "2", "", "4"])
            self.assertEqual([r["hostOrdinal"] for r in rows[:4]], ["1", "", "3", "4"])
            self.assertEqual([r["hostMaxMs"] for r in rows[:3]], ["2.45", "", "2.45"])
            counts = list(csv.DictReader((out / "counts.csv").read_text().splitlines()))
            self.assertEqual(len(counts), 10)
            for r in counts:
                for key in ("viewerMissing", "hostMissing", "viewerTail", "hostTail", "hostUnmatched"):
                    self.assertEqual(r[key], "1")
            with self.assertRaises(ValueError):
                loops.gather(root, out, names)

    def test_filtered_and_unavailable_stay_blank(self):
        p = "1600p120"
        series = {(p, role): [probe(p, role, n) for n in range(1, 5)] for role in loops.ROLES}
        hosts = series[p, "host"]
        hosts[0].update(hostSampleId=None)
        for n, row in enumerate(hosts[1:], 1):
            row.update(hostSampleId=n, ticks=0, utilization=None, cpuMs=None, p50Ms=None, p95Ms=None, maxMs=None)
        data = "".join(line(r) for group in series.values() for r in group)
        rows, counts = loops.align("capture1-window", p, session(p), loops.probes(data, {p}))
        old = loops.align("capture1-window", p, session(p, legacy=True), loops.probes(data, {p}))
        self.assertEqual((rows, counts), old)
        self.assertEqual(rows[0]["hostOrdinal"], 2)
        self.assertIsNone(rows[0]["hostP95Ms"])
        self.assertEqual(rows[0]["hostTicks"], 0)
        self.assertIsNone(rows[3]["hostOrdinal"])
        self.assertEqual(counts["hostFiltered"], 1)

    def test_invalid_observation(self):
        p = "4k60"
        a, b = (probe(p, role, 1) for role in loops.ROLES)
        data = line(a) + line(b)
        for bad in [line(a), line(b), data+line(b), data.replace('"ticks":800', '"ticks":2,"ticks":800'),
                    data.replace("UR_LOOP ", "bad UR_LOOP "), data.replace("UR_LOOP ", "UR_LOOP X")]:
            with self.assertRaises(ValueError):
                loops.probes(bad, {p})
        for changed in [dict(role="foo"), dict(role="viewer"), dict(profile="1440p60"), dict(ordinal=True),
                        dict(ordinal=65), dict(hostSampleId=2), dict(hostSampleId=False), dict(intervalMs=-1),
                        dict(extra="user field"), dict(p95Ms=4), dict(p50Ms=0), dict(ticks=0), dict(resolutionMs=2),
                        dict(utilization=float("nan")), dict(utilization=1.2), dict(cpuMs=float("inf")),
                        dict(elapsedMs=1000.008)]:
            with self.subTest(changed), self.assertRaises(ValueError):
                loops.probes(line(a) + line({**b, **changed}), {p})

    def test_duplicate_host_ids_and_wrong_dimensions(self):
        p = "1440p60"
        series = {(p, role): [probe(p, role, n) for n in range(1, 5)] for role in loops.ROLES}
        with self.assertRaises(ValueError):
            loops.align("capture1-window", p, session("1600p60"), series)
        with self.assertRaises(ValueError):
            loops.align("capture1-window", p, session(p, (1, 2, 2)), series)
        series[p, "host"][2].update(hostSampleId=2)
        with self.assertRaises(ValueError):
            loops.align("capture1-window", p, session(p), series)

    def test_names_and_incomplete_groups(self):
        with TemporaryDirectory() as d:
            root = Path(d)
            group = "capture92-window"
            make_group(root, group, ["1440p60"])
            for names in ([], [group], [group, group], ["../capture1-window"], ["near0-motion"],
                          ["near2-window"], ["near2-text\n"], ["capture1-motion"]):
                with self.assertRaises(ValueError):
                    loops.gather(root, root / "out", names)
                self.assertFalse((root / "out").exists())
            (root / group / "4k60.csv").symlink_to("1440p60.csv")
            with self.assertRaises(ValueError):
                loops.gather(root, root / "out", [group])


if __name__ == "__main__":
    unittest.main()
