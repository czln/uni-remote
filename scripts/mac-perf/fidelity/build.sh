#!/bin/bash
# Compile, validate imports and run only the CPU tests.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[[ $EUID -ne 0 && ( $# == 0 || ( $# == 1 && $1 == --check ) ) ]] || exit 64
umask 077
ulimit -c 0
src=scripts/mac-perf/fidelity
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
tmp=$(mktemp -d "$src/.stage.XXXXXX")
trap '/bin/rm -rf "$tmp"' EXIT
cc=(xcrun clang++ -isysroot "$sdk" -arch arm64 -mmacosx-version-min=14.0 -std=c++20
    -O3 -Wall -Wextra -Werror -Inative/mac -DUR_FIDELITY_BENCH)
"${cc[@]}" "$src/FidelityTests.cpp" -o "$tmp/test"
"$tmp/test"
"${cc[@]}" -fobjc-arc "$src/Replay.mm" native/mac/Encoder.mm \
    -framework Foundation -framework CoreMedia -framework CoreVideo -framework VideoToolbox \
    -o "$tmp/Replay"
lipo "$tmp/Replay" -verify_arch arm64
nm -uj "$tmp/Replay" > "$tmp/imports"
for check in \
    '^_(CG|AX|IOHID|SCStream|CVDisplayLink|MTL|SDL_)' \
    '^_OBJC_CLASS_\$_(NSWorkspace|NSWindow|NSApplication|NSScreen|NSEvent|NSView|SC[A-Z]|AVCapture|NSURL|NSTask)' \
    '^_(nw_|inet_|getaddrinfo|gethostby|CFSocket|CFHost|ur_)' \
    '^_(socket(pair)?|bind|listen|accept|connectx?|send(to)?|recv(from)?|popen|system|exec[a-z]*|posix_spawnp?|fopen|open(at)?|freopen|getenv)(\$|$)'; do
    if grep -E "$check" "$tmp/imports" >&2; then
        echo "Unexpected capability in quality replay" >&2
        exit 1
    fi
done
for symbol in _CVPixelBufferPoolCreate _CVPixelBufferPoolCreatePixelBuffer \
    _CVPixelBufferGetIOSurface _VTCompressionSessionEncodeFrameWithOutputHandler \
    _VTDecompressionSessionDecodeFrameWithOutputHandler \
    _kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder \
    _kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder; do
    grep -qx "$symbol" "$tmp/imports"
done
if [[ $# == 0 ]]; then
    out=work/fidelity
    [[ ! -L work && ! -L "$out" && ! -L "$out/Replay" && ! -d "$out/Replay" ]]
    mkdir -p "$out"
    mv -f "$tmp/Replay" "$out/Replay"
    echo "Ready: $out/Replay. No hardware encoding or decoding was run."
else
    echo "PASS: offline replay build, CPU tests and import checks"
fi
