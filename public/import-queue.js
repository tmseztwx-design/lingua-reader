(function () {
  function ready(callback) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', callback);
    else callback();
  }

  ready(function () {
    var input = document.querySelector('#fileInput');
    var picker = document.querySelector('#chooseImportFiles');
    var selectionStatus = document.querySelector('#importSelectionStatus');
    var drop = document.querySelector('#drop');
    var button = document.querySelector('#process');
    var row = document.querySelector('#fileRow');
    if (!input || !drop || !button || !row) return;
    if (picker) picker.addEventListener('click', function () {
      // Do not surprise someone who has the next file chooser open.
      if(visibleCloudBatch)visibleCloudBatch.autoOpen=false;
      input.click();
    });

    function showSelectionStatus(message, failed) {
      if (!selectionStatus) return;
      selectionStatus.textContent = message;
      selectionStatus.hidden = !message;
      selectionStatus.style.color = failed ? 'var(--danger, #a32e42)' : '';
    }

    if (sessionStorage.getItem('scribe-open-import-reader') === '1') {
      sessionStorage.removeItem('scribe-open-import-reader');
      var readerNav = window.document.querySelector('.nav button[data-view="reader"]');
      if (readerNav) readerNav.click();
    }
    new MutationObserver(function () {
      if (!/处理完成/.test(button.textContent)) return;
      sessionStorage.setItem('scribe-open-import-reader', '1');
      setTimeout(function () { window.location.reload(); }, 350);
    }).observe(button, { childList: true, characterData: true, subtree: true });

    var queue = [];
    var sources = [];
    var engine = window.__scribeUploads;
    var draftScope = null, persistTimer, draftWrite = Promise.resolve();
    var restoring = false;
    async function ownerScope(owner) {
      var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(owner));
      return 'desktop:' + Array.from(new Uint8Array(digest), function(n){return n.toString(16).padStart(2,'0');}).join('');
    }
    async function scope() {
      if (!draftScope)draftScope=await ownerScope(localStorage.getItem('scribe-library-key')||'local');
      return draftScope;
    }
    function persist() {
      if (!engine) return Promise.resolve();
      clearTimeout(persistTimer);
      var items=queue.slice();
      var options={sources:sources.slice(),cloudSession:cloudSession,locked:locked,localSession:button.dataset.sessionId||'',serverDocument:serverDocument};
      draftWrite=draftWrite.catch(function(){}).then(async function(){
        await engine.saveDraft(await scope(),items,options);
      });
      return draftWrite;
    }
    function persistSoon() { if(engine){clearTimeout(persistTimer);persistTimer=setTimeout(function(){persist().catch(function(error){hintText.textContent=error.message;});},400);} }
    var working = false;
    var locked = false;
    var currentDocument = null;
    var serverDocument = null;
    var style = document.createElement('style');
    style.textContent = '.computer-queue{display:grid;gap:8px;margin-top:14px}.computer-queue:empty{display:none}.computer-queue-item{display:grid;grid-template-columns:30px minmax(0,1fr) auto;gap:10px;align-items:center;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:#fff}.computer-queue-item[draggable="true"]{cursor:grab}.computer-queue-item.dragging{opacity:.45}.computer-queue-item.drop-target{border-color:#6d8bce;box-shadow:0 -2px 0 #6d8bce}.computer-queue-number{display:grid;place-items:center;width:27px;height:27px;border-radius:50%;background:#edf2ff;color:#4664b7;font-size:12px;font-weight:800}.computer-queue-copy{min-width:0}.computer-queue-copy b,.computer-queue-copy small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.computer-queue-copy small{color:var(--muted);font-size:12px}.computer-queue-actions{display:flex;gap:5px}.computer-queue-actions button{width:30px;height:30px;border:1px solid var(--line);border-radius:7px;background:#fff;color:var(--ink)}.computer-queue-actions button:disabled{opacity:.35}.computer-queue-item.uploading{border-color:#aebee7;background:#f5f8ff}.computer-queue-item.uploaded{border-color:#b5dacd;background:#f3faf7}.computer-queue-item.error{border-color:#e5b7ae;background:#fff7f5}.computer-queue-tools{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:10px;color:var(--muted);font-size:12px;flex-wrap:wrap}.append-banner{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:14px;padding:10px 13px;border:1px solid #d8c9a5;border-radius:10px;background:#fdf7e8;color:#6d5725;font-size:13px}.append-banner button{border:0;background:none;color:#8a6a2c;font:inherit;font-size:12px;cursor:pointer;text-decoration:underline}.computer-queue-tools button{border:0;background:none;color:#8b5260;font:inherit;cursor:pointer}.computer-queue-sort{display:flex;align-items:center;gap:6px}.computer-queue-sort button{border:1px solid var(--line);border-radius:7px;background:#fff;color:var(--ink);padding:4px 9px;font-size:12px;cursor:pointer}.computer-queue-sort button:disabled{opacity:.35;cursor:not-allowed}.computer-queue-sort button:hover:not(:disabled){border-color:#9fb3ea;color:#3857a8}.import-wait{display:inline-flex;align-items:center;gap:8px}.import-wait:before{content:"";width:14px;height:14px;border:2px solid #9eadd4;border-top-color:#4f6fca;border-radius:50%;animation:import-spin .8s linear infinite}@keyframes import-spin{to{transform:rotate(360deg)}}.source-reading-text{width:min(100%,960px);align-self:stretch;justify-self:center;padding:clamp(22px,5vw,64px);background:#fff;color:#253047;border-radius:9px;font:clamp(19px,2vw,27px)/1.8 Georgia,"Noto Serif SC",serif;white-space:pre-wrap;overflow-wrap:anywhere}.source-reading-text .word{cursor:pointer;border-radius:3px}.source-reading-text .word:hover{background:#edf3ff}.source-reading-text .word.captured{background:#dce8ff;box-shadow:inset 0 -2px #5b79ce}.source-original-label{justify-self:start;margin:8px 0 0;color:var(--muted);font-size:12px}@media(max-width:680px){.computer-queue-item{grid-template-columns:27px minmax(0,1fr) auto;padding:9px}.computer-queue-actions{gap:2px}.computer-queue-actions button{width:27px;height:27px}}';
    document.head.appendChild(style);
    var queueStyle=document.createElement('style');
    queueStyle.textContent='.computer-queue{max-height:min(55vh,540px);overflow:auto;overscroll-behavior:contain}.computer-queue-item{content-visibility:auto;contain-intrinsic-size:auto 64px}';document.head.appendChild(queueStyle);

    input.multiple = true;
    input.accept = '.pdf,.doc,.docx,.jpg,.jpeg,.png,.heic,.heif,.txt';
    var formats=drop.querySelector('p.muted');if(formats)formats.textContent='从电脑选择 PDF、DOCX、JPG、PNG、TXT；HEIC 和旧版 DOC 请先转换';
    var hint = input.parentElement.querySelector('.tiny.muted');
    if (hint) hint.textContent = '支持多选和拖入文件。确认顺序后整批上传云端，双语转换期间保持网站打开，进度可从书库恢复。';
    var notice = document.querySelector('#upload .notice');
    if (notice) notice.innerHTML = '<b>云端处理：</b>原件按确认顺序上传并保存；整批送达后并行识别、对照原图审校并翻译。失败页保留原件，可重试。识别消耗项目 AI 额度。';
    var labels = document.querySelectorAll('#steps .step');
    ['保存原件与顺序', '读取文档页面', '识别图片文字', '整理可读文本', '生成互动精读页', '保留原文与页码', '加入书库和学习区'].forEach(function (label, index) {
      if (labels[index]) labels[index].lastChild.textContent = label;
    });

    var list = document.createElement('div');
    list.className = 'computer-queue';
    list.id = 'computerQueue';
    var tools = document.createElement('div');
    tools.className = 'computer-queue-tools';
    tools.innerHTML = '<span id="computerQueueHint">确认页序后并发上传；完成快慢不会改变页序</span><span class="computer-queue-sort">排序：<button id="sortQueueByName" type="button">按名称</button><button id="sortQueueByTime" type="button">按上传时间</button></span><button id="clearComputerQueue" type="button">清空队列</button>';
    row.insertAdjacentElement('afterend', list);
    list.insertAdjacentElement('afterend', tools);
    var progressHost = document.createElement('div');
    progressHost.className = 'import-journey-host';
    progressHost.hidden = true;
    list.insertAdjacentElement('afterend', progressHost);
    var displayProgress = window.__scribeImportProgress?.mount(progressHost);
    var lastJourney, visibleCloudBatch;
    function showJourney(value) {
      lastJourney=value;
      progressHost.hidden=false;
      displayProgress?.(value);
    }
    function setBusyLabel(label) {
      button.toggleAttribute('data-import-active',working);
      button.setAttribute('aria-busy',String(working));
      if(label)button.textContent=label;
    }
    var hintText = tools.querySelector('#computerQueueHint');
    var clearButton = tools.querySelector('#clearComputerQueue');
    // 续传模式：从精读页「＋ 添加页面」进入，本批识别完成后并入该文献末尾，不再生成新书。
    var appendInfo = null;
    try { appendInfo = JSON.parse(sessionStorage.getItem('scribe-append-into') || 'null'); } catch (error) {}
    if (appendInfo && appendInfo.title) {
      var appendBanner = document.createElement('div');
      appendBanner.className = 'append-banner';
      var bannerText = document.createElement('span');
      bannerText.textContent = '续传模式：本次上传的页面将追加到《' + appendInfo.title + '》末尾。';
      var bannerCancel = document.createElement('button');
      bannerCancel.type = 'button';
      bannerCancel.textContent = '取消续传';
      bannerCancel.addEventListener('click', function () {
        sessionStorage.removeItem('scribe-append-into');
        if(cloudSession){cloudSession.appendInto=null;persistSoon();}
        appendBanner.remove();
      });
      appendBanner.append(bannerText, bannerCancel);
      row.insertAdjacentElement('beforebegin', appendBanner);
    }
    var sortNameButton = tools.querySelector('#sortQueueByName');
    var sortTimeButton = tools.querySelector('#sortQueueByTime');
    var addSequence = 0;

    function fileNameHeader(name) {
      var bytes = new TextEncoder().encode(name);
      var binary = Array.from(bytes, function (value) { return String.fromCharCode(value); }).join('');
      return btoa(binary);
    }
    function formatBytes(value) {
      return value < 1024 * 1024 ? (value / 1024).toFixed(0) + ' KB' : (value / 1024 / 1024).toFixed(1) + ' MB';
    }
    function render() {
      list.innerHTML = '';
      var showFiles=!locked&&!working;
      list.hidden=!showFiles;
      row.hidden=!showFiles;
      var stages=document.querySelector('#steps');if(stages)stages.hidden=!showFiles;
      tools.querySelector('.computer-queue-sort').hidden=!showFiles;
      if(showFiles){progressHost.hidden=true;lastJourney=undefined;}
      setBusyLabel();
      (showFiles?queue:[]).forEach(function (item, index) {
        var entry = document.createElement('div');
        entry.className = 'computer-queue-item ' + (item.state || '');
        entry.dataset.index = String(index);
        entry.draggable = !locked && !working;
        var number = document.createElement('span');
        number.className = 'computer-queue-number';
        number.textContent = String(index + 1);
        var copy = document.createElement('div');
        copy.className = 'computer-queue-copy';
        var name = document.createElement('b');
        name.textContent = item.file.name;
        var meta = document.createElement('small');
        meta.textContent = formatBytes(item.file.size) + (item.state === 'uploaded' ? ' · 已保存' : item.state === 'uploading' ? ' · 上传中' : item.state === 'error' ? ' · 上传失败，可重试' : ' · 等待上传');
        copy.append(name, meta);
        var actions = document.createElement('div');
        actions.className = 'computer-queue-actions';
        [['↑', function () { move(index, -1); }], ['↓', function () { move(index, 1); }], ['×', function () { remove(index); }]].forEach(function (spec, actionIndex) {
          var control = document.createElement('button');
          control.type = 'button';
          control.textContent = spec[0];
          control.setAttribute('aria-label', actionIndex === 0 ? '上移' : actionIndex === 1 ? '下移' : '移除');
          control.disabled = locked || working || (actionIndex === 0 && index === 0) || (actionIndex === 1 && index === queue.length - 1);
          control.addEventListener('click', spec[1]);
          actions.appendChild(control);
        });
        entry.append(number, copy, actions);
        item.element = entry;
        list.appendChild(entry);
      });
      tools.hidden = !queue.length;
      tools.style.display = tools.hidden ? 'none' : '';
      clearButton.disabled = working || expanding || restoring || !queue.length;
      clearButton.textContent=locked?'取消本机上传队列':'清空队列';
      var legacyClear=document.querySelector('#clearFile');if(legacyClear)legacyClear.disabled=working||expanding||restoring;
      sortNameButton.disabled = locked || working || queue.length < 2;
      sortTimeButton.disabled = locked || working || queue.length < 2;
      input.disabled = locked || working || expanding || restoring;
      if (picker) {
        picker.disabled = input.disabled;
        picker.textContent = expanding ? '正在准备文件…' : restoring ? '正在恢复队列…' : '选择文件';
      }
      button.disabled = !queue.length || working || expanding || restoring;
      if (!locked && !working) button.textContent = queue.length ? '确认顺序，上传全部 ' + queue.length + ' 个文件' : '开始云端处理';
      if (queue.length && !locked && !working) hintText.textContent = '可拖动换位，也可用 ↑ ↓ 或按名称/时间排序；上传开始后顺序锁定';
    }
    function updateItem(item) {
      if(!item.element)return;
      item.element.className='computer-queue-item '+(item.state||'');
      item.element.querySelector('small').textContent=formatBytes(item.file.size)+(item.state==='uploaded'?' · 已保存':item.state==='uploading'?' · 上传中 '+(item.percent||0)+'%':item.state==='error'?' · 上传失败，可重试':' · 等待上传');
    }
    var dragIndex = null;
    function finishDrag() {
      dragIndex = null;
      list.querySelectorAll('.dragging,.drop-target').forEach(function (item) { item.classList.remove('dragging', 'drop-target'); });
      render();
    }
    list.addEventListener('dragstart', function (event) {
      var item = event.target.closest && event.target.closest('.computer-queue-item');
      if (!item || locked || working) { event.preventDefault(); return; }
      dragIndex = Number(item.dataset.index);
      event.dataTransfer.effectAllowed = 'move';
      try { event.dataTransfer.setData('text/plain', ''); } catch (error) {}
      item.classList.add('dragging');
    });
    list.addEventListener('dragover', function (event) {
      if (dragIndex === null) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      var item = event.target.closest && event.target.closest('.computer-queue-item');
      list.querySelectorAll('.drop-target').forEach(function (entry) { entry.classList.remove('drop-target'); });
      if (item && Number(item.dataset.index) !== dragIndex) item.classList.add('drop-target');
    });
    list.addEventListener('drop', function (event) {
      if (dragIndex === null) return;
      event.preventDefault();
      var item = event.target.closest && event.target.closest('.computer-queue-item');
      if (item) {
        var target = Number(item.dataset.index);
        if (target !== dragIndex) queue.splice(target, 0, queue.splice(dragIndex, 1)[0]);
      }
      finishDrag();
    });
    list.addEventListener('dragend', finishDrag);
    function sortQueue(compare) {
      if (locked || working || queue.length < 2) return;
      queue.sort(compare);
      persistSoon();
      render();
    }
    sortNameButton.addEventListener('click', function () {
      sortQueue(function (left, right) { return left.file.name.localeCompare(right.file.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }); });
    });
    sortTimeButton.addEventListener('click', function () {
      sortQueue(function (left, right) { return left.addedAt - right.addedAt || left.seq - right.seq; });
    });
    function move(index, delta) {
      if (locked || working) return;
      var target = index + delta;
      if (target < 0 || target >= queue.length) return;
      var item = queue[index];
      queue[index] = queue[target];
      queue[target] = item;
      persistSoon();
      render();
    }
    function remove(index) {
      if (locked || working) return;
      var removed=queue.splice(index, 1);
      if(engine)engine.discardItems(removed).catch(function(){});
      if(engine&&removed[0]?.sourceId&&!queue.some(function(item){return item.sourceId===removed[0].sourceId;})){
        var unused=sources.filter(function(item){return item.sourceId===removed[0].sourceId;});
        sources=sources.filter(function(item){return item.sourceId!==removed[0].sourceId;});engine.discardItems(unused).catch(function(){});
      }
      persistSoon();
      render();
    }
    // PDF 先在浏览器里拆成逐页图片再入队：一页一个文件，大 PDF 不会超出云端读取上限，每页单独识别与翻译。
    var expanding = false;
    function isPdf(file) { return /\.pdf$/i.test(file.name || '') || file.type === 'application/pdf'; }
    async function expandPdfs(files) {
      var result = [], failed = [];
      for (var index = 0; index < files.length; index++) {
        var file = files[index];
        if (!isPdf(file) || typeof window.__scribeExplodePdf !== 'function') { result.push({ file: file }); continue; }
        try {
          hintText.textContent = '正在拆分 PDF：' + file.name + ' · 读取中…';
          var stem = file.name.replace(/\.pdf$/i, '');
          var pages = await window.__scribeExplodePdf(file, function (done, total) { hintText.textContent = '正在拆分 PDF：' + file.name + ' · 第 ' + done + ' / ' + total + ' 页（请保持本页在前台）'; });
          pages.forEach(function (page) { result.push({ file: page, source: stem }); });
        } catch (error) {
          console.warn('[scribe] PDF 拆页失败', error);
          // 拆页失败且超过云端单次上限的整份 PDF 注定无法识别：不入队，明确提示，而不是上传到云端才报错。
          if (file.size > 8 * 1024 * 1024) { failed.push(file.name); continue; }
          failed.push(file.name);
          result.push({ file: file });
        }
      }
      return { items: result, failed: failed };
    }
    async function addFiles(files) {
      if (locked || working || expanding || restoring) return;
      var picked = Array.from(files || []);
      if (!picked.length) return;
      expanding = true;
      visibleCloudBatch = null;
      render();
      showSelectionStatus('已选中 ' + picked.length + ' 个文件，正在准备…');
      var expanded = null, preparationError = null;
      try {
        if(engine){
          var prepared=await engine.prepareSelection(picked,{existing:queue.length,onProgress:function(done,total){
            showSelectionStatus('正在准备 PDF，第 ' + done + ' / ' + total + ' 页');
          }});
          prepared.items.forEach(function(item){item.seq=addSequence++;queue.push(item);});
          sources=sources.concat(prepared.sources);
          await persist();
          expanded={items:[],failed:[]};
        }else{
        expanded = await expandPdfs(picked);
        expanded.items.forEach(function (entry) {
          queue.push({ file: entry.file, source: entry.source || '', state: '', addedAt: Date.now(), seq: addSequence++ });
        });
        }
      } catch(error){preparationError=error;}
      finally { expanding = false; button.disabled = false;render(); }
      if(preparationError){
        var message = '无法准备所选文件。' + (preparationError.message || '请重新选择后再试。');
        showSelectionStatus(message, true);
        hintText.textContent = message;
        return;
      }
      if (queue.length) {
        row.classList.add('show');
        document.querySelector('#fileName').textContent = queue.length + ' 个文件已加入队列';
        document.querySelector('#fileMeta').textContent = expanded && expanded.failed.length
          ? expanded.failed.join('、') + ' 无法在浏览器拆页：不超过 8 MB 的将整份上传，超过 8 MB 的已跳过（请保持本页在前台，重新添加该文件）。'
          : '确认顺序后，整批处理';
        render();
        showSelectionStatus('已加入队列，共 ' + queue.length + ' 项。请核对顺序后开始上传。');
      }
    }

    document.addEventListener('change', function (event) {
      if (event.target !== input) return;
      event.stopImmediatePropagation();
      addFiles(input.files);
      input.value = '';
    }, true);
    document.addEventListener('drop', function (event) {
      if (!event.target.closest || !event.target.closest('#drop')) return;
      if (event.target.closest('#computerQueue')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      drop.classList.remove('drag');
      addFiles(event.dataTransfer && event.dataTransfer.files);
    }, true);
    document.addEventListener('dragover', function (event) {
      if (event.target.closest && event.target.closest('#drop')) event.preventDefault();
    }, true);
    function resetQueue() {
      queue = [];sources=[];cloudSession=null;locked=false;currentDocument=null;serverDocument=null;button.onclick=null;
      delete button.dataset.sessionId;delete button.dataset.completed;delete button.dataset.retryRecognition;
      input.value='';
      row.classList.remove('show');
      showSelectionStatus('');
      render();
    }
    function clearQueue() {
      if (working || expanding || restoring) return;
      if(locked&&!confirm('清除本机暂存队列？不会删除书库文献；未提交的云端通道到期后保留 30 天再清理。'))return;
      clearTimeout(persistTimer);
      if(engine){
        var removedItems=queue, removedSources=sources;
        draftWrite=draftWrite.catch(function(){}).then(async function(){
          await engine.clearDraft(await scope(),removedItems,removedSources);
        }).catch(function(error){hintText.textContent=error.message;});
      }
      resetQueue();
    }
    clearButton.addEventListener('click',clearQueue);
    var legacyClear=document.querySelector('#clearFile');if(legacyClear)legacyClear.addEventListener('click',function(event){event.stopImmediatePropagation();clearQueue();},true);

    async function uploadOne(sessionId, item, index, total, onProgress) {
      var file=engine?await engine.loadFile(item):item.file;
      return new Promise(function (resolve, reject) {
        var xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/mobile-links/' + encodeURIComponent(sessionId) + '/files');
        xhr.setRequestHeader('Content-Type', item.file.type || 'application/octet-stream');
        xhr.setRequestHeader('X-File-Name-B64', fileNameHeader(item.file.name));
        xhr.setRequestHeader('X-Queue-Order', String(index));
        xhr.upload.onprogress = function (event) {
          if (!event.lengthComputable) return;
          var percent = Math.round(event.loaded / event.total * 100);
          if(onProgress)onProgress(percent);
          hintText.textContent = '正在上传第 ' + (index + 1) + ' / ' + total + ' 个文件 · ' + percent + '%';
        };
        xhr.onload = function () {
          if (xhr.status >= 200 && xhr.status < 300) return resolve();
          var result = {};
          try { result = JSON.parse(xhr.responseText); } catch (error) {}
          var error=new Error(result.error || '文件上传失败。');error.status=xhr.status;reject(error);
        };
        xhr.onerror = function () { reject(new Error('网络中断，已保留本地队列状态。')); };
        xhr.timeout=180000;xhr.ontimeout=function(){reject(new Error('本机上传超时，可重试失败项。'));};
        xhr.send(file);
      });
    }
    async function createUploadSession() {
      var response = await fetch('/api/mobile-links?local=1', { method: 'POST' });
      var result = await response.json();
      if (!response.ok) throw new Error(result.error || '无法建立本机上传通道。');
      return result.id;
    }
    async function postJson(url) {
      var response = await fetch(url, { method: 'POST' });
      var result = await response.json();
      if (!response.ok) throw new Error(result.error || '本机处理请求失败。');
      return result;
    }
    function saveDocument(saved, pages, failure) {
      var key = 'scribe-local-v1';
      var state;
      try { state = JSON.parse(localStorage.getItem(key) || '{}'); } catch (error) { state = {}; }
      state.docs = Array.isArray(state.docs) ? state.docs : [];
      state.cards = Array.isArray(state.cards) ? state.cards : [];
      var sourcePages = pages.map(function (page) {
        var sameFile = pages.filter(function (other) { return other.fileId === page.fileId; }).length > 1;
        return { id: page.fileId + '-' + page.pageIndex, order: page.order, name: page.name + (sameFile ? ' · 第 ' + (page.pageIndex + 1) + ' 页' : ''), type: page.sourceType || 'text/plain', url: page.sourceUrl || '', text: page.text || '', confidence: page.confidence || 0, error: page.error || '', sourceFileId: page.fileId, pageIndex: page.pageIndex };
      });
      var id = 'computer-' + saved.id;
      var existing = state.docs.find(function (document) { return document.id === id; });
      var names = queue.map(function (item) { return item.file.name; });
      var title = names.length === 1 ? names[0].replace(/\.[^.]+$/, '') : '本地导入文献（' + names.length + ' 个文件）';
      var document = existing || { id: id };
      Object.assign(document, { serverDocumentId: saved.id, title: title, author: '本地电脑导入', category: '本地文献', status: 'reading', progress: Number(document.progress) || 0, pages: sourcePages.length, time: document.time || '0 h', color: 'new', sourcePages: sourcePages, processingState: failure ? 'partial' : 'ready', processingError: failure || '' });
      if (!existing) state.docs.unshift(document);
      state.activeDocId = document.id;
      localStorage.setItem(key, JSON.stringify(state));
      currentDocument = document;
      return document;
    }
    async function recognize(saved) {
      var base = '/api/documents/' + encodeURIComponent(saved.id) + '/process';
      var response = await fetch(base, { method: 'POST' });
      var job = await response.json();
      if (!response.ok && job.status !== 'processing') throw new Error(job.error || '本机文字识别无法启动。');
      while (job.status === 'processing') {
        hintText.innerHTML = '<span class="import-wait">正在逐页识别与整理 · ' + job.completed + ' / ' + job.total + '</span>';
        var steps = document.querySelectorAll('#steps .step');
        var active = Math.min(6, 2 + Math.floor(4 * job.completed / Math.max(1, job.total)));
        steps.forEach(function (step, index) { step.classList.toggle('work', index === active); step.classList.toggle('done', index < active); });
        await new Promise(function (resolve) { setTimeout(resolve, 800); });
        response = await fetch(base);
        job = await response.json();
      }
      if (job.status !== 'complete') throw new Error(job.error || '识别未完成。原文件仍已保存在本机，可重试处理。');
      return job.pages || [];
    }
    async function processAll() {
      if (!queue.length || working || button.dataset.completed === 'true') return;
      if(window.__scribeCloud?.provider==='sites'||localStorage.getItem('scribe-upload-channel')!=='local') return processCloud();
      working = true;
      locked = true;
      button.disabled = true;
      button.textContent = '正在准备整批上传…';
      render();
      try {
        if (serverDocument) {
          hintText.innerHTML = '<span class="import-wait">正在重新识别已保存的原件…</span>';
          var retriedPages = await recognize(serverDocument);
          var retryFailures = retriedPages.filter(function (page) { return !page.text; }).length;
          saveDocument(serverDocument, retriedPages, retryFailures ? '有 ' + retryFailures + ' 页未能识别，请检查原图。' : '');
          button.dataset.completed = 'true';
          button.textContent = '处理完成，打开精读 →';
          button.onclick = function () { var reader = document.querySelector('.nav button[data-view="reader"]'); if (reader) reader.click(); };
          hintText.textContent = '识别完成 ' + retriedPages.length + ' 页' + (retryFailures ? '；' + retryFailures + ' 页需核对原图，原件已保留' : '；已可进入精读区');
          return;
        }
        var sessionId = button.dataset.sessionId;
        if (!sessionId) sessionId = await createUploadSession();
        button.dataset.sessionId = sessionId;
        if(engine){
          await persist();
          await engine.runUploadPool(queue,function(item,index,onProgress){return engine.retry(function(){return uploadOne(sessionId,item,index,queue.length,onProgress);});},{concurrency:3,onChange:function(item){updateItem(item);if(item.state!=='uploading')persistSoon();}});
        }else{
        for (var index = 0; index < queue.length; index += 1) {
          var item = queue[index];
          if (item.state === 'uploaded') continue;
          item.state = 'uploading';
          render();
          try {
            await uploadOne(sessionId, item, index, queue.length);
            item.state = 'uploaded';
            render();
          } catch (error) {
            item.state = 'error';
            throw error;
          }
        }
        }
        button.textContent = '正在确认整批文件…';
        await postJson('/api/mobile-links/' + encodeURIComponent(sessionId) + '/complete');
        button.textContent = '正在保存原件…';
        var saved = await postJson('/api/mobile-links/' + encodeURIComponent(sessionId) + '/commit');
        serverDocument = saved;
        if(engine)await persist();
        saveDocument(saved, [], '');
        hintText.innerHTML = '<span class="import-wait">原件已保存；本机正在识别整批页面，文件较多时请稍候</span>';
        var pages = await recognize(saved);
        var failed = pages.filter(function (page) { return !page.text; }).length;
        saveDocument(saved, pages, failed ? '有 ' + failed + ' 页未能识别，请检查原图。' : '');
        if(engine){clearTimeout(persistTimer);await engine.clearDraft(await scope(),queue,sources);}
        button.dataset.completed = 'true';
        button.textContent = '处理完成，打开精读 →';
        button.disabled = false;
        button.onclick = function () {
          var reader = document.querySelector('.nav button[data-view="reader"]');
          if (reader) reader.click();
        };
        hintText.textContent = '已识别并按顺序整理 ' + pages.length + ' 页' + (failed ? '；' + failed + ' 页需核对原图，原件已保留' : '；现在可在精读区点击词汇、划选短语和句子');
        document.querySelectorAll('#steps .step').forEach(function (step) { step.classList.remove('work'); step.classList.add('done'); });
      } catch (error) {
        button.disabled = false;
        button.textContent = currentDocument ? '原件已保存，重试文字识别' : '上传中断，点击重试';
        hintText.textContent = error.message;
        button.dataset.retryRecognition = currentDocument ? 'true' : '';
      } finally {
        working = false;
        render();
        if (button.dataset.completed === 'true') button.disabled = false;
      }
    }
    var cloudSession = null;
    // 整批都来自同一份 PDF 时以 PDF 名作书名，否则沿用「N 个文件」的自动标题。
    function batchTitle() {
      var sources = queue.map(function (item) { return item.source || ''; });
      if (sources[0] && sources.every(function (source) { return source === sources[0]; })) return sources[0];
      return queue.length === 1 ? queue[0].file.name.replace(/\.[^.]+$/, '') : '电脑上传文献（' + queue.length + ' 个文件）';
    }
    function appendDestination() {
      try {return JSON.parse(sessionStorage.getItem('scribe-append-into')||'null');}catch(error){return null;}
    }
    function whenCloudReady() {
      if(window.__scribeCloud?.library)return Promise.resolve(window.__scribeCloud);
      return new Promise(function(resolve){
        window.addEventListener('scribe-cloud-ready',function(){resolve(window.__scribeCloud);},{once:true});
      });
    }
    async function releaseCloudQueue(batch) {
      clearTimeout(persistTimer);
      if(engine){
        await draftWrite.catch(function(){});
        try{await engine.releaseSubmittedDraft(await scope(),batch,queue,sources);}
        catch(error){console.warn('[scribe] 已提交队列暂存清理待重试',error.message);}
      }
      working=false;
      resetQueue();
    }
    function followCloudBatch(cloud,batch,total,retryFailed,status) {
      visibleCloudBatch=batch;batch.autoOpen=!status;
      function visible(){return visibleCloudBatch===batch&&!queue.length&&!working&&!expanding;}
      function report(progress){
        if(visible())showJourney(progress);
      }
      hintText.textContent='原件已保存至云端。已有正文的页面可从书库打开阅读。';
      showSelectionStatus('整批原件已保存。现在可以继续导入其他文献。');
      report({total:total,counts:[total,0,0,0],message:'原件已保存，正在云端生成双语文献。'});
      cloud.library.sync().catch(function(){});
      if(status?.bilingualReady){
        report({total:total,counts:[total,total,total,total],ready:true});
        showSelectionStatus('文献已就绪，可从书库打开。');
        return;
      }
      cloud.library.awaitBatch(batch.token,function(progress){
        var value=window.__scribeImportProgress?.fromBatch(progress);
        if(value)report(value);
      },{sessionId:batch.sessionId,retryFailed:retryFailed}).then(function(finalStatus){
        if(!visible())return;
        if(!finalStatus.bilingualReady)throw new Error('仍有页面未完成双语处理。');
        report({total:total,counts:[total,total,total,total],ready:true});
        showSelectionStatus('文献已就绪，可从书库打开。');
        if(!batch.autoOpen||!document.querySelector('#upload.active'))return;
        var state=JSON.parse(localStorage.getItem('scribe-local-v1')||'{}');
        var documentId='cloud-'+batch.sessionId;
        if(!state.docs?.some(function(doc){return doc.id===documentId;}))return;
        state.activeDocId=documentId;
        localStorage.setItem('scribe-local-v1',JSON.stringify(state));
        sessionStorage.setItem('scribe-open-import-reader','1');
        location.reload();
      }).catch(function(error){
        if(!visible())return;
        report({...lastJourney,total:total,error:error.message});
        hintText.textContent=error.message;
        showSelectionStatus('原件已保存。请从书库继续处理这本文献。');
      });
    }
    async function processCloud() {
      if(working)return;
      if(engine){try{engine.manifestOf(queue,sources);}catch(error){hintText.textContent=error.message;return;}}
      if(engine){
        working=true;render();
        try{
          setBusyLabel('正在锁定顺序并准备上传…');
          showJourney({total:queue.length,counts:[0,0,0,0],message:'已确认整批页序'});
          var readyCloud=window.__scribeCloud;
          if(!readyCloud||!readyCloud.library)throw new Error('云端组件尚未加载，请稍后重试。');
          var capability=await readyCloud.library.call('capabilities');
          if(capability.uploadVersion<2)throw new Error('云端上传服务尚未升级；文件已暂存本机，请管理员先完成部署。');
        }catch(error){working=false;render();hintText.textContent=error.message;button.textContent='队列已保留，稍后重试';return;}
      }
      working=true;locked=true;button.disabled=true;render();
      setBusyLabel('正在保存整批原件…');
      showJourney({total:queue.length,counts:[cloudSession?.submitted?queue.length:0,0,0,0]});
      var detached=false;
      try {
        var cloud=window.__scribeCloud;
        if(!cloud || !cloud.library) throw new Error('云端组件尚未加载，请稍后重试。');
        if(cloudSession&&engine&&!cloudSession.submitted){
          var remote=await engine.retry(function(){return cloud.callFunction('scribe-mobile-upload',{action:'status',token:cloudSession.token});});
          if(remote.completed)cloudSession.submitted=true;
        }
        if(!cloudSession) {
          cloudSession=await cloud.library.createSession({title:batchTitle()});
          cloudSession.appendInto=appendDestination();
        }
        if(engine&&!cloudSession.submitted){
          await persist();
          await engine.retry(function(){return cloud.callFunction('scribe-mobile-upload',{action:'prepare',token:cloudSession.token,manifest:engine.manifestOf(queue,sources)});});
          var transfers=queue.concat(sources);
          await engine.runUploadPool(transfers,async function(item,index,onProgress){
            var file=await engine.loadFile(item);
            await cloud.library.upload(cloudSession.token,file,index<queue.length?index:index-queue.length,onProgress,{role:index<queue.length?'page':'original',clientId:item.id,textLayer:item.textLayer,checkpoint:{url:item.resumeUrl,save:async function(url){item.resumeUrl=url;await persist();}}});
          },{concurrency:3,onChange:function(item){
            var summary=engine.uploadSummary(transfers);
            showJourney({total:queue.length,counts:[summary.percent*queue.length/100,0,0,0],message:summary.done+' / '+summary.total+' 项已保存'});
            hintText.textContent='页序已锁定，保持网站打开可继续处理。';
            if(item.state!=='uploading')persistSoon();
          }});
        }else if(!engine){
        for(var index=0;index<queue.length;index++){
          var item=queue[index];if(item.state==='uploaded')continue;
          item.state='uploading';render();
          try {
            await cloud.library.upload(cloudSession.token,item.file,index,function(percent){hintText.textContent='云端上传 '+(index+1)+' / '+queue.length+' · '+percent+'%';});
            item.state='uploaded';render();
          }catch(error){item.state='error';throw error;}
        }
        }
        var resuming=Boolean(cloudSession.submitted);
        if(!cloudSession.submitted){await cloud.callFunction('scribe-mobile-upload',{action:'complete',token:cloudSession.token});cloudSession.submitted=true;}
        var appendInto=cloudSession.appendInto===undefined?appendDestination():cloudSession.appendInto;
        if(cloud.provider==='sites'&&!appendInto?.sessionId){
          var batch=cloudSession,total=queue.length;
          await releaseCloudQueue(batch);
          detached=true;
          followCloudBatch(cloud,batch,total,resuming);
          return;
        }
        if(engine){clearTimeout(persistTimer);await persist().catch(function(){});}
        await cloud.library.sync();
        setBusyLabel('正在生成双语文献…');
        hintText.textContent='原件已保存。保持网站打开可继续处理。';
        showJourney({total:queue.length,counts:[queue.length,0,0,0]});
        var finalStatus=await cloud.library.awaitBatch(cloudSession.token,function(status){
          var value=window.__scribeImportProgress?.fromBatch(status);
          if(value)showJourney(value);
          if(status.localError)hintText.textContent=status.localError;
        },{sessionId:cloudSession.sessionId,retryFailed:resuming});
        if(cloud.provider==='sites'&&!finalStatus.bilingualReady)throw new Error('仍有页面未完成双语处理。');
        if(appendInto&&appendInto.sessionId){
          hintText.textContent='双语处理完成，正在并入《'+appendInto.title+'》…';
          await cloud.callFunction('scribe-mobile-upload',{action:cloud.provider==='sites'?'absorbById':'absorb',sessionId:cloudSession.sessionId,token:cloudSession.token,into:appendInto.sessionId,libraryKey:localStorage.getItem('scribe-library-key')});
          await releaseCloudQueue(cloudSession);
          detached=true;
          sessionStorage.removeItem('scribe-append-into');
          var appendedState=JSON.parse(localStorage.getItem('scribe-local-v1')||'{}');
          appendedState.activeDocId='cloud-'+appendInto.sessionId;
          localStorage.setItem('scribe-local-v1',JSON.stringify(appendedState));
          await cloud.library.sync().catch(function(){});
          sessionStorage.setItem('scribe-open-import-reader','1');location.reload();return;
        }
        var completedBatch=cloudSession,total=queue.length;
        await releaseCloudQueue(completedBatch);
        detached=true;
        showJourney({total:total,counts:[total,total,total,total],ready:true});
        var state=JSON.parse(localStorage.getItem('scribe-local-v1')||'{}');state.activeDocId='cloud-'+completedBatch.sessionId;
        localStorage.setItem('scribe-local-v1',JSON.stringify(state));
        sessionStorage.setItem('scribe-open-import-reader','1');location.reload();
      }catch(error){
        if(engine&&!cloudSession?.submitted)await persist().catch(function(){});
        var message=String(error&&error.message||'上传失败');
        if(/quota|exceeded/i.test(message))message='本机存储空间不足，这次进度没能写进浏览器：请点「清理本机缓存」后重试；云端数据不受影响。';
        hintText.textContent=message;
        showJourney({...lastJourney,total:queue.length,error:message});
        button.textContent=cloudSession?.submitted?'继续处理已保存的文献':'重试上传';
      }
      finally{if(!detached){working=false;render();setBusyLabel();}}
    }
    button.addEventListener('click', function (event) {
      if (!queue.length) return;
      if (button.dataset.completed === 'true') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      processAll();
    }, true);
    if(engine){
      restoring=true;
      scope().then(async function(value){
        var draft=await engine.readDraft(value);
        // A selection made before entering a beta code is still an unsubmitted local
        // selection. Carry it over once; never attach another library's bound batch.
        if(!draft&&localStorage.getItem('scribe-library-key')&&!/^account:/.test(localStorage.getItem('scribe-library-key'))){
          var unsigned=await ownerScope('local'),localDraft=await engine.readDraft(unsigned);
          if(localDraft&&!localDraft.cloudSession&&!localDraft.localSession&&!localDraft.locked){
            await engine.saveDraft(value,localDraft.items,{sources:localDraft.sources||[],cloudSession:null,locked:false});
            await engine.clearDraft(unsigned,[],[]);draft=localDraft;
          }
        }
        return draft;
      }).then(async function(draft){
        if(!draft||!draft.items.length)return;
        queue=draft.items;sources=draft.sources||[];cloudSession=draft.cloudSession||null;locked=Boolean(draft.locked);
        if(draft.localSession)button.dataset.sessionId=draft.localSession;serverDocument=draft.serverDocument||null;
        var appendInto=cloudSession?.appendInto===undefined?appendDestination():cloudSession.appendInto;
        if(cloudSession&&!appendInto?.sessionId&&(window.__scribeSitesActive||window.__scribeCloud?.provider==='sites')){
          var cloud=await whenCloudReady(),remote;
          if(!cloudSession.submitted) {
            // The final request can succeed even when its response was lost. Only
            // release an unconfirmed local queue after checking the actual batch.
            try{
              remote=await cloud.callFunction('scribe-mobile-upload',cloudSession.sessionId
                ?{action:'statusById',sessionId:cloudSession.sessionId,summary:true}
                :{action:'status',token:cloudSession.token});
            }catch(error){}
          }
          if(cloudSession.submitted||remote?.completed){
            var batch=cloudSession,total=queue.length;
            await releaseCloudQueue(batch);
            restoring=false;
            render();
            followCloudBatch(cloud,batch,total,false,remote);
            return;
          }
        }
        queue.forEach(function(item){if(item.state==='uploading')item.state='';});
        addSequence=queue.length;row.classList.add('show');
        document.querySelector('#fileName').textContent='已恢复 '+queue.length+' 个待传文件';
        document.querySelector('#fileMeta').textContent='文件和页序已从本机暂存库恢复，点击继续上传。';
        hintText.textContent='已恢复上次上传队列；成功项不会重复传输';
      }).catch(function(error){hintText.textContent=error.message;}).finally(function(){if(restoring){restoring=false;render();}});
    }
    list.addEventListener('drop',persistSoon);
    render();
  });
})();
