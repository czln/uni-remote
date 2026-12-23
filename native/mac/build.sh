#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
out=$1
options=()
case "$2" in
    production) options+=(native/mac/first-login/PeerCode.mm) ;;
    fixture) options+=(-DUR_FIXTURE -Iscripts/mac-perf/compare -framework CoreText) ;;
    window) options+=(-DUR_WINDOW_FIXTURE) ;;
    *) echo 'expected production, fixture or window' >&2; exit 1 ;;
esac
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
mkdir -p "$(dirname "$out")"
xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.0 -arch arm64 -O3 -dynamiclib \
    -std=c++20 -fobjc-arc -fvisibility=hidden -Wall -Wextra -Werror \
    -Wno-unused-parameter -Wno-deprecated-declarations -install_name @rpath/UniVideo.dylib \
    -framework Foundation -framework AppKit -framework ScreenCaptureKit \
    -framework VideoToolbox -framework CoreVideo -framework CoreMedia -framework Metal \
    -framework QuartzCore -framework Security -framework CoreGraphics native/mac/*.mm ${options[@]+"${options[@]}"} -o "$out"
codesign --force --sign - --timestamp=none "$out"
codesign --verify --strict "$out"
