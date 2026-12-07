
// sentlog-camera-order-return-v1
/* Sentlog photo ledger v1.0. Read-only drawing records -> standalone A4 portrait XLSX.
 * No workspace, shape, photo, sync, or original-image writes occur in this module.
 */
(function(root){
  'use strict';
  const DATA_PREFIX='surveyFieldNoteDrawingV1:';
  const DRAFT_PREFIX='sentlogPhotoLedgerDraftV1:';
  const OTHER='全景・その他';
  const MAX_PHOTOS=600;
  const MAX_XLSX_BYTES=320*1024*1024;
  const COMMENT_DRAFT_VERSION=2;
  const enc=new TextEncoder();
  const xml=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'');
  const safeName=s=>String(s||'写真台帳').replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').replace(/[. ]+$/g,'').slice(0,110)||'写真台帳';
  const number=s=>{const n=Number(s);return Number.isSafeInteger(n)&&n>0?n:null;};
  const isOverviewShape=s=>s?.type==='全景'||(s?.recordKind==='field-record'&&s?.recordType==='photo');
  const category=s=>isOverviewShape(s)?OTHER:String(s?.type||'').trim()||OTHER;
  // UI selection groups must distinguish actual overview photos from "other".
  // Keep category() unchanged so existing XLSX workbook grouping is preserved.
  const selectionType=s=>isOverviewShape(s)?'全景':s?.recordKind==='field-record'&&s?.recordType==='survey'?'調査':String(s?.type||'その他').trim()||'その他';
  function damageLabel(s){
    const t=String(s?.type||'変状'),n=number(s?.typeNo)||number(s?.recordNo);
    return n?t+'-'+n:String(s?.autoLabel||s?.no||t);
  }
  // Only explicitly recorded measurements are exported; no measurements are
  // invented from drawing pixels when scale or physical dimensions are unknown.
  function damageSize(shape){
    const dimensions=shape&&shape.edgeDimensionsM&&typeof shape.edgeDimensionsM==='object'?shape.edgeDimensionsM:{};
    const edges=Object.keys(dimensions).filter(k=>Number.isInteger(+k)&&+k>=0&&Number.isFinite(+dimensions[k])&&+dimensions[k]>0).sort((a,b)=>+a-+b).map(k=>+dimensions[k]);
    let size='';
    if(shape?.kind==='rect'&&edges.length>=2)size=edges[0].toFixed(3)+' × '+edges[1].toFixed(3)+' m';
    else if((shape?.kind==='line'||shape?.kind==='freehand-line')&&edges.length)size='L='+edges[0].toFixed(3)+' m';
    else if(edges.length)size=edges.map(n=>n.toFixed(3)).join(' / ')+' m';
    const w=Number(shape?.crackWidthMm);
    if(Number.isFinite(w)&&w>0)size=(size?size+' / ':'')+'W='+w.toFixed(2).replace(/0+$/,'').replace(/\.$/,'')+' mm';
    return size;
  }
  function collect(group,states){
    const entries=[],errors=[],seen=new Set();
    if(!group||!Array.isArray(group.sheets))throw Error('図面No.の情報を取得できません。');
    for(let sheetOrder=0;sheetOrder<group.sheets.length;sheetOrder++){
      const sheet=group.sheets[sheetOrder],raw=states[sheet.id];
      if(raw==null){errors.push((sheet.sheetName||sheet.name||sheet.id)+'：変状データが見つかりません。未記録のシートも含め、図面No.内の全シートを確認してください');continue;}
      if(!raw||!Array.isArray(raw.shapes)){errors.push((sheet.sheetName||sheet.name||sheet.id)+'：変状データが不正です');continue;}
      let declaredPhotos=0;
      for(let shapeOrder=0;shapeOrder<raw.shapes.length;shapeOrder++){
        const s=raw.shapes[shapeOrder];
        if(!Array.isArray(s?.photos)){if(s?.photos)errors.push('写真の登録形式が不正です：'+(sheet.sheetName||sheet.name));continue;}
        declaredPhotos+=s.photos.length;
        const orderedPhotos=root.SentlogPhotoDisplayOrder?.ordered(s.photos)||s.photos.slice();
        for(let photoOrder=0;photoOrder<orderedPhotos.length;photoOrder++){
          const photo=orderedPhotos[photoOrder];
          if(!photo?.id||!s?.id){errors.push('写真または変状のIDがありません：'+(sheet.sheetName||sheet.name));continue;}
          const key=[sheet.id,s.id,photo.id].join(':');
          if(seen.has(key)){errors.push('同じ変状に写真IDが重複しています：'+(sheet.sheetName||sheet.name));continue;}
          seen.add(key);
          const type=category(s);
          entries.push({key,drawingId:sheet.id,shapeId:s.id,photoId:photo.id,
            type,selectionType:selectionType(s),isOverview:isOverviewShape(s),damage:damageLabel(s),typeNo:number(s.typeNo)||number(s.recordNo),
            sheetName:String(sheet.sheetName||sheet.name||sheet.fileName||'図面'),sheetOrder,
            page:Math.max(1,Number(s.page)||1),shapeOrder,photoOrder,
            member:String(s.member||''),photoName:String(photo.name||''),
            description:String(s.memo||''),sourceDescription:String(s.memo||''),
            descriptionOrigin:{source:String(s.memo||''),edited:false,needsReview:false},
            rangeText:damageSize(s),included:true});
        }
      }
      // A higher indexed photo count may indicate a partially synced snapshot.
      // Do not reject smaller stale metadata or mutate any source records.
      const indexedCount=Number(sheet.photoCount);
      if(Number.isSafeInteger(indexedCount)&&indexedCount>declaredPhotos)
        errors.push((sheet.sheetName||sheet.name||sheet.id)+'：図面情報の写真'+indexedCount+'枚に対して変状記録は'+declaredPhotos+'枚です。同期状況を確認してください');
    }
    entries.sort((a,b)=>((a.type===OTHER&&b.type===OTHER)?0:a.type===OTHER?-1:b.type===OTHER?1:a.type.localeCompare(b.type,'ja'))||
      ((a.typeNo??Infinity)-(b.typeNo??Infinity))||(a.sheetOrder-b.sheetOrder)||
      (a.shapeOrder-b.shapeOrder)||(a.photoOrder-b.photoOrder));
    return {entries,errors};
  }
  // A ledger draft belongs to the export, never to the source record. Retain
  // its source text so a later peer edit cannot silently replace a deliberate
  // caption, or leave an automatically copied caption stale.
  function reconcileComment(source,savedText,origin){
    source=String(source??'');
    const value=savedText==null?source:String(savedText);
    const prior=typeof origin?.source==='string'?origin.source:null;
    const edited=origin?.edited===true||(prior===null?value!==source:value!==prior);
    if(!edited||value===source)return {text:source,origin:{source,edited:origin?.edited===true,needsReview:false}};
    return {text:value,origin:{source:prior,edited:true,needsReview:prior!==source}};
  }
  function applyEntryDraft(entry,draft){
    const out={...entry,sourceDescription:String(entry.sourceDescription??entry.description??'')};
    const description=reconcileComment(out.sourceDescription,draft?.description,draft?.descriptionOrigin);
    out.description=description.text;out.descriptionOrigin=description.origin;
    if(!draft)return out;
    out.included=draft.included!==false;
    if(['overview','close','reserve'].includes(draft.damageRole))out.damageRole=draft.damageRole;
    if(draft.visual3&&typeof draft.visual3==='object'&&!Array.isArray(draft.visual3)){
      out.visual3={...draft.visual3};
      if(Object.prototype.hasOwnProperty.call(out.visual3,'notes')){
        const inherited=String(out.visual3.notes??'')===String(draft.description??'')?draft.descriptionOrigin:null;
        const notes=reconcileComment(out.sourceDescription,out.visual3.notes,draft.visual3NotesOrigin||inherited);
        out.visual3.notes=notes.text;out.visual3NotesOrigin=notes.origin;
      }
    }
    return out;
  }
  function commentState(entry,field='description'){
    const visual=field==='visual3Notes'&&Object.prototype.hasOwnProperty.call(entry.visual3||{},'notes');
    return {text:String(visual?entry.visual3.notes:entry.description??''),
      origin:(visual?entry.visual3NotesOrigin:entry.descriptionOrigin)||
        {source:entry.sourceDescription??entry.description??'',edited:false,needsReview:false}};
  }
  function writeComment(entry,field,value){
    const previous=commentState(entry,field),origin={...previous.origin,edited:true};
    if(field==='visual3Notes'){
      entry.visual3={...(entry.visual3||{}),notes:String(value)};entry.visual3NotesOrigin=origin;
    }else{entry.description=String(value);entry.descriptionOrigin=origin;}
  }
  function chooseComment(entry,field,choice){
    if(!['draft','source'].includes(choice))throw Error('台帳の備考の選択を確認してください。');
    const source=String(entry.sourceDescription??''),prior=commentState(entry,field);
    const text=choice==='source'?source:prior.text;
    const origin={source,edited:choice==='draft'&&(prior.origin.edited||text!==source),needsReview:false};
    if(field==='visual3Notes'){
      entry.visual3={...(entry.visual3||{}),notes:text};entry.visual3NotesOrigin=origin;
    }else{entry.description=text;entry.descriptionOrigin=origin;}
  }
  function draftEntry(entry){
    const origin=value=>value?{source:typeof value.source==='string'?value.source:null,edited:!!value.edited}:undefined;
    return {key:entry.key,included:entry.included,description:entry.description,
      descriptionOrigin:origin(entry.descriptionOrigin),damageRole:entry.damageRole,
      ...(entry.visual3?{visual3:{...entry.visual3}}:{}),
      ...(entry.visual3NotesOrigin?{visual3NotesOrigin:origin(entry.visual3NotesOrigin)}:{})};
  }
  function pendingComments(entries,format){
    if(format==='tensile')return [];
    const field=format==='visual3'?'visual3Notes':'description';
    const seen=new Set();
    return entries.filter(e=>{
      if(e.included===false)return false;
      // The damage template prints one description from the first included
      // photograph at each recorded location, matching recordsFor().
      if(format==='damage'){
        const key=String(e.drawingId)+'\u0000'+String(e.shapeId);
        if(seen.has(key))return false;seen.add(key);
      }
      return commentState(e,field).origin.needsReview;
    });
  }
  function groupsFor(entries,preferred){
    const map=new Map();for(const e of entries)if(e.included){if(!map.has(e.type))map.set(e.type,[]);map.get(e.type).push(e);}
    const orig=[...map.keys()],order=(preferred||[]).filter(x=>map.has(x));for(const x of orig)if(!order.includes(x))order.push(x);
    return order.map(name=>({name,photos:map.get(name)}));
  }
  function excelSheetNames(categories){
    const used=new Set();return categories.map(s=>{
      let base=String(s||'未分類').replace(/[\[\]\\/:*?]/g,'_').replace(/^'+|'+$/g,'').trim()||'未分類';
      base=Array.from(base).slice(0,31).join('');let name=base,i=2;
      while(used.has(name.toLowerCase())){const ext=' ('+(i++)+')';name=Array.from(base).slice(0,31-ext.length).join('')+ext;}
      used.add(name.toLowerCase());return name;
    });
  }
  function crcTable(){const t=new Uint32Array(256);for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;t[n]=c>>>0;}return t;}
  const CRC=crcTable();
  function crc32(bytes){let c=0xffffffff;for(const b of bytes)c=CRC[(c^b)&255]^(c>>>8);return (c^0xffffffff)>>>0;}
  const u16=(view,pos,v)=>view.setUint16(pos,v,true),u32=(view,pos,v)=>view.setUint32(pos,v>>>0,true);
  const isPreparedPhoto=v=>v instanceof Uint8Array&&v.length>0||root.SentlogLedgerStream?.valid(v)===true;
  async function zipStored(files){
    if(files.some(([,v])=>!(v instanceof Uint8Array)&&root.SentlogLedgerStream?.valid(v)===true)){
      return root.SentlogLedgerStream.zip(files,{signal:current?.abort?.signal,confirmPrevious:()=>{
        if(!confirm('前回のExcelは保存済みですか？ 保存済み、または再作成してよい場合のみOKを押してください。元写真・記録は変更しません。'))return false;
        if(current?.downloadUrl){URL.revokeObjectURL(current.downloadUrl);current.downloadUrl=null;}modal?.querySelector('.ledger-download-ready')?.remove();return true;
      }});
    }
    const output=[],central=[];let offset=0,count=0,bytes=0;
    for(const [name,payload] of files){
      const nameBytes=enc.encode(name),data=payload instanceof Uint8Array?payload:
        typeof payload==='string'?enc.encode(payload):new Uint8Array(await payload.arrayBuffer());
      bytes+=data.byteLength;if(bytes>MAX_XLSX_BYTES)throw Error('台帳の容量が大きすぎます。写真を分割して出力してください。');
      const sum=crc32(data),local=new Uint8Array(30+nameBytes.length),lv=new DataView(local.buffer);
      u32(lv,0,0x04034b50);u16(lv,4,20);u16(lv,8,0);u32(lv,14,sum);u32(lv,18,data.length);u32(lv,22,data.length);u16(lv,26,nameBytes.length);local.set(nameBytes,30);
      output.push(local,data);
      const record=new Uint8Array(46+nameBytes.length),cv=new DataView(record.buffer);
      u32(cv,0,0x02014b50);u16(cv,4,20);u16(cv,6,20);u32(cv,16,sum);u32(cv,20,data.length);u32(cv,24,data.length);u16(cv,28,nameBytes.length);u32(cv,42,offset);record.set(nameBytes,46);central.push(record);
      offset+=local.length+data.length;count++;
    }
    if(count>65535||offset>0xffffffff)throw Error('ExcelのZIP形式の容量制限を超えました。');
    const directorySize=central.reduce((n,b)=>n+b.length,0),end=new Uint8Array(22),dv=new DataView(end.buffer);
    u32(dv,0,0x06054b50);u16(dv,8,count);u16(dv,10,count);u32(dv,12,directorySize);u32(dv,16,offset);
    return new Blob([...output,...central,end],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
  }
  function workbookXml(names){
    const sheets=names.map((name,i)=>`<sheet name="${xml(name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('');
    const areas=names.map((name,i)=>{const ref="'"+name.replace(/'/g,"''")+"'";return `<definedName name="_xlnm.Print_Area" localSheetId="${i}">${xml(ref)}!$A$1:$H$${this.pages[i]*32}</definedName>`;}).join('');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>${sheets}</sheets><definedNames>${areas}</definedNames></workbook>`;
  }
  // Border masks: 1=left, 2=right, 4=top, 8=bottom.
  // Black frame around each photo/detail block, and horizontal rules separating
  // photo number, damage, member and the larger notes field on the right.
  const BORDER_COLOR='FF000000';
  const borderSide=(side,on)=>on?'<'+side+' style="thin"><color rgb="'+BORDER_COLOR+'"/></'+side+'>':'<'+side+'/>';
  const borderXml=mask=>'<border>'+['left','right','top','bottom'].map((side,i)=>borderSide(side,!!(mask&(1<<i)))).join('')+'<diagonal/></border>';
  const frameMask=(col,offset)=>(col==='A'||col==='E'?1:0)|(col==='H'?2:0)|(offset===0?4:0)|
    ((offset===8||(col>='E'&&col<='H'&&offset<=2))?8:0);
  const borderXfs=(fontId,vertical)=>Array.from({length:16},(_,mask)=>'<xf numFmtId="0" fontId="'+fontId+'" fillId="0" borderId="'+mask+'" xfId="0" applyFont="1" applyBorder="1"><alignment wrapText="1" vertical="'+vertical+'"/></xf>').join('');
  const boxStyle=(mask,variant='normal')=>(variant==='bold'?18:variant==='top'?34:2)+mask;
  const STYLES='<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'+
    '<fonts count="3"><font><sz val="10"/><name val="ＭＳ ゴシック"/></font><font><b/><sz val="14"/><name val="ＭＳ ゴシック"/></font><font><b/><sz val="10"/><name val="ＭＳ ゴシック"/></font></fonts>'+
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'+
    '<borders count="16">'+Array.from({length:16},(_,mask)=>borderXml(mask)).join('')+'</borders>'+
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'+
    '<cellXfs count="51"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'+
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'+
    borderXfs(0,'center')+borderXfs(2,'center')+borderXfs(0,'top')+'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"><alignment horizontal="right" vertical="center"/></xf></cellXfs>'+
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
  const cell=(ref,text,style=0)=>`<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`;
  // The image must stay *inside* the A:D frame; col=4 with offset=0 touches
  // the E-column divider and causes Excel to draw a rule over the photo edge.
  // Excel drawing coordinates use EMUs (9525 per 96dpi pixel).
  // A4 portrait: 2 header rows + 3 photo cards (9 rows each) + 2 open
  // spacer rows + footer = 32 rows per printed page.
  const PAGE_ROWS=32;
  const PHOTO_ROW_HEIGHT=25;
  const PHOTO_GAP_HEIGHT=18; // 6.35mm unscaled between complete card frames
  const PHOTO_COL_WIDTH=14.9;
  const PHOTO_PX_PER_COL=Math.floor(PHOTO_COL_WIDTH*7+5);
  const PHOTO_INSET_X=12*9525; // about 3mm before print scaling
  const PHOTO_INSET_Y=8*9525;
  const PHOTO_LAST_COL_OFF=PHOTO_PX_PER_COL*9525-PHOTO_INSET_X;
  const PHOTO_LAST_ROW_OFF=PHOTO_ROW_HEIGHT*12700-PHOTO_INSET_Y; // last card row inset
  function pictureAnchor(imageId,row,rel){
    const from=`<xdr:from><xdr:col>0</xdr:col><xdr:colOff>${PHOTO_INSET_X}</xdr:colOff><xdr:row>${row-1}</xdr:row><xdr:rowOff>${PHOTO_INSET_Y}</xdr:rowOff></xdr:from>`;
    const to=`<xdr:to><xdr:col>3</xdr:col><xdr:colOff>${PHOTO_LAST_COL_OFF}</xdr:colOff><xdr:row>${row+7}</xdr:row><xdr:rowOff>${PHOTO_LAST_ROW_OFF}</xdr:rowOff></xdr:to>`;
    const pic=`<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${imageId}" name="Photo ${imageId}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId${rel}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:ln w="6350"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></xdr:spPr></xdr:pic>`;
    return `<xdr:twoCellAnchor editAs="oneCell">${from}${to}${pic}<xdr:clientData/></xdr:twoCellAnchor>`;
  }
  function makeSheet(projectName,groupName,items,startNumber,imageStart){
    const pages=Math.ceil(items.length/3),rows=[],merges=[],anchors=[],images=[];
    for(let page=0;page<pages;page++){
      const base=page*PAGE_ROWS,head=base+1,meta=base+2;
      rows.push(`<row r="${head}" ht="26" customHeight="1">${cell('A'+head,groupName+'　写真台帳',1)}${cell('H'+head,(page+1)+' / '+pages,50)}</row>`);
      rows.push(`<row r="${meta}" ht="20" customHeight="1">${cell('A'+meta,projectName,0)}</row>`);
      merges.push(`A${head}:G${head}`,`A${meta}:H${meta}`);
      for(let slot=0;slot<3;slot++){
        const idx=page*3+slot,entry=items[idx],first=base+3+slot*10;
        for(let offset=0;offset<9;offset++){
          const r=first+offset,cells=[];
          for(const col of ['A','B','C','D','E','F','G','H']){
            // Each block has a black outer frame, a photo/detail divider,
            // and three horizontal rules across E:H for the detail fields.
            const mask=entry?frameMask(col,offset):0;
            const value=entry&&col==='E'?(offset===0?'写真番号：'+String(entry.serial).padStart(3,'0'):
              offset===1?'変状：'+entry.damage:
              offset===2?'部位：'+(entry.member||'—'):
              offset===3?'備考：'+entry.description:null):null;
            const variant=col==='E'?(offset===0?'bold':offset>=3?'top':'normal'):'normal';
            const style=entry?boxStyle(mask,variant):0;
            cells.push(value===null?'<c r="'+col+r+'" s="'+style+'"/>':cell(col+r,value,style));
          }
          rows.push('<row r="'+r+'" ht="'+PHOTO_ROW_HEIGHT+'" customHeight="1">'+cells.join('')+'</row>');
        }
        if(entry){
          for(let off=0;off<3;off++)merges.push(`E${first+off}:H${first+off}`);
          merges.push(`E${first+3}:H${first+8}`);
          const mediaId=imageStart+idx;images.push({id:mediaId,data:entry.jpeg});anchors.push(pictureAnchor(mediaId,first,idx+1));
        }
        // Blank, borderless spacer separates card frames without changing
        // their row-based image anchors or photo data.
        if(slot<2)rows.push(`<row r="${first+9}" ht="${PHOTO_GAP_HEIGHT}" customHeight="1"/>`);
      }
      const foot=base+PAGE_ROWS;rows.push(`<row r="${foot}" ht="18" customHeight="1"/>`);
    }
    const breaks=pages>1?`<rowBreaks count="${pages-1}" manualBreakCount="${pages-1}">${Array.from({length:pages-1},(_,i)=>`<brk id="${(i+1)*PAGE_ROWS}" min="0" max="16383" man="1"/>`).join('')}</rowBreaks>`:'';
    const sheet=`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:H${pages*PAGE_ROWS}"/><sheetViews><sheetView workbookViewId="0" showGridLines="0"/></sheetViews><sheetFormatPr defaultRowHeight="20"/><cols><col min="1" max="4" width="${PHOTO_COL_WIDTH}" customWidth="1"/><col min="5" max="8" width="10.4" customWidth="1"/></cols><sheetData>${rows.join('')}</sheetData><mergeCells count="${merges.length}">${merges.map(x=>`<mergeCell ref="${x}"/>`).join('')}</mergeCells><printOptions horizontalCentered="1"/><pageMargins left="0.35" right="0.35" top="0.35" bottom="0.35" header="0.15" footer="0.15"/><pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/>${breaks}<drawing r:id="rId1"/></worksheet>`;
    const drawing=`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${anchors.join('')}</xdr:wsDr>`;
    return {sheet,drawing,images,pages};
  }
  async function buildXlsx(projectName,groupName,groups){
    const nonEmpty=groups.filter(g=>g.photos.length);
    if(!nonEmpty.length)throw Error('出力対象の写真がありません。');
    const all=nonEmpty.flatMap(g=>g.photos);
    if(all.length>MAX_PHOTOS)throw Error(`写真が${MAX_PHOTOS}枚を超えています。図面No.を分けて出力してください。`);
    if(all.some(p=>!isPreparedPhoto(p.jpeg)))throw Error('未取得の写真があります。Excel出力を中止しました。');
    let serial=1;for(const e of all)e.serial=serial++;
    const names=excelSheetNames(nonEmpty.map(g=>g.name)),pages=nonEmpty.map(g=>Math.ceil(g.photos.length/3));
    const files=[],filesPush=(name,data)=>files.push([name,data]);
    filesPush('_rels/.rels',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    const bookXml=workbookXml.call({pages},names);
    filesPush('xl/workbook.xml',bookXml);
    filesPush('xl/styles.xml',STYLES);
    filesPush('xl/_rels/workbook.xml.rels',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_,i)=>`<Relationship Id="rId${i+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join('')}<Relationship Id="rId${names.length+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
    let imageIndex=1;
    for(let i=0;i<nonEmpty.length;i++){
      const s=makeSheet(projectName,groupName,nonEmpty[i].photos,1,imageIndex);
      filesPush(`xl/worksheets/sheet${i+1}.xml`,s.sheet);
      filesPush(`xl/worksheets/_rels/sheet${i+1}.xml.rels`,`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${i+1}.xml"/></Relationships>`);
      filesPush(`xl/drawings/drawing${i+1}.xml`,s.drawing);
      filesPush(`xl/drawings/_rels/drawing${i+1}.xml.rels`,`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${s.images.map((m,j)=>`<Relationship Id="rId${j+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${m.id}.jpeg"/>`).join('')}</Relationships>`);
      for(const img of s.images)filesPush(`xl/media/image${img.id}.jpeg`,img.data);
      imageIndex+=s.images.length;
    }
    filesPush('[Content_Types].xml',`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/drawings/drawing${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`).join('')}</Types>`);
    return zipStored(files);
  }
  const pure={isPreparedPhoto,OTHER,MAX_PHOTOS,COMMENT_DRAFT_VERSION,safeName,category,isOverviewShape,selectionType,damageLabel,damageSize,collect,
    reconcileComment,applyEntryDraft,commentState,writeComment,chooseComment,draftEntry,pendingComments,groupsFor,excelSheetNames,zipStored,buildXlsx};
  if(typeof module!=='undefined'&&module.exports){module.exports=pure;return;}
  if(!root.document||root.SentlogPhotoLedger)return;

  const S=root.SentlogRecords;
  const FORMAT_KEY='sentlogPhotoLedgerFormatV1';
  let modal=null,current=null,previewUrls=[];
  function element(tag,cls,text){const el=document.createElement(tag);if(cls)el.className=cls;if(text!=null)el.textContent=text;return el;}
  function button(text,fn,cls=''){const b=element('button',cls,text);b.type='button';b.onclick=fn;return b;}
  function cleanPreview(){for(const u of previewUrls)URL.revokeObjectURL(u);previewUrls=[];}
  function close(){if(!modal)return;if(current?.exporting){status('Excel出力中は画面を閉じられません。');return;}if(current?.changed&&!confirm('保存していない台帳の編集内容があります。閉じますか？'))return;cleanPreview();if(current?.downloadUrl)URL.revokeObjectURL(current.downloadUrl);modal.remove();modal=null;current=null;}
  function status(msg,bad=false){const el=modal?.querySelector('[data-ledger=status]');if(el){el.textContent=msg;el.style.color=bad?'var(--danger-ink, #b91c1c)':'var(--subtle, #374151)';}}
  async function loadShared(drawingId,photoId){
    // Reads the shared IndexedDB copy; no writes and no sync commands.
    let data=null;try{data=await getDBFile('photo:'+drawingId+':'+photoId);}catch(e){console.warn('Photo ledger shared copy',e);}

    return data instanceof Blob&&data.size?data:null;
  }
  function draftKey(c){return DRAFT_PREFIX+(window.ArkField?.session?.owner || 'device')+':'+c.project.id+':'+c.group.id;}
  function loadDraft(c){
    let saved=null;try{saved=JSON.parse(localStorage.getItem(draftKey(c))||'null');}catch(_){return;}
    if(![1,COMMENT_DRAFT_VERSION].includes(saved?.version))return;
    const byKey=new Map((saved.photos||[]).map((x,i)=>[x.key,{...x,sort:i}]));
    c.entries=c.entries.map(e=>byKey.has(e.key)?applyEntryDraft(e,byKey.get(e.key)):e);
    c.entries.sort((a,b)=>{const x=byKey.get(a.key),y=byKey.get(b.key);return x&&y?x.sort-y.sort:x?-1:y?1:0;});
    if(Array.isArray(saved.groupOrder)){c.groupOrder=saved.groupOrder.filter(x=>typeof x==='string');}
    if(saved.tensileDetails&&typeof saved.tensileDetails==='object'&&!Array.isArray(saved.tensileDetails))c.tensileDetails={...saved.tensileDetails};
  }
  function saveDraft(){
    if(!current||current.exporting)return;captureTensileInputs();
    try{
      localStorage.setItem(draftKey(current),JSON.stringify({version:COMMENT_DRAFT_VERSION,at:Date.now(),groupOrder:current.groupOrder,tensileDetails:current.tensileDetails,photos:current.entries.map(draftEntry)}));
      current.changed=false;status('この端末に下書きを保存しました。写真・図面・同期データには変更していません。');
    }catch(e){status('下書きを保存できませんでした：'+(e?.message||e),true);}
  }
  function damageGroupKey(e){return String(e.drawingId)+'\u0000'+String(e.shapeId);}
  function initDamageRoles(c){
    const groups=new Map();
    for(const e of c.entries){
      const key=damageGroupKey(e);
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(e);
    }
    for(const items of groups.values()){
      const chosen=new Set();
      const valid=items.some(e=>['overview','close','reserve'].includes(e.damageRole));
      if(!valid){
        let pos=0;
        for(const e of items){e.damageRole=e.included?(pos++===0?'overview':pos===2?'close':'reserve'):'reserve';}
      }else{
        for(const e of items){
          if(!['overview','close','reserve'].includes(e.damageRole))e.damageRole='reserve';
          if(e.damageRole!=='reserve'){
            if(chosen.has(e.damageRole))e.damageRole='reserve';
            else chosen.add(e.damageRole);
          }
        }
      }
    }
  }
  function setDamageRole(entry,role){
    if(!current||current.exporting||!entry.included||!['overview','close','reserve'].includes(role))return;
    const prior=entry.damageRole||'reserve';if(prior===role)return;
    const key=damageGroupKey(entry);
    const other=current.entries.find(e=>e!==entry&&e.included&&damageGroupKey(e)===key&&e.damageRole===role);
    if(other)other.damageRole=(prior==='overview'||prior==='close')?prior:'reserve';
    entry.damageRole=role;current.changed=true;renderEntries();
    status(entry.damage+'：写真の配置を変更しました。提出枠以外はExcelの印刷範囲外に保存します。');
  }
  function groupOrder(c){const categories=[...new Set(c.entries.map(e=>e.type))];const known=c.groupOrder.filter(n=>categories.includes(n));for(const n of categories)if(!known.includes(n))known.push(n);return known;}
  function moveGroup(name,dir){if(current?.exporting)return;const a=groupOrder(current),i=a.indexOf(name),j=i+dir;if(j<0||j>=a.length)return;[a[i],a[j]]=[a[j],a[i]];current.groupOrder=a;current.changed=true;renderEntries();}
  function movePhoto(entry,dir){if(current?.exporting)return;const same=current.entries.filter(x=>x.type===entry.type),i=same.indexOf(entry),other=same[i+dir];if(!other)return;const a=current.entries.indexOf(entry),b=current.entries.indexOf(other);[current.entries[a],current.entries[b]]=[current.entries[b],current.entries[a]];current.changed=true;renderEntries();}
  async function thumb(img,e){
    if(!modal||current?.exporting)return;
    try{const blob=await loadShared(e.drawingId,e.photoId);if(!modal||current?.exporting||!img.isConnected)return;
      if(!blob){img.alt='写真データ未取得';img.replaceWith(element('div','ledger-missing','画像未取得'));return;}
      const u=URL.createObjectURL(blob);previewUrls.push(u);img.src=u;
    }catch(_){if(img.isConnected)img.replaceWith(element('div','ledger-missing','読込エラー'));}
  }

  const tensileInputs=new WeakMap();
  function captureTensileInputs(){
    if(!modal||!current||current.exporting)return;
    for(const control of modal.querySelectorAll('[data-tensile-field]')){
      const data=tensileInputs.get(control),field=control.dataset.tensileField;
      if(data&&Object.prototype.hasOwnProperty.call(data,field)&&data[field]!==control.value){data[field]=control.value;current.changed=true;}
    }
  }
  function renderTensileFields(host){
    const tensile=root.SentlogTensileLedger;
    host.append(element('p','ledger-tensile-note',
      '引張試験用：同じ変状に登録した写真を①試験前 ②0点 ③引張試験結果 ④試験後の順で出力します。5枚目以降は続きシートに出力します。'));
    const perShape=new Map();
    for(const e of current.entries.filter(x=>x.included)){
      const key=tensile?.keyFor?tensile.keyFor(e):String(e.drawingId)+String.fromCharCode(0)+String(e.shapeId);
      if(!perShape.has(key))perShape.set(key,[]);
      perShape.get(key).push(e);
    }
    let first=true;
    for(const [key,photos] of perShape){
      const source=photos[0],stored=current.tensileDetails;
      const data=stored[key]||(stored[key]={
        place:String(source.member||''),anchorNo:'',detail:'',loadKn:'',judgement:'',after:''
      });
      const section=element('details','ledger-tensile-record');
      section.open=first;first=false;
      const title=element('summary','','引張試験箇所：'+source.damage+'　（'+photos.length+'枚・'+Math.ceil(photos.length/4)+'シート）');
      const contents=element('div','ledger-tensile-inner'),grid=element('div','ledger-tensile-grid');
      const addField=(caption,field,options)=>{
        const label=element('label','ledger-tensile-field'),heading=element('span','',caption);
        const control=options?element('select'):element('input');
        control.dataset.tensileField=field;tensileInputs.set(control,data);
        control.setAttribute('aria-label',caption+' '+source.damage);
        if(options){for(const [value,caption] of options){const opt=element('option','',caption);opt.value=value;control.append(opt);}}
        else {control.type='text';control.autocomplete='off';control.maxLength=70;if(field==='loadKn')control.inputMode='decimal';}
        control.value=String(data[field]??'');
        control.oninput=()=>{data[field]=control.value;current.changed=true;};
        control.onchange=()=>{data[field]=control.value;current.changed=true;};
        label.append(heading,control);grid.append(label);
      };
      addField('場所','place');
      addField('アンカー番号','anchorNo');
      addField('詳細位置','detail');
      addField('引張試験荷重（kN）','loadKn');
      addField('合否','judgement',[['','未判定'],['合格','合格'],['不合格','不合格'],['判定保留','判定保留']]);
      addField('試験後の母材状況','after',[['','未確認'],['異常なし','異常なし'],['異常あり','異常あり'],['要確認','要確認']]);
      contents.append(grid);
      for(let i=0;i<photos.length;i++){
        const e=photos[i],stage=['①試験前','②0点','③試験結果','④試験後'][i%4];
        contents.append(element('div','ledger-tensile-photo-order',
          (i>=4?'（続き）':'')+stage+'：'+(e.photoName||'登録写真 '+(i+1))));
      }
      section.append(title,contents);host.append(section);
    }
  }
  function renderCommentReview(host,entry,field){
    const saved=commentState(entry,field);if(!saved.origin.needsReview)return;
    const box=element('div','ledger-comment-review');box.setAttribute('role','note');
    box.append(element('strong','',saved.origin.source===null?
      '保存した下書きと元のコメントが異なります。':'元のコメントが更新されています。'));
    box.append(element('p','','この写真の台帳に出す備考を選んでください。'));
    for(const [title,text] of [['台帳の備考',saved.text],['現在の元コメント',entry.sourceDescription]]){
      const details=element('details'),summary=element('summary','',title);
      details.append(summary,element('p','ledger-comment-text',text||'（空欄）'));box.append(details);
    }
    const actions=element('div','ledger-comment-actions');
    for(const [choice,label] of [['draft','台帳の備考を使う'],['source','元コメントへ更新']]){
      actions.append(button(label,()=>{
        if(current.exporting)return;chooseComment(entry,field,choice);current.changed=true;renderEntries();
        status(entry.damage+'：'+(choice==='draft'?'台帳の備考を保持しました。':'元コメントを台帳の備考に取り込みました。')+' 元の記録は変更していません。');
      }));
    }
    box.append(actions);host.append(box);
  }
  function focusLedgerField(key,field){
    const row=[...(modal?.querySelectorAll('.ledger-item')||[])].find(el=>el.dataset.ledgerKey===key);
    const input=[...(row?.querySelectorAll('[data-ledger-field]')||[])].find(el=>el.dataset.ledgerField===field);
    const details=input?.closest('details');if(details)details.open=true;
    row?.scrollIntoView?.({block:'nearest'});input?.focus?.();
  }
  function refreshSourceComments(){
    const states=new Map();let changed=false;
    for(const entry of current.entries.filter(e=>e.included)){
      if(!states.has(entry.drawingId)){
        const raw=S.getItem(DATA_PREFIX+entry.drawingId);
        if(raw==null)throw Error('元の図面記録を確認できません。台帳を開き直してください。');
        const state=JSON.parse(raw);
        if(!Array.isArray(state?.shapes))throw Error('元の図面記録を確認できません。台帳を開き直してください。');
        states.set(entry.drawingId,new Map(state.shapes.map(s=>[s.id,s])));
      }
      const source=states.get(entry.drawingId).get(entry.shapeId);
      if(!source)throw Error('元の記録が変更されています。台帳を開き直して出力対象を確認してください。');
      const text=String(source.memo||'');if(text===entry.sourceDescription)continue;
      Object.assign(entry,applyEntryDraft({...entry,sourceDescription:text},draftEntry(entry)));changed=true;
    }
    if(changed){current.changed=true;renderEntries();}
  }
  function renderEntries(){
    if(!modal||!current)return;captureTensileInputs();cleanPreview();const host=modal.querySelector('[data-ledger=list]');host.replaceChildren();
    if(current.format==='tensile')renderTensileFields(host);
    const note=modal.querySelector('.ledger-note');
    if(note)note.textContent=current.format==='tensile'?'引張試験用：1箇所につき写真4枚（試験前・0点・試験結果・試験後）の書式です。元の写真や記録は変更しません。':current.format==='damage'?'損傷用：各変状で「提出：全景」「提出：近接」の2枚を選択。予備写真は同じExcelシートの印刷範囲外（右側）に保存します。元の写真や記録は変更しません。':current.format==='visual3'?'目視3連：添付書式を維持してA4縦1ページ3枚。整理番号・施設名称・構造・写真内容・備考を写真ごとに編集できます。':'変状名称ごとにExcelシートを分けます。元の写真・変状・同期情報は変更しません。';
    const types=groupOrder(current);for(const type of types){const items=current.entries.filter(e=>e.type===type),active=items.filter(e=>e.included);
      const section=element('section','ledger-section'),header=element('div','ledger-section-head'),title=element('strong','',type+'　'+active.length+'/'+items.length+'枚');
      header.append(title,button('↑',()=>moveGroup(type,-1),'ledger-small'),button('↓',()=>moveGroup(type,1),'ledger-small'));section.append(header);
      for(const e of items){const row=element('div','ledger-item');row.dataset.ledgerKey=e.key;const cb=element('input');cb.type='checkbox';cb.checked=e.included;cb.disabled=!!current.exporting;cb.setAttribute('aria-label','台帳に含める');cb.onchange=()=>{if(current.exporting)return;e.included=cb.checked;current.changed=true;renderEntries();};
        const img=element('img','ledger-thumb');img.alt=e.photoName||e.damage;img.loading='lazy';const detail=element('div','ledger-detail');
        detail.append(element('b','',e.damage),element('small','',e.sheetName+' / '+e.page+'頁　'+(e.member||'部位未入力')));
        if(current.format!=='visual3'){
          const desc=element('textarea');desc.rows=2;desc.value=e.description;desc.dataset.ledgerField='description';desc.placeholder='備考・説明（台帳専用）';desc.setAttribute('aria-label',e.damage+'の台帳備考');desc.oninput=()=>{writeComment(e,'description',desc.value);current.changed=true;};detail.append(desc);
          if(current.format!=='tensile')renderCommentReview(detail,e,'description');
        }
        if(current.format==='visual3'){
          const meta=e.visual3||(e.visual3={});
          const defaults=root.SentlogVisual3Ledger?.defaults?.(e,current.group.name)||
            {managementNo:current.group.name,facility:e.member||current.group.name,structure:'',purpose:e.damage,notes:e.description};
          const panel=element('details','ledger-visual3-fields'),summary=element('summary','','目視3連の記載内容を編集');
          panel.append(summary,element('p','ledger-visual3-limit','各項目は300文字以内です。長文は元の記録を残したまま、台帳用に調整できます。'));
          for(const [key,title] of [['managementNo','整理番号'],['facility','施設名称'],['structure','構造'],['purpose','写真内容'],['notes','備考']]){
            const wrap=element('label','ledger-visual3-field'),caption=element('span','',title);
            const input=element(key==='notes'?'textarea':'input');
            input.setAttribute('aria-label',e.damage+' '+title);input.dataset.ledgerField=key;
            if(key==='notes')input.rows=2;
            input.value=Object.prototype.hasOwnProperty.call(meta,key)?String(meta[key]):String(defaults[key]||'');
            input.oninput=()=>{if(key==='notes')writeComment(e,'visual3Notes',input.value);else e.visual3[key]=input.value;current.changed=true;};
            wrap.append(caption,input);panel.append(wrap);
          }
          detail.append(panel);
          renderCommentReview(detail,e,'visual3Notes');
        }
        if(current.format==='damage'){
          const roleLabel=element('label','ledger-damage-role-wrap'),roleTitle=element('span','','Excelの配置'),roleSelect=element('select','ledger-damage-role');
          roleSelect.setAttribute('aria-label',e.damage+' '+(e.photoName||e.photoId||'写真')+'の配置');
          for(const [value,title] of [['overview','提出：全景枠'],['close','提出：近接枠'],['reserve','予備：印刷枠外']]){
            const option=element('option','',title);option.value=value;roleSelect.append(option);
          }
          roleSelect.value=e.damageRole||'reserve';roleSelect.disabled=!e.included||!!current.exporting;
          roleSelect.onchange=()=>setDamageRole(e,roleSelect.value);
          roleLabel.append(roleTitle,roleSelect);detail.append(roleLabel);
        }
        const actions=element('div','ledger-order');actions.append(button('↑',()=>movePhoto(e,-1)),button('↓',()=>movePhoto(e,1)));row.append(cb,img,detail,actions);section.append(row);
        // Thumbnails are opt-in for visible items; avoids loading every image on a large job.
        if(typeof IntersectionObserver==='function'){
          const obs=new IntersectionObserver(entries=>{if(entries.some(x=>x.isIntersecting)){obs.disconnect();thumb(img,e);}},{root:modal.querySelector('.ledger-scroll'),rootMargin:'250px'});obs.observe(img);
        }else thumb(img,e);
      }host.append(section);
    }
    const included=current.entries.filter(x=>x.included),chosen=included.length;
    const byType=groupsFor(current.entries,current.groupOrder);
    const damaged=current.format==='damage',tensile=current.format==='tensile',visual3=current.format==='visual3';
    const builder=root.SentlogDamageLedger;
    const pages=tensile?(root.SentlogTensileLedger?.recordsFor?.(included,current.tensileDetails)?.length||new Set(included.map(x=>x.drawingId+':'+x.shapeId)).size):
      byType.reduce((n,g)=>n+Math.ceil((damaged&&builder?.recordsFor?builder.recordsFor(g.photos).length:g.photos.length)/3),0);
    const sheets=tensile?pages:byType.length;
    modal.querySelector('[data-ledger=count]').textContent=`${chosen}枚 / ${pages}ページ / ${sheets}シート（A4縦・${tensile?'4枚/アンカー':damaged?'3変状/ページ・提出2枚＋枠外に予備':visual3?'目視3連・3枚/ページ':'3枚/ページ'}）`;
    renderSelectionTypes();
  }
  async function preparePhotos(entries){
    const stream=root.SentlogLedgerStream;if(!stream||stream.version!=='20261125-ledger-hq-1')throw Error('高画質出力機能が未更新です。アプリを更新してください。');
    for(const entry of entries){
      const {drawingId,photoId}=entry;
      entry.jpeg=stream.photo(async () => {
        // Use a local original where available, and keep exporting when an offline device has only its shared photo.
        try {
          const original=await root.SentlogOriginalPhotos?.getOriginal?.(drawingId,photoId);
          if (original?.size) return original;
        } catch (error) { console.warn('台帳用の原本を読み込めません', error); }
        return loadShared(drawingId,photoId);
      },entry.damage+' / '+entry.sheetName,(n,total)=>status('高画質Excelに写真を書き出しています… '+n+' / '+total));
    }
    return {missing:[]};
  }
  function download(blob,filename){
    // Some Safari/WebKit builds reject a synthetic click after asynchronous
    // image conversion. Keep an explicit, user-clickable download link as a
    // fallback. Hold the Blob URL until this dialog closes or is regenerated.
    if(current?.downloadUrl)URL.revokeObjectURL(current.downloadUrl);
    const previous=modal?.querySelector('.ledger-download-ready');previous?.remove();
    const u=URL.createObjectURL(blob),a=element('a','ledger-download-ready','Excelを保存');
    a.href=u;a.download=filename;
    modal?.querySelector('.ledger-controls')?.append(a);
    if(current)current.downloadUrl=u;
    a.click();
    return a;
  }
  async function exportLedger(){
    if(!current||current.exporting)return;
    const entries=current.entries.filter(x=>x.included);
    if(!entries.length){status('出力対象の写真を1枚以上選んでください。',true);return;}
    if(entries.length>MAX_PHOTOS){status('上限は'+MAX_PHOTOS+'枚です。出力対象を分けてください。',true);return;}
    captureTensileInputs();let focusAfter=null;const priorLink=modal.querySelector('.ledger-download-ready');if(priorLink)priorLink.style.display='none';status('Excelを作成しています…');current.exporting=true;current.abort=new AbortController();const btn=modal.querySelector('[data-ledger=export]');btn.disabled=true;updateSelectionControls();cleanPreview();modal.querySelectorAll('.ledger-thumb').forEach(img=>img.removeAttribute('src'));modal.querySelector('.ledger-cancel').hidden=false;
    try{
      await S.settled();S.assertSafe();
      refreshSourceComments();
      const pending=pendingComments(entries,current.format);
      if(pending.length){
        status('元コメントと異なる備考が'+pending.length+'件あります。各写真で「台帳の備考を使う」か「元コメントへ更新」を選んでください。',true);
        focusAfter=[pending[0].key,current.format==='visual3'?'notes':'description'];return;
      }
      if(current.format==='visual3'){
        if(typeof root.SentlogVisual3Ledger?.validateEntries!=='function')throw Error('目視3連のコメント確認機能が未更新です。アプリを更新してください。');
        root.SentlogVisual3Ledger.validateEntries(entries,current.group.name);
      }
      const {missing}=await preparePhotos(entries);
      if(missing.length){status('写真を'+missing.length+'枚取得・変換できません。Excel出力を停止しました：'+missing.slice(0,5).map(x=>x.damage+' / '+x.sheetName).join('、')+(missing.length>5?' ほか':''),true);return;}
      const useDamage=current.format==='damage',useTensile=current.format==='tensile',useVisual3=current.format==='visual3';
      let file;
      if(useTensile){
        const builder=root.SentlogTensileLedger?.buildXlsx;
        if(typeof builder!=='function')throw Error('引張試験用の書式が読み込まれていません。アプリを更新してください。');
        file=await builder(current.project.name,current.group.name,entries,current.tensileDetails);
      }else{
        const categories=groupsFor(current.entries,current.groupOrder);
        const builder=useDamage?root.SentlogDamageLedger?.buildXlsx:useVisual3?root.SentlogVisual3Ledger?.buildXlsx:buildXlsx;
        if(typeof builder!=='function')throw Error('写真台帳の書式が読み込まれていません。アプリを更新してください。');
        file=await builder(current.project.name,current.group.name,categories);
      }
      download(file,safeName(current.project.name)+'_'+safeName(current.group.name)+'_写真台帳.xlsx');
      status('Excelを出力しました（'+entries.length+'枚）。元の記録は変更していません。');
    }catch(e){console.error('Photo ledger export',e);status('出力できませんでした：'+(e?.message||e),true);if(e?.ledgerEntryKey)focusAfter=[e.ledgerEntryKey,e.ledgerField];}
    finally{for(const e of entries)delete e.jpeg;current.exporting=false;current.abort=null;modal.querySelector('.ledger-cancel').hidden=true;btn.disabled=false;if(priorLink?.isConnected){priorLink.style.display='';priorLink.textContent='前回のExcelを保存';}renderEntries();updateSelectionControls();if(focusAfter)focusLedgerField(...focusAfter);}
  }
  function categoryNames(){
    return [...new Set(current.entries.map(e=>e.selectionType))].sort((a,b)=>{
      const priority=name=>name==='全景'?0:name==='調査'?1:2;
      return priority(a)-priority(b)||a.localeCompare(b,'ja');
    });
  }
  function setPhotoSelection(predicate,included,description){
    if(!current||current.exporting)return;
    const matches=current.entries.filter(predicate);
    const modified=matches.filter(e=>e.included!==included);
    for(const e of modified)e.included=included;
    if(modified.length)current.changed=true;
    renderEntries();
    status(description+'（'+modified.length+'枚変更）。元の写真・図面は変更していません。');
  }
  function selectAllPhotos(){setPhotoSelection(()=>true,true,'すべて選択しました');}
  function selectNoPhotos(){setPhotoSelection(()=>true,false,'すべて選択解除しました');}
  function updateSelectionControls(){
    if(!current||!modal)return;
    const restore=modal.querySelector('[data-ledger=select-all]');
    const exclude=modal.querySelector('[data-ledger=select-none]');
    if(restore)restore.disabled=current.exporting||current.entries.every(e=>e.included);
    if(exclude)exclude.disabled=current.exporting||current.entries.every(e=>!e.included);
    modal.querySelectorAll('[data-ledger=types] input[type=checkbox]').forEach(box=>box.disabled=current.exporting);
    modal.querySelectorAll('.ledger-item input[type=checkbox]').forEach(box=>box.disabled=current.exporting);
    for(const control of modal.querySelectorAll('[data-ledger=format],.ledger-item textarea,.ledger-item input:not([type=checkbox]),.ledger-item select,.ledger-order button,.ledger-section-head button,.ledger-tensile-inner input,.ledger-tensile-inner select,.ledger-save')){if(current.exporting){if(control.dataset.ledgerWasDisabled===undefined)control.dataset.ledgerWasDisabled=String(control.disabled);control.disabled=true;}else if(control.dataset.ledgerWasDisabled!==undefined){control.disabled=control.dataset.ledgerWasDisabled==='true';delete control.dataset.ledgerWasDisabled;}}
  }
  function renderSelectionTypes(){
    if(!modal||!current)return;
    const host=modal.querySelector('[data-ledger=types]');if(!host)return;
    host.replaceChildren();
    for(const name of categoryNames()){
      const entries=current.entries.filter(e=>e.selectionType===name);
      const count=entries.filter(e=>e.included).length;
      const label=element('label','ledger-type-option'),checkbox=element('input');
      label.dataset.ledgerType=name;checkbox.type='checkbox';
      checkbox.checked=count>0;checkbox.indeterminate=count>0&&count<entries.length;
      checkbox.disabled=!!current.exporting;
      checkbox.setAttribute('aria-label',name+'を台帳に含める');
      checkbox.onchange=()=>setPhotoSelection(e=>e.selectionType===name,checkbox.checked,name+(checkbox.checked?'を選択':'を解除'));
      label.append(checkbox,element('span','',name+'　'+count+'/'+entries.length+'枚'));
      host.append(label);
    }
    updateSelectionControls();
  }
  function showModal(c){
    // Direct Ark editor entry bypasses the legacy drawing-list enhance() lifecycle.
    installStyles();
    cleanPreview();modal=element('div','ledger-overlay');const panel=element('div','ledger-panel');
    const bar=element('div','ledger-head'),heading=element('div');heading.append(element('h2','','写真台帳を作成'),element('small','',c.project.name+' / '+c.group.name+'（図面No.内の全PDF）'));
    bar.append(heading,button('閉じる',close,'ledger-close'));const count=element('div','ledger-summary');count.dataset.ledger='count';
    const note=element('p','ledger-note','変状名称ごとにExcelシートを分けます。元の写真・変状・同期情報は変更しません。');
    const formats=element('label','ledger-format'),formatTitle=element('strong','','出力書式');
    const formatSelect=element('select');formatSelect.dataset.ledger='format';formatSelect.setAttribute('aria-label','写真台帳の出力書式');
    for(const [value,label] of [['standard','標準'],['damage','損傷用'],['tensile','引張試験用'],['visual3','目視3連']]){const option=element('option','',label);option.value=value;formatSelect.append(option);}
    formatSelect.value=c.format;formatSelect.onchange=()=>{if(current?.exporting){formatSelect.value=c.format;return;}c.format=formatSelect.value;try{localStorage.setItem(FORMAT_KEY,c.format);}catch(_){}renderEntries();};
    formats.append(formatTitle,formatSelect);
    const picker=element('section','ledger-selection-picker');
    const pickerHeading=element('div','ledger-selection-header'),headingTitle=element('strong','','種類別に選択');
    const pickerHint=element('small','','チェックを外すとその種類の写真を一括解除。下の一覧では1枚ずつ選び直せます。');
    const bulk=element('div','ledger-bulk-actions');
    const selectAll=button('すべて選択',selectAllPhotos,'ledger-select-all');selectAll.dataset.ledger='select-all';
    const selectNone=button('すべて解除',selectNoPhotos,'ledger-select-none');selectNone.dataset.ledger='select-none';
    bulk.append(selectAll,selectNone);pickerHeading.append(headingTitle,bulk);
    const types=element('div','ledger-selection-types');types.dataset.ledger='types';
    picker.append(pickerHeading,pickerHint,types);
    const scroll=element('div','ledger-scroll'),list=element('div');list.dataset.ledger='list';scroll.append(list);
    const footer=element('div','ledger-footer'),stat=element('div','ledger-status');stat.dataset.ledger='status';
    const controls=element('div','ledger-controls');controls.append(button('下書き保存',saveDraft,'ledger-save'),button('Excel出力',exportLedger,'ledger-export'));controls.lastChild.dataset.ledger='export';const cancel=button('出力中止',()=>current?.abort?.abort(),'ledger-cancel');cancel.hidden=true;controls.append(cancel);
    footer.append(stat,controls);panel.append(bar,count,note,formats,picker,scroll,footer);modal.append(panel);document.body.append(modal);
    current=c;renderEntries();status(c.entries.every(e=>e.included)?'写真は全件選択されています。不要な写真を外してから出力できます。':'保存済みの写真選択を読み込みました。');
  }
  async function open(projectId,groupId){
    if(modal)return;
    if(!S?.ready){alert('保存先が準備できていません。再度開いてください。');return;}
    try{
      await S.settled();S.assertSafe();
      const project=workspace.projects.find(p=>p.id===projectId);if(!project)throw Error('案件が見つかりません');
      const group=root.SentlogDrawingGroups?.groupsForProject(project).find(g=>g.id===groupId);
      if(!group)throw Error('図面No.が見つかりません');
      const states={};for(const sheet of group.sheets){const raw=S.getItem(DATA_PREFIX+sheet.id);if(raw!=null){try{states[sheet.id]=JSON.parse(raw);}catch(_){throw Error('変状データを読み取れません：'+(sheet.sheetName||sheet.name));}}}
      const {entries,errors}=collect(group,states);
      if(errors.length)throw Error('写真台帳を作れません：'+errors.join(' / '));
      if(!entries.length)throw Error('この図面No.には登録写真がありません。');
      let selectedFormat='standard';try{const saved=localStorage.getItem(FORMAT_KEY);selectedFormat=['damage','tensile','visual3'].includes(saved)?saved:'standard';}catch(_){}
      const c={project,group,entries,format:selectedFormat,tensileDetails:{},groupOrder:[...new Set(entries.map(x=>x.type))],changed:false,exporting:false};
      for(const e of entries)e.groupName=group.name;
      loadDraft(c);initDamageRoles(c);showModal(c);
    }catch(e){alert(e?.message||String(e));}
  }
  function installStyles(){if(document.getElementById('sentlogPhotoLedgerStyle'))return;const style=element('style');style.id='sentlogPhotoLedgerStyle';style.textContent=`
    .ledger-overlay{position:fixed;inset:0;background:#111827ad;z-index:9999;display:flex;align-items:center;justify-content:center;padding:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
    .ledger-panel{width:min(900px,100%);height:min(94vh,970px);display:flex;flex-direction:column;background:white;border-radius:14px;box-shadow:0 10px 45px #0004;color:#111827;overflow:hidden}
    .ledger-head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:13px 16px;border-bottom:1px solid #d1d5db}.ledger-head h2{margin:0 0 4px;font-size:18px}.ledger-head small{font-size:12px;color:#6b7280}
    .ledger-summary{padding:11px 16px;background:#eff6ff;font-weight:700;font-size:13px}.ledger-note{padding:0 16px;margin:10px 0;color:#4b5563;font-size:12px}
    .ledger-selection-picker{padding:6px 16px 12px;border-top:1px solid #e5e7eb;border-bottom:1px solid #e5e7eb}.ledger-selection-header{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}.ledger-selection-header strong{font-size:13px}.ledger-selection-picker>small{display:block;color:#475569;font-size:11px;margin:3px 0 8px}
    .ledger-selection-types{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:6px;max-height:145px;overflow:auto}.ledger-type-option{display:flex;align-items:center;gap:8px;min-height:40px;padding:7px 9px;border:1px solid #cbd5e1;border-radius:8px;cursor:pointer;font-size:12px;background:white}.ledger-type-option:has(input:checked){background:#f0f9ff}.ledger-type-option input{width:19px;height:19px;flex:none;accent-color:#176a43}.ledger-bulk-actions{display:flex;gap:6px;flex-wrap:wrap}.ledger-bulk-actions button{min-height:40px;padding:8px 12px;border:1px solid #cbd5e1;border-radius:7px;background:#fff;color:#111827;font-size:12px;font-weight:600}.ledger-bulk-actions button:disabled{opacity:.5}
    .ledger-format{display:flex;align-items:center;gap:12px;padding:2px 16px 12px;font-size:13px}.ledger-format select{flex:1;max-width:240px;border:1px solid #9ca3af;border-radius:7px;padding:8px;color:#111827;background:white;font:inherit}.ledger-tensile-note{font-size:12px;color:#374151;line-height:1.55;background:#f8fafc;border:1px solid #e5e7eb;border-radius:7px;padding:8px;margin:10px 0}.ledger-tensile-record{border:1px solid #d1d5db;border-radius:8px;margin:9px 0;background:white}.ledger-tensile-record summary{font-size:13px;font-weight:700;cursor:pointer;padding:11px;line-height:1.45}.ledger-tensile-inner{border-top:1px solid #e5e7eb;padding:10px}.ledger-tensile-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.ledger-tensile-field{display:flex;flex-direction:column;gap:3px;font-size:12px;font-weight:600}.ledger-tensile-field input,.ledger-tensile-field select{box-sizing:border-box;width:100%;min-height:36px;border:1px solid #9ca3af;border-radius:5px;padding:5px 7px;font:inherit;font-weight:400;color:#111827;background:white}.ledger-tensile-photo-order{font-size:11px;color:#4b5563;margin-top:5px;word-break:break-all}.ledger-scroll{flex:1;overflow:auto;padding:0 16px 14px}.ledger-section{margin-bottom:16px;border:1px solid #d1d5db;border-radius:10px;overflow:hidden}
    .ledger-section-head{display:flex;align-items:center;gap:6px;background:#f3f4f6;padding:8px}.ledger-section-head strong{flex:1;font-size:14px}
    .ledger-item{display:flex;align-items:center;gap:10px;padding:9px;border-top:1px solid #e5e7eb}.ledger-item input[type=checkbox]{width:20px;height:20px;flex:none}.ledger-thumb,.ledger-missing{width:100px;height:75px;flex:none;object-fit:contain;background:#f1f5f9;border-radius:5px}.ledger-missing{display:grid;place-items:center;font-size:11px;color:#b91c1c}
    .ledger-detail{display:flex;flex:1;min-width:0;flex-direction:column;gap:3px}.ledger-detail b{font-size:13px}.ledger-detail small{font-size:11px;color:#4b5563}.ledger-detail textarea{width:100%;min-height:45px;resize:vertical;border:1px solid #d1d5db;border-radius:5px;padding:5px;font-size:12px}
    .ledger-visual3-fields{border:1px solid #d1d5db;border-radius:7px;margin-top:7px;background:#f8fafc}.ledger-visual3-fields summary{font-size:12px;font-weight:700;padding:8px;cursor:pointer}.ledger-visual3-field{display:flex;flex-direction:column;gap:3px;padding:5px 8px;font-size:11px;font-weight:600;color:#374151}.ledger-visual3-field input,.ledger-visual3-field textarea{box-sizing:border-box;width:100%;min-height:34px;padding:5px 7px;border:1px solid #9ca3af;border-radius:5px;font:inherit;font-size:12px;font-weight:400;color:#111827;background:white}
    .ledger-visual3-limit{font-size:11px;line-height:1.5;margin:0;padding:0 8px 6px;color:#475569}.ledger-comment-review{margin-top:7px;padding:9px;border:1px solid #d97706;border-radius:7px;background:#fffbeb;font-size:12px;line-height:1.5}.ledger-comment-review p{margin:5px 0}.ledger-comment-review summary{cursor:pointer;font-weight:600;padding:3px 0}.ledger-comment-text{white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto}.ledger-comment-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:7px}.ledger-comment-actions button{min-height:40px;padding:6px 10px;border:1px solid #b45309;border-radius:6px;background:white;color:#78350f;font-size:12px}
    .ledger-order{display:flex;flex-direction:column;gap:3px}.ledger-order button,.ledger-small{padding:4px 8px;font-size:12px}
    .ledger-damage-role-wrap{display:flex;flex-wrap:wrap;align-items:center;gap:7px;font-size:11px;color:#475569}.ledger-damage-role{padding:5px 8px;border:1px solid #9ca3af;background:white;border-radius:6px;font-size:12px;max-width:190px;min-height:36px}.ledger-damage-role:disabled{opacity:.5}
    .ledger-footer{border-top:1px solid #d1d5db;padding:10px 16px}.ledger-status{min-height:22px;font-size:12px;word-break:break-word}.ledger-controls{display:flex;justify-content:flex-end;gap:8px;margin-top:8px}.ledger-export{background:#176a43;color:white;border-color:#176a43}.ledger-download-ready{display:inline-flex;align-items:center;justify-content:center;border:1px solid #176a43;background:#eaf7ef;color:#155d3b;text-decoration:none;border-radius:7px;padding:9px 12px;font-size:12px;font-weight:700;min-height:40px}
    @media(max-width:600px){.ledger-overlay{padding:0}.ledger-panel{height:100dvh;border-radius:0}.ledger-thumb,.ledger-missing{width:65px;height:56px}.ledger-item{gap:6px;padding:6px}.ledger-scroll{padding:0 8px 12px}.ledger-head{padding:10px}.ledger-section-head strong{font-size:12px}.ledger-footer{padding:8px}.ledger-detail small{font-size:10px}.ledger-tensile-grid{grid-template-columns:1fr}}`;
    document.head.append(style);
  }
  function enhance(){
    installStyles();const project=typeof getProject==='function'?getProject():null;if(!project)return;
    document.querySelectorAll('#drawingsGrid .manager-card[data-drawing-group-id]').forEach(card=>{
      if(card.querySelector('[data-ledger-button]'))return;
      const actions=card.querySelector('.drawing-group-actions');if(!actions)return;
      const id=card.dataset.drawingGroupId;
      const btn=button('写真台帳（Excel）',e=>{e?.stopPropagation?.();open(project.id,id);},'ledger-open');btn.dataset.ledgerButton='1';
      btn.onpointerdown=e=>e.stopPropagation();btn.onkeydown=e=>e.stopPropagation();btn.addEventListener('click',e=>e.stopPropagation());actions.prepend(btn);
    });
  }
  const oldRender=typeof renderDrawings==='function'?renderDrawings:null;
  if(oldRender)renderDrawings=function(){const result=oldRender.apply(this,arguments);enhance();return result;};
  Promise.resolve(root.sentlogAppReady).then(()=>{if(typeof currentView!=='undefined'&&currentView==='drawings')enhance();}).catch(e=>console.warn('Photo ledger mount',e));
  root.SentlogPhotoLedger={...pure,open,enhance};
})(typeof globalThis!=='undefined'?globalThis:this);
