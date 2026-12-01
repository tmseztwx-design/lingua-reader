import {MAX_AI_LANES} from './queue-parallelism.js';

export function installAISettingsPanel(cloud,root){
  const panel=document.createElement('section');panel.className='account-panel account-ai-panel';
  panel.innerHTML=`<h2>AI 服务接入</h2>
    <p class="account-admin-note">接入你自己的 API，用于文献识别、排版、翻译与查词。ChatGPT 对话额度与 API 余额分开；可在 <a href="https://platform.openai.com/settings/organization/billing/overview" target="_blank" rel="noopener noreferrer">OpenAI 控制台</a>检查 API 余额。</p>
    <p id="siteAIActive" class="account-admin-note"></p>
    <form><fieldset disabled>
      <label for="siteAIProvider">服务来源</label><select id="siteAIProvider"><option value="cloud">站点默认 OpenAI 配置</option><option value="openai">接入我的 OpenAI API</option><option value="compatible">接入千问／Kimi／百炼 API</option></select>
      <div id="siteAIEndpointFields" hidden>
        <label for="siteAIPreset">快捷填写服务地址</label><select id="siteAIPreset"><option value="">手动填写官方接口地址</option><option value="qianwen">千问平台 · 按量付费</option><option value="kimi">Kimi</option><option value="qwen">阿里云百炼 · 中国内地</option><option value="qwen-intl">阿里云百炼 · 国际</option></select>
        <label for="siteAIEndpoint">Base URL 或完整接口地址</label><input id="siteAIEndpoint" type="url" maxlength="400" spellcheck="false" placeholder="https://api.moonshot.cn/v1">
        <p class="account-admin-note">支持 OpenAI、千问平台、Kimi、百炼地址及服务器已配置的可信接口。百炼工作空间专用地址也可直接填写。地址与密钥须属于同一服务和区域。</p>
        <label for="siteAIProtocol">接口格式</label><select id="siteAIProtocol"><option value="chat">Chat Completions（常见兼容格式）</option><option value="responses">Responses</option></select>
      </div>
      <div id="siteAICustom" hidden>
        <label for="siteAIKey">API Key</label><input id="siteAIKey" type="password" maxlength="512" autocomplete="new-password" spellcheck="false">
        <p class="account-admin-note">密钥仅由服务器加密保存，不回显。测试使用专用样张；启用后，文献图片和待翻译的文本会发往你选择的服务。</p>
      </div>
      <label class="account-check"><input id="siteAIAutomatic" type="checkbox"> 按页数和服务限流自动调整并发（最多 ${MAX_AI_LANES} 页）</label>
      <div id="siteAILaneFields"><label for="siteAIParallelism">同时处理的页数上限</label><input id="siteAIParallelism" type="number" min="1" max="${MAX_AI_LANES}" step="1" required></div>
      <p class="account-admin-note">接入自己的 API 时，系统自动挑选一个模型完成识别、排版、翻译和查词。样张检测会消耗少量 API 额度，全部通过后才启用。</p>
      <button class="account-primary" type="submit">验证并启用新配置</button><button id="siteAITest" class="account-secondary" type="button">检测当前服务并恢复任务</button>
    </fieldset></form>
    <p class="account-status" role="status" aria-live="polite"></p><ul id="siteAIChecks" class="account-admin-note" aria-label="实际功能检测结果"></ul>`;
  root.querySelector('.account-console-grid').append(panel);
  const $=id=>panel.querySelector('#'+id),form=panel.querySelector('form'),fields=form.querySelector('fieldset'),status=panel.querySelector('[role=status]'),select=$('siteAIProvider'),key=$('siteAIKey');
  const call=(action,data={})=>cloud.callFunction('scribe-ai-settings',{action,...data});let config;
  const say=(message,error=false)=>{status.textContent=message;status.dataset.error=String(error);};
  function selectionChanged(){
    const custom=select.value!=='cloud',compatible=select.value==='compatible';
    $('siteAICustom').hidden=!custom;$('siteAIEndpointFields').hidden=!compatible;$('siteAIEndpoint').required=compatible;
    const same=select.value===config.provider&&(!compatible||$('siteAIEndpoint').value===config.endpoint);
    key.required=custom&&!(same&&config.configured);key.placeholder=same&&config.configured?'已保存，留空继续使用':'在这里粘贴 API Key';
  }
  function paint(value){
    config=value;select.value=value.provider;$('siteAIParallelism').value=value.parallelism;
    $('siteAIAutomatic').checked=value.automatic??true;showLaneField();
    $('siteAIEndpoint').value=value.provider==='compatible'?value.endpoint||'':'';$('siteAIProtocol').value=value.protocol||'responses';key.value='';
    $('siteAIActive').textContent='当前服务：'+(value.endpoint||'尚未配置')+(value.provider!=='cloud'&&value.ocrModel===value.reviewModel&&value.ocrModel===value.textModel?' · 模型 '+value.ocrModel:'')+(value.blocked?' · 当前不可用：'+value.blocked.message:!value.configured?' · 未配置密钥':value.verifiedAt?' · 曾通过样张检测；可重新检测当前状态':' · 已配置，但尚未通过功能检测');
    selectionChanged();if(value.blocked)say(value.blocked.message,true);
  }
  function showChecks(checks){$('siteAIChecks').replaceChildren(...checks.map(check=>{const li=document.createElement('li');li.textContent=(check.ok?'✓ ':'× ')+(check.label||check.model)+'：'+(check.ok?'通过（'+Math.round(check.elapsedMs/1000)+' 秒）':check.error);return li;}));}
  function busy(value){fields.disabled=value;form.setAttribute('aria-busy',String(value));form.querySelector('[type=submit]').textContent=value?'正在验证，请稍候…':'验证并启用新配置';}
  function showLaneField(){
    const auto=$('siteAIAutomatic').checked;
    $('siteAILaneFields').hidden=auto;
    $('siteAIParallelism').disabled=auto;
  }
  $('siteAIAutomatic').addEventListener('change',showLaneField);
  select.addEventListener('change',()=>{key.value='';if(select.value==='compatible')$('siteAIProtocol').value='chat';selectionChanged();});
  $('siteAIEndpoint').addEventListener('input',selectionChanged);
  $('siteAIPreset').addEventListener('change',()=>{
    const preset=$('siteAIPreset').value;
    const urls={qianwen:'https://maas.qianwenaiapi.com/compatible-mode/v1',kimi:'https://api.moonshot.cn/v1',qwen:'https://dashscope.aliyuncs.com/compatible-mode/v1','qwen-intl':'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'};
    if(urls[preset]){$('siteAIEndpoint').value=urls[preset];$('siteAIProtocol').value='chat';key.value='';selectionChanged();}
  });
  form.addEventListener('submit',async event=>{
    event.preventDefault();busy(true);$('siteAIChecks').replaceChildren();say('正在用专用样张验证图片、排版、翻译和查词，新配置将使用一个通过检测的模型…');
    try{
      const result=await call('save',{
        provider:select.value,parallelism:Number($('siteAIParallelism').value),automatic:$('siteAIAutomatic').checked,
        endpoint:$('siteAIEndpoint').value,protocol:$('siteAIProtocol').value,
        autoModel:select.value!=='cloud',apiKey:select.value==='cloud'?'':key.value
      });
      showChecks(result.verification.checks);
      if(!result.activated){const {reason,attemptedModels}=result.verification;
        const attempted=attemptedModels?.length?' 已检测 '+attemptedModels.join('、')+'。':'';
        say((reason||'新配置未启用，请查看下方原因。')+attempted,true);return;}
      paint(result);window.dispatchEvent(new Event('scribe-ai-restored'));say('四项检测通过，新服务已启用。请回到文献导入进度继续处理，原件无需重传。');
    }catch(error){say(error.message,true);}finally{key.value='';busy(false);}
  });
  $('siteAITest').addEventListener('click',async()=>{
    busy(true);say('正在检测已保存服务的实际功能…');$('siteAIChecks').replaceChildren();
    try{const result=await call('check');showChecks(result.checks);if(result.resumed){paint({...config,blocked:null,verifiedAt:new Date().toISOString()});window.dispatchEvent(new Event('scribe-ai-restored'));}say(result.resumed?'实际功能检测通过，可以继续已保存的文献。':'尚未通过全部检测，任务保持暂停。请查看下方原因。',!result.resumed);}catch(error){say(error.message,true);}finally{busy(false);}
  });
  call('get').then(value=>{paint(value);busy(false);}).catch(error=>say('AI 设置暂时无法读取。'+error.message,true));
}
