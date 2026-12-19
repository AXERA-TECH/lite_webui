export const DEFAULT_CAPABILITIES = {
  'gpt-4o':                { text: true,  image: true,  audio: false, imageGen: false },
  'gpt-4o-mini':           { text: true,  image: true,  audio: false, imageGen: false },
  'gpt-4-turbo':           { text: true,  image: true,  audio: false, imageGen: false },
  'gpt-4-vision-preview':  { text: true,  image: true,  audio: false, imageGen: false },
  'gpt-4':                 { text: true,  image: false, audio: false, imageGen: false },
  'gpt-3.5-turbo':         { text: true,  image: false, audio: false, imageGen: false },
  'dall-e-3':              { text: false, image: false, audio: false, imageGen: true  },
  'dall-e-2':              { text: false, image: false, audio: false, imageGen: true  },
  'deepseek-v3':           { text: true,  image: false, audio: false, imageGen: false },
  'deepseek-chat':         { text: true,  image: false, audio: false, imageGen: false },
  'qwen2.5-7b-instruct':   { text: true,  image: false, audio: false, imageGen: false },
  'voxcpm2':               { text: false, image: false, audio: false, imageGen: false, tts: true },
  'claude-3-5-sonnet':     { text: true,  image: true,  audio: false, imageGen: false },
  'claude-3-opus':         { text: true,  image: true,  audio: false, imageGen: false },
};

const UNKNOWN_DEFAULT = { text: true, image: false, audio: false, imageGen: false, tts: false };

// Heuristic: detect image-generation models by id pattern when not in DEFAULT_CAPABILITIES.
function looksLikeImageGenModel(modelId) {
  const id = String(modelId || '').toLowerCase();
  return /dall[- ]?e|flux|stable[- ]?diffusion|stable[- ]?cascade|sdxl|sd[_-]?turbo|dreamshaper|dreamlike|realisticvision|imagen|wanx|cogview|playground|midjourney|ideogram|kolors/.test(id);
}

function looksLikeSpeechModel(modelId) {
  const id = String(modelId || '').toLowerCase();
  return /voxcpm|text[-_]?to[-_]?speech|speech[-_]?synthesis|(^|[-_])tts([-_]|$)/.test(id);
}

function looksLikeAudioInputModel(modelId) {
  const id = String(modelId || '').toLowerCase();
  return /(^|[-_/])asr([-_/]|$)|whisper|speech[-_]?to[-_]?text|transcri/.test(id);
}

function looksLikeVisionModel(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (looksLikeImageGenModel(id) || looksLikeSpeechModel(id) || looksLikeAudioInputModel(id)) {
    return false;
  }
  return /qwen[-_]?4\b|qwen\d*(?:\.\d+)?[-_]?vl|internvl|llava|minicpm[-_]?v|pixtral|glm[-_]?4v|kimi[-_]?vl|gemma[-_]?3|(^|[-_/])vl([-_/.]|$)|vision|multimodal|gpt-4\.1|gpt-5|gemini|claude-3|claude-4/.test(id);
}

export function getCapabilities(modelId, userOverrides = {}, detectedCaps = {}) {
  const base = DEFAULT_CAPABILITIES[modelId] || {
    ...UNKNOWN_DEFAULT,
    image: looksLikeVisionModel(modelId),
    imageGen: looksLikeImageGenModel(modelId),
    tts: looksLikeSpeechModel(modelId),
    audio: looksLikeAudioInputModel(modelId),
  };
  const detected = detectedCaps?.[modelId];
  const override = userOverrides?.[modelId];
  return {
    ...base,
    ...(detected && typeof detected === 'object' ? detected : {}),
    ...(override && typeof override === 'object' ? override : {}),
  };
}

export function supportsImage(modelId, userOverrides = {}) {
  return getCapabilities(modelId, userOverrides).image;
}

// Video is treated as part of the Vision capability — same toggle, same gate.
export function supportsVideo(modelId, userOverrides = {}) {
  return supportsImage(modelId, userOverrides);
}

export function supportsAudio(modelId, userOverrides = {}) {
  return getCapabilities(modelId, userOverrides).audio;
}

export function supportsImageGen(modelId, userOverrides = {}) {
  return getCapabilities(modelId, userOverrides).imageGen;
}

export function supportsTTS(modelId, userOverrides = {}) {
  return getCapabilities(modelId, userOverrides).tts;
}
