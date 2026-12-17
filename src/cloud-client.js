// 云端调用封装：学生端（index.html）与管理后台（admin.html）共用同一份实现。
// Sites 同源接口；运行时不连接 Enter 或 Supabase。
import QRCode from "qrcode";

let cookieAuthenticated=false,expectedAccountId=null;
export async function callFunction(name, body) {
  body={...body};
  delete body.expectedAccountId;
  if(cookieAuthenticated&&expectedAccountId)body.expectedAccountId=expectedAccountId;
  const token=sessionStorage.getItem('scribe-account-token')||'';
  if(name==='scribe-accounts'){if(!['login','setupStatus','bootstrap'].includes(body.action))body.token=token;}
  else if(token)body.libraryKey=token; // Never trust a caller-supplied account/library identity.
  else if(cookieAuthenticated){delete body.libraryKey;}
  else if(!(name==='scribe-mobile-upload'&&body.token)){
    throw Object.assign(new Error('请先使用管理员提供的账号密码登录。'),{status:401});
  }
  let data,error;
  try{
    const response=await fetch('/api/'+encodeURIComponent(name),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(['scribe-study','scribe-queue','scribe-ai-settings'].includes(name)?90000:45000),credentials:'same-origin'});
    data=await response.json();if(!response.ok)error={message:data.error,context:response};
  }catch(failure){throw Object.assign(new Error(failure.name==='TimeoutError'?'请求暂时超时，数据与队列已保留，请重试。':'暂时无法连接服务器，请检查网络后重试。'),{status:0});}
  if (error) {
    let message = error.message || "云端请求失败，请重试。";
    let status = 0;
    const context = error.context;
    if (context && typeof context.json === "function") {
      status = context.status || 0;
      try {
        const payload = await context.clone().json();
        if (payload && payload.error) message = payload.error;
      } catch {
        // 保留默认信息
      }
    }
    const failure = new Error(message);
    failure.status = status;
    if((token||cookieAuthenticated)&&status===401&&!(name==='scribe-accounts'&&body.action==='login'))window.dispatchEvent(new Event('scribe-account-expired'));
    throw failure;
  }
  if (data && data.error) throw new Error(data.error);
  // The former backend returned whole books in a single request. Sites sends bounded
  // pages; assemble every cursor before applying state, without any 1,000-row cap.
  if(name==='scribe-library'&&body.action==='sync'){
    let cursor=data.entryCursor;const visited=new Set();
    while(cursor!==null&&cursor!==undefined){if(visited.has(cursor))throw new Error('词库分页未推进，请刷新后重试。');visited.add(cursor);const part=await apiPage('library-entries',{cursor,knownEntries:body.knownEntries,libraryKey:token,expectedAccountId});data.entries.push(...part.entries);cursor=part.nextCursor;}
    for(const document of data.documents||[]){
      if(document.pagesCursor===undefined)continue;
      let page=document.pagesCursor;const seen=new Set();
      while(page!==null){if(seen.has(page))throw new Error('页面分页异常，请刷新重试；已有数据保留。');seen.add(page);
        const part=await apiPage('document-pages',{sessionId:document.cloudSessionId,cursor:page,libraryKey:token,expectedAccountId});document.sourcePages.push(...part.sourcePages);if(page===0)document.originalSources=part.originalSources;document.completed=part.completed;page=part.nextCursor;
        await new Promise(resolve=>setTimeout(resolve,0));
      }
      delete document.pagesCursor;
    }
  }
  if(name==='scribe-mobile-upload'&&body.action==='results'){
    let cursor=data.nextCursor;const visited=new Set();while(cursor!==null&&cursor!==undefined){if(visited.has(cursor))throw new Error('文献分页未推进，原件已保留。');visited.add(cursor);const part=await callFunction(name,{...body,cursor});data.files.push(...part.files);cursor=part.nextCursor;}data.nextCursor=null;
  }
  if(name==='scribe-mobile-upload'&&['remove','removeById'].includes(body.action)&&data.remaining){return callFunction(name,body);}
  return data;
}

async function apiPage(name,body){const response=await fetch('/api/'+name,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),credentials:'same-origin',signal:AbortSignal.timeout(45000)});const data=await response.json();if(!response.ok)throw Object.assign(new Error(data.error||'分页读取失败，请重试。'),{status:response.status});return data;}

async function qrDataUrl(text) {
  return await QRCode.toDataURL(text, {
    width: 300,
    margin: 1,
    errorCorrectionLevel: "M",
    color: { dark: "#17243e", light: "#ffffffff" },
  });
}

export function createCloud() {
  let profile=null;
  const account={
    token:()=>sessionStorage.getItem('scribe-account-token')||(cookieAuthenticated?'cookie-session':''),user:()=>profile,
    async login(username,password){
      if(location.protocol!=='https:'&&!['localhost','127.0.0.1','[::1]'].includes(location.hostname))throw new Error('请使用 HTTPS 安全地址登录，避免账号密码在网络中明文传输。');
      const result=await callFunction('scribe-accounts',{action:'login',username,password,browserSession:true});
      if((!result.cookieSession&&!/^[a-f0-9]{64}$/.test(result.token||''))||!result.user?.id)throw new Error('登录响应无效，请联系管理员。');
      cookieAuthenticated=Boolean(result.cookieSession);
      if(cookieAuthenticated)sessionStorage.removeItem('scribe-account-token');else sessionStorage.setItem('scribe-account-token',result.token);profile=result.user;expectedAccountId=profile.id;return profile;},
    setupStatus:()=>callFunction('scribe-accounts',{action:'setupStatus'}),
    bootstrap:(username,password)=>callFunction('scribe-accounts',{action:'bootstrap',username,password}),
    async me(){
      try{const result=await callFunction('scribe-accounts',{action:'me',browserSession:true});
        if(result.cookieSession){cookieAuthenticated=true;sessionStorage.removeItem('scribe-account-token');}profile=result.user;expectedAccountId=profile.id;return profile;
      }catch(error){if(error.status===401){account.clear();return null;}throw error;}
    },
    async logout(){await callFunction('scribe-accounts',{action:'logout'});account.clear();},
    clear(){sessionStorage.removeItem('scribe-account-token');cookieAuthenticated=false;expectedAccountId=null;profile=null;}
  };
  return { callFunction, qrDataUrl,account,provider:'sites' };
}
