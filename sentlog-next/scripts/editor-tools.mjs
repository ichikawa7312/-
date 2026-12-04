import { readFile, writeFile } from 'node:fs/promises';
import { transform } from 'esbuild';

// Several tools decorate functions installed by earlier scripts. The export
// renderer has a smaller set of tools and its own installation order.
const orders = {
  editor: [
    'pdf-quality', 'image-quality', 'dimension-text', 'crack-width',
    'field-records', 'drawing-groups', 'dimension-lines', 'shape-dimensions',
    'line-lengths', 'phone-runtime', 'inspector-interaction', 'label-settings',
    'shape-move', 'polygon-dimensions', 'damage-catalog', 'toolbar-icons',
    'damage-styles', 'label-colors', 'photo-display-order', 'drawing-memos',
    'dxf-core', 'dxf-raster-core', 'dxf', 'dxf-raster',
    'drawing-export-core', 'drawing-export', 'cad-reference-package', 'photo-ledger-stream',
    'photo-ledger', 'photo-ledger-damage', 'photo-ledger-visual3', 'photo-ledger-tensile',
    'display-filter-core', 'display-filter', 'auto-trace-core', 'auto-trace-album',
    'auto-trace', 'photo-viewer', 'continuous-camera', 'field-controls', 'phone-commands',
  ],
  export: [
    'pdf-quality', 'dimension-text', 'crack-width', 'field-records',
    'dimension-lines', 'shape-dimensions', 'line-lengths', 'polygon-dimensions',
    'damage-catalog', 'toolbar-icons', 'damage-styles', 'label-colors',
    'label-settings', 'drawing-memos', 'dxf-core', 'dxf-raster-core',
    'dxf', 'dxf-raster', 'drawing-export-core', 'display-filter-core',
  ],
};
const names = [...new Set(Object.values(orders).flat())];
export const packedScripts = new Set(names.map(name => 'editor/' + name + '.js'));

export async function buildEditorTools(root) {
  const wrappers = await Promise.all(names.map(async name => {
    const source = await readFile(new URL('editor/' + name + '.js', root), 'utf8');
    return JSON.stringify(name) + ': () => {\n' + source + '\n}';
  }));
  const bundle = `(() => {
    const tools = {${wrappers.join(',\n')}};
    const order = ${JSON.stringify(orders)}[document.currentScript.dataset.mode];
    for (const name of order) {
      try { tools[name](); }
      catch (error) {
        if (window.reportError) window.reportError(error);
        else console.error(name, error);
      }
    }
  })();`;
  const { code } = await transform(bundle, { minifyWhitespace: true, legalComments: 'inline' });
  await writeFile(new URL('editor/field-tools.js', root), code);
}
