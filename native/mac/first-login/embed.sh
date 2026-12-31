#!/bin/bash
# Build the two optional, interactive Installer actions as sealed app resources.
# No installed system services, profiles, launch jobs or permissions are touched.
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 077
[[ $# == 4 && $EUID != 0 && "$2" =~ ^[0-9a-f]{64}$ && "$3" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$4" =~ ^[0-9A-F]{40}$ ]] || exit 64
dest="$1/Contents/Resources/FirstLogin"
inputs="$2"
version="$3"
cert="$4"
[[ -d "$1/Contents/Resources" && ! -L "$1" && ! -e "$dest" && ! -L "$dest" ]]
mkdir "$dest"
chmod 0755 "$dest"
dir=$(mktemp -d "$PWD/work/build-signin.XXXXXX")
trap '/bin/rm -rf "$dir"' EXIT
bash scripts/mac-first-login/build.sh --sign-development "$cert"
broker="$PWD/work/first-login/unified/UniLoginBroker"
brokerPin=$(codesign -dv --verbose=4 "$broker" 2>&1 | awk -F= '$1=="CDHash" {print $2}')
[[ "$brokerPin" =~ ^[a-f0-9]{40}$ ]]
sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [[ ! -d "$sdk" ]]; then sdk=$(xcrun --sdk macosx --show-sdk-path); fi
xcrun clang++ -std=c++20 -O2 -Wall -Wextra -Werror -fobjc-arc -arch arm64 \
    -mmacosx-version-min=14.4 -isysroot "$sdk" -fvisibility=hidden "-DUR_BUILD_INPUT=\"$inputs\"" \
    "-DUR_BROKER_PIN=\"$brokerPin\"" \
    native/mac/first-login/Setup.mm -framework Foundation -framework Security -o "$dir/UniLoginSetup"
codesign --force --options runtime --timestamp=none --sign "$cert" \
    --identifier local.uniremote.firstlogin.setup "$dir/UniLoginSetup"
codesign --verify --strict '-R=anchor apple generic and identifier "local.uniremote.firstlogin.setup"' "$dir/UniLoginSetup"
nm -uj "$dir/UniLoginSetup" > "$dir/imports"
if grep -Eq '^_(CGEvent.*|CGWindow.*|CGDisplay.*|AX.*|socket|connect|listen|bind|nw_.*|system|popen|OBJC_CLASS_\$_(SCStream|NSApplication|NSXPCListener))$' "$dir/imports"; then
    echo 'Unexpected setup capability' >&2
    exit 1
fi
for action in enable remove; do
    if [[ "$action" == enable ]]; then
        name=Enable
        title='Uni Remote · 开启首次登录'
    else
        name=Remove
        title='Uni Remote · 移除首次登录服务'
    fi
    job="$dir/$action"
    mkdir -p "$job/scripts"
    cp "$dir/UniLoginSetup" "$job/scripts/"
    if [[ "$action" == enable ]]; then cp "$broker" "$job/scripts/"; fi
    cat > "$job/scripts/postinstall" <<'SCRIPT'
#!/bin/sh
set -eu
[ "$3" = / ] || exit 64
cd -P "$(/usr/bin/dirname "$0")"
SCRIPT
    printf 'exec /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin ./UniLoginSetup %s\n' "$action" >> "$job/scripts/postinstall"
    chmod 0755 "$job/scripts" "$job/scripts"/*
    id="local.uniremote.firstlogin.$action"
    pkgbuild --nopayload --scripts "$job/scripts" --identifier "$id" --version "$version" \
        --install-location / "$job/Action.pkg" >/dev/null
    cat > "$job/Distribution.xml" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<installer-gui-script minSpecVersion="2">
<title>$title</title>
<options customize="never" require-scripts="false" hostArchitectures="arm64"/>
<domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
<volume-check><allowed-os-versions><os-version min="14.4"/></allowed-os-versions></volume-check>
<choices-outline><line choice="action"/></choices-outline>
<choice id="action" visible="false"><pkg-ref id="$id"/></choice>
<pkg-ref id="$id" version="$version" onConclusion="none">#Action.pkg</pkg-ref>
</installer-gui-script>
XML
    productbuild --distribution "$job/Distribution.xml" --package-path "$job" "$dest/$name.pkg" >/dev/null
    chmod 0644 "$dest/$name.pkg"
    /usr/sbin/pkgutil --expand-full "$dest/$name.pkg" "$job/check"
    staged="$job/check/Action.pkg"
    grep -q 'auth="root"' "$staged/PackageInfo"
    grep -q 'postinstall.*file="./postinstall"' "$staged/PackageInfo"
    diff -rq "$staged/Scripts" "$job/scripts"
    codesign --verify --strict "$staged/Scripts/UniLoginSetup"
    if [[ "$action" == enable ]]; then codesign --verify --strict "$staged/Scripts/UniLoginBroker"; fi
done
echo '已验证内嵌的启用和移除安装包。未启动安装器。'
