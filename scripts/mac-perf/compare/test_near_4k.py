import contextlib
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("near_4k", Path(__file__).with_name("near_4k.py"))
trial = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trial)


def synthetic(origin=9_845_887_222):
    lines = [trial.FIELDS]
    for i in range(960):
        due = origin + i * 1_000_000 // 120
        if i == 120:
            values = "0,0,0,0,0"
        elif i == 121:
            values = f"{due+20},0,0,0,0"
        elif i == 122:
            values = f"{due+30},1,0,0,0"
        else:
            values = f"{due+30},1,{due+5000},50000,{int(i==0)}"
        lines.append(f"{i+1},{due},{values}")
    return "\n".join(lines) + "\n"


class NearTests(unittest.TestCase):
    def test_sweep(self):
        design = list(trial.schedule())
        self.assertEqual(len(design), 24)
        for width, height in trial.SHAPES:
            self.assertEqual(width*9, height*16)
            self.assertEqual([m for _, m, w, _ in design if w == width],
                             ["uni", "sunshine", "sunshine", "uni", "sunshine", "uni", "uni", "sunshine"])
        for turn in range(1, 9):
            self.assertEqual([(w,h) for t, _, w, h in design if t == turn],
                             list(trial.SHAPES if turn % 2 else trial.SHAPES[::-1]))

    def test_discard_absolute_times_preserve_missing_and_rounding(self):
        raw = synthetic()
        trace = trial.relative_trace(raw)
        self.assertEqual(trace, synthetic(2))
        self.assertEqual(trace, trial.relative_trace(trace, exported=True))
        with self.assertRaises(ValueError):
            trial.relative_trace(raw, exported=True)
        early = synthetic(2).replace("1,2,32,1,", "1,2,1,1,")
        self.assertEqual(early, trial.relative_trace(early, exported=True))
        for bad in ("", trace[1:], trace + "\n", trace.replace("1,2,32,", "2,2,32,"),
                    trace.replace("1,2,32,", "1,2,=32,"), trace.replace("1,2,32,", "1,2,33.1,"),
                    trace.replace("32,1,5002", "32,0,5002"), trace.replace("32,1,5002", "0,1,5002"),
                    trace.replace("32,1,5002", "32,1,31"), trace.replace("32,1,5002", "32,2,5002"),
                    trace.replace("5002,50000,1", "5002,0,1"), trace.replace("5002,50000,1", "5002,50000,2"),
                    trace.replace("2,8335,", "2,8336,"), trace.replace("32,1,5002", "32,1,50000000")):
            with self.assertRaises(ValueError):
                trial.relative_trace(bad)

    @staticmethod
    def mock_compare(command, **kwargs):
        assert kwargs["check"] and kwargs["timeout"] == 40
        assert command[1] in ("uni", "sunshine")
        assert command[2] == "hevc" and command[5:8] == ["120", "100000", "8"]
        assert os.environ.get("UR_MOTION") == "1" and "UR_TEST_SPEED" not in os.environ
        assert "FFREPORT" not in os.environ
        command[-1].write_bytes(b"simulated")
        return subprocess.CompletedProcess(command, 0, stdout=synthetic().encode("ascii"))

    def test_checked_output_and_synthetic_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"UR_TEST_SPEED":"4","FFREPORT":"x"}), \
                patch.object(trial.subprocess, "run", self.mock_compare), \
                patch.object(trial, "quality", return_value=33.125) as psnr, \
                contextlib.redirect_stdout(io.StringIO()):
            out = Path(tmp) / "trials"
            # A known local executable path is required but is never executed.
            trial.run(Path("/usr/bin/true"), out)
            self.assertEqual(psnr.call_count, 24)
            self.assertEqual(len(list(out.iterdir())), 25)
            self.assertTrue(all(p.suffix == ".csv" for p in out.iterdir()))
            with self.assertRaises(FileExistsError):
                trial.run(Path("/usr/bin/true"), out)
            summary = out / "summary.csv"
            valid = summary.read_text()
            self.assertIn("119.571,840,837,1,1,1,4.97,4.97,5.0,5.0", valid)
            for bad in (valid.replace("119.571", "120"), valid.replace("33.125", "3e1"),
                        valid.replace("33.125", "101.0"), valid.replace("33.125", "NaN"),
                        valid.replace("uni", "sunshine"), valid + "\n"):
                summary.write_text(bad)
                with self.assertRaises(ValueError):
                    trial.verify(out)
            summary.write_text(valid)
            (out / "unexpected.log").write_text("")
            with self.assertRaises(ValueError):
                trial.verify(out)

    def test_partial_stream_removed_on_failure(self):
        for fail_at in ("timeout", "returncode", "quality"):
            with self.subTest(fail_at=fail_at), tempfile.TemporaryDirectory() as tmp, \
                    patch.dict(os.environ, {"UR_MOTION":"1"}, clear=True):
                def fail(command, **kwargs):
                    response = self.mock_compare(command, **kwargs)
                    if fail_at == "timeout":
                        raise subprocess.TimeoutExpired(command, 40)
                    if fail_at == "returncode":
                        raise subprocess.CalledProcessError(2, command)
                    return response
                out = Path(tmp)
                with patch.object(trial.subprocess, "run", fail), \
                        patch.object(trial, "quality", side_effect=ValueError("invalid stream")), \
                        self.assertRaises((ValueError, subprocess.SubprocessError)):
                    trial.measure(Path("/usr/bin/true"), out, next(trial.schedule()))
                self.assertTrue(all(p.suffix == ".csv" for p in out.iterdir()))
