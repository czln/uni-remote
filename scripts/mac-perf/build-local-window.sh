#!/bin/bash
# CPU checks and compile only. Run LocalWindow explicitly on the test Mac.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $EUID -ne 0 && $# -le 1 ]] || exit 64
diagnostic=0
if [[ $# -eq 1 ]]; then
    [[ $1 == --diagnostic ]] || exit 64
    diagnostic=1
fi
umask 077
ulimit -c 0
out=work/bench
if (( diagnostic )); then
    out=work/window-diagnostic
    [[ ! -L work && ! -L "$out" ]]
    mkdir -p "$out"
fi
[[ ! -L "$out" && ! -L "$out/LocalWindow" ]]
tmp=$(mktemp -d "$out/local-window.XXXXXX")
trap '/bin/rm -rf "$tmp"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
common=(xcrun clang++ -isysroot "$sdk" -std=c++20 -O3 -arch arm64 -mmacosx-version-min=14.4
    -fobjc-arc -fvisibility=hidden -fvisibility-inlines-hidden -Wall -Wextra -Werror
    -DUR_WINDOW_FIXTURE -Inative/mac -Wl,-dead_strip)
host=$out/Window.dylib
source=$out/TestWindow.dylib
if (( diagnostic )); then
    common+=(-DUR_WINDOW_DIAGNOSTIC)
    # The two diagnostic images never replace ordinary bench or app files.
    host=$tmp/Window.dylib
    source=$tmp/TestWindow.dylib
    dylib=("${common[@]}" -dynamiclib -Wno-deprecated-declarations
        -framework AppKit -framework Foundation -framework QuartzCore -framework CoreGraphics)
    "${dylib[@]}" -Wno-unused-parameter -install_name @rpath/Window.dylib \
        -framework ScreenCaptureKit -framework VideoToolbox -framework CoreVideo -framework CoreMedia \
        -framework Metal -framework Security native/mac/*.mm -o "$host"
    "${dylib[@]}" -install_name @rpath/TestWindow.dylib -framework CoreFoundation -framework CoreText \
        scripts/mac-perf/OwnWindow.mm -o "$source"
    for file in "$host" "$source"; do codesign --force --sign - --timestamp=none "$file"; done
fi
fingerprint() { shasum -a 256 "$1" | cut -d' ' -f1; }
hostsha=$(fingerprint "$host")
sourcesha=$(fingerprint "$source")
for file in "$host" "$source"; do
    [[ -f "$file" && ! -L "$file" ]]
    lipo "$file" -verify_arch arm64
    codesign --verify --strict "$file"
    nm -gj "$file" > "$tmp/symbols"
    strings -a "$file" > "$tmp/names"
    if grep -Eq 'CGEvent(Post|Create)|CG(Preflight|Request)ScreenCaptureAccess|CGDisplayCreateImage|CGWindowListCreateImage|_ur_(open_login|display_|console_)|^_(socket|connect|bind|listen|accept)$' "$tmp/symbols" ||
       grep -Eq '^initWithDisplay:|^getShareableContent|^CGVirtualDisplay' "$tmp/names"; then
        echo "Unexpected capture, input or network access in fixture" >&2
        exit 1
    fi
    if [[ "$file" == "$host" ]]; then
        if (( diagnostic )); then grep -qx '_ur_test_window_sample' "$tmp/symbols"; fi
        grep -qx 'getCurrentProcessShareableContentWithCompletionHandler:' "$tmp/names"
        grep -qx 'initWithDesktopIndependentWindow:' "$tmp/names"
        grep -qx '_VTCompressionSessionEncodeFrameWithOutputHandler' "$tmp/symbols"
        otool -tvV "$file" > "$tmp/instructions"
        grep -A1 '^_ur_version:$' "$tmp/instructions" | grep -Eq 'mov[[:space:]]+w0, #0x66$'
    else
        for fn in open tick close updates; do grep -qx "_ur_test_window_$fn" "$tmp/symbols"; done
        grep -qx 'UR_REQUIRE_PRIMARY' "$tmp/names"
        if (( diagnostic )); then
            grep -qx 'UR_WINDOW_CA_ANIMATION' "$tmp/names"
            grep -qx 'transform.translation.y' "$tmp/names"
        fi
        link=0
        if grep -qx 'UR_WINDOW_DISPLAY_LINK' "$tmp/names"; then link=1; fi
    fi
done
cc=("${common[@]}" scripts/mac-perf/LocalWindow.mm native/mac/Channel.mm -framework Foundation)
"${cc[@]}" -DUR_LOCAL_WINDOW_CPU -o "$tmp/check"
nm -uj "$tmp/check" > "$tmp/cpu"
if grep -E '_dlopen|_socket|_CG(Display|Main|Event)|_VT(Compression|Decompression)|_OBJC_CLASS_\$_(SCStream|NSApplication)' "$tmp/cpu"; then
    echo "Unexpected framework or socket access in CPU tests" >&2
    exit 1
fi
"$tmp/check"
exe=$tmp/LocalWindow
"${cc[@]}" -DUR_WINDOW_SHA="\"$hostsha\"" -DUR_SOURCE_SHA="\"$sourcesha\"" \
    -DUR_HAS_DISPLAY_LINK="$link" -framework CoreGraphics -o "$exe"
nm -uj "$exe" > "$tmp/symbols"
otool -L "$exe" > "$tmp/libs"
if grep -Eq '^_(socket|socketpair|connect|bind|listen|accept|getaddrinfo)$|CGEvent|CGWindowList|CGDisplayCreateImage|ScreenCaptureAccess|_ur_' "$tmp/symbols" ||
   grep -Eq '(@rpath|UniVideo|TestWindow|Window\.dylib|ScreenCaptureKit|VideoToolbox)' "$tmp/libs"; then
    echo "Unexpected linkage in offline consumer" >&2
    exit 1
fi
[[ $hostsha == "$(fingerprint "$host")" && $sourcesha == "$(fingerprint "$source")" ]]
codesign --force --sign - --timestamp=none "$exe"
codesign --verify --strict "$exe"
if (( diagnostic )); then
    for file in Window.dylib TestWindow.dylib; do
        [[ ! -L "$out/$file" && ! -d "$out/$file" ]]
    done
    mv -f "$host" "$source" "$out/"
fi
mv -f "$exe" "$out/LocalWindow"
echo "Ready: $out/LocalWindow 4k60|1600p60|1600p120 [1..50] (UR_WINDOW_DISPLAY_LINK supported=$link, diagnostics=$diagnostic)"
