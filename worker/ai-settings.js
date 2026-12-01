import {clearProviderBlock,providerBlock} from './ai-availability.js';
import {endpointFor,normalizeEndpoint,OPENAI_ENDPOINT} from './ai-endpoints.js';
export {OPENAI_ENDPOINT} from './ai-endpoints.js';
import { MAX_AI_LANES } from '../src/queue-parallelism.js';
import { modelCandidates } from './ai-model-selection.js';
import { fail, first, limit, run } from './common.js';

export const DEFAULT_PARALLELISM = 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = bytes => btoa(String.fromCharCode(...bytes));
const decode = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));

async function encryptionKey(env) {
  const secret = env.SCRIBE_AI_SETTINGS_KEY || env.SCRIBE_SIGNING_KEY;
  if (!secret) fail('服务端密钥存储尚未配置。', 503);
  const material = await crypto.subtle.digest('SHA-256', encoder.encode('scribe-ai-settings-v1:' + secret));
  return crypto.subtle.importKey('raw', material, {name:'AES-GCM'}, false, ['encrypt','decrypt']);
}

async function sealApiKey(env, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({name:'AES-GCM', iv}, await encryptionKey(env), encoder.encode(value));
  return {iv:encode(iv), data:encode(new Uint8Array(data))};
}

export async function readAISettings(env) {
  const row = await first(env, 'SELECT settings FROM scribe_ai_settings WHERE id=1');
  const saved = row ? JSON.parse(row.settings) : {};
  const provider = saved.provider || 'cloud';
  return {
    ...saved, provider,
    ocrModel:saved.ocrModel || env.SCRIBE_OCR_MODEL || 'gpt-6-luna',
    reviewModel:saved.reviewModel || env.SCRIBE_REVIEW_MODEL || saved.ocrModel || env.SCRIBE_OCR_MODEL || 'gpt-6-luna',
    textModel:saved.textModel || env.SCRIBE_TRANSLATE_MODEL || 'gpt-5.5',
    studyModel:saved.textModel || (provider === 'cloud' ? env.SCRIBE_OCR_MODEL || 'gpt-6-luna' : saved.ocrModel),
    parallelism:saved.parallelism ?? DEFAULT_PARALLELISM,
    automatic:saved.automatic ?? Boolean(row),
    protocol:saved.protocol||'responses',
    endpoint:endpointFor(env, provider,saved)
  };
}

export async function configuredAIKey(env, settings) {
  if (settings.provider === 'cloud') return env.OPENAI_API_KEY;
  if (!settings.sealed) return null;
  const {iv,data} = settings.sealed;
  try {
    const plaintext = await crypto.subtle.decrypt(
      {name:'AES-GCM', iv:decode(iv)}, await encryptionKey(env), decode(data)
    );
    return decoder.decode(plaintext);
  } catch {
    fail('无法解锁已保存的 AI 密钥，请管理员重新保存。', 503);
  }
}

export function publicSettings(env, settings) {
  const {provider,ocrModel,reviewModel,textModel,studyModel,parallelism,automatic,endpoint,protocol,verifiedAt} = settings;
  return {
    provider,ocrModel,reviewModel,textModel,studyModel,parallelism,automatic,endpoint,protocol,verifiedAt:verifiedAt||null,
    configured:Boolean(endpoint && (provider === 'cloud' ? env.OPENAI_API_KEY : settings.sealed)),
    compatibleAvailable:true
  };
}

export async function aiSettingsAction(env, account, body,{fetcher}={}) {
  if (account.role !== 'owner') fail('只有管理员可以查看和修改 AI 设置。', 403);
  const currentRow=await first(env,'SELECT settings FROM scribe_ai_settings WHERE id=1');
  const current = await readAISettings(env);
  if (body.action === 'get') return {...publicSettings(env,current),blocked:await providerBlock(env,current.provider)};
  if (body.action === 'check') {
    const {testAIIntegration}=await import('./ai-integration-check.js');
    await limit(env,'ai-integration:'+account.library_id,6,600000);
    const result=await testAIIntegration(env,account,current,{fetcher});
    const latest=await first(env,'SELECT settings FROM scribe_ai_settings WHERE id=1');
    if(result.passed && latest?.settings===currentRow?.settings)await clearProviderBlock(env,current.provider);
    return {...result,resumed:result.passed&&latest?.settings===currentRow?.settings};
  }
  if (body.action !== 'save') fail('不支持的 AI 设置操作。');
  const {provider,parallelism} = body;
  const automatic=body.automatic===true;
  if (!['cloud','openai','compatible'].includes(provider)) fail('请选择可用的 AI 服务。');
  if (!Number.isInteger(parallelism) || parallelism < 1 || parallelism > MAX_AI_LANES) fail('并行页数需为 1–'+MAX_AI_LANES+'。');
  const saved = {provider,parallelism,automatic,protocol:provider==='compatible'?(body.protocol||'responses'):'responses'};
  if(provider==='compatible')saved.endpoint=normalizeEndpoint(body.endpoint||env.SCRIBE_AI_RESPONSES_URL,saved.protocol,env);
  const autoModel=provider!=='cloud' && (body.autoModel===true || (!body.ocrModel && !body.textModel));
  for (const field of autoModel?[]:['ocrModel','reviewModel','textModel']) {
    const value = typeof body[field] === 'string' ? body[field].trim() : '';
    if (value && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(value)) fail('模型名称格式不正确。');
    if (value && provider !== 'cloud') saved[field] = value;
  }
  if (provider !== 'cloud') {
    if (!endpointFor(env,provider,saved)) fail('此兼容端点尚未在站点服务器配置。');
    if (!autoModel && (!saved.ocrModel || !saved.textModel)) fail('请输入支持图片的识别模型和翻译模型。');
    if(!autoModel)saved.reviewModel ||= saved.ocrModel;
    const key = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    if (key) {
      if (key.length > 512 || !/^[!-~]{12,512}$/.test(key)) fail('API 密钥格式不正确。');
      saved.sealed = await sealApiKey(env,key);
    } else if (provider === current.provider && endpointFor(env,provider,saved)===current.endpoint) {
      saved.sealed = current.sealed;
    }
    if (!saved.sealed) fail('请输入此服务的 API 密钥。');
  }
  const candidate={...current,...saved,studyModel:provider==='cloud'?current.studyModel:saved.textModel,
    endpoint:endpointFor(env,provider,saved)};
  if(provider==='cloud'){
    candidate.ocrModel=env.SCRIBE_OCR_MODEL||'gpt-6-luna';
    candidate.reviewModel=env.SCRIBE_REVIEW_MODEL||candidate.ocrModel;
    candidate.textModel=env.SCRIBE_TRANSLATE_MODEL||'gpt-5.5';candidate.studyModel=candidate.ocrModel;
  }
  const {testAIIntegration}=await import('./ai-integration-check.js');
  await limit(env,'ai-integration:'+account.library_id,6,600000);
  let verification;
  if(autoModel){
    const deadline=Date.now()+75000;
    const key=await configuredAIKey(env,candidate);
    const currentModel=current.provider===provider && current.endpoint===candidate.endpoint
      && current.verifiedAt && current.ocrModel===current.reviewModel && current.ocrModel===current.textModel
      ? current.ocrModel : null;
    const {models,catalogStatus}=await modelCandidates(candidate.endpoint,key,currentModel,fetcher);
    const attemptedModels=[];
    for(const model of models){
      if(deadline-Date.now()<8000)break;
      Object.assign(candidate,{ocrModel:model,reviewModel:model,textModel:model,studyModel:model});
      attemptedModels.push(model);
      verification=await testAIIntegration(env,account,candidate,{fetcher,screenVision:true,deadline});
      if(verification.passed){
        Object.assign(saved,{ocrModel:model,reviewModel:model,textModel:model});
        break;
      }
      if(verification.checks.some(check=>check.stop))break;
    }
    verification ??= {passed:false,checks:[],reason:catalogStatus===401
      ? '服务商拒绝了模型查询，请核对 API Key 和 Base URL。'
      : '服务商没有返回可自动识别的视觉模型。请确认接口支持图片输入和模型查询。'};
    verification.attemptedModels=attemptedModels;
  }else{
    verification=await testAIIntegration(env,account,candidate,{fetcher});
  }
  if(!verification.passed)return {activated:false,verification};
  saved.verifiedAt=new Date().toISOString();
  const updated=currentRow
    ? await run(env,'UPDATE scribe_ai_settings SET settings=? WHERE id=1 AND settings=?',JSON.stringify(saved),currentRow.settings)
    : await run(env,'INSERT INTO scribe_ai_settings(id,settings) VALUES(1,?) ON CONFLICT(id) DO NOTHING',JSON.stringify(saved));
  if(!updated.meta.changes)fail('另一处已更新 AI 设置，请重新读取后检测。',409);
  await clearProviderBlock(env,provider);
  return {...publicSettings(env,await readAISettings(env)),blocked:null,activated:true,verification};
}

export async function pauseAIQueue(env, milliseconds) {
  await run(env,`INSERT INTO scribe_ai_queue_control(id,resume_at) VALUES(1,?)
    ON CONFLICT(id) DO UPDATE SET resume_at=MAX(resume_at,excluded.resume_at)`, Date.now()+milliseconds);
}
