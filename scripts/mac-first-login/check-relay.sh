#!/bin/bash
# In-process Network.framework stand-in and real anonymous socketpairs only.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
mkdir -p work/relay-tests
out=$(mktemp -d work/relay-tests/build.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
flags=(-isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -arch arm64
  -fobjc-arc -mmacosx-version-min=14.4 -Inative/mac/first-login)
xcrun clang++ "${flags[@]}" -c native/mac/first-login/VideoRelay.mm -o "$out/relay.o"
xcrun clang++ "${flags[@]}" native/mac/Channel.mm scripts/mac-first-login/relay-tests.mm \
  -framework Foundation -framework Network -o "$out/check"
"$out/check"
