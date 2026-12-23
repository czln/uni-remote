"""Unit tests for the native benchmark. No screen, network or macOS APIs required."""
import sys
import tempfile
from pathlib import Path
import unittest

from run import HEADER, check_counts, distribution, stream, summarize


def frame(capture, source_age=8000, shift=0):
    return dict(displayUS=capture-source_age if source_age is not None else 0,
                capturedUS=capture, submitUS=capture+100, encodedUS=capture+10100,
                receivedUS=capture+13100+shift, decodedUS=capture+16100+shift,
                presentedUS=capture+33100+shift)


class TimingTests(unittest.TestCase):
    def metrics(self, frames, before=(2400, 0, 0), after=(2000, 0, 4000000)):
        return summarize(frames, before, after, 1000000, 3000000)

    def test_complete_run(self):
        result, rows = self.metrics([frame(2010000), frame(2000000), frame(3000000)])
        self.assertEqual(result['displayValidCount'], 3)
        self.assertEqual(result['sourceToPresentMs']['p50'], 41.1)
        self.assertEqual(result['captureCallbackToPresentMs']['p50'], 33.1)
        self.assertEqual(result['captureMs']['p50'], 8)
        self.assertEqual(result['clockHalfRttMs'], 1.2)
        self.assertIsNone(rows[0]['presentIntervalMs'])
        self.assertEqual(rows[1]['presentIntervalMs'], 10)

    def test_use_entire_input_window_and_exclude_warmup(self):
        result, rows = self.metrics([frame(1000000), frame(1999999), frame(2100000),
                                     frame(2200000), dict(frame(3000000), presentedUS=0)])
        self.assertEqual(result['totalRows'], 5)
        self.assertEqual(len(rows), 2)
        self.assertEqual(result['lastUnpresentedMs'], 800)
        self.assertEqual(result['fps'], 2)

    def test_upcoming_refresh_does_not_create_biased_aggregate(self):
        result, rows = self.metrics([frame(2100000), frame(2200000, -15000)])
        self.assertEqual(result['displayValidCount'], 1)
        self.assertIsNone(result['captureMs'])
        self.assertIsNone(result['sourceToPresentMs'])
        self.assertEqual(rows[1]['displayOffsetMs'], -15)
        self.assertIsNone(rows[1]['sourceToPresentMs'])
        self.assertEqual(result['captureCallbackToPresentMs']['p50'], 33.1)

    def test_no_display_time_for_generated_buffers(self):
        result, rows = self.metrics([frame(2100000, None), frame(2200000, None)])
        self.assertEqual(result['displayValidCount'], 0)
        self.assertIsNone(result['displayOffsetMs'])
        self.assertIsNone(result['sourceToPresentMs'])
        self.assertIsNone(rows[0]['captureMs'])

    def test_clock_offset_and_drift(self):
        result, rows = self.metrics([frame(2000000, shift=12000), frame(3000000, shift=13000)],
                                    (3100, 10000, 0), (2100, 14000, 4000000))
        self.assertEqual(result['offsetChangeMs'], 4)
        self.assertEqual(result['clockHalfRttMs'], 1.55)
        self.assertEqual(result['captureCallbackToPresentMs']['p50'], 33.1)
        self.assertAlmostEqual(rows[0]['relayMs'], 2.9899)
        self.assertAlmostEqual(rows[1]['relayMs'], 2.9899)

    def test_reject_invalid_clock_and_insufficient_data(self):
        for frames in ([], [frame(2100000)], [frame(2100000)]*2,
                       [frame(2100000), frame(3000001)],
                       [frame(2100000), dict(frame(2200000), decodedUS=1)],
                       [frame(2100000), dict(frame(2200000), submitUS=1)]):
            with self.subTest(frames=frames), self.assertRaises(RuntimeError):
                self.metrics(frames)
        with self.assertRaises(RuntimeError):
            self.metrics([frame(2100000), frame(2200000)], after=(40, 0, 0))

    def test_reject_truncation_and_partial_presentation_counts(self):
        host = dict(width=3840, height=2160, input=12, output=10, dropped=1, skipped=1)
        viewer = dict(exit=0, width=3840, height=2160, received=10, decoded=10,
                      presented=7, staleSkipped=2, notDisplayed=1, renderErrors=0,
                      invalidPresentationTime=0)
        check_counts(host, viewer, 7)
        for change in [dict(width=1920), dict(exit=130), dict(received=9), dict(staleSkipped=0)]:
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                check_counts(host, dict(viewer, **change), 7)
        with self.assertRaises(RuntimeError):
            check_counts(host, viewer, 6)
        with self.assertRaises(RuntimeError):
            check_counts(dict(host, input=11), viewer, 7)

    def test_waits_until_viewer_is_ready_and_preserves_output(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = str(Path(folder) / "ready")
            viewer = [sys.executable, "-c",
                      "import sys, time; time.sleep(.2); open(sys.argv[1], 'w').close(); "
                      "print(sys.argv[2], flush=True); print(sys.stdin.buffer.read().decode(), end=''); "
                      "print('viewer counts', file=sys.stderr)", marker, HEADER.decode().strip()]
            producer = [sys.executable, "-c",
                        "import sys, pathlib; assert pathlib.Path(sys.argv[1]).is_file(); "
                        "print('1,0,2,3,4,5,6,7'); print('source counts', file=sys.stderr)", marker]
            result, errors, status = stream(viewer, producer)
            self.assertEqual(result, HEADER.decode() + "1,0,2,3,4,5,6,7\n")
            self.assertEqual(errors.strip(), 'viewer counts')
            self.assertEqual(status.strip(), 'source counts')

    def test_unready_viewer_does_not_start_source(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder) / 'started'
            producer = [sys.executable, '-c', "import sys; open(sys.argv[1], 'w').close()", str(marker)]
            for command in ["print('bad header')", "import time; time.sleep(5)"]:
                with self.assertRaisesRegex(RuntimeError, 'not become ready'):
                    stream([sys.executable, '-c', command], producer, ready_timeout=.2)
                self.assertFalse(marker.exists())

    def test_nearest_rank_percentiles(self):
        self.assertEqual(distribution(range(100, 0, -1)), {'p50': 50, 'p95': 95, 'p99': 99})
        self.assertIsNone(distribution([]))


if __name__ == "__main__":
    unittest.main()
