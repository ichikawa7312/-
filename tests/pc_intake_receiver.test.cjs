'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict');
const {PGlite}=require('@electric-sql/pglite');
(async()=>{
 const db=new PGlite();
 try{
  await db.exec(`create role anon;create role authenticated;create schema auth;
   create schema sentlog_archive_private;grant usage on schema auth,sentlog_archive_private to authenticated;
   create function auth.uid() returns uuid language sql as $$select current_setting('test.uid',true)::uuid$$;
   create table public.sentlog_devices(id uuid primary key,owner_id uuid,device_type text,active boolean);
   create table sentlog_archive_private.removed_device_registrations(device_id uuid primary key);`);
  const uuid=n=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const [owner,other,pc,second,field,foreign]=[1,2,3,4,5,6].map(uuid);
  for(const row of [[pc,owner,'pc'],[second,owner,'pc'],[field,owner,'iphone'],[foreign,other,'pc']])
   await db.query('insert into public.sentlog_devices values($1,$2,$3,true)',row);
  await db.exec(fs.readFileSync('db/pc_intake_v1.sql','utf8'));
  const selectOwner=id=>db.query("select set_config('test.uid',$1,false)",[id]);
  const call=async(action,device=null)=>(await db.query('select public.sentlog_pc_intake_receiver_v1($1,$2) as result',[action,device])).rows[0].result;
  await db.exec('set role authenticated');await selectOwner(owner);
  assert.equal((await call('inspect')).receiver,null);
  await assert.rejects(call('claim',field));await assert.rejects(call('claim',foreign));
  assert.deepEqual(await call('claim',pc),{receiver:pc,active:true});
  assert.deepEqual(await call('claim',pc),{receiver:pc,active:true});
  await assert.rejects(call('claim',second));await assert.rejects(db.query('select * from sentlog_archive_private.pc_intake_receivers'));
  await selectOwner(other);assert.equal((await call('inspect')).receiver,null);
  await db.exec('reset role');await db.query('update public.sentlog_devices set active=false where id=$1',[pc]);
  await db.exec('set role authenticated');await selectOwner(owner);assert.deepEqual(await call('inspect'),{receiver:pc,active:false});
  await db.exec('set role anon');await assert.rejects(call('inspect'));
  console.log('PASS current PC selection, repeat, competing registration, disabled PC, owner isolation and access restrictions');
 }finally{await db.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
