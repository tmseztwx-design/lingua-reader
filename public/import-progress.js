/* Shared progress card for upload, phone intake and saved books. */
(function () {
  function mount(host) {
    if (!host) return function () {};
    host.innerHTML = '<section class="import-journey" data-state="working"><div class="journey-illustration" aria-hidden="true"><img class="translator-poster" src="/illustrations/translator-rear.jpg" alt="" width="1536" height="1024"></div><div class="journey-copy"><p class="journey-kicker">SCRIBE · 翻译工作室</p><h2></h2><div class="journey-meter" role="progressbar" aria-label="整批导入进度" aria-valuemin="0" aria-valuemax="100"><i></i></div><div class="journey-detail"><span class="journey-message" role="status"></span><strong></strong></div><ol class="journey-stages" aria-label="处理阶段"></ol></div></section>';
    const card=host.firstElementChild;
    const illustration=card.querySelector('.journey-illustration');
    const animate=()=>{if(illustration.isConnected)window.__scribeMountStudio?.(illustration)?.catch(()=>{});};
    if(window.__scribeMountStudio)animate();else window.addEventListener('scribe-studio-ready',animate,{once:true});
    const title=card.querySelector('h2');
    const meter=card.querySelector('.journey-meter');
    const detail=card.querySelector('.journey-message');
    const percent=card.querySelector('strong');
    const stages=card.querySelector('ol');
    const labels=['原件保存','文字识别','结构审校','逐段翻译'];
    const marks=labels.map(label=>{
      const item=document.createElement('li');
      item.textContent=label;stages.appendChild(item);return item;
    });
    return function update(value) {
      const total=Math.max(1,value.total||0);
      const counts=value.counts||[0,0,0,0];
      const ratio=100*counts.reduce((sum,count)=>sum+Math.min(total,Math.max(0,count||0)),0)/(4*total);
      const progress=value.ready?100:Math.min(99,Math.floor(ratio));
      const step=counts.findIndex(count=>(count||0)<total);
      card.dataset.state=value.ready?'ready':value.blocked?'blocked':value.error?'error':value.retryAfterMs?'waiting':'working';
      title.textContent=value.ready?'双语文献已就绪':value.blocked?'AI 服务需要管理员处理':value.error?'导入需要重试':value.retryAfterMs?'云端繁忙，等待自动续跑':['正在保存原件','正在识别文字','正在核对排版','正在生成中英对照'][step]||'正在核对整批结果';
      meter.setAttribute('aria-valuenow',String(progress));
      meter.style.setProperty('--journey-progress',progress+'%');
      percent.textContent=progress+'%';
      const message=value.blocked?.message||value.error||value.message||(value.retryAfterMs?'已保存当前进度 · 约 '+Math.ceil(value.retryAfterMs/1000)+' 秒后再试':counts[0]>=total?'原件已保存 · '+(counts[3]||0)+' / '+total+' 页双语就绪':'正在按确认的顺序保存整批原件');
      if(detail.textContent!==message)detail.textContent=message;
      marks.forEach((mark,index)=>{
        mark.dataset.state=(counts[index]||0)>=total?'done':index===step?'current':'next';
        if(index===step)mark.setAttribute('aria-current','step');else mark.removeAttribute('aria-current');
      });
    };
  }
  function fromBatch(status) {
    const files=status.files||[];
    const total=status.totalPages??(files.length||status.fileCount);
    const ready=status.bilingualReady??status.ocrStatus==='complete';
    const bilingual=status.bilingualCount??files.filter(file=>file.ocrStatus==='complete').length;
    const transcribed=status.textCount??files.filter(file=>file.ocrStage&&file.ocrStage!=='transcribe').length;
    const reviewed=status.reviewedCount??files.filter(file=>['translate','bilingual'].includes(file.ocrStage)).length;
    const counts=[status.completed?total:status.fileCount,ready?total:Math.max(transcribed,bilingual),ready?total:Math.max(reviewed,bilingual),ready?total:bilingual];
    let message='';
    if(status.localProgress)message='原件已保存 · 正在辅助识别文字';
    return {total,counts,ready,message,blocked:status.aiBlocked,retryAfterMs:status.retryAfterMs||0,error:status.ocrStatus==='partial'?(status.firstError?.ocrError||'部分页面待重试，已保存处理进度。'):''};
  }
  window.__scribeImportProgress={mount,fromBatch};
})();
