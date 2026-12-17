import {meaningOf,scheduleOf} from './review-scheduler.js';
import {MAX_TARGETS,LEVELS,TOPICS,wordKey,isTarget,passageTokens,checkPassage} from './review-passage.js';

export function learnedWords(cards,{book='all',round=null}={}){
  const result=[],now=Date.now();
  for(const card of cards){
    if(card.type!=='word'||!isTarget(card.term)||!meaningOf(card)||(book!=='all'&&card.documentId!==book)||(round&&!round.has(card.id)))continue;
    const review=scheduleOf(card,now);
    if(review.state==='new'||review.suspended)continue;
    const rating=review.log.at(-1)?.rating;
    const priority=rating==='again'?0:rating==='hard'?1:Date.parse(review.dueAt)<=now?2:3;
    result.push({card,priority,time:Date.parse(review.lastReviewedAt)||0});
  }
  result.sort((a,b)=>a.priority-b.priority||b.time-a.time);
  const unique=new Map();
  for(const {card} of result){
    const key=wordKey(card.term);
    if(!unique.has(key))unique.set(key,card);
  }
  return [...unique.values()];
}

export function originalExcerpts(cards){
  const lines=new Set();
  for(const card of cards){
    const match=[card.example,card.context].find(line=>typeof line==='string'&&passageTokens(line).some(t=>wordKey(t)===wordKey(card.term))&&line.trim().length>card.term.length);
    if(!match)return null;
    lines.add(match.trim());
  }
  return {title:'原句回读',paragraphs:[...lines],original:true};
}

export function createPassage({root,esc,button,library,cards,source,shell,isOpen,scrollStage}){
  let scope,round,account,level='B1',topic=TOPICS[0],size=5,pool=[],selected=[],story=null;
  let pending=false,message='',revision=0,editing=-1,warning='';
  let quiz=null,weak=new Set();
  const historyKey='scribe-passages-v1';
  const action=(key,label,extra='',classes='review-btn')=>button('passage-'+key,label,classes,extra);
  function history(){
    try{
      const saved=JSON.parse(localStorage.getItem(historyKey));
      return saved?.library===account&&Array.isArray(saved.items)?saved.items.slice(0,5):[];
    }catch{return [];}
  }
  function saveHistory(items){
    try{localStorage.setItem(historyKey,JSON.stringify({library:account,items:items.slice(0,5)}));warning='';}
    catch{warning='本机空间不足，阅读记录未能保存。';}
  }
  function archive(){
    const ids=selected.map(card=>card.id);
    const item={...story,ids,level,topic,weak:[...weak]};
    saveHistory([item,...history().filter(old=>old?.id!==item.id)]);
  }
  function recent(){
    const items=history();
    if(!items.length)return '';
    return '<section class="passage-recent"><h3>最近阅读 · 仅保留本机最近 5 篇</h3>'+items.map((item,i)=>
      '<div>'+action('reopen',esc(item?.title)+' <small>'+esc(item?.level)+' · '+(item?.ids?.length||0)+' 词</small>','data-index="'+i+'"','review-btn quiet')+
      action('delete','移除','data-index="'+i+'"','review-btn quiet')+'</div>').join('')+'</section>';
  }
  function reopen(i){
    const item=history()[i],all=cards(),byId=new Map(all.map(card=>[card.id,card]));
    const targets=Array.isArray(item?.ids)?item.ids.map(id=>byId.get(id)):[];
    const checked=targets.every(Boolean)&&targets.length&&learnedWords(targets).length===targets.length&&checkPassage(item,targets.map(card=>card.term));
    if(!checked){message='原词卡已变更、暂停或移除，暂时无法重读。';render();return;}
    scope='all';round=null;pool=learnedWords(all);
    selected=targets;size=targets.length;level=item.level;topic=item.topic;
    story={...checked,id:item.id};weak=new Set(Array.isArray(item.weak)?item.weak.filter(n=>Number.isInteger(n)&&targets[n]):[]);
    quiz=null;message='';readStory();
  }
  function open(book,ids){
    if(account!==library()){level='B1';topic=TOPICS[0];size=5;}
    account=library();scope=book;round=ids;story=null;warning='';message='';pending=false;revision++;
    reset();
  }
  function reset(){
    const all=cards();editing=-1;
    pool=learnedWords(all,{book:scope,round});
    selected=pool.slice(0,size);
    render(all);
  }
  const option=(value,label,chosen)=>'<option value="'+esc(value)+'" '+(value===chosen?'selected':'')+'>'+esc(label)+'</option>';
  function render(all=cards()){
    if(!isOpen())return;
    const books=new Map();
    for(const card of all)if(card.type==='word'&&card.documentId)books.set(card.documentId,card.documentTitle||'未命名阅读本');
    const limit=Math.min(pool.length,MAX_TARGETS);
    const settings='<div class="passage-options"><label>选词范围<select data-pick="book">'+option('all','全部阅读本',round?'':scope)+
      (round?option('round','刚才这一轮','round'):'')+[...books].map(([key,name])=>option(key,name,round?'':scope)).join('')+'</select></label>'+
      (limit?'<label>目标词数<select data-pick="size">'+Array.from({length:limit},(_,i)=>option(i+1,(i+1)+' 个',selected.length)).join('')+'</select></label>'+
      '<label>文章难度<select data-pick="level">'+Object.entries(LEVELS).map(([key,name])=>option(key,key+' · '+name,level)).join('')+'</select></label>'+
      '<label>主题<select data-pick="topic">'+TOPICS.map(name=>option(name,name,topic)).join('')+'</select></label>':'')+'</div>';
    const canSwap=selected.length<pool.length;
    const preview=selected.map((card,i)=>canSwap?
      action('edit',esc(card.term)+' <small>↔</small>','lang="en" data-index="'+i+'" aria-label="替换 '+esc(card.term)+'" aria-pressed="'+(editing===i)+'"','swap-term'):
      '<span lang="en">'+esc(card.term)+'</span>').join('');
    const used=new Set(selected.map(card=>wordKey(card.term)));
    const editor=canSwap&&selected[editing]?'<label class="passage-replace">将 '+esc(selected[editing].term)+' 替换为<select data-pick="swap">'+
      '<option value="">选择一个词</option>'+pool.map((card,i)=>used.has(wordKey(card.term))?'':option(i,card.term+' · '+meaningOf(card).slice(0,30))).join('')+'</select></label>':'';
    root.innerHTML=shell()+'<section class="review-paper passage-setup"><div class="eyebrow">READ IN CONTEXT</div><h2>在新故事里遇见熟词</h2>'+
      '<p>用正式学习中评价过的单词生成英文短文。优先选上次忘记、吃力和已到期的词，同一拼写只选一次。</p>'+
      '<fieldset '+(pending?'disabled':'')+'>'+settings+
      (limit?'<div class="passage-preview"><b>已选 '+selected.length+' / '+pool.length+' 个已学词</b>'+
      (canSwap?action('shuffle','换一组','','review-btn quiet'):'')+'</div><div class="passage-chips">'+preview+'</div>'+editor:'')+
      '</fieldset>'+(message?'<p class="review-error" role="alert">'+esc(message)+'</p>':'')+
      '<div class="review-home-actions">'+(!limit?action('plan','返回学习计划')+'<span>此范围还没有可用的已学单词。请先学习并评价一张单词卡。</span>':
      pending?'<span role="status">正在写作并核对每个目标词…</span>'+action('cancel','停止等待'):
      action('generate','生成复习文章 →','','review-btn primary')+(originalExcerpts(selected)?action('original','直接读原句'):''))
      +'</div>'+(limit?'<p class="review-micro">每篇最多选 '+MAX_TARGETS+' 个目标词。生成时仅发送目标词、释义、主题和难度给已配置的 AI。直接读原句无需联网。</p>':'')+'</section>'+(warning?'<p role="alert">'+esc(warning)+'</p>':'')+(pending?'':recent());
  }
  function refresh(){
    if(account!==library()){open('all',null);return;}
    const all=cards(),next=learnedWords(all,{book:scope,round});
    const signature=list=>JSON.stringify(list.map(card=>[card.id,card.term,meaningOf(card),card.context,card.example]));
    if(signature(next)===signature(pool)&&selected.every(word=>all.some(card=>card.id===word.id&&
      wordKey(word.term)===wordKey(card.term)&&!scheduleOf(card).suspended&&scheduleOf(card).state!=='new'&&meaningOf(word)===meaningOf(card))))return;
    revision++;pending=false;story=null;message='词卡已更新，已重新核对选词范围。';reset();
  }
  async function generate(){
    const token=++revision;
    pending=true;message='';render();
    let timeout;
    try{
      const targets=selected.map(card=>({word:card.term,meaning:meaningOf(card).slice(0,120)}));
      if(!window.__scribeCloud?.callFunction)throw new Error('AI 服务暂未连接。');
      const value=await Promise.race([
        window.__scribeCloud.callFunction('scribe-study',{action:'passage',targets,level,topic}),
        new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('生成超时。')),60000);})
      ]);
      if(token!==revision||!isOpen())return;
      refresh();
      if(token!==revision)return;
      const checked=checkPassage(value,targets.map(t=>t.word));
      if(!checked)throw new Error('正文没有覆盖全部目标词。');
      story={...checked,id:globalThis.crypto?.randomUUID?.()||String(Date.now())};
      quiz=null;weak=new Set();archive();
    }catch(error){
      if(token===revision)message=(error.message||'生成失败。')+' 可重试或换一组词。';
    }finally{
      clearTimeout(timeout);
      if(token===revision&&isOpen()){
        pending=false;
        if(account!==library())open('all',null);
        else if(story)readStory();else render();
      }
    }
  }
  function readStory(){
    const index=new Map(selected.map((card,i)=>[wordKey(card.term),i]));
    const tokens=[];
    const highlight=line=>passageTokens(line).map(token=>{
      const n=index.get(wordKey(token));
      if(n!==undefined)tokens.push(token);
      return n===undefined?esc(token):action('lookup',quiz?.has(n)?'_____':esc(token),'data-target="'+n+'" aria-pressed="false"','passage-word');
    }).join('');
    root.innerHTML=shell()+'<div class="passage-bar">'+action('back','← 重新选词')+
      '<span>'+(story.original?'原文摘录':esc(level)+' · '+esc(topic))+'　'+selected.length+' 个目标词</span></div>'+
      '<div class="passage-grid"><article class="review-paper passage-body"><h2>'+highlight(story.title)+'</h2>'+
      story.paragraphs.map(line=>'<p lang="en">'+highlight(line)+'</p>').join('')+'</article>'+
      '<aside class="passage-gloss"><div class="passage-lookup" aria-live="polite"></div><div class="passage-progress" aria-live="polite"></div></aside></div>';
    root.querySelectorAll('[data-target]').forEach((item,i)=>{item.original=tokens[i];});
    closeGloss();showProgress();scrollStage('.passage-bar');
  }
  function showProgress(){
    const summary=quiz?.size?'还剩 '+quiz.size+' 个词。想好后点空格核对。':quiz?'已完成自测 · '+weak.size+' 个词还要练':'先猜词义，再点高亮词。';
    root.querySelector('.passage-progress').innerHTML='<p>'+summary+'</p>'+
      (quiz?action('unmask','显示全文'):action('quiz','遮词自测'))+
      (weak.size&&!quiz?.size?action('weak','再练 '+weak.size+' 词','','review-btn primary'):'')+
      '<small>自测不改变间隔复习计划。</small>'+(warning?'<p role="alert">'+esc(warning)+'</p>':'');
  }
  function closeGloss(){
    const panel=root.querySelector('.passage-lookup');
    panel.replaceChildren();panel.parentElement.classList.remove('expanded');
    for(const item of root.querySelectorAll('[data-target]')){
      item.setAttribute('aria-pressed','false');
      const masked=quiz?.has(Number(item.dataset.target));
      item.textContent=masked?'_____':item.original;
      if(masked)item.setAttribute('aria-label','查看第 '+(Number(item.dataset.target)+1)+' 个词');
      else item.removeAttribute('aria-label');
    }
  }
  function lookup(n){
    const card=selected[n];if(!card)return;
    closeGloss();
    for(const item of root.querySelectorAll('[data-target]'))if(Number(item.dataset.target)===n){
      item.setAttribute('aria-pressed','true');item.textContent=item.original;item.removeAttribute('aria-label');
    }
    const panel=root.querySelector('.passage-lookup');
    panel.innerHTML='<div>'+action('close','收起','','review-btn quiet')+'<strong lang="en">'+esc(card.term)+'</strong> '+esc(card.phonetic)+'</div>'+
      '<p>'+esc(meaningOf(card))+'</p>'+
      (quiz?.has(n)?'<div class="passage-grade">'+action('again','还要练','data-index="'+n+'"')+
        action('known','记得','data-index="'+n+'"','review-btn primary')+'</div>':'')+
      '<small>'+esc(source(card))+'</small><blockquote lang="en">'+esc(card.example||card.context)+'</blockquote>'+
      button('original','回原文 ↗','review-btn quiet','data-id="'+esc(card.id)+'"');
    panel.parentElement.classList.add('expanded');panel.parentElement.scrollTop=0;
    const current=root.querySelector('[data-target="'+n+'"]:focus');
    if(current&&window.innerWidth<=850&&current.getBoundingClientRect().bottom>panel.getBoundingClientRect().top-24)current.scrollIntoView?.({block:'center'});
  }
  root.addEventListener('change',event=>{
    const key=event.target.dataset.pick,value=event.target.value;
    if(!key||pending||!isOpen())return;
    if(account!==library()){open('all',null);return;}
    message='';
    if(key==='swap'&&value&&pool[Number(value)]&&selected[editing]){
      selected[editing]=pool[Number(value)];editing=-1;render();return;
    }
    if(key==='level')level=value;
    if(key==='topic')topic=value;
    if(key==='size'){
      size=Number(value);editing=-1;
      const used=new Set(selected.map(card=>wordKey(card.term)));
      selected=selected.concat(pool.filter(card=>!used.has(wordKey(card.term)))).slice(0,size);render();
    }
    if(key==='book'){scope=value;round=null;reset();}
  });
  function handle(key,target){
    if(!isOpen())return;
    if(account!==library()){open('all',null);return;}
    if(key==='cancel'){revision++;pending=false;render();return;}
    if(pending)return;
    if(key==='edit'){
      const index=Number(target.dataset.index);editing=editing===index?-1:index;render();
      root.querySelector('[data-pick=swap]')?.focus({preventScroll:true});
    }
    if(key==='reopen')reopen(Number(target.dataset.index));
    if(key==='delete'){saveHistory(history().filter((_,i)=>i!==Number(target.dataset.index)));render();}
    if(key==='shuffle'){
      editing=-1;
      const shuffled=[...pool];
      for(let i=shuffled.length-1;i>0;i--){
        const j=Math.floor(Math.random()*(i+1));[shuffled[i],shuffled[j]]=[shuffled[j],shuffled[i]];
      }
      const used=new Set(selected.map(card=>wordKey(card.term)));
      shuffled.sort((a,b)=>Number(used.has(wordKey(a.term)))-Number(used.has(wordKey(b.term))));
      selected=shuffled.slice(0,size);message='';render();
    }
    if(key==='generate'){
      const before=revision;refresh();
      if(before===revision)generate();
    }
    if(key==='original'){quiz=null;weak=new Set();story=originalExcerpts(selected);if(story)readStory();}
    if(key==='lookup')lookup(Number(target.dataset.target));
    if(key==='close')closeGloss();
    if(key==='quiz'||key==='weak'){
      quiz=key==='weak'?new Set(weak):new Set(selected.map((_,n)=>n));
      readStory();
    }
    if(key==='unmask'){quiz=null;readStory();}
    if(key==='again'||key==='known'){
      const n=Number(target.dataset.index);
      if(!quiz?.delete(n))return;
      if(key==='again')weak.add(n);else weak.delete(n);
      if(!story.original)archive();
      closeGloss();showProgress();
    }
    if(key==='back'){story=null;editing=-1;message='';render();}
  }
  return {open,handle,refresh};
}
