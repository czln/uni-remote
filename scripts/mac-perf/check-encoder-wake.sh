#!/bin/bash
# Three standalone CPU checks. The Host uses only a local AF_UNIX socketpair.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
flags=()
case "${1:-}" in
    --sanitize) flags=(-fsanitize=address,undefined -fno-omit-frame-pointer)
        export ASAN_OPTIONS=detect_leaks=0 UBSAN_OPTIONS=halt_on_error=1 ;;
    --thread) flags=(-fsanitize=thread -fno-omit-frame-pointer) ;;
    "") ;;
    *) exit 64 ;;
esac
[[ $# -le 1 ]]
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
tmp=$(mktemp -d /private/tmp/uni-encoder-wake.XXXXXXXX)
trap '/bin/rm -rf "$tmp"' EXIT
src=scripts/mac-perf
cc=(xcrun clang++ -isysroot "$sdk" -arch arm64 -std=c++20 -fobjc-arc -fvisibility=hidden
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-deprecated-declarations -O2
    -mmacosx-version-min=14.0 -Inative/mac)
"${cc[@]}" ${flags[@]+"${flags[@]}"} "$src/EncoderWakeTests.cpp" -o "$tmp/gate"
"$tmp/gate"
for test in EncoderWakeHost still/SimulatedHost; do
    "${cc[@]}" -DUR_FIXTURE -DUR_STILL_CPU -I"$src/still" ${flags[@]+"${flags[@]}"} \
        native/mac/{Channel,Metrics,Host}.mm "$src/$test.mm" -framework Foundation \
        -framework CoreMedia -framework CoreVideo -framework ScreenCaptureKit -o "$tmp/host"
    nm -uj "$tmp/host" >"$tmp/imports"
    if grep -Eq '^_(VT(Decompression|Compression)|CG(Event|MainDisplay|Display|Preflight|Request|Window)|nw_|MTLCreate|socket$|accept$|connect$|listen$|bind$|OBJC_CLASS_\$_(SCStream|NSApplication|SCContentFilter|SCShareableContent))' "$tmp/imports"; then
        echo 'Unexpected input, video, display or network capability' >&2
        exit 1
    fi
    grep -qx '_socketpair' "$tmp/imports"
    "$tmp/host"
done
