#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p work/bench
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
xcrun clang -isysroot "$sdk" -mmacosx-version-min=14.0 -O3 -fobjc-arc \
    -framework AppKit -framework QuartzCore -framework CoreGraphics \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-deprecated-declarations \
    scripts/mac-perf/{PatternView,Stimulus}.m -o work/bench/Stimulus
codesign --verify --strict work/bench/Stimulus
