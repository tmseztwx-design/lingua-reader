import {id,now,randomToken,hash,equal,limit,query,first,rows,run,fail} from './common.js';
export const SESSION_SECONDS=30*86400;
const ITERATIONS=100000; // Workers WebCrypto supported maximum; 256-bit salted PBKDF2.
const publicUser=a=>({id:a.id,username:a.username,displayName:a.display_name,role:a.role,disabled:Boolean(a.disabled),createdAt:a.created_at,lastLoginAt:a.last_login_at});
export function validPassword(password){return typeof password==='string'&&password.length>=12&&new TextEncoder().encode(password).length<=72&&!password.includes('\0');}
async function digest(password,salt){const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits']);return Array.from(new Uint8Array(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:new TextEncoder().encode(salt),iterations:ITERATIONS},key,256)),n=>n.toString(16).padStart(2,'0')).join('');}
export async function currentAccount(env,body){
  const token=body.token||body.libraryKey;
  if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))fail('请先使用账号密码登录。',401);
  const account=await first(env,`SELECT a.* FROM account_sessions s JOIN accounts a ON a.id=s.account_id
    WHERE s.token_hash=? AND s.expires_at>? AND s.version=a.credential_version AND a.disabled=0`,await hash(token),Date.now());
  if(!account)fail('登录已过期或账号已停用，请重新登录。',401);
  if(body.expectedAccountId&&body.expectedAccountId!==account.id)fail('此浏览器已切换账号，请刷新页面后继续。',401);return account;
}
function owner(account){if(account.role!=='owner')fail('只有最高管理员可以管理账号。',403);}
async function audit(env,actor,target,action){await run(env,'INSERT INTO account_audit(id,actor_id,target_id,action,created_at) VALUES(?,?,?,?,?)',id(),actor,target,action,now());}
function canInitialize(req,env){return Boolean(env.SITE_OWNER_EMAIL&&req.headers.get('oai-authenticated-user-id')&&req.headers.get('oai-authenticated-user-email')?.toLowerCase()===env.SITE_OWNER_EMAIL.toLowerCase());}
export async function accountAction(req,env,body){
  const action=body.action;
  if(action==='setupStatus')return {initialized:Boolean(await first(env,"SELECT id FROM accounts WHERE role='owner'")),canInitialize:canInitialize(req,env)};
  if(action==='bootstrap'){
    if(!canInitialize(req,env))fail('请先以站点所有者的 ChatGPT 身份打开本站。',403);
    await limit(env,'owner-setup',10);
    if(!validPassword(body.password))fail('管理员密码至少 12 个字符，最多 72 个 UTF-8 字节。');
    const username=String(body.username||'admin').trim().toLowerCase();if(!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username))fail('账号须为 3–32 位字母、数字、点、横线或下划线。');
    if(await first(env,"SELECT id FROM accounts WHERE role='owner'"))fail('管理员已设置，请直接登录。',409);
    const accountId=id(),library=id(),salt=randomToken(),stamp=now(),passwordHash=await digest(body.password,salt);
    // A singleton owner index makes concurrent initializations all-or-nothing.
    try{await env.DB.batch([query(env,'INSERT INTO libraries(id,created_at) VALUES(?,?)',library,stamp),query(env,`INSERT INTO accounts(id,username,display_name,password_hash,password_salt,role,library_id,site_identity,created_at) VALUES(?,?,?,?,?,'owner',?,?,?)`,accountId,username,'管理员',passwordHash,salt,library,req.headers.get('oai-authenticated-user-id'),stamp)]);}
    catch{fail('管理员已设置或账号冲突，请刷新后登录。',409);}
    await audit(env,accountId,accountId,'bootstrap_owner');return {ok:true,username};
  }
  if(action==='login'){
    const username=String(body.username||'').trim().toLowerCase(),password=typeof body.password==='string'?body.password:'';
    await limit(env,'login:'+await hash(username),30);await limit(env,'login-ip:'+await hash(req.headers.get('cf-connecting-ip')||'site'),200);
    const account=await first(env,'SELECT * FROM accounts WHERE username=?',username);
    const check=await digest(password.length>100?password.slice(0,100):password,account?.password_salt||'invalid-account-timing-salt');
    if(!account||account.disabled||!equal(check,account.password_hash))fail('账号或密码错误，或账号已被停用。',401);
    const token=randomToken();
    const inserted=await run(env,`INSERT INTO account_sessions(token_hash,account_id,version,expires_at) SELECT ?,id,credential_version,? FROM accounts WHERE id=? AND disabled=0 AND credential_version=?`,await hash(token),Date.now()+(body.browserSession?SESSION_SECONDS:12*3600)*1000,account.id,account.credential_version);
    if(!inserted.meta.changes)fail('账号权限已变化，请重试登录。',401);
    await run(env,'UPDATE accounts SET last_login_at=? WHERE id=?',now(),account.id);
    return {token,user:publicUser(account)};
  }
  const account=await currentAccount(env,body);
  if(action==='me'){
    if(body.browserSession)await run(env,'UPDATE account_sessions SET expires_at=? WHERE token_hash=? AND expires_at>?',Date.now()+SESSION_SECONDS*1000,await hash(body.token||body.libraryKey),Date.now());
    return {user:publicUser(account)};
  }
  if(action==='logout'){await run(env,'DELETE FROM account_sessions WHERE token_hash=?',await hash(body.token));return {ok:true};}
  owner(account);
  if(action==='list')return {accounts:(await rows(env,'SELECT * FROM accounts ORDER BY created_at,id')).map(publicUser)};
  if(action==='audit')return {events:await rows(env,'SELECT actor_id,target_id,action,created_at FROM account_audit ORDER BY created_at DESC LIMIT 100')};
  if(action==='create'){
    await limit(env,'create:'+account.id,50);
    if(body.legacyLibraryKey)fail('跨平台迁移请使用备份导入；Enter 的同步码不能连接 Sites 数据库。');
    const username=String(body.username||'').trim().toLowerCase();if(!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username))fail('账号须为 3–32 位字母、数字、点、横线或下划线。');
    const password=body.password||'Sc9!'+randomToken().slice(0,24);if(!validPassword(password))fail('密码至少 12 个字符，最多 72 个 UTF-8 字节。');
    const userId=id(),library=id(),salt=randomToken(),stamp=now(),passwordHash=await digest(password,salt);
    try{await env.DB.batch([query(env,'INSERT INTO libraries(id,created_at) VALUES(?,?)',library,stamp),query(env,`INSERT INTO accounts(id,username,display_name,password_hash,password_salt,role,library_id,created_at) VALUES(?,?,?,?,?,'member',?,?)`,userId,username,String(body.displayName||username).slice(0,80),passwordHash,salt,library,stamp)]);}catch{fail('账号已存在，请更换账号名称。',409);}
    await audit(env,account.id,userId,'create_account');return {credentials:{username,password}};
  }
  if(['disable','enable','resetPassword'].includes(action)){
    const target=await first(env,'SELECT * FROM accounts WHERE id=?',String(body.id||''));
    if(!target)fail('账号不存在。',404);if(target.role==='owner')fail('不能在成员管理中修改最高管理员。',403);
    let credentials=null,statement;
    if(action==='resetPassword'){
      const password=body.password||'Sc9!'+randomToken().slice(0,24);if(!validPassword(password))fail('密码至少 12 个字符，最多 72 个 UTF-8 字节。');const salt=randomToken();
      statement=query(env,'UPDATE accounts SET password_hash=?,password_salt=?,credential_version=credential_version+1 WHERE id=?',await digest(password,salt),salt,target.id);credentials={username:target.username,password};
    }else statement=query(env,'UPDATE accounts SET disabled=?,credential_version=credential_version+1 WHERE id=?',action==='disable'?1:0,target.id);
    await env.DB.batch([statement,query(env,'DELETE FROM account_sessions WHERE account_id=?',target.id)]);
    await audit(env,account.id,target.id,action);return {ok:true,credentials};
  }
  fail('不支持的账号操作。');
}
