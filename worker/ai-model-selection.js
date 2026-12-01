import {bytesLimited} from './common.js';

// Documented models with both image and text input. The Qianwen gateway does not
// expose a compatible model-list API, so its actual inference calls verify access.
const qwenModels = ['qwen3-vl-plus', 'qwen3.7-plus', 'qwen3.8-flash'];
const validModel = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/;
const visionName = /(?:^|[-._/])(vlm?|vision|multimodal)(?:$|[-._/])|^gpt-(4o|5(?:[.-]|$))|^qwen3\.[5678]-(?:plus|max|flash)|^kimi-k2\.[56]$/i;
const nonReadingModel = /embed|rerank|realtime|transcri|tts|whisper|moderation|image-generation|gpt-image|dall-e|audio|search|codex/i;

export function isQwenEndpoint(endpoint) {
  const host = new URL(endpoint).hostname;
  return host === 'maas.qianwenaiapi.com' || host.endsWith('.maas.aliyuncs.com')
    || /^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(host);
}

export function qwenChatOptions(endpoint, model) {
  const hybridModel = /^qwen(?:3-vl-plus|3\.[5678]-(?:plus|max|flash)|4-max)(?:$|-)/i;
  return isQwenEndpoint(endpoint) && hybridModel.test(model) && !model.includes('thinking')
    ? {enable_thinking:false}
    : {};
}

export async function modelCandidates(endpoint, key, currentModel, fetcher=fetch) {
  const host = new URL(endpoint).hostname;
  const qwen = isQwenEndpoint(endpoint);
  const defaults = qwen ? qwenModels : host === 'api.openai.com' ? ['gpt-5.4-mini']
    : ['api.moonshot.cn','api.moonshot.ai'].includes(host) ? ['kimi-k2.5','kimi-k2.6'] : [];
  const preferred = currentModel && validModel.test(currentModel) && currentModel !== 'qwen' ? [currentModel] : [];
  const listed = [];
  let catalogStatus;
  if (host !== 'maas.qianwenaiapi.com') {
    const url = endpoint.replace(/\/(?:chat\/completions|responses)$/, '/models');
    try {
      const response = await fetcher(url, {headers:{Authorization:'Bearer '+key}, redirect:'manual', signal:AbortSignal.timeout(5000)});
      catalogStatus = response.status;
      if (response.ok) {
        const bytes = await bytesLimited(response, 1024*1024);
        const data = JSON.parse(new TextDecoder().decode(bytes)).data;
        for (const model of Array.isArray(data) ? data : []) {
          if (typeof model?.id !== 'string' || !validModel.test(model.id) || nonReadingModel.test(model.id)) continue;
          const inputs = model.input_modalities ?? model.architecture?.input_modalities;
          if (Array.isArray(inputs) ? inputs.includes('image') : visionName.test(model.id)) listed.push(model.id);
        }
      }
    } catch {
      // Some compatible gateways omit model discovery. Known models can still be tested.
    }
  }
  const models = [...new Set([...preferred, ...defaults.filter(id=>listed.includes(id)),
    ...(listed.length && !qwen ? listed : defaults), ...listed, ...defaults])].slice(0,3);
  return {models,catalogStatus};
}
