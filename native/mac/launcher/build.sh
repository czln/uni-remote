#!/bin/bash
# Compile the restricted login window code into Uni Remote's main executable.
# Desktop video stays in UniVideo.dylib. The two Objective-C classes must have
# distinct runtime names even though they share the implementation source.
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 077
[[ $# == 1 && $EUID != 0 && $(uname -m) == arm64 ]] || exit 64
agent="$1"
dir=$(mktemp -d "$PWD/work/build-launcher.XXXXXX")
trap '/bin/rm -rf "$dir"' EXIT
module=native/mac/first-login
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
cc=(xcrun clang++ -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter -Wno-deprecated-declarations
    -isysroot "$sdk" -arch arm64 -mmacosx-version-min=14.0 -fobjc-arc -fvisibility=hidden -Inative/mac -I"$module")
agent_cc=("${cc[@]}" -DUR_SYSTEM_LOGIN_ONLY -DUR_WINDOW_PREVIEW=1 -DURHost=URPreLoginHost)
objects="$dir/agent-objects"
mkdir "$objects"
for source in "$module"/{PeerCode,Agent,Wire}.mm native/mac/preview/MacWindow.mm \
    native/mac/{Host,Encoder,Channel,Metrics,Console}.mm; do
    "${agent_cc[@]}" -c "$source" -o "$objects/$(basename "$source" .mm).o"
done
# Keep session posting out of every other module, especially keyboard
# delivery. The click adapter cannot create keys, warp a cursor or use AX
# actions. Its only event constructors are for the two left-button edges.
nm -uj "$objects"/*.o > "$dir/core-imports"
"${agent_cc[@]}" -c "$module/SessionClick.mm" -o "$objects/SessionClick.o"
nm -uj "$objects/SessionClick.o" > "$dir/click-imports"
if grep -qx _CGEventPost "$dir/core-imports" ||
   grep -Eq '^_(CGEventCreate(KeyboardEvent|ScrollWheelEvent.*)?|CGEventPostTo.*|CGEventSetType|CGWarp.*|AXUIElement(PerformAction|SetAttributeValue|PostKeyboardEvent))$' "$dir/click-imports" ||
   grep -Eq 'kCGHIDEventTap|kCGAnnotatedSessionEventTap' "$module/SessionClick.mm"; then
    echo 'Unexpected login event delivery path' >&2
    exit 1
fi
grep -qx _CGEventPost "$dir/click-imports"
grep -qx _AXUIElementCopyElementAtPosition "$dir/click-imports"
"${agent_cc[@]}" "$objects"/*.o native/mac/launcher/Main.cc '-DUR_APP_ID="local.uniremote.desktop"' \
    -Wl,-no_exported_symbols -framework Foundation -framework AppKit -framework ApplicationServices -framework Security \
    -framework CoreGraphics -framework ScreenCaptureKit -framework CoreMedia -framework CoreVideo \
    -framework VideoToolbox -framework IOKit -o "$agent"

nm -uj "$agent" > "$dir/agent-symbols"
if grep -Eq '^_(connect|listen|accept|bind|socket|nw_.*|CGRequest.*|AXIsProcessTrustedWithOptions|CGEventTapCreate.*|CGWarp.*|AXUIElement(PerformAction|SetAttributeValue|PostKeyboardEvent)|CGConfigure.*|CGDisplaySetDisplayMode|exec.*|system|popen|Electron.*)$' "$dir/agent-symbols" ||
   otool -L "$agent" | grep -E 'Electron Framework|UniVideo|@rpath/|@loader_path/|@executable_path/'; then
    echo 'Unexpected dependency in login code' >&2
    exit 1
fi
# The only power APIs are a user-approved wake and release of that assertion.
if grep -E '^_IOPM' "$dir/agent-symbols" | grep -Ev '^_IOPMAssertion(DeclareUserActivity|Release)$'; then
    echo 'Unexpected power management import' >&2
    exit 1
fi
grep -q '^_CGEventPostToPid$' "$dir/agent-symbols"
nm -m "$agent" > "$dir/classes"
grep -Fq '_OBJC_CLASS_$_URPreLoginHost' "$dir/classes"
if grep -Fq '_OBJC_CLASS_$_URHost' "$dir/classes" ||
   strings "$agent" | grep -F 'initWithDisplay:excludingWindows:'; then
    echo 'Unexpected desktop capture in privileged entry' >&2
    exit 1
fi
chmod 0755 "$agent"
