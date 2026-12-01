export const now = () => new Date().toISOString();
export const id = () => crypto.randomUUID();
export const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2,'0')).join('');
export const fail = (message,status=400) => { throw Object.assign(new Error(message),{status}); };
export const json = (value,status=200) => new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}});
export const query = (env,sql,...args) => env.DB.prepare(sql).bind(...args);
export const first = (env,sql,...args) => query(env,sql,...args).first();
export const rows = async (env,sql,...args) => (await query(env,sql,...args).all()).results;
export const run = (env,sql,...args) => query(env,sql,...args).run();
export async function bytesLimited(request,maximum){
  const reader=request.body?.getReader();if(!reader)return new Uint8Array();
  const chunks=[];let count=0;
  try{for(;;){const {value,done}=await reader.read();if(done)break;count+=value.byteLength;if(count>maximum){await reader.cancel();fail('请求过大，请分批提交。',413);}chunks.push(value);}}
  finally{reader.releaseLock();}
  const result=new Uint8Array(count);let offset=0;for(const chunk of chunks){result.set(chunk,offset);offset+=chunk.length;}return result;
}
export async function readBody(request,maximum=8*1024**2){
  try{const value=JSON.parse(new TextDecoder().decode(await bytesLimited(request,maximum)));if(!value||typeof value!=='object'||Array.isArray(value))fail('请求格式错误。');return value;}
  catch(error){if(error.status)throw error;fail('请求格式错误。');}
}
export async function hash(value){const bytes=typeof value==='string'?new TextEncoder().encode(value):value;return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');}
export function equal(a,b){if(typeof a!=='string'||typeof b!=='string')return false;let mismatch=a.length^b.length;for(let n=0;n<Math.max(a.length,b.length);n++)mismatch|=(a.charCodeAt(n)||0)^(b.charCodeAt(n)||0);return mismatch===0;}
export async function limit(env,key,maximum,windowMs=15*60*1000){
  const stamp=Date.now();const row=await query(env,`INSERT INTO request_limits(key,start,count) VALUES(?,?,1)
    ON CONFLICT(key) DO UPDATE SET start=CASE WHEN start<? THEN excluded.start ELSE start END,
    count=CASE WHEN start<? THEN 1 ELSE count+1 END RETURNING count`,key,stamp,stamp-windowMs,stamp-windowMs).first();
  if(row.count>maximum)fail('操作过于频繁，请稍后重试。',429);
}
export async function readObject(env,path,fallback=null){if(!path)return fallback;const object=await env.BUCKET.get(path);if(!object)return fallback;return object.json();}
export async function writeObject(env,path,value){await env.BUCKET.put(path,JSON.stringify(value),{httpMetadata:{contentType:'application/json; charset=utf-8'}});return path;}
export async function capability(env,payload){
  if(!env.SCRIBE_SIGNING_KEY)fail('存储签名服务尚未配置。',503);
  const encoded=btoa(JSON.stringify(payload)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.SCRIBE_SIGNING_KEY),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(encoded))),n=>n.toString(16).padStart(2,'0')).join('');
  return encoded+'.'+signature;
}
export async function verifyCapability(env,token,purpose){
  if(typeof token!=='string'||token.length>1800)fail('文件访问凭据无效。',403);
  const split=token.lastIndexOf('.');if(split<0)fail('文件访问凭据无效。',403);
  let data;try{data=JSON.parse(atob(token.slice(0,split).replaceAll('-','+').replaceAll('_','/')));}catch{fail('文件访问凭据无效。',403);}
  if(data.purpose!==purpose||data.exp<Date.now()||!equal(await capability(env,data),token))fail('文件链接已过期，请刷新页面。',403);
  const account=await first(env,'SELECT id,disabled,credential_version FROM accounts WHERE library_id=?',data.library);
  if(!account||account.disabled||account.credential_version!==data.version)fail('此账号的文件访问权限已失效。',403);
  return data;
}
export function pageTitle(title,count){return String(title||'').replace(/（\s*\d+\s*(个文件|页)\s*）\s*$/,(_,unit)=>`（${count} ${unit}）`);}
