"""CPU-only, synthetic tests for the offline LocalWindow archive."""
import contextlib
import csv
import io
import itertools
import json
from pathlib import Path
import tempfile
import unittest

import window_cadence as wc


def sample(mode, second):
    ca = mode == "caAnimation"
    local = 1100 if second == 15 else 1000
    sc = 1001 if second == 15 else 1000
    row = dict(
        sourceMode=mode, second=second, width=2560, height=1600, hz=120, targetFps=120,
        targetKbps=60000, primary=True, active=True, constantTarget=True, uncapped=False,
        powerEfficientEncoder=True, intervalMs=local, scIntervalMs=sc,
        sourceCommitsTotal=1 if ca else 105 + second * 120, sourceCommits=0 if ca else 120,
        sourceUpdates=None if ca else 120, sourceUpdateFps=None if ca else 120000 / local,
        localAckFrames=114, localAckFps=114000 / local, captureDropped=1, captureCoalesced=0,
        captureFps=116000 / local, encodeFps=115000 / local, sendFps=114000 / local,
        sendMbps=60 if second == 15 else 10, captureMs=None, captureQueueMs=0.3,
        encodeMs=1.2, packetQueueMs=0.3, mediaAckMs=0.3, mediaAckP95Ms=0.5,
        captureToDrainP95Ms=100 if second < 3 else second, captureQueueP95Ms=0.8,
        encodeP95Ms=1.7, encodedToDrainP95Ms=0.5,
        scCallbacks=120, scCallbackFps=120000 / sc, scComplete=116, scCompleteFps=116000 / sc,
        scIdle=3, scOther=1, scMissingStatus=1, scCompleteWithoutImage=0, scDisplayValid=116,
        scDisplayInvalid=0, scDisplayFuture=4,
    )
    for prefix in ("scCallback", "scCompleteCallback", "scDisplay"):
        all_callbacks = prefix == "scCallback"
        row[prefix + "Intervals"] = 120 if all_callbacks else 116
        row[prefix + "Gaps"] = 0 if all_callbacks else 4
        row[prefix + "P50Ms"] = 8.333
        row[prefix + "P95Ms"] = 8.4
        row[prefix + "MaxMs"] = 10 if all_callbacks else 16.667
    return row


def fixture(order=("displayLink", "caAnimation", "timer"), reverse_keys=False):
    lines = []
    for trial, mode in enumerate(order + order[::-1], 1):
        lines.append(f"Trial {trial} {mode}")
        for second in range(1, 16):
            row = sample(mode, second)
            if reverse_keys:
                row = dict(reversed(list(row.items())))
            lines.append(json.dumps(row))
    return "\n".join(lines) + "\n"


class WindowCadence(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = fixture()
        cls.lines = cls.raw.splitlines()

    def change(self, index=1, **changes):
        lines = self.lines.copy()
        row = json.loads(lines[index])
        row.update(changes)
        lines[index] = json.dumps(row)
        return "\n".join(lines)

    def test_all_orders_keep_samples_and_exclude_warmup_from_trials(self):
        for order in itertools.permutations(wc.MODES):
            samples, trials = wc.read_series(fixture(order))
            self.assertEqual((len(samples), len(trials)), (90, 6))
            self.assertEqual([r["sourceMode"] for r in trials], list(order + order[::-1]))
            self.assertEqual(samples[0]["captureToDrainP95Ms"], 100)
            self.assertEqual({k for k in samples[0] if k != "trial"}, set(sample("timer", 1)))
            for i, row in enumerate(trials, 1):
                self.assertEqual((row["trial"], row["samples"], row["seconds"]), (i, 13, 13.1))
                self.assertAlmostEqual(row["scSeconds"], 13.001)
                self.assertAlmostEqual(row["sendMbps"], (12 * 10 + 1.1 * 60) / 13.1)
                self.assertAlmostEqual(row["captureFps"], 116 * 13 / 13.1)
                self.assertAlmostEqual(row["localAckFps"], 114 * 13 / 13.1)
                self.assertAlmostEqual(row["scCompleteFps"], 116 * 13 / 13.001)
                self.assertAlmostEqual(row["scCallbackFps"], 120 * 13 / 13.001)
                self.assertEqual(row["captureToDrainP95MsMedian1s"], 9)
                self.assertIsNone(row["captureMsMedian1s"])
                self.assertEqual(row["scDisplayGaps"], 52)
                self.assertEqual(row["captureDropped"], 13)
                if row["sourceMode"] == "caAnimation":
                    self.assertIsNone(row["sourceUpdates"])
                    self.assertIsNone(row["sourceUpdateFps"])
                    self.assertEqual((row["sourceCommits"], row["sourceCommitsTotal"]), (0, 1))
                else:
                    self.assertEqual(row["sourceUpdates"], 1560)
                    self.assertAlmostEqual(row["sourceUpdateFps"], 1560 / 13.1)

    def test_native_refresh_can_be_encoded_as_a_json_double(self):
        rows, _ = wc.read_series(self.change(hz=120.0))
        self.assertEqual(rows[0]["hz"], 120)
        with self.assertRaises(ValueError):
            wc.read_series(self.change(hz=119.88))

    def test_labels_order_and_shape(self):
        for bad in (self.raw[:-4000], self.raw + "\n", self.raw + "extra\n",
                    self.raw.replace("Trial 1 ", "Trial 2 ", 1),
                    fixture(("timer", "timer", "displayLink")),
                    self.raw.replace("Trial 4 timer", "Trial 4 caAnimation"),
                    self.raw.replace("Trial 2 caAnimation", "Trial 2 unknown"),
                    self.change(1, second=2), self.change(1, sourceMode="timer"),
                    self.change(1, second=True), self.change(32 + 1, second=1.0),
                    self.raw.replace('"scIdle": 3', '"scIdle": 3, "scIdle": 3', 1),
                    self.raw.replace('"scIdle": 3, ', "", 1),
                    self.raw.replace(self.lines[2], "[]", 1)):
            with self.assertRaises(ValueError):
                wc.read_series(bad)

    def test_schema_state_and_rate_guards(self):
        invalid = [
            dict(extra="ignored?"), dict(primary=1), dict(uncapped=True), dict(targetKbps=40000),
            dict(constantTarget=False), dict(powerEfficientEncoder=False), dict(active=False),
            dict(width=3840), dict(height=1440), dict(hz=60), dict(targetFps=60),
            dict(localAckFrames=114.0), dict(captureDropped=True), dict(captureCoalesced=-1),
            dict(captureMs=float("nan")), dict(captureFps=float("inf")), dict(encodeFps=0),
            dict(sendMbps={}), dict(localAckFps="114"), dict(localAckFps=115),
            dict(captureToDrainP95Ms=None), dict(captureToDrainP95Ms=0.2), dict(mediaAckP95Ms=None),
            dict(sourceUpdateFps=None), dict(sourceCommits=119), dict(sourceCommitsTotal=0),
            dict(intervalMs=0), dict(scIntervalMs=0), dict(scCompleteFps=115), dict(scCallbackFps=119),
            dict(scIdle=6), dict(scMissingStatus=2), dict(scCompleteWithoutImage=117),
            dict(scDisplayInvalid=1), dict(scDisplayFuture=117), dict(scCompleteCallbackIntervals=115),
            dict(scCallbackIntervals=119), dict(scDisplayIntervals=117), dict(scDisplayGaps=117),
            dict(scDisplayP95Ms=13), dict(scDisplayMaxMs=None), dict(scDisplayP50Ms=9),
            dict(scDisplayMaxMs=11), dict(scCallbackP95Ms=12.5, scCallbackMaxMs=13),
        ]
        for values in invalid:
            with self.subTest(values=values), self.assertRaises(ValueError):
                wc.read_series(self.change(**values))
        with self.assertRaises(ValueError):
            wc.read_series(self.change(2, sourceCommitsTotal=344))
        with self.assertRaises(ValueError):
            wc.read_series(self.change(2, scDisplayIntervals=115))
        for values in [dict(sourceCommits=1), dict(sourceCommitsTotal=2),
                       dict(sourceUpdateFps=0), dict(sourceUpdates=0)]:
            with self.assertRaises(ValueError):
                wc.read_series(self.change(17, **values))

    def test_missing_display_timestamps_do_not_form_intervals(self):
        lines = self.lines.copy()
        data = json.loads(lines[1])
        data.update(scDisplayInvalid=116, scDisplayValid=0, scDisplayFuture=0, scDisplayIntervals=0,
                    scDisplayGaps=0, scDisplayP50Ms=None, scDisplayP95Ms=None, scDisplayMaxMs=None)
        lines[1] = json.dumps(data)
        # The first valid timestamp of the next second restores the baseline.
        with self.assertRaises(ValueError):
            wc.read_series("\n".join(lines))
        row = json.loads(lines[2])
        row["scDisplayIntervals"] = 115
        lines[2] = json.dumps(row)
        samples, _ = wc.read_series("\n".join(lines))
        self.assertIsNone(samples[0]["scDisplayP95Ms"])
        data["scDisplayMaxMs"] = 0
        lines[1] = json.dumps(data)
        with self.assertRaises(ValueError):
            wc.read_series("\n".join(lines))

    def test_transition_validation_against_all_short_sequences(self):
        for first in (0, 1):
            for n in range(1, 9):
                possible = {}
                for bits in itertools.product((0, 1), repeat=n):
                    pairs = sum(a * b for a, b in zip((first,) + bits, bits))
                    possible.setdefault((sum(bits), pairs), set()).add(bits[-1])
                for valid in range(n + 1):
                    for pairs in range(valid + 1):
                        row = dict(scDisplayValid=valid, scDisplayInvalid=n-valid, scDisplayIntervals=pairs)
                        if (valid, pairs) in possible:
                            self.assertEqual(wc.display_states(row, {first}), possible[valid, pairs])
                        else:
                            with self.assertRaises(ValueError):
                                wc.display_states(row, {first})

    def test_cli_check_and_deterministic_archive(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as root:
            source, out = Path(root) / "synthetic.jsonl", Path(root) / "new"
            source.write_text(self.raw, encoding="utf-8")
            wc.main(["--check", str(source)])
            self.assertFalse(out.exists())
            wc.main([str(source), str(out)])
            self.assertEqual({p.name for p in out.iterdir()}, {"samples.csv", "trials.csv"})
            for name, count in [("samples.csv", 90), ("trials.csv", 6)]:
                archive = out / name
                rows = list(csv.DictReader(archive.read_text(encoding="ascii").splitlines()))
                self.assertEqual(len(rows), count)
                self.assertTrue(all(r["sourceUpdateFps"] == "" for r in rows if r["sourceMode"] == "caAnimation"))
            source.write_text(fixture(reverse_keys=True), encoding="utf-8")
            wc.main(["--check", str(source), str(out)])
            with self.assertRaises(FileExistsError):
                wc.export(source, out)
            for name in ("trials.csv", "samples.csv"):
                archive = out / name
                original = archive.read_bytes()
                archive.write_bytes(original + b"x")
                with self.assertRaises(ValueError):
                    wc.export(source, out, check=True)
                archive.write_bytes(original)
            source.write_text(self.change(extra="PRIVATE"), encoding="utf-8")
            bad_output = Path(root) / "PRIVATE"
            for args in ([str(source), str(bad_output)], ["--PRIVATE"]):
                errors = io.StringIO()
                with contextlib.redirect_stderr(errors), self.assertRaises(SystemExit):
                    wc.main(args)
                self.assertNotIn("PRIVATE", errors.getvalue())
                self.assertFalse(bad_output.exists())


if __name__ == "__main__":
    unittest.main()
