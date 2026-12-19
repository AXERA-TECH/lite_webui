// Optional chat parameters. Missing values always preserve backend defaults.
// Thinking controls are global (settings), not part of the per-model parameter
// panel, but they travel through the same sanitizer so every request path
// (chat, regenerate, audio follow-up) picks them up consistently.
export const THINKING_MODES = ['auto', 'on', 'off'];
// Product default: thinking is off unless the user opts in.
export const DEFAULT_THINKING_MODE = 'off';
// Supported reasoning_effort levels across AXERA & OpenAI-compatible backends:
// - Qwen4 templates accept: off / low / high / xhigh (reject medium)
// - Qwen3.8 templates accept: low / medium / xhigh
// - Standard OpenAI/vLLM backends accept: low / medium / high (and sometimes xhigh)
export const REASONING_EFFORT_LEVELS = ['default', 'off', 'low', 'medium', 'high', 'xhigh'];

export function getReasoningEffortLevelsForModel(modelId = '') {
  const id = String(modelId || '').toLowerCase();
  if (/qwen[-_]?4\b|qwen4/.test(id)) {
    return ['default', 'off', 'low', 'high', 'xhigh'];
  }
  if (/qwen[-_]?3\.8/.test(id)) {
    return ['default', 'low', 'medium', 'xhigh'];
  }
  return ['default', 'low', 'medium', 'high', 'xhigh'];
}

export function normalizeReasoningEffortForModel(effort, modelId = '') {
  const normalized = normalizeReasoningEffort(effort);
  if (normalized === 'default') return 'default';
  const allowed = getReasoningEffortLevelsForModel(modelId);
  if (allowed.includes(normalized)) return normalized;
  if (normalized === 'medium' && allowed.includes('high')) return 'high';
  if (normalized === 'high' && allowed.includes('medium')) return 'medium';
  return 'default';
}

export const GENERATION_PARAMETER_FIELDS = [
  { key: 'temperature', label: 'Temperature', min: 0, max: 2, step: 'any' },
  { key: 'topP', label: 'Top P', min: 0, max: 1, step: 'any' },
  { key: 'maxTokens', label: 'Max Output Tokens', min: 1, integer: true, step: '1' },
  { key: 'seed', label: 'Seed', integer: true, step: '1' },
  { key: 'topK', label: 'Top K', min: -1, integer: true, step: '1' },
  { key: 'minP', label: 'Min P', min: 0, max: 1, step: 'any' },
  { key: 'repetitionPenalty', label: 'Repetition Penalty', min: 0, exclusiveMin: true, step: 'any' },
  { key: 'presencePenalty', label: 'Presence Penalty', min: -2, max: 2, step: 'any' },
  { key: 'frequencyPenalty', label: 'Frequency Penalty', min: -2, max: 2, step: 'any' },
  { key: 'stop', label: 'Stop sequences', type: 'stop' },
  { key: 'enableThinking', label: 'Enable thinking', type: 'boolean' },
  { key: 'thinkingMode', label: 'Thinking mode', type: 'thinkingMode' },
  { key: 'reasoningEffort', label: 'Reasoning effort', type: 'reasoningEffort' },
];

export function normalizeThinkingMode(value) {
  return THINKING_MODES.includes(value) ? value : DEFAULT_THINKING_MODE;
}

export function normalizeReasoningEffort(value) {
  return REASONING_EFFORT_LEVELS.includes(value) ? value : 'default';
}

export function parseStopSequences(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').split('\n').filter(line => line.trim());
}

export function validateGenerationParameters(raw = {}) {
  const values = {};
  const errors = {};
  for (const field of GENERATION_PARAMETER_FIELDS) {
    const value = raw?.[field.key];
    if (value == null || (typeof value === 'string' && !value.trim())) continue;
    if (field.type === 'boolean') {
      if (typeof value === 'boolean') values[field.key] = value;
      else errors[field.key] = 'Choose server default, enabled, or disabled.';
      continue;
    }
    if (field.type === 'thinkingMode') {
      if (THINKING_MODES.includes(value)) {
        // "auto" means "do not send anything", so drop it from the payload.
        if (value !== 'auto') values[field.key] = value;
      } else errors[field.key] = 'Choose server default, on, or off.';
      continue;
    }
    if (field.type === 'reasoningEffort') {
      if (REASONING_EFFORT_LEVELS.includes(value)) {
        if (value !== 'default') values[field.key] = value;
      } else errors[field.key] = 'Choose a reasoning effort level.';
      continue;
    }
    if (field.type === 'stop') {
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.length)) {
        errors.stop = 'Stop sequences must be an array of nonempty strings.';
      } else if (value.length) values.stop = [...value];
      continue;
    }
    const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
    if (!Number.isFinite(number) || (field.integer && !Number.isSafeInteger(number)) ||
        (field.min !== undefined && (field.exclusiveMin ? number <= field.min : number < field.min)) ||
        (field.max !== undefined && number > field.max)) {
      const range = field.min === undefined ? ''
        : field.max !== undefined ? `from ${field.min} to ${field.max}`
        : `${field.exclusiveMin ? 'greater than' : 'at least'} ${field.min}`;
      errors[field.key] = `Enter ${field.integer ? 'a safe integer' : 'a finite number'}${range ? ' ' + range : ''}.`;
    } else values[field.key] = number;
  }
  return { values, errors };
}

export function sanitizeGenerationParameters(raw) {
  return validateGenerationParameters(raw).values;
}

export function buildGenerationRequestParameters(raw) {
  const values = sanitizeGenerationParameters(raw);
  const fields = {
    temperature: 'temperature', topP: 'top_p', maxTokens: 'max_tokens', seed: 'seed',
    topK: 'top_k', minP: 'min_p', repetitionPenalty: 'repetition_penalty',
    presencePenalty: 'presence_penalty', frequencyPenalty: 'frequency_penalty', stop: 'stop',
  };
  const request = {};
  for (const [key, wireKey] of Object.entries(fields)) {
    if (Object.hasOwn(values, key)) request[wireKey] = values[key];
  }
  if (Object.hasOwn(values, 'enableThinking')) {
    request.chat_template_kwargs = { enable_thinking: values.enableThinking };
  }
  // The quick thinking toggle is the most explicit user action, so it wins over
  // a per-model enableThinking default.
  if (values.thinkingMode === 'on' || values.thinkingMode === 'off') {
    request.chat_template_kwargs = {
      ...(request.chat_template_kwargs || {}),
      enable_thinking: values.thinkingMode === 'on',
    };
  }
  if (values.reasoningEffort) {
    request.reasoning_effort = values.reasoningEffort;
  }
  return request;
}
