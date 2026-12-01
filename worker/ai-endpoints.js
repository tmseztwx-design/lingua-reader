import {fail} from './common.js';
export const OPENAI_ENDPOINT='https://api.openai.com/v1/responses';
// Qianwen pay-as-you-go: https://platform.qianwenai.com/docs/api-reference/toolkitframework/openai-compatible/overview
const official=new Set(['api.openai.com','maas.qianwenaiapi.com','api.moonshot.cn','api.moonshot.ai','dashscope.aliyuncs.com','dashscope-intl.aliyuncs.com','dashscope-us.aliyuncs.com']);
export function normalizeEndpoint(value,protocol='responses',env={}){
  if(!['responses','chat'].includes(protocol))fail('请选择 Responses 或 Chat Completions 接口。');
  let u;try{u=new URL(String(value||'').trim());}catch{fail('请输入服务商提供的 HTTPS API 地址。');}
  if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.port)fail('API 地址必须为 HTTPS，不能含密码、查询参数或自定义端口。');
  const h=u.hostname;
  let configured;try{configured=new URL(env.SCRIBE_AI_RESPONSES_URL);}catch{}
  const trusted=official.has(h)||/^[a-z0-9-]+\.(cn-beijing|cn-hongkong|ap-southeast-1|ap-northeast-1|us-east-1)\.maas\.aliyuncs\.com$/.test(h);
  if(!trusted&&u.origin!==configured?.origin)fail('此地址尚未支持。可选择 OpenAI、千问平台、Kimi 或阿里云百炼；其他服务需先在服务器配置可信地址。');
  const base=u.pathname.replace(/\/+$/,'').replace(/\/(responses|chat\/completions)$/,'');
  if(!base.endsWith('/v1')&&u.origin!==configured?.origin)fail('请输入服务商的完整 Base URL，通常以 /v1 结尾。');
  u.pathname=base+(protocol==='chat'?'/chat/completions':'/responses');
  return u.href;
}
export function endpointFor(env,provider,saved={}){
  if(provider!=='compatible')return OPENAI_ENDPOINT;
  const value=saved.endpoint||env.SCRIBE_AI_RESPONSES_URL;
  return value?normalizeEndpoint(value,saved.protocol||'responses',env):null;
}
