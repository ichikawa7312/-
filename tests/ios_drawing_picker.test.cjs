// Exercise the exact final-artifact picker block, not a duplicate implementation.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const source=fs.readFileSync(path.join(root,'sentlog/dxf.js'),'utf8');
const start=source.indexOf('// sentrace-ios-drawing-picker-v1:');
const end=source.indexOf('// end sentrace-ios-drawing-picker-v1',start);
assert(start>=0&&end>start);
const block=source.slice(start,end);
const matcher=source.match(/const isDxf=.*?;\n/);
assert(matcher,'Use real DXF detector');
function run(navigator,mobile){
 const alerts=[],inputs={};
 for(const id of ['fileInput','drawingAddInput','photoInput','importBackupInput']){
  inputs[id]={accept:'application/pdf,image/png,image/jpeg,image/webp',files:[],value:'',forwarded:0,
   removeAttribute(name){assert.equal(name,'accept');this.accept='';},
   addEventListener(name,callback,capture){assert.equal(name,'change');assert.equal(capture,true);this.guard=callback;},
   choose(file){this.files=file?[file]:[];this.value=file?.name||'';let stopped=false;this.guard?.({stopImmediatePropagation(){stopped=true;}});if(!stopped&&file)this.forwarded++;return stopped;}
  };
 }
 vm.runInNewContext(matcher[0]+block,{navigator,$:id=>inputs[id],alert:x=>alerts.push(x)});
 const supported=[{name:'図面.dxf',type:''},{name:'CAD.DXF',type:'application/octet-stream'},{name:'CAD',type:'application/x-dxf'},{name:'図面.pdf',type:''},{name:'写真.PNG',type:'application/octet-stream'},{name:'写真.jpg',type:'image/jpeg'},{name:'写真.jpeg',type:''},{name:'写真.webp',type:'image/webp'}];
 for(const id of ['drawingAddInput','fileInput']){
  const input=inputs[id];
  if(mobile){
   assert.equal(input.accept,'');
   for(const file of supported)assert.equal(input.choose(file),false);
   assert.equal(input.forwarded,supported.length);
   for(const file of [{name:'bad.docx',type:''},{name:'bad.dwg',type:'application/octet-stream'},{name:'bad.zip',type:'application/zip'},{name:'bad.exe',type:''}]){
    assert.equal(input.choose(file),true);assert.equal(input.value,'');
   }
   assert.equal(input.choose(null),false);
   assert.equal(input.forwarded,supported.length,'unsupported file cannot reach original handler');
   assert.equal(input.choose(supported[0]),false,'valid retry after rejected selection');
  }else{
   assert.equal(input.accept,'application/pdf,image/png,image/jpeg,image/webp,.dxf,application/dxf');
   assert.equal(input.guard,undefined);
  }
 }
 for(const id of ['photoInput','importBackupInput']){
  assert.equal(inputs[id].accept,'application/pdf,image/png,image/jpeg,image/webp');
  assert.equal(inputs[id].guard,undefined);
 }
 assert.equal(alerts.length,mobile?8:0);
}
run({userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0)',platform:'iPhone',maxTouchPoints:5},true);
run({userAgent:'Mozilla/5.0 (iPad; CPU OS 26_0)',platform:'iPad',maxTouchPoints:5},true);
run({userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X)',platform:'MacIntel',maxTouchPoints:5},true);
run({userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X)',platform:'MacIntel',maxTouchPoints:0},false);
run({userAgent:'Mozilla/5.0 (Windows NT 10.0)',platform:'Win32',maxTouchPoints:0},false);
run({userAgent:'Mozilla/5.0 (Linux; Android 15)',platform:'Linux',maxTouchPoints:5},false);
const index=fs.readFileSync(path.join(root,'sentlog/index.html'),'utf8');
assert.equal((index.match(/dxf\.js\?v=ios-picker-20261218/g)||[]).length,2);
const sw=fs.readFileSync(path.join(root,'sentlog/sw.js'),'utf8');
assert(sw.includes("'dxf.js'"));
console.log('PASS iOS/iPadOS/desktop/Android picker, valid formats, invalid formats, cancelled selection, retry, separate inputs and offline loader');
