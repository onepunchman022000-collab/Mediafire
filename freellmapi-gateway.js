import express from 'express';
import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';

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
      { id: 'gemini-helium', name: 'Gemini Helium', ownedBy: 'google', contextWindow: 1000000 },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', ownedBy: 'google', contextWindow: 1000000 },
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
    models: [
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', ownedBy: 'anthropic', contextWindow: 200000 },
      { id: 'claude-3-5-haiku-latest', name: 'Claude 3.5 Haiku', ownedBy: 'anthropic', contextWindow: 200000 },
    ],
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
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
      { id: 'claude-opus-4-1', name: 'Claude Opus 4.1 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
      { id: 'claude-3-7-sonnet-latest', name: 'Claude 3.7 Sonnet', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
      { id: 'claude-3-5-haiku-latest', name: 'Claude 3.5 Haiku', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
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

function extractTextFromMessages(messages) {
  if (!Array.isArray(messages)) return '';
  return messages
    .map((m) => {
      if (!m || typeof m !== 'object') return '';
      const role = m.role === 'assistant' ? 'Assistant' : 'User';
      let content = '';
      if (typeof m.content === 'string') {
        content = m.content;
      } else if (Array.isArray(m.content)) {
        content = m.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
      }
      content = content.trim();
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
      let content = '';
      if (typeof m.content === 'string') content = m.content;
      else if (Array.isArray(m.content)) {
        content = m.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n');
      }
      if (content.trim()) {
        out.push({ role, content: content.trim() });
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
      return {
        ok: true,
        models: dynamic.length > 0 ? dynamic : fallbackModels,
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
    let parsed = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch {}
    if (!res.ok) {
      const msg =
        (parsed && parsed.error && (parsed.error.message || (typeof parsed.error === 'string' ? parsed.error : ''))) ||
        (parsed && parsed.message) ||
        `${meta.label || type} HTTP ${res.status}`;
      return { ok: false, error: sanitizeStr(msg, 220), models: fallbackModels };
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
    return {
      ok: true,
      models: dynamic.length > 0 ? dynamic : fallbackModels,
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

async function callGeminiUpstream(upstream, { model, systemText, messages, maxTokens, temperature, timeoutMs }) {
  const ai = new GoogleGenAI({
    apiKey: upstream.apiKey,
    apiVersion: 'v1beta',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
  const requested =
    model && model !== 'auto' && model !== 'claude-sonnet-4-5' && !model.includes('/')
      ? model
      : upstream.defaultModel || 'gemini-2.5-flash';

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
  for (const m of [requested, upstream.defaultModel, 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-helium']) {
    const clean = String(m || '').trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  }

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
      if (errStatus === 401 || errStatus === 403 || errStatus === 429) {
        return { ok: false, status: errStatus, error: cleanErr };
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
  const targetModel =
    model && model !== 'auto' && (isClaudeCodeFree || model.startsWith('claude-'))
      ? model
      : upstream.defaultModel || 'claude-sonnet-4-5';
  const cleanMessages = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({
      role: m.role,
      content: typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => {
              if (!p || typeof p !== 'object') return '';
              if (typeof p.text === 'string') return p.text;
              if (typeof p.content === 'string') return p.content;
              return '';
            }).join('\n')
          : '',
    }))
    .filter((m) => m.content.trim().length > 0);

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
    let parsed = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch {}
    if (!res.ok) {
      const msg = (parsed && parsed.error && parsed.error.message) || `${upstream.label} HTTP ${res.status}`;
      return { ok: false, status: res.status, error: sanitizeStr(msg, 220) };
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

async function callOpenAiCompatibleUpstream(upstream, { model, systemText, messages, maxTokens, temperature, timeoutMs }) {
  const targetModel =
    model && model !== 'auto' && model !== 'claude-sonnet-4-5'
      ? model
      : upstream.defaultModel || 'auto';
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(targetBaseUrl, {
      method: 'POST',
      headers,
      redirect: 'error',
      body: JSON.stringify({
        model: targetModel,
        messages: normalizeOpenAiMessages(messages, systemText),
        max_tokens: maxTokens || 1800,
        temperature: typeof temperature === 'number' ? temperature : 0.4,
      }),
      signal: controller.signal,
    });
    const raw = await res.text();
    let parsed = null;
    try { parsed = raw ? JSON.parse(raw) : null; } catch {}
    if (!res.ok) {
      const msg =
        (parsed && parsed.error && (parsed.error.message || (typeof parsed.error === 'string' ? parsed.error : ''))) ||
        (parsed && parsed.message) ||
        `${upstream.label} HTTP ${res.status}`;
      return { ok: false, status: res.status, error: sanitizeStr(msg, 220) };
    }
    const content = parsed && Array.isArray(parsed.choices) && parsed.choices[0] && parsed.choices[0].message
      ? parsed.choices[0].message.content
      : '';
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) return { ok: false, status: 502, error: `${upstream.label} returned an empty response.` };
    return { ok: true, text, model: (parsed && parsed.model) || targetModel };
  } catch (err) {
    return { ok: false, status: 502, error: sanitizeStr((err && err.message) || `${upstream.label} request failed.`, 220) };
  } finally {
    clearTimeout(timer);
  }
}

export function createBuiltInFreeLlmApiGateway({
  port = 3001,
  getAdminUpstreams,
  getAcceptedTokens,
}) {
  const cooldownMap = new Map();
  let httpServer = null;
  let listening = false;
  let lastBindError = '';

  const envModelsCache = new Map();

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

  function getPublicPoolSnapshot() {
    const now = Date.now();
    return getCombinedPool().map((u) => {
      const cooldownUntil = cooldownMap.get(u.id) || 0;
      const coolingDown = cooldownUntil > now;
      const modelInfo = getUpstreamModelsWithFallback(u);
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
        coolingDown,
        cooldownRemainingSec: coolingDown ? Math.ceil((cooldownUntil - now) / 1000) : 0,
        keyPreview: maskSecret(u.apiKey),
        modelCount: modelInfo.models.length,
        models: modelInfo.models,
        modelsFetchedAt: modelInfo.modelsFetchedAt,
        modelsError: modelInfo.modelsError,
        updatedAt: u.updatedAt || '',
      };
    });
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
      {
        id: 'claude-sonnet-4-5',
        object: 'model',
        name: 'claude-sonnet-4-5 (Auto Alias)',
        owned_by: 'freellmapi-local',
        context_window: 200000,
      },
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
    const latencyMs = Math.max(0, Date.now() - started);
    if (!res.ok && res.status === 429) {
      cooldownMap.set(upstream.id, Date.now() + 45000);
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
      errors.push(`${upstream.label}: ${result.error}`);
    }

    return {
      ok: false,
      status: 502,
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
            : Array.isArray(m.content)
              ? m.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n')
              : '',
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
  gwApp.use('/v1', (req, res, next) => {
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
    if (httpServer) return Promise.resolve(true);
    return new Promise((resolve) => {
      httpServer = gwApp.listen(port, '127.0.0.1', () => {
        listening = true;
        lastBindError = '';
        console.log(`Built-in FreeLLMAPI Gateway listening on http://127.0.0.1:${port}`);
        resolve(true);
      });
      httpServer.on('error', (err) => {
        listening = false;
        lastBindError = err && err.code ? err.code : 'BIND_ERROR';
        console.warn(`Built-in FreeLLMAPI Gateway failed on 127.0.0.1:${port} (${lastBindError})`);
        resolve(false);
      });
    });
  }

  function close() {
    if (!httpServer) return Promise.resolve();
    return new Promise((resolve) => {
      httpServer.close(() => {
        listening = false;
        httpServer = null;
        resolve();
      });
    });
  }

  function getStatus() {
    const pool = getCombinedPool();
    const enabledCount = pool.filter((u) => u.enabled !== false).length;
    return {
      running: listening,
      port,
      url: `http://localhost:${port}`,
      modelsUrl: `http://localhost:${port}/v1/models`,
      bindError: lastBindError,
      totalUpstreams: pool.length,
      activeUpstreams: enabledCount,
      modelCount: buildModelsCatalog().length,
    };
  }

  async function testUpstreamById(upstreamId) {
    const target = getCombinedPool().find((u) => u.id === upstreamId);
    if (!target) {
      return { ok: false, status: 404, error: 'Upstream provider not found.' };
    }
    return invokeSingleUpstream(target, {
      model: target.defaultModel || 'auto',
      systemText: 'You are testing connectivity. Reply briefly with "OK".',
      messages: [{ role: 'user', content: 'Say OK.' }],
      maxTokens: 128,
      timeoutMs: 25000,
    });
  }

  async function refreshModelsForUpstreamId(upstreamId) {
    const target = getCombinedPool().find((u) => u.id === upstreamId);
    if (!target) {
      return { ok: false, status: 404, error: 'Upstream provider not found.' };
    }
    const fetched = await fetchModelsForUpstream(target);
    if (target.source === 'env') {
      envModelsCache.set(target.id, {
        models: fetched.models || [],
        fetchedAt: fetched.fetchedAt || new Date().toISOString(),
        error: fetched.ok ? '' : (fetched.error || ''),
      });
    }
    return {
      ok: fetched.ok,
      status: fetched.ok ? 200 : 502,
      upstreamId: target.id,
      source: target.source,
      models: fetched.models || [],
      fetchedAt: fetched.fetchedAt || '',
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
    getPublicPoolSnapshot,
    testUpstreamById,
    refreshModelsForUpstreamId,
    executeCompletion,
    buildModelsCatalog,
    hasActiveUpstreams,
    v1Router,
    publicV1AuthMiddleware,
  };
}
