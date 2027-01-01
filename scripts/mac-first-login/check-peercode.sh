#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
if [[ $# -ne 0 || $EUID -eq 0 ]]; then exit 64; fi
mkdir -p work/peer-check
[[ ! -L work/peer-check ]]
tmp=$(mktemp -d "$PWD/work/peer-check/test.XXXXXX")
trap '/bin/rm -rf "$tmp"' EXIT
sdk=$(xcrun --sdk macosx --show-sdk-path)
if [[ -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ]]; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.4 -arch arm64 \
    -std=c++20 -fobjc-arc -O2 -Wall -Wextra -Werror -fvisibility=hidden \
    scripts/mac-first-login/peercode-tests.mm -framework Foundation \
    -framework Security -o "$tmp/check"
/usr/bin/codesign --force --sign - --options runtime --timestamp=none \
    --identifier local.uniremote.firstlogin.broker "$tmp/check"
/usr/bin/codesign --verify --strict "$tmp/check"
# A temporary resource seal with two inert, distinct package stand-ins.
app="$tmp/Fixture.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/FirstLogin"
cp "$tmp/check" "$app/Contents/MacOS/check"
printf '%s' 'enable' > "$app/Contents/Resources/FirstLogin/Enable.pkg"
printf '%s' 'remove' > "$app/Contents/Resources/FirstLogin/Remove.pkg"
cat > "$app/Contents/Info.plist" <<'PLIST'
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.uniremote.fixture</string>
<key>CFBundleExecutable</key><string>check</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
/usr/bin/codesign --force --sign - --options runtime --timestamp=none "$app"
(cd "$tmp" && ./check)
