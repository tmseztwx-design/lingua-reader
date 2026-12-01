import {DatabaseSync} from 'node:sqlite';
import {readFileSync,existsSync,mkdirSync,writeFileSync,renameSync,rmSync,readdirSync} from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

export function sqliteBinding(filename=':memory:'){
  const db=new DatabaseSync(filename);db.exec('PRAGMA foreign_keys=ON');
  const convert=args=>args.map(value=>typeof value==='boolean'?Number(value):value);
  const statement=(sql,args=[])=>({sql,args,
    bind(...values){return statement(sql,convert(values));},
    async first(column){const row=db.prepare(sql).get(...args);return row?(column?row[column]:{...row}):null;},
    async all(){return {success:true,results:db.prepare(sql).all(...args).map(row=>({...row}))};},
    async run(){const result=db.prepare(sql).run(...args);return {success:true,meta:{changes:Number(result.changes)}};}
  });
  return {raw:db,prepare:sql=>statement(sql),async batch(statements){db.exec('BEGIN IMMEDIATE');try{const result=[];for(const s of statements){const data=db.prepare(s.sql).run(...s.args);result.push({success:true,meta:{changes:Number(data.changes)}});}db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}};
}
export function diskBucket(root){
  mkdirSync(root,{recursive:true});const locate=key=>{const file=path.resolve(root,key);if(!file.startsWith(path.resolve(root)+path.sep))throw new Error('Invalid object key');return file;};
  const sha=buffer=>createHash('sha256').update(buffer).digest('hex');
  const head=key=>{const file=locate(key);if(!existsSync(file))return null;const meta=JSON.parse(readFileSync(file+'.meta.json','utf8'));return {key,size:meta.size,httpEtag:'"'+meta.etag+'"',httpMetadata:meta.httpMetadata,writeHttpMetadata(headers){if(meta.httpMetadata?.contentType)headers.set('Content-Type',meta.httpMetadata.contentType);}};};
  const bucket={
    async head(key){return head(key);},
    async get(key,options={}){const meta=head(key);if(!meta)return null;let buffer=readFileSync(locate(key)),range;
      const value=options.range?.get?.('range');if(value){const match=/^bytes=(\d+)-(\d*)$/.exec(value);if(match){const offset=Number(match[1]),end=match[2]?Math.min(Number(match[2]),buffer.length-1):buffer.length-1;range={offset,length:end-offset+1};buffer=buffer.subarray(offset,end+1);}}
      return {...meta,range,body:new Blob([buffer]).stream(),text:async()=>buffer.toString('utf8'),json:async()=>JSON.parse(buffer.toString('utf8')),arrayBuffer:async()=>buffer.buffer.slice(buffer.byteOffset,buffer.byteOffset+buffer.byteLength)};
    },
    async put(key,body,options={}){const file=locate(key);const bytes=typeof body==='string'?Buffer.from(body):Buffer.from(await new Response(body).arrayBuffer());mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.'+randomUUID()+'.tmp';writeFileSync(tmp,bytes);renameSync(tmp,file);const etag=sha(bytes);writeFileSync(file+'.meta.json',JSON.stringify({size:bytes.length,etag,httpMetadata:options.httpMetadata||{}}));return {key,etag};},
    async delete(keys){for(const key of Array.isArray(keys)?keys:[keys]){rmSync(locate(key),{force:true});rmSync(locate(key)+'.meta.json',{force:true});}},
    async createMultipartUpload(key,options={}){const uploadId=randomUUID(),directory=locate('.multipart/'+uploadId);mkdirSync(directory,{recursive:true});writeFileSync(directory+'/info.json',JSON.stringify({key,options}));return bucket.resumeMultipartUpload(key,uploadId);},
    resumeMultipartUpload(key,uploadId){const directory=locate('.multipart/'+uploadId);return {uploadId,key,
      async uploadPart(number,body){const bytes=Buffer.from(await new Response(body).arrayBuffer());writeFileSync(directory+'/'+number,bytes);return {partNumber:number,etag:sha(bytes)};},
      async complete(parts){const info=JSON.parse(readFileSync(directory+'/info.json','utf8'));if(info.key!==key)throw new Error('Wrong multipart key');const buffers=parts.map(part=>{const bytes=readFileSync(directory+'/'+part.partNumber);if(sha(bytes)!==part.etag)throw new Error('Wrong part etag');return bytes;});const result=await bucket.put(key,Buffer.concat(buffers),info.options);rmSync(directory,{recursive:true});return result;},
      async abort(){rmSync(directory,{recursive:true,force:true});}
    };}
  };return bucket;
}
export function migrateLocal(db,sql,name){
  db.raw.exec('CREATE TABLE IF NOT EXISTS _local_sites_migrations(name TEXT PRIMARY KEY)');
  if(db.raw.prepare('SELECT name FROM _local_sites_migrations WHERE name=?').get(name))return;
  db.raw.exec('BEGIN');
  try{
    db.raw.exec(sql);
    db.raw.prepare('INSERT INTO _local_sites_migrations(name) VALUES(?)').run(name);
    db.raw.exec('COMMIT');
  }catch(error){db.raw.exec('ROLLBACK');throw error;}
}
