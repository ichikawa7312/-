import { sha256 } from './supabase-client.js';

export const PART = 4 * 1024 * 1024;

export async function digestFile(blob) {
  const digest = sha256.create();
  for (let start = 0; start < blob.size; start += PART) {
    digest.update(new Uint8Array(await blob.slice(start, start + PART).arrayBuffer()));
  }
  return Array.from(digest.digest(), value => value.toString(16).padStart(2, '0')).join('');
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('端末への保存が中断されました。'));
  });
}

export class DeviceStore {
  constructor(owner = '', factory = indexedDB) {
    this.owner = owner;
    this.factory = factory;
  }

  open() {
    if (this.connection) return this.connection;
    this.connection = new Promise((resolve, reject) => {
      const name = this.owner ? 'arukulog-account-' + this.owner : 'sentlog-next-lab-v1';
      const req = this.factory.open(name, 2);
      req.onupgradeneeded = event => {
        const db = req.result;
        if (event.oldVersion === 0) {
          db.createObjectStore('projects', { keyPath: 'id' });
          const entries = db.createObjectStore('attachments', { keyPath: ['project','kind','hash'] });
          entries.createIndex('project', 'project');
          db.createObjectStore('files');
        }
        db.createObjectStore('queue', { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); this.connection = null; };
        resolve(db);
      };
      req.onerror = () => { this.connection = null; reject(req.error); };
    });
    return this.connection;
  }

  async read(storeName, read) {
    const db = await this.open();
    return result(read(db.transaction(storeName).objectStore(storeName)));
  }

  projects() { return this.read('projects', store => store.getAll()); }
  attachments(id) { return this.read('attachments', store => store.index('project').getAll(id)); }
  fileFor(hash) { return this.read('files', store => store.get(hash)); }
  hasFile(hash) { return this.read('files', store => store.count(hash)); }
  pending() { return this.read('queue', store => store.getAll()); }

  async acknowledge(key) {
    const tx = (await this.open()).transaction('queue', 'readwrite');
    tx.objectStore('queue').delete(key);
    return committed(tx);
  }

  async createProject(name) {
    const data = { id: crypto.randomUUID(), name: name.trim(), created: Date.now() };
    await this.storeProject(data);
    return data;
  }

  async storeProject(data) {
    const tx = (await this.open()).transaction(['projects','queue'], 'readwrite');
    const projects = tx.objectStore('projects');
    const lookup = projects.getKey(data.id);
    lookup.onsuccess = () => {
      if (lookup.result !== undefined) return;
      projects.add(data);
      if (this.owner) tx.objectStore('queue').add({key:'0/' + data.id,type:'project',data});
    };
    await committed(tx);
    return data;
  }

  async attach(project, kind, file, original) {
    const hash = await digestFile(file);
    if (original && original.hash !== hash) throw new Error('取り込み元の原本を照合できませんでした。');
    const data = { project, kind, hash, name: original?.name ?? file.name, bytes: file.size,
      mime: file.type, created: original?.created ?? Date.now() };
    const tx = (await this.open()).transaction(['files','attachments','queue'], 'readwrite');
    const files = tx.objectStore('files');
    const entries = tx.objectStore('attachments');
    const key = [project, kind, hash];
    let added = false;
    const lookup = entries.getKey(key);
    lookup.onsuccess = () => {
      const cached = files.getKey(hash);
      cached.onsuccess = () => {
        if (cached.result === undefined) files.add(file, hash);
      };
      if (lookup.result !== undefined) return;
      entries.add(data);
      if (this.owner) tx.objectStore('queue').add({key: '1/' + key.join('/'), type: 'attachment', data});
      added = true;
    };
    await committed(tx);
    return added;
  }

  async receive(storeName, rows) {
    if (!rows.length) return;
    const tx = (await this.open()).transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    for (const row of rows) {
      const key = storeName === 'projects' ? row.id : [row.project, row.kind, row.hash];
      const lookup = store.getKey(key);
      lookup.onsuccess = () => { if (lookup.result === undefined) store.add(row); };
    }
    await committed(tx);
  }

  async cacheFile(hash, blob) {
    const tx = (await this.open()).transaction('files', 'readwrite');
    const store = tx.objectStore('files');
    const lookup = store.getKey(hash);
    lookup.onsuccess = () => { if (lookup.result === undefined) store.add(blob, hash); };
    await committed(tx);
  }
}
