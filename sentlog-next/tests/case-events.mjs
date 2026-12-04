import { readFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';
import { apiUrl, publicKey } from '../dist/config.js';
const [actor] = JSON.parse(await readFile(process.argv[2],'utf8'));
async function session() {
  const client = createClient(apiUrl,publicKey,{auth:{autoRefreshToken:false,persistSession:false}});
  const {error}=await client.auth.signInWithPassword({email:actor.email,password:actor.password});
  if (error) throw error;
  return client;
}
const [sender,receiver]=await Promise.all([session(),session()]);
const id=crypto.randomUUID();
const channel=receiver.channel('events-' + id);
let seen;
const signal=new Promise(resolve=>{seen=resolve;});
const timeout=setTimeout(()=>{console.error('No realtime delivery in this execution environment');process.exit(1);},30000);
try {
  await new Promise((resolve,reject)=>{
    channel.on('postgres_changes',{event:'INSERT',schema:'public',table:'ark_projects',filter:'owner_id=eq.'+actor.id},
      payload=>{if (payload.new.id===id) seen();}).subscribe(status=>{
      if(status==='SUBSCRIBED') resolve();
      else if(status==='CHANNEL_ERROR'||status==='TIMED_OUT') reject(new Error(status));
    });
  });
  const {error}=await sender.from('ark_projects').insert({owner_id:actor.id,id,name:'自動受信試験',created_ms:Date.now()});
  if(error) throw error;
  await signal;
  console.log('PASS live project change delivered to the other session');
} finally {clearTimeout(timeout); await receiver.removeChannel(channel); receiver.realtime.disconnect();}
