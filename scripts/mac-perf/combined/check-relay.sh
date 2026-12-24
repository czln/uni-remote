#!/bin/bash
# Local socketpair tests. No network sockets, desktop or capture frameworks.
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 077
ulimit -c 0
mkdir -p work/relay
out=$(mktemp -d work/relay/test.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
xcrun clang++ -isysroot "$sdk" -std=c++20 -Wall -Wextra -Werror -O2 -mmacosx-version-min=14.0 \
    scripts/mac-perf/combined/RelayTests.cpp -o "$out/check"
nm -uj "$out/check" > "$out/imports"
if grep -Eq '^_(CG.*|AX.*|nw_.*|socket|connect|accept|bind|listen|sendto|recvfrom|getaddrinfo|popen|system|exec.*)$' "$out/imports"; then
    echo 'Unexpected capability in local relay test' >&2
    exit 1
fi
grep -qx '_socketpair' "$out/imports"
"$out/check"
