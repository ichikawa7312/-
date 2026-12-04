import { createWriter } from './pc-archive-zip.js';

const sheetsNS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const docNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageNS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const xlsxType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const xmlHead = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function xml(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Inline strings keep names, leading zeroes and comments literal in Excel.
function worksheet(rows, widths) {
  const columns = widths.map((width, i) => `<col min="${i+1}" max="${i+1}" width="${width}" customWidth="1"/>`).join('');
  const output = [xmlHead, `<worksheet xmlns="${sheetsNS}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${columns}</cols><sheetData>`];
  let rowNumber = 0;
  for (const cells of rows) {
    rowNumber += 1;
    if (rowNumber > 1048576) throw new Error('Excelの行数上限を超えました。調査記録のJSONを確認してください。');
    output.push(`<row r="${rowNumber}">`);
    cells.forEach((value,i) => {
      const ref = String.fromCharCode(65+i) + rowNumber;
      const text = String(value ?? '');
      // Excel caps the number of characters in a cell. Complete records are retained in the adjacent JSON.
      const valueText = text.length > 32767 ? text.slice(0,32745) + '…（全文は調査記録JSON）' : text;
      output.push(`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(valueText)}</t></is></c>`);
    });
    output.push('</row>');
  }
  output.push('</sheetData></worksheet>');
  return new Blob(output, {type:'application/xml'});
}

function* recordRows(records) {
  yield ['図面','記録ID','種類','番号','ひび割れ幅','コメント','写真ID','記録項目'];
  function* walk(record, drawing) {
    const state = record?.state ?? record;
    const name = record?.drawingName ?? state?.fileName ?? record?.drawing ?? drawing;
    if (Array.isArray(state?.shapes)) {
      for (const shape of state.shapes) yield* walk(shape, name);
      return;
    }
    if (!record || typeof record !== 'object') { yield [name,'','','','','','',String(record ?? '')]; return; }
    const photos = Array.isArray(state.photos) ? state.photos.map(photo=> typeof photo === 'string' ? photo : photo.id ?? '').join('\n') : '';
    const comments = Array.isArray(state.comments) ? state.comments.map(c=> typeof c === 'string' ? c : c.text ?? c.value ?? '').join('\n') : (state.comment ?? state.memo ?? '');
    yield [name, record.id ?? state.id, state.damageName ?? state.damage ?? state.type ?? state.kind, state.label ?? state.typeNo ?? state.no, state.crackWidth ?? state.widthMm, comments, photos, JSON.stringify(record)];
  }
  for (const record of records) yield* walk(record,'');
}

function* inventoryRows(project, assets) {
  yield ['案件','区分','元のファイル名','フォルダー','PCのファイル名','バイト数','SHA-256','保存状態'];
  for (const f of assets) yield [project.name,f.label,f.name,f.folder,f.filename,f.bytes,f.hash,f.status];
}

export async function createArchiveWorkbook(project, records, assets, signal) {
  const names = ['調査記録','保存ファイル'];
  const types = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${names.map((_,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`;
  const workbook = `<workbook xmlns="${sheetsNS}" xmlns:r="${docNS}"><sheets>${names.map((n,i)=>`<sheet name="${n}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('')}</sheets></workbook>`;
  const rels = (targets) => `<Relationships xmlns="${packageNS}">${targets.map(([type,target],i)=>`<Relationship Id="rId${i+1}" Type="${docNS}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
  const entries = [
    ['[Content_Types].xml',types], ['_rels/.rels',rels([['officeDocument','xl/workbook.xml']])],
    ['xl/workbook.xml',workbook],['xl/_rels/workbook.xml.rels',rels(names.map((_,i)=>['worksheet',`worksheets/sheet${i+1}.xml`]))],
    ['xl/worksheets/sheet1.xml',worksheet(recordRows(records),[30,36,18,12,14,48,30,82])],
    ['xl/worksheets/sheet2.xml',worksheet(inventoryRows(project,assets),[30,16,42,20,54,15,66,25])]
  ];
  const parts=[];
  const writer = createWriter({write:part=>{parts.push(part);},signal});
  for (const [path, payload] of entries) {
    const blob = payload instanceof Blob ? payload : new Blob([xmlHead,payload]);
    // A stable local date makes repeat exports byte-identical even across machines or time zones.
    await writer.add({path,blob,modifiedAt:new Date(2000,0,1,12).getTime()});
  }
  await writer.close();
  return new Blob(parts,{type:xlsxType});
}
