#!/bin/bash
# Two synthetic streams, real login HEVC and a local socketpair.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
mkdir -p work/first-policy
out=$(mktemp -d work/first-policy/notice.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
xcrun clang++ -std=c++20 -Wall -Wextra -Werror -Wno-unused-parameter -Wno-deprecated-declarations \
    -mmacosx-version-min=14.4 -isysroot "$sdk" -O2 -arch arm64 -fobjc-arc -Inative/mac \
    -DUR_SYSTEM_LOGIN_ONLY -DUR_WINDOW_PREVIEW=1 scripts/mac-first-login/notice-host-tests.mm \
    native/mac/{Channel,Metrics,Encoder}.mm -framework Foundation -framework ScreenCaptureKit \
    -framework VideoToolbox -framework CoreMedia -framework CoreVideo -o "$out/check"
nm -uj "$out/check" > "$out/imports"
if grep -Eq '^_(CG(Event|Display|MainDisplay|Preflight|Request|Window)|AX|IOHID|nw_|socket$|accept$|connect$|bind$|listen$|OBJC_CLASS_\$_(SCStream|SCShareableContent|SCContentFilter|NSApplication|NSEvent|NSWindow)$)' "$out/imports"; then
    echo 'Unexpected capture, display, network or input import in notice fixture' >&2
    exit 1
fi
grep -qx _socketpair "$out/imports"
grep -qx _VTCompressionSessionEncodeFrameWithOutputHandler "$out/imports"
"$out/check"
