#!/bin/bash
# Local correctness checks only. No applications, sockets, mouse or display.
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 077
mkdir -p work
build=$(mktemp -d "$PWD/work/flash-check.XXXXXXXX")
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
options=(-isysroot "$sdk" -mmacosx-version-min=14.0 -std=c++20 -O3 -Wall -Wextra -Werror -I native/mac)
for unit in canvas-base freshness; do
    xcrun clang++ "${options[@]}" "scripts/mac-perf/flash/$unit-test.cpp" -o "$build/$unit"
    "$build/$unit"
done
for unit in Stats Tiles; do
    testFile=$(printf '%s' "$unit" | tr '[:upper:]' '[:lower:]')
    xcrun clang++ "${options[@]}" -fobjc-arc "native/mac/flash/$unit.mm" \
        "scripts/mac-perf/flash/$testFile-test.mm" -framework Foundation -framework CoreVideo -lz -o "$build/$unit"
    "$build/$unit"
done
node --test --test-reporter=dot test/flash-*.test.cjs test/native-cursor.test.cjs test/virtual-display.test.cjs
python3 -B scripts/mac-perf/flash/analyze_test.py
python3 -B scripts/mac-perf/flash/dashboard_test.py
python3 -IB scripts/mac-perf/flash/lan-summary.py --check
host=docs/mac-flash-4k-029-host.jsonl
viewer=docs/mac-flash-4k-029-viewer.jsonl
python3 -B scripts/mac-perf/flash/analyze.py "$host" "$viewer" --profile full --csv -o "$build/checked.csv"
python3 -B scripts/mac-perf/flash/dashboard.py "$host" "$viewer" --profile full -o "$build/checked.html"
cmp docs/mac-flash-4k-029.csv "$build/checked.csv"
cmp docs/mac-flash-4k-029.html "$build/checked.html"
node scripts/mac-perf/flash/dashboard-smoke.cjs "$build/checked.html"
printf '离线校验完成。构建输出位于 %s\n' "$build"
