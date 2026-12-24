"""Synthetic component and LAN measurement checks. No GUI or hardware needed."""
import csv
from contextlib import redirect_stdout
from io import StringIO
from itertools import product
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
import unittest

from assess import assess

lan = run_path(str(Path(__file__).with_name('lan-results.py')))
stats, gather = lan['stats'], lan['gather']


def matrix(stage='encode', rounds=2):
    rows = []
    encoder = stage == 'encode'
    for width, target, codec, run, ours in product(
            (2560, 3840), (60, 120), ('hevc', 'h264') if encoder else ('NV12',),
            range(1, rounds+1), (True, False)):
        row = dict(width=width, target=target, run=run, fps=target)
        if encoder:
            row.update(mode='uni' if ours else 'sunshine', codec=codec, height=width*9//16,
                       kbps=40000, mbps=40, psnr_db=35, rc=0,
                       inputs=300, frames=294, late=1, rejected=2, dropped=3,
                       p50_ms=10, p95_ms=20, scheduled_p50=12, scheduled_p95=21)
        else:
            missed = run if ours else 0
            row.update(app='uni' if ours else 'moonlight', mode='direct', shown=300-missed, missed=missed,
                       p50=10, p95=20, scheduled50=12, scheduled95=21)
        rows.append(row)
    return rows


class ComponentTests(unittest.TestCase):
    def test_exact_limits_and_independent_regressions(self):
        for fps in (60, 120):
            limits = dict(fps=.95*fps, p50_ms=10+250/fps, p95_ms=20+250/fps,
                          psnr_db=34, mbps=44)
            worse = dict(fps=.95*fps-.001, p50_ms=10+250/fps+.001,
                         p95_ms=20+250/fps+.001, psnr_db=33.999, mbps=44.001)
            for key, verdict in [(None, 'pass'), ('fps', 'fps'), ('p50_ms', 'p50'),
                                 ('p95_ms', 'p95'), ('psnr_db', 'psnr'), ('mbps', 'bitrate'),
                                 ('all', 'fps+p50+p95+psnr+bitrate')]:
                with self.subTest(fps=fps, changed=key):
                    rows = matrix()
                    for row in rows:
                        if row['target'] == fps and row['mode'] == 'uni':
                            row.update(limits)
                            if key:
                                row.update(worse if key == 'all' else {key: worse[key]})
                    result = list(assess(rows, 'encode', 'motion', 2))
                    self.assertEqual(len(result), 8)
                    for r in result:
                        self.assertEqual(r['verdict'], verdict if r['target'] == fps else 'pass')
                        self.assertEqual(r['uniSkipped'], 12)

    def test_native_screen_shape_uses_distinct_hevc_only_matrix(self):
        rows = [r for r in matrix() if r["codec"] == "hevc"]
        for r in rows:
            r["width"], r["height"] = ((2560, 1600) if r["width"] == 2560 else (3024, 1964))
        result = list(assess(rows, "encode", "retina-motion", 2))
        self.assertEqual(len(result), 4)
        self.assertTrue(all(r["verdict"] == "pass" for r in result))
        with self.assertRaises(ValueError):
            list(assess(rows, "encode", "motion", 2))
        rows[-1]["height"] = 1962
        with self.assertRaises(ValueError):
            list(assess(rows, "encode", "retina-text", 2))

    def test_renderer_medians_compared_to_actual_reference(self):
        rows = matrix('present', 3)
        for row in rows:
            row['fps'] = (1, 48, 50)[row['run']-1] if row['app']=='uni' else 50
        result = list(assess(reversed(rows), 'present', 'large', 3))
        self.assertEqual(len(result), 4)
        for r in result:
            self.assertEqual((r['reference'], r['fpsRatio'], r['verdict']), ('moonlight', .96, 'pass'))
            self.assertEqual((r['uniSkipped'], r['refSkipped'], r['uniPsnr']), (6, 0, ''))

    def test_large_retina_present_geometry_must_match_all_rounds(self):
        rows=matrix("present")
        for row in rows:
            low=row["width"]==2560
            row.update(width=2560 if low else 3024, height=1600 if low else 1964,
                       drawableWidth=2560,drawableHeight=1600 if low else 1662)
        self.assertEqual(len(list(assess(rows,"present","retina-presentation",2))),4)
        for bad in [dict(height=1440),dict(drawableWidth=2559),dict(drawableHeight=1601),
                    dict(drawableHeight=1678),dict(mode="sync"),dict(drawableWidth="")]:
            changed=[dict(row) for row in rows]
            changed[0].update(bad)
            with self.subTest(bad=bad),self.assertRaises(ValueError):
                list(assess(changed,"present","retina-presentation",2))

    def test_same_size_wrong_matrix_and_mixed_present_modes(self):
        for key, value in [('width', 384), ('target', 90), ('codec', 'vp9')]:
            rows = matrix()
            before = rows[0][key]
            for row in rows:
                if row[key] == before:
                    row[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                list(assess(rows, 'encode', 'motion', 2))
        for bad in [dict(mode='sync'), dict(shown=100), dict(missed=-1, shown=301)]:
            rows = matrix('present')
            rows[0].update(bad)
            with self.subTest(change=bad), self.assertRaises(ValueError):
                list(assess(rows, 'present', '1280x720', 2))

    def test_bad_or_unmatched_comparisons_are_rejected(self):
        for bad in [dict(rc=1), dict(run=2), dict(kbps=50000), dict(frames=299),
                    dict(mode='other'), dict(p50_ms='nan'), dict(fps='inf'), dict(mbps=-1),
                    dict(height=1441), dict(inputs=301, frames=295), dict(late=-1, frames=296)]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                rows = matrix()
                rows[0].update(bad)
                list(assess(rows, 'encode', 'motion', 2))
        for rows in (matrix()[1:], matrix()[4:], matrix()[::2]):
            with self.assertRaises(ValueError):
                list(assess(rows, 'encode', 'motion', 2))
        for key in ('fps', 'mbps'):
            rows = matrix()
            for row in rows:
                if row['mode'] == 'sunshine':
                    row[key] = 0
            with self.assertRaises(ValueError):
                list(assess(rows, 'encode', 'motion', 2))
        rows = matrix()
        del rows[0]['psnr_db']
        with self.assertRaises((KeyError, ValueError)):
            list(assess(rows, 'encode', 'motion', 2))


def session():
    fields = ('captureFps encodeFps sendFps receiveFps fps mbps captureMs captureQueueMs '
              'encodeMs transitMs decodeMs presentWaitMs rtt controlRtt width height '
              'frameAgeMs frameAgeP95Ms ageSamples clockBoundMs inputFrameMs inputFrameP95Ms '
              'inputSamples tcpPackets tcpRetransmits tcpRetransmitBytes dropped').split()
    return [dict(dict.fromkeys(fields, ''), transport='metal', elapsedMs=end,
                 intervalMs=ms, frames=frames, fps=fps, captureFps=capture, encodeMs=enc, dropped=drops)
            for end, ms, frames, fps, capture, enc, drops in [
                (1000, 1000, 8, 8, 12, 99, 20), (2000, 1000, 50, 42, 42, 99, 10),
                (2500, 500, 80, 60, 60, 1, 2), (4000, 1500, 80, 0, '', 9, 0),
                (5000, 1000, 120, 40, 0, 2, 1)]]


def csv_text(rows):
    out = StringIO()
    writer = csv.DictWriter(out, fieldnames=rows[0])
    writer.writeheader()
    writer.writerows(rows)
    return out.getvalue()


def host_session():
    return [dict(r, mediaAckMs=8, mediaAckP95Ms=12, targetKbps=60000,
                 rttP50Ms=6, rttP95Ms=8, rttMaxMs=12, rttSamples=47,
                 hostIntervalMs=ms, hostSampleAgeMs=age, hostSampleId=seq)
            for r, ms, age, seq in zip(session(), (1, 60000, 1500, '', 500),
                                       (0, 2500, 1.5, '', 23), (1, 2, 4, '', 8))]


class VisibleAgeTests(unittest.TestCase):
    def setUp(self):
        self.keys = ("visibleAgeP95Ms", "visibleAgeOver50Pct", "visibleAgeOver100Pct", "visibleAgeDurationMs")
        self.assertEqual(lan["VISIBLE_AGE"], self.keys)
        tail = (*lan["FEEDBACK"], *lan["RTT_WINDOW"], *lan["HOST_TIMING"],
                *lan["INPUT_COUNTS"], *lan["DRAWABLE_SIZE"], "hostLateMs")
        fields = sorted(lan["LATE_COLUMNS"].difference(tail)) + list(tail)
        self.assertEqual(len(fields), 72)
        self.old = [dict(dict.fromkeys(fields, ""), **s) for s in host_session()]
        for row in self.old:
            row.update(presentFps=60, clockBoundMs=0, ageSamples=1, presentIntervalSamples=1)
        self.rows = [dict(s, **dict(zip(self.keys, (24.1, 20, 10, 9999.99)))) for s in self.old]

    def test_preserve_old_values_and_last_snapshot(self):
        old = stats(csv_text(self.old))
        self.assertFalse(set(self.keys).intersection(old))
        self.rows[0].update(visibleAgeP95Ms=0, visibleAgeOver50Pct=0, visibleAgeOver100Pct=0,
                            visibleAgeDurationMs=.001)
        self.rows[-1].update(visibleAgeP95Ms=10500, visibleAgeOver50Pct=100, visibleAgeOver100Pct=100,
                             visibleAgeDurationMs=10000, ageSamples=2048, presentIntervalSamples=2048)
        for k in ("ageSamples", "presentIntervalSamples"):
            self.old[-1][k] = self.rows[-1][k]
        old = stats(csv_text(self.old))
        result = stats(csv_text(self.rows))
        self.assertEqual(list(result.items())[:-4], list(old.items()))
        self.assertEqual(list(result.items())[-4:], list(zip(self.keys, ("10500", "100", "100", "10000"))))
        self.rows[-1].update(dict.fromkeys(self.keys, ""))
        self.rows[-1].update(presentFps=0, ageSamples=0, clockBoundMs="", presentIntervalSamples=0)
        static = stats(csv_text(self.rows))
        self.assertEqual([static[k] for k in self.keys], [""] * 4)

    def test_reject_partial_or_misordered_extension_even_if_empty(self):
        blank = [dict(s, **dict.fromkeys(self.keys, "")) for s in self.old]
        self.assertEqual(len(list(lan["checked_rows"](csv_text(blank)))), 5)
        for missing in (*self.keys, "hostLateMs", "drawableWidth", "codec"):
            with self.subTest(missing=missing), self.assertRaises(ValueError):
                stats(csv_text([{k:v for k,v in r.items() if k != missing} for r in blank]))
        for a, b in zip(("hostLateMs", *self.keys), self.keys):
            with self.subTest(a=a, b=b), self.assertRaises(ValueError):
                stats(csv_text(blank).replace(a+","+b,b+","+a))

    def test_visible_quartet_context_and_ranges_even_during_warmup(self):
        invalid = dict(visibleAgeP95Ms=(10500.001,), visibleAgeOver50Pct=(100.1, 9.9),
                       visibleAgeOver100Pct=(20.1, 101), visibleAgeDurationMs=(0, 10000.01),
                       clockBoundMs=("",), ageSamples=(0, 2049, 1.2),
                       presentIntervalSamples=(0, 2049, 1.2), presentFps=(0,), transport=("webrtc",))
        for key, values in invalid.items():
            for value in (*values, "", -1, "NaN", "inf", "=1", "null"):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    stats(csv_text([dict(self.rows[0], **{key:value}), *self.rows[1:]]))


class LanTests(unittest.TestCase):
    def test_late_host_report_needs_complete_metadata_and_preserves_summary(self):
        tail = ('mediaAckMs', 'mediaAckP95Ms', 'targetKbps',
                'rttP50Ms', 'rttP95Ms', 'rttMaxMs', 'rttSamples',
                'hostIntervalMs', 'hostSampleAgeMs', 'hostSampleId',
                'inputMatched10s', 'inputSuperseded10s', 'inputExpired10s', 'inputPending',
                'drawableWidth', 'drawableHeight')
        fields = sorted(lan['LATE_COLUMNS'].difference(tail, {'hostLateMs'})) + list(tail)
        self.assertEqual(len(fields), 71)
        legacy = [dict(dict.fromkeys(fields, ''), **r) for r in host_session()]
        rows = [dict(r, hostLateMs=ms) for r, ms in zip(legacy, (1, '', 500, '', 12))]
        self.assertEqual(list(stats(csv_text(rows)).items()), list(stats(csv_text(legacy)).items()))
        for value in (0, -1, 501, .5, '1.0', '1e1', 'NaN', 'inf', 'bad'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                stats(csv_text([dict(rows[0], hostLateMs=value)] + rows[1:]))
        for key in ('hostIntervalMs', 'hostSampleAgeMs', 'hostSampleId'):
            with self.subTest(missing=key), self.assertRaises(ValueError):
                stats(csv_text([dict(rows[0], **{key:''})] + rows[1:]))
        for key in (*tail, 'codec'):
            with self.subTest(omit=key), self.assertRaises(ValueError):
                stats(csv_text([{k:v for k,v in row.items() if k != key} for row in rows]))
        with self.assertRaises(ValueError):
            stats(csv_text(rows).replace('drawableHeight,hostLateMs', 'hostLateMs,drawableHeight'))
        with self.assertRaises(ValueError):
            stats(csv_text([dict(rows[0], transport='webrtc')] + rows[1:]))

    def test_viewer_input_counters_validate_without_changing_host_summary(self):
        limits = dict(inputMatched10s=128, inputSuperseded10s=128, inputExpired10s=128, inputPending=32)
        original = host_session()
        rows = [dict(r, **limits) for r in original]
        rows[2].update(inputMatched10s=0, inputSuperseded10s='', inputExpired10s=1, inputPending='')
        self.assertEqual(list(stats(csv_text(rows)).items()), list(stats(csv_text(original)).items()))
        for key, maximum in limits.items():
            for value in (maximum+1, -1, 0.5, '1e1', 'NaN', 'true'):
                bad = [dict(r) for r in rows]
                bad[0][key] = value
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    stats(csv_text(bad))
        for key in (*limits, 'hostIntervalMs', 'hostSampleId'):
            with self.subTest(omit=key), self.assertRaises(ValueError):
                stats(csv_text([{k:v for k,v in row.items() if k != key} for row in rows]))
        with self.assertRaises(ValueError):
            stats(csv_text(rows).replace('inputMatched10s,inputSuperseded10s', 'inputSuperseded10s,inputMatched10s'))
        rows[4]['hostSampleId'] = rows[2]['hostSampleId']
        with self.assertRaises(ValueError):
            stats(csv_text(rows))

    def test_drawable_size_pairs_are_source_bound_including_warmup(self):
        base = [dict(r, width=8193, height=8193, inputMatched10s=42, inputSuperseded10s=1,
                     inputExpired10s=0, inputPending=0) for r in host_session()]
        rows = [dict(r, drawableWidth=1, drawableHeight=8192) for r in base]
        rows[1].update(drawableWidth='', drawableHeight='')
        rows[-1].update(drawableWidth=2001, drawableHeight=1400)
        self.assertEqual(list(stats(csv_text(rows)).items()), list(stats(csv_text(base)).items()))
        for key in ('drawableWidth', 'drawableHeight'):
            for val in ('', 0, -1, 1.5, '1e1', 8193):
                bad = [dict(r) for r in rows]
                bad[0][key] = val
                with self.subTest(key=key, value=val), self.assertRaises(ValueError):
                    stats(csv_text(bad))
        for change in [dict(width=''), dict(height=''), dict(width=2000), dict(height=1399), dict(width=2000.5)]:
            bad = [dict(r) for r in rows]
            bad[-1].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                stats(csv_text(bad))
        for key in ('drawableWidth', 'drawableHeight', 'inputPending', 'hostSampleId'):
            with self.subTest(omit=key), self.assertRaises(ValueError):
                stats(csv_text([{k:v for k,v in row.items() if k != key} for row in rows]))
        with self.assertRaises(ValueError):
            stats(csv_text(rows).replace('drawableWidth,drawableHeight', 'drawableHeight,drawableWidth'))

    def test_distinct_host_and_viewer_rate_clocks(self):
        rows = host_session()
        for r in rows:
            r.update(encodeFps=r['captureFps'], sendFps=r['captureFps'],
                     mbps=r['fps'], receiveFps=r['fps'])
        result = stats(csv_text(rows))
        # Host 60 and 0 over 1.5 and 0.5 s. Viewer 60, 0 and 40 over 0.5, 1.5 and 1 s.
        for key in ('captureFps', 'encodeFps', 'sendFps'):
            self.assertEqual(result[key], 45)
        for key in ('fps', 'mbps', 'receiveFps', 'presentFps'):
            self.assertEqual(result[key], 23.333)
        rows[-1]['hostIntervalMs'] = ''
        with self.assertRaisesRegex(ValueError, 'Inconsistent host intervals'):
            stats(csv_text(rows))
        for r in rows:
            r.update(hostIntervalMs='', hostSampleAgeMs='', hostSampleId='')
        legacy = stats(csv_text([{k:v for k,v in r.items() if not k.startswith('host')} for r in rows]))
        fallback = stats(csv_text(rows))
        self.assertEqual(fallback['captureFps'], 20)
        self.assertEqual(list(fallback.items()), list(legacy.items()))

    def test_host_sample_validation_across_missing_rows_and_warmup(self):
        rows = host_session()
        rows[-1].update(hostSampleId=2**53-1, hostIntervalMs=999.875)
        stats(csv_text(rows))
        for index, key, invalid in [
                (0, 'hostIntervalMs', [0, .99, 60000.1, 'NaN']),
                (0, 'hostSampleAgeMs', [-1, 2500.01, 'inf']),
                (0, 'hostSampleId', [0, 1.1, '1e0', -1]),
                (2, 'hostSampleId', [1, 2]),
                (-1, 'hostSampleId', [3, 4, 2**53])]:
            for value in invalid:
                changed = [dict(r) for r in rows]
                changed[index][key] = value
                with self.subTest(index=index, key=key, value=value), self.assertRaises(ValueError):
                    stats(csv_text(changed))
        for omit in ('hostIntervalMs', 'hostSampleAgeMs', 'hostSampleId', 'rttSamples', 'targetKbps'):
            with self.subTest(omit=omit), self.assertRaises(ValueError):
                stats(csv_text([{k:v for k,v in r.items() if k != omit} for r in rows]))
        with self.assertRaises(ValueError):
            stats(csv_text(rows).replace('hostSampleAgeMs,hostSampleId', 'hostSampleId,hostSampleAgeMs'))

    def test_only_recent_tcp_totals_survive_an_empty_last_host_report(self):
        rows = host_session()
        rows[2].update(tcpPackets=123, tcpRetransmits=0, tcpRetransmitBytes=0)
        for r in rows[3:]:
            r.update(captureFps='', mediaAckMs='', mediaAckP95Ms='', targetKbps='',
                     hostIntervalMs='', hostSampleAgeMs='', hostSampleId='', rttSamples='')
        latest = stats(csv_text(rows))
        self.assertEqual([latest[k] for k in lan['TCP_COUNTS']], ['123', '0', '0'])
        for k in ('mediaAckMs', 'mediaAckP95Ms', 'targetKbps', 'rttSamples'):
            self.assertEqual(latest[k], '')
        old = stats(csv_text([{k:v for k,v in r.items() if not k.startswith('host')} for r in rows]))
        self.assertEqual(old['tcpPackets'], '')
        replay = [dict((k,v) for k,v in r.items() if not k.startswith('tcp')) for r in rows]
        self.assertEqual(stats(csv_text(replay), replay=True)['tcpRetransmits'], '')

    def test_feedback_and_heartbeat_archive_versions(self):
        feedback = dict(mediaAckMs=7.5, mediaAckP95Ms=14.25, targetKbps=27500)
        heartbeat = dict(rttP50Ms=4.125, rttP95Ms=11.5, rttMaxMs=80, rttSamples=48)
        legacy = stats(csv_text(session()))
        self.assertNotIn('targetKbps', legacy)
        self.assertNotIn('rttSamples', legacy)
        rows = [dict(row, **feedback) for row in session()]
        only_feedback = stats(csv_text(rows))
        self.assertEqual(only_feedback['mediaAckMs'], '7.5')
        self.assertNotIn('rttSamples', only_feedback)
        for row in rows:
            row.update(heartbeat)
        rows[-1].update(mediaAckMs='', mediaAckP95Ms='', rttP50Ms=3.8, rttSamples=47)
        result = stats(csv_text(rows))
        self.assertEqual((result['mediaAckMs'], result['targetKbps']), ('', '27500'))
        self.assertEqual((result['rttP50Ms'], result['rttP95Ms'], result['rttMaxMs'],
                          result['rttSamples']), ('3.8', '11.5', '80', '47'))
        rows[-1].update(rttP50Ms='', rttP95Ms='', rttMaxMs='', rttSamples=0)
        stale = stats(csv_text(rows))
        self.assertEqual((stale['rttP50Ms'], stale['rttSamples']), ('', '0'))
        for key, value in [('rttP50Ms', 8000.1), ('rttP95Ms', -1), ('rttMaxMs', 'NaN'),
                           ('rttSamples', 0.5), ('rttSamples', 65), ('targetKbps', 499),
                           ('mediaAckMs', 30001)]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                stats(csv_text([dict(row, **{key:value}) for row in rows]))
        for omit in [*feedback, *heartbeat]:
            with self.subTest(omit=omit), self.assertRaises(ValueError):
                stats(csv_text([{k:v for k,v in row.items() if k!=omit} for row in rows]))

    def test_steady_interval_peaks_are_separate_from_final_snapshot(self):
        feedback = dict(mediaAckMs=1, mediaAckP95Ms=3, targetKbps=40000,
                        rttP50Ms=2, rttP95Ms=3, rttMaxMs=4, rttSamples=50)
        rows = [dict(r, transitP95Ms=0, **feedback) for r in session()]
        rows[1].update(rttMaxMs=700, transitP95Ms=800)
        rows[2].update(rttMaxMs=11.84)
        rows[3].update(transitP95Ms=32.77)
        rows[-1].update(rttMaxMs=7, transitP95Ms='')
        result = stats(csv_text(rows))
        self.assertEqual((result['maxVideoRttMs'], result['maxTransitP95Ms']), (11.84, 32.77))
        self.assertEqual(result['rttMaxMs'], '7')
        rows[-1].update(rttMaxMs='', rttSamples=0)
        result = stats(csv_text(rows))
        self.assertEqual((result['maxVideoRttMs'], result['rttMaxMs']), (11.84, ''))
        legacy = stats(csv_text(session()))
        self.assertEqual((legacy['maxVideoRttMs'], legacy['maxTransitP95Ms']), ('', ''))
        self.assertEqual(stats(csv_text([dict(r, transitP95Ms=0) for r in session()]))['maxTransitP95Ms'], 0)

    def test_actual_intervals_warmup_and_missing_vs_zero(self):
        rows = session()
        rows[-1].update(frameAgeMs=17, frameAgeP95Ms=32, tcpRetransmits=0)
        result = stats(csv_text(rows))
        self.assertEqual((result['samples'], result['seconds'], result['frames']), (5, 3, 70))
        self.assertEqual((result['presentFps'], result['fps']), (23.333, 23.333))
        self.assertEqual((result['captureFps'], result['sendFps']), (20, ''))
        self.assertEqual((result['encodeMs'], result['rtt'], result['viewerDropped']), (2, '', 3))
        self.assertEqual((result['frameAgeMs'], result['frameAgeP95Ms']), ('17', '32'))
        self.assertEqual((result['tcpRetransmits'], result['inputFrameMs']), ('0', ''))
        for drops in (0, ''):
            self.assertEqual(stats(csv_text([dict(r, dropped=drops) for r in rows]))['viewerDropped'], drops)

    def test_cadence_uses_counter_deltas_and_actual_duration(self):
        # After warmup, (30, 0, 40) frames in (0.5, 1.5, 1.0) seconds.
        raw = csv_text([dict(r, presentFps=999, fps=888) for r in session()])
        result = stats(raw, target_fps=60)
        self.assertEqual((result['presentFpsP05'], result['presentFpsMin']), (4, 0))
        self.assertEqual((result['cadenceTargetFps'], result['below95TimePct']), (60, 83.333))
        self.assertEqual(stats(raw)['below95TimePct'], '')
        for bad in (0, -1, float('inf'), float('nan')):
            with self.assertRaises(ValueError):
                stats(raw, target_fps=bad)

    def test_cadence_threshold_is_strict_and_zero_duration_share_is_valid(self):
        for target in (60, 120):
            rows = session()
            delta = int(target * .95)
            for i in range(2, len(rows)):
                rows[i].update(intervalMs=1000, elapsedMs=(i+1)*1000, frames=50+(i-1)*delta)
            result = stats(csv_text(rows), target_fps=target)
            self.assertEqual(result['below95TimePct'], 0)
            self.assertEqual(result['presentFpsMin'], delta)
            rows[-1]['frames'] -= 1
            self.assertEqual(stats(csv_text(rows), target_fps=target)['below95TimePct'], 33.333)

    def test_real_capped_unknown_and_idle_do_not_get_target_verdicts(self):
        with TemporaryDirectory() as tmp, redirect_stdout(StringIO()):
            root = Path(tmp)
            group = 'real-one'
            (root/group).mkdir()
            cases = [('4k60', 'negotiated { width: 3840, height: 2160, fps: 60 }', '60'),
                     ('4k120', 'negotiated { width: 3840, height: 2160, fps: 60 }', ''),
                     ('1440p120', 'negotiated {"fps":120}', '120'),
                     ('1440p60', 'samples 5 current fps: 60', ''), ('desktop', 'negotiated { fps: 60 }', '')]
            (root/(group+'.log')).write_text(''.join(f'{p} first 215 {d}\n' for p,d,_ in cases))
            for name, _, _ in cases:
                (root/group/(name+'.csv')).write_text(csv_text(session()))
            gather(root, [group], root/'out')
            with (root/'out/mac-lan.csv').open() as f:
                results = list(csv.DictReader(f))
            self.assertEqual(len(results), len(cases))
            for result, (name, _, target) in zip(results, cases):
                self.assertEqual((result['profile'], result['cadenceTargetFps']), (name, target))
                self.assertEqual(result['below95TimePct'] == '', not target)
                self.assertEqual(float(result['presentFpsP05']), 4)

    def test_capture_matrix_and_received_size(self):
        for names, valid in [(('1440p60', '4k60'), True), (('1600p60', '1600p120'), True),
                             (('1600p60', '4k60'), False), (('1600p120',), False),
                             (('1440p60', '4k120'), False), (('desktop', '1600p120'), False)]:
            with self.subTest(names=names), TemporaryDirectory() as tmp, redirect_stdout(StringIO()):
                root = Path(tmp)
                group = 'capture12-window'
                (root/group).mkdir()
                (root/(group+'.log')).write_text(''.join(f'{name} first 209 samples 5\n' for name in names))
                for name in names:
                    w, h = (3840, 2160) if name.startswith('4k') else (2560, 1440 if name=='1440p60' else 1600)
                    rows = [dict(r, width=w, height=h) for r in session()]
                    path = root/group/(name+'.csv')
                    path.write_text(csv_text(rows))
                if not valid:
                    with self.assertRaises(ValueError):
                        gather(root, [group], root/'out')
                    continue
                gather(root, [group], root/'out')
                with (root/'out/mac-lan.csv').open() as f:
                    self.assertEqual([r['cadenceTargetFps'] for r in csv.DictReader(f)],
                                     ['120' if name.endswith('120') else '60' for name in names])
                rows[2]['height'] = 1440
                path.write_text(csv_text(rows))
                with self.assertRaises(ValueError):
                    gather(root, [group], root/'bad')
                self.assertEqual(list((root/'bad/mac-sessions').glob('*.csv')), [])

    def test_near_4k_requires_both_full_profiles_and_confirmed_output_sizes(self):
        cases={"1440p120":(2560,1440),"1980p120":(3520,1980),"4k120":(3840,2160)}
        tail=('mediaAckMs','mediaAckP95Ms','targetKbps',*lan["RTT_WINDOW"],*lan["HOST_TIMING"],
              *lan["INPUT_COUNTS"],*lan["DRAWABLE_SIZE"],'hostLateMs',*lan["VISIBLE_AGE"])
        columns=sorted(lan["ALLOWED"].difference(tail))+list(tail)
        with TemporaryDirectory() as tmp, redirect_stdout(StringIO()):
            root=Path(tmp)
            group="near1-motion"
            (root/group).mkdir()
            report=root/(group+".log")
            log=""
            for key,(width,height) in cases.items():
                rows=[]
                for source in host_session():
                    row=dict.fromkeys(columns,"")
                    row.update(source)
                    row.update(width=width,height=height,drawableWidth=1600,drawableHeight=900)
                    rows.append(row)
                (root/group/(key+".csv")).write_text(csv_text(rows))
                log+=f"Metal drawable {key} 1600x900\n{key} first 357 samples 5\n"
            report.write_text(log)
            gather(root,[group],root/"results")
            with (root/"results/mac-lan.csv").open() as stream:
                data=list(csv.DictReader(stream))
            self.assertEqual(len(data),3)
            self.assertEqual(data[1]["width"],"3520")
            self.assertEqual(data[1]["drawableHeight"],"900")
            for wrong in (log.replace("1980p120","1964p120"),log.replace("1600x900","1610x900",1),
                          log.replace("Metal drawable 1980p120 1600x900\n",""),log+log,
                          log.replace("first 357 samples 5","first 357 negotiated {fps: 60}",1)):
                report.write_text(wrong)
                with self.assertRaises(ValueError):
                    gather(root,[group],root/"bad")

    def test_retina_profiles_validate_pixels_and_run_completeness(self):
        sizes = {'1600p60': (2560, 1600), '1600p120': (2560, 1600),
                 '1964p60': (3024, 1964), '1964p120': (3024, 1964)}
        with TemporaryDirectory() as tmp, redirect_stdout(StringIO()):
            root = Path(tmp)
            groups = ['retina1-motion', 'retina12-text']
            log = ''.join(f'{name} first 182 samples 5\n' for name in sizes)
            for group in groups:
                (root/group).mkdir()
                (root/(group+'.log')).write_text(log)
                for profile, (w, h) in sizes.items():
                    (root/group/(profile+'.csv')).write_text(csv_text([dict(r, width=w, height=h) for r in session()]))
            gather(root, groups, root/'out')
            with (root/'out/mac-lan.csv').open() as f:
                results = list(csv.DictReader(f))
            self.assertEqual(len(results), 8)
            for result in results:
                name = result['profile']
                self.assertEqual((int(result['width']), int(result['height'])), sizes[name])
                self.assertEqual(result['cadenceTargetFps'], name.split('p')[1])
            group = groups[0]
            for bad in [log.replace('1600p60', '1440p60'), log.split('\n',1)[1], log+log,
                        log.replace('1964p120 first 182', '1964p120 first 182 negotiated { width: 2560 }'),
                        log.replace('1600p120 first 182', '1600p120 first 182 negotiated {"fps":60}')]:
                (root/(group+'.log')).write_text(bad)
                with self.assertRaises(ValueError):
                    gather(root, [group], root/'bad')
            (root/(group+'.log')).write_text(log)
            target = root/group/'1964p120.csv'
            for change in [dict(width=3022), dict(height=1962), dict(width='')]:
                rows = [dict(r, width=3024, height=1964) for r in session()]
                rows[2].update(change)
                target.write_text(csv_text(rows))
                with self.assertRaises(ValueError):
                    gather(root, [group], root/'bad')
            target.rename(target.with_suffix('.missing'))
            with self.assertRaises(ValueError):
                gather(root, [group], root/'bad')
            self.assertEqual(list((root/'bad/mac-sessions').glob('*.csv')), [])
            (root/groups[1]/'extra.csv').write_text('')
            with self.assertRaises(ValueError):
                gather(root, [groups[1]], root/'bad')

    def test_replay_geometry_and_missing_tcp_counts(self):
        with TemporaryDirectory() as tmp, redirect_stdout(StringIO()):
            root = Path(tmp)
            cases = [('replay1-controlled-tall-uni', [('1600p120', 2560, 1600), ('1600p60', 2560, 1600)]),
                     ('replay99-normal-wide-sunshine', [('1440p60', 2560, 1440), ('4k60', 3840, 2160)]),
                     ('replay24-normal-wide-adaptive', [('4k60', 3840, 2160), ('1440p60', 2560, 1440)])]
            for group, profiles in cases:
                (root/group).mkdir()
                log = f'Loopback test {group} 18\n'
                for name, w, h in profiles:
                    rows = [dict(r, width=w, height=h) for r in session()]
                    if group.endswith('-uni'):
                        rows = [{k:v for k,v in r.items() if not k.startswith('tcp')} for r in rows]
                    elif group.endswith('-sunshine'):
                        rows[-1].update(tcpPackets=850, tcpRetransmits=0, tcpRetransmitBytes=0)
                        log += "info VideoToolbox session timeline runs at 120 fps for a 60 fps stream"
                    (root/group/(name+'.csv')).write_text(csv_text(rows))
                    log += f'{name} first 180 samples 5 current 60\n'
                (root/(group+'.log')).write_text(log)
            gather(root, [g for g,_ in cases], root/'out')
            with (root/'out/mac-lan.csv').open() as f:
                results = list(csv.DictReader(f))
            self.assertEqual(len(results), 6)
            self.assertEqual([r['cadenceTargetFps'] for r in results], ['120'] + ['60']*5)
            self.assertEqual([r['tcpRetransmits'] for r in results], ['', '', '0', '0', '', ''])
            for group, profiles in cases:
                name, w, h = profiles[-1]
                rows = [dict(r, width=w, height=h) for r in session()]
                rows[3]['height'] -= 2
                (root/group/(name+'.csv')).write_text(csv_text(rows))
                with self.subTest(group=group), self.assertRaises(ValueError):
                    gather(root, [group], root/'bad')
            self.assertEqual(list((root/'bad/mac-sessions').glob('*.csv')), [])

    def test_replay_rejects_ambiguous_or_mismatched_logs_and_names(self):
        with TemporaryDirectory() as tmp, redirect_stdout(StringIO()):
            root = Path(tmp)
            group = 'replay1-controlled-tall-uni'
            (root/group).mkdir()
            for name in ['replay0-controlled-tall-uni', 'replay100-normal-wide-uni',
                         'replay01-normal-wide-uni', 'replay1-test-tall-uni',
                         'replay1-normal-small-uni', 'replay1-normal-wide-other']:
                with self.subTest(name=name), self.assertRaises(ValueError):
                    gather(root, [name], root/'out')
            names = ['1600p60', '1600p120']
            for name in names:
                (root/group/(name+'.csv')).write_text(csv_text([dict(r, width=2560, height=1600) for r in session()]))
            header = f'Loopback test {group} 14\n'
            first, second = [f'{name} first 190 samples 5\n' for name in names]
            for line in ['', header+header, header.replace('-uni', '-sunshine'), header.replace('14', '41')]:
                (root/(group+'.log')).write_text(line+first+second)
                with self.assertRaises(ValueError):
                    gather(root, [group], root/'out')
            for log in [first, first+first+second, first+second.replace('1600p120', '4k60')]:
                (root/(group+'.log')).write_text(header+log)
                with self.assertRaises(ValueError):
                    gather(root, [group], root/'out')
            (root/(group+'.log')).write_text(header+first+second)
            (root/group/'extra.csv').touch()
            with self.assertRaises(ValueError):
                gather(root, [group], root/'out')

    def test_malformed_samples(self):
        for bad in [dict(elapsedMs=2500), dict(elapsedMs=2200), dict(frames=79),
                    dict(transport='webrtc'), dict(fps='nan'), dict(fps='inf'),
                    dict(intervalMs=0), dict(intervalMs=-1), dict(intervalMs='1e999'),
                    dict(encodeMs=-15), dict(frames=80.5), dict(dropped=-1)]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                rows = session()
                rows[3].update(bad)
                stats(csv_text(rows))
        with self.assertRaises(ValueError):
            stats(csv_text(session()[:-1]))
        for key in ('intervalMs', 'frames', 'encodeMs'):
            rows = session()
            for row in rows:
                del row[key]
            with self.assertRaises(ValueError):
                stats(csv_text(rows))

    def test_validation_includes_warmup_last_sample_and_header(self):
        for index, bad in [(0, dict(encodeMs=-1)), (-1, dict(elapsedMs='inf')), (-1, dict(elapsedMs=''))]:
            rows = session()
            rows[index].update(bad)
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                stats(csv_text(rows))
        raw = csv_text(session())
        for text in [raw.replace('fps,', 'userID,'), raw.replace('fps,', 'width,'),
                     csv_text([dict(r, secret=42) for r in session()]), raw.rstrip() + ',1']:
            with self.assertRaises(ValueError):
                stats(text)
        self.assertEqual(stats(raw, warmup=0)['presentFps'], 24)
        with self.assertRaises(ValueError):
            stats(raw, warmup=-1)
        with self.assertRaises(ValueError):
            stats(csv_text([dict(r, intervalMs='5e-324') for r in session()]))

    def test_group_labels_complete_profiles_and_duplicate_trials(self):
        with TemporaryDirectory() as tmp, redirect_stdout(StringIO()):
            root = Path(tmp)
            groups = ['real-virtual-login', 'final12-text', 'sustain-4k-test']
            for group in groups:
                (root/group).mkdir()
                frames = sorted(lan['PROFILES']) if group.startswith('final') else ['desktop']
                for label in frames:
                    (root/group/(label+'.csv')).write_text(csv_text(session()))
                (root/(group+'.log')).write_text(''.join(f'{name} first 230 samples 5\n' for name in frames))
            gather(root, groups, root/'out')
            with (root/'out/mac-lan.csv').open() as f:
                self.assertEqual(len(list(csv.DictReader(f))), 6)
            for name in ['../real', 'final0-motion', 'real/one', 'sustain--']:
                with self.assertRaises(ValueError):
                    gather(root, [name], root/'out')
            for names in [(*sorted(lan['PROFILES']), '4k60'), ('desktop', '1440p60', '4k60', '4k120')]:
                (root/'final12-text.log').write_text(''.join(f'{n} first 210\n' for n in names))
                with self.assertRaises(ValueError):
                    gather(root, ['final12-text'], root/'out')


if __name__ == '__main__':
    unittest.main()
