import express from 'express';
import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';

export const CLAUDE_CODE_MODELS = [
  { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
  { id: 'claude-opus-4-5', name: 'Claude Opus 4.5 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
  { id: 'claude-opus-4-1', name: 'Claude Opus 4.1 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
  { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4 (2025-05-14)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
  { id: 'claude-opus-4-20250514', name: 'Claude Opus 4 (2025-05-14)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
  { id: 'claude-3-7-sonnet-latest', name: 'Claude 3.7 Sonnet (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
  { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet (2024-10-22)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
  { id: 'claude-3-5-haiku-latest', name: 'Claude 3.5 Haiku (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
];

export const GATEWAY_PROVIDERS = {
  gemini: {
    type: 'gemini',
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    models: [
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash (Recommended)', ownedBy: 'google', contextWindow: 1000000 },
      { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite', ownedBy: 'google', contextWindow: 1000000 },
      { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', ownedBy: 'google', contextWindow: 1000000 },
    ],
  },
  groq: {
    type: 'groq',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
    defaultModel: 'llama-3.3-70b-versatile',
    envVars: ['GROQ_API_KEY'],
    models: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B Versatile (Groq)', ownedBy: 'groq', contextWindow: 131072 },
      { id: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B Instant (Groq)', ownedBy: 'groq', contextWindow: 131072 },
      { id: 'qwen/qwen3-32b', name: 'Qwen 3 32B (Groq)', ownedBy: 'groq', contextWindow: 131072 },
    ],
  },
  openrouter: {
    type: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
    defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
    envVars: ['OPENROUTER_API_KEY'],
    models: [
      { id: 'meta-llama/llama-3.3-70b-instruct:free', name: 'Llama 3.3 70B Instruct Free', ownedBy: 'openrouter', contextWindow: 131072 },
      { id: 'deepseek/deepseek-chat-v3-0324:free', name: 'DeepSeek Chat v3 Free', ownedBy: 'openrouter', contextWindow: 65536 },
      { id: 'qwen/qwen-2.5-72b-instruct:free', name: 'Qwen 2.5 72B Instruct Free', ownedBy: 'openrouter', contextWindow: 32768 },
    ],
  },
  mistral: {
    type: 'mistral',
    label: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1/chat/completions',
    defaultModel: 'mistral-small-latest',
    envVars: ['MISTRAL_API_KEY'],
    models: [
      { id: 'mistral-small-latest', name: 'Mistral Small Latest', ownedBy: 'mistral', contextWindow: 128000 },
      { id: 'mistral-large-latest', name: 'Mistral Large Latest', ownedBy: 'mistral', contextWindow: 128000 },
    ],
  },
  openai: {
    type: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    envVars: ['OPENAI_API_KEY'],
    models: [
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini', ownedBy: 'openai', contextWindow: 128000 },
      { id: 'gpt-4o', name: 'GPT-4o', ownedBy: 'openai', contextWindow: 128000 },
    ],
  },
  anthropic: {
    type: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1/messages',
    defaultModel: 'claude-sonnet-4-5',
    envVars: ['ANTHROPIC_API_KEY'],
    models: CLAUDE_CODE_MODELS.map((m) => ({ ...m, ownedBy: 'anthropic' })),
  },
  'custom-openai': {
    type: 'custom-openai',
    label: 'Custom OpenAI URL',
    baseUrl: '',
    defaultModel: 'auto',
    envVars: [],
    models: [],
  },
  freellmapi: {
    type: 'freellmapi',
    label: 'FreeLLMAPI',
    baseUrl: '',
    defaultModel: 'auto',
    envVars: ['FREELLMAPI_UPSTREAM_API_KEY'],
    models: [
      { id: 'auto', name: 'auto (FreeLLMAPI Auto Router)', ownedBy: 'freellmapi', contextWindow: 128000 },
    ],
  },
  'claude-code-freellmapi': {
    type: 'claude-code-freellmapi',
    label: 'Claude Code FreeLLMAPI',
    protocol: 'anthropic',
    baseUrl: '',
    defaultModel: 'claude-sonnet-4-5',
    envVars: ['CLAUDE_CODE_FREELLMAPI_API_KEY'],
    models: [
      ...CLAUDE_CODE_MODELS,
      { id: 'auto', name: 'auto (Claude Code FreeLLMAPI Router)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    ],
  },
};

function sanitizeStr(val, maxLen = 200) {
  return String(val == null ? '' : val)
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, maxLen);
}

export function maskSecret(secret) {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '••••••';
  return '••••' + s.slice(-4);
}

export function isValidPublicUpstreamUrl(rawUrl, protocol = 'openai') {
  const input = String(rawUrl || '').trim();
  if (!input) return '';
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return '';
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    host.startsWith('127.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    /^(fc|fd|fe80):/i.test(host)
  ) {
    return '';
  }
  let cleanPath = String(parsed.pathname || '').replace(/\/+$/, '');
  if (protocol === 'anthropic') {
    if (!cleanPath) cleanPath = '/v1/messages';
    else if (/\/chat\/completions$/i.test(cleanPath)) cleanPath = cleanPath.replace(/\/chat\/completions$/i, '/messages');
    else if (/\/v1$/i.test(cleanPath)) cleanPath += '/messages';
    else if (!/\/messages$/i.test(cleanPath)) cleanPath += '/v1/messages';
  } else {
    if (!cleanPath) cleanPath = '/v1/chat/completions';
    else if (/\/messages$/i.test(cleanPath)) cleanPath = cleanPath.replace(/\/messages$/i, '/chat/completions');
    else if (/\/v1$/i.test(cleanPath)) cleanPath += '/chat/completions';
    else if (!/\/chat\/completions$/i.test(cleanPath)) cleanPath += '/v1/chat/completions';
  }
  parsed.pathname = cleanPath;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

export function sanitizeGatewayModelsList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let id = '';
    let name = '';
    let ownedBy = '';
    let contextWindow = 0;
    if (typeof item === 'string') {
      id = sanitizeStr(item, 140);
    } else if (item && typeof item === 'object') {
      id = sanitizeStr(item.id || item.model || item.name || '', 140);
      name = sanitizeStr(item.name || item.display_name || item.displayName || item.label || '', 140);
      ownedBy = sanitizeStr(item.ownedBy || item.owned_by || item.provider || '', 80);
      const rawCtx = Number(item.contextWindow || item.context_window || item.context_length || item.inputTokenLimit || item.max_tokens || 0);
      if (Number.isFinite(rawCtx) && rawCtx > 0 && rawCtx <= 10000000) {
        contextWindow = Math.round(rawCtx);
      }
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: name || id, ownedBy, contextWindow });
    if (out.length >= 400) break;
  }
  return out;
}

export function normalizeGatewayAuthHeader(rawAuth, defaultMode = 'bearer') {
  const v = String(rawAuth || '').trim().toLowerCase();
  if (v === 'x-api-key') return 'x-api-key';
  if (v === 'bearer') return 'bearer';
  return defaultMode === 'x-api-key' ? 'x-api-key' : 'bearer';
}

export function normalizeGatewayUpstreamEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawType = String(raw.type || '').trim().toLowerCase();
  const meta = GATEWAY_PROVIDERS[rawType];
  if (!meta) return null;
  const apiKey = String(raw.apiKey || '').trim().slice(0, 512);
  if (!apiKey) return null;
  const isAnthropicCustom = rawType === 'claude-code-freellmapi';
  const needsCustomUrl = rawType === 'custom-openai' || rawType === 'freellmapi' || isAnthropicCustom;
  let customUrl = '';
  if (needsCustomUrl) {
    customUrl = isValidPublicUpstreamUrl(raw.baseUrl || '', isAnthropicCustom ? 'anthropic' : 'openai');
    if (!customUrl) return null;
  }
  const id = sanitizeStr(raw.id || '', 64) || `up_${crypto.randomBytes(6).toString('hex')}`;
  const label = sanitizeStr(raw.label || meta.label, 80) || meta.label;
  const defaultModel = sanitizeStr(raw.defaultModel || meta.defaultModel, 140) || meta.defaultModel;
  const authHeader = normalizeGatewayAuthHeader(raw.authHeader, rawType === 'anthropic' ? 'x-api-key' : 'bearer');
  const models = sanitizeGatewayModelsList(raw.models);
  return {
    id,
    type: rawType,
    label,
    baseUrl: customUrl || meta.baseUrl || '',
    authHeader,
    defaultModel,
    apiKey,
    enabled: raw.enabled !== false,
    priority: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 100,
    source: 'admin',
    models,
    modelsFetchedAt: sanitizeStr(raw.modelsFetchedAt || '', 48),
    modelsError: sanitizeStr(raw.modelsError || '', 220),
    updatedAt: sanitizeStr(raw.updatedAt || '', 48) || new Date().toISOString(),
  };
}

function getEnvUpstreams() {
  const list = [];
  for (const [type, meta] of Object.entries(GATEWAY_PROVIDERS)) {
    if (!Array.isArray(meta.envVars)) continue;
    for (const envName of meta.envVars) {
      const val = String(process.env[envName] || '').trim();
      if (val) {
        list.push({
          id: `env_${type}`,
          type,
          label: `${meta.label} (Env)`,
          baseUrl: meta.baseUrl || '',
          defaultModel: meta.defaultModel,
          apiKey: val,
          enabled: true,
          priority: 200,
          source: 'env',
          envVar: envName,
          updatedAt: '',
        });
        break;
      }
    }
  }
  return list;
}

function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => {
      if (typeof p === 'string') return p;
      if (!p || typeof p !== 'object') return '';
      if (typeof p.text === 'string') return p.text;
      if (p.type === 'tool_result') {
        if (typeof p.content === 'string') return p.content;
        if (Array.isArray(p.content)) return extractContentText(p.content);
      }
      if (p.type === 'tool_use' && p.name) {
        return `[Tool call: ${p.name}]`;
      }
      if (typeof p.content === 'string') return p.content;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function formatUpstreamError(label, status, rawText, contentType, parsed) {
  const jsonMsg =
    (parsed && parsed.error && (parsed.error.message || (typeof parsed.error === 'string' ? parsed.error : ''))) ||
    (parsed && typeof parsed.message === 'string' ? parsed.message : '');
  if (jsonMsg) return sanitizeStr(`${label}: ${jsonMsg}`, 220);

  const ct = String(contentType || '').toLowerCase();
  const head = String(rawText || '').trim().slice(0, 320).toLowerCase();
  const isHtml =
    ct.includes('text/html') ||
    ct.includes('application/xhtml') ||
    head.startsWith('<!doctype') ||
    head.startsWith('<html') ||
    head.includes('<head>') ||
    head.includes('cloudflare');
  if (isHtml) {
    if (status >= 520 && status <= 530) {
      return `${label}: Cloudflare tunnel/origin is offline or unreachable (HTTP ${status}).`;
    }
    if (status === 403) return `${label}: blocked by Cloudflare/WAF (HTTP 403).`;
    if (status === 404) return `${label}: endpoint returned HTML 404 (check Base URL).`;
    return `${label}: returned an HTML page instead of API JSON (HTTP ${status}).`;
  }
  return `${label} HTTP ${status}`;
}

function extractTextFromMessages(messages) {
  if (!Array.isArray(messages)) return '';
  return messages
    .map((m) => {
      if (!m || typeof m !== 'object') return '';
      const role = m.role === 'assistant' ? 'Assistant' : 'User';
      const content = extractContentText(m.content).trim();
      return content ? `${role}: ${content}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function normalizeOpenAiMessages(messages, systemText) {
  const out = [];
  if (systemText) {
    out.push({ role: 'system', content: systemText });
  }
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (!m || typeof m !== 'object') continue;
      const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
      const content = extractContentText(m.content).trim();
      if (content) {
        out.push({ role, content });
      }
    }
  }
  return out;
}

function deriveModelsUrlFromChatUrl(chatUrl) {
  const input = String(chatUrl || '').trim();
  if (!input) return '';
  try {
    const parsed = new URL(input);
    let cleanPath = String(parsed.pathname || '').replace(/\/+$/, '');
    cleanPath = cleanPath.replace(/\/(chat\/completions|messages|responses)$/i, '');
    if (!cleanPath) cleanPath = '/v1/models';
    else if (/\/models$/i.test(cleanPath)) {
      // already /models
    } else if (/\/v1$/i.test(cleanPath)) {
      cleanPath += '/models';
    } else {
      cleanPath += '/v1/models';
    }
    parsed.pathname = cleanPath;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

export async function fetchModelsForUpstream(upstream, timeoutMs = 15000) {
  if (!upstream || !upstream.apiKey) {
    return { ok: false, error: 'Missing upstream API key.', models: [] };
  }
  const type = String(upstream.type || '').toLowerCase();
  const meta = GATEWAY_PROVIDERS[type] || {};
  const fallbackModels = sanitizeGatewayModelsList(meta.models || []);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (type === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(upstream.apiKey)}&pageSize=100`;
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      const raw = await res.text();
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch {}
      if (!res.ok) {
        const msg = (parsed && parsed.error && parsed.error.message) || `Gemini HTTP ${res.status}`;
        return { ok: false, error: sanitizeStr(msg, 220), models: fallbackModels };
      }
      const list = Array.isArray(parsed && parsed.models) ? parsed.models : [];
      const dynamic = list
        .map((m) => {
          const cleanId = sanitizeStr(String(m.name || '').replace(/^models\//i, ''), 140);
          return {
            id: cleanId,
            name: sanitizeStr(m.displayName || cleanId, 140) || cleanId,
            ownedBy: 'google',
            contextWindow: Number(m.inputTokenLimit) || 0,
          };
        })
        .filter((m) => m.id);
      const merged = sanitizeGatewayModelsList([...dynamic, ...fallbackModels]);
      return { ok: true, models: merged, fetchedAt: new Date().toISOString(), error: '' };
    }

    if (type === 'anthropic') {
      const res = await fetch('https://api.anthropic.com/v1/models', {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'x-api-key': upstream.apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: controller.signal,
      });
      const raw = await res.text();
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch {}
      if (!res.ok) {
        const msg = (parsed && parsed.error && parsed.error.message) || `Anthropic HTTP ${res.status}`;
        return { ok: false, error: sanitizeStr(msg, 220), models: fallbackModels };
      }
      const list = Array.isArray(parsed && parsed.data) ? parsed.data : [];
      const dynamic = sanitizeGatewayModelsList(list.map((m) => ({
        id: m.id,
        name: m.display_name || m.id,
        ownedBy: 'anthropic',
        contextWindow: 200000,
      })));
      const mergedAnthropic = sanitizeGatewayModelsList([...dynamic, ...fallbackModels]);
      return {
        ok: true,
        models: mergedAnthropic.length > 0 ? mergedAnthropic : fallbackModels,
        fetchedAt: new Date().toISOString(),
        error: '',
      };
    }

    const rawTargetUrl = upstream.baseUrl || meta.baseUrl || '';
    const isClaudeCodeFree = type === 'claude-code-freellmapi';
    if (type === 'custom-openai' || type === 'freellmapi' || isClaudeCodeFree) {
      const checked = isValidPublicUpstreamUrl(rawTargetUrl, isClaudeCodeFree ? 'anthropic' : 'openai');
      if (!checked) {
        return { ok: false, error: 'Custom or FreeLLMAPI Base URL must use public HTTPS.', models: fallbackModels };
      }
    }
    const modelsUrl = deriveModelsUrlFromChatUrl(rawTargetUrl);
    if (!modelsUrl || !modelsUrl.startsWith('https://')) {
      return { ok: false, error: 'Cannot determine HTTPS /v1/models URL.', models: fallbackModels };
    }
    const headers = {
      Accept: 'application/json',
    };
    const authMode = normalizeGatewayAuthHeader(upstream.authHeader, isClaudeCodeFree ? 'bearer' : 'bearer');
    if (authMode === 'x-api-key') {
      headers['x-api-key'] = upstream.apiKey;
    } else {
      headers.Authorization = `Bearer ${upstream.apiKey}`;
    }
    if (isClaudeCodeFree) {
      headers['anthropic-version'] = '2023-06-01';
    }
    if (type === 'openrouter') {
      headers['X-Title'] = 'DarkRed MediaFire Vault';
    }
    const res = await fetch(modelsUrl, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: controller.signal,
    });
    const raw = await res.text();
    const contentType = res.headers.get('content-type') || '';
    let parsed = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch {}
    if (!res.ok) {
      return {
        ok: false,
        error: formatUpstreamError(meta.label || type, res.status, raw, contentType, parsed),
        models: fallbackModels,
      };
    }
    const rawArr = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed && parsed.data)
        ? parsed.data
        : Array.isArray(parsed && parsed.models)
          ? parsed.models
          : [];
    const dynamic = sanitizeGatewayModelsList(rawArr.map((m) => ({
      id: typeof m === 'string' ? m : (m.id || m.model || m.name),
      name: typeof m === 'string' ? m : (m.name || m.display_name || m.id),
      ownedBy: typeof m === 'string' ? type : (m.owned_by || m.ownedBy || type),
      contextWindow: typeof m === 'object' && m ? (m.context_length || m.context_window || m.contextWindow || 0) : 0,
    })));
    dynamic.sort((a, b) => {
      if (a.id === 'auto') return -1;
      if (b.id === 'auto') return 1;
      return String(a.id).localeCompare(String(b.id));
    });
    const finalModels = isClaudeCodeFree
      ? sanitizeGatewayModelsList([...dynamic, ...fallbackModels])
      : (dynamic.length > 0 ? dynamic : fallbackModels);
    return {
      ok: true,
      models: finalModels,
      fetchedAt: new Date().toISOString(),
      error: '',
    };
  } catch (err) {
    const msg = err && err.name === 'AbortError'
      ? 'Timed out fetching models list.'
      : sanitizeStr((err && err.message) || 'Failed to fetch models.', 220);
    return { ok: false, error: msg, models: fallbackModels };
  } finally {
    clearTimeout(timer);
  }
}

function resolveModelForUpstream(upstream, requestedModel) {
  const type = String((upstream && upstream.type) || '').toLowerCase();
  const meta = GATEWAY_PROVIDERS[type] || {};
  const fallbackDefault = sanitizeStr((upstream && upstream.defaultModel) || meta.defaultModel || 'auto', 140) || 'auto';
  const reqM = sanitizeStr(requestedModel || '', 140);
  if (!reqM || reqM.toLowerCase() === 'auto') return fallbackDefault;

  const lower = reqM.toLowerCase();
  const savedModels = Array.isArray(upstream && upstream.models) ? upstream.models : [];
  if (savedModels.some((m) => String((m && m.id) || '').toLowerCase() === lower)) {
    return reqM;
  }

  if (type === 'gemini') {
    if (/^(gemini-|gemma-)/i.test(lower) && !lower.includes('/')) return reqM;
    return /^(gemini-|gemma-)/i.test(fallbackDefault) ? fallbackDefault : 'gemini-2.5-flash';
  }
  if (type === 'anthropic') {
    return lower.startsWith('claude-') ? reqM : fallbackDefault;
  }
  if (type === 'claude-code-freellmapi' || type === 'freellmapi' || type === 'custom-openai') {
    return reqM;
  }
  if (type === 'groq') {
    if (/^(llama|qwen|mixtral|gemma|deepseek|openai\/|moonshotai\/)/i.test(lower)) return reqM;
    return fallbackDefault;
  }
  if (type === 'openai') {
    if (/^(gpt-|o1|o3|o4|chatgpt-)/i.test(lower)) return reqM;
    return fallbackDefault;
  }
  if (type === 'mistral') {
    if (/(mistral|codestral|ministral|pixtral)/i.test(lower)) return reqM;
    return fallbackDefault;
  }
  if (type === 'openrouter') {
    if (reqM.includes('/')) return reqM;
    return fallbackDefault;
  }
  return fallbackDefault;
}

async function callGeminiUpstream(upstream, { model, systemText, messages, maxTokens, temperature, timeoutMs }) {
  const ai = new GoogleGenAI({
    apiKey: upstream.apiKey,
    apiVersion: 'v1beta',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
  const requested = resolveModelForUpstream(upstream, model);

  const userMessages = Array.isArray(messages) ? messages : [];
  let promptInput = '';
  if (userMessages.length === 1 && userMessages[0].role === 'user') {
    promptInput =
      typeof userMessages[0].content === 'string'
        ? userMessages[0].content
        : extractTextFromMessages(userMessages);
  } else {
    promptInput = extractTextFromMessages(userMessages);
  }
  const cleanPrompt = promptInput || 'Hello';

  const candidates = [];
  for (const m of [requested, upstream.defaultModel, 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash']) {
    const clean = String(m || '').trim();
    if (clean && /^(gemini-|gemma-)/i.test(clean) && !candidates.includes(clean)) candidates.push(clean);
  }
  if (candidates.length === 0) candidates.push('gemini-2.5-flash');

  let lastStatus = 502;
  let lastError = '';
  const startedAt = Date.now();
  const budgetMs = Math.max(5000, Number(timeoutMs) || 15000);

  for (const candidateModel of candidates) {
    const remaining = budgetMs - (Date.now() - startedAt);
    if (remaining < 2000) break;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(remaining, 12000));
    try {
      const isCustomAlias = /^gemini-(helium|4-)/i.test(candidateModel);
      if (!isCustomAlias && ai.models && typeof ai.models.generateContent === 'function') {
        const res = await ai.models.generateContent({
          model: candidateModel,
          contents: cleanPrompt,
          config: {
            abortSignal: controller.signal,
            ...(systemText ? { systemInstruction: systemText } : {}),
            ...(Number(maxTokens) > 0 ? { maxOutputTokens: Math.min(8192, Number(maxTokens)) } : {}),
            ...(typeof temperature === 'number' ? { temperature } : {}),
          },
        });
        const text = String(res && res.text ? res.text : '').trim();
        if (text) return { ok: true, text, model: candidateModel };
      }

      if (isCustomAlias && ai.interactions && typeof ai.interactions.create === 'function') {
        const interaction = await Promise.race([
          ai.interactions.create({
            model: candidateModel,
            input: cleanPrompt,
            ...(systemText ? { system_instruction: systemText } : {}),
            store: false,
          }),
          new Promise((_, reject) => {
            controller.signal.addEventListener('abort', () => {
              const err = new Error('Gemini request timed out');
              err.name = 'AbortError';
              reject(err);
            });
          }),
        ]);
        const text = String(interaction && interaction.output_text ? interaction.output_text : '').trim();
        if (text) return { ok: true, text, model: candidateModel };
      }

      if (!lastError) {
        lastStatus = 502;
        lastError = `Gemini (${candidateModel}) returned an empty reply.`;
      }
    } catch (err) {
      const errStatus = Number(err && (err.status || err.statusCode)) || 502;
      let rawMsg = String((err && err.message) || 'Gemini upstream request failed.');
      if (rawMsg.trim().startsWith('{')) {
        try {
          const parsedErr = JSON.parse(rawMsg);
          if (parsedErr && parsedErr.error && parsedErr.error.message) {
            rawMsg = parsedErr.error.message;
          }
        } catch {}
      }
      const cleanErr = sanitizeStr(rawMsg, 220);
      const isOpaqueHttpMeta = /"httpMeta"\s*:/.test(cleanErr);
      if (!lastError || !isOpaqueHttpMeta) {
        lastStatus = errStatus;
        lastError = cleanErr;
      }
      const isBadApiKey =
        errStatus === 400 &&
        /api.?key.*(not valid|invalid|expired|missing)|API_KEY_INVALID|INVALID_ARGUMENT.*key/i.test(cleanErr);
      if (errStatus === 401 || errStatus === 403 || errStatus === 429 || isBadApiKey) {
        return { ok: false, status: isBadApiKey ? 401 : errStatus, error: cleanErr };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, status: lastStatus, error: lastError || 'Gemini upstream request failed.' };
}

async function callAnthropicUpstream(upstream, { model, systemText, messages, maxTokens, temperature, timeoutMs }) {
  const isClaudeCodeFree = upstream.type === 'claude-code-freellmapi';
  const targetUrl = isClaudeCodeFree
    ? isValidPublicUpstreamUrl(upstream.baseUrl, 'anthropic')
    : String(upstream.baseUrl || 'https://api.anthropic.com/v1/messages');
  if (!targetUrl || !targetUrl.startsWith('https://')) {
    return { ok: false, status: 400, error: `${upstream.label} requires a valid public HTTPS URL.` };
  }
  const initialModel = resolveModelForUpstream(upstream, model);
  const fallbackModel = sanitizeStr(upstream.defaultModel || 'claude-sonnet-4-5', 140) || 'claude-sonnet-4-5';
  const cleanMessages = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({
      role: m.role,
      content: extractContentText(m.content).trim(),
    }))
    .filter((m) => m.content.length > 0);
  if (cleanMessages.length === 0) {
    cleanMessages.push({ role: 'user', content: 'Hello' });
  }

  const authMode = normalizeGatewayAuthHeader(upstream.authHeader, isClaudeCodeFree ? 'bearer' : 'x-api-key');
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (authMode === 'bearer') {
    headers.Authorization = `Bearer ${upstream.apiKey}`;
  } else {
    headers['x-api-key'] = upstream.apiKey;
  }

  const modelsToTry = initialModel === fallbackModel ? [initialModel] : [initialModel, fallbackModel];
  let lastFail = { ok: false, status: 502, error: `${upstream.label} request failed.` };
  for (let i = 0; i < modelsToTry.length; i += 1) {
    const targetModel = modelsToTry[i];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers,
        redirect: 'error',
        body: JSON.stringify({
          model: targetModel,
          max_tokens: maxTokens || 1800,
          temperature: typeof temperature === 'number' ? temperature : 0.4,
          ...(systemText ? { system: systemText } : {}),
          messages: cleanMessages,
        }),
        signal: controller.signal,
      });
      const raw = await res.text();
      const contentType = res.headers.get('content-type') || '';
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch {}
      if (!res.ok) {
        lastFail = {
          ok: false,
          status: res.status,
          error: formatUpstreamError(upstream.label, res.status, raw, contentType, parsed),
        };
        if ((res.status === 400 || res.status === 404) && i + 1 < modelsToTry.length) {
          continue;
        }
        return lastFail;
      }
      const text = parsed && Array.isArray(parsed.content)
        ? parsed.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n').trim()
        : '';
      if (!text) return { ok: false, status: 502, error: `${upstream.label} returned an empty response.` };
      return { ok: true, text, model: (parsed && parsed.model) || targetModel };
    } catch (err) {
      return { ok: false, status: 502, error: sanitizeStr((err && err.message) || `${upstream.label} request failed.`, 220) };
    } finally {
      clearTimeout(timer);
    }
  }
  return lastFail;
}

async function callOpenAiCompatibleUpstream(upstream, { model, systemText, messages, maxTokens, temperature, timeoutMs }) {
  const initialModel = resolveModelForUpstream(upstream, model);
  const fallbackModel = sanitizeStr(upstream.defaultModel || 'auto', 140) || 'auto';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${upstream.apiKey}`,
  };
  if (upstream.type === 'openrouter') {
    headers['X-Title'] = 'DarkRed MediaFire Vault';
  }
  const targetBaseUrl =
    upstream.type === 'custom-openai' || upstream.type === 'freellmapi'
      ? isValidPublicUpstreamUrl(upstream.baseUrl)
      : String(upstream.baseUrl || '');
  if (!targetBaseUrl || !targetBaseUrl.startsWith('https://')) {
    return { ok: false, status: 400, error: `${upstream.label} requires a valid public HTTPS URL.` };
  }

  const normalizedMsgs = normalizeOpenAiMessages(messages, systemText);
  if (normalizedMsgs.length === 0) {
    normalizedMsgs.push({ role: 'user', content: 'Hello' });
  }

  const modelsToTry = initialModel === fallbackModel ? [initialModel] : [initialModel, fallbackModel];
  let lastFail = { ok: false, status: 502, error: `${upstream.label} request failed.` };
  for (let i = 0; i < modelsToTry.length; i += 1) {
    const targetModel = modelsToTry[i];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(targetBaseUrl, {
        method: 'POST',
        headers,
        redirect: 'error',
        body: JSON.stringify({
          model: targetModel,
          messages: normalizedMsgs,
          max_tokens: maxTokens || 1800,
          temperature: typeof temperature === 'number' ? temperature : 0.4,
        }),
        signal: controller.signal,
      });
      const raw = await res.text();
      const contentType = res.headers.get('content-type') || '';
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch {}
      if (!res.ok) {
        lastFail = {
          ok: false,
          status: res.status,
          error: formatUpstreamError(upstream.label, res.status, raw, contentType, parsed),
        };
        if ((res.status === 400 || res.status === 402 || res.status === 404) && i + 1 < modelsToTry.length) {
          continue;
        }
        return lastFail;
      }
      const content = parsed && Array.isArray(parsed.choices) && parsed.choices[0] && parsed.choices[0].message
        ? parsed.choices[0].message.content
        : '';
      const text = typeof content === 'string'
        ? content.trim()
        : Array.isArray(content)
          ? content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n').trim()
          : '';
      if (!text) return { ok: false, status: 502, error: `${upstream.label} returned an empty response.` };
      return { ok: true, text, model: (parsed && parsed.model) || targetModel };
    } catch (err) {
      return { ok: false, status: 502, error: sanitizeStr((err && err.message) || `${upstream.label} request failed.`, 220) };
    } finally {
      clearTimeout(timer);
    }
  }
  return lastFail;
}

export function createBuiltInFreeLlmApiGateway({
  port = 3001,
  getAdminUpstreams,
  getAcceptedTokens,
  ensureHydrated = null,
}) {
  const cooldownMap = new Map();
  let httpServer = null;
  let httpServerV6 = null;
  let listening = false;
  let listeningV6 = false;
  let lastBindError = '';

  const envModelsCache = new Map();
  const upstreamHealthMap = new Map();
  const modelHealthMap = new Map();

  function getUpstreamModelsWithFallback(u) {
    const meta = GATEWAY_PROVIDERS[u.type] || {};
    const fallback = sanitizeGatewayModelsList(meta.models || []);
    if (u.source === 'env') {
      const cached = envModelsCache.get(u.id);
      if (cached && Array.isArray(cached.models) && cached.models.length > 0) {
        return {
          models: cached.models,
          modelsFetchedAt: cached.fetchedAt || '',
          modelsError: cached.error || '',
        };
      }
      return {
        models: fallback,
        modelsFetchedAt: '',
        modelsError: cached ? cached.error || '' : '',
      };
    }
    const saved = sanitizeGatewayModelsList(u.models);
    return {
      models: saved.length > 0 ? saved : fallback,
      modelsFetchedAt: u.modelsFetchedAt || '',
      modelsError: u.modelsError || '',
    };
  }

  function getCombinedPool() {
    const adminList = Array.isArray(getAdminUpstreams()) ? getAdminUpstreams() : [];
    const envList = getEnvUpstreams();
    return [...adminList, ...envList];
  }

  function computeUpstreamOnlineState(u, modelInfo) {
    const now = Date.now();
    const cooldownUntil = cooldownMap.get(u.id) || 0;
    const coolingDown = cooldownUntil > now;
    const cooldownRemainingSec = coolingDown ? Math.ceil((cooldownUntil - now) / 1000) : 0;
    const health = upstreamHealthMap.get(u.id) || null;
    const errText = sanitizeStr((modelInfo && modelInfo.modelsError) || u.modelsError || '', 220);

    if (u.enabled === false) {
      return {
        online: false,
        verified: true,
        pingSource: 'paused',
        statusLabel: 'Offline',
        statusReason: 'Paused in Admin',
        latencyMs: 0,
        checkedAt: health ? health.checkedAt : '',
        coolingDown,
        cooldownRemainingSec,
      };
    }
    if (coolingDown) {
      return {
        online: false,
        verified: true,
        pingSource: 'cooldown',
        statusLabel: 'Offline',
        statusReason: `Cooldown (${cooldownRemainingSec}s)`,
        latencyMs: 0,
        checkedAt: health ? health.checkedAt : '',
        coolingDown,
        cooldownRemainingSec,
      };
    }
    if (health && health.online === false) {
      return {
        online: false,
        verified: true,
        pingSource: health.pingSource || 'check',
        statusLabel: 'Offline',
        statusReason: health.error || 'Connection check failed',
        latencyMs: health.latencyMs || 0,
        checkedAt: health.checkedAt || '',
        coolingDown,
        cooldownRemainingSec,
      };
    }
    if (errText) {
      return {
        online: false,
        verified: true,
        pingSource: 'models-lookup',
        statusLabel: 'Offline',
        statusReason: errText,
        latencyMs: health ? health.latencyMs || 0 : 0,
        checkedAt: (health && health.checkedAt) || (modelInfo && modelInfo.modelsFetchedAt) || '',
        coolingDown,
        cooldownRemainingSec,
      };
    }
    if (health && health.online === true) {
      const ms = Math.max(1, Number(health.latencyMs) || 1);
      const src = health.pingSource || 'check';
      const label = src === 'api-ping' ? `API Ping · ${ms} ms` : `Ping · ${ms} ms`;
      return {
        online: true,
        verified: true,
        pingSource: src,
        statusLabel: 'Online',
        statusReason: label,
        latencyMs: ms,
        checkedAt: health.checkedAt || '',
        coolingDown,
        cooldownRemainingSec,
      };
    }
    if (modelInfo && modelInfo.modelsFetchedAt) {
      return {
        online: true,
        verified: false,
        pingSource: 'none',
        statusLabel: 'Online',
        statusReason: 'Key saved · Click Ping All Models',
        latencyMs: 0,
        checkedAt: modelInfo.modelsFetchedAt,
        coolingDown,
        cooldownRemainingSec,
      };
    }
    return {
      online: true,
      verified: false,
      pingSource: 'none',
      statusLabel: 'Online',
      statusReason: u.source === 'env' ? 'Env Key · Click Ping' : 'Ready · Click Ping',
      latencyMs: 0,
      checkedAt: u.updatedAt || '',
      coolingDown,
      cooldownRemainingSec,
    };
  }

  function computeModelOnlineState(upstreamId, upstreamState, modelId) {
    if (!upstreamState.online) {
      return {
        online: false,
        verified: true,
        pingSource: upstreamState.pingSource || 'upstream',
        statusLabel: 'Offline',
        statusReason: upstreamState.statusReason,
        latencyMs: upstreamState.latencyMs || 0,
        checkedAt: upstreamState.checkedAt || '',
      };
    }
    const mh = modelHealthMap.get(`${upstreamId}::${modelId}`);
    if (mh) {
      const ms = mh.latencyMs ? Math.max(1, Number(mh.latencyMs)) : 0;
      return {
        online: Boolean(mh.online),
        verified: true,
        pingSource: mh.pingSource || 'model-test',
        statusLabel: mh.online ? 'Online' : 'Offline',
        statusReason: mh.online
          ? (ms ? `Ping · ${ms} ms` : 'Verified Online')
          : (mh.error || 'Model check failed'),
        latencyMs: ms,
        checkedAt: mh.checkedAt || '',
      };
    }
    return {
      online: true,
      verified: Boolean(upstreamState.verified),
      pingSource: upstreamState.pingSource || 'none',
      statusLabel: 'Online',
      statusReason: upstreamState.statusReason,
      latencyMs: upstreamState.latencyMs || 0,
      checkedAt: upstreamState.checkedAt || '',
    };
  }

  function getPublicPoolSnapshot() {
    return getCombinedPool().map((u) => {
      const modelInfo = getUpstreamModelsWithFallback(u);
      const upState = computeUpstreamOnlineState(u, modelInfo);
      const modelsWithHealth = modelInfo.models.map((m) => {
        const ms = computeModelOnlineState(u.id, upState, m.id);
        return {
          ...m,
          online: ms.online,
          verified: ms.verified,
          pingSource: ms.pingSource,
          statusLabel: ms.statusLabel,
          statusReason: ms.statusReason,
          latencyMs: ms.latencyMs,
          pingMs: ms.latencyMs,
          checkedAt: ms.checkedAt,
        };
      });
      return {
        id: u.id,
        type: u.type,
        label: u.label,
        source: u.source,
        envVar: u.envVar || '',
        baseUrl: (u.type === 'custom-openai' || u.type === 'freellmapi' || u.type === 'claude-code-freellmapi') ? u.baseUrl : '',
        authHeader: u.authHeader || 'bearer',
        defaultModel: u.defaultModel,
        enabled: u.enabled !== false,
        online: upState.online,
        verified: upState.verified,
        pingSource: upState.pingSource,
        statusLabel: upState.statusLabel,
        statusReason: upState.statusReason,
        latencyMs: upState.latencyMs,
        pingMs: upState.latencyMs,
        checkedAt: upState.checkedAt,
        coolingDown: upState.coolingDown,
        cooldownRemainingSec: upState.cooldownRemainingSec,
        keyPreview: maskSecret(u.apiKey),
        modelCount: modelsWithHealth.length,
        models: modelsWithHealth,
        modelsFetchedAt: modelInfo.modelsFetchedAt,
        modelsError: modelInfo.modelsError,
        updatedAt: u.updatedAt || '',
      };
    });
  }

  function buildAllModelsStatusCatalog(activeStoreModel = '') {
    const activeTarget = String(activeStoreModel || '').trim();
    const snap = getPublicPoolSnapshot();
    const onlineUpstreams = snap.filter((u) => u.online);
    const verifiedOnlineUpstreams = [...onlineUpstreams]
      .filter((u) => u.verified && u.latencyMs > 0)
      .sort((a, b) => a.latencyMs - b.latencyMs);
    const bestOnline = verifiedOnlineUpstreams[0] || onlineUpstreams[0] || null;
    const hasAnyOnlineUpstream = onlineUpstreams.length > 0;
    const rows = [];
    const seenKeys = new Set();
    const seenModelIdsFromPool = new Set();

    rows.push({
      id: 'auto',
      name: 'auto (Built-In FreeLLMAPI Smart Router)',
      ownedBy: 'freellmapi-local',
      contextWindow: 128000,
      upstreamId: 'builtin-router',
      upstreamLabel: 'Built-in FreeLLMAPI Router',
      providerType: 'freellmapi',
      source: 'builtin',
      online: hasAnyOnlineUpstream,
      verified: Boolean(verifiedOnlineUpstreams.length > 0),
      pingSource: verifiedOnlineUpstreams.length > 0 ? bestOnline.pingSource : 'none',
      statusLabel: hasAnyOnlineUpstream ? 'Online' : 'Offline',
      statusReason: hasAnyOnlineUpstream
        ? (verifiedOnlineUpstreams.length > 0
          ? `Fastest · ${bestOnline.latencyMs} ms (${onlineUpstreams.length} Online)`
          : `${onlineUpstreams.length} Online Provider Key(s) · Click Ping`)
        : (snap.length === 0 ? 'Add an API key below to go Online' : 'All provider keys are Offline'),
      latencyMs: bestOnline ? (bestOnline.latencyMs || 0) : 0,
      pingMs: bestOnline ? (bestOnline.latencyMs || 0) : 0,
      checkedAt: bestOnline ? (bestOnline.checkedAt || '') : '',
      isStoreActive: activeTarget === 'auto',
    });
    seenKeys.add('builtin-router::auto');
    seenModelIdsFromPool.add('auto');

    for (const u of snap) {
      const modelsList = Array.isArray(u.models) ? u.models : [];
      for (const m of modelsList) {
        if (!m || !m.id) continue;
        const compositeKey = `${u.id}::${m.id}`;
        if (seenKeys.has(compositeKey)) continue;
        seenKeys.add(compositeKey);
        seenModelIdsFromPool.add(m.id);
        rows.push({
          id: m.id,
          name: m.name || m.id,
          ownedBy: m.ownedBy || u.type,
          contextWindow: Number(m.contextWindow) || 0,
          upstreamId: u.id,
          upstreamLabel: u.label || u.type,
          providerType: u.type,
          source: u.source || 'admin',
          online: Boolean(m.online),
          verified: Boolean(m.verified),
          pingSource: m.pingSource || 'none',
          statusLabel: m.online ? 'Online' : 'Offline',
          statusReason: m.statusReason || u.statusReason || '',
          latencyMs: Number(m.latencyMs) || 0,
          pingMs: Number(m.latencyMs) || 0,
          checkedAt: m.checkedAt || '',
          isStoreActive: activeTarget === m.id,
        });
      }
    }

    for (const cm of CLAUDE_CODE_MODELS) {
      if (!cm || !cm.id || seenModelIdsFromPool.has(cm.id)) continue;
      const mh = modelHealthMap.get(`builtin-router::${cm.id}`);
      const isOnline = mh ? Boolean(mh.online && hasAnyOnlineUpstream) : hasAnyOnlineUpstream;
      const ms = mh && mh.latencyMs ? Math.max(1, Number(mh.latencyMs)) : (bestOnline ? (bestOnline.latencyMs || 0) : 0);
      const isVerified = Boolean(mh || (verifiedOnlineUpstreams.length > 0));
      rows.push({
        id: cm.id,
        name: cm.name || cm.id,
        ownedBy: cm.ownedBy || 'claude-code-freellmapi',
        contextWindow: Number(cm.contextWindow) || 200000,
        upstreamId: bestOnline ? bestOnline.id : 'builtin-router',
        upstreamLabel: bestOnline
          ? `Claude Code -> ${bestOnline.label}`
          : 'Claude Code Smart Router',
        providerType: 'claude-code-freellmapi',
        source: 'builtin',
        online: isOnline,
        verified: isVerified,
        pingSource: mh ? (mh.pingSource || 'model-test') : (bestOnline ? bestOnline.pingSource : 'none'),
        statusLabel: isOnline ? 'Online' : 'Offline',
        statusReason: isOnline
          ? (ms > 0 ? `Ping · ${ms} ms` : 'Routed via Active Key · Click Ping')
          : (snap.length === 0 ? 'Add an API key to bring Online' : 'All provider keys are Offline'),
        latencyMs: isOnline ? ms : 0,
        pingMs: isOnline ? ms : 0,
        checkedAt: (mh && mh.checkedAt) || (bestOnline && bestOnline.checkedAt) || '',
        isStoreActive: activeTarget === cm.id,
      });
    }

    // Sort: auto first, then verified Online fastest-ping first, then unverified Online, then Offline
    rows.sort((a, b) => {
      if (a.id === 'auto' && b.id !== 'auto') return -1;
      if (b.id === 'auto' && a.id !== 'auto') return 1;
      const rank = (r) => {
        if (r.online && r.verified && r.latencyMs > 0) return 0;
        if (r.online) return 1;
        return 2;
      };
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      if (ra === 0 && a.latencyMs !== b.latencyMs) return a.latencyMs - b.latencyMs;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

    return rows;
  }

  function getActiveModelPing(modelId = '') {
    const all = buildAllModelsStatusCatalog(modelId);
    const target = String(modelId || 'auto').trim().toLowerCase();
    const match = all.find((m) => String(m.id || '').toLowerCase() === target) || all[0] || null;
    const verifiedOnline = all.filter((m) => m.online && m.verified && m.latencyMs > 0);
    const fastestPingMs = verifiedOnline.length > 0
      ? Math.min(...verifiedOnline.map((m) => m.latencyMs))
      : 0;
    return {
      latencyMs: match && match.online ? (Number(match.latencyMs) || 0) : 0,
      verified: Boolean(match && match.verified),
      online: Boolean(match && match.online),
      fastestPingMs,
      verifiedCount: verifiedOnline.length,
    };
  }

  function buildModelsCatalog() {
    const pool = getCombinedPool().filter((u) => u.enabled !== false);
    const out = [
      {
        id: 'auto',
        object: 'model',
        name: 'auto (Built-In FreeLLMAPI Smart Router)',
        owned_by: 'freellmapi-local',
        context_window: 128000,
      },
      ...CLAUDE_CODE_MODELS.map((m) => ({
        id: m.id,
        object: 'model',
        name: m.name,
        owned_by: m.ownedBy || 'claude-code-freellmapi',
        context_window: m.contextWindow || 200000,
      })),
    ];
    const seen = new Set(out.map((m) => m.id));
    for (const u of pool) {
      const meta = GATEWAY_PROVIDERS[u.type];
      if (u.defaultModel && !seen.has(u.defaultModel)) {
        seen.add(u.defaultModel);
        out.push({
          id: u.defaultModel,
          object: 'model',
          name: `${u.defaultModel} (${meta ? meta.label : u.type})`,
          owned_by: u.type,
          context_window: 128000,
        });
      }
      const modelInfo = getUpstreamModelsWithFallback(u);
      for (const m of modelInfo.models) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          out.push({
            id: m.id,
            object: 'model',
            name: m.name || m.id,
            owned_by: m.ownedBy || u.type,
            context_window: m.contextWindow || 128000,
          });
        }
      }
    }
    return out;
  }

  function selectUpstreamOrder(requestedModel) {
    const now = Date.now();
    const enabled = getCombinedPool().filter((u) => u.enabled !== false);
    const healthy = enabled.filter((u) => (cooldownMap.get(u.id) || 0) <= now);
    const candidates = healthy.length > 0 ? healthy : enabled;
    if (!requestedModel || requestedModel === 'auto') return candidates;

    const lower = String(requestedModel).toLowerCase();
    const score = (u) => {
      if (String(u.defaultModel || '').toLowerCase() === lower) return 0;
      const modelInfo = getUpstreamModelsWithFallback(u);
      if (modelInfo.models.some((m) => m.id.toLowerCase() === lower)) return 1;
      if (u.type === 'gemini' && lower.startsWith('gemini')) return 1;
      if ((u.type === 'anthropic' || u.type === 'claude-code-freellmapi') && lower.startsWith('claude')) return 1;
      if (u.type === 'openai' && (lower.startsWith('gpt-') || lower.startsWith('o1') || lower.startsWith('o3'))) return 1;
      if (u.type === 'mistral' && lower.includes('mistral')) return 1;
      if (u.type === 'openrouter' && lower.includes('/')) return 1;
      if (u.type === 'groq' && (lower.includes('llama') || lower.includes('mixtral') || lower.includes('qwen'))) return 1;
      if (u.type === 'freellmapi' || u.type === 'claude-code-freellmapi') return 1;
      return 2;
    };
    return [...candidates].sort((a, b) => score(a) - score(b));
  }

  async function invokeSingleUpstream(upstream, params) {
    const started = Date.now();
    let res;
    if (upstream.type === 'gemini') {
      res = await callGeminiUpstream(upstream, params);
    } else if (upstream.type === 'anthropic' || upstream.type === 'claude-code-freellmapi') {
      res = await callAnthropicUpstream(upstream, params);
    } else {
      res = await callOpenAiCompatibleUpstream(upstream, params);
    }
    const latencyMs = Math.max(1, Date.now() - started);
    const checkedAt = new Date().toISOString();
    const pingSource = params && params.pingSource ? params.pingSource : 'chat';
    if (!res.ok && res.status === 429) {
      cooldownMap.set(upstream.id, Date.now() + 45000);
    }
    upstreamHealthMap.set(upstream.id, {
      online: Boolean(res.ok),
      latencyMs,
      pingSource,
      error: res.ok ? '' : sanitizeStr(res.error || 'Request failed', 200),
      checkedAt,
      testedModel: res.model || params.model || '',
    });
    const recordModelIds = new Set();
    if (params.model && params.model !== 'auto') recordModelIds.add(params.model);
    if (res.model && res.model !== 'auto') recordModelIds.add(res.model);
    for (const mid of recordModelIds) {
      modelHealthMap.set(`${upstream.id}::${mid}`, {
        online: Boolean(res.ok),
        latencyMs,
        pingSource,
        error: res.ok ? '' : sanitizeStr(res.error || 'Model check failed', 200),
        checkedAt,
      });
    }
    return { ...res, latencyMs, upstreamLabel: upstream.label, upstreamType: upstream.type };
  }

  async function executeCompletion({ model, systemText, messages, maxTokens, temperature }) {
    const ordered = selectUpstreamOrder(model);
    if (ordered.length === 0) {
      return {
        ok: false,
        status: 503,
        error:
          'Built-in FreeLLMAPI (localhost:' +
          port +
          ') has no upstream AI keys yet. Add a Gemini, Groq, or OpenRouter key in Admin Panel -> Built-in FreeLLMAPI Pool (or set GEMINI_API_KEY / GROQ_API_KEY in Render Environment Variables).',
      };
    }

    const errors = [];
    const statuses = [];
    const totalStarted = Date.now();
    const totalBudgetMs = 22000;
    for (let i = 0; i < ordered.length; i += 1) {
      const remainingMs = totalBudgetMs - (Date.now() - totalStarted);
      if (remainingMs < 2500) break;
      const upstream = ordered[i];
      const useModel = i === 0 ? model : 'auto';
      const result = await invokeSingleUpstream(upstream, {
        model: useModel,
        systemText,
        messages,
        maxTokens: maxTokens || 1800,
        temperature,
        timeoutMs: Math.min(14000, remainingMs),
      });
      if (result.ok) {
        return result;
      }
      if (Number(result.status) > 0) statuses.push(Number(result.status));
      errors.push(`${upstream.label}: ${result.error}`);
    }

    const firstStatus = statuses[0] || 502;
    const preservedStatus =
      firstStatus === 400 ||
      firstStatus === 401 ||
      firstStatus === 403 ||
      firstStatus === 404 ||
      firstStatus === 429 ||
      firstStatus === 503
        ? firstStatus
        : 502;

    return {
      ok: false,
      status: preservedStatus,
      error: errors[0] || 'All configured upstream AI providers failed.',
    };
  }

  function isLoopbackRemote(req) {
    const ip = String(req && (req.ip || (req.socket && req.socket.remoteAddress)) || '').toLowerCase();
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  }

  function isTokenAuthorized(req, { requireTokenWhenRemote = false } = {}) {
    const explicitGatewayToken = String(process.env.FREELLMAPI_GATEWAY_TOKEN || '').trim();
    const accepted = new Set((typeof getAcceptedTokens === 'function' ? getAcceptedTokens() : []).filter(Boolean));
    if (explicitGatewayToken) accepted.add(explicitGatewayToken);

    const authHeader = String((req && req.headers && req.headers.authorization) || '').trim();
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const xApiKey = String((req && req.headers && req.headers['x-api-key']) || '').trim();
    const presented = bearer || xApiKey;

    if (requireTokenWhenRemote && !isLoopbackRemote(req)) {
      if (accepted.size === 0 || !presented) return false;
    } else {
      // If explicit gateway token isn't configured, local loopback requests work seamlessly with or without Bearer token
      if (!explicitGatewayToken && accepted.size === 0) return true;
      if (!explicitGatewayToken && !presented) return true;
    }

    for (const candidate of accepted) {
      const a = Buffer.from(presented, 'utf8');
      const b = Buffer.from(candidate, 'utf8');
      if (a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return true;
      }
    }
    return false;
  }

  const v1Router = express.Router();
  v1Router.use(express.json({ limit: '4mb' }));

  v1Router.get('/models', (_req, res) => {
    const models = buildModelsCatalog();
    return res.json({ object: 'list', data: models });
  });

  v1Router.post('/chat/completions', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const requestedModel = sanitizeStr(body.model || 'auto', 140) || 'auto';
    const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
    const systemParts = [];
    const nonSystem = [];
    for (const m of rawMsgs) {
      if (!m || typeof m !== 'object') continue;
      if (m.role === 'system') {
        if (typeof m.content === 'string' && m.content.trim()) systemParts.push(m.content.trim());
      } else {
        nonSystem.push(m);
      }
    }
    const result = await executeCompletion({
      model: requestedModel,
      systemText: systemParts.join('\n\n'),
      messages: nonSystem,
      maxTokens: Number(body.max_tokens) || 1800,
      temperature: typeof body.temperature === 'number' ? body.temperature : 0.4,
    });
    if (!result.ok) {
      return res.status(result.status || 502).json({ error: { message: result.error } });
    }
    const cmplId = `chatcmpl_${crypto.randomBytes(8).toString('hex')}`;
    const usedModel = result.model || requestedModel;
    if (body.stream === true) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      const created = Math.floor(Date.now() / 1000);
      res.write(`data: ${JSON.stringify({ id: cmplId, object: 'chat.completion.chunk', created, model: usedModel, choices: [{ index: 0, delta: { role: 'assistant', content: result.text }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: cmplId, object: 'chat.completion.chunk', created, model: usedModel, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    return res.json({
      id: cmplId,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: usedModel,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: result.text },
          finish_reason: 'stop',
        },
      ],
    });
  });

  v1Router.post('/messages', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const requestedModel = sanitizeStr(body.model || 'auto', 140) || 'auto';
    const systemText = typeof body.system === 'string'
      ? body.system.trim()
      : Array.isArray(body.system)
        ? body.system.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n').trim()
        : '';
    const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
    const result = await executeCompletion({
      model: requestedModel,
      systemText,
      messages: rawMsgs,
      maxTokens: Number(body.max_tokens) || 1800,
      temperature: typeof body.temperature === 'number' ? body.temperature : 0.4,
    });
    if (!result.ok) {
      return res.status(result.status || 502).json({ type: 'error', error: { type: 'api_error', message: result.error } });
    }
    const msgId = `msg_${crypto.randomBytes(8).toString('hex')}`;
    const usedModel = result.model || requestedModel;
    const outputTokens = Math.max(1, Math.ceil(String(result.text || '').length / 4));
    if (body.stream === true) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: usedModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: result.text } })}\n\n`);
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      return res.end();
    }
    return res.json({
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: usedModel,
      content: [{ type: 'text', text: result.text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: outputTokens },
    });
  });

  v1Router.post('/messages/count_tokens', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const sysText = typeof body.system === 'string'
      ? body.system
      : extractContentText(body.system);
    const msgsText = extractTextFromMessages(Array.isArray(body.messages) ? body.messages : []);
    const toolsChars = Array.isArray(body.tools) ? JSON.stringify(body.tools).length : 0;
    const totalChars = sysText.length + msgsText.length + toolsChars;
    return res.json({
      input_tokens: Math.max(1, Math.ceil(totalChars / 4)),
    });
  });

  v1Router.post('/responses', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const requestedModel = sanitizeStr(body.model || 'auto', 140) || 'auto';
    const systemText = sanitizeStr(body.instructions || '', 16000);
    let messages = [];
    if (typeof body.input === 'string' && body.input.trim()) {
      messages = [{ role: 'user', content: body.input.trim() }];
    } else if (Array.isArray(body.input)) {
      messages = body.input
        .filter((m) => m && typeof m === 'object')
        .map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: typeof m.content === 'string'
            ? m.content
            : extractContentText(m.content),
        }))
        .filter((m) => m.content.trim());
    }
    const result = await executeCompletion({
      model: requestedModel,
      systemText,
      messages,
      maxTokens: Number(body.max_output_tokens || body.max_tokens) || 1800,
      temperature: typeof body.temperature === 'number' ? body.temperature : 0.4,
    });
    if (!result.ok) {
      return res.status(result.status || 502).json({ error: { message: result.error } });
    }
    return res.json({
      id: `resp_${crypto.randomBytes(8).toString('hex')}`,
      object: 'response',
      status: 'completed',
      model: result.model || requestedModel,
      output_text: result.text,
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: result.text }],
        },
      ],
    });
  });

  const gwApp = express();
  gwApp.get('/health', (_req, res) => {
    const pool = getCombinedPool().filter((u) => u.enabled !== false);
    res.json({
      ok: true,
      service: 'freellmapi-builtin',
      port,
      activeUpstreams: pool.length,
    });
  });
  gwApp.use('/v1', async (req, res, next) => {
    if (typeof ensureHydrated === 'function') {
      try { await ensureHydrated(); } catch {}
    }
    if (!isTokenAuthorized(req, { requireTokenWhenRemote: false })) {
      return res.status(401).json({ error: { message: 'Invalid FreeLLMAPI gateway key.' } });
    }
    return next();
  }, v1Router);

  function publicV1AuthMiddleware(req, res, next) {
    if (!isTokenAuthorized(req, { requireTokenWhenRemote: true })) {
      return res.status(401).json({ error: { message: 'Valid FreeLLMAPI Universal Key required.' } });
    }
    return next();
  }

  function start() {
    if (httpServer && listening) return Promise.resolve(true);
    if (httpServer) {
      try { httpServer.close(); } catch {}
      httpServer = null;
    }
    return new Promise((resolve) => {
      const srv = gwApp.listen(port, '127.0.0.1', () => {
        httpServer = srv;
        listening = true;
        lastBindError = '';
        console.log(`Built-in FreeLLMAPI Gateway listening on http://127.0.0.1:${port}`);
        // Optional IPv6 loopback listener so http://localhost:<port> works even when localhost resolves to ::1
        if (!httpServerV6) {
          try {
            const v6Srv = gwApp.listen({ port, host: '::1', ipv6Only: true }, () => {
              httpServerV6 = v6Srv;
              listeningV6 = true;
              console.log(`Built-in FreeLLMAPI Gateway listening on http://[::1]:${port}`);
            });
            v6Srv.on('error', () => {
              listeningV6 = false;
              httpServerV6 = null;
            });
          } catch {
            listeningV6 = false;
            httpServerV6 = null;
          }
        }
        resolve(true);
      });
      srv.on('error', (err) => {
        listening = false;
        httpServer = null;
        lastBindError = err && err.code ? err.code : 'BIND_ERROR';
        console.warn(`Built-in FreeLLMAPI Gateway failed on 127.0.0.1:${port} (${lastBindError})`);
        resolve(false);
      });
    });
  }

  function close() {
    const tasks = [];
    if (httpServer) {
      tasks.push(
        new Promise((resolve) => {
          httpServer.close(() => {
            listening = false;
            httpServer = null;
            resolve();
          });
        })
      );
    }
    if (httpServerV6) {
      tasks.push(
        new Promise((resolve) => {
          httpServerV6.close(() => {
            listeningV6 = false;
            httpServerV6 = null;
            resolve();
          });
        })
      );
    }
    return tasks.length > 0 ? Promise.all(tasks) : Promise.resolve();
  }

  function getStatus() {
    const snap = getPublicPoolSnapshot();
    const enabledCount = snap.filter((u) => u.enabled !== false).length;
    const onlineUpstreams = snap.filter((u) => u.online).length;
    const allModels = buildAllModelsStatusCatalog('');
    const onlineModels = allModels.filter((m) => m.online).length;
    const verifiedOnline = allModels.filter((m) => m.online && m.verified && m.latencyMs > 0);
    const fastestPingMs = verifiedOnline.length > 0
      ? Math.min(...verifiedOnline.map((m) => m.latencyMs))
      : 0;
    return {
      running: Boolean(listening || listeningV6),
      port,
      url: `http://localhost:${port}`,
      modelsUrl: `http://localhost:${port}/v1/models`,
      bindError: lastBindError,
      totalUpstreams: snap.length,
      activeUpstreams: enabledCount,
      onlineUpstreams,
      offlineUpstreams: Math.max(0, snap.length - onlineUpstreams),
      modelCount: allModels.length,
      onlineModels,
      verifiedOnlineModels: verifiedOnline.length,
      fastestPingMs,
      offlineModels: Math.max(0, allModels.length - onlineModels),
    };
  }

  async function testUpstreamById(upstreamId, specificModelId = '') {
    let target = getCombinedPool().find((u) => u.id === upstreamId);
    if (!target && upstreamId === 'builtin-router') {
      const ordered = selectUpstreamOrder(specificModelId || 'auto');
      target = ordered[0] || null;
    }
    if (!target) {
      return { ok: false, status: 404, error: 'Upstream provider not found.' };
    }
    const testModel = sanitizeStr(specificModelId || target.defaultModel || 'auto', 140) || 'auto';
    const res = await invokeSingleUpstream(target, {
      model: testModel,
      pingSource: 'model-test',
      systemText: 'You are testing connectivity. Reply briefly with "OK".',
      messages: [{ role: 'user', content: 'Say OK.' }],
      maxTokens: 128,
      timeoutMs: 25000,
    });
    if (upstreamId === 'builtin-router' && testModel && testModel !== 'auto') {
      modelHealthMap.set(`builtin-router::${testModel}`, {
        online: Boolean(res.ok),
        latencyMs: res.latencyMs || 1,
        pingSource: 'model-test',
        error: res.ok ? '' : sanitizeStr(res.error || 'Model check failed', 200),
        checkedAt: new Date().toISOString(),
      });
    }
    return res;
  }

  async function refreshModelsForUpstreamId(upstreamId) {
    const target = getCombinedPool().find((u) => u.id === upstreamId);
    if (!target) {
      return { ok: false, status: 404, error: 'Upstream provider not found.' };
    }
    const started = Date.now();
    const fetched = await fetchModelsForUpstream(target);
    const latencyMs = Math.max(1, Date.now() - started);
    const fetchedAt = fetched.fetchedAt || new Date().toISOString();
    const existingHealth = upstreamHealthMap.get(target.id);
    // Preserve a real completion ping ms if refresh succeeded and we already had a recent chat/model-test ping
    const shouldKeepCompletionPing = fetched.ok && existingHealth && existingHealth.online && (existingHealth.pingSource === 'chat' || existingHealth.pingSource === 'model-test') && existingHealth.latencyMs > 0;
    upstreamHealthMap.set(target.id, {
      online: Boolean(fetched.ok),
      latencyMs: shouldKeepCompletionPing ? existingHealth.latencyMs : latencyMs,
      pingSource: shouldKeepCompletionPing ? existingHealth.pingSource : 'api-ping',
      error: fetched.ok ? '' : sanitizeStr(fetched.error || 'Model lookup failed', 200),
      checkedAt: fetchedAt,
      testedModel: shouldKeepCompletionPing ? existingHealth.testedModel : '',
    });
    if (target.source === 'env') {
      envModelsCache.set(target.id, {
        models: fetched.models || [],
        fetchedAt,
        error: fetched.ok ? '' : (fetched.error || ''),
      });
    }
    return {
      ok: fetched.ok,
      status: fetched.ok ? 200 : 502,
      upstreamId: target.id,
      source: target.source,
      latencyMs,
      models: fetched.models || [],
      fetchedAt,
      error: fetched.error || '',
    };
  }

  function hasActiveUpstreams() {
    return getCombinedPool().some((u) => u.enabled !== false);
  }

  return {
    start,
    close,
    getStatus,
    getActiveModelPing,
    getPublicPoolSnapshot,
    buildAllModelsStatusCatalog,
    testUpstreamById,
    refreshModelsForUpstreamId,
    executeCompletion,
    buildModelsCatalog,
    hasActiveUpstreams,
    v1Router,
    publicV1AuthMiddleware,
  };
}
