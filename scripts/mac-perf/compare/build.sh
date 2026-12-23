#!/bin/sh
set -eu
cd "$(dirname "$0")/../../.."
ref="$1"
out="$2"
expect=63ef8c9f4de307356b39a5df3fe466fffc7e6d31
path=scripts/mac-perf/compare
test "$(git -C "$ref" rev-parse HEAD)" = "$expect"
git -C "$ref" diff --quiet HEAD -- src/platform/macos/vt_encoder.mm src/platform/macos/vt_encoder.h
mkdir -p "$out/shim/src/platform/macos" "$out/source/src/platform/macos"
cp "$ref/src/platform/macos/vt_encoder.mm" "$ref/src/platform/macos/vt_encoder.h" "$out/source/src/platform/macos"
for header in logging.h platform/macos/av_img_t.h platform/common.h video.h utility.h; do
    echo '#include "Adapter.hpp"' > "$out/shim/src/$header"
done
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.0 -O3 -fobjc-arc -DUR_COMPARE -std=c++20 -Wall -I"$path" -I"$out/shim" -I"$out/source" \
  -Inative/mac "$path/Compare.mm" native/mac/Encoder.mm -o "$out/compare" \
  -framework Foundation -framework CoreMedia -framework VideoToolbox -framework CoreVideo -framework CoreGraphics -framework CoreText
