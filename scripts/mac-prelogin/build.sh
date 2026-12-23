#!/bin/bash
# Produces a local, reviewable package only. No installation or service changes.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --sign-development ) || $EUID -eq 0 ]]; then
    echo 'Usage as an ordinary user: bash scripts/mac-prelogin/build.sh [--sign-development]' >&2
    exit 64
fi
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || exit 69
out="$PWD/work/readiness"
label=local.uniremote.readiness
pkg=Uni-Remote-LoginWindow-Readiness.pkg
mkdir -p "$out"
[[ ! -L "$out" && ! -L "$out/$pkg" && ! -L "$out/$pkg.sha256" ]]
temp=$(mktemp -d "$out/build.XXXXXX")
trap '/bin/rm -rf "$temp"' EXIT
root="$temp/root"
tools="$root/PrivilegedHelperTools"
binary="$tools/$label/SessionReadiness"
mkdir -p "$tools/$label" "$root/LaunchAgents"
chmod 0755 "$root" "$tools/$label" "$root/LaunchAgents"
chmod 1755 "$tools"
install -m 0644 "scripts/mac-prelogin/$label.plist" "$root/LaunchAgents/$label.plist"
plutil -lint "$root/LaunchAgents/$label.plist"

sdk=$(xcrun --sdk macosx --show-sdk-path)
if [[ -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ]]; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
compile() {
    xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.0 -arch arm64 -std=c++20 \
        -fobjc-arc -O2 -Wall -Wextra -Werror -framework ApplicationServices \
        -framework CoreFoundation -framework CoreGraphics "$1" -o "$2"
}
compile native/mac/tools/SessionReadiness.mm "$binary"
chmod 0755 "$binary"
compile scripts/mac-prelogin/probe-tests.mm "$temp/probe-tests"
(cd "$temp" && ./probe-tests)
node --test test/login-readiness.test.cjs

identity=-
if [[ $# -eq 1 ]]; then
    identity=$(node -e '
      const {execFileSync}=require("node:child_process");
      const {developmentIdentity}=require("./scripts/pack-mac.cjs");
      process.stdout.write(developmentIdentity(execFileSync("/usr/bin/security",
          ["find-identity","-v","-p","codesigning"],{encoding:"utf8"})));
    ')
    [[ "$identity" =~ ^[A-F0-9]{40}$ ]]
fi
/usr/bin/codesign --force --identifier "$label" --options runtime --timestamp=none --sign "$identity" "$binary"
/usr/bin/pkgbuild --root "$root" --identifier "$label" --version 1.0 --install-location /Library \
    --ownership recommended "$temp/$pkg"
/usr/sbin/pkgutil --expand-full "$temp/$pkg" "$temp/expanded"
python3 -B scripts/mac-prelogin/verify.py "$temp/expanded" "$root"
checked="$temp/expanded/Payload/PrivilegedHelperTools/$label/SessionReadiness"
/usr/bin/codesign --verify --strict "$checked"
if [[ $# -eq 1 ]]; then
    /usr/bin/codesign --verify --strict '-R=anchor apple generic and identifier "local.uniremote.readiness"' "$checked"
fi
/usr/bin/lipo "$checked" -verify_arch arm64
(cd "$temp" && /usr/bin/shasum -a 256 "$pkg" > "$pkg.sha256")
mv -f "$temp/$pkg" "$temp/$pkg.sha256" "$out/"
(cd "$out" && /usr/bin/shasum -a 256 -c "$pkg.sha256")
echo "已离线核对 $out/$pkg"
echo '安装包本身未签名，未安装，未启动诊断。'
