#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk="$(xcrun --sdk macosx --show-sdk-path)"; fi
mkdir -p work/win-viewer
xcrun clang++ -isysroot "$sdk" -mmacosx-version-min=14.0 -arch arm64 -std=c++20 \
  -fobjc-arc -O2 -Wall -Wextra -Werror -Inative/mac -Inative/common \
  native/mac/Encoder.mm scripts/win-viewer/GenerateMac.mm -o work/win-viewer/GenerateMac \
  -framework Foundation -framework VideoToolbox -framework CoreMedia -framework CoreVideo
