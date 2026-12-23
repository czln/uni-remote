#!/bin/bash
# Compile production code separately. Run only the network-free test double.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
mkdir -p work/first-beacon
out=$(mktemp -d work/first-beacon/check.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
cc=(xcrun clang++ -isysroot "$sdk" -arch arm64 -mmacosx-version-min=14.4
    -O2 -std=c++20 -fobjc-arc -Wall -Wextra -Werror -Inative/mac/first-login)
"${cc[@]}" -c native/mac/first-login/Beacon.mm -o "$out/Beacon.o"
"${cc[@]}" scripts/mac-first-login/beacon-tests.mm -framework Foundation -o "$out/mock"
nm -uj "$out/mock" > "$out/imports"
if grep -E '^_(socket|bind|listen|accept|connect|setsockopt|getsockopt|send|recv|close|if_|getifaddrs|freeifaddrs|getuid|geteuid|getgid|getegid|nw_)' "$out/imports"; then
    echo 'Unexpected system access in the in-memory beacon test' >&2
    exit 1
fi
"$out/mock" | node scripts/mac-first-login/test-beacon.cjs
