import { sha256 } from '@noble/hashes/sha2.js';

export const version = 1;
export const chunkBytes = 2 * 1024 * 1024;

// A repeated loader or two callers must share the same byte-read queue.
// Only a running job may own an ArrayBuffer; cancelled jobs retain their
// position until any already-started read has settled.
const queueKey = Symbol.for('sentlog.blob-sha256.queue.v1');
if (!globalThis[queueKey]) {
  Object.defineProperty(globalThis, queueKey, { value: { tail: Promise.resolve() } });
}
const queue = globalThis[queueKey];
// A pagehide listener attached by a job is too late for jobs created by
// asynchronous teardown callbacks AFTER pagehide. Fence the whole document,
// including new callers and repeated script loads, until a genuine pageshow.
if (!queue.lifecycleInstalled) {
  queue.lifecycleInstalled = true;
  queue.pageHidden = false;
  globalThis.addEventListener?.('pagehide', () => { queue.pageHidden = true; }, true);
  globalThis.addEventListener?.('pageshow', () => { queue.pageHidden = false; }, true);
  // Fence callbacks even if no digest was active when navigation began.
  globalThis.addEventListener?.('beforeunload', () => {
    if (queue.navigationPending) return;
    queue.navigationPending = true;
    setTimeout(() => { queue.navigationPending = false; }, 0);
  }, true);
}
const hex = bytes => Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
const failure = (code, message, name = 'Error') => Object.assign(new Error(message), { code, name });

export function digest(blob, options = {}) {
  const { crypto = globalThis.crypto, validate = () => {}, signal } = options;
  const size = blob?.size;
  if (!Number.isSafeInteger(size) || size < 0 || typeof blob?.arrayBuffer !== 'function' ||
    typeof blob?.slice !== 'function' || typeof validate !== 'function' ||
    signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    return Promise.reject(failure('BLOB_HASH_CONFIG', 'ファイル内容を照合する方法を確認できません'));
  }
  let pageEnded = false;
  let cancelRead;
  function check() {
    if (queue.pageHidden || queue.navigationPending || globalThis.document?.visibilityState === 'hidden' || pageEnded || signal?.aborted) throw failure('BLOB_HASH_ABORTED', 'ファイル内容の照合を中止しました', 'AbortError');
    const result = validate();
    if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {});
    if (result === false || result && typeof result.then === 'function') {
      throw failure('BLOB_HASH_CONTEXT', '内容照合中に対象が変わりました。元のファイルを保持しています');
    }
    if (blob.size !== size) throw failure('BLOB_HASH_CHANGED', '照合中にファイルの容量が変わりました');
  }
  // In a browser an in-flight native Blob.arrayBuffer() cannot be cancelled.
  // A reload can invalidate its backing Blob URL before the read settles.
  // Use FileReader for native Blobs, with the same bounded read queue.
  function readBytes(part) {
    check();
    if (typeof FileReader !== 'function' || typeof Blob !== 'function' || !(part instanceof Blob)) return part.arrayBuffer();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      let done = false;
      const complete = (error, bytes) => {
        if (done) return;
        done = true;
        cancelRead = undefined;
        reader.onload = reader.onerror = reader.onabort = null;
        if (error) reject(error); else resolve(bytes);
      };
      const interrupted = () => failure('BLOB_HASH_ABORTED', 'ファイル内容の照合を中止しました', 'AbortError');
      cancelRead = () => {
        try { if (reader.readyState === 1) reader.abort(); } catch { return; }
        complete(interrupted());
      };
      reader.onload = () => complete(null, reader.result);
      reader.onerror = () => complete(reader.error || failure('BLOB_HASH_READ', 'ファイルの読み取りに失敗しました'));
      reader.onabort = () => complete(interrupted());
      try { reader.readAsArrayBuffer(part); } catch (error) { complete(error); }
    });
  }
  try { check(); } catch (error) { return Promise.reject(error); }

  const before = queue.tail;
  let release;
  queue.tail = new Promise(resolve => { release = resolve; });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error); else resolve(value);
    };
    const abort = () => {
      finish(failure('BLOB_HASH_ABORTED', 'ファイル内容の照合を中止しました', 'AbortError'));
      cancelRead?.();
    };
    const onPageHide = () => {
      pageEnded = true;
      abort();
    };
    // WebKit may invalidate a native Blob URL before pagehide during reload.
    // Cancel active and queued reads at beforeunload as an earlier fence.
    // If navigation is cancelled, allow fresh jobs on the next task; the
    // interrupted jobs must never resume, and pagehide remains authoritative.
    const onBeforeUnload = onPageHide;
    // Mobile WebKit can suspend the document before pagehide or beforeunload.
    // Never accept a hash started in an earlier visibility interval.
    const onVisibilityChange = () => {
      if (globalThis.document?.visibilityState === 'hidden') onPageHide();
    };
    globalThis.document?.addEventListener?.('visibilitychange', onVisibilityChange, true);
    globalThis.addEventListener?.('beforeunload', onBeforeUnload, { once: true, capture: true });
    globalThis.addEventListener?.('pagehide', onPageHide, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    // Queue-tail rejection is contained so an interrupted job cannot prevent
    // a later independent file from being verified.
    Promise.resolve(before).catch(() => {}).then(async () => {
      let hasher;
      try {
        check();
        if (size <= chunkBytes) {
          if (typeof crypto?.subtle?.digest !== 'function') {
            throw failure('BLOB_HASH_UNAVAILABLE', 'ファイル内容の照合機能を利用できません');
          }
          let bytes = await readBytes(blob);
          check();
          if (Object.prototype.toString.call(bytes) !== '[object ArrayBuffer]' || bytes.byteLength !== size) {
            throw failure('BLOB_HASH_BYTES', 'ファイルの読取り容量が一致しません');
          }
          const result = await crypto.subtle.digest('SHA-256', bytes);
          bytes = null;
          check();
          finish(null, hex(new Uint8Array(result)));
          return;
        }
        hasher = sha256.create();
        for (let offset = 0; offset < size; offset += chunkBytes) {
          check();
          const end = Math.min(size, offset + chunkBytes);
          let part = blob.slice(offset, end);
          if (part?.size !== end - offset || typeof part.arrayBuffer !== 'function') {
            throw failure('BLOB_HASH_BYTES', '分割したファイルの読取り容量が一致しません');
          }
          let bytes = await readBytes(part);
          check();
          if (Object.prototype.toString.call(bytes) !== '[object ArrayBuffer]' || bytes.byteLength !== end - offset) {
            throw failure('BLOB_HASH_BYTES', '分割したファイルの読取り容量が一致しません');
          }
          hasher.update(new Uint8Array(bytes));
          bytes = null;
          part = null;
          // Yield a task, including after the last chunk, so UI/cancellation
          // can run before the digest is accepted. No whole-file buffer exists.
          await new Promise(resolveYield => setTimeout(resolveYield, 0));
          check();
        }
        const result = hasher.digest();
        check();
        finish(null, hex(result));
      } catch (error) {
        finish(error);
      } finally {
        hasher?.destroy();
        signal?.removeEventListener('abort', abort);
        globalThis.document?.removeEventListener?.('visibilitychange', onVisibilityChange, true);
        globalThis.removeEventListener?.('beforeunload', onBeforeUnload, true);
        globalThis.removeEventListener?.('pagehide', onPageHide, true);
        release();
      }
    });
  });
}
