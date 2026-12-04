// In-memory PostgREST and immutable object-store boundary for two independent
// IndexedDB clients. SQL permissions and constraints are tested separately.
export function isolatedService() {
  const tables = new Map();
  const blobs = new Map();
  let sequence = 0;
  function table(name) {
    if (!tables.has(name)) tables.set(name,[]);
    return tables.get(name);
  }
  function client(owner) {
    return {
      from(name) {
        const rows = table(name);
        return {
          async upsert(row, options) {
            if (owner !== row.owner_id) return {error:Error('wrong owner')};
            const keys = options.onConflict.split(',');
            if (!rows.some(r => keys.every(k => r[k] === row[k]))) {
              rows.push({...structuredClone(row),list_seq:++sequence,server_seq:sequence,row_id:crypto.randomUUID()});
            }
            return {data:null};
          },
          select() {
            const filters = [r => r.owner_id === owner];
            let key, limit=Infinity;
            return {
              eq(k,v) { filters.push(r=>r[k]===v); return this; },
              gt(k,v) { filters.push(r=>r[k]>v); return this; },
              order(k) { key=k; return this; },
              limit(n) { limit=n; return this; },
              then(ok,fail) {
                const found = rows.filter(r=>filters.every(f=>f(r)));
                found.sort((a,b)=>a[key]<b[key]?-1:a[key]>b[key]?1:0);
                return Promise.resolve({data:structuredClone(found.slice(0,limit))}).then(ok,fail);
              }
            };
          }
        };
      },
      storage:{from() {return {
        async list(dir,{offset,limit}) {
          const prefix = dir+'/';
          const names = [...blobs.keys()].filter(k=>k.startsWith(prefix)).map(k=>k.slice(prefix.length)).sort();
          return {data:names.slice(offset,offset+limit).map(name=>({name}))};
        },
        async upload(path,file) {
          if (!path.startsWith(owner+'/') || blobs.has(path)) return {error:Error('not allowed')};
          blobs.set(path,file); return {data:{path}};
        },
        async download(path) {
          return path.startsWith(owner+'/') && blobs.has(path) ? {data:blobs.get(path)} : {error:Error('missing file')};
        }
      };}}
    };
  }
  return {client};
}
