#!/bin/bash
# Developer-only comparison. Nothing from the checkout is added to the app.
# Usage: bash build-window-reference.sh [--synthetic] [sunshine-checkout]
set -euo pipefail
cd "$(dirname "$0")/../../.."
out=work/ref-window
abi=103
fixture=(-DUR_WINDOW_FIXTURE)
frameworks=(-framework AppKit -framework ScreenCaptureKit -framework Metal -framework QuartzCore)
if [[ ${1:-} == --synthetic ]]; then
    shift
    out=work/ref-synthetic
    abi=104
    # The ABI 101 receiver can be in this same process. Objective-C class
    # names have process scope even when the C++ symbols are hidden.
    fixture=(-DUR_FIXTURE -DURHost=URSyntheticReferenceHost -DURViewer=URSyntheticReferenceViewer
             -DURSession=URSyntheticReferenceSession -DURMetalSurface=URSyntheticReferenceMetalSurface)
    frameworks+=(-framework CoreText)
fi
[[ $# -le 1 && $EUID -ne 0 && ${1:-} != -* ]] || exit 64
umask 077
ulimit -c 0
ref=${1:-work/ref/sunshine}
pin=63ef8c9f4de307356b39a5df3fe466fffc7e6d31
src=scripts/mac-perf/compare
[[ ! -L "$out" && ! -L "$out/Reference.dylib" ]]
[[ "$(git --no-replace-objects -C "$ref" rev-parse --verify HEAD)" == "$pin" ]]
git --no-replace-objects -C "$ref" diff --quiet HEAD -- src/platform/macos/vt_encoder.{mm,h}
mkdir -p "$out"
tmp=$(mktemp -d "$out/build.XXXXXX")
trap '/bin/rm -rf "$tmp"' EXIT
mkdir -p "$tmp"/{shim,source}/src/platform/macos
for file in src/platform/macos/vt_encoder.{mm,h}; do
    [[ -f "$ref/$file" && ! -L "$ref/$file" ]]
    git --no-replace-objects -C "$ref" show "$pin:$file" > "$tmp/source/$file"
    cmp -s "$ref/$file" "$tmp/source/$file"
done
for header in logging.h platform/macos/av_img_t.h platform/common.h video.h utility.h; do
    echo '#include "Adapter.hpp"' > "$tmp/shim/src/$header"
done
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
cc=(xcrun clang++ -isysroot "$sdk" -std=c++20 -O3 -arch arm64 -mmacosx-version-min=14.4
    -fobjc-arc -fvisibility=hidden -fvisibility-inlines-hidden -Wall -Wextra -Werror
    -Wno-unused-parameter -Wno-deprecated-declarations "${fixture[@]}" -DUR_SUNSHINE_WINDOW
    -I"$src" -I"$tmp/shim" -I"$tmp/source" -Inative/mac)
libs=(-framework Foundation -framework VideoToolbox -framework CoreVideo -framework CoreMedia -framework CoreGraphics)
# Run only CPU code. Assert that the test has no encoder, decoder, screen,
# input, socket or GPU entry points before launching it.
"${cc[@]}" -Wl,-dead_strip "$src/ReferenceTests.mm" native/mac/{Decoder,Channel}.mm \
    "${libs[@]}" -o "$tmp/check"
nm -uj "$tmp/check" > "$tmp/cpu-symbols"
if grep -E '_VT(Compression|Decompression)Session|_CGEvent|_CGDisplay|_socket|_MTLCreate|_OBJC_CLASS_\$_SCStream' "$tmp/cpu-symbols"; then
    echo 'Unexpected hardware or network dependency in CPU tests' >&2
    exit 1
fi
"$tmp/check"
binary="$tmp/Reference.dylib"
"${cc[@]}" -dynamiclib -Wl,-dead_strip -install_name @rpath/Reference.dylib \
    "$src/WindowReference.mm" native/mac/{Bridge,Channel,Decoder,Host,Metrics,Viewer}.mm \
    "${libs[@]}" "${frameworks[@]}" -o "$binary"
nm -gj "$binary" > "$tmp/exports"
strings -a "$binary" > "$tmp/strings"
if grep -Eq 'CGEvent|CG(Preflight|Request)ScreenCaptureAccess|CG(WindowList|Display)CreateImage|_ur_(open_login|login_owner|display_|console_)' "$tmp/exports" ||
   grep -Eq '^initWithDisplay:|^getShareableContent|^CGVirtualDisplay' "$tmp/strings"; then
    echo 'Unexpected capture, login or system input capability in comparison fixture' >&2
    exit 1
fi
if [[ $abi == 104 ]]; then
    # Host.mm still defines the SCStream delegate methods. There must be
    # no source discovery, content filter or stream construction path.
    if grep -Eq '_OBJC_CLASS_\$_SC(Stream|ContentFilter|ShareableContent)|^_CG(MainDisplay|Display)' "$tmp/exports" ||
       grep -Eq '^(getCurrentProcessShareableContent|initWithDesktopIndependentWindow:|initWithFilter:configuration:delegate:|startCaptureWithCompletionHandler:|UR_WINDOW_INTERVAL|UR(Host|Viewer|MetalSurface)$)' "$tmp/strings"; then
        echo 'Unexpected capture path or conflicting class in synthetic reference' >&2
        exit 1
    fi
    grep -qx 'URSyntheticReferenceHost' "$tmp/strings"
    grep -qx 'UR_MOTION' "$tmp/strings"
    grep -qx '_CVPixelBufferPoolCreatePixelBuffer' "$tmp/exports"
else
    grep -qx 'getCurrentProcessShareableContentWithCompletionHandler:' "$tmp/strings"
    grep -qx 'initWithDesktopIndependentWindow:' "$tmp/strings"
fi
grep -qx '_ur_version' "$tmp/exports"
otool -tvV "$binary" > "$tmp/asm"
grep -A1 '^_ur_version:$' "$tmp/asm" | grep -Eq "mov[[:space:]]+w0, #$(printf '0x%x' "$abi")$"
grep -qx '_VTCompressionSessionEncodeFrame' "$tmp/exports"
if grep -qx '_VTCompressionSessionEncodeFrameWithOutputHandler' "$tmp/exports"; then
    echo 'Unexpected second encoder implementation' >&2
    exit 1
fi
lipo "$binary" -verify_arch arm64
codesign --force --sign - --timestamp=none "$binary"
codesign --verify --strict "$binary"
mv -f "$binary" "$out/Reference.dylib"
echo "Sunshine $pin comparison fixture ABI $abi ready at $out/Reference.dylib"
