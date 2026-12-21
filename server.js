import 'dotenv/config';
import express from 'express';
import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dns from 'dns';
import net from 'net';
import { Transform } from 'stream';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const SITE_NAME = (process.env.SITE_NAME || 'DarkRed MediaFire').trim();
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DEVICE_COOKIE = 'mf_device_id';
const DEVICE_COOKIE_MAX_AGE = 10 * 365 * 24 * 60 * 60;
const ADMIN_SESSION_COOKIE = 'mf_admin_session';
const ADMIN_COOKIE_MAX_AGE = 10 * 365 * 24 * 60 * 60;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 10;
const MAX_PUBLIC_SSE_CLIENTS = 200;
const MAX_ADMIN_SSE_CLIENTS = 25;
const SSE_HEARTBEAT_MS = 25000;
const MAX_COVER_BYTES = 8 * 1024 * 1024;
const MAX_COVER_STREAM_BYTES = MAX_COVER_BYTES + 64 * 1024;
const MAX_UPSTREAM_JSON_BYTES = 512 * 1024;
const CLOUD_STATE_COLLECTION = 'vault_store_state';
const CLOUD_STATE_KEY = 'primary_vault_state';
const CLOUD_AUTH_COLLECTION = 'vault_store_auth';
const CLOUD_AUTH_KEY = 'admin_auth_state';
const TERABOX_CHUNK_SIZE = 4 * 1024 * 1024;
const TERABOX_APP_ID = '250528';
const TERABOX_DEFAULT_DOMAIN = 'www.terabox.com';
const TERABOX_DEFAULT_FOLDER = '/DarkRedVault';
const TERABOX_MANIFEST_NAME = '.darkred_vault_manifest.json';
const TERABOX_DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let APP_URL = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
let DARKRED_HOSTED_URL = (process.env.DARKRED_HOSTED_URL || '').trim().replace(/\/+$/, '');
let DARKRED_DB_URL = (process.env.DARKRED_DB_URL || '').trim();

const TERABOX_CLIENT_ID = (process.env.TERABOX_CLIENT_ID || '').trim();
const TERABOX_CLIENT_SECRET = (process.env.TERABOX_CLIENT_SECRET || '').trim();
const TERABOX_PRIVATE_SECRET = (process.env.TERABOX_PRIVATE_SECRET || '').trim();

const GOOGLE_DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.file'];
const GOOGLE_DRIVE_CHUNK_SIZE = 8 * 1024 * 1024;
const GOOGLE_DRIVE_DEFAULT_FOLDER = 'DarkRedVault';
const GOOGLE_DRIVE_MANIFEST_NAME = '.darkred_vault_manifest.json';
const ALLOWED_GOOGLE_DRIVE_HOSTS = new Set([
  'www.googleapis.com',
  'googleapis.com',
  'content.googleapis.com',
  'drive.google.com',
  'drive.usercontent.google.com',
]);

function loadFirebaseWebConfig() {
  try {
    const cfgPath = path.join(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.apiKey) {
        return {
          apiKey: String(parsed.apiKey || ''),
          authDomain: String(parsed.authDomain || ''),
          projectId: String(parsed.projectId || ''),
          storageBucket: String(parsed.storageBucket || ''),
          messagingSenderId: String(parsed.messagingSenderId || ''),
          appId: String(parsed.appId || ''),
        };
      }
    }
  } catch {
    // Ignore unreadable firebase config
  }
  return null;
}

const FIREBASE_WEB_CONFIG = loadFirebaseWebConfig();

const ALLOWED_TERABOX_WEB_DOMAINS = new Set([
  'www.terabox.com',
  'terabox.com',
  '1024terabox.com',
  'www.1024terabox.com',
  'teraboxapp.com',
  'www.teraboxapp.com',
  'dm.terabox.com',
  'dubox.com',
  'www.dubox.com',
]);

const ALLOWED_TERABOX_HOST_SUFFIXES = [
  '.terabox.com',
  '.1024terabox.com',
  '.teraboxapp.com',
  '.teraboxcdn.com',
  '.baidupcs.com',
  '.dubox.com',
];

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

const ALLOWED_CATEGORIES = new Set(['mod', 'xapk', 'apk', 'zip', 'lua']);
const ALLOWED_COVER_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function deriveDeviceSalt() {
  const fromEnv = String(process.env.DEVICE_SALT || '').trim();
  if (fromEnv) return fromEnv;
  if (DARKRED_DB_URL) {
    return crypto.createHash('sha256').update(`vault-device-salt:${DARKRED_DB_URL}`).digest('hex');
  }
  return crypto.createHash('sha256').update(`vault-device-salt:${SESSION_SECRET}`).digest('hex');
}

let DEVICE_SALT = deriveDeviceSalt();

const loginAttempts = new Map();

function buildTokenIndex(list) {
  const index = new Map();
  if (!Array.isArray(list)) return index;
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (typeof entry === 'string' && entry) {
      if (!index.has(entry)) index.set(entry, i);
    } else if (entry && typeof entry === 'object' && Array.isArray(entry.tokens)) {
      for (const t of entry.tokens) {
        if (typeof t === 'string' && t && !index.has(t)) {
          index.set(t, i);
        }
      }
    }
  }
  return index;
}

const analyticsState = {
  visits: [],
  loves: {},
  downloads: {},
  remoteMeta: {},
  hiddenRemoteIds: [],
  teraboxReleases: {},
  googleDriveReleases: {},
};

let claimedAdminState = null;
let adminSessionsState = [];
let teraboxConfigState = null;
let googleDriveConfigState = null;
let activeStorageProvider = 'DARKRED_DB_URL';

const teraboxUploadSessions = new Map();
const googleDriveUploadSessions = new Map();
const oauthPendingStates = globalThis.__tbOauthStates ?? (globalThis.__tbOauthStates = new Map());

let visitIndex = buildTokenIndex(analyticsState.visits);
const loveIndexes = new Map();
const downloadIndexes = new Map();
const knownVisibleModIds = new Set();

function rebuildAnalyticsIndexes() {
  visitIndex = buildTokenIndex(analyticsState.visits);
  loveIndexes.clear();
  downloadIndexes.clear();
  for (const [modId, list] of Object.entries(analyticsState.loves)) {
    if (Array.isArray(list)) loveIndexes.set(modId, buildTokenIndex(list));
  }
  for (const [modId, list] of Object.entries(analyticsState.downloads)) {
    if (Array.isArray(list)) downloadIndexes.set(modId, buildTokenIndex(list));
  }
}

function getOrBuildModIndex(indexMap, modId, list) {
  let idx = indexMap.get(modId);
  if (!idx) {
    idx = buildTokenIndex(list);
    indexMap.set(modId, idx);
  }
  return idx;
}

async function darkRedDbPost(endpoint, payload, timeoutMs = 10000) {
  if (!DARKRED_HOSTED_URL || !DARKRED_DB_URL) {
    throw new Error('DarkRed Cloud (DARKRED_DB_URL) is not configured.');
  }
  const safeBase = await validateExternalUrl(DARKRED_HOSTED_URL);
  const res = await fetch(safeBase + endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-DarkRed-DB-URL': DARKRED_DB_URL,
      'X-Site-Name': SITE_NAME,
    },
    body: JSON.stringify({
      dbUrl: DARKRED_DB_URL,
      siteName: SITE_NAME,
      siteOrigin: 'render-mediafire',
      ...payload,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) {
    throw new Error(json.error || `DarkRed Cloud DB error (HTTP ${res.status})`);
  }
  return json;
}

async function upsertCloudDoc(collection, filter, doc) {
  const upd = await darkRedDbPost('/api/hosted/updateOne', {
    collection,
    filter,
    update: { $set: doc },
  });
  const matched = Number(upd.matchedCount ?? upd.modifiedCount ?? 0);
  if (matched > 0) return upd;
  return darkRedDbPost('/api/hosted/insertOne', {
    collection,
    document: { ...filter, ...doc },
  });
}

let cloudStateHydrated = false;
let cloudHydratePromise = null;

async function hydrateCloudState(force = false) {
  if (!DARKRED_HOSTED_URL || !DARKRED_DB_URL) return false;
  if (cloudStateHydrated && !force) return true;
  if (cloudHydratePromise && !force) return cloudHydratePromise;

  cloudHydratePromise = (async () => {
    try {
      const [stateRes, authRes] = await Promise.all([
        darkRedDbPost('/api/hosted/find', {
          collection: CLOUD_STATE_COLLECTION,
          filter: { stateKey: CLOUD_STATE_KEY },
          limit: 1,
        }),
        darkRedDbPost('/api/hosted/find', {
          collection: CLOUD_AUTH_COLLECTION,
          filter: { stateKey: CLOUD_AUTH_KEY },
          limit: 1,
        }),
      ]);

      const stateDoc = Array.isArray(stateRes.documents) ? stateRes.documents[0] : null;
      if (stateDoc && typeof stateDoc === 'object') {
        analyticsState.visits = Array.isArray(stateDoc.visits) ? stateDoc.visits : [];
        analyticsState.loves = stateDoc.loves && typeof stateDoc.loves === 'object' ? stateDoc.loves : {};
        analyticsState.downloads = stateDoc.downloads && typeof stateDoc.downloads === 'object' ? stateDoc.downloads : {};
        analyticsState.remoteMeta = stateDoc.remoteMeta && typeof stateDoc.remoteMeta === 'object' ? stateDoc.remoteMeta : {};
        analyticsState.hiddenRemoteIds = Array.isArray(stateDoc.hiddenRemoteIds) ? stateDoc.hiddenRemoteIds : [];
        analyticsState.teraboxReleases =
          stateDoc.teraboxReleases && typeof stateDoc.teraboxReleases === 'object' && !Array.isArray(stateDoc.teraboxReleases)
            ? stateDoc.teraboxReleases
            : {};
        analyticsState.googleDriveReleases =
          stateDoc.googleDriveReleases &&
          typeof stateDoc.googleDriveReleases === 'object' &&
          !Array.isArray(stateDoc.googleDriveReleases)
            ? stateDoc.googleDriveReleases
            : {};
        rebuildAnalyticsIndexes();
      }

      const authDoc = Array.isArray(authRes.documents) ? authRes.documents[0] : null;
      if (authDoc && typeof authDoc === 'object') {
        if (
          authDoc.claimedAdmin &&
          typeof authDoc.claimedAdmin.email === 'string' &&
          typeof authDoc.claimedAdmin.passwordHash === 'string' &&
          typeof authDoc.claimedAdmin.salt === 'string'
        ) {
          claimedAdminState = authDoc.claimedAdmin;
        }
        if (Array.isArray(authDoc.sessions)) {
          const cloudSessions = authDoc.sessions.filter(
            (s) => s && typeof s.tokenHash === 'string' && typeof s.email === 'string'
          );
          const mergedByHash = new Map();
          for (const s of cloudSessions) mergedByHash.set(s.tokenHash, s);
          for (const s of adminSessionsState) mergedByHash.set(s.tokenHash, s);
          adminSessionsState = Array.from(mergedByHash.values()).slice(-50);
        }
        if (authDoc.teraboxConfig && typeof authDoc.teraboxConfig === 'object') {
          teraboxConfigState = authDoc.teraboxConfig;
        }
        if (authDoc.googleDriveConfig && typeof authDoc.googleDriveConfig === 'object') {
          googleDriveConfigState = authDoc.googleDriveConfig;
        }
        if (
          authDoc.activeStorageProvider === 'GOOGLE_DRIVE' ||
          authDoc.activeStorageProvider === 'TERABOX_CLOUD' ||
          authDoc.activeStorageProvider === 'DARKRED_DB_URL'
        ) {
          activeStorageProvider = authDoc.activeStorageProvider;
        }
      }

      cloudStateHydrated = true;
      return true;
    } catch {
      return false;
    } finally {
      cloudHydratePromise = null;
    }
  })();

  return cloudHydratePromise;
}

let cloudStateSyncQueue = Promise.resolve();
let cloudAuthSyncQueue = Promise.resolve();
let analyticsFlushTimer = null;

function buildCloudStateSnapshot() {
  return {
    stateKey: CLOUD_STATE_KEY,
    visits: analyticsState.visits,
    loves: analyticsState.loves,
    downloads: analyticsState.downloads,
    remoteMeta: analyticsState.remoteMeta,
    hiddenRemoteIds: analyticsState.hiddenRemoteIds,
    teraboxReleases: analyticsState.teraboxReleases,
    googleDriveReleases: analyticsState.googleDriveReleases,
    updatedAt: new Date().toISOString(),
  };
}

function persistCloudStateNow() {
  if (!DARKRED_HOSTED_URL || !DARKRED_DB_URL) {
    if (teraboxConfigState) {
      scheduleTeraBoxManifestSync();
    }
    return Promise.resolve(false);
  }
  if (analyticsFlushTimer) {
    clearTimeout(analyticsFlushTimer);
    analyticsFlushTimer = null;
  }
  const snapshot = buildCloudStateSnapshot();
  const job = cloudStateSyncQueue
    .catch(() => {})
    .then(async () => {
      await upsertCloudDoc(CLOUD_STATE_COLLECTION, { stateKey: CLOUD_STATE_KEY }, snapshot);
      cloudStateHydrated = true;
      return true;
    });
  cloudStateSyncQueue = job.catch(() => false);
  return job;
}

function scheduleAnalyticsSave() {
  if (!DARKRED_HOSTED_URL || !DARKRED_DB_URL) {
    if (teraboxConfigState) scheduleTeraBoxManifestSync();
    return;
  }
  if (analyticsFlushTimer) return;
  analyticsFlushTimer = setTimeout(() => {
    analyticsFlushTimer = null;
    void persistCloudStateNow().catch(() => {});
  }, 250);
  if (typeof analyticsFlushTimer.unref === 'function') {
    analyticsFlushTimer.unref();
  }
}

function persistCloudAuthNow() {
  if (!DARKRED_HOSTED_URL || !DARKRED_DB_URL) return Promise.resolve(false);
  const snapshot = {
    stateKey: CLOUD_AUTH_KEY,
    claimedAdmin: claimedAdminState,
    sessions: adminSessionsState.slice(-50),
    teraboxConfig: teraboxConfigState,
    googleDriveConfig: googleDriveConfigState,
    activeStorageProvider,
    updatedAt: new Date().toISOString(),
  };
  const job = cloudAuthSyncQueue
    .catch(() => {})
    .then(async () => {
      await upsertCloudDoc(CLOUD_AUTH_COLLECTION, { stateKey: CLOUD_AUTH_KEY }, snapshot);
      return true;
    });
  cloudAuthSyncQueue = job.catch(() => false);
  return job;
}

function loadAnalytics() {
  return analyticsState;
}

function saveAnalytics(_analytics) {
  scheduleAnalyticsSave();
}

const publicSseClients = new Set();
const adminSseClients = new Set();

function sendSseEvent(res, eventName, data) {
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function broadcastToSet(clientSet, eventName, data) {
  for (const res of clientSet) {
    if (!sendSseEvent(res, eventName, data)) {
      clientSet.delete(res);
    }
  }
}

function computeKnownTotals() {
  const hidden = new Set(analyticsState.hiddenRemoteIds);
  const activeIds = new Set([...knownVisibleModIds]);
  let totalLoves = 0;
  let totalDownloads = 0;
  for (const id of activeIds) {
    if (hidden.has(id)) continue;
    const loves = analyticsState.loves[id];
    const dls = analyticsState.downloads[id];
    if (Array.isArray(loves)) totalLoves += loves.length;
    if (Array.isArray(dls)) totalDownloads += dls.length;
  }
  return {
    totalVisits: analyticsState.visits.length,
    totalMods: [...activeIds].filter((id) => !hidden.has(id)).length,
    totalLoves,
    totalDownloads,
  };
}

function broadcastCountsUpdate(modId) {
  const loveList = Array.isArray(analyticsState.loves[modId]) ? analyticsState.loves[modId] : [];
  const dlList = Array.isArray(analyticsState.downloads[modId]) ? analyticsState.downloads[modId] : [];
  const totals = computeKnownTotals();
  broadcastToSet(publicSseClients, 'counts', {
    modId,
    loveCount: loveList.length,
    downloadCount: dlList.length,
    totalLoves: totals.totalLoves,
    totalDownloads: totals.totalDownloads,
  });
  broadcastToSet(adminSseClients, 'counts', {
    modId,
    loveCount: loveList.length,
    downloadCount: dlList.length,
    totalVisits: totals.totalVisits,
    totalMods: totals.totalMods,
    totalLoves: totals.totalLoves,
    totalDownloads: totals.totalDownloads,
  });
}

function broadcastVisitUpdate() {
  broadcastToSet(adminSseClients, 'visit', {
    totalVisits: analyticsState.visits.length,
  });
}

function broadcastCatalogUpdate(action, modId) {
  const payload = { action, modId: modId || '' };
  broadcastToSet(publicSseClients, 'catalog', payload);
  broadcastToSet(adminSseClients, 'catalog', payload);
}

function attachSseStream(req, res, clientSet, maxClients) {
  if (clientSet.size >= maxClients) {
    return res.status(503).json({ ok: false, error: 'Too many active live streams.' });
  }
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  res.write(': connected\n\n');

  clientSet.add(res);
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
      clientSet.delete(res);
    }
  }, SSE_HEARTBEAT_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  const cleanup = () => {
    clearInterval(heartbeat);
    clientSet.delete(res);
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
  return undefined;
}

function loadClaimedAdmin() {
  return claimedAdminState;
}

function getEnvAdminCredentials() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = (process.env.ADMIN_PASSWORD || '').trim();
  if (email && password) {
    return { email, password };
  }
  return null;
}

function getAuthModeInfo() {
  const envCreds = getEnvAdminCredentials();
  if (envCreds) {
    return { configured: true, mode: 'env', emailConfigured: envCreds.email };
  }
  const claimed = loadClaimedAdmin();
  if (claimed) {
    return { configured: true, mode: 'claimed', emailConfigured: claimed.email };
  }
  return { configured: false, mode: 'setup_required', emailConfigured: null };
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function timingSafeTextEqual(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function hashPasswordScrypt(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPasswordScrypt(password, salt, expectedHashHex) {
  const actual = Buffer.from(hashPasswordScrypt(password, salt), 'hex');
  const expected = Buffer.from(expectedHashHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function detectCategory(fileName, requestedCategory) {
  const reqCat = String(requestedCategory || '').trim().toLowerCase();
  if (ALLOWED_CATEGORIES.has(reqCat)) return reqCat;
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (ext === '.xapk') return 'xapk';
  if (ext === '.apk' || ext === '.apks') return 'apk';
  if (ext === '.zip' || ext === '.rar' || ext === '.7z' || ext === '.tar' || ext === '.gz') return 'zip';
  if (ext === '.lua' || ext === '.luac') return 'lua';
  return 'mod';
}

function categoryDisplayLabel(cat) {
  if (cat === 'xapk') return 'XAPK';
  if (cat === 'apk') return 'APK';
  if (cat === 'zip') return 'ZIP';
  if (cat === 'lua') return 'LUA';
  return 'MOD';
}

function cleanDisplayTitle(rawTitle, fallbackFileName) {
  const t = String(rawTitle || '').trim().slice(0, 120);
  if (t) return t;
  const base = path.basename(String(fallbackFileName || 'Untitled Mod'));
  return base.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || base;
}

function cleanVersion(rawVersion) {
  const v = String(rawVersion || '').trim().slice(0, 32);
  return v || '1.0';
}

function cleanDescription(rawDesc) {
  return String(rawDesc || '').trim().slice(0, 240);
}

function cleanOwner(rawOwner) {
  return String(rawOwner || '').trim().slice(0, 60);
}

function cleanFileLabel(rawLabel) {
  return String(rawLabel || '').trim().slice(0, 60);
}

function cleanYouTubeUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return { valid: true, url: '' };
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { valid: false, url: '' };
    }
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_YOUTUBE_HOSTS.has(host)) {
      return { valid: false, url: '' };
    }
    parsed.protocol = 'https:';
    return { valid: true, url: parsed.toString() };
  } catch {
    return { valid: false, url: '' };
  }
}

function sanitizeDimension(val) {
  const n = Math.round(Number(val));
  return Number.isFinite(n) && n >= 1 && n <= 20000 ? n : 0;
}

function sanitizeCloudPhotoUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (/^\/api\/terabox\/cover\/[a-zA-Z0-9_-]{1,64}$/.test(s)) {
    return s;
  }
  if (/^\/api\/google-drive\/cover\/[a-zA-Z0-9_-]{1,128}$/.test(s)) {
    return s;
  }
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function getCoverInfo(photoUrl, storedWidth, storedHeight) {
  const safeUrl = sanitizeCloudPhotoUrl(photoUrl);
  if (!safeUrl) {
    return { url: '', width: 0, height: 0 };
  }
  return {
    url: safeUrl,
    width: sanitizeDimension(storedWidth),
    height: sanitizeDimension(storedHeight),
  };
}

function isCoverStorageObject(obj) {
  if (!obj || typeof obj !== 'object') return false;
  const key = String(obj.key || obj.remoteS3Key || obj.publicUrl || '').toLowerCase();
  return key.includes('mediafire-covers/');
}

function isPrivateIpAddress(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateIpAddress(lower.slice(7));
    }
    return false;
  }
  return true;
}

async function validateExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Invalid URL format.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// URLs are allowed.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Internal or local hosts are not allowed.');
  }
  if (net.isIP(host)) {
    if (isPrivateIpAddress(host)) {
      throw new Error('Private IP addresses are not allowed.');
    }
    return parsed.toString().replace(/\/+$/, '');
  }
  try {
    const records = await dns.promises.lookup(host, { all: true });
    if (!records.length || records.some((r) => isPrivateIpAddress(r.address))) {
      throw new Error('Target host resolves to a restricted address.');
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('restricted')) throw err;
    throw new Error('Could not resolve remote host.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function isAllowedTeraBoxHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return false;
  if (ALLOWED_TERABOX_WEB_DOMAINS.has(host)) return true;
  return ALLOWED_TERABOX_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

async function validateTeraBoxUrl(rawUrl) {
  const safeStr = await validateExternalUrl(rawUrl);
  const parsed = new URL(safeStr);
  if (!isAllowedTeraBoxHost(parsed.hostname)) {
    throw new Error('Blocked non-TeraBox remote host.');
  }
  return safeStr;
}

function normalizeTeraBoxDomain(rawDomain) {
  const raw = String(rawDomain || '').trim();
  if (!raw) return TERABOX_DEFAULT_DOMAIN;
  let host = raw.toLowerCase();
  if (host.includes('://')) {
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      throw new Error('Invalid TeraBox domain.');
    }
  } else {
    host = host.split('/')[0].split(':')[0].trim().toLowerCase();
  }
  if (!ALLOWED_TERABOX_WEB_DOMAINS.has(host)) {
    throw new Error('Choose an official TeraBox domain (terabox.com, 1024terabox.com, teraboxapp.com).');
  }
  return host;
}

function normalizeTeraBoxFolder(rawFolder) {
  let s = String(rawFolder || TERABOX_DEFAULT_FOLDER).trim().replace(/\\/g, '/');
  if (!s) s = TERABOX_DEFAULT_FOLDER;
  if (!s.startsWith('/')) s = '/' + s;
  const parts = s.split('/').filter((seg) => seg && seg !== '.' && seg !== '..');
  if (parts.length === 0) return TERABOX_DEFAULT_FOLDER;
  return '/' + parts.map((seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, '_')).join('/').slice(0, 180);
}

function normalizeTeraBoxCookie(rawCookie) {
  const clean = String(rawCookie || '').replace(/[\r\n]/g, '').trim();
  if (!clean) throw new Error('Enter your TeraBox ndus cookie or cookie header.');
  if (!clean.includes('=')) {
    const val = clean.replace(/^["']|["']$/g, '').trim();
    if (val.length < 8) throw new Error('Invalid TeraBox ndus cookie value.');
    return `ndus=${val}`;
  }
  const hasNdus = /(?:^|;\s*)ndus=([^;\s]+)/i.test(clean);
  if (!hasNdus) {
    throw new Error('TeraBox cookie string must include the ndus=... token.');
  }
  return clean;
}

function sanitizeTeraBoxFileName(rawName) {
  const base = path.basename(String(rawName || 'file.bin').trim() || 'file.bin');
  const cleaned = base.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  return (cleaned || 'file.bin').slice(0, 180);
}

function getEffectiveTeraBoxConfig() {
  if (teraboxConfigState && (teraboxConfigState.cookie || teraboxConfigState.accessToken)) {
    return teraboxConfigState;
  }
  const envCookie = String(process.env.TERABOX_COOKIE || '').replace(/[\r\n]/g, '').trim();
  const envToken = String(process.env.TERABOX_ACCESS_TOKEN || '').replace(/[\r\n]/g, '').trim();
  if (!envCookie && !envToken) return null;
  let domain = TERABOX_DEFAULT_DOMAIN;
  try {
    domain = normalizeTeraBoxDomain(process.env.TERABOX_DOMAIN || TERABOX_DEFAULT_DOMAIN);
  } catch {
    domain = TERABOX_DEFAULT_DOMAIN;
  }
  const folder = normalizeTeraBoxFolder(process.env.TERABOX_FOLDER || TERABOX_DEFAULT_FOLDER);
  if (envToken) {
    return {
      mode: 'oauth',
      domain,
      folder,
      accessToken: envToken,
      apiDomain: `https://${domain}`,
      uploadDomain: 'https://c-jp.terabox.com',
      fromEnv: true,
    };
  }
  try {
    return {
      mode: 'cookie',
      domain,
      folder,
      cookie: normalizeTeraBoxCookie(envCookie),
      apiDomain: `https://${domain}`,
      uploadDomain: 'https://c-jp.terabox.com',
      fromEnv: true,
    };
  } catch {
    return null;
  }
}

function getEffectiveStorageProvider() {
  const gd = googleDriveConfigState && googleDriveConfigState.folderId ? googleDriveConfigState : null;
  const tb = getEffectiveTeraBoxConfig();
  const hasDb = Boolean(DARKRED_HOSTED_URL && DARKRED_DB_URL);
  if (activeStorageProvider === 'GOOGLE_DRIVE' && gd) return 'GOOGLE_DRIVE';
  if (activeStorageProvider === 'TERABOX_CLOUD' && tb) return 'TERABOX_CLOUD';
  if (activeStorageProvider === 'DARKRED_DB_URL' && hasDb) return 'DARKRED_DB_URL';
  if (gd && !hasDb && !tb) return 'GOOGLE_DRIVE';
  if (tb && !hasDb) return 'TERABOX_CLOUD';
  if (gd && !hasDb) return 'GOOGLE_DRIVE';
  return 'DARKRED_DB_URL';
}

function extractTeraBoxTokensFromHtml(html) {
  const text = String(html || '');
  let jsToken = '';
  let bdstoken = '';
  const jsPatterns = [
    /window\.jsToken\s*=\s*['"]([A-Za-z0-9_-]{16,128})['"]/i,
    /["']jsToken["']\s*:\s*["']([A-Za-z0-9_-]{16,128})["']/i,
    /decodeURIComponent\(['"]fn%28%22([A-Fa-f0-9]{32,128})%22%29['"]\)/i,
    /fn%28%22([A-Fa-f0-9]{32,128})%22%29/i,
  ];
  for (const re of jsPatterns) {
    const m = text.match(re);
    if (m && m[1]) {
      jsToken = m[1];
      break;
    }
  }
  const bdsPatterns = [
    /["']bdstoken["']\s*:\s*["']([A-Za-z0-9_-]{8,128})["']/i,
    /bdstoken\s*=\s*['"]([A-Za-z0-9_-]{8,128})['"]/i,
  ];
  for (const re of bdsPatterns) {
    const m = text.match(re);
    if (m && m[1] && m[1] !== 'null') {
      bdstoken = m[1];
      break;
    }
  }
  return { jsToken, bdstoken };
}

function teraBoxRequestHeaders(cfg, extra = {}) {
  const domain = cfg?.domain || TERABOX_DEFAULT_DOMAIN;
  const headers = {
    'User-Agent': TERABOX_DESKTOP_UA,
    Accept: 'application/json, text/plain, */*',
    Referer: `https://${domain}/main`,
    Origin: `https://${domain}`,
    ...extra,
  };
  if (cfg?.mode !== 'oauth' && cfg?.cookie) {
    headers.Cookie = cfg.cookie;
  }
  return headers;
}

async function teraBoxFetchJson(urlStr, cfg, options = {}) {
  const safeUrl = await validateTeraBoxUrl(urlStr);
  const res = await fetch(safeUrl, {
    ...options,
    headers: teraBoxRequestHeaders(cfg, options.headers || {}),
    signal: options.signal || AbortSignal.timeout(options.timeoutMs || 15000),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text || '{}');
  } catch {
    json = {};
  }
  return { status: res.status, ok: res.ok, json, rawText: text };
}

async function ensureTeraBoxFolderExists(cfg, folderPath) {
  const cleanFolder = normalizeTeraBoxFolder(folderPath || cfg.folder);
  const baseApi = cfg.apiDomain || `https://${cfg.domain || TERABOX_DEFAULT_DOMAIN}`;
  const body = new URLSearchParams({
    path: cleanFolder,
    isdir: '1',
    rtype: '1',
  });
  if (cfg.mode === 'oauth') {
    const url = `${baseApi}/openapi/api/create?access_tokens=${encodeURIComponent(cfg.accessToken)}`;
    await teraBoxFetchJson(url, cfg, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    }).catch(() => {});
  } else {
    const qp = new URLSearchParams({
      isdir: '1',
      rtype: '1',
      app_id: TERABOX_APP_ID,
      web: '1',
      channel: 'chunlei',
      clienttype: '0',
    });
    if (cfg.jsToken) qp.set('jsToken', cfg.jsToken);
    if (cfg.bdstoken) qp.set('bdstoken', cfg.bdstoken);
    await teraBoxFetchJson(`${baseApi}/api/create?${qp.toString()}`, cfg, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    }).catch(() => {});
  }
}

async function locateTeraBoxUploadHost(cfg) {
  const domain = cfg.domain || TERABOX_DEFAULT_DOMAIN;
  const fallback = 'https://c-jp.terabox.com';
  try {
    const url =
      cfg.mode === 'oauth'
        ? `https://${domain}/rest/2.0/pcs/file?method=locateupload&app_id=${TERABOX_APP_ID}&access_tokens=${encodeURIComponent(cfg.accessToken)}`
        : `https://${domain}/rest/2.0/pcs/file?method=locateupload&app_id=${TERABOX_APP_ID}&web=1`;
    const { json } = await teraBoxFetchJson(url, cfg, { timeoutMs: 8000 });
    const candidates = [];
    if (typeof json.host === 'string' && json.host) candidates.push(json.host);
    if (Array.isArray(json.servers)) {
      for (const s of json.servers) {
        if (s && typeof s.server === 'string') candidates.push(s.server);
        else if (typeof s === 'string') candidates.push(s);
      }
    }
    for (const raw of candidates) {
      const candidateUrl = raw.startsWith('http') ? raw : `https://${raw}`;
      try {
        return await validateTeraBoxUrl(candidateUrl);
      } catch {
        // Try next candidate
      }
    }
  } catch {
    // Fallback to default official upload cluster
  }
  return fallback;
}

async function verifyTeraBoxCookieConnection({ domain, folder, cookie }) {
  const safeDomain = normalizeTeraBoxDomain(domain);
  const safeFolder = normalizeTeraBoxFolder(folder);
  const safeCookie = normalizeTeraBoxCookie(cookie);
  const cfg = {
    mode: 'cookie',
    domain: safeDomain,
    folder: safeFolder,
    cookie: safeCookie,
    apiDomain: `https://${safeDomain}`,
    uploadDomain: 'https://c-jp.terabox.com',
  };

  // 1. Fetch /main for jsToken and bdstoken (optional if endpoint doesn't require)
  try {
    const mainUrl = await validateTeraBoxUrl(`https://${safeDomain}/main`);
    const mainRes = await fetch(mainUrl, {
      headers: teraBoxRequestHeaders(cfg, { Accept: 'text/html,application/xhtml+xml' }),
      signal: AbortSignal.timeout(12000),
    });
    const html = await mainRes.text();
    const tokens = extractTeraBoxTokensFromHtml(html);
    cfg.jsToken = tokens.jsToken;
    cfg.bdstoken = tokens.bdstoken;
  } catch {
    // Continue to quota check
  }

  // 2. Verify authenticated session & storage quota
  const quotaRes = await teraBoxFetchJson(
    `https://${safeDomain}/api/quota?checkfree=1&app_id=${TERABOX_APP_ID}&web=1`,
    cfg,
    { timeoutMs: 12000 }
  );
  if (!quotaRes.ok || Number(quotaRes.json.errno) !== 0) {
    throw new Error(
      'TeraBox session cookie is invalid or expired. Sign in to TeraBox and copy a fresh ndus cookie.'
    );
  }

  const total = Number(quotaRes.json.total) || 0;
  const used = Number(quotaRes.json.used) || 0;
  const free = Number(quotaRes.json.free) || Math.max(0, total - used);
  cfg.quota = { total, used, free };

  // 3. Optional account metadata
  try {
    const infoRes = await teraBoxFetchJson(
      `https://${safeDomain}/api/home/info?app_id=${TERABOX_APP_ID}&web=1`,
      cfg,
      { timeoutMs: 8000 }
    );
    const data = infoRes.json?.data || infoRes.json || {};
    cfg.accountLabel =
      String(data.display_name || data.uname || data.terabox_name || '').trim() ||
      (data.uk ? `UID ${data.uk}` : safeDomain);
    cfg.uid = data.uk ? String(data.uk) : '';
  } catch {
    cfg.accountLabel = safeDomain;
  }

  // 4. Discover upload cluster & ensure target vault folder exists
  cfg.uploadDomain = await locateTeraBoxUploadHost(cfg);
  await ensureTeraBoxFolderExists(cfg, safeFolder);
  await ensureTeraBoxFolderExists(cfg, `${safeFolder}/.covers`);
  cfg.connectedAt = new Date().toISOString();
  return cfg;
}

async function verifyTeraBoxOAuthConnection({ accessToken, refreshToken = '', expiresIn = 0, domain, folder }) {
  const cleanToken = String(accessToken || '').replace(/[\r\n]/g, '').trim();
  if (!cleanToken) throw new Error('TeraBox Open Platform access token is required.');
  const safeDomain = normalizeTeraBoxDomain(domain || TERABOX_DEFAULT_DOMAIN);
  const safeFolder = normalizeTeraBoxFolder(folder || TERABOX_DEFAULT_FOLDER);

  let apiDomain = `https://${safeDomain}`;
  let uploadDomain = 'https://c-jp.terabox.com';
  let uid = '';

  try {
    const tokenInfoUrl = `https://${safeDomain}/oauth/tokeninfo?access_tokens=${encodeURIComponent(cleanToken)}`;
    const infoRes = await teraBoxFetchJson(tokenInfoUrl, { mode: 'oauth', domain: safeDomain }, { timeoutMs: 10000 });
    const d = infoRes.json?.data || infoRes.json || {};
    if (d.api_domain) {
      const candidateApi = String(d.api_domain).startsWith('http') ? d.api_domain : `https://${d.api_domain}`;
      apiDomain = await validateTeraBoxUrl(candidateApi);
    }
    if (d.upload_domain) {
      const candidateUp = String(d.upload_domain).startsWith('http') ? d.upload_domain : `https://${d.upload_domain}`;
      uploadDomain = await validateTeraBoxUrl(candidateUp);
    }
    if (d.openid || d.uk) uid = String(d.openid || d.uk);
  } catch {
    // Fallback to selected domain
  }

  const cfg = {
    mode: 'oauth',
    domain: safeDomain,
    folder: safeFolder,
    accessToken: cleanToken,
    refreshToken: String(refreshToken || '').trim(),
    expiresAt: expiresIn ? Date.now() + Number(expiresIn) * 1000 : 0,
    apiDomain,
    uploadDomain,
    uid,
    accountLabel: uid ? `OAuth (${uid.slice(0, 12)})` : 'TeraBox Open Platform',
  };

  const quotaUrl = `${apiDomain}/openapi/api/quota?access_tokens=${encodeURIComponent(cleanToken)}`;
  const quotaRes = await teraBoxFetchJson(quotaUrl, cfg, { timeoutMs: 12000 });
  if (!quotaRes.ok || (quotaRes.json.errno !== undefined && Number(quotaRes.json.errno) !== 0)) {
    throw new Error('TeraBox access token was rejected or expired.');
  }

  const total = Number(quotaRes.json.total) || 0;
  const used = Number(quotaRes.json.used) || 0;
  const free = Number(quotaRes.json.free) || Math.max(0, total - used);
  cfg.quota = { total, used, free };

  await ensureTeraBoxFolderExists(cfg, safeFolder);
  await ensureTeraBoxFolderExists(cfg, `${safeFolder}/.covers`);
  cfg.connectedAt = new Date().toISOString();
  return cfg;
}

async function teraBoxPrecreate(cfg, { remotePath, sizeBytes, blockList }) {
  const baseApi = cfg.apiDomain || `https://${cfg.domain || TERABOX_DEFAULT_DOMAIN}`;
  const form = new URLSearchParams({
    path: remotePath,
    size: String(sizeBytes),
    isdir: '0',
    autoinit: '1',
    block_list: JSON.stringify(blockList),
    rtype: '1',
  });

  if (cfg.mode === 'oauth') {
    const url = `${baseApi}/openapi/api/precreate?access_tokens=${encodeURIComponent(cfg.accessToken)}`;
    return teraBoxFetchJson(url, cfg, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      timeoutMs: 20000,
    });
  }

  const qp = new URLSearchParams({
    app_id: TERABOX_APP_ID,
    web: '1',
    channel: 'chunlei',
    clienttype: '0',
  });
  if (cfg.jsToken) qp.set('jsToken', cfg.jsToken);
  if (cfg.bdstoken) qp.set('bdstoken', cfg.bdstoken);
  return teraBoxFetchJson(`${baseApi}/api/precreate?${qp.toString()}`, cfg, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    timeoutMs: 20000,
  });
}

async function teraBoxCreateFile(cfg, { remotePath, sizeBytes, uploadId = '', blockList }) {
  const baseApi = cfg.apiDomain || `https://${cfg.domain || TERABOX_DEFAULT_DOMAIN}`;
  const form = new URLSearchParams({
    path: remotePath,
    size: String(sizeBytes),
    isdir: '0',
    block_list: JSON.stringify(blockList),
    rtype: '1',
  });
  if (uploadId) form.set('uploadid', uploadId);

  if (cfg.mode === 'oauth') {
    const url = `${baseApi}/openapi/api/create?access_tokens=${encodeURIComponent(cfg.accessToken)}`;
    return teraBoxFetchJson(url, cfg, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      timeoutMs: 20000,
    });
  }

  const qp = new URLSearchParams({
    isdir: '0',
    rtype: '1',
    app_id: TERABOX_APP_ID,
    web: '1',
    channel: 'chunlei',
    clienttype: '0',
  });
  if (cfg.jsToken) qp.set('jsToken', cfg.jsToken);
  if (cfg.bdstoken) qp.set('bdstoken', cfg.bdstoken);
  return teraBoxFetchJson(`${baseApi}/api/create?${qp.toString()}`, cfg, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    timeoutMs: 20000,
  });
}

async function teraBoxListDirectory(cfg, dirPath) {
  const cleanDir = normalizeTeraBoxFolder(dirPath || cfg.folder);
  const baseApi = cfg.apiDomain || `https://${cfg.domain || TERABOX_DEFAULT_DOMAIN}`;
  if (cfg.mode === 'oauth') {
    const qp = new URLSearchParams({
      access_tokens: cfg.accessToken,
      dir: cleanDir,
      order: 'time',
      desc: '1',
      start: '0',
      limit: '200',
    });
    return teraBoxFetchJson(`${baseApi}/openapi/api/list?${qp.toString()}`, cfg, { timeoutMs: 15000 });
  }
  const qp = new URLSearchParams({
    dir: cleanDir,
    order: 'time',
    desc: '1',
    num: '200',
    page: '1',
    web: '1',
    app_id: TERABOX_APP_ID,
    channel: 'chunlei',
    clienttype: '0',
  });
  if (cfg.jsToken) qp.set('jsToken', cfg.jsToken);
  return teraBoxFetchJson(`${baseApi}/api/list?${qp.toString()}`, cfg, { timeoutMs: 15000 });
}

async function resolveTeraBoxDlink(cfg, fsId, remotePath) {
  const baseApi = cfg.apiDomain || `https://${cfg.domain || TERABOX_DEFAULT_DOMAIN}`;
  const numericFsId = Number(fsId);
  const fsidsParam = JSON.stringify([Number.isSafeInteger(numericFsId) && numericFsId > 0 ? numericFsId : String(fsId)]);

  let url;
  if (cfg.mode === 'oauth') {
    const qp = new URLSearchParams({
      access_tokens: cfg.accessToken,
      fsids: fsidsParam,
      dlink: '1',
    });
    if (remotePath) qp.set('target', JSON.stringify([remotePath]));
    url = `${baseApi}/openapi/api/filemetas?${qp.toString()}`;
  } else {
    const qp = new URLSearchParams({
      app_id: TERABOX_APP_ID,
      web: '1',
      channel: 'chunlei',
      clienttype: '0',
      dlink: '1',
      fsids: fsidsParam,
    });
    if (cfg.jsToken) qp.set('jsToken', cfg.jsToken);
    url = `${baseApi}/api/filemetas?${qp.toString()}`;
  }

  const { json } = await teraBoxFetchJson(url, cfg, { timeoutMs: 15000 });
  const list = Array.isArray(json.list) ? json.list : Array.isArray(json.info) ? json.info : [];
  const item = list.find((entry) => entry && (entry.dlink || entry.fs_id)) || list[0];
  let dlink = item && item.dlink ? String(item.dlink).trim() : '';
  if (!dlink) {
    throw new Error(json.errmsg || 'TeraBox did not return a download link for this file.');
  }
  if (cfg.mode === 'oauth' && !dlink.includes('access_tokens=')) {
    dlink += (dlink.includes('?') ? '&' : '?') + 'access_tokens=' + encodeURIComponent(cfg.accessToken);
  }
  return validateTeraBoxUrl(dlink);
}

function buildContentDisposition(fileName, inline = false) {
  const safeName = sanitizeTeraBoxFileName(fileName).replace(/"/g, '_');
  const encoded = encodeURIComponent(sanitizeTeraBoxFileName(fileName));
  const mode = inline ? 'inline' : 'attachment';
  return `${mode}; filename="${safeName}"; filename*=UTF-8''${encoded}`;
}

async function streamTeraBoxDownloadToClient(req, res, dlinkUrl, cfg, downloadFileName, { inlineImage = false } = {}) {
  let currentUrl = await validateTeraBoxUrl(dlinkUrl);
  const clientRange = String(req.headers.range || '').trim();

  for (let hop = 0; hop < 6; hop += 1) {
    const parsed = new URL(currentUrl);
    const transport = parsed.protocol === 'https:' ? https : http;
    const reqHeaders = teraBoxRequestHeaders(cfg, {
      Accept: inlineImage ? 'image/*,*/*;q=0.8' : '*/*',
    });
    if (clientRange) reqHeaders.Range = clientRange;

    const outcome = await new Promise((resolve, reject) => {
      let finished = false;
      const upReq = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method: 'GET',
          headers: reqHeaders,
        },
        (upRes) => {
          const code = upRes.statusCode || 502;
          const loc = upRes.headers.location;
          if ([301, 302, 303, 307, 308].includes(code) && loc) {
            upRes.resume();
            let nextCandidate = loc;
            try {
              nextCandidate = new URL(loc, currentUrl).toString();
            } catch {
              reject(new Error('Invalid redirect from TeraBox CDN.'));
              return;
            }
            finished = true;
            resolve({ redirect: nextCandidate });
            return;
          }

          if (code >= 400) {
            upRes.resume();
            finished = true;
            reject(new Error(`TeraBox CDN returned HTTP ${code}`));
            return;
          }

          res.status(code);
          const upstreamType = String(upRes.headers['content-type'] || '');
          if (inlineImage && /^image\//i.test(upstreamType)) {
            res.setHeader('Content-Type', upstreamType);
            res.setHeader('Cache-Control', 'public, max-age=3600');
          } else {
            res.setHeader('Content-Type', inlineImage ? 'image/jpeg' : 'application/octet-stream');
          }
          if (upRes.headers['content-length']) {
            res.setHeader('Content-Length', upRes.headers['content-length']);
          }
          if (upRes.headers['content-range']) {
            res.setHeader('Content-Range', upRes.headers['content-range']);
          }
          if (upRes.headers['accept-ranges']) {
            res.setHeader('Accept-Ranges', upRes.headers['accept-ranges']);
          }
          res.setHeader('Content-Disposition', buildContentDisposition(downloadFileName, inlineImage));

          const onClose = () => {
            if (!res.writableEnded) {
              upReq.destroy();
              upRes.destroy();
            }
          };
          res.on('close', onClose);
          upRes.on('error', () => {
            res.off('close', onClose);
            if (!res.headersSent) res.status(502).end('Stream error');
            else res.end();
          });
          upRes.on('end', () => {
            res.off('close', onClose);
            finished = true;
            resolve({ streamed: true });
          });

          upRes.pipe(res);
        }
      );

      upReq.setTimeout(30000, () => {
        if (!finished) {
          upReq.destroy(new Error('TeraBox download connection timed out.'));
        }
      });
      upReq.on('error', (err) => {
        if (!finished) reject(err);
      });
      upReq.end();
    });

    if (outcome.streamed) return;
    if (outcome.redirect) {
      currentUrl = await validateTeraBoxUrl(outcome.redirect);
      continue;
    }
  }
  throw new Error('Too many redirects from TeraBox download servers.');
}

let teraBoxManifestTimer = null;
function scheduleTeraBoxManifestSync() {
  const cfg = getEffectiveTeraBoxConfig();
  if (!cfg || (DARKRED_HOSTED_URL && DARKRED_DB_URL)) return;
  if (teraBoxManifestTimer) return;
  teraBoxManifestTimer = setTimeout(() => {
    teraBoxManifestTimer = null;
    void saveTeraBoxManifest(cfg).catch(() => {});
  }, 600);
  if (typeof teraBoxManifestTimer.unref === 'function') {
    teraBoxManifestTimer.unref();
  }
}

async function saveTeraBoxManifest(cfg) {
  if (!cfg) return false;
  const manifestPath = `${normalizeTeraBoxFolder(cfg.folder)}/${TERABOX_MANIFEST_NAME}`;
  const payload = Buffer.from(
    JSON.stringify({
      teraboxReleases: analyticsState.teraboxReleases,
      hiddenRemoteIds: analyticsState.hiddenRemoteIds,
      visits: analyticsState.visits,
      loves: analyticsState.loves,
      downloads: analyticsState.downloads,
      updatedAt: new Date().toISOString(),
    }),
    'utf8'
  );
  const md5Hex = crypto.createHash('md5').update(payload).digest('hex');
  const pre = await teraBoxPrecreate(cfg, {
    remotePath: manifestPath,
    sizeBytes: payload.length,
    blockList: [md5Hex],
  });
  if (Number(pre.json.errno) !== 0 && Number(pre.json.return_type) !== 2) return false;
  if (Number(pre.json.return_type) === 2) {
    await teraBoxCreateFile(cfg, { remotePath: manifestPath, sizeBytes: payload.length, blockList: [md5Hex] });
    return true;
  }
  const uploadId = String(pre.json.uploadid || '');
  if (!uploadId) return false;
  const upBase = await validateTeraBoxUrl(cfg.uploadDomain || 'https://c-jp.terabox.com');
  const boundary = '----DarkRedTBManifest' + crypto.randomBytes(6).toString('hex');
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${TERABOX_MANIFEST_NAME}"\r\nContent-Type: application/json\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const bodyBuf = Buffer.concat([head, payload, tail]);
  const qp = new URLSearchParams({
    method: 'upload',
    app_id: TERABOX_APP_ID,
    type: 'tmpfile',
    path: manifestPath,
    uploadid: uploadId,
    partseq: '0',
  });
  if (cfg.mode === 'oauth') {
    qp.set('access_tokens', cfg.accessToken);
  } else {
    qp.set('web', '1');
    qp.set('channel', 'chunlei');
    qp.set('clienttype', '0');
  }
  await teraBoxFetchJson(`${upBase}/rest/2.0/pcs/superfile2?${qp.toString()}`, cfg, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: bodyBuf,
  });
  await teraBoxCreateFile(cfg, {
    remotePath: manifestPath,
    sizeBytes: payload.length,
    uploadId,
    blockList: [md5Hex],
  });
  return true;
}

async function loadTeraBoxManifestIfStandalone() {
  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) return false;
  const cfg = getEffectiveTeraBoxConfig();
  if (!cfg) return false;
  try {
    const listRes = await teraBoxListDirectory(cfg, cfg.folder);
    const list = Array.isArray(listRes.json.list) ? listRes.json.list : [];
    const manifestItem = list.find((it) => it && String(it.server_filename || '') === TERABOX_MANIFEST_NAME);
    if (!manifestItem || !manifestItem.fs_id) return false;
    const dlink = await resolveTeraBoxDlink(cfg, String(manifestItem.fs_id), manifestItem.path);
    const dlRes = await fetch(dlink, {
      headers: teraBoxRequestHeaders(cfg),
      signal: AbortSignal.timeout(10000),
    });
    if (!dlRes.ok) return false;
    const data = await dlRes.json();
    if (data && typeof data === 'object') {
      if (data.teraboxReleases && typeof data.teraboxReleases === 'object') {
        analyticsState.teraboxReleases = { ...data.teraboxReleases, ...analyticsState.teraboxReleases };
      }
      if (Array.isArray(data.visits) && analyticsState.visits.length === 0) analyticsState.visits = data.visits;
      if (data.loves && typeof data.loves === 'object') analyticsState.loves = { ...data.loves, ...analyticsState.loves };
      if (data.downloads && typeof data.downloads === 'object') {
        analyticsState.downloads = { ...data.downloads, ...analyticsState.downloads };
      }
      rebuildAnalyticsIndexes();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

// ========================
// Google Drive Helpers & Zero-RAM Streaming
// ========================

function isAllowedGoogleDriveHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return false;
  if (ALLOWED_GOOGLE_DRIVE_HOSTS.has(host)) return true;
  return host.endsWith('.googleusercontent.com');
}

async function validateGoogleDriveUrl(rawUrl) {
  const safeStr = await validateExternalUrl(rawUrl);
  const parsed = new URL(safeStr);
  if (parsed.protocol !== 'https:' || !isAllowedGoogleDriveHost(parsed.hostname)) {
    throw new Error('Blocked non-Google Drive remote host.');
  }
  return safeStr;
}

function getGoogleAccessTokenFromReq(req) {
  const h = String(req.headers['x-google-access-token'] || '').replace(/[\r\n]/g, '').trim();
  if (h) return h;
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ya29.')) {
    return auth.slice(7).trim();
  }
  return '';
}

function sanitizeGoogleDriveFolderName(rawName) {
  const clean = String(rawName || GOOGLE_DRIVE_DEFAULT_FOLDER)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .trim()
    .slice(0, 80);
  return clean || GOOGLE_DRIVE_DEFAULT_FOLDER;
}

async function googleDriveFetchJson(urlStr, accessToken, options = {}) {
  const safeUrl = await validateGoogleDriveUrl(urlStr);
  const headers = {
    Accept: 'application/json',
    ...(options.headers || {}),
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  const res = await fetch(safeUrl, {
    ...options,
    headers,
    signal: options.signal || AbortSignal.timeout(options.timeoutMs || 15000),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text || '{}');
  } catch {
    json = {};
  }
  return { status: res.status, ok: res.ok, json, rawText: text };
}

async function findOrCreateGoogleDriveFolder(accessToken, folderName, parentId = 'root') {
  const safeName = sanitizeGoogleDriveFolderName(folderName).replace(/'/g, "\\'");
  const safeParent = /^[a-zA-Z0-9_-]{1,128}$/.test(parentId) ? parentId : 'root';
  const q = `mimeType='application/vnd.google-apps.folder' and name='${safeName}' and '${safeParent}' in parents and trashed=false`;
  const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`;
  const found = await googleDriveFetchJson(searchUrl, accessToken);
  if (!found.ok) {
    throw new Error(found.json?.error?.message || 'Could not query Google Drive folders.');
  }
  if (Array.isArray(found.json?.files) && found.json.files[0]?.id) {
    return String(found.json.files[0].id);
  }

  const createMeta = {
    name: sanitizeGoogleDriveFolderName(folderName),
    mimeType: 'application/vnd.google-apps.folder',
    ...(safeParent !== 'root' ? { parents: [safeParent] } : {}),
  };
  const created = await googleDriveFetchJson('https://www.googleapis.com/drive/v3/files?fields=id,name', accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(createMeta),
  });
  if (!created.ok || !created.json?.id) {
    throw new Error(created.json?.error?.message || 'Could not create Google Drive folder.');
  }
  return String(created.json.id);
}

async function grantGoogleDrivePublicRead(accessToken, fileId) {
  if (!accessToken || !/^[a-zA-Z0-9_-]{1,128}$/.test(String(fileId || ''))) return false;
  const res = await googleDriveFetchJson(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?fields=id`,
    accessToken,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'reader', type: 'anyone' }),
    }
  );
  return res.ok;
}

async function deleteGoogleDriveFile(accessToken, fileId) {
  if (!accessToken || !/^[a-zA-Z0-9_-]{1,128}$/.test(String(fileId || ''))) {
    throw new Error('Google sign-in token or valid Drive file ID is missing.');
  }
  const safeUrl = await validateGoogleDriveUrl(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`);
  const res = await fetch(safeUrl, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok && res.status !== 404) {
    const errJson = await res.json().catch(() => ({}));
    throw new Error(errJson?.error?.message || `Google Drive delete failed (HTTP ${res.status}).`);
  }
  return true;
}

async function verifyGoogleDriveConnection({ accessToken, folderName }) {
  const cleanToken = String(accessToken || '').replace(/[\r\n]/g, '').trim();
  if (!cleanToken) throw new Error('Google Drive sign-in token is required.');

  const aboutRes = await googleDriveFetchJson(
    'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress),storageQuota(limit,usage)',
    cleanToken,
    { timeoutMs: 12000 }
  );
  if (!aboutRes.ok || !aboutRes.json?.user) {
    throw new Error(
      aboutRes.json?.error?.message || 'Google Drive authorization expired or invalid. Sign in with Google again.'
    );
  }

  const safeFolder = sanitizeGoogleDriveFolderName(folderName || GOOGLE_DRIVE_DEFAULT_FOLDER);
  const folderId = await findOrCreateGoogleDriveFolder(cleanToken, safeFolder, 'root');
  const coversFolderId = await findOrCreateGoogleDriveFolder(cleanToken, '.covers', folderId);

  const q = aboutRes.json.storageQuota || {};
  const total = Number(q.limit) || 0;
  const used = Number(q.usage) || 0;
  const user = aboutRes.json.user || {};

  return {
    connected: true,
    email: String(user.emailAddress || ''),
    displayName: String(user.displayName || user.emailAddress || 'Google Drive'),
    folderName: safeFolder,
    folderId,
    coversFolderId,
    quota: {
      total,
      used,
      free: total > 0 ? Math.max(0, total - used) : 0,
    },
    connectedAt: new Date().toISOString(),
  };
}

async function loadGoogleDriveManifestIfStandalone(accessToken) {
  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) return false;
  if (!accessToken || !googleDriveConfigState?.folderId) return false;
  try {
    const q = `name='${GOOGLE_DRIVE_MANIFEST_NAME}' and '${googleDriveConfigState.folderId}' in parents and trashed=false`;
    const search = await googleDriveFetchJson(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`,
      accessToken
    );
    const fileId = search.json?.files?.[0]?.id;
    if (!fileId) return false;
    const dlUrl = await validateGoogleDriveUrl(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
    );
    const dlRes = await fetch(dlUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!dlRes.ok) return false;
    const data = await dlRes.json();
    if (data && typeof data === 'object') {
      if (data.googleDriveReleases && typeof data.googleDriveReleases === 'object') {
        analyticsState.googleDriveReleases = {
          ...data.googleDriveReleases,
          ...analyticsState.googleDriveReleases,
        };
      }
      if (Array.isArray(data.hiddenRemoteIds)) {
        for (const id of data.hiddenRemoteIds) {
          if (id && !analyticsState.hiddenRemoteIds.includes(id)) analyticsState.hiddenRemoteIds.push(id);
        }
      }
      if (Array.isArray(data.visits) && analyticsState.visits.length === 0) analyticsState.visits = data.visits;
      if (data.loves && typeof data.loves === 'object') analyticsState.loves = { ...data.loves, ...analyticsState.loves };
      if (data.downloads && typeof data.downloads === 'object') {
        analyticsState.downloads = { ...data.downloads, ...analyticsState.downloads };
      }
      rebuildAnalyticsIndexes();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function saveGoogleDriveManifestStandalone(accessToken) {
  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) return false;
  if (!accessToken || !googleDriveConfigState?.folderId) return false;
  try {
    const payloadStr = JSON.stringify({
      googleDriveReleases: analyticsState.googleDriveReleases,
      hiddenRemoteIds: analyticsState.hiddenRemoteIds,
      visits: analyticsState.visits,
      loves: analyticsState.loves,
      downloads: analyticsState.downloads,
      updatedAt: new Date().toISOString(),
    });
    const q = `name='${GOOGLE_DRIVE_MANIFEST_NAME}' and '${googleDriveConfigState.folderId}' in parents and trashed=false`;
    const search = await googleDriveFetchJson(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`,
      accessToken
    );
    const existingId = search.json?.files?.[0]?.id;
    if (existingId) {
      const updUrl = await validateGoogleDriveUrl(
        `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingId)}?uploadType=media`
      );
      await fetch(updUrl, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: payloadStr,
        signal: AbortSignal.timeout(10000),
      });
      return true;
    }

    const boundary = '----DarkRedDriveManifest' + crypto.randomBytes(6).toString('hex');
    const multipartBody =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      JSON.stringify({ name: GOOGLE_DRIVE_MANIFEST_NAME, parents: [googleDriveConfigState.folderId] }) +
      `\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${payloadStr}\r\n--${boundary}--`;
    const createUrl = await validateGoogleDriveUrl(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id'
    );
    await fetch(createUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: multipartBody,
      signal: AbortSignal.timeout(10000),
    });
    return true;
  } catch {
    return false;
  }
}

async function streamGoogleDriveDownloadToClient(
  req,
  res,
  driveFileId,
  downloadFileName,
  { inlineImage = false, accessToken = '' } = {}
) {
  const cleanId = String(driveFileId || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(cleanId)) {
    throw new Error('Invalid Google Drive file ID.');
  }

  const candidateUrls = [];
  if (FIREBASE_WEB_CONFIG?.apiKey) {
    candidateUrls.push(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanId)}?alt=media&key=${encodeURIComponent(FIREBASE_WEB_CONFIG.apiKey)}`
    );
  }
  candidateUrls.push(
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(cleanId)}&export=download&confirm=t`
  );
  if (accessToken) {
    candidateUrls.unshift(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanId)}?alt=media`
    );
  }

  const clientRange = String(req.headers.range || '').trim();
  let lastError = null;

  for (const initialCandidate of candidateUrls) {
    let currentUrl = await validateGoogleDriveUrl(initialCandidate);
    const useAuth = Boolean(accessToken && initialCandidate.startsWith('https://www.googleapis.com/drive/v3/files/') && !initialCandidate.includes('key='));

    try {
      for (let hop = 0; hop < 6; hop += 1) {
        const parsed = new URL(currentUrl);
        const reqHeaders = {
          Accept: inlineImage ? 'image/*,*/*;q=0.8' : '*/*',
        };
        if (useAuth && hop === 0) reqHeaders.Authorization = `Bearer ${accessToken}`;
        if (clientRange) reqHeaders.Range = clientRange;

        const outcome = await new Promise((resolve, reject) => {
          let finished = false;
          const upReq = https.request(
            {
              protocol: 'https:',
              hostname: parsed.hostname,
              port: parsed.port || 443,
              path: parsed.pathname + parsed.search,
              method: 'GET',
              headers: reqHeaders,
            },
            (upRes) => {
              const code = upRes.statusCode || 502;
              const loc = upRes.headers.location;
              if ([301, 302, 303, 307, 308].includes(code) && loc) {
                upRes.resume();
                let nextCandidate = loc;
                try {
                  nextCandidate = new URL(loc, currentUrl).toString();
                } catch {
                  reject(new Error('Invalid redirect from Google Drive.'));
                  return;
                }
                finished = true;
                resolve({ redirect: nextCandidate });
                return;
              }

              const ctype = String(upRes.headers['content-type'] || '');
              if (code >= 400 || (!inlineImage && /^text\/html\b/i.test(ctype))) {
                upRes.resume();
                finished = true;
                reject(new Error(`Google Drive returned HTTP ${code}`));
                return;
              }

              res.status(code);
              if (inlineImage && /^image\//i.test(ctype)) {
                res.setHeader('Content-Type', ctype);
                res.setHeader('Cache-Control', 'public, max-age=3600');
              } else {
                res.setHeader('Content-Type', inlineImage ? 'image/jpeg' : 'application/octet-stream');
              }
              if (upRes.headers['content-length']) {
                res.setHeader('Content-Length', upRes.headers['content-length']);
              }
              if (upRes.headers['content-range']) {
                res.setHeader('Content-Range', upRes.headers['content-range']);
              }
              if (upRes.headers['accept-ranges']) {
                res.setHeader('Accept-Ranges', upRes.headers['accept-ranges']);
              }
              res.setHeader('Content-Disposition', buildContentDisposition(downloadFileName, inlineImage));

              const onClose = () => {
                if (!res.writableEnded) {
                  upReq.destroy();
                  upRes.destroy();
                }
              };
              res.on('close', onClose);
              upRes.on('error', () => {
                res.off('close', onClose);
                if (!res.headersSent) res.status(502).end('Stream error');
                else res.end();
              });
              upRes.on('end', () => {
                res.off('close', onClose);
                finished = true;
                resolve({ streamed: true });
              });

              upRes.pipe(res);
            }
          );

          upReq.setTimeout(30000, () => {
            if (!finished) {
              upReq.destroy(new Error('Google Drive download connection timed out.'));
            }
          });
          upReq.on('error', (err) => {
            if (!finished) reject(err);
          });
          upReq.end();
        });

        if (outcome.streamed) return;
        if (outcome.redirect) {
          currentUrl = await validateGoogleDriveUrl(outcome.redirect);
          continue;
        }
      }
    } catch (err) {
      lastError = err;
      if (res.headersSent) return;
    }
  }
  throw lastError || new Error('Unable to download file from Google Drive.');
}

function isSafeHref(urlStr) {
  const s = String(urlStr || '').trim();
  if (!s) return false;
  if (s.startsWith('/') && !s.startsWith('//')) return true;
  try {
    const parsed = new URL(s);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function setDeviceCookie(req, res, rawDeviceId) {
  const attrs = [
    `${DEVICE_COOKIE}=${encodeURIComponent(rawDeviceId)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${DEVICE_COOKIE_MAX_AGE}`,
  ];
  if (isHttpsRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.append('Set-Cookie', attrs.join('; '));
}

function hmacDeviceToken(prefix, value) {
  return prefix + ':' + crypto.createHmac('sha256', DEVICE_SALT).update(String(value)).digest('hex').slice(0, 32);
}

function getDeviceTokens(req, res, allowCreateCookie = true) {
  const cookies = parseCookies(req);
  const rawCookie = String(cookies[DEVICE_COOKIE] || '').trim();
  const validCookie = /^[a-zA-Z0-9_-]{16,128}$/.test(rawCookie) ? rawCookie : '';

  const rawHeader = String(req.headers['x-device-id'] || '').trim();
  const validHeader = /^[a-zA-Z0-9_-]{16,128}$/.test(rawHeader) ? rawHeader : '';

  let cookieIdToUse = validCookie;
  if (!cookieIdToUse && allowCreateCookie && res) {
    cookieIdToUse = validHeader || crypto.randomBytes(24).toString('base64url');
    setDeviceCookie(req, res, cookieIdToUse);
  }

  const tokens = [];
  if (cookieIdToUse) tokens.push(hmacDeviceToken('cid', cookieIdToUse));
  if (validHeader && validHeader !== cookieIdToUse) {
    tokens.push(hmacDeviceToken('cid', validHeader));
  }

  return Array.from(new Set(tokens));
}

function listMatchesDevice(list, deviceTokens, indexMap) {
  if (!Array.isArray(list) || !Array.isArray(deviceTokens) || deviceTokens.length === 0) return false;
  if (indexMap) {
    for (const t of deviceTokens) {
      if (indexMap.has(t)) return true;
    }
    return false;
  }
  const tokenSet = new Set(deviceTokens);
  return list.some((entry) => {
    if (typeof entry === 'string') return tokenSet.has(entry);
    if (entry && typeof entry === 'object' && Array.isArray(entry.tokens)) {
      return entry.tokens.some((t) => tokenSet.has(t));
    }
    return false;
  });
}

function recordUniqueDevice(list, deviceTokens, indexMap) {
  if (!Array.isArray(deviceTokens) || deviceTokens.length === 0) {
    return { added: false, changed: false, count: list.length };
  }
  let existingIdx = -1;
  if (indexMap) {
    for (const t of deviceTokens) {
      const found = indexMap.get(t);
      if (found !== undefined) {
        existingIdx = found;
        break;
      }
    }
  } else {
    const tokenSet = new Set(deviceTokens);
    existingIdx = list.findIndex((entry) => {
      if (typeof entry === 'string') return tokenSet.has(entry);
      if (entry && typeof entry === 'object' && Array.isArray(entry.tokens)) {
        return entry.tokens.some((t) => tokenSet.has(t));
      }
      return false;
    });
  }

  if (existingIdx !== -1) {
    const existing = list[existingIdx];
    let changed = false;
    if (typeof existing === 'string') {
      const merged = Array.from(new Set([existing, ...deviceTokens]));
      list[existingIdx] = { tokens: merged, at: new Date().toISOString() };
      if (indexMap) {
        for (const t of merged) indexMap.set(t, existingIdx);
      }
      changed = true;
    } else if (existing && Array.isArray(existing.tokens)) {
      const existingSet = new Set(existing.tokens);
      const addedTokens = [];
      for (const t of deviceTokens) {
        if (!existingSet.has(t)) {
          existing.tokens.push(t);
          existingSet.add(t);
          addedTokens.push(t);
          if (indexMap) indexMap.set(t, existingIdx);
        }
      }
      if (addedTokens.length > 0) changed = true;
    }
    return { added: false, changed, count: list.length };
  }

  const newTokens = Array.from(new Set(deviceTokens));
  const newIdx = list.length;
  list.push({ tokens: newTokens, at: new Date().toISOString() });
  if (indexMap) {
    for (const t of newTokens) indexMap.set(t, newIdx);
  }
  return { added: true, changed: true, count: list.length };
}

function loadAdminSessions() {
  return adminSessionsState;
}

function saveAdminSessions(list) {
  adminSessionsState = Array.isArray(list) ? list.slice(-50) : [];
  void persistCloudAuthNow().catch(() => {});
}

function setAdminSessionCookie(req, res, rawToken) {
  const attrs = [
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${ADMIN_COOKIE_MAX_AGE}`,
  ];
  if (isHttpsRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.append('Set-Cookie', attrs.join('; '));
}

function clearAdminSessionCookie(req, res) {
  const attrs = [
    `${ADMIN_SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
  ];
  if (isHttpsRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.append('Set-Cookie', attrs.join('; '));
}

function createSession(email) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256Hex(token);
  const list = [...loadAdminSessions()];
  list.push({
    tokenHash,
    email,
    createdAt: new Date().toISOString(),
  });
  saveAdminSessions(list);
  return token;
}

function deleteSessionByToken(token) {
  if (!token) return;
  const targetHash = sha256Hex(token);
  const list = loadAdminSessions();
  const next = list.filter((s) => !timingSafeTextEqual(s.tokenHash, targetHash));
  if (next.length !== list.length) {
    saveAdminSessions(next);
  }
}

function getBearerToken(req) {
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return '';
  return auth.slice(7).trim();
}

function getCookieAdminToken(req) {
  const cookies = parseCookies(req);
  const raw = String(cookies[ADMIN_SESSION_COOKIE] || '').trim();
  return /^[a-f0-9]{64}$/i.test(raw) ? raw : '';
}

function findSessionRecord(token) {
  if (!token) return null;
  const candidateHash = sha256Hex(token);
  const list = loadAdminSessions();
  for (const s of list) {
    if (timingSafeTextEqual(s.tokenHash, candidateHash)) {
      return s;
    }
  }
  return null;
}

function getValidSession(req) {
  const bearer = getBearerToken(req);
  if (bearer) {
    const rec = findSessionRecord(bearer);
    if (rec) return { token: bearer, ...rec, viaCookie: false };
  }
  const cookieToken = getCookieAdminToken(req);
  if (cookieToken) {
    const rec = findSessionRecord(cookieToken);
    if (rec) return { token: cookieToken, ...rec, viaCookie: true };
  }
  return null;
}

function isSameOriginMutationAllowed(req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (expectedHost && originHost === expectedHost) return true;
      return false;
    } catch {
      return false;
    }
  }
  const xrw = String(req.headers['x-requested-with'] || '').trim();
  return xrw === 'DarkRedAdmin';
}

async function requireAdmin(req, res, next) {
  await hydrateCloudState(false);
  const session = getValidSession(req);
  if (!session) {
    return res.status(401).json({ ok: false, error: 'Admin sign-in required.' });
  }
  if (session.viaCookie && !isSameOriginMutationAllowed(req)) {
    return res.status(403).json({ ok: false, error: 'Cross-origin request rejected.' });
  }
  req.adminSession = session;
  return next();
}

function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.ip || 'unknown';
}

function isLoginRateLimited(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (now > entry.resetAt) {
    loginAttempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_LOGIN_ATTEMPTS;
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearFailedLogin(ip) {
  loginAttempts.delete(ip);
}

async function fetchRemoteObjects() {
  if (!DARKRED_HOSTED_URL || !DARKRED_DB_URL) return [];
  try {
    const safeBase = await validateExternalUrl(DARKRED_HOSTED_URL);
    const r = await fetch(safeBase + '/api/hosted/storage', {
      headers: { 'X-DarkRed-DB-URL': DARKRED_DB_URL },
      signal: AbortSignal.timeout(7000),
    });
    const j = await r.json();
    if (r.ok && j.ok && Array.isArray(j.objects)) {
      return j.objects.map((o) => ({ ...o, _safeBase: safeBase }));
    }
  } catch {
    return [];
  }
  return [];
}

function buildReleaseFilesList({
  modId,
  primaryRemoved,
  primaryFile,
  attachments,
  remoteById,
  includeAdminFields,
}) {
  const files = [];
  if (!primaryRemoved && primaryFile) {
    const primaryStorage =
      primaryFile.storage === 'GOOGLE_DRIVE'
        ? 'GOOGLE_DRIVE'
        : primaryFile.storage === 'TERABOX_CLOUD'
          ? 'TERABOX_CLOUD'
          : 'DARKRED_DB_URL';
    const entry = {
      id: 'primary',
      originalName: String(primaryFile.originalName || modId),
      label: cleanFileLabel(primaryFile.label),
      sizeBytes: Number(primaryFile.sizeBytes) || 0,
      storage: primaryStorage,
      downloadUrl: '/download/' + encodeURIComponent(modId) + '/primary',
      uploadedAt: primaryFile.uploadedAt || '',
    };
    if (includeAdminFields) {
      entry.sha256 = primaryFile.sha256 || primaryFile.md5 || '';
      if (primaryFile.remoteId) entry.remoteId = primaryFile.remoteId;
      if (primaryFile.fsId) entry.fsId = String(primaryFile.fsId);
      if (primaryFile.remotePath) entry.remotePath = String(primaryFile.remotePath);
      if (primaryFile.driveFileId) entry.driveFileId = String(primaryFile.driveFileId);
    }
    files.push(entry);
  }

  const rawAtts = Array.isArray(attachments) ? attachments : [];
  for (const att of rawAtts) {
    if (!att || typeof att !== 'object' || !att.id) continue;
    const isGoogleDriveAtt = att.storage === 'GOOGLE_DRIVE' || Boolean(att.driveFileId);
    const isTeraBoxAtt = !isGoogleDriveAtt && (att.storage === 'TERABOX_CLOUD' || Boolean(att.fsId));
    if (!isGoogleDriveAtt && !isTeraBoxAtt && !att.remoteId) continue;
    const attId = String(att.id);
    const remoteObj =
      !isGoogleDriveAtt && !isTeraBoxAtt && remoteById && att.remoteId ? remoteById.get(String(att.remoteId)) : null;
    const sizeBytes = Number(att.sizeBytes) || Number(remoteObj?.sizeBytes) || 0;
    const attStorage = isGoogleDriveAtt ? 'GOOGLE_DRIVE' : isTeraBoxAtt ? 'TERABOX_CLOUD' : 'DARKRED_DB_URL';
    const entry = {
      id: attId,
      originalName: String(att.originalName || remoteObj?.originalName || attId),
      label: cleanFileLabel(att.label),
      sizeBytes,
      storage: attStorage,
      downloadUrl: '/download/' + encodeURIComponent(modId) + '/' + encodeURIComponent(attId),
      uploadedAt: att.uploadedAt || remoteObj?.uploadedAt || '',
    };
    if (includeAdminFields) {
      entry.sha256 = att.sha256 || att.md5 || remoteObj?.etagSha256 || '';
      if (att.remoteId) entry.remoteId = String(att.remoteId);
      if (att.fsId) entry.fsId = String(att.fsId);
      if (att.remotePath) entry.remotePath = String(att.remotePath);
      if (att.driveFileId) entry.driveFileId = String(att.driveFileId);
    }
    files.push(entry);
  }

  return files;
}

async function getMergedMods(deviceTokens, includeAdminFields = false) {
  await hydrateCloudState(false);
  const analytics = loadAnalytics();
  if (!(DARKRED_HOSTED_URL && DARKRED_DB_URL) && Object.keys(analytics.teraboxReleases || {}).length === 0) {
    await loadTeraBoxManifestIfStandalone();
  }
  const hidden = new Set(analytics.hiddenRemoteIds);
  const remoteRaw = await fetchRemoteObjects();
  const remoteById = new Map();
  for (const o of remoteRaw) {
    if (o && o.id) remoteById.set(String(o.id), o);
  }

  const remoteMods = remoteRaw
    .filter((o) => o && o.id && !hidden.has(String(o.id)) && !isCoverStorageObject(o))
    .map((o) => {
      const modId = String(o.id);
      const overlay = analytics.remoteMeta[modId] || {};
      const loveList = Array.isArray(analytics.loves[modId]) ? analytics.loves[modId] : [];
      const dlList = Array.isArray(analytics.downloads[modId]) ? analytics.downloads[modId] : [];
      const remoteDownloadPath = o.fullPublicUrl || o.presignedUrl || o.publicUrl || '';
      const rawRemoteUrl = remoteDownloadPath.startsWith('http')
        ? remoteDownloadPath
        : o._safeBase + remoteDownloadPath;
      const safeVideo = cleanYouTubeUrl(overlay.videoUrl);
      const cover = getCoverInfo(overlay.photoUrl, overlay.photoWidth, overlay.photoHeight);
      const validAtts = Array.isArray(overlay.attachments)
        ? overlay.attachments.filter((a) => a && a.id && (a.remoteId || a.fsId))
        : [];
      const files = buildReleaseFilesList({
        modId,
        primaryRemoved: Boolean(overlay.primaryRemoved) && validAtts.length > 0,
        primaryFile: {
          originalName: String(o.originalName || modId),
          label: overlay.primaryLabel || '',
          sizeBytes: Number(o.sizeBytes) || 0,
          storage: 'DARKRED_DB_URL',
          remoteId: modId,
          sha256: o.etagSha256 || '',
          uploadedAt: o.uploadedAt || new Date().toISOString(),
        },
        attachments: validAtts,
        remoteById,
        includeAdminFields,
      });
      const totalSizeBytes = files.reduce((sum, f) => sum + (Number(f.sizeBytes) || 0), 0);
      const leadFile = files[0];
      const baseRecord = {
        id: modId,
        title: cleanDisplayTitle(overlay.title, leadFile ? leadFile.originalName : o.originalName),
        originalName: leadFile ? leadFile.originalName : String(o.originalName || modId),
        category: detectCategory(o.originalName, overlay.category),
        version: cleanVersion(overlay.version),
        description: cleanDescription(overlay.description),
        owner: cleanOwner(overlay.owner),
        videoUrl: safeVideo.valid ? safeVideo.url : '',
        photoUrl: cover.url,
        photoWidth: cover.width,
        photoHeight: cover.height,
        sizeBytes: totalSizeBytes || Number(o.sizeBytes) || 0,
        totalSizeBytes: totalSizeBytes || Number(o.sizeBytes) || 0,
        fileCount: files.length,
        files,
        uploadedAt: o.uploadedAt || new Date().toISOString(),
        storage: 'DARKRED_DB_URL',
        loveCount: loveList.length,
        downloadCount: dlList.length,
        lovedByDevice: listMatchesDevice(loveList, deviceTokens, loveIndexes.get(modId)),
        downloadedByDevice: listMatchesDevice(dlList, deviceTokens, downloadIndexes.get(modId)),
        shareUrl: '/share/' + encodeURIComponent(modId),
        downloadUrl: leadFile ? leadFile.downloadUrl : '/download/' + encodeURIComponent(modId),
      };
      if (includeAdminFields) {
        baseRecord.sha256 = o.etagSha256 || '';
        baseRecord.bucket = o.bucket || '';
        baseRecord.remoteUrl = isSafeHref(rawRemoteUrl) ? rawRemoteUrl : '';
      }
      return baseRecord;
    });

  const tbMap = analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
    ? analytics.teraboxReleases
    : {};
  const teraboxMods = Object.entries(tbMap)
    .filter(([modId, rel]) => rel && typeof rel === 'object' && !hidden.has(String(modId)))
    .map(([modId, rel]) => {
      const loveList = Array.isArray(analytics.loves[modId]) ? analytics.loves[modId] : [];
      const dlList = Array.isArray(analytics.downloads[modId]) ? analytics.downloads[modId] : [];
      const safeVideo = cleanYouTubeUrl(rel.videoUrl);
      const cover = getCoverInfo(rel.photoUrl, rel.photoWidth, rel.photoHeight);
      const validAtts = Array.isArray(rel.attachments)
        ? rel.attachments.filter((a) => a && a.id && (a.fsId || a.remoteId))
        : [];
      const files = buildReleaseFilesList({
        modId,
        primaryRemoved: Boolean(rel.primaryRemoved) && validAtts.length > 0,
        primaryFile: {
          originalName: String(rel.originalName || modId),
          label: rel.primaryLabel || '',
          sizeBytes: Number(rel.sizeBytes) || 0,
          storage: 'TERABOX_CLOUD',
          fsId: String(rel.fsId || ''),
          remotePath: String(rel.remotePath || ''),
          md5: String(rel.md5 || ''),
          uploadedAt: rel.uploadedAt || new Date().toISOString(),
        },
        attachments: validAtts,
        remoteById,
        includeAdminFields,
      });
      const totalSizeBytes = files.reduce((sum, f) => sum + (Number(f.sizeBytes) || 0), 0);
      const leadFile = files[0];
      const baseRecord = {
        id: modId,
        title: cleanDisplayTitle(rel.title, leadFile ? leadFile.originalName : rel.originalName),
        originalName: leadFile ? leadFile.originalName : String(rel.originalName || modId),
        category: detectCategory(rel.originalName, rel.category),
        version: cleanVersion(rel.version),
        description: cleanDescription(rel.description),
        owner: cleanOwner(rel.owner),
        videoUrl: safeVideo.valid ? safeVideo.url : '',
        photoUrl: cover.url,
        photoWidth: cover.width,
        photoHeight: cover.height,
        sizeBytes: totalSizeBytes || Number(rel.sizeBytes) || 0,
        totalSizeBytes: totalSizeBytes || Number(rel.sizeBytes) || 0,
        fileCount: files.length,
        files,
        uploadedAt: rel.uploadedAt || new Date().toISOString(),
        storage: 'TERABOX_CLOUD',
        loveCount: loveList.length,
        downloadCount: dlList.length,
        lovedByDevice: listMatchesDevice(loveList, deviceTokens, loveIndexes.get(modId)),
        downloadedByDevice: listMatchesDevice(dlList, deviceTokens, downloadIndexes.get(modId)),
        shareUrl: '/share/' + encodeURIComponent(modId),
        downloadUrl: leadFile ? leadFile.downloadUrl : '/download/' + encodeURIComponent(modId),
      };
      if (includeAdminFields) {
        baseRecord.fsId = String(rel.fsId || '');
        baseRecord.remotePath = String(rel.remotePath || '');
        baseRecord.sha256 = String(rel.md5 || '');
      }
      return baseRecord;
    });

  const gdMap =
    analytics.googleDriveReleases && typeof analytics.googleDriveReleases === 'object'
      ? analytics.googleDriveReleases
      : {};
  const googleDriveMods = Object.entries(gdMap)
    .filter(([modId, rel]) => rel && typeof rel === 'object' && !hidden.has(String(modId)))
    .map(([modId, rel]) => {
      const loveList = Array.isArray(analytics.loves[modId]) ? analytics.loves[modId] : [];
      const dlList = Array.isArray(analytics.downloads[modId]) ? analytics.downloads[modId] : [];
      const safeVideo = cleanYouTubeUrl(rel.videoUrl);
      const cover = getCoverInfo(rel.photoUrl, rel.photoWidth, rel.photoHeight);
      const validAtts = Array.isArray(rel.attachments)
        ? rel.attachments.filter((a) => a && a.id && (a.driveFileId || a.fsId || a.remoteId))
        : [];
      const files = buildReleaseFilesList({
        modId,
        primaryRemoved: Boolean(rel.primaryRemoved) && validAtts.length > 0,
        primaryFile: {
          originalName: String(rel.originalName || modId),
          label: rel.primaryLabel || '',
          sizeBytes: Number(rel.sizeBytes) || 0,
          storage: 'GOOGLE_DRIVE',
          driveFileId: String(rel.driveFileId || ''),
          md5: String(rel.md5 || ''),
          uploadedAt: rel.uploadedAt || new Date().toISOString(),
        },
        attachments: validAtts,
        remoteById,
        includeAdminFields,
      });
      const totalSizeBytes = files.reduce((sum, f) => sum + (Number(f.sizeBytes) || 0), 0);
      const leadFile = files[0];
      const baseRecord = {
        id: modId,
        title: cleanDisplayTitle(rel.title, leadFile ? leadFile.originalName : rel.originalName),
        originalName: leadFile ? leadFile.originalName : String(rel.originalName || modId),
        category: detectCategory(rel.originalName, rel.category),
        version: cleanVersion(rel.version),
        description: cleanDescription(rel.description),
        owner: cleanOwner(rel.owner),
        videoUrl: safeVideo.valid ? safeVideo.url : '',
        photoUrl: cover.url,
        photoWidth: cover.width,
        photoHeight: cover.height,
        sizeBytes: totalSizeBytes || Number(rel.sizeBytes) || 0,
        totalSizeBytes: totalSizeBytes || Number(rel.sizeBytes) || 0,
        fileCount: files.length,
        files,
        uploadedAt: rel.uploadedAt || new Date().toISOString(),
        storage: 'GOOGLE_DRIVE',
        loveCount: loveList.length,
        downloadCount: dlList.length,
        lovedByDevice: listMatchesDevice(loveList, deviceTokens, loveIndexes.get(modId)),
        downloadedByDevice: listMatchesDevice(dlList, deviceTokens, downloadIndexes.get(modId)),
        shareUrl: '/share/' + encodeURIComponent(modId),
        downloadUrl: leadFile ? leadFile.downloadUrl : '/download/' + encodeURIComponent(modId),
      };
      if (includeAdminFields) {
        baseRecord.driveFileId = String(rel.driveFileId || '');
        baseRecord.sha256 = String(rel.md5 || '');
      }
      return baseRecord;
    });

  const combined = [...remoteMods, ...teraboxMods, ...googleDriveMods];
  combined.sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());
  knownVisibleModIds.clear();
  for (const m of combined) knownVisibleModIds.add(m.id);
  return {
    merged: combined,
    analytics,
    localCount: 0,
    remoteCount: remoteMods.length,
    teraboxCount: teraboxMods.length,
    googleDriveCount: googleDriveMods.length,
  };
}

function buildSummary(mods, analytics) {
  let totalLoves = 0;
  let totalDownloads = 0;
  for (const mod of mods) {
    totalLoves += Number(mod.loveCount) || 0;
    totalDownloads += Number(mod.downloadCount) || 0;
  }
  return {
    totalVisits: analytics.visits.length,
    totalMods: mods.length,
    totalLoves,
    totalDownloads,
  };
}

async function checkRemoteConnection() {
  if (!DARKRED_HOSTED_URL || !DARKRED_DB_URL) {
    return { connected: false, bucket: null, projectName: null, error: null };
  }
  try {
    const safeBase = await validateExternalUrl(DARKRED_HOSTED_URL);
    const r = await fetch(safeBase + '/api/hosted/connect', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DarkRed-DB-URL': DARKRED_DB_URL,
      },
      body: JSON.stringify({ dbUrl: DARKRED_DB_URL, siteName: SITE_NAME, siteOrigin: 'render-mediafire' }),
      signal: AbortSignal.timeout(7000),
    });
    const j = await r.json();
    if (r.ok && j.ok) {
      return { connected: true, bucket: j.bucket || null, projectName: j.projectName || null, error: null };
    }
    return { connected: false, bucket: null, projectName: null, error: j.error || 'Handshake failed' };
  } catch (err) {
    return {
      connected: false,
      bucket: null,
      projectName: null,
      error: err instanceof Error ? err.message : 'DarkRed server unreachable',
    };
  }
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/admin/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    status: 'healthy',
    siteName: SITE_NAME,
    hostedConnected: Boolean(DARKRED_HOSTED_URL && DARKRED_DB_URL),
    uptimeSec: Math.round(process.uptime()),
  });
});

app.get('/api/store/mods', async (req, res) => {
  try {
    const deviceTokens = getDeviceTokens(req, res, true);
    const { merged } = await getMergedMods(deviceTokens, false);
    let totalLoves = 0;
    let totalDownloads = 0;
    for (const m of merged) {
      totalLoves += Number(m.loveCount) || 0;
      totalDownloads += Number(m.downloadCount) || 0;
    }
    return res.json({
      ok: true,
      siteName: SITE_NAME,
      mods: merged,
      summary: {
        totalMods: merged.length,
        totalLoves,
        totalDownloads,
      },
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to load store mods.' });
  }
});

app.get('/api/events', (req, res) => {
  attachSseStream(req, res, publicSseClients, MAX_PUBLIC_SSE_CLIENTS);
});

app.get('/api/mods/:id/counts', (req, res) => {
  const modId = String(req.params.id || '').trim();
  if (!modId) return res.status(400).json({ ok: false, error: 'Invalid mod id.' });
  const loveList = Array.isArray(analyticsState.loves[modId]) ? analyticsState.loves[modId] : [];
  const dlList = Array.isArray(analyticsState.downloads[modId]) ? analyticsState.downloads[modId] : [];
  return res.json({
    ok: true,
    id: modId,
    loveCount: loveList.length,
    downloadCount: dlList.length,
  });
});

app.post('/api/store/visit', (req, res) => {
  try {
    const deviceTokens = getDeviceTokens(req, res, true);
    const result = recordUniqueDevice(analyticsState.visits, deviceTokens, visitIndex);
    if (result.changed) scheduleAnalyticsSave();
    if (result.added) broadcastVisitUpdate();
    return res.json({ ok: true, counted: result.added });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to record visit.' });
  }
});

app.post('/api/mods/:id/love', async (req, res) => {
  try {
    const modId = String(req.params.id || '').trim();
    if (!modId) return res.status(400).json({ ok: false, error: 'Invalid mod id.' });

    const deviceTokens = getDeviceTokens(req, res, true);
    if (!knownVisibleModIds.has(modId)) {
      const { merged } = await getMergedMods(deviceTokens, false);
      if (!merged.some((m) => m.id === modId)) {
        return res.status(404).json({ ok: false, error: 'Mod not found.' });
      }
    }

    if (!Array.isArray(analyticsState.loves[modId])) {
      analyticsState.loves[modId] = [];
    }
    const list = analyticsState.loves[modId];
    const idxMap = getOrBuildModIndex(loveIndexes, modId, list);
    const result = recordUniqueDevice(list, deviceTokens, idxMap);
    if (result.changed) scheduleAnalyticsSave();
    if (result.added) broadcastCountsUpdate(modId);
    return res.json({
      ok: true,
      id: modId,
      loveCount: result.count,
      lovedByDevice: true,
      alreadyLoved: !result.added,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to record love.' });
  }
});

app.post('/api/mods/:id/download-track', async (req, res) => {
  try {
    const modId = String(req.params.id || '').trim();
    if (!modId) return res.status(400).json({ ok: false, error: 'Invalid mod id.' });

    const deviceTokens = getDeviceTokens(req, res, true);
    if (!knownVisibleModIds.has(modId)) {
      const { merged } = await getMergedMods(deviceTokens, false);
      if (!merged.some((m) => m.id === modId)) {
        return res.status(404).json({ ok: false, error: 'Mod not found.' });
      }
    }

    if (!Array.isArray(analyticsState.downloads[modId])) {
      analyticsState.downloads[modId] = [];
    }
    const list = analyticsState.downloads[modId];
    const idxMap = getOrBuildModIndex(downloadIndexes, modId, list);
    const result = recordUniqueDevice(list, deviceTokens, idxMap);
    if (result.changed) scheduleAnalyticsSave();
    if (result.added) broadcastCountsUpdate(modId);
    return res.json({
      ok: true,
      id: modId,
      downloadCount: result.count,
      downloadedByDevice: true,
      alreadyDownloaded: !result.added,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to track download.' });
  }
});

function recordReleaseDownload(modId, deviceTokens) {
  if (!Array.isArray(analyticsState.downloads[modId])) {
    analyticsState.downloads[modId] = [];
  }
  const list = analyticsState.downloads[modId];
  const idxMap = getOrBuildModIndex(downloadIndexes, modId, list);
  const result = recordUniqueDevice(list, deviceTokens, idxMap);
  knownVisibleModIds.add(modId);
  if (result.changed) scheduleAnalyticsSave();
  if (result.added) broadcastCountsUpdate(modId);
}

async function handleDownloadRequest(req, res) {
  try {
    await hydrateCloudState(false);
    const modId = String(req.params.id || '').trim();
    const requestedFileId = String(req.params.fileId || '').trim();
    if (!modId) return res.status(400).send('Invalid file id.');
    const deviceTokens = getDeviceTokens(req, res, true);
    const analytics = loadAnalytics();

    const hidden = new Set(analytics.hiddenRemoteIds);
    if (hidden.has(modId)) {
      return res.status(404).send('File not found.');
    }

    const tbRel =
      analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
        ? analytics.teraboxReleases[modId]
        : null;

    if (tbRel && typeof tbRel === 'object') {
      const attachments = Array.isArray(tbRel.attachments)
        ? tbRel.attachments.filter((a) => a && a.id && (a.fsId || a.remoteId))
        : [];
      const primaryActive = !(Boolean(tbRel.primaryRemoved) && attachments.length > 0);
      let chosenFile = null;

      if (requestedFileId && requestedFileId !== 'primary') {
        chosenFile = attachments.find((a) => String(a.id) === requestedFileId) || null;
      } else if (!requestedFileId && !primaryActive && attachments[0]) {
        chosenFile = attachments[0];
      } else if ((!requestedFileId || requestedFileId === 'primary') && primaryActive) {
        chosenFile = {
          storage: 'TERABOX_CLOUD',
          fsId: tbRel.fsId,
          remotePath: tbRel.remotePath,
          originalName: tbRel.originalName || modId,
        };
      }

      if (!chosenFile) {
        return res.status(404).send('File not found.');
      }

      if (chosenFile.storage === 'TERABOX_CLOUD' || chosenFile.fsId) {
        const cfg = getEffectiveTeraBoxConfig();
        if (!cfg) {
          return res.status(503).send('TeraBox Cloud Storage is not connected.');
        }
        const dlink = await resolveTeraBoxDlink(cfg, chosenFile.fsId, chosenFile.remotePath);
        recordReleaseDownload(modId, deviceTokens);
        await streamTeraBoxDownloadToClient(req, res, dlink, cfg, chosenFile.originalName || 'download.bin');
        return undefined;
      }

      const remoteRaw = await fetchRemoteObjects();
      const remoteItem = remoteRaw.find((o) => o && String(o.id) === String(chosenFile.remoteId));
      if (!remoteItem || isCoverStorageObject(remoteItem)) {
        return res.status(404).send('File not found.');
      }
      const remoteDownloadPath = remoteItem.fullPublicUrl || remoteItem.presignedUrl || remoteItem.publicUrl || '';
      const rawUrl = remoteDownloadPath.startsWith('http')
        ? remoteDownloadPath
        : remoteItem._safeBase + remoteDownloadPath;
      if (!isSafeHref(rawUrl)) {
        return res.status(400).send('Invalid remote download link.');
      }
      recordReleaseDownload(modId, deviceTokens);
      return res.redirect(302, rawUrl);
    }

    const gdRel =
      analytics.googleDriveReleases && typeof analytics.googleDriveReleases === 'object'
        ? analytics.googleDriveReleases[modId]
        : null;

    if (gdRel && typeof gdRel === 'object') {
      const attachments = Array.isArray(gdRel.attachments)
        ? gdRel.attachments.filter((a) => a && a.id && (a.driveFileId || a.fsId || a.remoteId))
        : [];
      const primaryActive = !(Boolean(gdRel.primaryRemoved) && attachments.length > 0);
      let chosenFile = null;

      if (requestedFileId && requestedFileId !== 'primary') {
        chosenFile = attachments.find((a) => String(a.id) === requestedFileId) || null;
      } else if (!requestedFileId && !primaryActive && attachments[0]) {
        chosenFile = attachments[0];
      } else if ((!requestedFileId || requestedFileId === 'primary') && primaryActive) {
        chosenFile = {
          storage: 'GOOGLE_DRIVE',
          driveFileId: gdRel.driveFileId,
          originalName: gdRel.originalName || modId,
        };
      }

      if (!chosenFile) {
        return res.status(404).send('File not found.');
      }

      if (chosenFile.storage === 'GOOGLE_DRIVE' || chosenFile.driveFileId) {
        recordReleaseDownload(modId, deviceTokens);
        await streamGoogleDriveDownloadToClient(
          req,
          res,
          chosenFile.driveFileId,
          chosenFile.originalName || 'download.bin',
          { accessToken: getGoogleAccessTokenFromReq(req) }
        );
        return undefined;
      }

      if (chosenFile.storage === 'TERABOX_CLOUD' || chosenFile.fsId) {
        const cfg = getEffectiveTeraBoxConfig();
        if (!cfg) return res.status(503).send('TeraBox Cloud Storage is not connected.');
        const dlink = await resolveTeraBoxDlink(cfg, chosenFile.fsId, chosenFile.remotePath);
        recordReleaseDownload(modId, deviceTokens);
        await streamTeraBoxDownloadToClient(req, res, dlink, cfg, chosenFile.originalName || 'download.bin');
        return undefined;
      }

      const remoteRaw = await fetchRemoteObjects();
      const remoteItem = remoteRaw.find((o) => o && String(o.id) === String(chosenFile.remoteId));
      if (!remoteItem || isCoverStorageObject(remoteItem)) return res.status(404).send('File not found.');
      const remoteDownloadPath = remoteItem.fullPublicUrl || remoteItem.presignedUrl || remoteItem.publicUrl || '';
      const rawUrl = remoteDownloadPath.startsWith('http')
        ? remoteDownloadPath
        : remoteItem._safeBase + remoteDownloadPath;
      if (!isSafeHref(rawUrl)) return res.status(400).send('Invalid remote download link.');
      recordReleaseDownload(modId, deviceTokens);
      return res.redirect(302, rawUrl);
    }

    const overlay = analytics.remoteMeta[modId] || {};
    const attachments = Array.isArray(overlay.attachments)
      ? overlay.attachments.filter((a) => a && a.id && (a.remoteId || a.fsId || a.driveFileId))
      : [];
    const primaryActive = !(Boolean(overlay.primaryRemoved) && attachments.length > 0);

    let targetAtt = null;
    let targetRemoteId = '';
    if (requestedFileId && requestedFileId !== 'primary') {
      const att = attachments.find((a) => String(a.id) === requestedFileId);
      if (att) {
        targetAtt = att;
        targetRemoteId = String(att.remoteId || '');
      }
    } else if (!requestedFileId && !primaryActive && attachments[0]) {
      targetAtt = attachments[0];
      targetRemoteId = String(attachments[0].remoteId || '');
    } else if ((!requestedFileId || requestedFileId === 'primary') && primaryActive) {
      targetRemoteId = modId;
    }

    if (targetAtt && (targetAtt.storage === 'GOOGLE_DRIVE' || targetAtt.driveFileId)) {
      recordReleaseDownload(modId, deviceTokens);
      await streamGoogleDriveDownloadToClient(
        req,
        res,
        targetAtt.driveFileId,
        targetAtt.originalName || 'download.bin',
        { accessToken: getGoogleAccessTokenFromReq(req) }
      );
      return undefined;
    }

    if (targetAtt && (targetAtt.storage === 'TERABOX_CLOUD' || targetAtt.fsId)) {
      const cfg = getEffectiveTeraBoxConfig();
      if (!cfg) {
        return res.status(503).send('TeraBox Cloud Storage is not connected.');
      }
      const dlink = await resolveTeraBoxDlink(cfg, targetAtt.fsId, targetAtt.remotePath);
      recordReleaseDownload(modId, deviceTokens);
      await streamTeraBoxDownloadToClient(req, res, dlink, cfg, targetAtt.originalName || 'download.bin');
      return undefined;
    }

    if (!targetRemoteId) {
      return res.status(404).send('File not found.');
    }

    const remoteRaw = await fetchRemoteObjects();
    const remoteItem = remoteRaw.find((o) => o && String(o.id) === targetRemoteId);
    if (!remoteItem || isCoverStorageObject(remoteItem)) {
      return res.status(404).send('File not found.');
    }
    const remoteDownloadPath = remoteItem.fullPublicUrl || remoteItem.presignedUrl || remoteItem.publicUrl || '';
    const rawUrl = remoteDownloadPath.startsWith('http')
      ? remoteDownloadPath
      : remoteItem._safeBase + remoteDownloadPath;
    if (!isSafeHref(rawUrl)) {
      return res.status(400).send('Invalid remote download link.');
    }
    recordReleaseDownload(modId, deviceTokens);
    return res.redirect(302, rawUrl);
  } catch {
    if (!res.headersSent) {
      return res.status(500).send('Download error.');
    }
    return undefined;
  }
}

app.get('/download/:id', handleDownloadRequest);
app.get('/download/:id/:fileId', handleDownloadRequest);

app.get('/share/:id', async (req, res) => {
  try {
    const modId = String(req.params.id || '').trim();
    const deviceTokens = getDeviceTokens(req, res, true);
    const { merged } = await getMergedMods(deviceTokens, false);
    const mod = merged.find((m) => m.id === modId);
    if (!mod) {
      return res.status(404).send('Shared file not found.');
    }

    const catLabel = categoryDisplayLabel(mod.category);
    const lovedClass = mod.lovedByDevice ? 'btn btn-love is-loved' : 'btn btn-love';
    const loveLabel = mod.lovedByDevice ? 'Loved' : 'Love';
    const hasPhoto = Boolean(mod.photoUrl);
    const hasVideo = Boolean(mod.videoUrl && isSafeHref(mod.videoUrl));
    const coverAspectAttr = mod.photoWidth > 0 && mod.photoHeight > 0
      ? ` style="aspect-ratio:${Math.round(mod.photoWidth)} / ${Math.round(mod.photoHeight)};"`
      : '';
    const releaseFiles = Array.isArray(mod.files) && mod.files.length > 0
      ? mod.files
      : [{ id: 'primary', originalName: mod.originalName, label: '', sizeBytes: mod.sizeBytes, downloadUrl: mod.downloadUrl }];
    const isMultiFile = releaseFiles.length > 1;
    const filesHtml = isMultiFile
      ? `<div class="share-files-list" aria-label="Downloadable files">${releaseFiles.map((f, idx) => {
          const displayTitle = f.label ? f.label : f.originalName;
          const showSubName = Boolean(f.label && f.label !== f.originalName);
          return `<div class="share-file-row">
            <div class="share-file-info">
              <div class="share-file-name">${escapeHtml(displayTitle)}</div>
              <div class="share-file-meta mono tabular">${showSubName ? `${escapeHtml(f.originalName)} · ` : ''}${escapeHtml(formatBytes(f.sizeBytes))}</div>
            </div>
            <a class="btn btn-primary share-file-dl" href="${escapeHtml(f.downloadUrl)}" data-mod-id="${escapeHtml(mod.id)}" data-share-dl-btn="true" download aria-label="Download file ${idx + 1}: ${escapeHtml(displayTitle)}">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              <span>Download</span>
            </a>
          </div>`;
        }).join('')}</div>`
      : '';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(mod.title)} — ${escapeHtml(SITE_NAME)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;700&family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body class="share-body">
  <main class="share-shell">
    <a class="share-back" href="/">Back to ${escapeHtml(SITE_NAME)} Store</a>
    <article class="share-card${hasPhoto ? ' has-cover' : ''}">
      ${hasPhoto ? `<div class="share-cover-wrap"${coverAspectAttr}><img id="share-cover-img" class="share-cover-img" src="${escapeHtml(mod.photoUrl)}" alt="${escapeHtml(mod.title)}" referrerpolicy="no-referrer" /><div class="mod-art-scrim"></div><span class="share-cover-kicker mono">${escapeHtml(catLabel)} · v${escapeHtml(mod.version)}</span></div>` : ''}
      <div class="share-card-inner">
        ${!hasPhoto ? `<div class="share-icon share-icon-${escapeHtml(mod.category)}">${escapeHtml(catLabel)}</div>` : ''}
        <h1 class="share-title">${escapeHtml(mod.title)}</h1>
        <p class="share-filename mono">${isMultiFile ? `${releaseFiles.length} attached files` : escapeHtml(mod.originalName)}</p>
        ${mod.owner ? `<p class="share-owner">By ${escapeHtml(mod.owner)}</p>` : ''}
        ${mod.description ? `<p class="share-desc">${escapeHtml(mod.description)}</p>` : ''}
        <div class="share-meta mono tabular">
          <span>${escapeHtml(catLabel)}</span>
          <span aria-hidden="true">·</span>
          <span>v${escapeHtml(mod.version)}</span>
          ${isMultiFile ? `<span aria-hidden="true">·</span><span>${releaseFiles.length} files</span>` : ''}
          <span aria-hidden="true">·</span>
          <span>${escapeHtml(formatBytes(mod.sizeBytes))}</span>
        </div>
        <div class="share-stats mono tabular">
          <div>
            <span class="share-stat-label">Loves</span>
            <strong id="share-love-count">${mod.loveCount}</strong>
          </div>
          <div>
            <span class="share-stat-label">Downloads</span>
            <strong id="share-dl-count">${mod.downloadCount}</strong>
          </div>
        </div>
        ${hasVideo ? `<a class="btn btn-video share-video-btn" href="${escapeHtml(mod.videoUrl)}" target="_blank" rel="noopener noreferrer"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg><span>Watch Video</span></a>` : ''}
        ${filesHtml}
        <div class="share-actions${isMultiFile ? ' is-single' : ''}">
          <button id="share-love-btn" class="${lovedClass}" type="button" data-mod-id="${escapeHtml(mod.id)}" data-loved="${mod.lovedByDevice ? 'true' : 'false'}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="${mod.lovedByDevice ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>
            <span id="share-love-label">${loveLabel}</span>
          </button>
          ${!isMultiFile ? `<a id="share-dl-btn" class="btn btn-primary" href="${escapeHtml(releaseFiles[0].downloadUrl)}" data-mod-id="${escapeHtml(mod.id)}" data-share-dl-btn="true" download>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            <span>Download (${escapeHtml(formatBytes(releaseFiles[0].sizeBytes))})</span>
          </a>` : ''}
        </div>
        <p id="share-feedback" class="share-feedback" role="status" aria-live="polite"></p>
        <p class="share-note">Each device counts once for Love and once for Download. Repeat downloads remain available anytime.</p>
      </div>
    </article>
  </main>
  <script src="/share.js"></script>
</body>
</html>`);
  } catch {
    return res.status(500).send('Unable to render share page.');
  }
});

// ========================
// Admin Auth Routes
// ========================

app.get('/api/admin/auth-state', async (req, res) => {
  await hydrateCloudState(false);
  const info = getAuthModeInfo();
  const session = getValidSession(req);
  res.json({
    ok: true,
    siteName: SITE_NAME,
    configured: info.configured,
    mode: info.mode,
    authenticated: Boolean(session),
    email: session ? session.email : null,
  });
});

app.post('/api/admin/setup', async (req, res) => {
  await hydrateCloudState(false);
  const envCreds = getEnvAdminCredentials();
  if (envCreds) {
    return res.status(409).json({
      ok: false,
      error: 'Admin credentials are already configured via environment variables.',
    });
  }
  const existing = loadClaimedAdmin();
  if (existing) {
    return res.status(409).json({
      ok: false,
      error: 'Admin account has already been claimed. Please sign in.',
    });
  }

  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ ok: false, error: 'Enter a valid admin email address.' });
  }
  if (password.length < 8) {
    return res.status(400).json({ ok: false, error: 'Password must be at least 8 characters.' });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const passwordHash = hashPasswordScrypt(password, salt);
  claimedAdminState = {
    email,
    salt,
    passwordHash,
    claimedAt: new Date().toISOString(),
  };

  const token = createSession(email);
  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) {
    try {
      await persistCloudAuthNow();
    } catch {
      claimedAdminState = null;
      deleteSessionByToken(token);
      return res.status(503).json({
        ok: false,
        error: 'Could not save admin account to DarkRed Cloud DB. Check DARKRED_DB_URL and retry.',
      });
    }
  }
  setAdminSessionCookie(req, res, token);
  return res.status(201).json({ ok: true, token, email, mode: 'claimed' });
});

app.post('/api/admin/login', async (req, res) => {
  await hydrateCloudState(false);
  const ip = getClientIp(req);
  if (isLoginRateLimited(ip)) {
    return res.status(429).json({ ok: false, error: 'Too many sign-in attempts. Please wait 15 minutes.' });
  }

  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) {
    return res.status(400).json({ ok: false, error: 'Email and password are required.' });
  }

  const envCreds = getEnvAdminCredentials();
  if (envCreds) {
    const emailOk = timingSafeTextEqual(email, envCreds.email);
    const passOk = timingSafeTextEqual(password, envCreds.password);
    if (!emailOk || !passOk) {
      recordFailedLogin(ip);
      return res.status(401).json({ ok: false, error: 'Invalid admin email or password.' });
    }
    clearFailedLogin(ip);
    const token = createSession(envCreds.email);
    await persistCloudAuthNow().catch(() => false);
    setAdminSessionCookie(req, res, token);
    return res.json({ ok: true, token, email: envCreds.email, mode: 'env' });
  }

  const claimed = loadClaimedAdmin();
  if (!claimed) {
    return res.status(409).json({ ok: false, error: 'No admin account configured yet. Complete setup first.' });
  }

  const emailOk = timingSafeTextEqual(email, claimed.email);
  const passOk = verifyPasswordScrypt(password, claimed.salt, claimed.passwordHash);
  if (!emailOk || !passOk) {
    recordFailedLogin(ip);
    return res.status(401).json({ ok: false, error: 'Invalid admin email or password.' });
  }

  clearFailedLogin(ip);
  const token = createSession(claimed.email);
  await persistCloudAuthNow().catch(() => false);
  setAdminSessionCookie(req, res, token);
  return res.json({ ok: true, token, email: claimed.email, mode: 'claimed' });
});

app.post('/api/admin/logout', async (req, res) => {
  await hydrateCloudState(false);
  const bearer = getBearerToken(req);
  const cookieToken = getCookieAdminToken(req);
  if (!bearer && cookieToken && !isSameOriginMutationAllowed(req)) {
    return res.status(403).json({ ok: false, error: 'Cross-origin request rejected.' });
  }
  if (bearer) deleteSessionByToken(bearer);
  if (cookieToken) deleteSessionByToken(cookieToken);
  await persistCloudAuthNow().catch(() => false);
  clearAdminSessionCookie(req, res);
  return res.json({ ok: true });
});

// ========================
// Protected Admin Routes
// ========================

function buildSafeTeraBoxSummary() {
  const cfg = getEffectiveTeraBoxConfig();
  const oauthConfigured = Boolean(TERABOX_CLIENT_ID && TERABOX_CLIENT_SECRET && TERABOX_PRIVATE_SECRET);
  if (!cfg) {
    return {
      connected: false,
      mode: '',
      domain: TERABOX_DEFAULT_DOMAIN,
      folder: TERABOX_DEFAULT_FOLDER,
      accountLabel: '',
      quota: null,
      connectedAt: '',
      fromEnv: false,
      oauthConfigured,
    };
  }
  return {
    connected: true,
    mode: cfg.mode || 'cookie',
    domain: cfg.domain || TERABOX_DEFAULT_DOMAIN,
    folder: cfg.folder || TERABOX_DEFAULT_FOLDER,
    accountLabel: cfg.accountLabel || cfg.domain || TERABOX_DEFAULT_DOMAIN,
    quota: cfg.quota || null,
    connectedAt: cfg.connectedAt || '',
    fromEnv: Boolean(cfg.fromEnv),
    oauthConfigured,
  };
}

function buildSafeGoogleDriveSummary() {
  const cfg = googleDriveConfigState;
  const available = Boolean(FIREBASE_WEB_CONFIG && FIREBASE_WEB_CONFIG.apiKey);
  if (!cfg || !cfg.folderId) {
    return {
      connected: false,
      available,
      email: '',
      displayName: '',
      folderName: GOOGLE_DRIVE_DEFAULT_FOLDER,
      folderId: '',
      quota: null,
      connectedAt: '',
    };
  }
  return {
    connected: true,
    available,
    email: cfg.email || '',
    displayName: cfg.displayName || cfg.email || 'Google Drive',
    folderName: cfg.folderName || GOOGLE_DRIVE_DEFAULT_FOLDER,
    folderId: cfg.folderId,
    quota: cfg.quota || null,
    connectedAt: cfg.connectedAt || '',
  };
}

app.get('/api/admin/stats', requireAdmin, async (_req, res) => {
  try {
    const [{ merged, analytics, localCount, remoteCount, teraboxCount, googleDriveCount }, remote] = await Promise.all([
      getMergedMods(null, true),
      checkRemoteConnection(),
    ]);
    const summary = buildSummary(merged, analytics);
    const activeProvider = getEffectiveStorageProvider();
    return res.json({
      ok: true,
      siteName: SITE_NAME,
      storageMode:
        activeProvider === 'GOOGLE_DRIVE'
          ? 'GOOGLE_DRIVE'
          : activeProvider === 'TERABOX_CLOUD'
            ? 'TERABOX_CLOUD'
            : 'DARKRED_NATIVE_S3_ONLY',
      activeStorageProvider: activeProvider,
      summary,
      localCount,
      remoteCount,
      teraboxCount,
      googleDriveCount,
      hostedUrl: DARKRED_HOSTED_URL,
      hasDbUrl: Boolean(DARKRED_DB_URL),
      authMode: getAuthModeInfo().mode,
      remote,
      terabox: buildSafeTeraBoxSummary(),
      googleDrive: buildSafeGoogleDriveSummary(),
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to load admin statistics.' });
  }
});

app.get('/api/admin/events', requireAdmin, (req, res) => {
  attachSseStream(req, res, adminSseClients, MAX_ADMIN_SSE_CLIENTS);
});

app.get('/api/admin/mods', requireAdmin, async (_req, res) => {
  try {
    const { merged, analytics } = await getMergedMods(null, true);
    return res.json({ ok: true, mods: merged, summary: buildSummary(merged, analytics) });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to load admin mods.' });
  }
});

app.post('/api/admin/releases', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);

    const requestedStorage = String(req.body?.storage || getEffectiveStorageProvider()).trim().toUpperCase();
    const isGoogleDriveRelease = requestedStorage === 'GOOGLE_DRIVE';
    const isTeraBoxRelease = requestedStorage === 'TERABOX_CLOUD';

    if (isGoogleDriveRelease) {
      if (!googleDriveConfigState || !googleDriveConfigState.folderId) {
        return res.status(503).json({
          ok: false,
          error: 'Google Drive is not connected.',
        });
      }
    } else if (isTeraBoxRelease) {
      if (!getEffectiveTeraBoxConfig()) {
        return res.status(503).json({
          ok: false,
          error: 'TeraBox Cloud Storage is not connected.',
        });
      }
    } else if (!DARKRED_HOSTED_URL || !DARKRED_DB_URL) {
      return res.status(503).json({
        ok: false,
        error: 'DarkRed Cloud Native S3 (DARKRED_DB_URL) is not connected. Local Render storage is disabled.',
      });
    }

    const primaryRemoteId = String(req.body?.primaryRemoteId || '').trim();
    const originalName = path.basename(String(req.body?.originalName || '').trim() || 'file.bin');
    if (!primaryRemoteId) {
      return res.status(400).json({ ok: false, error: 'Missing primary cloud file ID.' });
    }

    const rawVideo = typeof req.body?.videoUrl === 'string' ? req.body.videoUrl : '';
    const videoCheck = cleanYouTubeUrl(rawVideo);
    if (!videoCheck.valid) {
      return res.status(400).json({ ok: false, error: 'Enter a valid YouTube link (youtube.com or youtu.be).' });
    }

    const rawCategory = String(req.body?.category ?? '').trim().toLowerCase();
    if (rawCategory && !ALLOWED_CATEGORIES.has(rawCategory)) {
      return res.status(400).json({ ok: false, error: 'Choose a valid category: Mod, XAPK, APK, ZIP, or LUA.' });
    }

    const photoUrl = sanitizeCloudPhotoUrl(req.body?.photoUrl);
    const photoWidth = photoUrl ? sanitizeDimension(req.body?.photoWidth) : 0;
    const photoHeight = photoUrl ? sanitizeDimension(req.body?.photoHeight) : 0;

    const rawAtts = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
    const attachments = [];
    const childRemoteIds = [];
    const nowIso = new Date().toISOString();

    for (const rawAtt of rawAtts) {
      if (!rawAtt || typeof rawAtt !== 'object') continue;
      const attStorage =
        rawAtt.storage === 'GOOGLE_DRIVE' || rawAtt.driveFileId
          ? 'GOOGLE_DRIVE'
          : rawAtt.storage === 'TERABOX_CLOUD' || rawAtt.fsId
            ? 'TERABOX_CLOUD'
            : 'DARKRED_DB_URL';
      const childId = String(
        rawAtt.remoteId ||
          rawAtt.id ||
          (rawAtt.driveFileId ? 'gd-' + rawAtt.driveFileId : rawAtt.fsId ? 'tb-' + rawAtt.fsId : '')
      ).trim();
      if (!childId || childId === primaryRemoteId) continue;
      const attId = 'att-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
      const attObj = {
        id: attId,
        originalName: path.basename(String(rawAtt.originalName || 'file.bin').trim() || 'file.bin'),
        label: cleanFileLabel(rawAtt.label),
        sizeBytes: Math.max(0, Number(rawAtt.sizeBytes) || 0),
        storage: attStorage,
        remoteId: childId,
        sha256: String(rawAtt.sha256 || rawAtt.md5 || '').trim().slice(0, 128),
        uploadedAt: String(rawAtt.uploadedAt || nowIso),
      };
      if (attStorage === 'GOOGLE_DRIVE') {
        attObj.driveFileId = String(rawAtt.driveFileId || childId.replace(/^gd-/, '')).trim();
        attObj.md5 = String(rawAtt.md5 || rawAtt.sha256 || '').trim().slice(0, 128);
      } else if (attStorage === 'TERABOX_CLOUD') {
        attObj.fsId = String(rawAtt.fsId || childId.replace(/^tb-/, '')).trim();
        attObj.remotePath = String(rawAtt.remotePath || '').trim();
        attObj.md5 = String(rawAtt.md5 || rawAtt.sha256 || '').trim().slice(0, 128);
      }
      attachments.push(attObj);
      childRemoteIds.push(childId);
    }

    const analytics = loadAnalytics();
    analytics.hiddenRemoteIds = analytics.hiddenRemoteIds.filter((id) => id !== primaryRemoteId);
    for (const childId of childRemoteIds) {
      if (!analytics.hiddenRemoteIds.includes(childId)) {
        analytics.hiddenRemoteIds.push(childId);
      }
    }

    const category = rawCategory ? rawCategory : detectCategory(originalName, '');

    if (isGoogleDriveRelease) {
      if (!analytics.googleDriveReleases || typeof analytics.googleDriveReleases !== 'object') {
        analytics.googleDriveReleases = {};
      }
      analytics.googleDriveReleases[primaryRemoteId] = {
        id: primaryRemoteId,
        driveFileId: String(req.body?.driveFileId || primaryRemoteId.replace(/^gd-/, '')).trim(),
        originalName,
        sizeBytes: Math.max(0, Number(req.body?.sizeBytes) || 0),
        md5: String(req.body?.md5 || req.body?.sha256 || '').trim().slice(0, 128),
        title: cleanDisplayTitle(req.body?.title, originalName),
        version: cleanVersion(req.body?.version),
        category,
        description: cleanDescription(req.body?.description),
        owner: cleanOwner(req.body?.owner),
        videoUrl: videoCheck.url,
        photoUrl,
        photoWidth,
        photoHeight,
        primaryLabel: cleanFileLabel(req.body?.primaryLabel),
        primaryRemoved: false,
        attachments,
        uploadedAt: String(req.body?.uploadedAt || nowIso),
        storage: 'GOOGLE_DRIVE',
      };
    } else if (isTeraBoxRelease) {
      if (!analytics.teraboxReleases || typeof analytics.teraboxReleases !== 'object') {
        analytics.teraboxReleases = {};
      }
      analytics.teraboxReleases[primaryRemoteId] = {
        id: primaryRemoteId,
        fsId: String(req.body?.fsId || primaryRemoteId.replace(/^tb-/, '')).trim(),
        remotePath: String(req.body?.remotePath || '').trim(),
        originalName,
        sizeBytes: Math.max(0, Number(req.body?.sizeBytes) || 0),
        md5: String(req.body?.md5 || req.body?.sha256 || '').trim().slice(0, 128),
        title: cleanDisplayTitle(req.body?.title, originalName),
        version: cleanVersion(req.body?.version),
        category,
        description: cleanDescription(req.body?.description),
        owner: cleanOwner(req.body?.owner),
        videoUrl: videoCheck.url,
        photoUrl,
        photoWidth,
        photoHeight,
        primaryLabel: cleanFileLabel(req.body?.primaryLabel),
        primaryRemoved: false,
        attachments,
        uploadedAt: String(req.body?.uploadedAt || nowIso),
        storage: 'TERABOX_CLOUD',
      };
    } else {
      analytics.remoteMeta[primaryRemoteId] = {
        title: cleanDisplayTitle(req.body?.title, originalName),
        version: cleanVersion(req.body?.version),
        category,
        description: cleanDescription(req.body?.description),
        owner: cleanOwner(req.body?.owner),
        videoUrl: videoCheck.url,
        photoUrl,
        photoWidth,
        photoHeight,
        primaryLabel: cleanFileLabel(req.body?.primaryLabel),
        primaryRemoved: false,
        attachments,
      };
    }
    knownVisibleModIds.add(primaryRemoteId);

    try {
      await persistCloudStateNow();
      if (isGoogleDriveRelease) {
        const gToken = getGoogleAccessTokenFromReq(req);
        if (gToken) await saveGoogleDriveManifestStandalone(gToken);
      }
    } catch (err) {
      return res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to save release metadata to cloud database.',
      });
    }

    broadcastCatalogUpdate('upload', primaryRemoteId);
    return res.status(201).json({
      ok: true,
      mode: isGoogleDriveRelease ? 'GOOGLE_DRIVE' : isTeraBoxRelease ? 'TERABOX_CLOUD' : 'DARKRED_DB_URL',
      id: primaryRemoteId,
      category,
      photoUrl,
      photoWidth,
      photoHeight,
      fileCount: 1 + attachments.length,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to save release.' });
  }
});

app.post('/api/admin/mods/:id/attachments', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);

    const parentModId = String(req.params.id || '').trim();
    if (!parentModId) {
      return res.status(400).json({ ok: false, error: 'Invalid release id.' });
    }

    const attStorage =
      req.body?.storage === 'GOOGLE_DRIVE' || req.body?.driveFileId
        ? 'GOOGLE_DRIVE'
        : req.body?.storage === 'TERABOX_CLOUD' || req.body?.fsId
          ? 'TERABOX_CLOUD'
          : 'DARKRED_DB_URL';
    const childRemoteId = String(
      req.body?.remoteId ||
        (req.body?.driveFileId ? 'gd-' + req.body.driveFileId : req.body?.fsId ? 'tb-' + req.body.fsId : '')
    ).trim();
    const originalName = path.basename(String(req.body?.originalName || '').trim() || 'file.bin');
    if (!childRemoteId) {
      return res.status(400).json({ ok: false, error: 'Missing cloud file ID.' });
    }
    if (childRemoteId === parentModId) {
      return res.status(400).json({ ok: false, error: 'Attachment ID cannot match parent release ID.' });
    }

    const analytics = loadAnalytics();
    const hidden = new Set(analytics.hiddenRemoteIds);
    const gdParent =
      analytics.googleDriveReleases && typeof analytics.googleDriveReleases === 'object'
        ? analytics.googleDriveReleases[parentModId]
        : null;
    const tbParent =
      analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
        ? analytics.teraboxReleases[parentModId]
        : null;

    let parentExists = !hidden.has(parentModId) && (Boolean(gdParent) || Boolean(tbParent) || knownVisibleModIds.has(parentModId));
    if (!parentExists && !hidden.has(parentModId) && DARKRED_HOSTED_URL && DARKRED_DB_URL) {
      const remoteRaw = await fetchRemoteObjects();
      parentExists = remoteRaw.some((o) => o && String(o.id) === parentModId && !isCoverStorageObject(o));
    }
    if (!parentExists) {
      return res.status(404).json({ ok: false, error: 'Parent release not found in cloud storage.' });
    }

    if (!gdParent && !tbParent && (!DARKRED_HOSTED_URL || !DARKRED_DB_URL)) {
      return res.status(503).json({
        ok: false,
        error: 'DarkRed Cloud DB is not connected.',
      });
    }

    const attId = 'att-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
    const uploadedAt = String(req.body?.uploadedAt || new Date().toISOString());
    const attachment = {
      id: attId,
      originalName,
      label: cleanFileLabel(req.body?.label),
      sizeBytes: Math.max(0, Number(req.body?.sizeBytes) || 0),
      storage: attStorage,
      remoteId: childRemoteId,
      sha256: String(req.body?.sha256 || req.body?.md5 || '').trim().slice(0, 128),
      uploadedAt,
    };
    if (attStorage === 'GOOGLE_DRIVE') {
      attachment.driveFileId = String(req.body?.driveFileId || childRemoteId.replace(/^gd-/, '')).trim();
      attachment.md5 = String(req.body?.md5 || req.body?.sha256 || '').trim().slice(0, 128);
    } else if (attStorage === 'TERABOX_CLOUD') {
      attachment.fsId = String(req.body?.fsId || childRemoteId.replace(/^tb-/, '')).trim();
      attachment.remotePath = String(req.body?.remotePath || '').trim();
      attachment.md5 = String(req.body?.md5 || req.body?.sha256 || '').trim().slice(0, 128);
    }

    if (!analytics.hiddenRemoteIds.includes(childRemoteId)) {
      analytics.hiddenRemoteIds.push(childRemoteId);
    }

    if (gdParent) {
      const existingAtts = Array.isArray(gdParent.attachments) ? gdParent.attachments : [];
      gdParent.attachments = [...existingAtts, attachment];
    } else if (tbParent) {
      const existingAtts = Array.isArray(tbParent.attachments) ? tbParent.attachments : [];
      tbParent.attachments = [...existingAtts, attachment];
    } else {
      const existingOverlay = analytics.remoteMeta[parentModId] || {};
      const existingAtts = Array.isArray(existingOverlay.attachments) ? existingOverlay.attachments : [];
      analytics.remoteMeta[parentModId] = {
        ...existingOverlay,
        attachments: [...existingAtts, attachment],
      };
    }

    try {
      await persistCloudStateNow();
      if (gdParent) {
        const gToken = getGoogleAccessTokenFromReq(req);
        if (gToken) await saveGoogleDriveManifestStandalone(gToken);
      }
    } catch (err) {
      return res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to save attachment to cloud database.',
      });
    }

    broadcastCatalogUpdate('edit', parentModId);
    return res.status(201).json({
      ok: true,
      mode: attStorage,
      parentModId,
      attachment: {
        id: attachment.id,
        originalName: attachment.originalName,
        label: attachment.label,
        sizeBytes: attachment.sizeBytes,
        storage: attStorage,
        downloadUrl: '/download/' + encodeURIComponent(parentModId) + '/' + encodeURIComponent(attachment.id),
        uploadedAt: attachment.uploadedAt,
      },
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to attach file.' });
  }
});

app.put('/api/admin/mods/:id', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);

    const modId = String(req.params.id || '').trim();
    if (!modId) return res.status(400).json({ ok: false, error: 'Invalid mod id.' });

    const analytics = loadAnalytics();
    const gdRel =
      analytics.googleDriveReleases && typeof analytics.googleDriveReleases === 'object'
        ? analytics.googleDriveReleases[modId]
        : null;
    const tbRel =
      analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
        ? analytics.teraboxReleases[modId]
        : null;

    if (!gdRel && !tbRel && (!DARKRED_HOSTED_URL || !DARKRED_DB_URL)) {
      return res.status(503).json({
        ok: false,
        error: 'DarkRed Cloud Native S3 (DARKRED_DB_URL) is not connected. Local Render storage is disabled.',
      });
    }

    const rawVideo = typeof req.body?.videoUrl === 'string' ? req.body.videoUrl : '';
    const videoCheck = cleanYouTubeUrl(rawVideo);
    if (!videoCheck.valid) {
      return res.status(400).json({ ok: false, error: 'Enter a valid YouTube link (youtube.com or youtu.be).' });
    }

    const rawCategory = String(req.body?.category ?? '').trim().toLowerCase();
    if (rawCategory && !ALLOWED_CATEGORIES.has(rawCategory)) {
      return res.status(400).json({ ok: false, error: 'Choose a valid category: Mod, XAPK, APK, ZIP, or LUA.' });
    }

    let fileUpdates = null;
    if (req.body?.fileUpdates && typeof req.body.fileUpdates === 'object') {
      fileUpdates = req.body.fileUpdates;
    } else if (typeof req.body?.fileUpdates === 'string' && req.body.fileUpdates.trim()) {
      try {
        const parsed = JSON.parse(req.body.fileUpdates);
        if (parsed && typeof parsed === 'object') fileUpdates = parsed;
      } catch {
        return res.status(400).json({ ok: false, error: 'Invalid file update payload.' });
      }
    }

    const removeIds = new Set(
      fileUpdates && Array.isArray(fileUpdates.removeFileIds)
        ? fileUpdates.removeFileIds.map((x) => String(x || '').trim()).filter(Boolean)
        : []
    );
    const labelMap = fileUpdates && fileUpdates.labels && typeof fileUpdates.labels === 'object'
      ? fileUpdates.labels
      : {};

    const existingRecord = gdRel || tbRel || analytics.remoteMeta[modId] || {};
    const currentAtts = Array.isArray(existingRecord.attachments)
      ? existingRecord.attachments.filter((a) => a && a.id && (a.remoteId || a.fsId || a.driveFileId))
      : [];

    if (removeIds.size > 0) {
      const primaryWillStay = !Boolean(existingRecord.primaryRemoved) && !removeIds.has('primary');
      const remainingAtts = currentAtts.filter((a) => !removeIds.has(String(a.id)));
      if (!primaryWillStay && remainingAtts.length === 0) {
        return res.status(400).json({ ok: false, error: 'A release must keep at least one file.' });
      }
    }

    const removePhoto = req.body?.removePhoto === true || String(req.body?.removePhoto || '').toLowerCase() === 'true';
    const incomingPhotoUrl = sanitizeCloudPhotoUrl(req.body?.photoUrl);
    const oldPhotoUrl = sanitizeCloudPhotoUrl(existingRecord.photoUrl);
    const nextPhotoUrl = incomingPhotoUrl ? incomingPhotoUrl : (removePhoto ? '' : oldPhotoUrl);
    const nextPhotoWidth = incomingPhotoUrl
      ? sanitizeDimension(req.body?.photoWidth)
      : (removePhoto ? 0 : sanitizeDimension(existingRecord.photoWidth));
    const nextPhotoHeight = incomingPhotoUrl
      ? sanitizeDimension(req.body?.photoHeight)
      : (removePhoto ? 0 : sanitizeDimension(existingRecord.photoHeight));

    const nextRemoteCategory = rawCategory
      ? rawCategory
      : (ALLOWED_CATEGORIES.has(existingRecord.category) ? existingRecord.category : '');

    const keptAtts = [];
    for (const att of currentAtts) {
      const attId = String(att.id);
      if (removeIds.has(attId)) {
        if (att.remoteId && !analytics.hiddenRemoteIds.includes(String(att.remoteId))) {
          analytics.hiddenRemoteIds.push(String(att.remoteId));
        }
        continue;
      }
      const nextAtt = { ...att };
      if (Object.prototype.hasOwnProperty.call(labelMap, attId)) {
        nextAtt.label = cleanFileLabel(labelMap[attId]);
      }
      keptAtts.push(nextAtt);
    }

    const nextPrimaryRemoved = Boolean(existingRecord.primaryRemoved) || (removeIds.has('primary') && keptAtts.length > 0);
    const nextPrimaryLabel = Object.prototype.hasOwnProperty.call(labelMap, 'primary')
      ? cleanFileLabel(labelMap.primary)
      : cleanFileLabel(existingRecord.primaryLabel);

    if (gdRel) {
      analytics.googleDriveReleases[modId] = {
        ...gdRel,
        title: String(req.body?.title || gdRel.title || '').trim().slice(0, 120),
        version: cleanVersion(req.body?.version ?? gdRel.version),
        category: nextRemoteCategory || detectCategory(gdRel.originalName, ''),
        description: cleanDescription(req.body?.description ?? gdRel.description),
        owner: cleanOwner(req.body?.owner ?? gdRel.owner),
        videoUrl: videoCheck.url,
        photoUrl: nextPhotoUrl,
        photoWidth: nextPhotoWidth,
        photoHeight: nextPhotoHeight,
        primaryLabel: nextPrimaryLabel,
        primaryRemoved: nextPrimaryRemoved,
        attachments: keptAtts,
      };
    } else if (tbRel) {
      analytics.teraboxReleases[modId] = {
        ...tbRel,
        title: String(req.body?.title || tbRel.title || '').trim().slice(0, 120),
        version: cleanVersion(req.body?.version ?? tbRel.version),
        category: nextRemoteCategory || detectCategory(tbRel.originalName, ''),
        description: cleanDescription(req.body?.description ?? tbRel.description),
        owner: cleanOwner(req.body?.owner ?? tbRel.owner),
        videoUrl: videoCheck.url,
        photoUrl: nextPhotoUrl,
        photoWidth: nextPhotoWidth,
        photoHeight: nextPhotoHeight,
        primaryLabel: nextPrimaryLabel,
        primaryRemoved: nextPrimaryRemoved,
        attachments: keptAtts,
      };
    } else {
      analytics.remoteMeta[modId] = {
        title: String(req.body?.title || existingRecord.title || '').trim().slice(0, 120),
        version: cleanVersion(req.body?.version ?? existingRecord.version),
        category: nextRemoteCategory,
        description: cleanDescription(req.body?.description ?? existingRecord.description),
        owner: cleanOwner(req.body?.owner ?? existingRecord.owner),
        videoUrl: videoCheck.url,
        photoUrl: nextPhotoUrl,
        photoWidth: nextPhotoWidth,
        photoHeight: nextPhotoHeight,
        primaryLabel: nextPrimaryLabel,
        primaryRemoved: nextPrimaryRemoved,
        attachments: keptAtts,
      };
    }

    try {
      await persistCloudStateNow();
      if (gdRel) {
        const gToken = getGoogleAccessTokenFromReq(req);
        if (gToken) await saveGoogleDriveManifestStandalone(gToken);
      }
    } catch (err) {
      return res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to save changes to cloud database.',
      });
    }

    broadcastCatalogUpdate('edit', modId);
    const cover = getCoverInfo(nextPhotoUrl, nextPhotoWidth, nextPhotoHeight);
    return res.json({
      ok: true,
      id: modId,
      scope: gdRel ? 'google_drive' : tbRel ? 'terabox' : 'cloud',
      category: nextRemoteCategory,
      photoUrl: cover.url,
      photoWidth: cover.width,
      photoHeight: cover.height,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to update release.' });
  }
});

app.delete('/api/admin/mods/:id', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);

    const modId = String(req.params.id || '').trim();
    if (!modId) return res.status(400).json({ ok: false, error: 'Invalid mod id.' });

    const analytics = loadAnalytics();
    const gdRel =
      analytics.googleDriveReleases && typeof analytics.googleDriveReleases === 'object'
        ? analytics.googleDriveReleases[modId]
        : null;
    const tbRel =
      analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
        ? analytics.teraboxReleases[modId]
        : null;

    if (!gdRel && !tbRel && (!DARKRED_HOSTED_URL || !DARKRED_DB_URL)) {
      return res.status(503).json({
        ok: false,
        error: 'DarkRed Cloud Native S3 (DARKRED_DB_URL) is not connected.',
      });
    }

    const gToken = getGoogleAccessTokenFromReq(req);
    const deleteDriveFiles = req.query?.deleteDriveFiles === 'true';

    if (gdRel && deleteDriveFiles && gToken) {
      const idsToDelete = [];
      if (gdRel.driveFileId) idsToDelete.push(String(gdRel.driveFileId));
      if (Array.isArray(gdRel.attachments)) {
        for (const att of gdRel.attachments) {
          if (att && att.driveFileId) idsToDelete.push(String(att.driveFileId));
        }
      }
      for (const fId of idsToDelete) {
        await deleteGoogleDriveFile(gToken, fId).catch(() => {});
      }
    }

    if (gdRel || tbRel || !analytics.hiddenRemoteIds.includes(modId)) {
      const oldRecord = gdRel || tbRel || analytics.remoteMeta[modId];
      if (oldRecord && Array.isArray(oldRecord.attachments)) {
        for (const att of oldRecord.attachments) {
          if (att && att.remoteId && !analytics.hiddenRemoteIds.includes(String(att.remoteId))) {
            analytics.hiddenRemoteIds.push(String(att.remoteId));
          }
        }
      }
      if (!analytics.hiddenRemoteIds.includes(modId)) {
        analytics.hiddenRemoteIds.push(modId);
      }
      if (gdRel) {
        delete analytics.googleDriveReleases[modId];
      }
      if (tbRel) {
        delete analytics.teraboxReleases[modId];
      }
      delete analytics.loves[modId];
      delete analytics.downloads[modId];
      delete analytics.remoteMeta[modId];
      loveIndexes.delete(modId);
      downloadIndexes.delete(modId);
      knownVisibleModIds.delete(modId);

      try {
        await persistCloudStateNow();
        if (gdRel && gToken) {
          await saveGoogleDriveManifestStandalone(gToken);
        }
      } catch (err) {
        return res.status(502).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to update cloud database.',
        });
      }
      broadcastCatalogUpdate('delete', modId);
    }
    return res.json({
      ok: true,
      deletedId: modId,
      scope: gdRel ? 'google_drive_removed' : tbRel ? 'terabox_removed' : 'cloud_hidden',
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to delete mod.' });
  }
});

app.get('/api/status', requireAdmin, async (_req, res) => {
  const remote = await checkRemoteConnection();
  const activeProvider = getEffectiveStorageProvider();
  res.json({
    ok: true,
    siteName: SITE_NAME,
    storageMode:
      activeProvider === 'GOOGLE_DRIVE'
        ? 'GOOGLE_DRIVE'
        : activeProvider === 'TERABOX_CLOUD'
          ? 'TERABOX_CLOUD'
          : 'DARKRED_NATIVE_S3_ONLY',
    activeStorageProvider: activeProvider,
    hostedUrl: DARKRED_HOSTED_URL,
    hasDbUrl: Boolean(DARKRED_DB_URL),
    localCount: 0,
    remote,
    terabox: buildSafeTeraBoxSummary(),
    googleDrive: buildSafeGoogleDriveSummary(),
  });
});

app.post('/api/connect', requireAdmin, async (req, res) => {
  const rawHostedUrl = String(req.body?.hostedUrl || DARKRED_HOSTED_URL || '').trim().replace(/\/+$/, '');
  const nextDbUrl = String(req.body?.dbUrl || DARKRED_DB_URL || '').trim();
  if (!rawHostedUrl || !nextDbUrl) {
    return res.status(400).json({ ok: false, error: 'Both DARKRED_HOSTED_URL and DARKRED_DB_URL are required.' });
  }
  try {
    const safeHostedUrl = await validateExternalUrl(rawHostedUrl);
    const r = await fetch(safeHostedUrl + '/api/hosted/connect', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DarkRed-DB-URL': nextDbUrl,
      },
      body: JSON.stringify({ dbUrl: nextDbUrl, siteName: SITE_NAME, siteOrigin: req.headers.origin || 'render-mediafire' }),
      signal: AbortSignal.timeout(7000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) {
      return res.status(r.status || 400).json({ ok: false, error: j.error || 'Connect failed' });
    }
    DARKRED_HOSTED_URL = safeHostedUrl;
    DARKRED_DB_URL = nextDbUrl;
    DEVICE_SALT = deriveDeviceSalt();
    cloudStateHydrated = false;
    await hydrateCloudState(true);
    await persistCloudAuthNow().catch(() => false);
    broadcastCatalogUpdate('connect', '');
    return res.json({ ok: true, connected: true, projectName: j.projectName, bucket: j.bucket });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Network error' });
  }
});

app.get('/api/files', requireAdmin, async (_req, res) => {
  try {
    const { merged } = await getMergedMods(null, true);
    res.json({ ok: true, files: merged });
  } catch {
    res.status(500).json({ ok: false, error: 'Failed to load files.' });
  }
});

// ========================
// Zero-RAM, Zero-Disk Direct Streaming Proxy -> DarkRed Cloud Native S3
// ========================

async function streamMultipartToDarkRedS3(req, res, { maxBytes = 0 } = {}) {
  if (!DARKRED_HOSTED_URL || !DARKRED_DB_URL) {
    return {
      ok: false,
      status: 503,
      error: 'DarkRed Cloud Native S3 (DARKRED_DB_URL) is not connected. Local Render storage is disabled.',
    };
  }

  const contentType = String(req.headers['content-type'] || '');
  if (!/^multipart\/form-data\b/i.test(contentType)) {
    return {
      ok: false,
      status: 400,
      error: 'Expected multipart/form-data upload stream.',
    };
  }

  const rawContentLength = req.headers['content-length'];
  const declaredLen = rawContentLength !== undefined ? Number(rawContentLength) : NaN;
  if (maxBytes > 0 && Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return {
      ok: false,
      status: 413,
      error: 'Cover photo exceeds the 8 MB limit.',
    };
  }

  let safeHostedUrl;
  try {
    safeHostedUrl = await validateExternalUrl(DARKRED_HOSTED_URL);
  } catch {
    return {
      ok: false,
      status: 503,
      error: 'Invalid DARKRED_HOSTED_URL configuration.',
    };
  }

  const targetUrl = new URL('/api/hosted/upload', safeHostedUrl);
  const transport = targetUrl.protocol === 'https:' ? https : http;

  req.setTimeout(0);
  res.setTimeout(0);

  return new Promise((resolve) => {
    let settled = false;
    let limitExceeded = false;
    let clientAborted = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      req.off('aborted', onClientAbort);
      res.off('close', onResClose);
      resolve(outcome);
    };

    const headers = {
      'content-type': contentType,
      'x-darkred-db-url': DARKRED_DB_URL,
      'x-site-name': SITE_NAME,
    };
    if (rawContentLength !== undefined && Number.isFinite(declaredLen) && declaredLen >= 0) {
      headers['content-length'] = String(declaredLen);
    } else if (req.headers['transfer-encoding']) {
      headers['transfer-encoding'] = String(req.headers['transfer-encoding']);
    }

    const upReq = transport.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        path: targetUrl.pathname + targetUrl.search,
        method: 'POST',
        headers,
      },
      (upRes) => {
        const chunks = [];
        let responseBytes = 0;

        upRes.on('data', (chunk) => {
          responseBytes += chunk.length;
          if (responseBytes <= MAX_UPSTREAM_JSON_BYTES) {
            chunks.push(chunk);
          }
        });

        upRes.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let parsed = {};
          try {
            parsed = JSON.parse(rawText || '{}');
          } catch {
            parsed = {};
          }
          const status = upRes.statusCode || 502;
          if (status >= 200 && status < 300 && parsed.ok && Array.isArray(parsed.uploaded) && parsed.uploaded.length > 0) {
            finish({
              ok: true,
              status: 201,
              safeHostedUrl,
              bucket: parsed.bucket || '',
              uploaded: parsed.uploaded,
            });
            return;
          }
          finish({
            ok: false,
            status: status >= 400 && status < 600 ? status : 502,
            error: parsed.error || `DarkRed Native S3 rejected the upload (HTTP ${status}).`,
          });
        });

        upRes.on('error', () => {
          finish({
            ok: false,
            status: 502,
            error: 'Connection interrupted while reading DarkRed Native S3 response.',
          });
        });
      }
    );

    upReq.setTimeout(0);

    upReq.on('error', (err) => {
      if (limitExceeded) {
        finish({ ok: false, status: 413, error: 'Cover photo exceeds the 8 MB limit.' });
        return;
      }
      if (clientAborted) {
        finish({ ok: false, status: 499, error: 'Upload canceled by client.' });
        return;
      }
      finish({
        ok: false,
        status: 502,
        error:
          err && err.message
            ? `DarkRed Native S3 upload failed: ${err.message}`
            : 'Failed to stream file to DarkRed Native S3.',
      });
    });

    const onClientAbort = () => {
      clientAborted = true;
      upReq.destroy(new Error('CLIENT_ABORTED'));
      finish({ ok: false, status: 499, error: 'Upload canceled by client.' });
    };

    const onResClose = () => {
      if (!res.writableEnded) {
        clientAborted = true;
        upReq.destroy(new Error('CLIENT_CLOSED'));
        finish({ ok: false, status: 499, error: 'Upload connection closed.' });
      }
    };

    req.on('aborted', onClientAbort);
    res.on('close', onResClose);

    if (maxBytes > 0) {
      let seenBytes = 0;
      const limiter = new Transform({
        transform(chunk, _enc, cb) {
          seenBytes += chunk.length;
          if (seenBytes > maxBytes) {
            limitExceeded = true;
            const limitErr = new Error('LIMIT_EXCEEDED');
            req.unpipe(limiter);
            upReq.destroy(limitErr);
            cb(limitErr);
            return;
          }
          cb(null, chunk);
        },
      });
      limiter.on('error', () => {
        if (limitExceeded) {
          finish({ ok: false, status: 413, error: 'Cover photo exceeds the 8 MB limit.' });
        }
      });
      req.pipe(limiter).pipe(upReq);
    } else {
      req.pipe(upReq);
    }
  });
}

// Direct unlimited-GB stream to DarkRed Cloud Native S3 (zero Render disk, zero Render RAM buffering)
app.post('/api/cloud/upload-file', requireAdmin, async (req, res) => {
  const result = await streamMultipartToDarkRedS3(req, res, { maxBytes: 0 });
  if (res.writableEnded || res.destroyed) return;
  if (!result.ok) {
    return res.status(result.status || 502).json({ ok: false, error: result.error });
  }
  const obj = result.uploaded[0];
  return res.status(201).json({
    ok: true,
    mode: 'DARKRED_DB_URL',
    bucket: result.bucket || obj.bucket || '',
    file: {
      id: String(obj.id),
      originalName: String(obj.originalName || obj.key || obj.id),
      sizeBytes: Number(obj.sizeBytes) || 0,
      sha256: String(obj.etagSha256 || ''),
      uploadedAt: String(obj.uploadedAt || new Date().toISOString()),
      key: String(obj.key || ''),
      bucket: String(obj.bucket || result.bucket || ''),
    },
  });
});

// Direct cover photo stream to DarkRed Cloud Native S3 (8 MB cap, hidden from Store downloads)
app.post('/api/cloud/upload-cover', requireAdmin, async (req, res) => {
  const result = await streamMultipartToDarkRedS3(req, res, { maxBytes: MAX_COVER_STREAM_BYTES });
  if (res.writableEnded || res.destroyed) return;
  if (!result.ok) {
    return res.status(result.status || 502).json({ ok: false, error: result.error });
  }

  const obj = result.uploaded[0];
  const objId = String(obj.id || '');
  const origName = String(obj.originalName || obj.key || '');
  const ext = path.extname(origName).toLowerCase();

  await hydrateCloudState(false);
  const analytics = loadAnalytics();
  if (objId && !analytics.hiddenRemoteIds.includes(objId)) {
    analytics.hiddenRemoteIds.push(objId);
    await persistCloudStateNow().catch(() => false);
  }

  if (!ALLOWED_COVER_EXTS.has(ext)) {
    return res.status(400).json({
      ok: false,
      error: 'Unsupported cover image format. Choose a PNG, JPG, WebP, or GIF image.',
    });
  }

  const rawPath = obj.fullPublicUrl || obj.presignedUrl || obj.publicUrl || '';
  const candidateUrl = rawPath.startsWith('http')
    ? rawPath
    : (rawPath ? result.safeHostedUrl + rawPath : '');
  const photoUrl = sanitizeCloudPhotoUrl(candidateUrl);
  if (!photoUrl) {
    return res.status(502).json({
      ok: false,
      error: 'DarkRed Native S3 did not return a valid public cover URL.',
    });
  }

  return res.status(201).json({
    ok: true,
    id: objId,
    photoUrl,
  });
});

// ========================
// TeraBox Cloud Storage Integration & Zero-RAM Streaming Proxy
// ========================

const knownCoverFsIds = new Set();

function isAllowedTeraBoxCoverFsId(fsId) {
  const clean = String(fsId || '').trim();
  if (!clean) return false;
  if (knownCoverFsIds.has(clean)) return true;
  const expectedPath = '/api/terabox/cover/' + clean;
  const tbMap = analyticsState.teraboxReleases || {};
  for (const rel of Object.values(tbMap)) {
    if (rel && rel.photoUrl === expectedPath) return true;
  }
  const metaMap = analyticsState.remoteMeta || {};
  for (const meta of Object.values(metaMap)) {
    if (meta && meta.photoUrl === expectedPath) return true;
  }
  return false;
}

function buildTeraBoxRedirectUri(req) {
  if (APP_URL) return `${APP_URL}/auth/terabox/callback`;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https')
    .split(',')[0]
    .trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim();
  return `${proto}://${host}/auth/terabox/callback`;
}

function pruneExpiredMapEntries(map, maxEntries, ttlMs) {
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (!v || now - (v.createdAt || 0) > ttlMs) {
      map.delete(k);
    }
  }
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}

function renderOAuthPopupResultHtml(ok, errorMessage = '') {
  const payload = ok
    ? { type: 'OAUTH_AUTH_SUCCESS', provider: 'terabox' }
    : { type: 'OAUTH_AUTH_ERROR', provider: 'terabox', error: errorMessage || 'Authorization failed.' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const titleText = ok ? 'TeraBox Connected' : 'TeraBox Connection Failed';
  const bodyText = ok
    ? 'TeraBox authorization completed. Returning to Admin Panel...'
    : escapeHtml(errorMessage || 'Authorization failed.');
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>${titleText}</title></head>
<body style="background:#0a0708;color:#f5ecee;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;text-align:center;">
  <div>
    <p style="font-size:15px;">${bodyText}</p>
  </div>
  <script>
    (function() {
      var msg = ${safeJson};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(msg, window.location.origin);
        }
      } catch (e) {}
      setTimeout(function() {
        try { window.close(); } catch (e) {}
      }, 400);
    })();
  </script>
</body>
</html>`;
}

app.get('/api/terabox/oauth/url', requireAdmin, (req, res) => {
  const redirectUri = buildTeraBoxRedirectUri(req);
  if (!TERABOX_CLIENT_ID || !TERABOX_CLIENT_SECRET || !TERABOX_PRIVATE_SECRET) {
    return res.status(400).json({
      ok: false,
      error:
        'TeraBox Open Platform OAuth requires TERABOX_CLIENT_ID, TERABOX_CLIENT_SECRET, and TERABOX_PRIVATE_SECRET environment variables. Or connect right now using Session Cookie (ndus).',
      redirectUri,
    });
  }

  let safeDomain = TERABOX_DEFAULT_DOMAIN;
  try {
    safeDomain = normalizeTeraBoxDomain(req.query?.domain || TERABOX_DEFAULT_DOMAIN);
  } catch {
    safeDomain = TERABOX_DEFAULT_DOMAIN;
  }
  const safeFolder = normalizeTeraBoxFolder(req.query?.folder || TERABOX_DEFAULT_FOLDER);

  pruneExpiredMapEntries(oauthPendingStates, 200, 10 * 60 * 1000);
  const state = crypto.randomBytes(24).toString('hex');
  const nonce = crypto.randomBytes(24).toString('hex');
  const nonceHash = sha256Hex(nonce);
  oauthPendingStates.set(state, {
    nonceHash,
    domain: safeDomain,
    folder: safeFolder,
    createdAt: Date.now(),
  });

  const cookieAttrs = [
    `oauth_state_nonce=${encodeURIComponent(nonce)}`,
    'Path=/',
    'HttpOnly',
    'Max-Age=600',
  ];
  if (isHttpsRequest(req)) {
    cookieAttrs.push('Secure', 'SameSite=None');
  } else {
    cookieAttrs.push('SameSite=Lax');
  }
  res.append('Set-Cookie', cookieAttrs.join('; '));

  const qp = new URLSearchParams({
    response_type: 'code',
    clientId: TERABOX_CLIENT_ID,
    client_id: TERABOX_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: 'basic,netdisk',
    state,
  });
  const authUrl = `https://${safeDomain}/outside/authorize?${qp.toString()}`;
  return res.json({ ok: true, url: authUrl, redirectUri });
});

app.get(['/auth/terabox/callback', '/auth/terabox/callback/'], async (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const clearNonceCookie = () => {
    const attrs = ['oauth_state_nonce=', 'Path=/', 'HttpOnly', 'Max-Age=0'];
    if (isHttpsRequest(req)) attrs.push('Secure', 'SameSite=None');
    else attrs.push('SameSite=Lax');
    res.append('Set-Cookie', attrs.join('; '));
  };

  try {
    const errParam = String(req.query?.error || '').trim();
    if (errParam) {
      clearNonceCookie();
      return res.status(400).send(renderOAuthPopupResultHtml(false, 'TeraBox denied authorization.'));
    }
    const code = String(req.query?.code || '').trim();
    const state = String(req.query?.state || '').trim();
    if (!code || !state) {
      clearNonceCookie();
      return res.status(400).send(renderOAuthPopupResultHtml(false, 'Missing OAuth code or state.'));
    }

    const stored = oauthPendingStates.get(state);
    oauthPendingStates.delete(state);
    const cookies = parseCookies(req);
    const rawNonce = String(cookies.oauth_state_nonce || '').trim();
    clearNonceCookie();

    if (
      !stored ||
      !rawNonce ||
      Date.now() - stored.createdAt > 10 * 60 * 1000 ||
      !timingSafeTextEqual(sha256Hex(rawNonce), stored.nonceHash)
    ) {
      return res.status(400).send(renderOAuthPopupResultHtml(false, 'Invalid or expired OAuth state.'));
    }

    if (!TERABOX_CLIENT_ID || !TERABOX_CLIENT_SECRET || !TERABOX_PRIVATE_SECRET) {
      return res.status(500).send(renderOAuthPopupResultHtml(false, 'TeraBox OAuth credentials not configured.'));
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const signInput = `${TERABOX_CLIENT_ID}_${timestamp}_${TERABOX_CLIENT_SECRET}_${TERABOX_PRIVATE_SECRET}`;
    const sign = crypto.createHash('md5').update(signInput).digest('hex');

    const tokenForm = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: TERABOX_CLIENT_ID,
      client_secret: TERABOX_CLIENT_SECRET,
      private_secret: TERABOX_PRIVATE_SECRET,
      timestamp: String(timestamp),
      sign,
      redirect_uri: buildTeraBoxRedirectUri(req),
    });

    const tokenRes = await teraBoxFetchJson(
      `https://${stored.domain}/rest/2.0/oauth/token`,
      { mode: 'oauth', domain: stored.domain },
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenForm.toString(),
        timeoutMs: 15000,
      }
    );

    const accessToken = String(tokenRes.json?.access_token || tokenRes.json?.access_tokens || '').trim();
    if (!tokenRes.ok || !accessToken) {
      return res
        .status(400)
        .send(renderOAuthPopupResultHtml(false, tokenRes.json?.error_description || 'Token exchange failed.'));
    }

    const verifiedCfg = await verifyTeraBoxOAuthConnection({
      accessToken,
      refreshToken: String(tokenRes.json?.refresh_token || ''),
      expiresIn: Number(tokenRes.json?.expires_in) || 0,
      domain: stored.domain,
      folder: stored.folder,
    });

    await hydrateCloudState(false);
    teraboxConfigState = verifiedCfg;
    activeStorageProvider = 'TERABOX_CLOUD';
    await persistCloudAuthNow().catch(() => false);
    broadcastCatalogUpdate('terabox-connect', '');
    return res.send(renderOAuthPopupResultHtml(true));
  } catch (err) {
    clearNonceCookie();
    return res
      .status(500)
      .send(renderOAuthPopupResultHtml(false, err instanceof Error ? err.message : 'OAuth error.'));
  }
});

app.post('/api/terabox/connect', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    const mode = String(req.body?.mode || 'cookie').trim().toLowerCase() === 'oauth' ? 'oauth' : 'cookie';
    const domain = req.body?.domain || TERABOX_DEFAULT_DOMAIN;
    const folder = req.body?.folder || TERABOX_DEFAULT_FOLDER;

    let verifiedCfg;
    if (mode === 'oauth') {
      verifiedCfg = await verifyTeraBoxOAuthConnection({
        accessToken: req.body?.accessToken,
        domain,
        folder,
      });
    } else {
      verifiedCfg = await verifyTeraBoxCookieConnection({
        domain,
        folder,
        cookie: req.body?.cookie,
      });
    }

    teraboxConfigState = verifiedCfg;
    activeStorageProvider = 'TERABOX_CLOUD';
    await persistCloudAuthNow().catch(() => false);
    if (!(DARKRED_HOSTED_URL && DARKRED_DB_URL)) {
      await loadTeraBoxManifestIfStandalone().catch(() => false);
    }
    broadcastCatalogUpdate('terabox-connect', '');
    return res.json({
      ok: true,
      terabox: buildSafeTeraBoxSummary(),
      activeStorageProvider: getEffectiveStorageProvider(),
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to connect TeraBox.',
    });
  }
});

app.post('/api/terabox/disconnect', requireAdmin, async (_req, res) => {
  await hydrateCloudState(false);
  teraboxConfigState = null;
  activeStorageProvider = DARKRED_HOSTED_URL && DARKRED_DB_URL ? 'DARKRED_DB_URL' : 'TERABOX_CLOUD';
  await persistCloudAuthNow().catch(() => false);
  broadcastCatalogUpdate('terabox-disconnect', '');
  return res.json({
    ok: true,
    terabox: buildSafeTeraBoxSummary(),
    activeStorageProvider: getEffectiveStorageProvider(),
  });
});

app.post('/api/storage/provider', requireAdmin, async (req, res) => {
  await hydrateCloudState(false);
  const nextProvider = String(req.body?.provider || '').trim().toUpperCase();
  if (nextProvider !== 'GOOGLE_DRIVE' && nextProvider !== 'TERABOX_CLOUD' && nextProvider !== 'DARKRED_DB_URL') {
    return res.status(400).json({ ok: false, error: 'Choose GOOGLE_DRIVE, TERABOX_CLOUD, or DARKRED_DB_URL.' });
  }
  if (nextProvider === 'GOOGLE_DRIVE' && (!googleDriveConfigState || !googleDriveConfigState.folderId)) {
    return res.status(400).json({ ok: false, error: 'Sign in with Google to connect Google Drive first.' });
  }
  if (nextProvider === 'TERABOX_CLOUD' && !getEffectiveTeraBoxConfig()) {
    return res.status(400).json({ ok: false, error: 'Connect TeraBox Cloud Storage first.' });
  }
  if (nextProvider === 'DARKRED_DB_URL' && (!DARKRED_HOSTED_URL || !DARKRED_DB_URL)) {
    return res.status(400).json({ ok: false, error: 'Connect DarkRed Native S3 (DARKRED_DB_URL) first.' });
  }
  activeStorageProvider = nextProvider;
  await persistCloudAuthNow().catch(() => false);
  return res.json({ ok: true, activeStorageProvider: getEffectiveStorageProvider() });
});

// ========================
// Google Drive Cloud Storage Routes (Zero-RAM, Zero-Disk Streaming)
// ========================

const knownDriveCoverIds = new Set();

function isAllowedGoogleDriveCoverId(driveFileId) {
  const clean = String(driveFileId || '').trim();
  if (!clean) return false;
  if (knownDriveCoverIds.has(clean)) return true;
  const expectedPath = '/api/google-drive/cover/' + clean;
  const gdMap = analyticsState.googleDriveReleases || {};
  for (const rel of Object.values(gdMap)) {
    if (rel && rel.photoUrl === expectedPath) return true;
  }
  const tbMap = analyticsState.teraboxReleases || {};
  for (const rel of Object.values(tbMap)) {
    if (rel && rel.photoUrl === expectedPath) return true;
  }
  const metaMap = analyticsState.remoteMeta || {};
  for (const meta of Object.values(metaMap)) {
    if (meta && meta.photoUrl === expectedPath) return true;
  }
  return false;
}

app.get('/api/google-drive/firebase-config', requireAdmin, (_req, res) => {
  if (!FIREBASE_WEB_CONFIG) {
    return res.status(503).json({
      ok: false,
      error: 'Google sign-in configuration is not available.',
    });
  }
  return res.json({
    ok: true,
    config: FIREBASE_WEB_CONFIG,
    scopes: GOOGLE_DRIVE_SCOPES,
  });
});

app.post('/api/google-drive/connect', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    const accessToken = getGoogleAccessTokenFromReq(req) || String(req.body?.accessToken || '').trim();
    const folderName = req.body?.folderName || GOOGLE_DRIVE_DEFAULT_FOLDER;
    const verified = await verifyGoogleDriveConnection({ accessToken, folderName });
    googleDriveConfigState = verified;
    activeStorageProvider = 'GOOGLE_DRIVE';
    await persistCloudAuthNow().catch(() => false);
    await loadGoogleDriveManifestIfStandalone(accessToken).catch(() => false);
    broadcastCatalogUpdate('google-drive-connect', '');
    return res.json({
      ok: true,
      googleDrive: buildSafeGoogleDriveSummary(),
      activeStorageProvider: getEffectiveStorageProvider(),
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to connect Google Drive.',
    });
  }
});

app.post('/api/google-drive/disconnect', requireAdmin, async (_req, res) => {
  await hydrateCloudState(false);
  googleDriveConfigState = null;
  if (getEffectiveTeraBoxConfig()) activeStorageProvider = 'TERABOX_CLOUD';
  else activeStorageProvider = 'DARKRED_DB_URL';
  await persistCloudAuthNow().catch(() => false);
  broadcastCatalogUpdate('google-drive-disconnect', '');
  return res.json({
    ok: true,
    googleDrive: buildSafeGoogleDriveSummary(),
    activeStorageProvider: getEffectiveStorageProvider(),
  });
});

app.get('/api/google-drive/files', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    if (!googleDriveConfigState || !googleDriveConfigState.folderId) {
      return res.status(503).json({ ok: false, error: 'Google Drive is not connected.' });
    }
    const accessToken = getGoogleAccessTokenFromReq(req);
    if (!accessToken) {
      return res.status(401).json({
        ok: false,
        needsGoogleReauth: true,
        error: 'Google Drive session expired. Click Sign in with Google again.',
      });
    }
    const q = `'${googleDriveConfigState.folderId}' in parents and mimeType!='application/vnd.google-apps.folder' and trashed=false`;
    const listUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,size,md5Checksum,modifiedTime)&orderBy=modifiedTime desc&pageSize=200`;
    const resp = await googleDriveFetchJson(listUrl, accessToken);
    if (resp.status === 401) {
      return res.status(401).json({
        ok: false,
        needsGoogleReauth: true,
        error: 'Google Drive session expired. Click Sign in with Google again.',
      });
    }
    if (!resp.ok) {
      return res.status(502).json({
        ok: false,
        error: resp.json?.error?.message || 'Unable to list Google Drive vault folder.',
      });
    }

    const existingGd = analyticsState.googleDriveReleases || {};
    const publishedIds = new Set();
    for (const rel of Object.values(existingGd)) {
      if (rel && rel.driveFileId) publishedIds.add(String(rel.driveFileId));
      if (rel && Array.isArray(rel.attachments)) {
        for (const att of rel.attachments) {
          if (att && att.driveFileId) publishedIds.add(String(att.driveFileId));
        }
      }
    }

    const rawFiles = Array.isArray(resp.json?.files) ? resp.json.files : [];
    const items = rawFiles
      .filter((f) => f && f.id && f.name !== GOOGLE_DRIVE_MANIFEST_NAME)
      .map((f) => ({
        driveFileId: String(f.id),
        name: String(f.name || 'file.bin'),
        sizeBytes: Number(f.size) || 0,
        md5: String(f.md5Checksum || ''),
        mtime: String(f.modifiedTime || ''),
        published: publishedIds.has(String(f.id)),
      }));

    return res.json({
      ok: true,
      folderName: googleDriveConfigState.folderName || GOOGLE_DRIVE_DEFAULT_FOLDER,
      items,
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to browse Google Drive folder.',
    });
  }
});

app.post('/api/google-drive/import', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    if (!googleDriveConfigState || !googleDriveConfigState.folderId) {
      return res.status(503).json({ ok: false, error: 'Google Drive is not connected.' });
    }
    const driveFileId = String(req.body?.driveFileId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(driveFileId)) {
      return res.status(400).json({ ok: false, error: 'Invalid Google Drive file ID.' });
    }
    const accessToken = getGoogleAccessTokenFromReq(req);
    if (accessToken) {
      await grantGoogleDrivePublicRead(accessToken, driveFileId).catch(() => false);
    }
    const originalName = path.basename(String(req.body?.originalName || 'file.bin').trim() || 'file.bin');
    const sizeBytes = Math.max(0, Number(req.body?.sizeBytes) || 0);
    const modId = 'gd-' + driveFileId;

    const analytics = loadAnalytics();
    if (!analytics.googleDriveReleases || typeof analytics.googleDriveReleases !== 'object') {
      analytics.googleDriveReleases = {};
    }
    analytics.hiddenRemoteIds = analytics.hiddenRemoteIds.filter((id) => id !== modId);
    const category = detectCategory(originalName, req.body?.category || '');
    analytics.googleDriveReleases[modId] = {
      id: modId,
      driveFileId,
      originalName,
      sizeBytes,
      md5: String(req.body?.md5 || '').trim().slice(0, 128),
      title: cleanDisplayTitle(req.body?.title, originalName),
      version: cleanVersion(req.body?.version),
      category,
      description: cleanDescription(req.body?.description),
      owner: cleanOwner(req.body?.owner),
      videoUrl: '',
      photoUrl: '',
      photoWidth: 0,
      photoHeight: 0,
      primaryLabel: '',
      primaryRemoved: false,
      attachments: [],
      uploadedAt: new Date().toISOString(),
      storage: 'GOOGLE_DRIVE',
    };
    knownVisibleModIds.add(modId);
    await persistCloudStateNow();
    if (accessToken) await saveGoogleDriveManifestStandalone(accessToken);
    broadcastCatalogUpdate('upload', modId);
    return res.status(201).json({ ok: true, id: modId });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to publish Google Drive file.',
    });
  }
});

app.delete('/api/google-drive/files/:fileId', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    const fileId = String(req.params.fileId || '').trim();
    const accessToken = getGoogleAccessTokenFromReq(req);
    if (!accessToken) {
      return res.status(401).json({
        ok: false,
        needsGoogleReauth: true,
        error: 'Google Drive sign-in expired. Click Sign in with Google again.',
      });
    }
    await deleteGoogleDriveFile(accessToken, fileId);
    return res.json({ ok: true, deletedFileId: fileId });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Could not delete Google Drive file.',
    });
  }
});

app.get('/api/google-drive/cover/:fileId', async (req, res) => {
  try {
    await hydrateCloudState(false);
    const fileId = String(req.params.fileId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(fileId) || !isAllowedGoogleDriveCoverId(fileId)) {
      return res.status(404).send('Cover not found.');
    }
    await streamGoogleDriveDownloadToClient(req, res, fileId, 'cover-' + fileId + '.jpg', {
      inlineImage: true,
    });
    return undefined;
  } catch {
    if (!res.headersSent) return res.status(404).send('Cover unavailable.');
    return undefined;
  }
});

app.post('/api/google-drive/upload/init', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    if (!googleDriveConfigState || !googleDriveConfigState.folderId) {
      return res.status(503).json({ ok: false, error: 'Google Drive is not connected.' });
    }
    const accessToken = getGoogleAccessTokenFromReq(req);
    if (!accessToken) {
      return res.status(401).json({
        ok: false,
        needsGoogleReauth: true,
        error: 'Google Drive session expired. Click Sign in with Google again.',
      });
    }

    const purpose = req.body?.purpose === 'cover' ? 'cover' : 'release';
    const safeName = path.basename(String(req.body?.fileName || 'file.bin').trim() || 'file.bin').slice(0, 180);
    const sizeBytes = Number(req.body?.sizeBytes);
    const mimeType = String(req.body?.mimeType || 'application/octet-stream').replace(/[\r\n]/g, '').trim() || 'application/octet-stream';

    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      return res.status(400).json({ ok: false, error: 'File must be larger than 0 bytes.' });
    }
    if (purpose === 'cover') {
      const ext = path.extname(safeName).toLowerCase();
      if (!ALLOWED_COVER_EXTS.has(ext)) {
        return res.status(400).json({ ok: false, error: 'Choose a PNG, JPG, WebP, or GIF image.' });
      }
      if (sizeBytes > MAX_COVER_BYTES) {
        return res.status(413).json({ ok: false, error: 'Cover photo exceeds the 8 MB limit.' });
      }
    }

    const targetParent =
      purpose === 'cover'
        ? googleDriveConfigState.coversFolderId || googleDriveConfigState.folderId
        : googleDriveConfigState.folderId;

    const initUrl = await validateGoogleDriveUrl(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,md5Checksum'
    );
    const initRes = await fetch(initUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(sizeBytes),
      },
      body: JSON.stringify({
        name: safeName,
        parents: [targetParent],
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (initRes.status === 401) {
      return res.status(401).json({
        ok: false,
        needsGoogleReauth: true,
        error: 'Google Drive session expired. Click Sign in with Google again.',
      });
    }
    const rawLocation = initRes.headers.get('location') || '';
    if (!initRes.ok || !rawLocation) {
      const errJson = await initRes.json().catch(() => ({}));
      return res.status(502).json({
        ok: false,
        error: errJson?.error?.message || 'Google Drive did not return a resumable upload session.',
      });
    }

    const uploadUri = await validateGoogleDriveUrl(rawLocation);
    pruneExpiredMapEntries(googleDriveUploadSessions, 200, 4 * 60 * 60 * 1000);
    const sessionId = 'gds_' + crypto.randomBytes(12).toString('hex');
    googleDriveUploadSessions.set(sessionId, {
      uploadUri,
      accessToken,
      purpose,
      safeName,
      sizeBytes,
      mimeType,
      createdAt: Date.now(),
    });

    return res.json({
      ok: true,
      uploadSessionId: sessionId,
      chunkSize: GOOGLE_DRIVE_CHUNK_SIZE,
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to initialize Google Drive upload.',
    });
  }
});

// Direct binary chunk pipe to Google Drive resumable upload (zero Render disk, zero Render RAM buffering)
app.put('/api/google-drive/upload/chunk/:sessionId', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const session = googleDriveUploadSessions.get(sessionId);
  if (!session) {
    return res.status(404).json({ ok: false, error: 'Google Drive upload session not found or expired.' });
  }
  const latestToken = getGoogleAccessTokenFromReq(req) || session.accessToken;
  const contentRange = String(req.headers['content-range'] || '').replace(/[\r\n]/g, '').trim();
  if (!/^bytes \d+-\d+\/\d+$/.test(contentRange)) {
    return res.status(400).json({ ok: false, error: 'Invalid Content-Range header.' });
  }

  let safeUploadUrl;
  try {
    safeUploadUrl = new URL(await validateGoogleDriveUrl(session.uploadUri));
  } catch {
    return res.status(400).json({ ok: false, error: 'Invalid Google Drive upload URL.' });
  }

  req.setTimeout(0);
  res.setTimeout(0);

  return new Promise((resolve) => {
    let settled = false;
    let clientAborted = false;
    const finish = (status, body) => {
      if (settled) return;
      settled = true;
      req.off('aborted', onAbort);
      res.off('close', onClose);
      if (!res.writableEnded && !res.destroyed) {
        res.status(status).json(body);
      }
      resolve();
    };

    const upHeaders = {
      'Content-Range': contentRange,
      'Content-Type': session.mimeType || 'application/octet-stream',
    };
    const rawLen = req.headers['content-length'];
    if (rawLen !== undefined && Number.isFinite(Number(rawLen))) {
      upHeaders['Content-Length'] = String(Number(rawLen));
    }

    const upReq = https.request(
      {
        protocol: 'https:',
        hostname: safeUploadUrl.hostname,
        port: safeUploadUrl.port || 443,
        path: safeUploadUrl.pathname + safeUploadUrl.search,
        method: 'PUT',
        headers: upHeaders,
      },
      (upRes) => {
        const chunks = [];
        let responseBytes = 0;
        upRes.on('data', (c) => {
          responseBytes += c.length;
          if (responseBytes <= MAX_UPSTREAM_JSON_BYTES) chunks.push(c);
        });
        upRes.on('end', async () => {
          const code = upRes.statusCode || 502;
          if (code === 308) {
            finish(200, { ok: true, complete: false });
            return;
          }
          const rawText = Buffer.concat(chunks).toString('utf8');
          let parsed = {};
          try {
            parsed = JSON.parse(rawText || '{}');
          } catch {
            parsed = {};
          }
          if (code >= 200 && code < 300 && parsed.id) {
            googleDriveUploadSessions.delete(sessionId);
            const driveFileId = String(parsed.id);
            await grantGoogleDrivePublicRead(latestToken, driveFileId).catch(() => false);
            if (session.purpose === 'cover') {
              knownDriveCoverIds.add(driveFileId);
              finish(201, {
                ok: true,
                complete: true,
                id: 'gd-' + driveFileId,
                photoUrl: '/api/google-drive/cover/' + encodeURIComponent(driveFileId),
              });
              return;
            }
            finish(201, {
              ok: true,
              complete: true,
              mode: 'GOOGLE_DRIVE',
              file: {
                id: 'gd-' + driveFileId,
                driveFileId,
                originalName: session.safeName,
                sizeBytes: Number(parsed.size) || session.sizeBytes,
                md5: String(parsed.md5Checksum || ''),
                storage: 'GOOGLE_DRIVE',
                uploadedAt: new Date().toISOString(),
              },
            });
            return;
          }
          finish(code >= 400 && code < 600 ? code : 502, {
            ok: false,
            error: parsed?.error?.message || `Google Drive upload failed (HTTP ${code}).`,
          });
        });
        upRes.on('error', () => {
          finish(502, { ok: false, error: 'Connection lost reading Google Drive response.' });
        });
      }
    );

    upReq.setTimeout(0);
    upReq.on('error', (err) => {
      if (clientAborted) {
        finish(499, { ok: false, error: 'Upload canceled by client.' });
      } else {
        finish(502, {
          ok: false,
          error: err?.message ? `Google Drive chunk upload failed: ${err.message}` : 'Google Drive chunk upload failed.',
        });
      }
    });

    const onAbort = () => {
      clientAborted = true;
      upReq.destroy(new Error('CLIENT_ABORTED'));
    };
    const onClose = () => {
      if (!res.writableEnded) {
        clientAborted = true;
        upReq.destroy(new Error('CLIENT_CLOSED'));
      }
    };
    req.on('aborted', onAbort);
    res.on('close', onClose);
    req.pipe(upReq);
  });
});

app.delete('/api/google-drive/upload/cancel/:sessionId', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const session = googleDriveUploadSessions.get(sessionId);
  googleDriveUploadSessions.delete(sessionId);
  if (session && session.uploadUri) {
    try {
      const safeUrl = await validateGoogleDriveUrl(session.uploadUri);
      await fetch(safeUrl, { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(() => {});
    } catch {
      // Ignore cleanup errors
    }
  }
  return res.json({ ok: true });
});

app.get('/api/terabox/files', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    const cfg = getEffectiveTeraBoxConfig();
    if (!cfg) {
      return res.status(503).json({ ok: false, error: 'TeraBox Cloud Storage is not connected.' });
    }
    const reqDir = req.query?.dir ? normalizeTeraBoxFolder(req.query.dir) : cfg.folder;
    const { ok, json } = await teraBoxListDirectory(cfg, reqDir);
    if (!ok || (json.errno !== undefined && Number(json.errno) !== 0 && Number(json.errno) !== -9)) {
      return res.status(502).json({ ok: false, error: json.errmsg || 'Unable to list TeraBox folder.' });
    }
    const existingTb = analyticsState.teraboxReleases || {};
    const publishedFsIds = new Set();
    for (const rel of Object.values(existingTb)) {
      if (rel && rel.fsId) publishedFsIds.add(String(rel.fsId));
      if (rel && Array.isArray(rel.attachments)) {
        for (const att of rel.attachments) {
          if (att && att.fsId) publishedFsIds.add(String(att.fsId));
        }
      }
    }

    const rawList = Array.isArray(json.list) ? json.list : [];
    const items = rawList
      .filter((it) => {
        if (!it || typeof it !== 'object') return false;
        const name = String(it.server_filename || '');
        if (!name || name === TERABOX_MANIFEST_NAME || name === '.covers') return false;
        return true;
      })
      .map((it) => {
        const fsId = String(it.fs_id || '');
        return {
          fsId,
          name: String(it.server_filename || ''),
          path: String(it.path || ''),
          isDir: Number(it.isdir) === 1,
          sizeBytes: Number(it.size) || 0,
          md5: String(it.md5 || ''),
          mtime: it.server_mtime ? new Date(Number(it.server_mtime) * 1000).toISOString() : '',
          published: publishedFsIds.has(fsId),
        };
      });

    return res.json({ ok: true, dir: reqDir, items });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to browse TeraBox folder.',
    });
  }
});

app.post('/api/terabox/import', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    const cfg = getEffectiveTeraBoxConfig();
    if (!cfg) {
      return res.status(503).json({ ok: false, error: 'TeraBox Cloud Storage is not connected.' });
    }
    const fsId = String(req.body?.fsId || '').trim();
    const remotePath = String(req.body?.path || '').trim();
    const originalName = sanitizeTeraBoxFileName(req.body?.originalName || path.basename(remotePath || 'file.bin'));
    const sizeBytes = Math.max(0, Number(req.body?.sizeBytes) || 0);
    if (!fsId || !remotePath) {
      return res.status(400).json({ ok: false, error: 'Missing TeraBox file ID or path.' });
    }

    const modId = 'tb-' + fsId;
    const analytics = loadAnalytics();
    if (!analytics.teraboxReleases || typeof analytics.teraboxReleases !== 'object') {
      analytics.teraboxReleases = {};
    }
    analytics.hiddenRemoteIds = analytics.hiddenRemoteIds.filter((id) => id !== modId);
    const category = detectCategory(originalName, req.body?.category || '');
    analytics.teraboxReleases[modId] = {
      id: modId,
      fsId,
      remotePath,
      originalName,
      sizeBytes,
      md5: String(req.body?.md5 || '').trim().slice(0, 128),
      title: cleanDisplayTitle(req.body?.title, originalName),
      version: cleanVersion(req.body?.version),
      category,
      description: cleanDescription(req.body?.description),
      owner: cleanOwner(req.body?.owner),
      videoUrl: '',
      photoUrl: '',
      photoWidth: 0,
      photoHeight: 0,
      primaryLabel: '',
      primaryRemoved: false,
      attachments: [],
      uploadedAt: new Date().toISOString(),
      storage: 'TERABOX_CLOUD',
    };
    knownVisibleModIds.add(modId);
    await persistCloudStateNow();
    broadcastCatalogUpdate('upload', modId);
    return res.status(201).json({ ok: true, id: modId });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to publish TeraBox file.',
    });
  }
});

app.get('/api/terabox/cover/:fsId', async (req, res) => {
  try {
    await hydrateCloudState(false);
    const fsId = String(req.params.fsId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(fsId) || !isAllowedTeraBoxCoverFsId(fsId)) {
      return res.status(404).send('Cover not found.');
    }
    const cfg = getEffectiveTeraBoxConfig();
    if (!cfg) return res.status(503).send('TeraBox not connected.');
    const dlink = await resolveTeraBoxDlink(cfg, fsId, '');
    await streamTeraBoxDownloadToClient(req, res, dlink, cfg, 'cover-' + fsId + '.jpg', { inlineImage: true });
    return undefined;
  } catch {
    if (!res.headersSent) return res.status(404).send('Cover unavailable.');
    return undefined;
  }
});

app.post('/api/terabox/upload/init', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    const cfg = getEffectiveTeraBoxConfig();
    if (!cfg) {
      return res.status(503).json({
        ok: false,
        error: 'TeraBox Cloud Storage is not connected.',
      });
    }

    const purpose = req.body?.purpose === 'cover' ? 'cover' : 'release';
    const safeName = sanitizeTeraBoxFileName(req.body?.fileName || 'file.bin');
    const sizeBytes = Number(req.body?.sizeBytes);
    const blockList = Array.isArray(req.body?.blockList)
      ? req.body.blockList.map((x) => String(x || '').trim().toLowerCase())
      : [];

    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      return res.status(400).json({ ok: false, error: 'File must be larger than 0 bytes.' });
    }
    if (purpose === 'cover') {
      const ext = path.extname(safeName).toLowerCase();
      if (!ALLOWED_COVER_EXTS.has(ext)) {
        return res.status(400).json({ ok: false, error: 'Choose a PNG, JPG, WebP, or GIF image.' });
      }
      if (sizeBytes > MAX_COVER_BYTES) {
        return res.status(413).json({ ok: false, error: 'Cover photo exceeds the 8 MB limit.' });
      }
    }
    if (blockList.length === 0 || blockList.length > 4096 || blockList.some((h) => !/^[a-f0-9]{32}$/.test(h))) {
      return res.status(400).json({ ok: false, error: 'Invalid MD5 block list for TeraBox upload.' });
    }

    const baseFolder = normalizeTeraBoxFolder(cfg.folder);
    const uniqueSub = Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const remotePath =
      purpose === 'cover'
        ? `${baseFolder}/.covers/${uniqueSub}/${safeName}`
        : `${baseFolder}/${uniqueSub}/${safeName}`;

    const pre = await teraBoxPrecreate(cfg, { remotePath, sizeBytes, blockList });
    const preErrno = Number(pre.json?.errno);
    const returnType = Number(pre.json?.return_type);

    if (preErrno !== 0 && returnType !== 2) {
      return res.status(502).json({
        ok: false,
        error: pre.json?.errmsg || `TeraBox precreate failed (errno ${pre.json?.errno ?? pre.status}).`,
      });
    }

    if (returnType === 2) {
      const created = await teraBoxCreateFile(cfg, { remotePath, sizeBytes, blockList });
      const fsId = String(created.json?.fs_id || '').trim();
      if (!fsId || (created.json?.errno !== undefined && Number(created.json.errno) !== 0)) {
        return res.status(502).json({
          ok: false,
          error: created.json?.errmsg || 'TeraBox rapid upload finalize failed.',
        });
      }
      if (purpose === 'cover') {
        knownCoverFsIds.add(fsId);
        return res.status(201).json({
          ok: true,
          rapidUpload: true,
          id: 'tb-' + fsId,
          photoUrl: '/api/terabox/cover/' + encodeURIComponent(fsId),
        });
      }
      return res.status(201).json({
        ok: true,
        rapidUpload: true,
        mode: 'TERABOX_CLOUD',
        file: {
          id: 'tb-' + fsId,
          fsId,
          remotePath: String(created.json?.path || remotePath),
          originalName: safeName,
          sizeBytes: Number(created.json?.size) || sizeBytes,
          md5: blockList[0],
          storage: 'TERABOX_CLOUD',
          uploadedAt: new Date().toISOString(),
        },
      });
    }

    const uploadId = String(pre.json?.uploadid || '').trim();
    if (!uploadId) {
      return res.status(502).json({ ok: false, error: 'TeraBox did not return an upload ID.' });
    }

    pruneExpiredMapEntries(teraboxUploadSessions, 200, 2 * 60 * 60 * 1000);
    const localSessionId = 'tbs_' + crypto.randomBytes(12).toString('hex');
    teraboxUploadSessions.set(localSessionId, {
      uploadId,
      remotePath,
      safeName,
      sizeBytes,
      blockList,
      purpose,
      createdAt: Date.now(),
    });

    return res.json({
      ok: true,
      rapidUpload: false,
      uploadSessionId: localSessionId,
      chunkSize: TERABOX_CHUNK_SIZE,
      totalParts: blockList.length,
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to initialize TeraBox upload.',
    });
  }
});

// Direct chunk pipe to TeraBox superfile2 (zero Render disk, zero Render RAM buffering)
app.post('/api/terabox/upload/part/:sessionId', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const session = teraboxUploadSessions.get(sessionId);
  if (!session) {
    return res.status(404).json({ ok: false, error: 'TeraBox upload session not found or expired.' });
  }
  const partseq = Number(req.query?.partseq);
  if (!Number.isInteger(partseq) || partseq < 0 || partseq >= session.blockList.length) {
    return res.status(400).json({ ok: false, error: 'Invalid TeraBox chunk index.' });
  }
  const contentType = String(req.headers['content-type'] || '');
  if (!/^multipart\/form-data\b/i.test(contentType)) {
    return res.status(400).json({ ok: false, error: 'Expected multipart/form-data chunk stream.' });
  }

  const cfg = getEffectiveTeraBoxConfig();
  if (!cfg) {
    return res.status(503).json({ ok: false, error: 'TeraBox Cloud Storage is not connected.' });
  }

  let uploadBase;
  try {
    uploadBase = await validateTeraBoxUrl(cfg.uploadDomain || 'https://c-jp.terabox.com');
  } catch {
    uploadBase = 'https://c-jp.terabox.com';
  }

  const qp = new URLSearchParams({
    method: 'upload',
    app_id: TERABOX_APP_ID,
    type: 'tmpfile',
    path: session.remotePath,
    uploadid: session.uploadId,
    partseq: String(partseq),
  });
  if (cfg.mode === 'oauth') {
    qp.set('access_tokens', cfg.accessToken);
  } else {
    qp.set('web', '1');
    qp.set('channel', 'chunlei');
    qp.set('clienttype', '0');
    qp.set('BDUSS', 'null');
  }

  const targetUrl = new URL(`/rest/2.0/pcs/superfile2?${qp.toString()}`, uploadBase);
  const transport = targetUrl.protocol === 'https:' ? https : http;
  req.setTimeout(0);
  res.setTimeout(0);

  return new Promise((resolve) => {
    let settled = false;
    let clientAborted = false;
    const finish = (status, body) => {
      if (settled) return;
      settled = true;
      req.off('aborted', onAbort);
      res.off('close', onClose);
      if (!res.writableEnded && !res.destroyed) {
        res.status(status).json(body);
      }
      resolve();
    };

    const headers = teraBoxRequestHeaders(cfg, { 'content-type': contentType });
    const rawLen = req.headers['content-length'];
    if (rawLen !== undefined && Number.isFinite(Number(rawLen))) {
      headers['content-length'] = String(Number(rawLen));
    } else if (req.headers['transfer-encoding']) {
      headers['transfer-encoding'] = String(req.headers['transfer-encoding']);
    }

    const upReq = transport.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        path: targetUrl.pathname + targetUrl.search,
        method: 'POST',
        headers,
      },
      (upRes) => {
        const chunks = [];
        let responseBytes = 0;
        upRes.on('data', (c) => {
          responseBytes += c.length;
          if (responseBytes <= MAX_UPSTREAM_JSON_BYTES) chunks.push(c);
        });
        upRes.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = {};
          try {
            parsed = JSON.parse(text || '{}');
          } catch {
            parsed = {};
          }
          const code = upRes.statusCode || 502;
          if (code >= 200 && code < 300 && parsed.md5) {
            finish(200, { ok: true, partseq, md5: parsed.md5 });
            return;
          }
          finish(code >= 400 && code < 600 ? code : 502, {
            ok: false,
            error: parsed.error_msg || `TeraBox chunk ${partseq + 1} failed (HTTP ${code}).`,
          });
        });
        upRes.on('error', () => {
          finish(502, { ok: false, error: 'Connection lost reading TeraBox chunk response.' });
        });
      }
    );

    upReq.setTimeout(0);
    upReq.on('error', (err) => {
      if (clientAborted) {
        finish(499, { ok: false, error: 'Upload canceled by client.' });
      } else {
        finish(502, {
          ok: false,
          error: err?.message ? `TeraBox chunk upload failed: ${err.message}` : 'TeraBox chunk upload failed.',
        });
      }
    });

    const onAbort = () => {
      clientAborted = true;
      upReq.destroy(new Error('CLIENT_ABORTED'));
    };
    const onClose = () => {
      if (!res.writableEnded) {
        clientAborted = true;
        upReq.destroy(new Error('CLIENT_CLOSED'));
      }
    };
    req.on('aborted', onAbort);
    res.on('close', onClose);
    req.pipe(upReq);
  });
});

app.post('/api/terabox/upload/complete/:sessionId', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const session = teraboxUploadSessions.get(sessionId);
  if (!session) {
    return res.status(404).json({ ok: false, error: 'TeraBox upload session not found or expired.' });
  }
  const cfg = getEffectiveTeraBoxConfig();
  if (!cfg) {
    return res.status(503).json({ ok: false, error: 'TeraBox Cloud Storage is not connected.' });
  }
  try {
    const created = await teraBoxCreateFile(cfg, session);
    teraboxUploadSessions.delete(sessionId);
    const fsId = String(created.json?.fs_id || '').trim();
    if (!fsId || (created.json?.errno !== undefined && Number(created.json.errno) !== 0)) {
      return res.status(502).json({
        ok: false,
        error: created.json?.errmsg || `TeraBox create failed (errno ${created.json?.errno ?? created.status}).`,
      });
    }
    if (session.purpose === 'cover') {
      knownCoverFsIds.add(fsId);
      return res.status(201).json({
        ok: true,
        id: 'tb-' + fsId,
        photoUrl: '/api/terabox/cover/' + encodeURIComponent(fsId),
      });
    }
    return res.status(201).json({
      ok: true,
      mode: 'TERABOX_CLOUD',
      file: {
        id: 'tb-' + fsId,
        fsId,
        remotePath: String(created.json?.path || session.remotePath),
        originalName: session.safeName,
        sizeBytes: Number(created.json?.size) || session.sizeBytes,
        md5: session.blockList[0] || '',
        storage: 'TERABOX_CLOUD',
        uploadedAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to finalize file on TeraBox.',
    });
  }
});

app.delete('/api/terabox/upload/cancel/:sessionId', requireAdmin, (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  teraboxUploadSessions.delete(sessionId);
  return res.json({ ok: true });
});

// Legacy Render disk staging endpoints permanently disabled (Cloud Storage Only)
app.all(['/api/upload', '/api/upload/*'], requireAdmin, (_req, res) => {
  return res.status(410).json({
    ok: false,
    error: 'Local Render staging uploads are disabled. Files stream directly to Cloud Storage.',
  });
});

app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'Request payload too large.' });
  }
  return res.status(500).json({ ok: false, error: 'Internal server error.' });
});

function handleShutdown() {
  for (const res of publicSseClients) {
    try { res.end(); } catch {}
  }
  for (const res of adminSseClients) {
    try { res.end(); } catch {}
  }
  publicSseClients.clear();
  adminSseClients.clear();
  Promise.race([
    persistCloudStateNow().catch(() => false),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]).finally(() => {
    process.exit(0);
  });
}

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);

void hydrateCloudState(false);

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`${SITE_NAME} running on http://0.0.0.0:${PORT}`);
});
server.timeout = 0;
server.requestTimeout = 0;
server.headersTimeout = 120000;
