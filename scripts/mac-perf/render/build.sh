#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
ref=$1
out=$2
src=scripts/mac-perf/render
mkdir -p "$out/shim/streaming/video" "$out/shim/pacer" "$out/upstream"
for name in SDL_compat.h streaming/video/decoder.h streaming/video/overlaymanager.h QtGlobal \
            pacer/pacer.h Limelight.h streaming/session.h streaming/streamutils.h path.h; do
    echo '#include "Dependencies.hpp"' > "$out/shim/$name"
done
# Moonlight Qt 552bc3b59a2c9afd863a13d564da19d5f2827192, unmodified blobs.
copy_blob() {
    test "$(git hash-object "$ref/$1")" = "$2"
    cp "$ref/$1" "$3"
}
render=app/streaming/video/ffmpeg-renderers
copy_blob "$render/vt.h" d5b1b45ed2f5e9dab24b8371ea3c06af49b60320 "$out/upstream/"
copy_blob "$render/renderer.h" 0ebfe82959c29c838c7781380aad5521446cf1d2 "$out/upstream/"
copy_blob "$render/vt_metal.mm" 23cd1be8b2d5aac10d5629f7fea17f085f57260a "$out/upstream/"
copy_blob app/shaders/vt_renderer.metal 72ec896fb4f73384cd6f0cc2177f21a17a63f597 "$out/"
prefix=$(brew --prefix)
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
common=(-isysroot "$sdk" -std=c++20 -O3 -mmacosx-version-min=14.0
    -I"$src" -I"$out/shim" -I"$out/upstream" -Inative/mac -Iscripts/mac-perf/compare
    -I"$prefix/opt/sdl2/include/SDL2" -I"$prefix/opt/ffmpeg/include"
    -Wno-deprecated-declarations -Wno-deprecated-anon-enum-enum-conversion)
xcrun clang++ -c "${common[@]}" "$src/Moon.mm" -o "$out/Moon.o"

xcrun clang++ "${common[@]}" -fobjc-arc -DUR_RENDER_COMPARE "$src/Present.mm" "$out/Moon.o" \
    native/mac/{Viewer,Channel,Decoder,Metrics}.mm -L"$prefix/opt/sdl2/lib" -L"$prefix/opt/ffmpeg/lib" \
    -lSDL2 -lavcodec -lavutil -framework Foundation -framework AppKit -framework Metal \
    -framework VideoToolbox -framework QuartzCore -framework CoreVideo -framework CoreMedia \
    -framework CoreText -framework CoreGraphics -framework AVFoundation -o "$out/present"
