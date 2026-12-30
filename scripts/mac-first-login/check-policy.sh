#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
ulimit -c 0
mkdir -p work/first-policy
out=$(mktemp -d work/first-policy/check.XXXXXX)
trap '/bin/rm -rf "$out"' EXIT
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
xcrun clang++ -std=c++20 -Wall -Wextra -Werror -mmacosx-version-min=14.4 -isysroot "$sdk" -O2 \
  -arch arm64 -fobjc-arc -Inative/mac -Inative/mac/first-login native/mac/first-login/Wire.mm \
  scripts/mac-first-login/policy-tests.mm -framework Foundation -o "$out/check"
if nm -uj "$out/check" | grep -E '_getifaddrs|_SCDynamicStoreCopyConsoleUser|_CGEvent|_CGDisplay|SCShareableContent|SCStream|NSXPCConnection|_socket'; then
    echo 'Unexpected system imports in policy test' >&2
    exit 1
fi
"$out/check"
xcrun clang++ -std=c++20 -Wall -Wextra -Werror -mmacosx-version-min=14.4 -isysroot "$sdk" -O2 \
  -arch arm64 -fobjc-arc -Inative/mac -Inative/mac/first-login -DUR_SYSTEM_LOGIN_ONLY -DUR_WINDOW_PREVIEW=1 \
  scripts/mac-first-login/session-click-tests.mm -framework Foundation -framework CoreGraphics -o "$out/click"
nm -uj "$out/click" > "$out/click-imports"
if grep -Eq '^_(AX.*|CGEventPost.*|CGWarp.*|CGEventTap.*|CGEventCreateKeyboardEvent|CGDisplay.*|CGWindow.*|CGSession.*|NSApplication.*|ur_console.*|socket)$' "$out/click-imports"; then
    echo 'Unexpected live session interface in click fixture' >&2
    exit 1
fi
"$out/click"
