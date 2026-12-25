// Execute only the generated offline report in an inert DOM. No browser.
const fs=require('node:fs'),assert=require('node:assert/strict'),vm=require('node:vm');
const html=fs.readFileSync(process.argv[2],'utf8');
const scripts=Array.from(html.matchAll(/<script(?:[^>]*)>([\s\S]*?)<\/script>/g),m=>m[1]);
assert.equal(scripts.length,2);
const page=fs.readFileSync(require('node:path').join(__dirname,'dashboard.py'),'utf8');
const renderer=page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert(renderer && renderer===scripts[1],'report does not match the bundled renderer');
assert(!html.includes('runTag') && !html.includes('192.168.') && !html.includes('uni-login-review'));
const values=JSON.parse(scripts[0]);
class Element {
  constructor(id){this.id=id;this.dataset={};this.children=[];this.attrs={};}
  append(child){this.children.push(child);}
  replaceChildren(){this.children=[];}
  setAttribute(k,v){this.attrs[k]=v;}
  add(x){this.append(x);}
  remove(){}
}
const ids=new Map(Array.from(html.matchAll(/\bid="([a-zA-Z0-9_-]+)"/g),a=>[a[1],new Element(a[1])]));
const el=id=>{const o=ids.get(id);assert(o,'missing '+id);return o;};
el('measurements').textContent=scripts[0];
const document={getElementById:el,querySelectorAll:s=>{assert.equal(s,'nav');return ['scene','fps','tab','quantile'].map(el);},createElement:tag=>new Element(tag)};
const Option=class{constructor(name,value){this.name=name;this.value=value;}};
const sandbox=vm.createContext({document,Option},{codeGeneration:{strings:false,wasm:false}});
new vm.Script(renderer).runInContext(sandbox,{timeout:3000});
let checks=0;
for (const phase of el('scene').children) {
  phase.onclick();
  for (const rate of el('fps').children) {
    rate.onclick();
    for (const quant of el('quantile').children) {
      quant.onclick();
      for (const tab of el('tab').children) {
        tab.onclick();
        assert(!/(undefined|NaN|Infinity)/.test(el('grid').innerHTML));
        assert.equal((el('grid').innerHTML.match(/<tr>/g)||[]).length,1+Object.keys(values.groups).length*values.rounds);
      }
      for (const option of el('metric').children) {
        el('metric').onchange({target:option});
        assert(!/(undefined|NaN|Infinity)/.test(el('chart').innerHTML+el('hint').textContent));
        assert.equal(el('quality').children.length,Object.keys(values.groups).length*values.rounds);
        assert(el('heading').textContent.includes(rate.textContent));
        ++checks;
      }
    }
  }
}
console.log('offline dashboard:',checks,'chart combinations,',values.rows.length,'matched windows');
