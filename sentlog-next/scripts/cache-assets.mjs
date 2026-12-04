import {readdir,readFile,writeFile} from 'node:fs/promises';
import {relative,join} from 'node:path';
import {createHash} from 'node:crypto';
import {buildEditorTools, packedScripts} from './editor-tools.mjs';
const root=new URL('../dist/',import.meta.url);
await buildEditorTools(root);
const files=(await readdir(root,{recursive:true,withFileTypes:true})).filter(e=>e.isFile())
  .map(e=>relative(root.pathname,join(e.parentPath,e.name)))
  .filter(name=>!packedScripts.has(name) && !['assets.js','sw.js'].includes(name) && !/license|notice/i.test(name)).sort();
const hash=createHash('sha256');
const workerUrl=new URL('sw.js',root);
const worker=(await readFile(workerUrl,'utf8')).replace(/^\/\/ Build: [0-9a-f]+\n/,'');
hash.update(worker);
for(const file of files) { hash.update(file); hash.update(await readFile(new URL(file,root))); }
const version=hash.digest('hex').slice(0,16);
await writeFile(new URL('assets.js',root),'self.ArkShell = '+JSON.stringify({version,files})+';\n');
await writeFile(workerUrl,'// Build: '+version+'\n'+worker);
