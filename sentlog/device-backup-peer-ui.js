/* Optional, user-paired peer ZIP path. No app/sync imports, cloud, storage writes
 * on the source, automatic discovery, external ICE servers, or fallback to OPFS.
 * Connection descriptions must be exchanged directly with a trusted peer.
 */
(function(root){
'use strict';
if(!root.document)return;
const $=id=>root.document.getElementById(id);
const LABEL='sentlog-device-zip-v1';
function init({available,enableStart}){
 const panel=$('peer-panel'),send=$('peer-send'),receive=$('peer-receive'),apply=$('peer-apply'),reset=$('peer-reset'),
  local=$('peer-local'),remote=$('peer-remote'),status=$('peer-status');
 if(!panel||!root.SentlogBackupPeer||typeof root.RTCPeerConnection!=='function')return null;
 let role=null,phase='idle',pc=null,ch=null,dest=null,receiver=null,sender=null,busy=false,serial=0;
 let received=0,connectionTimer=null;
 const peer=root.SentlogBackupPeer;
 const canReceive=typeof root.showSaveFilePicker==='function';
 panel.hidden=false;
 // Keep pairing material in the page only; no localStorage, URL, or cloud.
 const copy=root.document.createElement('button');
 copy.id='peer-copy';copy.type='button';copy.className='secondary';
 copy.textContent='接続コードをコピー';local.after(copy);
 const paste=root.document.createElement('button');
 paste.id='peer-paste';paste.type='button';paste.className='secondary';
 paste.textContent='受け取った接続コードを貼り付け';remote.after(paste);
 remote.setAttribute('autocapitalize','off');
 remote.setAttribute('autocorrect','off');
 remote.setAttribute('spellcheck','false');
 remote.placeholder='相手から受け取ったコードをここへ貼り付け';
 remote.addEventListener('input',refresh);
 paste.addEventListener('click',async()=>{
  if(paste.disabled)return;
  const ticket=serial;
  try{
   const value=await root.navigator.clipboard.readText();
   if(ticket!==serial||phase!=='await-remote'||!available()||busy)return;
   if(!value.trim()){
    status.textContent='コピーした接続コードがありません。相手側のコードをコピーしてください。';
    return;
   }
   if(value.length>192*1024){
    status.textContent='貼り付ける接続コードが長すぎます。相手側のコードだけをコピーしてください。';
    return;
   }
   remote.value=value;
   status.textContent='接続コードを貼り付けました。「相手の接続情報を適用」を押してください。';
   refresh();
  }catch{
   if(ticket!==serial||phase!=='await-remote')return;
   remote.focus();
   status.textContent='自動貼り付けを利用できません。入力欄を長押しして「ペースト」を選んでください。';
  }
 });
 copy.addEventListener('click',async()=>{
  if(!local.value)return;
  try{await root.navigator.clipboard.writeText(local.value);
   status.textContent='接続コードをコピーしました。信頼する相手の端末に貼り付けてください。';
  }catch{local.focus();local.select();status.textContent='自動コピーできません。選択したコードを全文コピーしてください。';}
 });
 function refresh(){
  const configurable=available()&&!busy;
  send.disabled=!configurable||role!==null;
  receive.disabled=!configurable||role!==null||!canReceive;
  apply.disabled=!configurable||phase!=='await-remote'||!remote.value.trim();
  paste.disabled=!configurable||phase!=='await-remote';
  reset.disabled=!configurable||role===null;
  remote.disabled=!configurable||phase!=='await-remote';
  copy.disabled=!configurable||!local.value;
  if(available())enableStart(role===null||(role==='sender'&&phase==='connected'));
 }
 function clearConnectionTimer(){
  if(connectionTimer!==null){clearTimeout(connectionTimer);connectionTimer=null;}
 }
 function armConnectionTimer(c){
  clearConnectionTimer();
  connectionTimer=setTimeout(()=>{
   if(pc===c&&phase==='connecting')
    stopWith('接続コードは受理されましたが、PCとの直接通信が45秒以内に成立しませんでした。同じネットワークか、PC側の受信画面が開いているか確認してください');
  },45000);
 }
 function release(){
  clearConnectionTimer();
  const s=sender,r=receiver,d=dest,c=pc;
  sender=receiver=dest=pc=ch=null;
  try{s?.abort();}catch{}
  try{if(r)void Promise.resolve(r.abort()).catch(()=>{});else if(d)void d.abort().catch(()=>{});}catch{}
  try{c?.close();}catch{}
 }
 function stopWith(message){
  serial++;phase='failed';busy=false;release();
  local.value=remote.value='';
  status.textContent=message+'。元データは変更していません。PC側に空または未確認のファイルが残る場合があります。';
  refresh();
 }
 function createConnection(){
  const c=new root.RTCPeerConnection({iceServers:[]});
  pc=c;
  const checkConnection=()=>{
   if(pc!==c||phase==='complete'||phase==='failed')return;
   if(c.connectionState==='failed'||c.connectionState==='closed'||
      c.iceConnectionState==='failed'||c.iceConnectionState==='closed'||
      ((phase==='sending'||phase==='receiving'||phase==='connected')&&
       (c.connectionState==='disconnected'||c.iceConnectionState==='disconnected')))
    stopWith('PCとの通信が中断されました。保存済みとは判定しません');
  };
  c.addEventListener('connectionstatechange',checkConnection);
  c.addEventListener('iceconnectionstatechange',checkConnection);
  return c;
 }
 function gather(c){
  if(c.iceGatheringState==='complete')return Promise.resolve();
  return new Promise((resolve,reject)=>{
   const finish=(error)=>{clearTimeout(timer);c.removeEventListener('icegatheringstatechange',listener);error?reject(error):resolve();};
   const listener=()=>{if(c.iceGatheringState==='complete')finish();};
   const timer=setTimeout(()=>finish(Error('接続情報を取得できません')),15000);
   c.addEventListener('icegatheringstatechange',listener);
   listener();
  });
 }
 const PREFIX='SLZIP1:';
 function encodeDescription(data){
  const bytes=new TextEncoder().encode(JSON.stringify(data));
  let ascii='';
  for(const byte of bytes)ascii+=String.fromCharCode(byte);
  const token=root.btoa(ascii).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  // Put the marker on its own line, and wrap the payload. Avoid looking
  // like a custom-scheme URL to Outlook; retain compatibility with old readers.
  return PREFIX+'\n'+(token.match(/.{1,64}/g)||[]).join('\n');
 }
 function description(value,type){
  if(typeof value!=='string'||value.length>192*1024)throw Error('接続情報が大きすぎます');
  let data;
  try{
   const trimmed=value.trim();
   // Mail clients may lowercase the URI scheme. Only the marker is
   // case-insensitive; the base64 payload remains exactly case-sensitive.
   const marker=/^slzip1\s*:/i.exec(trimmed);
   if(marker){
    // Email wrapping must not corrupt an intact code. Strip only
    // whitespace/zero-width separators, never guess altered payload bytes.
    const token=trimmed.slice(marker[0].length).replace(/[\s\u200b\u200c\u200d\ufeff]/g,'');
    if(!token||!/^[A-Za-z0-9_-]+$/.test(token)||token.length%4===1)throw Error('invalid code');
    const ascii=root.atob(token.replace(/-/g,'+').replace(/_/g,'/'));
    const bytes=Uint8Array.from(ascii,c=>c.charCodeAt(0));
    if(bytes.length>128*1024)throw Error('oversize code');
    data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
   }else{
    // Backward-compatible input for the previously published JSON format.
    if(trimmed.length>128*1024)throw Error('oversize JSON');
    data=JSON.parse(trimmed);
   }
  }catch{throw Error('接続コードを読み取れません。相手側の接続コードを全文コピーして貼り付け直してください');}
  if(data?.type!==type)throw Error(type==='answer'?'PC側で生成された応答コードを貼り付けてください。この端末自身のコードでは接続できません':'送信端末側で生成された接続コードを貼り付けてください');
  if(typeof data.sdp!=='string'||!data.sdp.startsWith('v=0')||
    !/^m=application /m.test(data.sdp)||(data.sdp.match(/^m=/gm)||[]).length!==1||
    !/^a=fingerprint:sha-256 /im.test(data.sdp)||
    !/^a=candidate:/m.test(data.sdp)||
    data.sdp.split(/\r?\n/).some(line=>line.startsWith('a=candidate:')&&!/ typ host(?: |$)/.test(line)))
   throw Error('信頼できる相手の直接接続情報を指定してください');
  return {type:data.type,sdp:data.sdp};
 }
 // Explicitly deliver the gathered host ICE candidates to the remote ICE
 // agent rather than relying only on the non-trickle SDP parser. Keep the
 // DTLS fingerprint, ICE credentials and all other SDP parameters unchanged.
 // No STUN/TURN, candidate address rewriting, camera/mic or cloud signaling.
 async function applyRemoteDescription(c,incoming,ticket){
  const lines=incoming.sdp.split(/\r?\n/);
  const candidates=lines.filter(line=>line.startsWith('a=candidate:'));
  const sdp=lines.filter(line=>!line.startsWith('a=candidate:')&&line!=='a=end-of-candidates').join('\r\n');
  await c.setRemoteDescription({type:incoming.type,sdp});
  if(ticket!==serial||pc!==c)return;
  for(const line of candidates){
   await c.addIceCandidate({candidate:line.slice(2),sdpMLineIndex:0});
   if(ticket!==serial||pc!==c)return;
  }
  // The exchanged code is produced only after ICE gathering completes.
  await c.addIceCandidate({candidate:'',sdpMLineIndex:0});
 }
 function watchChannel(c,channel){
  ch=channel;
  if(channel.label!==LABEL||!channel.ordered||channel.maxRetransmits!=null||channel.maxPacketLifeTime!=null)
   throw Error('未対応の接続');
  const opened=()=>{
   if(pc!==c||phase==='failed'||phase==='complete')return;
   clearConnectionTimer();
   phase='connected';remote.value='';
   status.textContent=role==='sender'?'PCとの接続ができました。上のZIP作成ボタンを1回押してください。':'送信端末からのZIPを待っています。';
   refresh();
  };
  channel.addEventListener('open',opened);
  channel.addEventListener('close',()=>{
   if(pc===c&&phase!=='complete'&&phase!=='failed')stopWith('通信が終了しました。ZIPの完全性は未確認です');
  });
  if(channel.readyState==='open')opened();
 }
 async function chooseRole(next){
  if(!available()||role||busy)return;
  const ticket=++serial;
  role=next;phase='preparing';busy=true;refresh();
  try{
   if(next==='receiver'){
    const filename='セントログ_PC受信_'+new Date().toISOString().replace(/[:.]/g,'-')+'.zip';
    const handle=await root.showSaveFilePicker({suggestedName:filename,types:[{description:'ZIP',accept:{'application/zip':['.zip']}}]});
    dest=await peer.openEmptyZipDestination(handle);
    const c=createConnection();
    c.addEventListener('datachannel',event=>{
     if(pc!==c)return;
     if(ch||!dest){event.channel.close();stopWith('複数または未承認の接続を拒否しました');return;}
     try{
      watchChannel(c,event.channel);
      const output=dest;received=0;
      receiver=peer.attachReceiver(event.channel,{
       async write(bytes){
        if(phase!=='receiving'){phase='receiving';status.textContent='PCの指定ファイルへZIPを直接保存中です。';refresh();}
        await output.write(bytes);received+=bytes.length;
       },
       async close(){status.textContent='PC側ファイルを確定しています。';await output.close();},
       async size(){
        const actual=await output.size();
        if(actual!==received)throw Error('保存サイズ不一致');
        phase='complete';
        status.textContent='PC側の単一ZIP保存と容量照合を確認しました（'+actual+' bytes）。ZIP内部の全件照合・実機保全完了は未確認です。';
        refresh();return actual;
       },
       async abort(){await output.abort();}
      });
     }catch(error){stopWith(error.message);}
    });
    phase='await-remote';status.textContent='送信端末の接続情報を貼り付け、適用してください。';
   }else{
    const c=createConnection();
    watchChannel(c,c.createDataChannel(LABEL,{ordered:true}));
    await c.setLocalDescription(await c.createOffer());await gather(c);
    if(ticket!==serial)return;
    local.value=encodeDescription(description(JSON.stringify(c.localDescription),'offer'));
    phase='await-remote';status.textContent='接続情報をPCに渡し、PCからの応答を貼り付けてください。';
   }
  }catch(error){
   if(ticket!==serial)return;
   if(error?.name==='AbortError'){release();role=null;phase='idle';status.textContent='保存先の選択を中止しました。';}
   else stopWith(error?.message||String(error));
  }finally{if(ticket===serial){busy=false;refresh();}}
 }
 async function applyRemote(){
  if(!available()||busy||phase!=='await-remote'||!pc)return;
  // Validate the paste before changing the live connection or destination.
  // A typo or incomplete clipboard must not force a new pairing/file.
  let incoming;
  try{incoming=description(remote.value,role==='sender'?'answer':'offer');}
  catch(error){
   status.textContent=(error?.message||String(error))+'。接続設定は保持しています。元データは変更していません。';
   refresh();remote.focus();return;
  }
  const ticket=serial,c=pc;busy=true;phase='connecting';
  status.textContent=role==='sender'?'PCの応答コードを受理しました。直接通信の接続を確認しています。':'送信端末のコードを受理しました。PCの応答コードを準備しています。';
  // The sender has the final answer, so a real connection deadline can
  // start now. Do not time out the PC while the user is exchanging codes.
  if(role==='sender')armConnectionTimer(c);
  refresh();
  try{
   await applyRemoteDescription(c,incoming,ticket);
   if(ticket!==serial||pc!==c)return;
   if(role==='receiver'){
    await c.setLocalDescription(await c.createAnswer());await gather(c);
    if(ticket!==serial)return;
    local.value=encodeDescription(description(JSON.stringify(c.localDescription),'answer'));
    if(phase!=='connected')status.textContent='PCの接続情報を送信端末に渡してください。';
   }
   if(ticket!==serial)return;
   // Keep the accepted code visible until the channel opens or fails.
   // A blank input and unchanged status formerly looked like a dead button.
  }catch(error){if(ticket===serial)stopWith(error?.message||String(error));}
  finally{if(ticket===serial){busy=false;refresh();}}
 }
 send.addEventListener('click',()=>void chooseRole('sender'));
 receive.addEventListener('click',()=>void chooseRole('receiver'));
 apply.addEventListener('click',()=>void applyRemote());
 reset.addEventListener('click',()=>{
  if(!available()||busy)return;
  serial++;phase='idle';release();role=null;local.value=remote.value='';status.textContent='接続を解除しました。';refresh();
 });
 refresh();
 return {
  active:()=>role!==null,
  takePort(){
   if(role!=='sender'||phase!=='connected'||ch?.readyState!=='open')
    throw Error('PCとの接続が完了していません。端末内保存へは切り替えません');
   const {port1,port2}=new MessageChannel();
   try{sender=peer.attachSender(ch,port1);phase='sending';status.textContent='PCへ単一ZIPを転送中です。';refresh();return port2;}
   catch(error){port1.close();port2.close();throw error;}
  },
  finish(){phase='complete';status.textContent='PCへの転送と受信サイズの確認が終了しました。';release();local.value=remote.value='';refresh();},
  fail(){if(role==='sender')stopWith('PC直接保存が完了しませんでした');},
  refresh
 };
}
root.SentlogBackupPeerUI={init};
})(typeof globalThis!=='undefined'?globalThis:window);
