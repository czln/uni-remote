#!/bin/bash
# Local-only combined encoder / renderer comparison. Requires the existing
# work/ref checkouts, SDL2 and FFmpeg. Never installs or runs either CLI.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[[ $# -eq 0 && $EUID -ne 0 ]] || exit 64
umask 077
ulimit -c 0

src=scripts/mac-perf/combined
entry=$src/Combined.mm
relay=$src/Relay.hpp
render=scripts/mac-perf/render
compare=scripts/mac-perf/compare
moon=work/ref/moonlight
sun=work/ref/sunshine
out=work/combined
shader=app/shaders/vt_renderer.metal
renderer=app/streaming/video/ffmpeg-renderers
pin=63ef8c9f4de307356b39a5df3fe466fffc7e6d31

[[ -f "$entry" && -f "$relay" && ! -L "$out" ]]
mkdir -p "$out"
for binary in uni sunshine; do
    [[ ! -L "$out/$binary" && ( ! -e "$out/$binary" || -f "$out/$binary" ) ]]
done
resource=../ref/moonlight/$shader
if [[ -e "$out/vt_renderer.metal" || -L "$out/vt_renderer.metal" ]]; then
    [[ -L "$out/vt_renderer.metal" && $(readlink "$out/vt_renderer.metal") == "$resource" ]]
fi
tmp=$(mktemp -d "$out/build.XXXXXX")
trap '/bin/rm -rf "$tmp"' EXIT

# Moonlight Qt 552bc3b59a2c9afd863a13d564da19d5f2827192 (four local blobs).
# Sunshine has a Git checkout: verify both its commit and exact file bytes.
verify_blob() {
    [[ -f "$moon/$1" && ! -L "$moon/$1" && $(git hash-object --no-filters "$moon/$1") == "$2" ]]
}
verify_sources() {
    verify_blob "$renderer/vt.h" d5b1b45ed2f5e9dab24b8371ea3c06af49b60320
    verify_blob "$renderer/renderer.h" 0ebfe82959c29c838c7781380aad5521446cf1d2
    verify_blob "$renderer/vt_metal.mm" 23cd1be8b2d5aac10d5629f7fea17f085f57260a
    verify_blob "$shader" 72ec896fb4f73384cd6f0cc2177f21a17a63f597
    [[ $(git --no-replace-objects -C "$sun" rev-parse --verify HEAD) == "$pin" ]]
    for file in src/platform/macos/vt_encoder.{mm,h}; do
        [[ -f "$sun/$file" && ! -L "$sun/$file" ]]
        git --no-replace-objects -C "$sun" show "$pin:$file" | cmp -s - "$sun/$file"
    done
}
verify_sources

# Isolate the two upstream include trees. Only dependency shims and links
# to verified files live in the temporary build directory.
mkdir -p "$tmp/moon/streaming/video" "$tmp/moon/pacer" "$tmp/sun/src/platform/macos"
for header in SDL_compat.h streaming/video/decoder.h streaming/video/overlaymanager.h QtGlobal \
              pacer/pacer.h Limelight.h streaming/session.h streaming/streamutils.h path.h; do
    echo '#include "Dependencies.hpp"' > "$tmp/moon/$header"
done
for file in vt.h renderer.h vt_metal.mm; do
    ln -s "$PWD/$moon/$renderer/$file" "$tmp/moon/$file"
done
for header in logging.h platform/macos/av_img_t.h platform/common.h video.h utility.h; do
    echo '#include "Adapter.hpp"' > "$tmp/sun/src/$header"
done
for file in src/platform/macos/vt_encoder.{mm,h}; do
    ln -s "$PWD/$sun/$file" "$tmp/sun/$file"
done

sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
prefix=${HOMEBREW_PREFIX:-/opt/homebrew}
sdl=$prefix/opt/sdl2
ffmpeg=$prefix/opt/ffmpeg
[[ -f "$sdl/include/SDL2/SDL.h" && -f "$ffmpeg/include/libavcodec/avcodec.h" ]]
cc=(xcrun clang++ -isysroot "$sdk" -arch arm64 -std=c++20 -O3 -mmacosx-version-min=14.4
    -DUR_RENDER_COMPARE -DUR_FIXTURE -fvisibility=hidden -fvisibility-inlines-hidden
    -Wno-deprecated-declarations -Wno-deprecated-anon-enum-enum-conversion
    -I"$render" -I"$compare" -I"$src" -Inative/mac
    -isystem "$sdl/include/SDL2" -isystem "$ffmpeg/include")
libs=(-L"$sdl/lib" -L"$ffmpeg/lib" -lSDL2 -lavcodec -lavutil
      -framework Foundation -framework AppKit -framework Metal -framework QuartzCore
      -framework VideoToolbox -framework CoreMedia -framework CoreVideo -framework CoreText
      -framework CoreGraphics -framework AVFoundation -framework ScreenCaptureKit)

# Both binaries use the exact same Moonlight object, compiled without ARC.
"${cc[@]}" -fno-objc-arc -I"$tmp/moon" -c "$render/Moon.mm" -o "$tmp/Moon.o"

check_cli() {
    local imports="$tmp/$1.imports" names="$tmp/$1.strings"
    lipo "$tmp/$1" -verify_arch arm64
    nm -uj "$tmp/$1" > "$imports"
    strings -a "$tmp/$1" > "$names"
    # Host retains SCStream delegate metadata. No stream, shareable-content
    # inventory, screenshot, real input, or IP socket may be created.
    local guard
    for guard in \
        '^_CG(Event|Window|Display|MainDisplay|Preflight|Request|WarpMouse|AssociateMouse)' \
        '^_(AXUIElement|AXIsProcessTrusted|IOHID|SDL_(CaptureMouse|Get(Mouse|GlobalMouse|Keyboard)State|WarpMouse))' \
        '^_OBJC_CLASS_\$_(SCStream|SCContentFilter|SCShareableContent|SCScreenshotManager|SCContentSharingPicker|AVCapture|NSEvent|NSURLSession|NSURLConnection)' \
        '^_(nw_|inet_|getaddrinfo|gethostby|CFSocket|CFHost|ur_(open_login|display_|console_))' \
        '^_(socket|bind|listen|accept|connectx?|sendto|recvfrom|popen|system|exec[a-z]*|posix_spawnp?)(\$|$)'; do
        if grep -E "$guard" "$imports" >&2; then
            echo "Unexpected capture, input, network or process path in $1" >&2
            exit 1
        fi
    done
    if grep -Eq '^(initWithDisplay:|getShareableContent|getCurrentProcessShareableContent|initWithDesktopIndependentWindow:|initWithFilter:configuration:delegate:|startCaptureWithCompletionHandler:|CGVirtualDisplay|UR_WINDOW_INTERVAL)' "$names"; then
        echo "Unexpected screen capture selector in $1" >&2
        exit 1
    fi
    for symbol in _socketpair _CVPixelBufferPoolCreatePixelBuffer _VTDecompressionSessionDecodeFrameWithOutputHandler _MTLCreateSystemDefaultDevice; do
        grep -qx "$symbol" "$imports"
    done
    for name in URHost URViewer UR_MOTION vt_renderer.metal; do grep -Fqx "$name" "$names"; done
    # A mixed binary would invalidate the encoder comparison.
    if [[ $1 == uni ]]; then
        grep -qx '_VTCompressionSessionEncodeFrameWithOutputHandler' "$imports"
        if grep -qx '_VTCompressionSessionEncodeFrame' "$imports"; then exit 1; fi
    else
        grep -qx '_VTCompressionSessionEncodeFrame' "$imports"
        if grep -qx '_VTCompressionSessionEncodeFrameWithOutputHandler' "$imports"; then exit 1; fi
    fi
}

for binary in uni sunshine; do
    encoder=(native/mac/Encoder.mm)
    if [[ $binary == sunshine ]]; then
        # All translation units using Encoder.hpp need the same class layout.
        encoder=(-DUR_SUNSHINE_WINDOW -I"$tmp/sun" "$compare/WindowReference.mm")
    fi
    "${cc[@]}" -fobjc-arc -Wall -Wextra -Werror -Wno-unused-parameter \
        "${encoder[@]}" "$entry" native/mac/{Host,Viewer,Metrics,Decoder,Channel}.mm \
        "$tmp/Moon.o" "${libs[@]}" -o "$tmp/$binary"
    check_cli "$binary"
done
verify_sources
if [[ ! -L "$out/vt_renderer.metal" ]]; then ln -s "$resource" "$out/vt_renderer.metal"; fi
cmp -s "$out/vt_renderer.metal" "$moon/$shader"
for binary in uni sunshine; do mv -f "$tmp/$binary" "$out/$binary"; done
echo "Ready in $out: uni and sunshine. Run from that directory to resolve vt_renderer.metal."
