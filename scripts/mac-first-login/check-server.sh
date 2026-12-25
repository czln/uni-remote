#!/bin/bash
# Compile only the loopback broker and a mock surface. No real enrollment,
# desktop process, capture, GUI agent, launchd, keychain or event injection.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
anonymous=0
if [[ ${1:-} == --anonymous-xpc ]]; then anonymous=1;shift; fi
if [[ $# -gt 1 || ( $# -eq 1 && $1 != --compile-only ) ]]; then
    echo "Usage: bash scripts/mac-first-login/check-server.sh [--anonymous-xpc] [--compile-only]" >&2
    exit 64
fi
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
mkdir -p work/first-server
out=$(mktemp -d work/first-server/build.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
module=native/mac/first-login
cc=(xcrun clang++ -isysroot "$sdk" -std=c++20 -Wall -Wextra -Werror -O2 -arch arm64
    -mmacosx-version-min=14.4 -fobjc-arc -I"$module" -DUR_FIRST_LOOPBACK=1 -DUR_TEST_ANONYMOUS_XPC="$anonymous")
swift=(xcrun swiftc -sdk "$sdk" -target arm64-apple-macosx14.4
       -module-cache-path work/first-server/module-cache -O -warnings-as-errors)
"${swift[@]}" -parse-as-library -module-name URFirstTLS -emit-object "$module/TLSKey.swift" -o "$out/TLSKey.o"
sources=("$module"/{TLS,Wire,VideoRelay,Server}.mm native/mac/Channel.mm scripts/mac-first-login/server-tests.mm)
frameworks=(-framework Foundation -framework Network -framework Security)
if [[ $anonymous -eq 1 ]]; then
    cc+=(-Inative/mac)
    sources+=(native/mac/{Encoder,Decoder,Metrics}.mm scripts/mac-login-proof/CodecProof.mm)
    frameworks+=(-framework VideoToolbox -framework CoreMedia -framework CoreVideo)
fi
for src in "${sources[@]}"; do
    flags=("${cc[@]}")
    if [[ "$src" == native/mac/Decoder.mm ]]; then flags+=(-Wno-unused-parameter); fi
    "${flags[@]}" -c "$src" -o "$out/$(basename "$src" .mm).o"
done
"${swift[@]}" "$out"/*.o -lc++ "${frameworks[@]}" -o "$out/check-server"
codesign --verify --strict "$out/check-server"
nm -uj "$out/check-server" > "$out/imports"
strings "$out/check-server" > "$out/strings"
if grep -Eq '_getifaddrs|_SCDynamicStoreCopyConsoleUser|_CGEvent|_CGDisplay|_CGWindow|_AXIsProcessTrusted|SCShareableContent|SCStream|_bootstrap_' "$out/imports" ||
    grep -Eq '^initWith(Mach)?ServiceName:|^local[.]uniremote[.]firstlogin[.]ipc$' "$out/strings"; then
    echo "Unexpected system interface in the loopback test" >&2
    exit 1
fi
if [[ $anonymous -eq 1 ]]; then
    grep -q 'NSXPCConnection' "$out/imports"
    grep -q '_VTCompressionSessionEncodeFrameWithOutputHandler' "$out/imports"
    grep -q '_VTDecompressionSessionDecodeFrameWithOutputHandler' "$out/imports"
    grep -q 'NSXPCListener' "$out/imports"
    grep -q '^anonymousListener$' "$out/strings"
    echo 'Loopback server with an anonymous in-process XPC fixture'
elif grep -Eq 'NSXPCConnection|NSXPCListener' "$out/imports"; then
    echo 'Unexpected XPC dependency in the direct loopback test' >&2
    exit 1
fi
if [[ ${1:-} == --compile-only ]]; then
    echo 'Compile and dependency checks passed. No fixture started.'
    exit 0
fi
if [[ $anonymous -eq 1 ]]; then
    node scripts/mac-first-login/test-server.cjs "$out/check-server" --anonymous-xpc
else
    node scripts/mac-first-login/test-server.cjs "$out/check-server"
fi
