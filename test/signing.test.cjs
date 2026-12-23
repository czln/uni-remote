'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {developmentIdentity}=require('../scripts/pack-mac.cjs');

test('local development signing selects one Apple Development identity without a fallback',()=>{
  const first='a'.repeat(40);
  const listing='  1) '+first+' "Apple Development: Example (123456)"\n';
  const other='  2) '+'B'.repeat(40)+' "Developer ID Application: Example (123456)"\n';
  assert.equal(developmentIdentity(listing+other+' 2 valid identities found'),first.toUpperCase());
  assert.equal(developmentIdentity(listing+listing),first.toUpperCase());
  for (const lines of ['',other,listing.replace(first,'abc'),listing+listing.replace(first,'1'.repeat(40))]) {
    assert.throws(()=>developmentIdentity(lines), /Apple Development/);
  }
});
