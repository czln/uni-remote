"""Offline snapshots in historical and current export formats."""
import csv
from pathlib import Path
from runpy import run_path
import tempfile
import unittest

R = run_path(str(Path(__file__).with_name("rolling.py")))
EXTENDED = (30, 300, 600, 900, 1200, 1500, 1800, 1840, 2100, 2400, 2700, 3000,
            3300, 3600, 3900, 4200, 4500, 4800, 5100, 5400, 5440)


def synthetic(total=1840):
    elapsed = frames = 0
    records = []
    for i in range(1, total+1):
        dt, n = {41: (500, 57), 42: (1500, 150)}.get(i, (1000, 120))
        elapsed += dt
        frames += n
        row = dict.fromkeys(R["COLUMNS"], "")
        row.update(width=2560, height=1600, drawableWidth=2560, drawableHeight=1600, codec="H265",
                   elapsedMs=elapsed, intervalMs=dt, presentFps=n*1000/dt, frames=frames, transport="metal",
                   fps=120, receiveFps=120, dropped=1 if i <= 40 else 7 if i == 42 else 0, mbps=60,
                   captureFps=120, encodeFps=120, sendFps=120, sendMbps=60, captureDropped=0,
                   captureCoalesced=0, hostSampleId=i, hostSampleAgeMs=35, hostIntervalMs=1000,
                   powerEfficientEncoder="true", powerEfficientDecoder="true", targetKbps=60000,
                   clockBoundMs=0.1, ageSamples=min(frames, 1200), frameAgeMs=17, frameAgeP95Ms=25,
                   inputSamples=0, inputMatched10s=0, inputExpired10s=0, inputSuperseded10s=0, inputPending=0,
                   rttSamples=4, rtt=1, rttP50Ms=0.5, rttP95Ms=1, rttMaxMs=1.1,
                   presentIntervalSamples=min(frames-1, 1199), presentIntervalMs=8.33,
                   presentIntervalP95Ms=9, presentIntervalMaxMs=14, visibleAgeP95Ms=35,
                   visibleAgeOver50Pct=0, visibleAgeOver100Pct=0, visibleAgeDurationMs=1000)
        if i == 51:
            row.update(visibleAgeOver50Pct=75, visibleAgeOver100Pct=25, visibleAgeDurationMs=2000)
        if i == 52:
            row["frameAgeP95Ms"] = 200   # not on the 11-report grid
        if i == 62:
            for k in R["LAN"]["VISIBLE_AGE"]:
                row[k] = ""
        if i == 300 or (total > 1840 and i in (1840, 3600, 5400)):
            row.update(hostSampleAgeMs=970, hostLateMs=30)
        records.append({k: str(v) for k, v in row.items()})
    return records


def mem_table(total=1840):
    lines = [",".join(("ordinal", *R["MEMORY"], "hud"))]
    for ordinal in range(10, total+1, 10):
        value = "" if ordinal == 50 else str(100000+ordinal)
        lines.append(f"{ordinal},{value},,{ordinal*100},420,1")
    return "\n".join(lines)+"\n"


def store(root, end, rows, columns=R["COLUMNS"]):
    with (root / f"s{end:04d}.csv").open("w", newline="", encoding="ascii") as f:
        writer = csv.DictWriter(f, fieldnames=columns)
        writer.writeheader()
        writer.writerows(rows)


def contents(file):
    return list(csv.DictReader(file.read_text(encoding="ascii").splitlines()))


class RollingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.records = synthetic()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)/"raw"
        self.root.mkdir()
        self.out = Path(tmp.name)/"analysis"
        self.mem = self.root/"memory.csv"
        self.mem.write_text(mem_table())

    def snapshots(self):
        for end in R["REPORTS"]:
            rows = self.records[max(0, end-1800):end]
            if end == 300:
                rows[-1] = {**rows[-1], **dict.fromkeys(R["HOST_FIELDS"], "")}
            store(self.root, end, rows)

    def test_all_exports_reconcile_and_check_is_read_only(self):
        self.snapshots()
        R["gather"](self.root, self.out)
        self.assertEqual({p.name for p in self.out.iterdir()}, {"exports.csv", "buckets.csv"})
        exports = contents(self.out/"exports.csv")
        self.assertEqual([int(x["expectedChunks"]) for x in exports], [1, 10, 19, 29, 38, 47, 57, 57])
        self.assertEqual([x["tailBackfills"] for x in exports], list("00100000"))
        self.assertEqual(exports[-1], {"ordinal": "1840", "firstOrdinal": "41", "lastOrdinal": "1840",
                         "rows": "1800", "expectedChunks": "57", "overlapRows": "1760",
                         "tailBackfills": "0", "evictedRows": "40"})
        dest = self.out/"buckets.csv"
        buckets = contents(dest)
        self.assertEqual(len(buckets), 6)
        self.assertEqual((buckets[0]["firstOrdinal"], buckets[-1]["lastOrdinal"]), ("41", "1840"))
        first = buckets[0]
        self.assertEqual(float(first["presentFps"]), 119.89)
        self.assertEqual(first["lowestFpsOrdinal"], "42")
        self.assertEqual(first["maxDropsOrdinal"], "42")
        self.assertEqual(buckets[1]["maxDropsOrdinal"], "")
        self.assertEqual(float(first["longestBelow95Ms"]), 1500)
        self.assertEqual(first["captureDropped"], "0")
        self.assertEqual(first["encodeMsCount"], "0")
        self.assertEqual(first["encodeMsMax"], "")
        self.assertEqual(first["below95Reports"], "1")  # exactly 114 FPS is within tolerance
        self.assertEqual(float(first["below95TimeMs"]), 1500)
        self.assertEqual(float(first["below95TimePct"]), 0.5)
        self.assertEqual(first["viewerDropped"], "7")
        self.assertEqual(first["lateHostRows"], "1")
        self.assertEqual(first["sampledWindows"], "27")
        self.assertEqual(first["visibleAgeP95MsCount"], "26")
        self.assertEqual(float(first["frameAgeP95MsMax"]), 25)
        self.assertAlmostEqual(float(first["visibleAgeOver50Pct"]), 150/27, places=6)
        self.assertEqual(first["inputFrameP95MsMedian"], "")
        self.assertEqual(first["mainPrivateKiBCount"], "29")
        self.assertEqual(float(first["mainPrivateKiBMedian"]), 100200)
        self.assertEqual(first["rendererPrivateKiBCount"], "0")
        self.assertEqual(first["rendererPrivateKiBMax"], "")
        self.assertEqual(buckets[-1]["domNodesCount"], "30")
        self.assertEqual(buckets[-1]["mainHeapBytesMax"], "184000")
        R["gather"](self.root, self.out, True)
        with self.assertRaises(FileExistsError):
            R["gather"](self.root, self.out)
        modified = dest.read_bytes().replace(b"184000", b"181000")
        dest.write_bytes(modified)
        with self.assertRaises(ValueError):
            R["gather"](self.root, self.out, True)
        self.assertEqual(dest.read_bytes(), modified)

    def test_sync_schema_roundtrips_across_rollover_and_backfill(self):
        columns = R["LAN"]["SYNC_COLUMNS"]
        records = [dict(row, displaySync=("", "true", "false")[i % 3])
                   for i, row in enumerate(self.records)]
        for end in R["REPORTS"]:
            rows = records[max(0, end-1800):end]
            if end == 300:
                rows[-1] = {**rows[-1], **dict.fromkeys(R["HOST_FIELDS"], "")}
            store(self.root, end, rows, columns)
        timeline, exports = R["reconcile"](self.root)
        self.assertEqual(timeline, records)
        self.assertEqual(exports[-1]["evictedRows"], 40)
        self.assertEqual(sum(r["tailBackfills"] for r in exports), 1)

    def test_schema_cannot_change_between_snapshots(self):
        current = R["LAN"]["FLOW_COLUMNS"]
        legacy = R["COLUMNS"]
        sync = R["LAN"]["SYNC_COLUMNS"]
        native = R["LAN"]["NATIVE_COLUMNS"]
        for a, b in ((current, legacy), (legacy, current), (current, sync), (sync, legacy), (legacy, sync),
                     (native, current), (current, native)):
            store(self.root, 30, self.records[:30], a)
            store(self.root, 300, self.records[:300], b)
            with self.assertRaises(ValueError):
                R["reconcile"](self.root)

    def test_flow_export_backfill_only_replaces_host_fields(self):
        columns = R["LAN"]["NATIVE_COLUMNS"]
        host = R["HOST_FIELDS"].union(R["LAN"]["HOST_EXTENSIONS"])
        records = [dict.fromkeys(columns, "") | row | {"skipEncoder": "0", "ackWaitP95Ms": "0.5",
                                                       "hostCpuPct": "115.2", "viewerCpuPct": "22.5",
                                                       "freezeMaxMs": "31.8"}
                   for row in self.records]
        for end in R["REPORTS"]:
            rows = records[max(0, end-1800):end]
            if end == 300:
                rows[-1] = {**rows[-1], **dict.fromkeys(host, "")}
            store(self.root, end, rows, columns)
        timeline, _ = R["reconcile"](self.root)
        self.assertEqual(timeline, records)
        stale = {**timeline[299], **dict.fromkeys(host, ""), "ackWaitP95Ms": "1"}
        with self.assertRaises(ValueError):
            R["backfill"](stale, *timeline[298:301])

    def test_hotspots_and_missing_host_are_in_bucket_units(self):
        rows = [r.copy() for r in self.records]
        for r in rows[40:340]:
            r.update(dict.fromkeys(R["HOST_FIELDS"], ""))
        rows[41]["transitP95Ms"] = "65"
        rows[45]["transitP95Ms"] = "13"
        rows[50]["intervalMs"] = rows[51]["intervalMs"] = "1200"
        rows[65]["intervalMs"] = "1450"
        result = R["bucket"](0, rows, R["memory"](self.mem))
        self.assertEqual(result["longestBelow95Ms"], 2400)
        self.assertEqual(result["hostRows"], 0)
        self.assertEqual(result["captureDropped"], "")
        self.assertEqual(result["captureCoalesced"], "")
        self.assertEqual(result["transitP95MsCount"], 2)
        self.assertEqual(result["transitP95MsMedian"], 39)
        self.assertEqual(result["transitP95MsMax"], 65)

    def test_short_rolling_intervals_are_not_double_counted(self):
        rows = [r.copy() for r in self.records]
        for r in rows[40:51]:
            r["intervalMs"] = "800"
        result = R["bucket"](0, rows, R["memory"](self.mem))
        self.assertEqual(result["candidateWindows"], 27)
        self.assertEqual(result["sampledWindows"], 26)
        self.assertEqual(result["visibleAgeOver50Pct"], 0)

    def test_rejects_change_to_any_previously_published_viewer_or_host_cell(self):
        store(self.root, 30, self.records[:30])
        for index, key in ((28, "frameAgeMs"), (29, "frameAgeMs"), (29, "captureFps")):
            with self.subTest(index=index, key=key):
                rows = self.records[:300]
                rows[index] = {**rows[index], key: "15"}
                store(self.root, 300, rows)
                with self.assertRaises(ValueError):
                    R["reconcile"](self.root)

    def test_rejects_false_corrections_including_viewer_changes(self):
        base, corrected, nxt = self.records[298:301]
        prior = {**corrected, **dict.fromkeys(R["HOST_FIELDS"], "")}
        R["backfill"](prior, base, corrected, nxt)
        for patch in ({"hostSampleId": "301"}, {"hostLateMs": ""}, {"hostSampleAgeMs": "750"},
                      {"mbps": "180"}, {"inputPending": "1"}, {"rtt": "2"}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                R["backfill"](prior, base, {**corrected, **patch}, nxt)
        with self.assertRaises(ValueError):
            R["backfill"](prior, base, corrected, {**nxt, "hostSampleId": "302"})

    def test_final_overlapping_window_cannot_be_shifted_one_slot(self):
        self.snapshots()
        store(self.root, 1840, self.records[39:1839])
        with self.assertRaises(ValueError):
            R["gather"](self.root, self.out)
        self.assertFalse(self.out.exists())

    def test_extended_exports_cover_three_retention_periods(self):
        self.assertEqual(R["EXTENDED_REPORTS"], EXTENDED)
        rows = synthetic(5440)
        self.mem.write_text(mem_table(5440))
        for end in EXTENDED:
            current = rows[max(0, end-1800):end]
            if end in (300, 1840, 3600, 5400):
                current[-1] = {**current[-1], **dict.fromkeys(R["HOST_FIELDS"], "")}
            store(self.root, end, current)
        self.assertEqual(R["gather"](self.root, self.out, extended=True), (21, 5440, 18))
        exports = contents(self.out/"exports.csv")
        self.assertEqual([int(r["ordinal"]) for r in exports], list(EXTENDED))
        self.assertEqual([int(r["ordinal"]) for r in exports if int(r["tailBackfills"])],
                         [600, 2100, 3900, 5440])
        for end, record in zip(EXTENDED[8:], exports[8:]):
            self.assertEqual(int(record["firstOrdinal"]), end-1799)
            self.assertEqual(int(record["evictedRows"]), end-1800)
            self.assertEqual(int(record["overlapRows"]), {2100: 1540, 5440: 1760}.get(end, 1500))
            self.assertEqual((record["rows"], record["expectedChunks"]), ("1800", "57"))
        buckets = contents(self.out/"buckets.csv")
        self.assertEqual(len(buckets), 18)
        self.assertEqual([(int(b["firstOrdinal"]), int(b["lastOrdinal"])) for b in buckets],
                         [(i-299, i) for i in range(340, 5441, 300)])
        self.assertEqual(len([b for b in buckets if int(b["lateHostRows"])]), 4)
        self.assertTrue(all(int(b["frames"]) == 36000 for b in buckets[1:]))
        self.assertEqual(buckets[-1]["mainHeapBytesMax"], "544000")
        self.assertEqual(float(buckets[-1]["mainPrivateKiBMedian"]), 105295)

    def test_extended_overlap_rejects_shifts_missing_and_rewritten_rows(self):
        rows = synthetic(5440)
        timeline = rows[:5400]
        valid = rows[3640:]
        changed = valid.copy()
        changed[1758] = {**changed[1758], "sendFps": "99"}
        reordered = valid.copy()
        reordered[0], reordered[1] = reordered[1], reordered[0]
        for bad in (valid[:-1], rows[3639:5439], valid[1:]+[valid[-1]], changed, reordered):
            with self.subTest(first=bad[0]["elapsedMs"]), self.assertRaises(ValueError):
                R["append_export"](timeline, 5440, bad)
            self.assertEqual(len(timeline), 5400)
        # An entirely missing previous export must not leave a blind gap.
        with self.assertRaises(ValueError):
            R["append_export"](rows[:3640], 5440, valid)
        record = R["append_export"](timeline, 5440, valid)
        self.assertEqual(record["firstOrdinal"], 3641)
        self.assertEqual(timeline, rows)

    def test_extended_requires_data_beyond_1840_and_all_memory_samples(self):
        self.snapshots()
        with self.assertRaises(ValueError):
            R["gather"](self.root, self.out, extended=True)
        self.assertFalse(self.out.exists())
        raw = mem_table(5440)
        for bad in (mem_table(), raw.replace("3600,103600", "3610,103600"), raw[:-20]):
            self.mem.write_text(bad)
            with self.assertRaises(ValueError):
                R["memory"](self.mem, 5440)
        self.mem.write_text(raw)
        self.assertEqual(len(R["memory"](self.mem, 5440)), 544)
        with self.assertRaises(ValueError):
            R["memory"](self.mem)

    def test_rejects_non_native_dimensions_incoherent_delta_and_corrupt_fields(self):
        for patch in ({"width": "3840"}, {"drawableHeight": "1440"}, {"codec": "H264"},
                      {"frames": "122"}, {"transport": "webrtc"}, {"ageSamples": "4", "frameAgeMs": ""},
                      {"rttMaxMs": "0.1"}, {"hostSampleId": ""}, {"targetKbps": "100000"}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                R["validate"]({**self.records[0], **patch}, 0)
        for key in ("hostLateMs", "visibleAgeOver50Pct", "mbps"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                list(R["LAN"]["checked_rows"](R["csv_bytes"]([{**self.records[0], key: "=1"}]).decode()))

    def test_memory_structure_gaps_and_links_fail_before_analysis(self):
        raw = mem_table()
        for data in (raw.replace("10,", "11,", 1), raw.replace(",420,1", ",420,0", 1),
                     raw.replace(",420,1", ",,1", 1), raw.replace("100010", "0", 1),
                     raw.replace(",420,1", ",+12,1", 1), raw+"\n", raw[:-40]):
            self.mem.write_text(data)
            with self.assertRaises(ValueError):
                R["memory"](self.mem)
        link = self.root/"link"
        link.symlink_to(self.mem)
        with self.assertRaises(ValueError):
            R["memory"](link)

    def test_exports_refuse_reordered_and_duplicate_fields(self):
        self.assertEqual(len(R["COLUMNS"]), 76)
        self.assertEqual(set(R["COLUMNS"]), R["LAN"]["ALLOWED"])
        store(self.root, 30, self.records[:30])
        file = self.root/"s0030.csv"
        raw = file.read_text()
        for bad in ("width,width", "height,width", "width,newField"):
            file.write_text(raw.replace("width,height", bad, 1))
            with self.assertRaises(ValueError):
                R["reconcile"](self.root)
