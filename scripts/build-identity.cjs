'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');

// A digest of production inputs, independent of the checkout location,
// timestamps and Git staging. It complements the final signature/CDHash.
// Do not traverse user data, test reports, credentials or installed packages.
function buildIdentity(root) {
  const hash=createHash('sha256').update('uni-remote/mac-inputs/v1\0');
  function visit(relative) {
    const filename=path.join(root,relative);
    const info=fs.lstatSync(filename);
    if (info.isDirectory()) {
      for (const part of fs.readdirSync(filename).sort()) {
        if (part.startsWith('.') || part==='node_modules' || part.endsWith('.log')) continue;
        visit(relative+'/'+part);
      }
    } else if (info.isFile()) {
      const contents=fs.readFileSync(filename);
      hash.update(relative).update('\0').update(String(contents.length)).update('\0').update(contents);
    } else {
      throw Error('构建输入必须是普通文件或目录。');
    }
  }
  for (const entry of ['package.json','package-lock.json','scripts/build-identity.cjs',
    'scripts/package.cjs','scripts/pack-mac.cjs','scripts/mac-first-login/build.sh','src','native/mac']) visit(entry);
  let hasCommon=false;
  try {
    fs.lstatSync(path.join(root,'native/common'));
    hasCommon=true;
  } catch (err) {
    if (err.code!=='ENOENT') throw err;
  }
  if (hasCommon) visit('native/common');
  return hash.digest('hex');
}

module.exports={buildIdentity};
