import http from 'node:http';
import {readFileSync,mkdirSync} from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {Readable} from 'node:stream';
import {sqliteBinding,diskBucket,migrateLocal} from './local-bindings.mjs';
import worker from '../dist/server/index.js';

const port=Number(process.env.PORT||8081);mkdirSync('.sites-runtime/local',{recursive:true});
const DB=sqliteBinding('.sites-runtime/local/scribe.sqlite');
const {entries}=JSON.parse(readFileSync('drizzle/meta/_journal.json','utf8'));
for(const {tag} of entries)migrateLocal(DB,readFileSync('drizzle/'+tag+'.sql','utf8'),tag);
const env={DB,BUCKET:diskBucket(path.resolve('.sites-runtime/local/r2')),SCRIBE_SIGNING_KEY:process.env.SCRIBE_SIGNING_KEY||randomBytes(32).toString('hex'),SITE_OWNER_EMAIL:process.env.SITE_OWNER_EMAIL||'owner@sites.test',OPENAI_API_KEY:process.env.OPENAI_API_KEY,SCRIBE_AI_SETTINGS_KEY:process.env.SCRIBE_AI_SETTINGS_KEY,SCRIBE_AI_RESPONSES_URL:process.env.SCRIBE_AI_RESPONSES_URL};
http.createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://127.0.0.1:'+port);
    if(req.headers.host!==`127.0.0.1:${port}`&&req.headers.host!==`localhost:${port}`){res.writeHead(403);res.end();return;}
    // Local-only identity simulation. Hosted code never accepts this cookie as identity.
    if(url.pathname==='/signin-with-chatgpt'){res.writeHead(302,{'Location':'/','Set-Cookie':'__sites_local_auth=1; Path=/; HttpOnly; SameSite=Lax'});res.end();return;}
    if(url.pathname==='/signout-with-chatgpt'){res.writeHead(302,{'Location':'/','Set-Cookie':'__sites_local_auth=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax'});res.end();return;}
    const headers=new Headers();for(const [key,value]of Object.entries(req.headers))if(value&&!key.startsWith('oai-authenticated-user-'))headers.set(key,Array.isArray(value)?value.join(','):value);
    if((req.headers.cookie||'').split(';').some(c=>c.trim()==='__sites_local_auth=1')){headers.set('oai-authenticated-user-id','local-sites-owner');headers.set('oai-authenticated-user-email',env.SITE_OWNER_EMAIL);}
    const request=new Request(url,{method:req.method,headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Readable.toWeb(req),duplex:'half'})});
    const response=await worker.fetch(request,env,{waitUntil(task){task.catch(()=>{});}});res.writeHead(response.status,Object.fromEntries(response.headers));if(response.body)Readable.fromWeb(response.body).pipe(res);else res.end();
  }catch{res.writeHead(500);res.end('Preview request failed');}
}).listen(port,'127.0.0.1',()=>console.log(`Scribe Sites preview: http://127.0.0.1:${port}/ (local D1/R2 emulator)`));
