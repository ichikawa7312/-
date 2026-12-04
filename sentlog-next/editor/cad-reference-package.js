/* Only IMAGEDEF paths in an exported copy may change. Keep source bytes,
 * Japanese code page, image placement, layers, comments and line endings. */
(function (root) {
  'use strict';
  const common = typeof module === 'object' && module.exports;
  const cad = common ? require('./dxf-core.js') : root.SentlogDxfCore;
  const raster = common ? require('./dxf-raster-core.js') : root.SentlogDxfRasterCore;
  const output = common ? require('./drawing-export-core.js') : root.SentlogDrawingExportCore;
  const enc = new TextEncoder();
  const extensions = new Map([['image/tiff','tif'],['image/x-tiff','tif'],['image/png','png'],['image/jpeg','jpg'],['image/webp','webp']]);

  async function create(bytes, name, readFile) {
    const references = raster.parse(bytes).references;
    if (!references.length) throw Error('このDXFに参照画像はありません。');
    const images = new Map();
    for (const ref of references) {
      if (!/^[0-9A-F]+$/i.test(ref.handle)) throw Error('参照画像の番号を確認できません。');
      const blob = await readFile(ref.handle);
      if (!(blob instanceof Blob) || !blob.size)
        throw Error('参照画像を取り込んでください：'+(ref.fileName || ref.handle));
      const suffix = extensions.get(blob.type.toLowerCase()) ||
        /\.(tiff?|png|jpe?g|webp)$/i.exec(blob.name || ref.fileName)?.[1]?.toLowerCase();
      if (!suffix) throw Error('参照画像の形式を判定できません：'+ref.fileName);
      // ASCII names resolve on older CAD code pages and cannot escape the folder.
      images.set(ref.handle, {name:'image-'+ref.handle+'.'+suffix, blob});
    }
    const ranges = [];
    for (const record of cad.scan(bytes).records) {
      if (record.section !== 'OBJECTS' || record.type !== 'IMAGEDEF') continue;
      const key = record.tags.find(tag=>tag.code===5)?.value.toUpperCase();
      const file = images.get(key);
      const path = record.tags.find(tag=>tag.code===1);
      if (path && file) ranges.push({start:path.valueStart,end:path.valueEnd,name:file.name});
    }
    const parts = [];
    let start = 0;
    for (const range of ranges) {
      parts.push(bytes.subarray(start,range.start), enc.encode(range.name));
      start = range.end;
    }
    parts.push(bytes.subarray(start));
    return output.zip([{name,blob:new Blob(parts,{type:'application/dxf'})},...images.values()]);
  }
  if (common) module.exports={create};
  else root.ArkCadReferencePackage={create};
})(typeof window==='undefined'?globalThis:window);
