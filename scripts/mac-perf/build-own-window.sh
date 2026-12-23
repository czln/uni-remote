#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
if (( $# > 1 )); then echo "usage: $0 [output.dylib]" >&2; exit 64; fi
out=${1:-work/bench/TestWindow.dylib}
mkdir -p "$(dirname "$out")"
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.4 -arch arm64 -std=c++20 \
    -O3 -fobjc-arc -dynamiclib -fvisibility=hidden -Wall -Wextra -Werror \
    -Wno-deprecated-declarations -install_name @rpath/TestWindow.dylib \
    -framework AppKit -framework CoreGraphics -framework Foundation -framework QuartzCore \
    -framework CoreFoundation -framework CoreText scripts/mac-perf/OwnWindow.mm -o "$out"
codesign --force --sign - --timestamp=none "$out"
codesign --verify --strict "$out"
lipo "$out" -verify_arch arm64
