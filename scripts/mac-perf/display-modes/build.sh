#!/bin/bash
# Never run InspectModes here. Only the pure C++ tests are executed.
set -euo pipefail
[[ $EUID -ne 0 && ( $# == 0 || ( $# == 1 && $1 == --check ) ) ]] || exit 64
cd "$(dirname "$0")/../../.."
umask 077
ulimit -c 0
d=scripts/mac-perf/display-modes
tmp=$(mktemp -d /private/tmp/uni-modes.XXXXXXXX)
trap '/bin/rm -rf "$tmp"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
cc=(xcrun clang++ -isysroot "$sdk" -arch arm64 -mmacosx-version-min=14.0
    -std=c++20 -O2 -Wall -Wextra -Werror -fno-exceptions -fno-rtti)
"${cc[@]}" "$d/InventoryTests.cpp" -o "$tmp/test"
"$tmp/test"
"${cc[@]}" "$d/InspectModes.cpp" -framework CoreGraphics -framework CoreFoundation -o "$tmp/InspectModes"
lipo "$tmp/InspectModes" -verify_arch arm64
codesign --verify --strict "$tmp/InspectModes"
nm -uj "$tmp/InspectModes" > "$tmp/imports"
# Reject any newly linked APIs pending manual review, including mutations,
# captures, events, file IO and network access.
while IFS= read -r name; do
    case "$name" in
        _CGGetOnlineDisplayList|_CGGetActiveDisplayList|_CGDisplayIsOnline|_CGDisplayIsActive|\
        _CGDisplayIsInMirrorSet|_CGDisplayRotation|_CGDisplayModelNumber|_CGDisplayVendorNumber|\
        _CGDisplayCopyDisplayMode|_CGDisplayCopyAllDisplayModes|_CGDisplayModeRelease|\
        _CGDisplayModeGetPixelWidth|_CGDisplayModeGetPixelHeight|_CGDisplayModeGetWidth|\
        _CGDisplayModeGetHeight|_CGDisplayModeGetRefreshRate|_CGDisplayModeIsUsableForDesktopGUI|\
        _CGDisplayModeGetTypeID|_CFGetTypeID|_CFArrayGetCount|_CFArrayGetValueAtIndex|_CFRelease|\
        _kCGDisplayShowDuplicateLowResolutionModes|_CFDictionaryCreate|_kCFBooleanTrue|\
        _kCFTypeDictionaryKeyCallBacks|_kCFTypeDictionaryValueCallBacks|\
        _strcmp|_snprintf|_fputs|_fflush|___stdoutp|_memcmp|_bcmp|_memset|_memcpy|_memmove|\
        __ZNSt3__16__sortIRNS_6__lessIjjEEPjEEvT0_S5_T_|_bzero|___chkstk_darwin|\
        ___stack_chk_fail|___stack_chk_guard|dyld_stub_binder) ;;
        *) echo "Unexpected import: $name" >&2; exit 1 ;;
    esac
done < "$tmp/imports"
for name in _CGDisplayCopyDisplayMode _CGDisplayCopyAllDisplayModes _CGDisplayModeIsUsableForDesktopGUI; do
    grep -qx "$name" "$tmp/imports"
done
if [[ $# == 0 ]]; then
    out=work/display-modes
    [[ ! -L work && ! -L "$out" && ! -L "$out/InspectModes" && ! -d "$out/InspectModes" ]]
    mkdir -p "$out"
    mv -f "$tmp/InspectModes" "$out/InspectModes"
    echo "Ready: $out/InspectModes. No display queries were run."
else
    echo "PASS read-only tool build and API import checks"
fi
