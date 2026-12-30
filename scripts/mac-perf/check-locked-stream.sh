#!/bin/bash
# Synthetic lock and desktop frames with real 4K HEVC codecs and local socketpairs.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
mkdir -p work/locked-stream
out=$(mktemp -d work/locked-stream/check.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
xcrun clang++ -std=c++20 -Wall -Wextra -Werror -Wno-unused-parameter -Wno-deprecated-declarations \
    -mmacosx-version-min=14.4 -isysroot "$sdk" -O2 -arch arm64 -fobjc-arc -Inative/mac \
    -DUR_WINDOW_PREVIEW=1 scripts/mac-perf/LockedStreamTests.mm \
    native/mac/{Channel,Metrics,Encoder,Decoder}.mm -framework Foundation -framework ScreenCaptureKit \
    -framework VideoToolbox -framework CoreMedia -framework CoreVideo -framework CoreGraphics -framework AudioToolbox -framework CoreAudio -o "$out/check"
nm -uj "$out/check" > "$out/imports"
if grep -Eq '^_(CG(Event|Display|MainDisplay|Preflight|Request|Window)|AX|IOHID|nw_|socket$|accept$|connect$|bind$|listen$|OBJC_CLASS_\$_(SCStream|SCShareableContent|SCContentFilter|NSApplication|NSWorkspace|NSEvent|NSWindow)$)' "$out/imports"; then
    echo 'Unexpected capture, display, network or input import in locked stream fixture' >&2
    exit 1
fi
grep -qx _socketpair "$out/imports"
grep -qx _VTCompressionSessionEncodeFrameWithOutputHandler "$out/imports"
grep -qx _VTDecompressionSessionDecodeFrameWithOutputHandler "$out/imports"
if [[ "${1:-}" != --compile-only ]]; then
    "$out/check"
    UR_FIXTURE_AUDIO_ERROR=1 "$out/check"
fi
