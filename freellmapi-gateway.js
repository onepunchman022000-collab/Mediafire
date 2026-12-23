import express from 'express';
import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';

export const GATEWAY_PROVIDERS = {
  gemini: {
    type: 'gemini',
    label: 'Google Gemini',
    defaultModel: 'gemini-helium',
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    models: [
      { id: 'gemini-helium', name: 'Gemini Helium (Fast & Balanced)', ownedBy: 'google', contextWindow: 1000000 },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', ownedBy: 'google', contextWindow: 1000000 },
      { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', ownedBy: 'google', contextWindow: 1000000 },
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', ownedBy: 'google', contextWindow: 1000000 },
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

export function isValidPublicUpstreamUrl(rawUrl) {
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
  if (!cleanPath) cleanPath = '/v1/chat/completions';
  else if (/\/v1$/i.test(cleanPath)) cleanPath += '/chat/completions';
  else if (!/\/chat\/completions$/i.test(cleanPath)) cleanPath += '/v1/chat/completions';
  parsed.pathname = cleanPath;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

export function normalizeGatewayUpstreamEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawType = String(raw.type || '').trim().toLowerCase();
  const meta = GATEWAY_PROVIDERS[rawType];
  if (!meta) return null;
  const apiKey = String(raw.apiKey || '').trim().slice(0, 512);
  if (!apiKey) return null;
  let customUrl = '';
  if (rawType === 'custom-openai') {
    customUrl = isValidPublicUpstreamUrl(raw.baseUrl || '');
    if (!customUrl) return null;
  }
  const id = sanitizeStr(raw.id || '', 64) || `up_${crypto.randomBytes(6).toString('hex')}`;
  const label = sanitizeStr(raw.label || meta.label, 80) || meta.label;
  const defaultModel = sanitizeStr(raw.defaultModel || meta.defaultModel, 140) || meta.defaultModel;
  return {
    id,
    type: rawType,
    label,
    baseUrl: customUrl || meta.baseUrl || '',
    defaultModel,
    apiKey,
    enabled: raw.enabled !== false,
    priority: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 100,
    source: 'admin',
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

async function callGeminiUpstream(upstream, { model, systemText, messages, timeoutMs }) {
  const ai = new GoogleGenAI({
    apiKey: upstream.apiKey,
    httpOptions: { apiVersion: 'v1beta', headers: { 'User-Agent': 'aistudio-build' } },
  });
  const targetModel =
    model && model !== 'auto' && model !== 'claude-sonnet-4-5' && !model.includes('/')
      ? model
      : upstream.defaultModel || 'gemini-helium';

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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const interaction = await Promise.race([
      ai.interactions.create({
        model: targetModel,
        input: promptInput || 'Hello',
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
    if (!text) {
      return { ok: false, status: 502, error: 'Gemini returned an empty reply.' };
    }
    return { ok: true, text, model: targetModel };
  } catch (err) {
    const status = Number(err && (err.status || err.statusCode)) || 502;
    const msg = sanitizeStr((err && err.message) || 'Gemini upstream request failed.', 220);
    return { ok: false, status, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

async function callAnthropicUpstream(upstream, { model, systemText, messages, maxTokens, temperature, timeoutMs }) {
  const targetModel =
    model && model !== 'auto' && model.startsWith('claude-')
      ? model
      : upstream.defaultModel || 'claude-sonnet-4-5';
  const cleanMessages = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({
      role: m.role,
      content: typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n')
          : '',
    }))
    .filter((m) => m.content.trim().length > 0);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(upstream.baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-api-key': upstream.apiKey,
        'anthropic-version': '2023-06-01',
      },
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
      const msg = (parsed && parsed.error && parsed.error.message) || `Anthropic HTTP ${res.status}`;
      return { ok: false, status: res.status, error: sanitizeStr(msg, 220) };
    }
    const text = parsed && Array.isArray(parsed.content)
      ? parsed.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n').trim()
      : '';
    if (!text) return { ok: false, status: 502, error: 'Anthropic returned an empty response.' };
    return { ok: true, text, model: (parsed && parsed.model) || targetModel };
  } catch (err) {
    return { ok: false, status: 502, error: sanitizeStr((err && err.message) || 'Anthropic request failed.', 220) };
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(upstream.baseUrl, {
      method: 'POST',
      headers,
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
      return {
        id: u.id,
        type: u.type,
        label: u.label,
        source: u.source,
        envVar: u.envVar || '',
        baseUrl: u.type === 'custom-openai' ? u.baseUrl : '',
        defaultModel: u.defaultModel,
        enabled: u.enabled !== false,
        coolingDown,
        cooldownRemainingSec: coolingDown ? Math.ceil((cooldownUntil - now) / 1000) : 0,
        keyPreview: maskSecret(u.apiKey),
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
      if (meta && Array.isArray(meta.models)) {
        for (const m of meta.models) {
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
      const meta = GATEWAY_PROVIDERS[u.type];
      if (meta && Array.isArray(meta.models) && meta.models.some((m) => m.id.toLowerCase() === lower)) return 1;
      if (u.type === 'gemini' && lower.startsWith('gemini')) return 1;
      if (u.type === 'anthropic' && lower.startsWith('claude')) return 1;
      if (u.type === 'openai' && (lower.startsWith('gpt-') || lower.startsWith('o1') || lower.startsWith('o3'))) return 1;
      if (u.type === 'mistral' && lower.includes('mistral')) return 1;
      if (u.type === 'openrouter' && lower.includes('/')) return 1;
      if (u.type === 'groq' && (lower.includes('llama') || lower.includes('mixtral') || lower.includes('qwen'))) return 1;
      return 2;
    };
    return [...candidates].sort((a, b) => score(a) - score(b));
  }

  async function invokeSingleUpstream(upstream, params) {
    const started = Date.now();
    let res;
    if (upstream.type === 'gemini') {
      res = await callGeminiUpstream(upstream, params);
    } else if (upstream.type === 'anthropic') {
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
    for (let i = 0; i < ordered.length; i += 1) {
      const upstream = ordered[i];
      const useModel = i === 0 ? model : 'auto';
      const result = await invokeSingleUpstream(upstream, {
        model: useModel,
        systemText,
        messages,
        maxTokens: maxTokens || 1800,
        temperature,
        timeoutMs: 40000,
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

  function isTokenAuthorized(req) {
    const explicitGatewayToken = String(process.env.FREELLMAPI_GATEWAY_TOKEN || '').trim();
    const accepted = new Set((typeof getAcceptedTokens === 'function' ? getAcceptedTokens() : []).filter(Boolean));
    if (explicitGatewayToken) accepted.add(explicitGatewayToken);
    // If explicit gateway token isn't configured, local loopback requests work seamlessly with or without Bearer token
    if (!explicitGatewayToken && accepted.size === 0) return true;

    const authHeader = String(req.headers.authorization || '').trim();
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const xApiKey = String(req.headers['x-api-key'] || '').trim();
    const presented = bearer || xApiKey;

    if (!explicitGatewayToken && !presented) return true;
    for (const candidate of accepted) {
      const a = Buffer.from(presented, 'utf8');
      const b = Buffer.from(candidate, 'utf8');
      if (a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return true;
      }
    }
    return false;
  }

  const gwApp = express();
  gwApp.use(express.json({ limit: '4mb' }));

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
    if (!isTokenAuthorized(req)) {
      return res.status(401).json({ error: { message: 'Invalid FreeLLMAPI gateway key.' } });
    }
    return next();
  });

  gwApp.get('/v1/models', (_req, res) => {
    const models = buildModelsCatalog();
    return res.json({ object: 'list', data: models });
  });

  gwApp.post('/v1/chat/completions', async (req, res) => {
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
    return res.json({
      id: `chatcmpl_${crypto.randomBytes(8).toString('hex')}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: result.model || requestedModel,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: result.text },
          finish_reason: 'stop',
        },
      ],
    });
  });

  gwApp.post('/v1/messages', async (req, res) => {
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
      return res.status(result.status || 502).json({ error: { message: result.error } });
    }
    return res.json({
      id: `msg_${crypto.randomBytes(8).toString('hex')}`,
      type: 'message',
      role: 'assistant',
      model: result.model || requestedModel,
      content: [{ type: 'text', text: result.text }],
      stop_reason: 'end_turn',
    });
  });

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

  return {
    start,
    close,
    getStatus,
    getPublicPoolSnapshot,
    testUpstreamById,
  };
}
