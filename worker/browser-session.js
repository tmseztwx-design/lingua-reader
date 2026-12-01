import {SESSION_SECONDS} from './accounts.js';
// Host-only, HttpOnly credentials survive deployments without exposing them to JS.
function cookieName(url){return url.protocol==='https:'?'__Host-scribe-session':'scribe-session-local';}
export function readBrowserSession(request){
  const url=new URL(request.url);
  if(url.protocol!=='https:'&&!['localhost','127.0.0.1','[::1]'].includes(url.hostname))return '';
  const name=cookieName(url)+'=';
  const value=(request.headers.get('cookie')||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(name))?.slice(name.length)||'';
  return /^[a-f0-9]{64}$/.test(value)?value:'';
}
export function sessionCookie(request,token){
  const url=new URL(request.url);
  return cookieName(url)+'='+token+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+(token?SESSION_SECONDS:0)+(url.protocol==='https:'?'; Secure':'');
}
