#!/bin/bash
# No desktop or IP sockets. Only the production capture queue and AF_UNIX
# framing run against fake CPU-only image and encoder implementations.
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 077
ulimit -c 0
src=scripts/mac-perf/still
mkdir -p work/native
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
out=work/native/still-host
[[ ! -L "$out" ]]
flags=()
if [[ ${1:-} == --sanitize ]]; then
    flags=(-fsanitize=address,undefined -fno-omit-frame-pointer)
    export ASAN_OPTIONS=detect_leaks=0 UBSAN_OPTIONS=halt_on_error=1
    shift
fi
[[ $# -eq 0 ]]
xcrun clang++ -isysroot "$sdk" -arch arm64 -std=c++20 -fobjc-arc -fvisibility=hidden \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-deprecated-declarations -O2 \
    -mmacosx-version-min=14.0 -DUR_FIXTURE -DUR_STILL_CPU -Inative/mac -I"$src" \
    ${flags[@]+"${flags[@]}"} native/mac/{Channel,Metrics,Host}.mm "$src/SimulatedHost.mm" \
    -framework Foundation -framework CoreMedia -framework CoreVideo -framework ScreenCaptureKit -o "$out"
imports=$(nm -uj "$out")
if grep -Eq '^_(VT(Decompression|Compression)|CG(Event|MainDisplay|Display|Preflight|Request|Window)|nw_|MTLCreate|socket$|accept$|connect$|listen$|bind$|OBJC_CLASS_\$_(SCStream|NSApplication|SCContentFilter|SCShareableContent))' <<< "$imports"; then
    echo 'Unexpected input, video, display or network capability' >&2
    exit 1
fi
grep -qx '_socketpair' <<< "$imports"
"$out"
