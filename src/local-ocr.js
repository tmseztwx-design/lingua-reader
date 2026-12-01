import {createWorker,OEM,PSM} from 'tesseract.js';
import {prepareOCRImage} from './ocr-image.js';

const normalize = text => String(text || '').replace(/\r\n?/g,'\n').trim();

function paragraphsFromPage(data) {
  const blocks=(data.blocks||[]).flatMap(block=>block.paragraphs||[]);
  const median=values=>{
    const heights=values.filter(value=>Number.isFinite(value)&&value>0).sort((a,b)=>a-b);
    return heights[Math.floor(heights.length/2)]||0;
  };
  const lineHeight=line=>line?.bbox?.y1-line?.bbox?.y0;
  const typical=median(blocks.flatMap(paragraph=>(paragraph.lines||[]).map(lineHeight)));
  const input=blocks.length?blocks:normalize(data.text).split(/\n[ \t]*\n+/).map(text=>({text}));
  return input.map(paragraph=>{
    const text=normalize(paragraph.text).replace(/[ \t]*\n[ \t]*/g,' ').replace(/[ \t]{2,}/g,' ');
    const lines=paragraph.lines||[],scale=typical&&lines.length<=2?median(lines.map(lineHeight))/typical:0;
    const {x0,y0,x1,y1}=paragraph.bbox||{};
    const box=[x0,y0,x1,y1],ocr={};
    if(scale>0)ocr.scale=Math.round(scale*100)/100;
    if(typical&&box.every(Number.isFinite)){ocr.box=box;ocr.lineHeight=typical;}
    return {text,...(Object.keys(ocr).length?{ocr}:{})};
  }).filter(paragraph=>paragraph.text);
}

async function originalPage(cloud,sessionId,page) {
  const url = new URL(page.url || '/',location.href);
  const path = '/api/files/'+page.sourceFileId;
  const fetchPage = value => fetch(value,{credentials:'same-origin',signal:AbortSignal.timeout(30000)});
  if (url.origin === location.origin && url.pathname === path) {
    const response = await fetchPage(url.href);
    if (response.ok) return response.blob();
    if (response.status !== 403 && response.status !== 401) throw new Error('原页暂时无法读取。');
  }
  const {files} = await cloud.callFunction('scribe-mobile-upload',{action:'pages',sessionId,fileId:page.sourceFileId});
  const refreshed = files[0] && new URL(files[0].url,location.href);
  if (!refreshed || refreshed.origin!==location.origin || refreshed.pathname!==path) throw new Error('原页未找到。');
  const response = await fetchPage(refreshed.href);
  if (!response.ok) throw new Error('原页暂时无法读取。');
  return response.blob();
}

function within(task,ms,message){
  let timer;
  const deadline = new Promise((_,reject) => {timer=setTimeout(()=>reject(new Error(message)),ms);});
  return Promise.race([task,deadline]).finally(()=>clearTimeout(timer));
}

export async function restoreMissingText(cloud,sessionId,pages,onProgress,{assist=false,shouldContinue=()=>true}={}) {
  const assets = new URL('/ocr/',location.href).href;
  let workerError;
  const startupError=new Promise((_,reject)=>{workerError=reject;});
  const opening = createWorker('eng',OEM.LSTM_ONLY,{
    workerPath:assets+'worker.min.js',corePath:assets+'tesseract-core-lstm.wasm.js',
    langPath:assets,workerBlobURL:false,cachePath:'scribe-ocr-v1',errorHandler:()=>workerError(new Error('英文识别组件运行失败，刷新页面后可重试。'))
  });
  let worker;
  try {
    worker = await within(Promise.race([opening,startupError]),60000,'英文识别组件加载超时，请重新打开文献再试。');
  } catch (error) {
    opening.then(value=>value.terminate()).catch(()=>{});
    throw error;
  }
  const progress={total:pages.length,processed:0,saved:0,skipped:0,failed:0,page:0,lastError:''};
  try {
    await worker.setParameters({tessedit_pageseg_mode:PSM.AUTO});
    for (const page of pages) {
      if(!shouldContinue())break;
      progress.page=page.order;
      onProgress?.({...progress});
      try {
        const image=await originalPage(cloud,sessionId,page);
        const prepared=await prepareOCRImage(image).catch(()=>image);
        const recognize=source=>within(Promise.race([worker.recognize(source,{}, {text:true,blocks:true}),startupError]),90000,'本页识别超时。');
        let {data}=await recognize(prepared);
        let paragraphs=paragraphsFromPage(data);
        const hasEnglish=value=>value.some(paragraph=>/[A-Za-z]{2}/.test(paragraph.text));
        if(assist&&(data.confidence<78||(normalize(data.text).match(/[A-Za-z]{2,}/g)||[]).length<45)){
          progress.skipped++;progress.processed++;continue;
        }
        if(data.confidence<35||!hasEnglish(paragraphs)){
          await worker.setParameters({tessedit_pageseg_mode:PSM.SPARSE_TEXT});
          ({data}=await recognize(image));
          paragraphs=paragraphsFromPage(data);
          await worker.setParameters({tessedit_pageseg_mode:PSM.AUTO});
        }
        if(data.confidence<35||!hasEnglish(paragraphs))throw new Error('原页未识别到足够清晰的英文。');
        const result=await cloud.callFunction('scribe-queue',{action:'saveLocalDraft',fileId:page.sourceFileId,paragraphs,assist});
        if(result.saved)progress.saved++;
        else progress.skipped++;
      } catch (error) {
        if(error.status===401||error.status===403||error.message==='本页识别超时。'||error.message.includes('识别组件运行失败'))throw error;
        progress.failed++;progress.lastError=error.message||'此页未能保存识别结果。';
      }
      progress.processed++;
      onProgress?.({...progress});
    }
    return progress;
  } finally {
    await worker.terminate();
  }
}
