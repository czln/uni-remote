#!/bin/bash
# Builds only. Neither the broker nor the graphical agent is ever executed.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --sign-development ) || $EUID -eq 0 ]]; then
    echo 'Usage as an ordinary user: bash scripts/mac-first-login/build.sh [--sign-development]' >&2
    exit 64
fi
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || exit 69
out=work/first-login
mkdir -p "$out"
[[ ! -L "$out" ]]
dir=$(mktemp -d "$out/build.XXXXXX")
trap '/bin/rm -rf "$dir"' EXIT
module=native/mac/first-login
app=UniLoginAgent.app
broker=UniLoginBroker
agent="$dir/$app/Contents/MacOS/UniLoginAgent"
mkdir -p "$dir/$app/Contents/MacOS"
install -m0644 scripts/mac-first-login/agent-info.plist "$dir/$app/Contents/Info.plist"
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
cc=(xcrun clang++ -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter -Wno-deprecated-declarations
    -isysroot "$sdk" -arch arm64 -mmacosx-version-min=14.4 -fobjc-arc -fvisibility=hidden -Inative/mac -I"$module")
swift=(xcrun swiftc -sdk "$sdk" -target arm64-apple-macosx14.4 -O -warnings-as-errors -module-cache-path "$out/SwiftCache")
agent_cc=("${cc[@]}" -DUR_SYSTEM_LOGIN_ONLY -DUR_WINDOW_PREVIEW=1)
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
"${agent_cc[@]}" "$objects"/*.o \
    -framework Foundation -framework AppKit -framework ApplicationServices -framework Security \
    -framework CoreGraphics -framework ScreenCaptureKit -framework CoreMedia -framework CoreVideo \
    -framework VideoToolbox -framework IOKit -o "$agent"
for name in PeerCode Broker Server Beacon Enrollment VideoRelay TLS Wire; do
    "${cc[@]}" -c "$module/$name.mm" -o "$dir/$name.o"
done
"${cc[@]}" -c native/mac/Channel.mm -o "$dir/Channel.o"
"${swift[@]}" -parse-as-library -module-name URFirstTLS -emit-object "$module/TLSKey.swift" -o "$dir/TLSKey.o"
"${swift[@]}" "$dir"/*.o -lc++ -framework Foundation -framework Network -framework Security \
    -framework SystemConfiguration -o "$dir/$broker"
# Build guards cover the complete, direct imports of each executable.
nm -uj "$agent" > "$dir/agent-symbols"
nm -uj "$dir/$broker" > "$dir/broker-symbols"
if grep -Eq '^_(connect|listen|accept|bind|socket|nw_.*|CGEventTapCreate.*|CGWarp.*|AXUIElement(PerformAction|SetAttributeValue|PostKeyboardEvent)|CGConfigure.*|CGDisplaySetDisplayMode|exec.*|system|popen)$' "$dir/agent-symbols" ||
   grep -Eq '^_(CGEvent.*|CGWindow.*|CGDisplay.*|AX.*|exec.*|system|popen|OBJC_CLASS_\$_(SCStream|NSApplication))$' "$dir/broker-symbols"; then
    echo 'Unexpected cross-process capability' >&2
    exit 1
fi
# The only power APIs are a user-approved wake and release of that assertion.
if grep -E '^_IOPM' "$dir/agent-symbols" | grep -Ev '^_IOPMAssertion(DeclareUserActivity|Release)$'; then
    echo 'Unexpected power management import' >&2
    exit 1
fi
grep -q '^_CGEventPostToPid$' "$dir/agent-symbols"
grep -q '^_nw_listener_create$' "$dir/broker-symbols"
if strings "$agent" | grep -F 'initWithDisplay:excludingWindows:'; then
    echo 'The pre-login agent must never contain a whole-desktop filter' >&2
    exit 1
fi
if strings "$dir/$broker" | grep -E '^PORT %'; then
    echo 'Unexpected test endpoint in release build' >&2
    exit 1
fi
id=local.uniremote.firstlogin
cert=-
if [[ $# -eq 1 ]]; then
    cert=$(node -e '
      const {execFileSync}=require("node:child_process");
      const {developmentIdentity}=require("./scripts/pack-mac.cjs");
      process.stdout.write(developmentIdentity(execFileSync("/usr/bin/security",
          ["find-identity","-v","-p","codesigning"],{encoding:"utf8"})));
    ')
    [[ "$cert" =~ ^[A-F0-9]{40}$ ]]
fi
chmod 0755 "$agent" "$dir/$broker"
codesign --force --options runtime --identifier "$id.agent" --timestamp=none --sign "$cert" "$dir/$app"
codesign --force --options runtime --identifier "$id.broker" --timestamp=none --sign "$cert" "$dir/$broker"
for item in "$app" "$broker"; do
    codesign --verify --strict --deep "$dir/$item"
    if [[ "$cert" != "-" ]]; then codesign --verify --strict '-R=anchor apple generic' "$dir/$item"; fi
    [[ ! -L "$out/$item" ]]
    if [[ -e "$out/$item" ]]; then mv "$out/$item" "$dir/old-$item"; fi
    mv "$dir/$item" "$out/$item"
done
echo '首次登录组件已编译，职责隔离和签名结构检查通过。未安装、未启动。'
