const {execFileSync}=require('node:child_process');
const {readdirSync}=require('node:fs');
const path=require('node:path');
for(const folder of ['src','scripts','test']){
  for(const file of readdirSync(folder,{recursive:true}).filter(f=>/\.[cm]js$/.test(f))){
    execFileSync(process.execPath,['--check',path.join(folder,file)],{stdio:'inherit'});
  }
}
execFileSync('openspec',['validate','add-lan-remote-desktop','--strict'],{stdio:'inherit'});
