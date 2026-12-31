#!/bin/bash
# Inspect only this build's expanded package, never the live services.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
[[ $# -eq 0 && $EUID -ne 0 ]] || exit 64
base="$PWD/work/first-login/unified"
out=$(mktemp -d "$base/inspect.XXXXXX")
trap '/bin/rm -rf "$out"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.4 -arch arm64 -std=c++20 \
    -fobjc-arc -O2 -Wall -Wextra -Werror -fvisibility=hidden \
    scripts/mac-first-login/signed-pair-tests.mm -framework Foundation -framework Security -o "$out/check"
(cd "$base" && /usr/bin/shasum -a 256 -c Uni-Remote-First-Login.pkg.sha256)
/usr/sbin/pkgutil --expand-full "$base/Uni-Remote-First-Login.pkg" "$out/expanded"
"$out/check" "$out/expanded"
