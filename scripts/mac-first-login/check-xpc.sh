#!/bin/bash
# Anonymous, same-process XPC. No installed or named services are involved.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
[[ $# == 0 && $EUID != 0 ]]
mkdir -p work/first-xpc
out=$(mktemp -d work/first-xpc/build.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -arch arm64 \
    -fobjc-arc -mmacosx-version-min=14.4 -Inative/mac/first-login \
    scripts/mac-first-login/xpc-tests.mm -framework Foundation -o "$out/check"
nm -uj "$out/check" > "$out/imports"
strings "$out/check" > "$out/strings"
if grep -Eq '^_(nw_.*|CG.*|AX.*|connect|accept|bind|listen|socket|bootstrap_.*|popen|system|exec.*)$' "$out/imports" ||
    grep -Eq '^initWith(Mach)?ServiceName:|^local[.]uniremote[.]firstlogin[.]ipc$' "$out/strings"; then
    echo 'Unexpected capability in the anonymous XPC fixture' >&2
    exit 1
fi
"$out/check"
