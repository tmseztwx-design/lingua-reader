import {first,run} from './common.js';

export const BILLING_MESSAGES={
  Arrearage:'千问 API 账户欠费。请在千问平台检查账单，处理后重新检测。原件与处理进度已保留。',
  billing_not_active:'当前 AI 服务的 API 项目未启用计费。请管理员启用 API 计费，或更换可用的 AI 服务后检测连接。原件与处理进度已保留。',
  insufficient_quota:'当前 AI 服务的 API 额度不足。请管理员补充额度或调整消费上限，再检测连接。原件与处理进度已保留。',
  billing_hard_limit_reached:'当前 AI 服务已达到消费上限。请管理员调整 API 消费上限后检测连接。原件与处理进度已保留。'
};
export async function providerBlock(env,provider){
  const row=await first(env,"SELECT key FROM request_limits WHERE key LIKE ? LIMIT 1",'ai-provider-block:'+provider+':%');
  const code=row?.key.split(':').at(-1);
  return BILLING_MESSAGES[code]?{code,message:BILLING_MESSAGES[code]}:null;
}
export async function recordProviderBlock(env,provider,code){
  if(!BILLING_MESSAGES[code])return;
  await run(env,`INSERT INTO request_limits(key,start,count) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET start=excluded.start`,'ai-provider-block:'+provider+':'+code,Date.now());
}
export async function pauseBlockedLibrary(env,library,message){
  await run(env,`UPDATE upload_files SET ocr_status='error',ocr_error=?,lease_id=NULL,lease_until=NULL
    WHERE role='page' AND ocr_status IN ('pending','retry','processing') AND (lease_id IS NULL OR lease_until<=?)
    AND session_id IN (SELECT id FROM upload_sessions WHERE library_id=? AND completed_at IS NOT NULL AND deleted_at IS NULL)`,message,Date.now(),library);
}
export async function clearProviderBlock(env,provider){
  await run(env,"DELETE FROM request_limits WHERE key LIKE ?",'ai-provider-block:'+provider+':%');
  // Called only after an owner saves credentials or verifies all configured models.
  // Requeue provider failures; never erase OCR/layout/translation validation errors.
  const messages=[...Object.values(BILLING_MESSAGES),
    'AI 服务超过 30 分钟未恢复，请管理员检查模型可用额度；原件及已完成进度保留。',
    'AI 服务连续限流。可从已保存的阶段重试。',
    '本批因 AI 连续限流暂停。可继续处理已保存的进度。'];
  await run(env,`UPDATE upload_files SET ocr_status='pending',ocr_error='',attempts=0,retry_at=0
    WHERE ocr_status='error' AND ocr_error IN (${messages.map(()=>'?').join(',')}) AND lease_id IS NULL
    AND session_id IN (SELECT id FROM upload_sessions WHERE completed_at IS NOT NULL AND deleted_at IS NULL)`,...messages);
  await run(env,'DELETE FROM scribe_ai_queue_control WHERE id=1');
  await run(env,"DELETE FROM request_limits WHERE key LIKE 'ai-model-cooldown:%' OR key LIKE 'ai-wait:%'");
}
