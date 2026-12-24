#!/bin/bash
# Receiver-only fixture. Use the existing, pinned local Moonlight sources.
# Only the optional --test mode runs a CPU-only parser and socketpair test.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[[ $EUID -ne 0 && ( $# -eq 0 || ( $# -eq 1 && $1 == --test ) ) ]] || exit 64
umask 077
ulimit -c 0

src=scripts/mac-perf/lan-pair
entry=$src/PairViewer.mm
profiles=$src/PairProfiles.hpp
render=scripts/mac-perf/render
moon=work/ref/moonlight
out=work/lan-pair
shader=app/shaders/vt_renderer.metal
renderer=app/streaming/video/ffmpeg-renderers

[[ -f "$entry" && -f "$profiles" && ! -L "$out" ]]
mkdir -p "$out"
binary=PairViewer
[[ ! -L "$out/$binary" && ( ! -e "$out/$binary" || -f "$out/$binary" ) ]]
resource=../ref/moonlight/$shader
if [[ -e "$out/vt_renderer.metal" || -L "$out/vt_renderer.metal" ]]; then
    [[ -L "$out/vt_renderer.metal" && $(readlink "$out/vt_renderer.metal") == "$resource" ]]
fi
tmp=$(mktemp -d "$out/build.XXXXXX")
trap '/bin/rm -rf "$tmp"' EXIT

# Moonlight Qt 552bc3b59a2c9afd863a13d564da19d5f2827192 (four local blobs).
verify_blob() {
    [[ -f "$moon/$1" && ! -L "$moon/$1" && $(git hash-object --no-filters "$moon/$1") == "$2" ]]
}
verify_sources() {
    verify_blob "$renderer/vt.h" d5b1b45ed2f5e9dab24b8371ea3c06af49b60320
    verify_blob "$renderer/renderer.h" 0ebfe82959c29c838c7781380aad5521446cf1d2
    verify_blob "$renderer/vt_metal.mm" 23cd1be8b2d5aac10d5629f7fea17f085f57260a
    verify_blob "$shader" 72ec896fb4f73384cd6f0cc2177f21a17a63f597
}
verify_sources

# Isolate the upstream include tree. Only dependency shims and links
# to verified files live in the temporary build directory.
mkdir -p "$tmp/moon/streaming/video" "$tmp/moon/pacer"
for header in SDL_compat.h streaming/video/decoder.h streaming/video/overlaymanager.h QtGlobal \
              pacer/pacer.h Limelight.h streaming/session.h streaming/streamutils.h path.h; do
    echo '#include "Dependencies.hpp"' > "$tmp/moon/$header"
done
for file in vt.h renderer.h vt_metal.mm; do
    ln -s "$PWD/$moon/$renderer/$file" "$tmp/moon/$file"
done

sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
prefix=${HOMEBREW_PREFIX:-/opt/homebrew}
sdl=$prefix/opt/sdl2
ffmpeg=$prefix/opt/ffmpeg
[[ -f "$sdl/include/SDL2/SDL.h" && -f "$ffmpeg/include/libavcodec/avcodec.h" ]]
cc=(xcrun clang++ -isysroot "$sdk" -arch arm64 -std=c++20 -O3 -mmacosx-version-min=14.4
    -DUR_RENDER_COMPARE -DUR_LAN_RECEIVER -fvisibility=hidden -fvisibility-inlines-hidden
    -Wno-deprecated-declarations -Wno-deprecated-anon-enum-enum-conversion
    -I"$render" -I"$src" -Inative/mac
    -isystem "$sdl/include/SDL2" -isystem "$ffmpeg/include")
libs=(-L"$sdl/lib" -L"$ffmpeg/lib" -lSDL2 -lavcodec -lavutil
      -framework Foundation -framework AppKit -framework Metal -framework QuartzCore
      -framework VideoToolbox -framework CoreMedia -framework CoreVideo -framework CoreText
      -framework CoreGraphics -framework AVFoundation)

# Both renderer arms share one executable. The Moonlight object requires manual reference counting.
"${cc[@]}" -fno-objc-arc -I"$tmp/moon" -c "$render/Moon.mm" -o "$tmp/Moon.o"

check_cli() {
    local imports="$tmp/$1.imports" names="$tmp/$1.strings"
    lipo "$tmp/$1" -verify_arch arm64
    nm -uj "$tmp/$1" > "$imports"
    strings -a "$tmp/$1" > "$names"
    # Do not permit a capture engine, encoder, input hook, socket creation,
    # network endpoint, process launch or application bridge in this target.
    local guard
    for guard in \
        '^_CG(Event|Window|Display|MainDisplay|Preflight|Request|WarpMouse|AssociateMouse)' \
        '^_(AXUIElement|AXIsProcessTrusted|IOHID|SDL_(CaptureMouse|Get(Mouse|GlobalMouse|Keyboard)State|WarpMouse))' \
        '^_OBJC_CLASS_\$_(SCStream|SCContentFilter|SCShareableContent|SCScreenshotManager|SCContentSharingPicker|AVCapture|NSEvent|NSURLSession|NSURLConnection)' \
        '^_(VTCompression|nw_|inet_|getaddrinfo|gethostby|CFSocket|CFHost|ur_(open_login|display_|console_))' \
        '^_(socketpair|socket|bind|listen|accept|connectx?|sendto|recvfrom|fork|vfork|popen|system|exec[a-z]*|posix_spawnp?)(\$|$)'; do
        if grep -E "$guard" "$imports" >&2; then
            echo "Unexpected capture, input, network or process path in $1" >&2
            exit 1
        fi
    done
    if grep -Eq '^(initWithDisplay:|getShareableContent|getCurrentProcessShareableContent|initWithDesktopIndependentWindow:|initWithFilter:configuration:delegate:|startCaptureWithCompletionHandler:|CGVirtualDisplay|URHost|UR_MOTION|UR_DROP_DECODE|UR_WINDOW_INTERVAL)' "$names"; then
        echo "Unexpected screen capture selector in $1" >&2
        exit 1
    fi
    for symbol in _getsockname _getpeername _getsockopt _VTDecompressionSessionDecodeFrameWithOutputHandler _MTLCreateSystemDefaultDevice; do
        grep -qx "$symbol" "$imports"
    done
    for name in URViewer URPairViewer vt_renderer.metal READY DONE; do grep -Fqx "$name" "$names"; done
    codesign --verify --strict "$tmp/$1"
}

flags=(-fobjc-arc -Wall -Wextra -Werror -Wno-unused-parameter)
"${cc[@]}" "${flags[@]}" "$entry" native/mac/{Viewer,Metrics,Decoder,Channel}.mm \
    "$tmp/Moon.o" "${libs[@]}" -Wl,-dead_strip -o "$tmp/$binary"
check_cli "$binary"
verify_sources
if [[ ${1:-} == --test ]]; then
    # No GUI, decoder, camera, input, remote host or network connection.
    echo '#include "PairTests.hpp"' > "$tmp/Tests.mm"
    "${cc[@]}" "${flags[@]}" "$tmp/Tests.mm" native/mac/{Metrics,Channel}.mm \
        -framework Foundation -o "$tmp/Tests"
    "$tmp/Tests"
fi
if [[ ! -L "$out/vt_renderer.metal" ]]; then ln -s "$resource" "$out/vt_renderer.metal"; fi
cmp -s "$out/vt_renderer.metal" "$moon/$shader"
mv -f "$tmp/$binary" "$out/$binary"
echo "Verified $out/$binary. Launch only through the LAN pair test parent in $out."
