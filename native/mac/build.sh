#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
out=$1
options=()
case "$2" in
    production) options+=(-DUR_WINDOW_PREVIEW=1 native/mac/first-login/PeerCode.mm native/mac/network/LocalNetwork.mm native/mac/preview/{MacWindow,Trial,Lease,Receiver,Detached}.mm -framework Network -framework IOKit -framework AudioToolbox -framework CoreAudio)
        if [[ "${UNI_FLASH_LAB:-0}" == 1 ]]; then
            options+=(-DUR_FLASH_LAB=1 native/mac/flash/{Scene,Stats,Tiles,Wire}.mm -lz)
        fi
        ;;
    fixture) options+=(-DUR_FIXTURE -Iscripts/mac-perf/compare -framework CoreText) ;;
    window) options+=(-DUR_WINDOW_FIXTURE) ;;
    *) echo 'expected production, fixture or window' >&2; exit 1 ;;
esac
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
mkdir -p "$(dirname "$out")"
xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.0 -arch arm64 -O3 -dynamiclib \
    -std=c++20 -fobjc-arc -fvisibility=hidden -Wall -Wextra -Werror \
    -Wno-unused-parameter -Wno-deprecated-declarations -install_name @rpath/UniVideo.dylib \
    -framework Foundation -framework AppKit -framework ScreenCaptureKit \
    -framework VideoToolbox -framework CoreVideo -framework CoreMedia -framework Metal \
    -framework QuartzCore -framework Security -framework CoreGraphics native/mac/*.mm ${options[@]+"${options[@]}"} -o "$out"
if [[ "$2" == production ]] && nm -uj "$out" | grep -E '^_IOPM' | grep -Ev '^_IOPMAssertion(DeclareUserActivity|Release)$'; then
    echo 'Unexpected power management capability in UniVideo' >&2
    exit 1
fi
codesign --force --sign - --timestamp=none "$out"
codesign --verify --strict "$out"
