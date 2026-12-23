#!/bin/bash
# Build an isolated measurement tool. This has a distinct macOS consent identity.
set -euo pipefail
cd "$(dirname "$0")/../.."
out=work/native
src=scripts/mac-perf
app="$out/Uni Remote Bench.app"
mkdir -p "$app/Contents/MacOS"
common=(-isysroot "$(xcrun --sdk macosx --show-sdk-path)" -O3 -fobjc-arc
        -mmacosx-version-min=14.0 -Wall -Wextra -Werror -Wno-unused-parameter
        -Wno-deprecated-declarations -framework AppKit -framework VideoToolbox
        -framework CoreVideo -framework CoreMedia -framework CoreGraphics
        -framework Foundation -framework QuartzCore)
xcrun clang "${common[@]}" -framework ScreenCaptureKit \
    "$src/Encoder.m" "$src/PatternView.m" "$src/Source.m" -o "$app/Contents/MacOS/Uni Remote Bench"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.uniremote.bench</string>
<key>CFBundleName</key><string>Uni Remote Bench</string>
<key>CFBundleDisplayName</key><string>Uni Remote Bench</string>
<key>CFBundleExecutable</key><string>Uni Remote Bench</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSPrincipalClass</key><string>NSApplication</string>
<key>NSScreenCaptureUsageDescription</key><string>只采集本程序的测试窗口，测量原生采集和硬件编解码性能。</string>
</dict></plist>
PLIST
plutil -lint "$app/Contents/Info.plist"
codesign --force --sign - --timestamp=none "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent --norsrc --noextattr "$app" "$out/bench.zip"
shasum -a 256 "$out/bench.zip"
if [[ -f "$src/Viewer.m" ]]; then
    viewer=("$src/Viewer.m")
    if [[ -f "$src/MetalView.m" ]]; then viewer+=("$src/MetalView.m"); fi
    xcrun clang "${common[@]}" -framework Metal "${viewer[@]}" -o "$out/viewer"
fi
