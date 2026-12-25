#!/bin/bash
set -euo pipefail
if [[ $# != 1 || -z "$1" ]]; then
    echo 'usage: bash native/mac/build-display-mode.sh <output-path>' >&2
    exit 64
fi
cd "$(dirname "$0")/../.."
out=$1
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
mkdir -p "$(dirname "$out")"
xcrun clang -isysroot "$sdk" -mmacosx-version-min=14.0 -arch arm64 -O2 \
    -fobjc-arc -Wall -Wextra -Werror -framework CoreGraphics -framework IOKit -framework CoreFoundation \
    native/mac/tools/DisplayMode.m -o "$out"
codesign --force --sign - --timestamp=none "$out"
codesign --verify --strict "$out"
