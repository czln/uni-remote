#!/bin/bash
# CPU-only fixtures and two local TLS channels. No account or keychain access.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
mkdir -p work/first-tls
out=$(mktemp -d work/first-tls/build.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
module=native/mac/first-login
cc=(xcrun clang++ -isysroot "$sdk" -std=c++20 -Wall -Wextra -Werror -O2 -arch arm64
    -mmacosx-version-min=14.4 -fobjc-arc -I"$module")
swift=(xcrun swiftc -sdk "$sdk" -target arm64-apple-macosx14.4
       -module-cache-path work/first-tls/module-cache -O -warnings-as-errors)
"${cc[@]}" -c "$module/TLS.mm" -o "$out/TLS.o"
"${swift[@]}" -parse-as-library -module-name URFirstTLS -emit-object "$module/TLSKey.swift" -o "$out/TLSKey.o"
"${cc[@]}" -c scripts/mac-first-login/tls-tests.mm -o "$out/tests.o"
"${swift[@]}" "$out/TLSKey.o" "$out/TLS.o" "$out/tests.o" -lc++ \
    -framework Foundation -framework Network -framework Security -o "$out/check-tls"
node scripts/mac-first-login/test-tls.cjs "$out/check-tls"
