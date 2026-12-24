"""Offline checks for the Metal comparison runner. No graphics or sockets."""
from argparse import Namespace
from contextlib import redirect_stdout
import csv
from io import StringIO
import os
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

runner = runpy.run_path(str(Path(__file__).with_name("run.py")))
geometry = runner["retina_geometry"]


def render_log(width, height, output):
    return (f"Drawable 2560x{output}, panel max 120 Hz\n"
            "INFO: device\n"
            f"Verified texture 2560x{output} for {width}x{height}\n")


class RunnerTests(unittest.TestCase):
    def test_sdl_and_texture_must_match_expected_input(self):
        log = render_log(3024, 1964, 1662)
        self.assertEqual(geometry(log,3024),
                         dict(height=1964,drawableWidth=2560,drawableHeight=1662))
        self.assertEqual(geometry(render_log(2560,1600,1600),2560)["drawableHeight"],1600)
        for invalid in ["", log+log, log.splitlines()[0], log.splitlines()[-1],
                        log.replace("1662","1664",1), log.replace("texture 2560","texture 2559"),
                        log.replace("3024x1964","3024x1700"), render_log(3024,1964,1964)]:
            with self.assertRaises(ValueError):
                geometry(invalid,3024)

    def fake(self,cmd,*,stdout,stderr,env,**kwargs):
        self.commands.append(cmd)
        self.assertEqual(cmd[0],"./present")
        self.assertTrue(kwargs["check"])
        width, fps, secs = map(int,cmd[3:6])
        print("id,due_us,start_us,shown_us", file=stdout)
        for n in range(fps*secs):
            t = 1 + n*1000000//fps
            print(f"{n+1},{t},{t+500},{t+1500 if n>fps else 0}",file=stdout)
        if cmd[-1] == "--retina":
            self.assertNotIn("UR_BIG",env)
            self.assertNotIn("UR_MOTION",env)
            self.assertEqual(cmd[2],"direct")
            h, _, out = runner["RETINA"][width]
            stderr.write(render_log(width,h,out+(2 if len(self.commands)==self.bad else 0)))

    def setUp(self):
        self.commands=[]
        self.bad=None
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.out = Path(directory.name)/"test"

    def run_fake(self,retina,sync="direct"):
        with patch("subprocess.run",side_effect=self.fake), redirect_stdout(StringIO()), \
                patch.dict(os.environ, {"UR_BIG":"1","UR_MOTION":"1"}):
            runner["main"](Namespace(out=self.out,retina=retina,sync=sync,seconds=4,rounds=2))
        with (self.out/"summary.csv").open() as rows:
            return list(csv.DictReader(rows))

    def test_retina_uses_same_inputs_and_reverses_pair_order(self):
        rows=self.run_fake(True)
        self.assertEqual(len(rows),16)
        self.assertEqual([r["app"] for r in rows],["moonlight","uni"]*4+["uni","moonlight"]*4)
        self.assertEqual({(r["width"],r["height"],r["drawableWidth"],r["drawableHeight"]) for r in rows},
                         {("2560","1600","2560","1600"),("3024","1964","2560","1662")})
        self.assertEqual({r["target"] for r in rows},{"60","120"})
        for r in rows:
            self.assertEqual(int(r["shown"])+int(r["missed"]),3*int(r["target"]))
            self.assertEqual(int(r["missed"]),1)
            self.assertEqual(float(r["p50"]),1)
            self.assertEqual(float(r["scheduled95"]),1.5)

    def test_mismatch_keeps_diagnostics_without_publishing_a_summary(self):
        self.bad=2
        with self.assertRaises(ValueError):
            self.run_fake(True)
        self.assertFalse((self.out/"summary.csv").exists())
        self.assertTrue((self.out/"summary.partial").exists())
        self.assertEqual(len(list(self.out.glob("*.log"))),2)

    def test_legacy_geometry_and_header(self):
        rows=self.run_fake(False,"sync")
        self.assertEqual({r["width"] for r in rows}, {"2560","3840"})
        self.assertTrue(all(len(c)==6 for c in self.commands))
        self.assertEqual(",".join(rows[0]),"run,width,target,mode,app,shown,missed,fps,p50,p95,scheduled50,scheduled95")

    def test_no_partial_or_wrong_mode(self):
        with self.assertRaises(ValueError):
            self.run_fake(True,"sync")
        self.assertEqual(self.commands,[])
        data=self.out.with_suffix(".csv")
        for invalid in ["", "id,due_us,start_us,shown_us\n1,200,300,250\n",
                        "id,due_us,start_us,shown_us\n1,0,1,0\n2,3,4,0\n3,6,7,0\n"]:
            data.write_text(invalid)
            with self.assertRaises(ValueError):
                runner["metrics"](data,1,3)


if __name__=="__main__":
    unittest.main()
