#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p work/bench
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
out=work/bench/DisplayCheck
args=()
if [[ "${1:-}" == --borrow-only ]]; then
    out=work/bench/BorrowCheck
    args+=(-DUR_DISPLAY_EXISTING_ONLY)
elif [[ $# != 0 ]]; then exit 64; fi
xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.0 -std=c++20 -fobjc-arc -O2 \
    -Inative/mac -framework AppKit -framework Foundation -framework CoreGraphics -framework IOKit \
    -Wno-deprecated-declarations -Wall -Wextra -Werror -Wno-unused-parameter \
    native/mac/Display.mm scripts/mac-perf/DisplayCheck.mm ${args[@]+"${args[@]}"} -o "$out"
codesign --verify --strict "$out"
