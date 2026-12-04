const DB_NAME = 'sentlog-next-lab-v1';
let connection;

export function openStore() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('projects', { keyPath: 'id' });
        const attachments = db.createObjectStore('attachments', { keyPath: ['project', 'kind', 'hash'] });
        attachments.createIndex('project', 'project');
        db.createObjectStore('files');
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); connection = undefined; };
        resolve(db);
      };
      req.onerror = () => { connection = undefined; reject(req.error); };
    });
  }
  return connection;
}

function completed(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('保存が中断されました。'));
  });
}

async function read(source, key) {
  return new Promise((resolve, reject) => {
    const req = source(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function projects() {
  const db = await openStore();
  const store = db.transaction('projects').objectStore('projects');
  return read(() => store.getAll());
}

export async function createProject(name) {
  const project = { id: crypto.randomUUID(), name, created: Date.now() };
  const db = await openStore();
  const tx = db.transaction('projects', 'readwrite');
  tx.objectStore('projects').add(project);
  await completed(tx);
  return project;
}

export async function attachments(project) {
  const db = await openStore();
  const index = db.transaction('attachments').objectStore('attachments').index('project');
  return read(() => index.getAll(project));
}

export async function fileFor(hash) {
  const db = await openStore();
  const store = db.transaction('files').objectStore('files');
  return read(() => store.get(hash));
}

export async function attach(project, kind, file) {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  const db = await openStore();
  const tx = db.transaction(['files', 'attachments'], 'readwrite');
  const files = tx.objectStore('files');
  const entries = tx.objectStore('attachments');
  const key = [project, kind, hash];
  let added = false;
  const existing = entries.getKey(key);
  existing.onsuccess = () => {
    if (existing.result !== undefined) return;
    const stored = files.getKey(hash);
    stored.onsuccess = () => {
      if (stored.result === undefined) files.add(file, hash);
      entries.add({ project, kind, hash, name: file.name, created: Date.now() });
      added = true;
    };
  };
  await completed(tx);
  return added;
}
