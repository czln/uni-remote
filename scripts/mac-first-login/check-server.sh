#!/bin/bash
# Compile only the loopback broker and a mock surface. No real enrollment,
# desktop process, capture, GUI agent, launchd, keychain or event injection.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
mkdir -p work/first-server
out=$(mktemp -d work/first-server/build.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
module=native/mac/first-login
cc=(xcrun clang++ -isysroot "$sdk" -std=c++20 -Wall -Wextra -Werror -O2 -arch arm64
    -mmacosx-version-min=14.4 -fobjc-arc -I"$module" -DUR_FIRST_LOOPBACK=1)
swift=(xcrun swiftc -sdk "$sdk" -target arm64-apple-macosx14.4
       -module-cache-path work/first-server/module-cache -O -warnings-as-errors)
"${swift[@]}" -parse-as-library -module-name URFirstTLS -emit-object "$module/TLSKey.swift" -o "$out/TLSKey.o"
for src in "$module"/{TLS,Wire,VideoRelay,Server}.mm native/mac/Channel.mm scripts/mac-first-login/server-tests.mm; do
    "${cc[@]}" -c "$src" -o "$out/$(basename "$src" .mm).o"
done
"${swift[@]}" "$out"/*.o -lc++ -framework Foundation -framework Network -framework Security -o "$out/check-server"
codesign --verify --strict "$out/check-server"
if nm -uj "$out/check-server" | grep -E '_getifaddrs|_SCDynamicStoreCopyConsoleUser|_CGEvent|_CGDisplay|SCShareableContent|SCStream|NSXPCConnection'; then
    echo "Unexpected system interface in the loopback test" >&2
    exit 1
fi
node scripts/mac-first-login/test-server.cjs "$out/check-server"
