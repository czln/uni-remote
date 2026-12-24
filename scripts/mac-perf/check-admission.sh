#!/bin/bash
# CPU-only integration check. Only an unnamed local socketpair carries test data.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
[[ $# -le 1 ]]
flags=()
case "${1:-}" in
    --sanitize) flags=(-fsanitize=address,undefined -fno-omit-frame-pointer)
        export ASAN_OPTIONS=detect_leaks=0 UBSAN_OPTIONS=halt_on_error=1 ;;
    --thread) flags=(-fsanitize=thread -fno-omit-frame-pointer) ;;
    "") ;;
    *) exit 64 ;;
esac
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
tmp=$(mktemp -d /private/tmp/uni-admission.XXXXXXXX)
trap '/bin/rm -rf "$tmp"' EXIT
src=scripts/mac-perf
cc=(xcrun clang++ -isysroot "$sdk" -arch arm64 -std=c++20 -fobjc-arc -fvisibility=hidden
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-deprecated-declarations -O2
    -mmacosx-version-min=14.0 -Inative/mac
    -DUR_ADMISSION_DELAY_US=6500 -DUR_ADMISSION_SELECTIVE=1)

# Even with the same build-time experiment switches the login-only target
# cannot instantiate the ordinary desktop wake or timed admission path.
printf '%s\n' '#include "Encoder.hpp"' \
    '#if defined(UR_ENCODER_WAKE_ACTIVE) || defined(UR_ADMISSION_ACTIVE)' \
    '#error Login encoder unexpectedly acquired the desktop gate' '#endif' |
    "${cc[@]}" -x objective-c++ -DUR_SYSTEM_LOGIN_ONLY -fsyntax-only -

for check in AdmissionTimingTests AdmissionPressureTests; do
    "${cc[@]}" ${flags[@]+"${flags[@]}"} "$src/$check.cpp" -o "$tmp/$check"
    "$tmp/$check"
done

# Both executables include Host.mm and Encoder.mm with fake VT entry points.
# Only framework constants are expected from VideoToolbox. Exercise the
# normal shipping policy separately from the forced timer boundary tests.
check_host() {
    "${cc[@]}" "$@" -DUR_FIXTURE -DUR_STILL_CPU -I"$src/still" ${flags[@]+"${flags[@]}"} \
        native/mac/{Channel,Metrics}.mm "$src/AdmissionHostTests.mm" \
        -framework Foundation -framework CoreMedia -framework CoreVideo \
        -framework VideoToolbox -framework ScreenCaptureKit -o "$tmp/host"
    nm -uj "$tmp/host" >"$tmp/imports"
    if grep -Eq '^_(VT(Compression|Decompression|Session)|CG(Event|MainDisplay|Display|Preflight|Request|Window)|AX|IOHID|nw_|MTLCreate|socket$|accept$|connect$|listen$|bind$|OBJC_CLASS_\$_(SCStream|NSApplication|SCContentFilter|SCShareableContent|NSEvent|NSWindow))' "$tmp/imports"; then
        echo 'Unexpected hardware, capture, input or network import' >&2
        exit 1
    fi
    for symbol in _socketpair _dispatch_source_set_timer _dispatch_source_cancel \
        _dispatch_semaphore_wait _dispatch_semaphore_signal _CMBlockBufferCopyDataBytes; do
        grep -qx "$symbol" "$tmp/imports"
    done
    "$tmp/host"
}
check_host -DUR_PRESSURE_FORCE_TIMING
check_host
