#!/usr/bin/env python3
"""Forward one bounded run over an existing authenticated SSH connection.

The test app writes a user-private FIFO. No pixel or encoded frame file is
created. The only file in the temporary directory is a numeric diagnostic log.
"""
import argparse
import ctypes
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time


def clock():
    # Both native binaries use CLOCK_UPTIME_RAW, which excludes sleep.
    tick = ctypes.CDLL("/usr/lib/libSystem.B.dylib").clock_gettime_nsec_np
    tick.argtypes = [ctypes.c_uint32]
    tick.restype = ctypes.c_uint64
    for line in sys.stdin:
        if line != "p\n":
            break
        print(tick(8) // 1000, flush=True)


def stream(options):
    parser = argparse.ArgumentParser()
    parser.add_argument("source", choices=["measure", "generated"])
    parser.add_argument("width", type=int, choices=[1920, 2560, 3840])
    parser.add_argument("fps", type=int, choices=[30, 60, 90, 120])
    parser.add_argument("seconds", type=int, choices=range(2, 46))
    parser.add_argument("mode", choices=["low", "standard"])
    parser.add_argument("mbps", type=int, choices=range(4, 151))
    args = parser.parse_args(options)
    app = Path.home() / "Applications" / "Uni Remote Bench.app"
    if not app.is_dir():
        raise RuntimeError("Bench app not installed")
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="ur-pipe-", dir=Path.cwd()) as tmp:
        fifo = Path(tmp) / "frames.pipe"
        log = Path(tmp) / "metrics.log"
        os.mkfifo(fifo, 0o600)
        fd = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        proc = None
        try:
            proc = subprocess.Popen(
                ["/usr/bin/open", "-n", "-W", "--stderr", str(log), str(app),
                 "--args", "--" + args.source, str(args.width), str(args.fps),
                 str(args.seconds), args.mode, str(args.mbps), str(fifo)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
            end = time.monotonic() + args.seconds + 18
            received = False
            while time.monotonic() < end:
                if not select.select([fd], [], [], .2)[0]:
                    if proc.poll() is not None:
                        break
                    continue
                chunk = os.read(fd, 262144)
                if chunk:
                    received = True
                    data = memoryview(chunk)
                    while data:
                        data = data[os.write(1, data):]
                elif received or proc.poll() is not None:
                    break
                else:
                    time.sleep(.01)
            if proc.wait(timeout=4) != 0 or not received:
                raise RuntimeError("No usable stream")
        finally:
            os.close(fd)
            if proc is not None and proc.poll() is None:
                # Closing the reader signals the producer. The app also enforces
                # an independent deadline even if the SSH client goes away.
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.terminate()
                    proc.wait(timeout=2)
            if log.exists():
                for line in log.read_text(errors="replace").splitlines():
                    if line.startswith(("RESULT ", "START ", "Drawn ", "H264 ", "Permission needed",
                                        "Stream start failed", "Test-only source unavailable")):
                        print(line[:1200], file=sys.stderr)


if __name__ == "__main__":
    if sys.argv[1:] == ["clock"]:
        clock()
    else:
        try:
            stream(sys.argv[1:])
        except BrokenPipeError:
            sys.exit(1)
