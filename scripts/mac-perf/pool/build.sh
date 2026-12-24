#!/bin/bash
# Compile the isolated benchmark and run only its pure C++ CPU tests.
# --check leaves no executable. The default leaves work/encpool/PoolTrial.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[[ $EUID -ne 0 && ( $# == 0 || ( $# == 1 && $1 == --check ) ) ]] || exit 64
umask 077
ulimit -c 0
src=scripts/mac-perf/pool
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
tmp=$(mktemp -d "$src/.stage.XXXXXX")
trap '/bin/rm -rf "$tmp"' EXIT
cc=(xcrun clang++ -isysroot "$sdk" -arch arm64 -mmacosx-version-min=14.0 -std=c++20
    -O3 -Wall -Wextra -Werror -Inative/mac -DUR_POOL_BENCH)
"${cc[@]}" "$src/TrialTests.cpp" -o "$tmp/test"
"$tmp/test"
"${cc[@]}" -fobjc-arc "$src/PoolTrial.mm" native/mac/Encoder.mm \
    -framework Foundation -framework CoreMedia -framework CoreVideo -framework VideoToolbox \
    -o "$tmp/PoolTrial"
lipo "$tmp/PoolTrial" -verify_arch arm64
nm -uj "$tmp/PoolTrial" > "$tmp/imports"
# Refuse any capture, input, network, desktop access or process execution.
for check in \
    '^_(CG|AX|IOHID|SCStream|CVDisplayLink|VTDecompression|MTL|SDL_)' \
    '^_OBJC_CLASS_\$_(NSWorkspace|NSWindow|NSApplication|NSScreen|NSEvent|NSView|SC[A-Z]|AVCapture|NSURL|NSTask)' \
    '^_(nw_|inet_|getaddrinfo|gethostby|CFSocket|CFHost|ur_)' \
    '^_(socket(pair)?|bind|listen|accept|connectx?|send(to)?|recv(from)?|popen|system|exec[a-z]*|posix_spawnp?|fopen)(\$|$)'; do
    if grep -E "$check" "$tmp/imports" >&2; then
        echo "Unexpected capability in pool trial" >&2
        exit 1
    fi
done
for symbol in _VTCompressionSessionGetPixelBufferPool _CVPixelBufferPoolCreate \
    _CVPixelBufferGetIOSurface _VTCompressionSessionEncodeFrameWithOutputHandler; do
    grep -qx "$symbol" "$tmp/imports"
done
if [[ $# == 0 ]]; then
    out=work/encpool
    [[ ! -L work && ! -L "$out" && ! -L "$out/PoolTrial" && ! -d "$out/PoolTrial" ]]
    mkdir -p "$out"
    mv -f "$tmp/PoolTrial" "$out/PoolTrial"
    echo "Ready: $out/PoolTrial. No hardware encoding was run."
else
    echo "PASS: local-only benchmark build and import checks"
fi
