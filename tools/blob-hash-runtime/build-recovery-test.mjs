/* CI-only browser bundle; never published to the app. */
import { build } from 'esbuild';
import { dirname,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const here=dirname(fileURLToPath(import.meta.url));
if(!process.argv[2])throw Error('Disposable output required');
const outfile=resolve(process.argv[2]);
if(outfile.startsWith(resolve(here,'../..')+'/'))throw Error('Output must be outside repository');
await build({absWorkingDir:here,stdin:{resolveDir:here,loader:'js',contents:
  "export const disk=require('../iphone-scope-recovery-disk.cjs');\n"+
  "export const retry=require('../iphone-scope-recovery-retry.cjs');\n"+
  "export const C=require('../../sentlog/record-collaboration.js');\n"+
  "export const D=require('../../sentlog/delta-sync-core.js');\n"+
  "Object.assign(globalThis,{SentlogRecordCollaboration:C,SentlogDeltaSyncCore:D,\n"+
  "SentlogDeltaIndexedDB:require('../../sentlog/delta-sync-indexeddb.js'),\n"+
  "SentlogDeltaTransport:require('../../sentlog/delta-sync-transport.js'),\n"+
  "SentlogDeltaAppBridge:require('../../sentlog/delta-sync-app-bridge.js'),\n"+
  "SentlogDeltaAssets:require('../../sentlog/delta-sync-assets.js'),\n"+
  "SentlogDeltaAssetTransport:require('../../sentlog/delta-sync-asset-transport.js'),\n"+
  "SentlogDeltaAssetRuntime:require('../../sentlog/delta-sync-asset-runtime.js')});\n"+
  "export const app=require('../../sentlog/delta-sync-app-runtime.js');\n"+
  "export {createHash} from 'node:crypto';"},
  outfile,bundle:true,platform:'browser',format:'iife',globalName:'RecoveryTest',target:'es2020',
  define:{Buffer:'__recoveryBytes'},
  banner:{js:"const __recoveryBytes=Object.freeze({byteLength:s=>new TextEncoder().encode(s).length,from:b=>{if(!(b instanceof ArrayBuffer))throw Error('Expected ArrayBuffer');return new Uint8Array(b);}});"},
  plugins:[{name:'recovery-test-crypto',setup(b){
    b.onResolve({filter:/^node:crypto$/},()=>({path:'sha256',namespace:'recovery-test'}));
    b.onLoad({filter:/.*/,namespace:'recovery-test'},()=>({loader:'js',resolveDir:here,contents:
      "import {sha256} from '@noble/hashes/sha2.js';\n"+
      "export function createHash(name){if(name!=='sha256')throw Error('Unsupported digest');const h=sha256.create();return {update(v){h.update(typeof v==='string'?new TextEncoder().encode(v):v);return this;},digest(encoding){if(encoding!=='hex')throw Error('Unsupported encoding');return Array.from(h.digest(),b=>b.toString(16).padStart(2,'0')).join('');}};}"}));
  }}]});
