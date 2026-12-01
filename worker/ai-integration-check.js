import {requestAI,parseArray} from './ai.js';
import {fail} from './common.js';
import {validatePageLayout} from './page-layout.js';
import {BILINGUAL_LAYOUT_PROMPT,TRANSLATE_PROMPT,DEFINE_PROMPT} from './prompts.js';
import {probeImage,probeText} from './ai-probe-fixture.js';
const hasChinese=value=>typeof value==='string'&&/[\u3400-\u9fff]/.test(value);
export async function testAIIntegration(env,account,settings,{fetcher, screenVision=false, deadline=Infinity}={}){
  if(account.role!=='owner')fail('只有管理员可以检测 AI 服务。',403);
  const invoke=(model,prompt,parts=[],maxOutputTokens=3000,timeout=30000)=>requestAI(
    env,account.library_id,prompt,parts,{settings,model,maxOutputTokens,fetcher,
      timeout:Math.max(1,Math.min(timeout,deadline-Date.now())),probe:true,isolated:true});
  const image=[{type:'input_image',image_url:probeImage,detail:'high'}];
  const jobs=[
    {id:'vision',label:'图片文字识别',model:settings.ocrModel,run:async()=>{
      const text=await invoke(settings.ocrModel,'逐字转录图片中的全部英文和数字，只返回原文。不要猜测看不到的内容。',image,3000,screenVision?15000:30000);
      if(!/learning\s+from\s+evidence/i.test(text)||!(/robin/i.test(text)&&/feathers/i.test(text))||!text.includes('742'))fail('模型未正确读出样张的标题、正文或校验数字，请选择支持图片输入的模型。',422);
    }},
    {id:'layout',label:'标题、框注与双语排版',model:settings.reviewModel,run:async()=>{
      const text=await invoke(settings.reviewModel,BILINGUAL_LAYOUT_PROMPT+'\n根据图片恢复标题、次标题和框内正文；正文初稿：\n'+probeText,image,6000);
      const result=validatePageLayout(text,probeText,[],null,{acceptTranslations:true});
      if(!result.paragraphs.some(p=>p.kind==='title')||!result.paragraphs.some(p=>p.kind==='heading')||!result.paragraphs.some(p=>p.kind==='callout'||p.boxRole)||result.paragraphs.some(p=>!['header','footer'].includes(p.kind)&&!hasChinese(p.translation)))fail('样张排版未完整保留标题、框注或逐段中文译文，不能启用此审校模型。',422);
    }},
    {id:'translation',label:'逐段中文翻译',model:settings.textModel,run:async()=>{
      const text=await invoke(settings.textModel,TRANSLATE_PROMPT+'\n\n1. Birds have feathers.\n\n2. Therefore, a robin has feathers.');
      const result=parseArray(text,2);if(!result.every(hasChinese))fail('翻译模型没有返回两段对应的中文译文。',422);
    }},
    {id:'vocabulary',label:'词汇音标与语境释义',model:settings.studyModel,run:async()=>{
      const text=await invoke(settings.studyModel,DEFINE_PROMPT+'\n\n1. 单词：evidence\n   所在句子：We learn from evidence.');
      const [entry]=parseArray(text,1);if(!entry||typeof entry.phonetic!=='string'||!entry.phonetic.trim()||!hasChinese(entry.meaning)||!hasChinese(entry.gloss))fail('查词模型未返回完整音标、中文释义及语境解释。',422);
    }}
  ];
  async function runCheck(job){
    const {id,label,model}=job;
    const start=Date.now();
    try {
      await job.run();
      return {id,label,model,ok:true,elapsedMs:Date.now()-start};
    } catch(error) {
      const stop = Boolean(error.aiReason) || [402,429,503].includes(error.status);
      return {id,label,model,ok:false,elapsedMs:Date.now()-start,
        error:error.status?error.message:'检测未完成，请稍后重试。',stop};
    }
  }
  const checks=[];
  if(screenVision){
    const vision=await runCheck(jobs.shift());
    checks.push(vision);
    if(!vision.ok)return {passed:false,checks,checkedAt:new Date().toISOString()};
  }
  checks.push(...await Promise.all(jobs.map(runCheck)));
  return {passed:checks.every(c=>c.ok),checks,checkedAt:new Date().toISOString()};
}
