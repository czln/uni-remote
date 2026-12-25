"""Pure in-memory checks. Run python3 -B scripts/mac-perf/flash/dashboard_test.py."""
import json
import unittest
from html.parser import HTMLParser

import analyze as a
import analyze_test as fixture
import dashboard as d


def payload(html):
    return json.loads(html.split('id="measurements">', 1)[1].split('</script>', 1)[0])


class Offline(HTMLParser):
    def handle_starttag(self, tag, attrs):
        if tag in ("img", "link", "iframe", "base", "object", "embed", "a", "form"):
            raise AssertionError(tag)
        if {"src", "href", "srcset", "action"} & dict(attrs).keys():
            raise AssertionError(attrs)


class Dashboard(unittest.TestCase):
    def test_partial_keeps_only_original_observations_and_labels_the_interruption(self):
        h, v = fixture.rows("full")
        result = d.dashboard(*fixture.pair(h[:64], v[:64], "full", True))
        data = payload(result)
        self.assertEqual(len(data["rows"]), 64)
        self.assertEqual(data["planned"], 96)
        self.assertIn("本次运行中断", result)
        self.assertIn("未运行", result)
        with self.assertRaises(ValueError):
            d.dashboard(*fixture.pair(h[:64], v[:63], "full", True))

    def test_profiles_keep_all_windows_and_no_external_resources_or_identifiers(self):
        for profile in a.PROFILES:
            name, pairs = fixture.pair(*fixture.rows(profile), profile)
            result = d.dashboard(name, pairs)
            Offline().feed(result)
            self.assertIn("default-src 'none'", result)
            self.assertNotRegex(result, r"https?://|@import|fetch\(")
            self.assertNotIn("runTag", result)
            self.assertNotIn(pairs[0].host["runTag"], result)
            self.assertNotIn("__METRICS__", result)
            data = payload(result)
            self.assertEqual(tuple(data["groups"]), a.PROFILES[profile])
            self.assertEqual(data["rounds"], 1 if profile == "pilot" else 2)
            self.assertEqual(len(data["rows"]), len(pairs))
            keys = {(item["scene"], item["fps"], item["block"], item["group"])
                    for item in data["rows"]}
            self.assertEqual(len(keys), len(pairs))
            self.assertIn("scene:2,fps:120,quantile:1", result)
            self.assertIn("未测真实鼠标", result)

    def test_units_and_reverse_blocks_are_not_averaged(self):
        h, v = fixture.rows("full")
        h[0]["metrics"]["counts"]["bytes"] = 53_125_000
        v[0]["metrics"]["counts"]["bytes"] = 31_875_000
        v[0]["metrics"]["samples"]["echoMs"] = fixture.metric(41, 12)
        v[-4]["metrics"]["samples"]["echoMs"] = fixture.metric(41, 48)
        data = payload(d.dashboard(*fixture.pair(h, v)))["rows"]
        first, last = data[0], data[-4]
        for key in ("fps", "scene", "group"):
            self.assertEqual(first[key], last[key])
        self.assertNotEqual(first["block"], last["block"])
        self.assertEqual(first["values"]["tx"], 100)
        self.assertEqual(first["values"]["rx"], 60)
        self.assertEqual(first["values"]["shown"], 100)
        self.assertEqual(first["values"]["echoMs"], [12, 12, 12, 41])
        self.assertEqual(last["values"]["echoMs"], [48, 48, 48, 41])
        self.assertEqual(first["size"], [1920, 1080])

    def test_missing_values_stay_missing_and_zero_is_a_reading(self):
        h, v = fixture.rows("network")
        m = v[0]["metrics"]
        m["counts"].update(presented=0, intervals=0, ageValid=0, echoed=0, echoMissed=41)
        m["samples"] = {"gpuMs": fixture.metric(10, 0)}
        m["visibleDurationMs"] = m["echoCoverage"] = 0
        del m["clockCoverage"]
        first = payload(d.dashboard(*fixture.pair(h, v)))["rows"][0]
        self.assertIsNone(first["size"])
        self.assertIn("无呈现", first["warn"])
        self.assertIn("回显覆盖不足", first["warn"])
        self.assertIn("校时覆盖不足", first["warn"])
        self.assertIsNone(first["values"]["sync"])
        self.assertEqual(first["values"]["echo"], 0)
        self.assertEqual(first["values"]["gpuMs"], [0, 0, 0, 10])
        self.assertEqual(first["values"]["visibleAgeMs"], [None, None, None, 0])

    def test_strict_validation_happens_before_html_generation(self):
        h, v = fixture.rows("pilot")
        for bad in (v[:-1], list(reversed(v)), [dict(x, runTag="0"*16) for x in v]):
            with self.assertRaises(ValueError):
                d.dashboard(*fixture.pair(h, bad, "pilot"))


if __name__ == "__main__":
    unittest.main()
