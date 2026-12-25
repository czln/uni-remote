#!/bin/bash
# No installed apps, login services or user desktops. --plan does not run
# hardware codecs, XPC or loopback networking. Never link the live adapter.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $# == 0 || ( $# == 1 && $1 == --plan ) ]] || exit 64
[[ $EUID != 0 ]] || exit 77
umask 077
ulimit -c 0
out=$(mktemp -d "${TMPDIR:-/tmp}/uni-login-proof.XXXXXX")
trap '/bin/rm -rf "$out"' EXIT
src=scripts/mac-login-proof
sdks=/Library/Developer/CommandLineTools/SDKs
sdk="$sdks/MacOSX26.5.sdk"
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
cc=(xcrun clang++ -std=c++20 -arch arm64 -mmacosx-version-min=14.4 -O2 -Wall -Wextra -Werror)

check_adapter() {
    "${cc[@]}" -isysroot "$1" -fobjc-arc -c "$src/MacWindow.mm" -o "$out/adapter.o"
    nm -uj "$out/adapter.o" > "$out/imports"
    strings "$out/adapter.o" > "$out/selectors"
    cat "$out/imports" >> "$out/selectors"
    grep -q 'initWithDesktopIndependentWindow:' "$out/selectors"
    grep -q 'initWithDisplay:includingWindows:' "$out/selectors"
    if grep -Eq 'CGMainDisplayID|CGConfigure|CGDisplaySet|CGVirtualDisplay|CGEvent|CGRequest|CGWindowListCreateImage|IOPMAssertion|ur_display_|\$_SCShareableContent$|_nw_|_socket' "$out/imports" ||
       grep -Eq 'getShareableContent|startCapture|initWithDisplay:excluding|initWithDisplay:includingApplications|SCContentSharingPicker' "$out/selectors"; then
        echo 'Unexpected capability in the unlinked window adapter' >&2
        exit 1
    fi
    echo "PASS $(basename "$1") window filter compilation only"
}
check_adapter "$sdk"
if [[ -d "$sdks/MacOSX27.0.sdk" && ! "$sdk" -ef "$sdks/MacOSX27.0.sdk" ]]; then
    check_adapter "$sdks/MacOSX27.0.sdk"
fi
"${cc[@]}" -isysroot "$sdk" "$src/PlanTests.cpp" -o "$out/selection"
"${cc[@]}" -isysroot "$sdk" -fobjc-arc "$src/ConfigTests.mm" -framework Foundation \
    -framework ScreenCaptureKit -framework CoreMedia -framework CoreVideo -o "$out/settings"
nm -uj "$out/selection" "$out/settings" > "$out/executed"
if grep -Eq '_CG(Session|Preflight|Request|Window|Event|Display)|_AX|_NSApplication|_SCShareableContent|_SCContentFilter|_SCStream$|_socket|_nw_' "$out/executed"; then
    echo 'Unexpected interface in the offline preview tests' >&2
    exit 1
fi
"$out/selection"
"$out/settings"
if [[ $# == 0 ]]; then
    node --test test/locked-session.test.cjs
    bash "$src/check-codec.sh"
    bash scripts/mac-first-login/check-server.sh --anonymous-xpc
fi
echo '仅完成隔离验证。未采集真实窗口、发送键鼠、登录或修改屏幕。'
