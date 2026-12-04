export const PREVIEW_LONG_EDGE = 1600;
export const PREVIEW_MAX_BYTES = 400 * 1024;

function canvasFor(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function drawOn(canvas, source) {
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('軽量写真を作るための描画領域が不足しています。');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
}

function encodeJpeg(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob?.size && blob.type === 'image/jpeg') resolve(blob);
      else reject(new Error('軽量写真をJPEGに変換できませんでした。'));
    }, 'image/jpeg', quality);
  });
}

function releaseCanvas(canvas) {
  if (canvas) canvas.width = canvas.height = 1;
}

async function renderPreview(file) {
  if (!(file instanceof Blob) || !file.size) throw new Error('空の写真は取り込めません。');
  const image = new Image();
  const url = URL.createObjectURL(file);
  let raster;
  try {
    try {
      // The element decoder applies EXIF orientation. The JPEG encoder writes
      // the displayed pixels, so receivers do not need the source EXIF tag.
      image.decoding = 'async';
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new Error('この端末では写真を読み取れません。JPEGまたはPNGを選んでください。'));
        image.src = url;
      });
      const width = image.naturalWidth;
      const height = image.naturalHeight;
      if (!(width > 0 && height > 0)) throw new Error('写真の寸法を確認できません。');
      const scale = Math.min(1, PREVIEW_LONG_EDGE / Math.max(width, height));
      raster = canvasFor(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
      drawOn(raster, image);
    } finally {
      image.onload = image.onerror = null;
      image.removeAttribute('src');
      URL.revokeObjectURL(url);
    }

    let result = await encodeJpeg(raster, 0.78);
    while (result.size > PREVIEW_MAX_BYTES) {
      const edge = Math.max(raster.width, raster.height);
      if (edge <= 256) throw new Error('軽量写真を容量内に変換できませんでした。');
      const ratio = Math.max(256 / edge, Math.min(0.8, Math.sqrt(PREVIEW_MAX_BYTES / result.size) * 0.92));
      const next = canvasFor(Math.max(1, Math.round(raster.width * ratio)), Math.max(1, Math.round(raster.height * ratio)));
      try {
        drawOn(next, raster);
      } catch (error) {
        releaseCanvas(next);
        throw error;
      }
      releaseCanvas(raster);
      raster = next;
      result = await encodeJpeg(raster, 0.75);
    }
    return result;
  } finally {
    releaseCanvas(raster);
  }
}

let lastPreview = Promise.resolve();
export function createPreview(file) {
  // Decode one original per window at a time, including multi-selection.
  const next = lastPreview.then(() => renderPreview(file));
  lastPreview = next.then(() => undefined, () => undefined);
  return next;
}

function validIdentity(expected) {
  return expected && ['owner', 'projectId', 'photoId'].every(key =>
    typeof expected[key] === 'string' && expected[key].length > 0) &&
    /^[a-f0-9]{64}$/.test(expected.hash) && Number.isSafeInteger(expected.bytes) && expected.bytes > 0;
}

// `readBack` is a fresh read from the destination after its write/close.
// `hashBlob` is the app's incrementally computed SHA-256 helper.
export async function verifyPhotoCopy(expected, readBack, destination, hashBlob) {
  if (!validIdentity(expected) || !['pc', 'cloud'].includes(destination)) {
    throw new Error('写真原本の照合先を特定できません。');
  }
  if (!(readBack instanceof Blob) || readBack.size !== expected.bytes ||
      await hashBlob(readBack) !== expected.hash) {
    throw new Error('保存先の写真が原本と一致しません。');
  }
  const {owner, projectId, photoId, hash, bytes} = expected;
  return {owner, projectId, photoId, hash, bytes, destination, verifiedAt: Date.now()};
}

export function canReleaseOriginal({source, expected, receipt, approved} = {}) {
  if (approved !== true || !validIdentity(expected) || !receipt) return false;
  const required = source === 'device' ? 'cloud' : source === 'cloud' ? 'pc' : null;
  if (!required || receipt.destination !== required || !(receipt.verifiedAt > 0)) return false;
  return ['owner', 'projectId', 'photoId', 'hash', 'bytes'].every(key => receipt[key] === expected[key]);
}
