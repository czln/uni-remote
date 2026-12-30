#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
# Compare the physical code table against the ordinary app without loading
# its system bindings. Only checked-in row literals enter this check.
node - <<'NODE'
const fs=require('node:fs');
const assert=require('node:assert/strict');
const source=fs.readFileSync('src/main/input.cjs','utf8');
const pointer=fs.readFileSync('src/renderer/pointer.mjs','utf8');
const allowed=new Set(pointer.match(/const loginKeys=new Set\(`([\s\S]*?)`/)[1].trim().split(/\s+/));
const expected=new Map();
for (const [,names,values] of source.matchAll(/row\('([^']+)',\s*\[([\d,\s]+)\]/g)) {
    const namesByIndex=names.split(' '),numbers=values.split(',').map(Number);
    assert.equal(namesByIndex.length,numbers.length);
    namesByIndex.forEach((name,i)=>{
        if (allowed.has(name)) expected.set(name,numbers[i]);
    });
}
const native=fs.readFileSync('native/mac/first-login/Wire.mm','utf8');
const entries=[...native.matchAll(/\{\s*@"(\w+)"\s*,\s*(\d+)\s*\}/g)].map(([,k,v])=>[k,Number(v)]);
assert.equal(allowed.size,76);
assert.equal(expected.size,allowed.size);
assert.equal(entries.length,expected.size);
assert.equal(new Set(entries.map(pair=>pair[1])).size,expected.size);
assert.deepEqual(new Map(entries),expected);
NODE
mkdir -p work/wire-tests
sdk=$(xcrun --sdk macosx --show-sdk-path)
if [[ -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ]]; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror \
    -fobjc-arc -mmacosx-version-min=14.4 -Inative/mac/first-login \
    native/mac/first-login/Wire.mm scripts/mac-first-login/wire-tests.mm \
    -framework Foundation -framework CoreFoundation -o work/wire-tests/check
work/wire-tests/check
