import {probeText} from '../worker/ai-probe-fixture.js';
export const sampleBlocks=[
 {kind:'title',text:'Learning from evidence',translation:'从证据中学习'},
 {kind:'heading',level:1,text:'1. A simple example',translation:'一、一个简单例子'},
 {kind:'callout',boxRole:'example',text:'Birds have feathers. A robin is a bird.',translation:'鸟类有羽毛。知更鸟是一种鸟。'},
 {kind:'paragraph',text:'Therefore, a robin has feathers.',translation:'因此，知更鸟有羽毛。'},
 {kind:'caption',text:'Sample 742',translation:'样例742'}];
export async function successfulProbe(_url,request){
 const body=JSON.parse(request.body),parts=body.input?.[0].content||body.messages?.[0].content;
 const prompt=parts[0].text;
 const output=prompt.includes('逐字转录图片')?probeText:prompt.includes('正文初稿')?JSON.stringify(sampleBlocks):prompt.includes('单词：evidence')?JSON.stringify([{phonetic:'/ˈevɪdəns/',gloss:'证据',meaning:'指支持判断的事实与证据。'}]):JSON.stringify(['鸟类有羽毛。','因此，知更鸟有羽毛。']);
 return body.messages?Response.json({choices:[{finish_reason:'stop',message:{content:output}}],usage:{prompt_tokens:10,completion_tokens:10}}):Response.json({status:'completed',output_text:output});
}
