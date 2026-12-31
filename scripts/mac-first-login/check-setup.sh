#!/bin/bash
# Use a temporary profile only. --signed reads the actual ZIP but does not install it.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
[[ $EUID -ge 501 && ($# == 0 || ($# == 1 && "$1" == --signed)) ]] || exit 64
mkdir -p work/first-login/unified
dir=$(mktemp -d "$PWD/work/first-login/unified/setup.XXXXXX")
trap '/bin/rm -rf "$dir"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
input=fixture
pin=3131313131313131313131313131313131313131
args=()
if [[ $# == 1 ]]; then
    input=$(node -p 'require("./scripts/build-identity.cjs").buildIdentity(process.cwd())')
    version=$(node -p 'require("./package.json").version')
    zip=Uni-Remote-$version-macOS-arm64.zip
    (cd dist && grep -F "  $zip" SHA256-macOS.txt | shasum -a 256 -c -)
    ditto -x -k "dist/$zip" "$dir/release"
    app="$dir/release/Uni Remote.app"
    codesign --verify --deep --strict '-R=anchor apple generic and identifier "local.uniremote.desktop"' "$app"
    team=$(codesign -dv --verbose=4 "$app" 2>&1 | awk -F= '$1=="TeamIdentifier" {print $2}')
    [[ "$team" =~ ^[A-Z0-9]{10}$ ]]
    for action in Enable Remove; do
        pkg="$app/Contents/Resources/FirstLogin/$action.pkg"
        /usr/sbin/pkgutil --expand-full "$pkg" "$dir/$action"
        staged="$dir/$action/Action.pkg"
        grep -Fq 'auth="root"' "$staged/PackageInfo"
        grep -Fq 'install-location="/"' "$staged/PackageInfo"
        grep -Fq 'enable_currentUserHome="false"' "$dir/$action/Distribution"
        scripts="$staged/Scripts"
        codesign --verify --strict -R="anchor apple generic and identifier \"local.uniremote.firstlogin.setup\" and certificate leaf[subject.OU] = \"$team\"" "$scripts/UniLoginSetup"
        /bin/sh -n "$scripts/postinstall"
        [[ -x "$scripts/postinstall" && -x "$scripts/UniLoginSetup" ]]
        if [[ "$action" == Enable ]]; then
            [[ -x "$scripts/UniLoginBroker" ]]
            cmp -s "$scripts/UniLoginBroker" work/first-login/unified/UniLoginBroker
            pin=$(codesign -dv --verbose=4 "$scripts/UniLoginBroker" 2>&1 | awk -F= '$1=="CDHash"{print $2}')
            [[ "$pin" =~ ^[0-9a-f]{40}$ ]]
            grep -Fq './UniLoginSetup enable' "$scripts/postinstall"
        else
            [[ ! -e "$scripts/UniLoginBroker" ]]
            grep -Fq './UniLoginSetup remove' "$scripts/postinstall"
        fi
    done
    cmp -s "$dir/Enable/Action.pkg/Scripts/UniLoginSetup" "$dir/Remove/Action.pkg/Scripts/UniLoginSetup"
    args=("$app" "$dir/Enable/Action.pkg/Scripts/UniLoginBroker" "$team")
fi
xcrun clang++ -std=c++20 -Wall -Wextra -Werror -Wno-unused-function -fobjc-arc -arch arm64 \
    -mmacosx-version-min=14.4 -isysroot "$sdk" -O2 -Wl,-dead_strip "-DUR_BUILD_INPUT=\"$input\"" \
    "-DUR_BROKER_PIN=\"$pin\"" scripts/mac-first-login/setup-tests.mm -framework Foundation -framework Security -o "$dir/check"
(cd "$dir" && ./check ${args[@]+"${args[@]}"})
