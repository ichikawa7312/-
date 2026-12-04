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
              if (name==='ark_retirements' && row.kind!=='case') {
                const own=r=>r.owner_id===owner;
                const target=r=>own(r) && r.project_id===row.project_id && r.kind===row.kind && r.digest===row.digest;
                const assets=table('ark_attachments'), claims=table('ark_file_claims');
                if (!assets.some(target)) return {error:Error('ARK_ORIGINAL_NOT_FOUND')};
                for (const collection of [assets,claims]) {
                  const pos=collection.findIndex(target);
                  if (pos>=0) collection.splice(pos,1);
                }
                if (![...assets,...claims].some(r=>own(r) && r.digest===row.digest))
                  table('ark_purgeable_files').push({owner_id:owner,digest:row.digest});
              }
              rows.push({...structuredClone(row),list_seq:++sequence,server_seq:sequence,row_id:crypto.randomUUID()});
            }
            return {data:null};
          },
          delete() {
            const filters=[r=>r.owner_id===owner];
            return {eq(k,v){filters.push(r=>r[k]===v);return this;},then(ok,fail){
              for(let i=rows.length-1;i>=0;i--) if(filters.every(f=>f(rows[i]))) rows.splice(i,1);
              return Promise.resolve({data:null}).then(ok,fail);
            }};
          },
          select() {
            const filters = [r => r.owner_id === owner];
            let key, limit=Infinity;
            return {
              eq(k,v) { filters.push(r=>r[k]===v); return this; },
              async maybeSingle(){const result=await this; return {data:result.data[0]||null};},
              contains(k,values){filters.push(r=>values.every(v=>r[k].some(x=>Object.keys(v).every(p=>x[p]===v[p]))));return this;},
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
        async list(dir,{offset=0,limit}) {
          const prefix = dir+'/';
          const names = [...blobs.keys()].filter(k=>k.startsWith(prefix)).map(k=>k.slice(prefix.length)).sort();
          return {data:names.slice(offset,offset+limit).map(name=>({name}))};
        },
        async remove(paths) {
          for(const path of paths) {
            if (!path.startsWith(owner+'/') || !table('ark_purgeable_files').some(r=>r.owner_id===owner && r.digest===path.split('/')[1])) return {error:Error('not approved')};
            blobs.delete(path);
          }
          return {data:[]};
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
