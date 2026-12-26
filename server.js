import 'dotenv/config';
import express from 'express';
import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dns from 'dns';
import net from 'net';
import os from 'os';
import multer from 'multer';
import { fileURLToPath } from 'url';
import { MongoClient } from 'mongodb';
import {
  MEDIAFIRE_DEFAULT_FOLDER,
  buildMediaFireCanonicalUrl,
  deleteMediaFireFile,
  ensureMediaFireFolder,
  getMediaFireFileLinks,
  getMediaFireFolderInfo,
  getMediaFireSessionToken,
  getMediaFireUserInfo,
  isSafeMediaFireUrl,
  isValidMediaFireFolderKey,
  isValidMediaFireKey,
  listMediaFireFolderContent,
  parseMediaFireShareUrl,
  renewMediaFireSessionToken,
  sanitizeMediaFireFolderName,
  uploadFileStreamToMediaFire,
} from './mediafire-client.js';
import {
  TERABOX_DEFAULT_FOLDER,
  buildTeraBoxCanonicalShareUrl,
  createTeraBoxShareLink,
  deleteTeraBoxFile,
  getTeraBoxQuota,
  isSafeTeraBoxUrl,
  isValidTeraBoxShareKey,
  listTeraBoxDirectory,
  parseTeraBoxShareUrl,
  sanitizeTeraBoxFolderPath,
  sanitizeTeraBoxNdusCookie,
} from './terabox-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const SITE_NAME = (process.env.SITE_NAME || 'LMODS').trim();
const PUBLIC_SITE_URL = (() => {
  const raw = String(process.env.PUBLIC_SITE_URL || process.env.APP_URL || 'https://gmod-store.onrender.com').trim();
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || u.protocol === 'http:') {
      return u.origin;
    }
  } catch {
    // Fall back to canonical Render URL
  }
  return 'https://gmod-store.onrender.com';
})();
const ALLOWED_PUBLIC_HOSTS = new Set([
  'gmod-store.onrender.com',
  'lmod-mediafire.onrender.com',
]);

function resolvePublicSiteUrl(req) {
  const rawHost = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .split(':')[0];
  if (ALLOWED_PUBLIC_HOSTS.has(rawHost)) {
    return 'https://' + rawHost;
  }
  return PUBLIC_SITE_URL;
}
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DEVICE_COOKIE = 'mf_device_id';
const DEVICE_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;
const ADMIN_SESSION_COOKIE = 'mf_admin_session';
const ADMIN_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 10;
const MAX_PUBLIC_SSE_CLIENTS = 200;
const MAX_ADMIN_SSE_CLIENTS = 25;
const SSE_HEARTBEAT_MS = 25000;
const MAX_COVER_BYTES = 8 * 1024 * 1024;
const MAX_UPSTREAM_JSON_BYTES = 512 * 1024;
const CLOUD_STATE_COLLECTION = 'vault_store_state';
const CLOUD_STATE_KEY = 'primary_vault_state';
const CLOUD_AUTH_COLLECTION = 'vault_store_auth';
const CLOUD_AUTH_KEY = 'admin_auth_state';
const LOCAL_DATA_DIR = path.join(__dirname, 'data');
const LOCAL_STATE_FILE = path.join(LOCAL_DATA_DIR, 'vault-local-state.json');
const LOCAL_AUTH_FILE = path.join(LOCAL_DATA_DIR, 'vault-local-auth.json');

let DARKRED_HOSTED_URL = (process.env.DARKRED_HOSTED_URL || '').trim().replace(/\/+$/, '');
let DARKRED_DB_URL = (process.env.DARKRED_DB_URL || '').trim();
const MONGODB_URI = (process.env.MONGODB_URI || process.env.MONGO_URL || '').trim();
const MONGODB_DB_NAME_ENV = (process.env.MONGODB_DB_NAME || process.env.MONGO_DB_NAME || '').trim();
function resolveMongoDbName(uri, explicitName) {
  if (explicitName) return explicitName.slice(0, 64);
  if (!uri) return 'darkred_mediafire_vault';
  try {
    const u = new URL(uri.replace(/^mongodb\+srv:\/\//i, 'https://').replace(/^mongodb:\/\//i, 'http://'));
    const seg = decodeURIComponent(String(u.pathname || '').replace(/^\/+/, '').split('/')[0] || '').trim();
    if (seg && /^[a-zA-Z0-9_-]{1,64}$/.test(seg)) return seg;
  } catch {
    // Fallback to default database name
  }
  return 'darkred_mediafire_vault';
}

const MONGODB_DB_NAME = resolveMongoDbName(MONGODB_URI, MONGODB_DB_NAME_ENV);

function hasDirectMongo() {
  return Boolean(MONGODB_URI && /^mongodb(\+srv)?:\/\//i.test(MONGODB_URI));
}

function hasDarkRedHostedDb() {
  return Boolean(DARKRED_HOSTED_URL && DARKRED_DB_URL);
}

function hasPersistentCloudDb() {
  return hasDirectMongo() || hasDarkRedHostedDb();
}

function sanitizeDbError(err) {
  const raw = err instanceof Error ? err.message : String(err || 'Database error');
  return raw
    .replace(/mongodb(\+srv)?:\/\/[^\s"'`]+/gi, 'mongodb://[redacted]')
    .replace(/([?&]key=)[^&\s"'`]+/gi, '$1[redacted]')
    .replace(/([?&](?:pass|password|token|secret)=)[^&\s"'`]+/gi, '$1[redacted]')
    .slice(0, 220);
}

function isCollectionNotFoundError(err) {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /collection\s+["'`]?[^"'`\s]+["'`]?\s+not\s+found|namespace\s+not\s+found|ns\s+not\s+found/i.test(msg);
}

const MAX_MONGODB_METADATA_BYTES = 1024 * 1024;
const FORBIDDEN_BINARY_FIELDS = new Set([
  'fileData',
  'fileBuffer',
  'binary',
  'base64',
  'contentBase64',
  'blob',
  'apkData',
  'rawBytes',
]);

function isValidGoogleDriveFileId(id) {
  return /^[a-zA-Z0-9_-]{4,128}$/.test(String(id || '').trim());
}

function isValidGoogleDriveRemoteId(id) {
  return /^gd-[a-zA-Z0-9_-]{4,128}$/.test(String(id || '').trim());
}

function containsBinaryOrDataUrl(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return false;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return true;
  if (typeof value === 'string') {
    const trimmed = value.trimStart();
    if (/^data:/i.test(trimmed)) return true;
    return false;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsBinaryOrDataUrl(item, depth + 1)) return true;
    }
    return false;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_BINARY_FIELDS.has(k) && v !== null && v !== undefined && v !== '') {
        return true;
      }
      if (containsBinaryOrDataUrl(v, depth + 1)) return true;
    }
  }
  return false;
}

function assertMetadataOnlySnapshot(collection, snapshot) {
  if (containsBinaryOrDataUrl(snapshot)) {
    throw new Error(`Blocked non-metadata binary or data URL payload for "${collection}". Upload files to Google Drive only.`);
  }
  const byteSize = Buffer.byteLength(JSON.stringify(snapshot || {}), 'utf8');
  if (byteSize > MAX_MONGODB_METADATA_BYTES) {
    throw new Error(`Metadata document for "${collection}" exceeds 1 MB limit. Store APKs and large files in Google Drive only.`);
  }
  return byteSize;
}

function getMetadataFootprintBytes() {
  try {
    return Buffer.byteLength(JSON.stringify(buildCloudStateSnapshot()), 'utf8');
  } catch {
    return 0;
  }
}

let mongoClient = null;
let mongoConnectPromise = null;
const dbStatusState = {
  connected: false,
  lastSyncedAt: '',
  lastError: '',
};

const GOOGLE_DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.readonly',
];
const GOOGLE_DRIVE_CHUNK_SIZE = 8 * 1024 * 1024;
const GOOGLE_DRIVE_DEFAULT_FOLDER = 'DarkRedVault';
const GOOGLE_DRIVE_MANIFEST_NAME = '.darkred_vault_manifest.json';
const MAX_GOOGLE_DRIVE_CACHE_ITEMS = 200;
const ALLOWED_GOOGLE_DRIVE_HOSTS = new Set([
  'www.googleapis.com',
  'googleapis.com',
  'content.googleapis.com',
  'drive.google.com',
  'drive.usercontent.google.com',
]);

const GOOGLE_OAUTH_CLIENT_ID = (
  process.env.GOOGLE_CLIENT_ID ||
  process.env.GOOGLE_OAUTH_CLIENT_ID ||
  ''
).trim();

function loadFirebaseWebConfig() {
  try {
    const rawJson = (process.env.FIREBASE_WEB_CONFIG_JSON || '').trim();
    if (rawJson) {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object' && parsed.apiKey) {
        return {
          apiKey: String(parsed.apiKey || ''),
          authDomain: String(parsed.authDomain || ''),
          projectId: String(parsed.projectId || ''),
          storageBucket: String(parsed.storageBucket || ''),
          messagingSenderId: String(parsed.messagingSenderId || ''),
          appId: String(parsed.appId || ''),
          oAuthClientId: String(parsed.oAuthClientId || ''),
        };
      }
    }
  } catch {
    // Ignore malformed FIREBASE_WEB_CONFIG_JSON env var
  }

  const envApiKey = (process.env.FIREBASE_API_KEY || '').trim();
  const envAuthDomain = (process.env.FIREBASE_AUTH_DOMAIN || '').trim();
  const envProjectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  if (envApiKey && envAuthDomain && envProjectId) {
    return {
      apiKey: envApiKey,
      authDomain: envAuthDomain,
      projectId: envProjectId,
      storageBucket: (process.env.FIREBASE_STORAGE_BUCKET || '').trim(),
      messagingSenderId: (process.env.FIREBASE_MESSAGING_SENDER_ID || '').trim(),
      appId: (process.env.FIREBASE_APP_ID || '').trim(),
      oAuthClientId: GOOGLE_OAUTH_CLIENT_ID,
    };
  }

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
          oAuthClientId: String(parsed.oAuthClientId || ''),
        };
      }
    }
  } catch {
    // Ignore unreadable firebase config
  }
  return null;
}

const FIREBASE_WEB_CONFIG = loadFirebaseWebConfig();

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
  if (MONGODB_URI) {
    return crypto.createHash('sha256').update(`vault-device-salt:${MONGODB_URI}`).digest('hex');
  }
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
  googleDriveReleases: {},
  googleDriveVaultCache: [],
  googleDriveVaultSyncedAt: '',
  mediafireReleases: {},
  teraboxReleases: {},
};

function sanitizeGoogleDriveWebViewLink(rawUrl, driveFileId) {
  const safeId = isValidGoogleDriveFileId(driveFileId) ? String(driveFileId).trim() : '';
  const fallback = safeId ? `https://drive.google.com/file/d/${encodeURIComponent(safeId)}/view` : '';
  const raw = String(rawUrl || '').trim();
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'drive.google.com') {
      return parsed.toString().slice(0, 320);
    }
  } catch {
    // Fall back to canonical Google Drive viewer URL
  }
  return fallback;
}

function sanitizeGoogleDriveVaultCache(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const clean = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const driveFileId = String(raw.driveFileId || raw.id || '').trim();
    if (!isValidGoogleDriveFileId(driveFileId) || seen.has(driveFileId)) continue;
    const name = path.basename(String(raw.name || 'file.bin').trim() || 'file.bin').slice(0, 180);
    if (!name || name === GOOGLE_DRIVE_MANIFEST_NAME) continue;
    seen.add(driveFileId);
    const sizeBytes = Number.isFinite(Number(raw.sizeBytes ?? raw.size))
      ? Math.max(0, Math.floor(Number(raw.sizeBytes ?? raw.size)))
      : 0;
    const shared = typeof raw.shared === 'boolean' ? raw.shared : false;
    const uploadedVia = raw.uploadedVia === 'app' || raw.uploadedVia === 'drive-app' ? raw.uploadedVia : '';
    clean.push({
      driveFileId,
      name,
      sizeBytes,
      md5: String(raw.md5 || raw.md5Checksum || '').trim().slice(0, 64),
      mtime: String(raw.mtime || raw.modifiedTime || '').trim().slice(0, 48),
      mimeType: String(raw.mimeType || '').trim().slice(0, 120),
      shared,
      webViewLink: sanitizeGoogleDriveWebViewLink(raw.webViewLink, driveFileId),
      uploadedVia,
    });
    if (clean.length >= MAX_GOOGLE_DRIVE_CACHE_ITEMS) break;
  }
  return clean;
}

function upsertGoogleDriveVaultCacheEntry(entry) {
  if (!entry || !isValidGoogleDriveFileId(entry.driveFileId)) return;
  const normalized = sanitizeGoogleDriveVaultCache([entry])[0];
  if (!normalized) return;
  const current = Array.isArray(analyticsState.googleDriveVaultCache)
    ? analyticsState.googleDriveVaultCache
    : [];
  const filtered = current.filter((item) => item && item.driveFileId !== normalized.driveFileId);
  analyticsState.googleDriveVaultCache = [normalized, ...filtered].slice(0, MAX_GOOGLE_DRIVE_CACHE_ITEMS);
  if (!analyticsState.googleDriveVaultSyncedAt) {
    analyticsState.googleDriveVaultSyncedAt = new Date().toISOString();
  }
}

function removeGoogleDriveVaultCacheEntry(fileId) {
  const cleanId = String(fileId || '').trim();
  if (!cleanId) return;
  const current = Array.isArray(analyticsState.googleDriveVaultCache)
    ? analyticsState.googleDriveVaultCache
    : [];
  analyticsState.googleDriveVaultCache = current.filter((item) => item && item.driveFileId !== cleanId);
}

function collectPublishedDriveFileIds() {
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
  return publishedIds;
}

function enrichVaultCacheItems(rawItems) {
  const publishedIds = collectPublishedDriveFileIds();
  return sanitizeGoogleDriveVaultCache(rawItems).map((item) => {
    const published = publishedIds.has(item.driveFileId);
    const uploadedVia = item.uploadedVia || (published ? 'app' : item.shared ? 'app' : 'drive-app');
    return {
      ...item,
      published,
      uploadedVia,
    };
  });
}

let claimedAdminState = null;
let adminSessionsState = [];
let googleDriveConfigState = null;
let mediafireConfigState = null;
let teraboxConfigState = null;
let activeStorageProvider = 'GOOGLE_DRIVE';
const googleDriveUploadSessions = new Map();
const MAX_MEDIAFIRE_UPLOAD_BYTES = 500 * 1024 * 1024;
const mediafireUploadTemp = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename: (_req, _file, cb) => cb(null, `mf-up-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`),
  }),
  limits: { fileSize: MAX_MEDIAFIRE_UPLOAD_BYTES, files: 1 },
});

function getMediaFireEnvConfig() {
  const appId = String(process.env.MEDIAFIRE_APP_ID || '').trim();
  const apiKey = String(process.env.MEDIAFIRE_API_KEY || '').trim();
  const email = String(process.env.MEDIAFIRE_EMAIL || '').trim();
  const password = String(process.env.MEDIAFIRE_PASSWORD || '');
  const folderKey = String(process.env.MEDIAFIRE_FOLDER_KEY || '').trim();
  return {
    appId,
    apiKey,
    email,
    password,
    folderKey,
    configured: Boolean(appId && email && password),
  };
}

function getTeraBoxEnvConfig() {
  const accessToken = String(process.env.TERABOX_ACCESS_TOKEN || '').trim();
  const ndusCookie = sanitizeTeraBoxNdusCookie(process.env.TERABOX_NDUS_COOKIE || '');
  const folderPath = sanitizeTeraBoxFolderPath(process.env.TERABOX_FOLDER_PATH || TERABOX_DEFAULT_FOLDER);
  return {
    accessToken,
    ndusCookie,
    folderPath,
    authType: accessToken ? 'oauth' : ndusCookie ? 'cookie' : '',
    configured: Boolean(accessToken || ndusCookie),
  };
}

function getActiveTeraBoxAuth() {
  if (teraboxConfigState && teraboxConfigState.authType === 'oauth' && teraboxConfigState.accessToken) {
    return {
      authType: 'oauth',
      accessToken: teraboxConfigState.accessToken,
      ndusCookie: '',
      folderPath: sanitizeTeraBoxFolderPath(teraboxConfigState.folderPath || TERABOX_DEFAULT_FOLDER),
    };
  }
  if (teraboxConfigState && teraboxConfigState.authType === 'cookie' && teraboxConfigState.ndusCookie) {
    return {
      authType: 'cookie',
      accessToken: '',
      ndusCookie: teraboxConfigState.ndusCookie,
      folderPath: sanitizeTeraBoxFolderPath(teraboxConfigState.folderPath || TERABOX_DEFAULT_FOLDER),
    };
  }
  const envCfg = getTeraBoxEnvConfig();
  if (envCfg.configured) {
    return {
      authType: envCfg.authType,
      accessToken: envCfg.accessToken,
      ndusCookie: envCfg.ndusCookie,
      folderPath: envCfg.folderPath,
    };
  }
  return null;
}

function buildSafeTeraBoxSummary() {
  const envCfg = getTeraBoxEnvConfig();
  const cfg = teraboxConfigState;
  const connected = Boolean(
    cfg && ((cfg.authType === 'oauth' && cfg.accessToken) || (cfg.authType === 'cookie' && cfg.ndusCookie))
  );
  return {
    connected,
    envConfigured: envCfg.configured,
    authType: (cfg && cfg.authType) || '',
    folderPath: (cfg && cfg.folderPath) || envCfg.folderPath || TERABOX_DEFAULT_FOLDER,
    quota: (cfg && cfg.quota) || null,
    connectedAt: (cfg && cfg.connectedAt) || '',
    authSource: (cfg && cfg.authSource) || (envCfg.configured ? 'env' : 'none'),
  };
}

function collectPublishedTeraBoxKeys() {
  const set = new Set();
  const tbMap =
    analyticsState.teraboxReleases && typeof analyticsState.teraboxReleases === 'object'
      ? analyticsState.teraboxReleases
      : {};
  for (const [modId, rel] of Object.entries(tbMap)) {
    if (!rel || typeof rel !== 'object') continue;
    if (rel.teraboxFsId) set.add(String(rel.teraboxFsId));
    if (rel.teraboxShareKey) set.add(String(rel.teraboxShareKey));
    if (String(modId).startsWith('tb-')) set.add(String(modId).slice(3));
  }
  return set;
}

function normalizeActiveStorageProvider(raw) {
  const v = String(raw || '').trim().toUpperCase();
  if (v === 'MEDIAFIRE') return 'MEDIAFIRE';
  if (v === 'TERABOX' || v === 'TERABOX_CLOUD') return 'TERABOX';
  return 'GOOGLE_DRIVE';
}

function buildSafeMediaFireSummary() {
  const envCfg = getMediaFireEnvConfig();
  const cfg = mediafireConfigState;
  const connected = Boolean(cfg && cfg.sessionToken);
  return {
    connected,
    envConfigured: envCfg.configured,
    email: (cfg && cfg.email) || '',
    displayName: (cfg && cfg.displayName) || (cfg && cfg.email) || 'MediaFire',
    appId: (cfg && cfg.appId) || '',
    hasApiKey: Boolean((cfg && cfg.apiKey) || envCfg.apiKey),
    folderName: (cfg && cfg.folderName) || MEDIAFIRE_DEFAULT_FOLDER,
    folderKey: (cfg && cfg.folderKey) || 'myfiles',
    premium: Boolean(cfg && cfg.premium),
    quota: (cfg && cfg.quota) || null,
    connectedAt: (cfg && cfg.connectedAt) || '',
    authSource: (cfg && cfg.authSource) || (envCfg.configured ? 'env' : 'none'),
  };
}

async function ensureActiveMediaFireSession() {
  const envCfg = getMediaFireEnvConfig();
  if (mediafireConfigState && mediafireConfigState.sessionToken) {
    try {
      const renewed = await renewMediaFireSessionToken(mediafireConfigState.sessionToken);
      if (renewed && renewed !== mediafireConfigState.sessionToken) {
        mediafireConfigState.sessionToken = renewed;
        await persistCloudAuthNow().catch(() => {});
      }
      return mediafireConfigState.sessionToken;
    } catch {
      // Fall through to env re-login if configured
    }
  }
  if (envCfg.configured) {
    const auth = await getMediaFireSessionToken({
      email: envCfg.email,
      password: envCfg.password,
      applicationId: envCfg.appId,
      apiKey: envCfg.apiKey,
    });
    const info = await getMediaFireUserInfo(auth.sessionToken);
    let folder = { folderKey: envCfg.folderKey || 'myfiles', folderName: MEDIAFIRE_DEFAULT_FOLDER };
    if (envCfg.folderKey && isValidMediaFireFolderKey(envCfg.folderKey)) {
      folder = await getMediaFireFolderInfo(auth.sessionToken, envCfg.folderKey).catch(() => folder);
    } else {
      folder = await ensureMediaFireFolder(auth.sessionToken, MEDIAFIRE_DEFAULT_FOLDER).catch(() => folder);
    }
    mediafireConfigState = {
      sessionToken: auth.sessionToken,
      email: info.email || envCfg.email,
      displayName: info.displayName,
      appId: envCfg.appId,
      folderKey: folder.folderKey,
      folderName: folder.folderName,
      premium: info.premium,
      quota: info.quota,
      authSource: 'env',
      connectedAt: new Date().toISOString(),
    };
    await persistCloudAuthNow().catch(() => {});
    return mediafireConfigState.sessionToken;
  }
  throw new Error('MediaFire is not connected or your session expired. Reconnect in Admin Panel.');
}

async function withMediaFireSession(fn) {
  let token = '';
  if (mediafireConfigState && mediafireConfigState.sessionToken) {
    token = mediafireConfigState.sessionToken;
  } else {
    token = await ensureActiveMediaFireSession();
  }
  try {
    return await fn(token);
  } catch (err) {
    const code = Number(err?.mfCode);
    if (code === 105 || code === 109 || code === 110) {
      const refreshed = await ensureActiveMediaFireSession();
      return await fn(refreshed);
    }
    throw err;
  }
}

function collectPublishedMediaFireKeys() {
  const keys = new Set();
  const mfMap =
    analyticsState.mediafireReleases && typeof analyticsState.mediafireReleases === 'object'
      ? analyticsState.mediafireReleases
      : {};
  for (const [modId, rel] of Object.entries(mfMap)) {
    if (!rel || typeof rel !== 'object') continue;
    if (rel.mediafireQuickKey) keys.add(String(rel.mediafireQuickKey));
    if (Array.isArray(rel.attachments)) {
      for (const att of rel.attachments) {
        if (att && att.mediafireQuickKey) keys.add(String(att.mediafireQuickKey));
      }
    }
    if (String(modId).startsWith('mf-')) keys.add(String(modId).slice(3));
  }
  return keys;
}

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

function isRenderRuntime() {
  return Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_HOSTNAME);
}

function shouldUseLocalDiskStorage() {
  if (isRenderRuntime()) return false;
  if (hasPersistentCloudDb()) return false;
  if (String(process.env.DISABLE_LOCAL_DISK_STORAGE || '').trim().toLowerCase() === 'true') return false;
  return true;
}

function cleanupDisallowedLocalDiskFiles() {
  if (shouldUseLocalDiskStorage()) return;
  try {
    if (fs.existsSync(LOCAL_DATA_DIR)) {
      for (const entry of fs.readdirSync(LOCAL_DATA_DIR)) {
        if (entry === 'vault-local-state.json' || entry === 'vault-local-auth.json' || /\.tmp$/i.test(entry)) {
          fs.rmSync(path.join(LOCAL_DATA_DIR, entry), { force: true });
        }
      }
      if (fs.readdirSync(LOCAL_DATA_DIR).length === 0) {
        fs.rmdirSync(LOCAL_DATA_DIR);
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}

function readLocalJsonSafe(filePath) {
  if (!shouldUseLocalDiskStorage()) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeLocalJsonAtomic(filePath, data) {
  if (!shouldUseLocalDiskStorage()) return false;
  try {
    fs.mkdirSync(LOCAL_DATA_DIR, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    return false;
  }
}

let localBackupLoaded = false;

function ensureLocalBackupLoaded() {
  if (localBackupLoaded) return;
  localBackupLoaded = true;
  if (!shouldUseLocalDiskStorage()) return;

  const stateDoc = readLocalJsonSafe(LOCAL_STATE_FILE);
  if (stateDoc) {
    if (Array.isArray(stateDoc.visits)) analyticsState.visits = stateDoc.visits;
    if (stateDoc.loves && typeof stateDoc.loves === 'object') analyticsState.loves = stateDoc.loves;
    if (stateDoc.downloads && typeof stateDoc.downloads === 'object') analyticsState.downloads = stateDoc.downloads;
    if (stateDoc.remoteMeta && typeof stateDoc.remoteMeta === 'object') analyticsState.remoteMeta = stateDoc.remoteMeta;
    if (Array.isArray(stateDoc.hiddenRemoteIds)) analyticsState.hiddenRemoteIds = stateDoc.hiddenRemoteIds;
    if (
      stateDoc.googleDriveReleases &&
      typeof stateDoc.googleDriveReleases === 'object' &&
      !Array.isArray(stateDoc.googleDriveReleases)
    ) {
      analyticsState.googleDriveReleases = stateDoc.googleDriveReleases;
    }
    if (Array.isArray(stateDoc.googleDriveVaultCache)) {
      analyticsState.googleDriveVaultCache = sanitizeGoogleDriveVaultCache(stateDoc.googleDriveVaultCache);
    }
    if (typeof stateDoc.googleDriveVaultSyncedAt === 'string') {
      analyticsState.googleDriveVaultSyncedAt = stateDoc.googleDriveVaultSyncedAt.slice(0, 48);
    }
    if (
      stateDoc.mediafireReleases &&
      typeof stateDoc.mediafireReleases === 'object' &&
      !Array.isArray(stateDoc.mediafireReleases)
    ) {
      analyticsState.mediafireReleases = stateDoc.mediafireReleases;
    }
    if (
      stateDoc.teraboxReleases &&
      typeof stateDoc.teraboxReleases === 'object' &&
      !Array.isArray(stateDoc.teraboxReleases)
    ) {
      analyticsState.teraboxReleases = stateDoc.teraboxReleases;
    }
    rebuildAnalyticsIndexes();
  }

  const authDoc = readLocalJsonSafe(LOCAL_AUTH_FILE);
  if (authDoc) {
    if (
      !claimedAdminState &&
      authDoc.claimedAdmin &&
      typeof authDoc.claimedAdmin.email === 'string' &&
      typeof authDoc.claimedAdmin.passwordHash === 'string' &&
      typeof authDoc.claimedAdmin.salt === 'string'
    ) {
      claimedAdminState = authDoc.claimedAdmin;
    }
    if (Array.isArray(authDoc.sessions)) {
      const mergedByHash = new Map();
      for (const s of authDoc.sessions) {
        if (s && typeof s.tokenHash === 'string' && typeof s.email === 'string') {
          mergedByHash.set(s.tokenHash, s);
        }
      }
      for (const s of adminSessionsState) mergedByHash.set(s.tokenHash, s);
      adminSessionsState = Array.from(mergedByHash.values()).slice(-50);
    }
    if (!googleDriveConfigState && authDoc.googleDriveConfig && typeof authDoc.googleDriveConfig === 'object') {
      googleDriveConfigState = authDoc.googleDriveConfig;
    }
    if (!mediafireConfigState && authDoc.mediafireConfig && typeof authDoc.mediafireConfig === 'object') {
      mediafireConfigState = authDoc.mediafireConfig;
    }
    if (!teraboxConfigState && authDoc.teraboxConfig && typeof authDoc.teraboxConfig === 'object') {
      teraboxConfigState = authDoc.teraboxConfig;
    }
    if (typeof authDoc.activeStorageProvider === 'string') {
      activeStorageProvider = normalizeActiveStorageProvider(authDoc.activeStorageProvider);
    }
  }
}

function getEntryTokenList(entry) {
  if (typeof entry === 'string' && entry) return [entry];
  if (entry && typeof entry === 'object' && Array.isArray(entry.tokens)) {
    return entry.tokens.filter((t) => typeof t === 'string' && t);
  }
  return [];
}

function mergeUniqueDeviceLists(localList, remoteList) {
  const merged = [];
  const tokenToIdx = new Map();
  const addEntry = (entry) => {
    const tokens = getEntryTokenList(entry);
    if (tokens.length === 0) return;
    let existingIdx = -1;
    for (const t of tokens) {
      const idx = tokenToIdx.get(t);
      if (idx !== undefined) {
        existingIdx = idx;
        break;
      }
    }
    if (existingIdx !== -1) {
      const target = merged[existingIdx];
      const set = new Set(target.tokens);
      for (const t of tokens) {
        if (!set.has(t)) {
          target.tokens.push(t);
          set.add(t);
          tokenToIdx.set(t, existingIdx);
        }
      }
      return;
    }
    const uniqueTokens = Array.from(new Set(tokens));
    const idx = merged.length;
    merged.push({
      tokens: uniqueTokens,
      at: entry && typeof entry === 'object' && typeof entry.at === 'string' ? entry.at : new Date().toISOString(),
    });
    for (const t of uniqueTokens) tokenToIdx.set(t, idx);
  };

  if (Array.isArray(remoteList)) {
    for (const entry of remoteList) addEntry(entry);
  }
  if (Array.isArray(localList)) {
    for (const entry of localList) addEntry(entry);
  }
  return merged;
}

function stripMongoId(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const { _id, ...rest } = doc;
  return rest;
}

async function getMongoDb() {
  if (!hasDirectMongo()) {
    throw new Error('Cloud MongoDB (MONGODB_URI) is not configured.');
  }
  if (mongoClient) {
    return mongoClient.db(MONGODB_DB_NAME);
  }
  if (!mongoConnectPromise) {
    mongoConnectPromise = (async () => {
      const client = new MongoClient(MONGODB_URI, {
        maxPoolSize: 5,
        serverSelectionTimeoutMS: 8000,
        connectTimeoutMS: 8000,
      });
      await client.connect();
      mongoClient = client;
      return client;
    })().catch((err) => {
      mongoConnectPromise = null;
      throw err;
    });
  }
  const client = await mongoConnectPromise;
  return client.db(MONGODB_DB_NAME);
}

async function darkRedDbPost(endpoint, payload, timeoutMs = 10000) {
  if (!hasDarkRedHostedDb()) {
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

async function findCloudDoc(collection, filter) {
  if (hasDirectMongo()) {
    const db = await getMongoDb();
    const doc = await db.collection(collection).findOne(filter);
    return stripMongoId(doc);
  }
  if (hasDarkRedHostedDb()) {
    try {
      const res = await darkRedDbPost('/api/hosted/find', {
        collection,
        filter,
        limit: 1,
      });
      return Array.isArray(res.documents) && res.documents[0] ? stripMongoId(res.documents[0]) : null;
    } catch (err) {
      if (isCollectionNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }
  return null;
}

async function upsertCloudDoc(collection, filter, doc) {
  const cleanDoc = stripMongoId(doc) || {};
  assertMetadataOnlySnapshot(collection, { ...filter, ...cleanDoc });
  if (hasDirectMongo()) {
    const db = await getMongoDb();
    await db.collection(collection).updateOne(
      filter,
      { $set: { ...filter, ...cleanDoc } },
      { upsert: true }
    );
    dbStatusState.connected = true;
    dbStatusState.lastSyncedAt = new Date().toISOString();
    dbStatusState.lastError = '';
    return { ok: true, provider: 'mongodb' };
  }

  let needsInsert = false;
  try {
    const upd = await darkRedDbPost('/api/hosted/updateOne', {
      collection,
      filter,
      update: { $set: { ...filter, ...cleanDoc } },
      upsert: true,
    });
    const matched = Number(upd.matchedCount ?? upd.upsertedCount ?? upd.modifiedCount ?? 0);
    if (matched <= 0) {
      needsInsert = true;
    }
  } catch (err) {
    if (isCollectionNotFoundError(err)) {
      needsInsert = true;
    } else {
      throw err;
    }
  }

  if (needsInsert) {
    const created = await darkRedDbPost('/api/hosted/insertOne', {
      collection,
      document: { ...filter, ...cleanDoc },
    });
    dbStatusState.connected = true;
    dbStatusState.lastSyncedAt = new Date().toISOString();
    dbStatusState.lastError = '';
    return created;
  }

  dbStatusState.connected = true;
  dbStatusState.lastSyncedAt = new Date().toISOString();
  dbStatusState.lastError = '';
  return { ok: true, provider: 'hosted_db' };
}

function buildSafeDatabaseSummary() {
  const mongo = hasDirectMongo();
  const hosted = hasDarkRedHostedDb();
  const provider = mongo ? 'mongodb' : hosted ? 'hosted_db' : isRenderRuntime() ? 'memory' : 'local';
  const label = mongo
    ? 'Cloud MongoDB'
    : hosted
      ? 'DarkRed Cloud DB'
      : isRenderRuntime()
        ? 'In-Memory Only (Zero Render Disk)'
        : 'Local Fallback Only';
  return {
    provider,
    label,
    configured: mongo || hosted,
    persistent: mongo || hosted,
    connected: Boolean((mongo || hosted) && dbStatusState.connected),
    dbName: mongo
      ? MONGODB_DB_NAME
      : hosted
        ? 'DarkRed Hosted DB'
        : isRenderRuntime()
          ? 'In-Memory (No Render Disk)'
          : 'data/',
    collections: [CLOUD_STATE_COLLECTION, CLOUD_AUTH_COLLECTION],
    metadataOnly: true,
    metadataBytes: getMetadataFootprintBytes(),
    fileStorageTarget: 'GOOGLE_DRIVE',
    zeroRenderDisk: !shouldUseLocalDiskStorage(),
    lastSyncedAt: dbStatusState.lastSyncedAt || '',
    lastError: dbStatusState.lastError || '',
  };
}

let cloudStateHydrated = false;
let cloudHydratePromise = null;

async function hydrateCloudState(force = false) {
  ensureLocalBackupLoaded();
  if (!hasPersistentCloudDb()) {
    cloudStateHydrated = true;
    dbStatusState.connected = false;
    dbStatusState.lastError = '';
    return true;
  }
  if (cloudStateHydrated && !force) return true;
  if (cloudHydratePromise && !force) return cloudHydratePromise;

  cloudHydratePromise = (async () => {
    try {
      const [stateDoc, authDoc] = await Promise.all([
        findCloudDoc(CLOUD_STATE_COLLECTION, { stateKey: CLOUD_STATE_KEY }),
        findCloudDoc(CLOUD_AUTH_COLLECTION, { stateKey: CLOUD_AUTH_KEY }),
      ]);

      let stateNeedsSeed = false;
      if (stateDoc && typeof stateDoc === 'object') {
        if (Array.isArray(stateDoc.visits)) {
          analyticsState.visits = mergeUniqueDeviceLists(analyticsState.visits, stateDoc.visits);
        }
        if (stateDoc.loves && typeof stateDoc.loves === 'object') {
          const allLoveKeys = new Set([
            ...Object.keys(analyticsState.loves || {}),
            ...Object.keys(stateDoc.loves || {}),
          ]);
          const mergedLoves = {};
          for (const key of allLoveKeys) {
            mergedLoves[key] = mergeUniqueDeviceLists(analyticsState.loves[key], stateDoc.loves[key]);
          }
          analyticsState.loves = mergedLoves;
        }
        if (stateDoc.downloads && typeof stateDoc.downloads === 'object') {
          const allDlKeys = new Set([
            ...Object.keys(analyticsState.downloads || {}),
            ...Object.keys(stateDoc.downloads || {}),
          ]);
          const mergedDownloads = {};
          for (const key of allDlKeys) {
            mergedDownloads[key] = mergeUniqueDeviceLists(analyticsState.downloads[key], stateDoc.downloads[key]);
          }
          analyticsState.downloads = mergedDownloads;
        }
        if (stateDoc.remoteMeta && typeof stateDoc.remoteMeta === 'object') {
          analyticsState.remoteMeta = { ...stateDoc.remoteMeta, ...analyticsState.remoteMeta };
        }
        if (Array.isArray(stateDoc.hiddenRemoteIds)) {
          analyticsState.hiddenRemoteIds = Array.from(
            new Set([...analyticsState.hiddenRemoteIds, ...stateDoc.hiddenRemoteIds])
          );
        }
        if (
          stateDoc.googleDriveReleases &&
          typeof stateDoc.googleDriveReleases === 'object' &&
          !Array.isArray(stateDoc.googleDriveReleases)
        ) {
          analyticsState.googleDriveReleases = {
            ...stateDoc.googleDriveReleases,
            ...analyticsState.googleDriveReleases,
          };
        }
        if (Array.isArray(stateDoc.googleDriveVaultCache)) {
          const remoteCache = sanitizeGoogleDriveVaultCache(stateDoc.googleDriveVaultCache);
          const remoteSyncedAt =
            typeof stateDoc.googleDriveVaultSyncedAt === 'string'
              ? stateDoc.googleDriveVaultSyncedAt.slice(0, 48)
              : '';
          const localCache = sanitizeGoogleDriveVaultCache(analyticsState.googleDriveVaultCache);
          const localSyncedAt = analyticsState.googleDriveVaultSyncedAt || '';
          const remoteTime = Date.parse(remoteSyncedAt) || 0;
          const localTime = Date.parse(localSyncedAt) || 0;
          if (remoteCache.length > 0 && (localCache.length === 0 || remoteTime >= localTime)) {
            analyticsState.googleDriveVaultCache = remoteCache;
            analyticsState.googleDriveVaultSyncedAt = remoteSyncedAt || localSyncedAt;
          } else if (localCache.length > 0 && remoteCache.length > 0) {
            const byId = new Map();
            for (const it of remoteCache) byId.set(it.driveFileId, it);
            for (const it of localCache) byId.set(it.driveFileId, it);
            analyticsState.googleDriveVaultCache = Array.from(byId.values()).slice(0, MAX_GOOGLE_DRIVE_CACHE_ITEMS);
            analyticsState.googleDriveVaultSyncedAt = localSyncedAt || remoteSyncedAt;
          }
        }
        if (
          stateDoc.mediafireReleases &&
          typeof stateDoc.mediafireReleases === 'object' &&
          !Array.isArray(stateDoc.mediafireReleases)
        ) {
          analyticsState.mediafireReleases = {
            ...stateDoc.mediafireReleases,
            ...analyticsState.mediafireReleases,
          };
        }
        if (
          stateDoc.teraboxReleases &&
          typeof stateDoc.teraboxReleases === 'object' &&
          !Array.isArray(stateDoc.teraboxReleases)
        ) {
          analyticsState.teraboxReleases = {
            ...stateDoc.teraboxReleases,
            ...analyticsState.teraboxReleases,
          };
        }
        rebuildAnalyticsIndexes();
      } else {
        stateNeedsSeed = true;
      }

      let authNeedsSeed = false;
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
        if (authDoc.googleDriveConfig && typeof authDoc.googleDriveConfig === 'object') {
          googleDriveConfigState = authDoc.googleDriveConfig;
        }
        if (authDoc.mediafireConfig && typeof authDoc.mediafireConfig === 'object') {
          mediafireConfigState = authDoc.mediafireConfig;
        }
        if (authDoc.teraboxConfig && typeof authDoc.teraboxConfig === 'object') {
          teraboxConfigState = authDoc.teraboxConfig;
        }
        if (typeof authDoc.activeStorageProvider === 'string') {
          activeStorageProvider = normalizeActiveStorageProvider(authDoc.activeStorageProvider);
        }
      } else {
        authNeedsSeed = true;
      }

      writeLocalJsonAtomic(LOCAL_STATE_FILE, buildCloudStateSnapshot());
      writeLocalJsonAtomic(LOCAL_AUTH_FILE, buildCloudAuthSnapshot());

      // Auto-create missing collections on first boot so subsequent reads/writes never hit "not found"
      if (stateNeedsSeed) {
        await upsertCloudDoc(CLOUD_STATE_COLLECTION, { stateKey: CLOUD_STATE_KEY }, buildCloudStateSnapshot()).catch(
          (err) => {
            dbStatusState.lastError = sanitizeDbError(err);
          }
        );
      }
      if (authNeedsSeed) {
        await upsertCloudDoc(CLOUD_AUTH_COLLECTION, { stateKey: CLOUD_AUTH_KEY }, buildCloudAuthSnapshot()).catch(
          (err) => {
            dbStatusState.lastError = sanitizeDbError(err);
          }
        );
      }

      dbStatusState.connected = true;
      dbStatusState.lastSyncedAt = new Date().toISOString();
      if (!stateNeedsSeed && !authNeedsSeed) {
        dbStatusState.lastError = '';
      }
      cloudStateHydrated = true;
      return true;
    } catch (err) {
      dbStatusState.connected = false;
      dbStatusState.lastError = sanitizeDbError(err);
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
    googleDriveReleases: analyticsState.googleDriveReleases,
    googleDriveVaultCache: sanitizeGoogleDriveVaultCache(analyticsState.googleDriveVaultCache),
    googleDriveVaultSyncedAt: String(analyticsState.googleDriveVaultSyncedAt || '').slice(0, 48),
    mediafireReleases: analyticsState.mediafireReleases,
    teraboxReleases: analyticsState.teraboxReleases,
    updatedAt: new Date().toISOString(),
  };
}

function buildCloudAuthSnapshot() {
  return {
    stateKey: CLOUD_AUTH_KEY,
    claimedAdmin: claimedAdminState,
    sessions: adminSessionsState.slice(-50),
    googleDriveConfig: googleDriveConfigState,
    mediafireConfig: mediafireConfigState,
    teraboxConfig: teraboxConfigState,
    activeStorageProvider: normalizeActiveStorageProvider(activeStorageProvider),
    updatedAt: new Date().toISOString(),
  };
}

function persistCloudStateNow() {
  if (analyticsFlushTimer) {
    clearTimeout(analyticsFlushTimer);
    analyticsFlushTimer = null;
  }
  const snapshot = buildCloudStateSnapshot();
  writeLocalJsonAtomic(LOCAL_STATE_FILE, snapshot);
  if (!hasPersistentCloudDb()) {
    return Promise.resolve(true);
  }
  const job = cloudStateSyncQueue
    .catch(() => {})
    .then(async () => {
      try {
        await upsertCloudDoc(CLOUD_STATE_COLLECTION, { stateKey: CLOUD_STATE_KEY }, snapshot);
        cloudStateHydrated = true;
        return true;
      } catch (err) {
        dbStatusState.connected = false;
        dbStatusState.lastError = sanitizeDbError(err);
        throw err;
      }
    });
  cloudStateSyncQueue = job.catch(() => false);
  return job;
}

function scheduleAnalyticsSave() {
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
  const snapshot = buildCloudAuthSnapshot();
  writeLocalJsonAtomic(LOCAL_AUTH_FILE, snapshot);
  if (!hasPersistentCloudDb()) return Promise.resolve(true);
  const job = cloudAuthSyncQueue
    .catch(() => {})
    .then(async () => {
      try {
        await upsertCloudDoc(CLOUD_AUTH_COLLECTION, { stateKey: CLOUD_AUTH_KEY }, snapshot);
        return true;
      } catch (err) {
        dbStatusState.connected = false;
        dbStatusState.lastError = sanitizeDbError(err);
        throw err;
      }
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

function sumPreservedEngagementTotals(analytics) {
  const src = analytics && typeof analytics === 'object' ? analytics : analyticsState;
  let totalLoves = 0;
  let totalDownloads = 0;
  const lovesMap = src.loves && typeof src.loves === 'object' ? src.loves : {};
  const dlsMap = src.downloads && typeof src.downloads === 'object' ? src.downloads : {};
  for (const list of Object.values(lovesMap)) {
    if (Array.isArray(list)) totalLoves += list.length;
  }
  for (const list of Object.values(dlsMap)) {
    if (Array.isArray(list)) totalDownloads += list.length;
  }
  return { totalLoves, totalDownloads };
}

function computeKnownTotals() {
  const hidden = new Set(analyticsState.hiddenRemoteIds);
  const activeIds = new Set([...knownVisibleModIds]);
  const { totalLoves, totalDownloads } = sumPreservedEngagementTotals(analyticsState);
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

function sanitizeExternalDownloadUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return { valid: true, url: '' };
  if (s.length > 1024) return { valid: false, error: 'Direct download URL is too long (max 1024 characters).' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { valid: false, error: 'Enter a valid https:// direct download URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Direct external download URL must start with https://.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Direct download URL must not contain embedded credentials.' };
  }
  const host = parsed.hostname.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (
    !bareHost ||
    bareHost === 'localhost' ||
    bareHost.endsWith('.local') ||
    bareHost.endsWith('.internal') ||
    (net.isIP(bareHost) !== 0 && isPrivateIpAddress(bareHost))
  ) {
    return { valid: false, error: 'Direct download URL must point to a public internet host.' };
  }
  return { valid: true, url: parsed.toString() };
}

function getCoverInfo(photoUrl, storedWidth, storedHeight) {
  const safeUrl = sanitizeCloudPhotoUrl(photoUrl);
  if (!safeUrl) {
    return { url: '', width: 0, height: 0 };
  }
  const gdMatch = safeUrl.match(/^\/api\/google-drive\/cover\/([a-zA-Z0-9_-]{4,128})$/);
  const directUrl = gdMatch ? buildGoogleDriveThumbnailUrl(gdMatch[1]) || safeUrl : safeUrl;
  return {
    url: directUrl,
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

function sanitizeFileName(rawName) {
  const base = path.basename(String(rawName || 'file.bin').trim() || 'file.bin');
  const cleaned = base.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  return (cleaned || 'file.bin').slice(0, 180);
}

function getEffectiveStorageProvider() {
  return 'GOOGLE_DRIVE';
}

function buildContentDisposition(fileName, inline = false) {
  const safeName = sanitizeFileName(fileName).replace(/"/g, '_');
  const encoded = encodeURIComponent(sanitizeFileName(fileName));
  const mode = inline ? 'inline' : 'attachment';
  return `${mode}; filename="${safeName}"; filename*=UTF-8''${encoded}`;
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

async function syncGoogleDriveVaultViaApiKeyIfPossible() {
  const apiKey = String(process.env.GOOGLE_DRIVE_API_KEY || '').trim();
  const folderId = String(googleDriveConfigState?.folderId || '').trim();
  if (!apiKey || !isValidGoogleDriveFileId(folderId)) return false;

  const lastSyncMs = Date.parse(analyticsState.googleDriveVaultSyncedAt || '') || 0;
  if (
    Array.isArray(analyticsState.googleDriveVaultCache) &&
    analyticsState.googleDriveVaultCache.length > 0 &&
    Date.now() - lastSyncMs < 5 * 60 * 1000
  ) {
    return false;
  }

  try {
    const q = `'${folderId}' in parents and mimeType!='application/vnd.google-apps.folder' and trashed=false`;
    const listUrl =
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}` +
      `&fields=files(id,name,size,md5Checksum,modifiedTime,mimeType,shared,webViewLink)` +
      `&orderBy=modifiedTime%20desc&pageSize=${MAX_GOOGLE_DRIVE_CACHE_ITEMS}` +
      `&key=${encodeURIComponent(apiKey)}`;
    const safeUrl = await validateGoogleDriveUrl(listUrl);
    const res = await fetch(safeUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return false;
    const json = await res.json().catch(() => null);
    const rawFiles = Array.isArray(json?.files) ? json.files : null;
    if (!rawFiles) return false;

    const publishedIds = collectPublishedDriveFileIds();
    const sanitized = sanitizeGoogleDriveVaultCache(
      rawFiles
        .filter((f) => f && f.id && f.name !== GOOGLE_DRIVE_MANIFEST_NAME)
        .map((f) => {
          const id = String(f.id);
          return {
            driveFileId: id,
            name: String(f.name || 'file.bin'),
            sizeBytes: Number(f.size) || 0,
            md5: String(f.md5Checksum || ''),
            mtime: String(f.modifiedTime || ''),
            mimeType: String(f.mimeType || ''),
            shared: Boolean(f.shared),
            webViewLink: String(f.webViewLink || ''),
            uploadedVia: publishedIds.has(id) || Boolean(f.shared) ? 'app' : 'drive-app',
          };
        })
    );
    analyticsState.googleDriveVaultCache = sanitized;
    analyticsState.googleDriveVaultSyncedAt = new Date().toISOString();
    return true;
  } catch {
    return false;
  }
}

async function loadGoogleDriveManifestIfStandalone(accessToken) {
  if (hasPersistentCloudDb()) return false;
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
      if (Array.isArray(data.googleDriveVaultCache) && (!Array.isArray(analyticsState.googleDriveVaultCache) || analyticsState.googleDriveVaultCache.length === 0)) {
        analyticsState.googleDriveVaultCache = sanitizeGoogleDriveVaultCache(data.googleDriveVaultCache);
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
  if (hasPersistentCloudDb()) return false;
  if (!accessToken || !googleDriveConfigState?.folderId) return false;
  try {
    const payloadStr = JSON.stringify({
      googleDriveReleases: analyticsState.googleDriveReleases,
      googleDriveVaultCache: sanitizeGoogleDriveVaultCache(analyticsState.googleDriveVaultCache),
      googleDriveVaultSyncedAt: String(analyticsState.googleDriveVaultSyncedAt || '').slice(0, 48),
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

function buildGoogleDriveDirectDownloadUrl(driveFileId) {
  const cleanId = String(driveFileId || '').trim();
  if (!isValidGoogleDriveFileId(cleanId)) return '';
  return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(cleanId)}&export=download&confirm=t`;
}

function buildGoogleDriveThumbnailUrl(driveFileId) {
  const cleanId = String(driveFileId || '').trim();
  if (!isValidGoogleDriveFileId(cleanId)) return '';
  return `https://drive.google.com/thumbnail?id=${encodeURIComponent(cleanId)}&sz=w1200`;
}

const GD_DIRECT_URL_CACHE_TTL_MS = 5 * 60 * 1000;
const GD_DIRECT_URL_CACHE_MAX = 200;
const gdDirectUrlCache = new Map();

function decodeHtmlAttr(val) {
  return String(val || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractGoogleDriveConfirmUrl(html, baseUrl, driveFileId) {
  const text = String(html || '');
  const cleanId = String(driveFileId || '').trim();
  if (!text || !isValidGoogleDriveFileId(cleanId)) return '';

  const formMatch =
    text.match(/<form[^>]*id=["']download-form["'][^>]*>([\s\S]*?)<\/form>/i) ||
    text.match(/<form[^>]*action=["'][^"']*\/download[^"']*["'][^>]*>([\s\S]*?)<\/form>/i);

  let actionRaw = 'https://drive.usercontent.google.com/download';
  const params = new URLSearchParams();
  let foundUuid = '';

  if (formMatch) {
    const formTag = formMatch[0].match(/<form[^>]*>/i)?.[0] || '';
    const actionMatch = formTag.match(/\baction=["']([^"']+)["']/i);
    if (actionMatch && actionMatch[1]) {
      actionRaw = decodeHtmlAttr(actionMatch[1]);
    }
    const inner = formMatch[1] || '';
    const inputRegex = /<input\b[^>]*>/gi;
    let m;
    while ((m = inputRegex.exec(inner)) !== null) {
      const tag = m[0];
      const nameMatch = tag.match(/\bname=["']([^"']+)["']/i);
      const valMatch = tag.match(/\bvalue=["']([^"']*)["']/i);
      if (!nameMatch) continue;
      const k = decodeHtmlAttr(nameMatch[1]).trim();
      const v = valMatch ? decodeHtmlAttr(valMatch[1]).trim() : '';
      if (!k || k.length > 48 || v.length > 256) continue;
      if (['id', 'export', 'confirm', 'uuid', 'at', 'authuser'].includes(k)) {
        params.set(k, v);
        if (k === 'uuid' && v) foundUuid = v;
      }
    }
  }

  if (!foundUuid) {
    const hrefMatch = text.match(/href=["'](https:\/\/drive\.usercontent\.google\.com\/download\?[^"']*uuid=[a-zA-Z0-9._-]{8,200}[^"']*)["']/i);
    if (hrefMatch && hrefMatch[1]) {
      try {
        const parsedHref = new URL(decodeHtmlAttr(hrefMatch[1]));
        const uHost = parsedHref.hostname.toLowerCase();
        if (parsedHref.protocol === 'https:' && (uHost === 'drive.usercontent.google.com' || uHost === 'drive.google.com')) {
          if (!parsedHref.searchParams.get('id')) parsedHref.searchParams.set('id', cleanId);
          if (!parsedHref.searchParams.get('export')) parsedHref.searchParams.set('export', 'download');
          if (!parsedHref.searchParams.get('confirm')) parsedHref.searchParams.set('confirm', 't');
          return parsedHref.toString();
        }
      } catch {
        // Continue to uuid fallback regex
      }
    }
    const uuidFallback =
      text.match(/name=["']uuid["'][^>]*value=["']([a-zA-Z0-9._-]{8,200})["']/i) ||
      text.match(/value=["']([a-zA-Z0-9._-]{8,200})["'][^>]*name=["']uuid["']/i) ||
      text.match(/[?&;]uuid=([a-zA-Z0-9._-]{8,200})/i) ||
      text.match(/["']uuid["']\s*:\s*["']([a-zA-Z0-9._-]{8,200})["']/i);
    if (uuidFallback && uuidFallback[1]) {
      foundUuid = uuidFallback[1];
      params.set('uuid', foundUuid);
    }
  }

  if (!foundUuid) return '';
  if (!params.get('id')) params.set('id', cleanId);
  if (!params.get('export')) params.set('export', 'download');
  if (!params.get('confirm')) params.set('confirm', 't');

  let target;
  try {
    target = new URL(actionRaw, baseUrl || 'https://drive.usercontent.google.com/download');
  } catch {
    return '';
  }
  const host = target.hostname.toLowerCase();
  if (target.protocol !== 'https:' || (host !== 'drive.usercontent.google.com' && host !== 'drive.google.com')) {
    return '';
  }
  target.search = params.toString();
  return target.toString();
}

function isGoogleDriveWarningHtml(html) {
  const s = String(html || '');
  return (
    /detected issues with your download/i.test(s) ||
    /too large for Google to scan for viruses/i.test(s) ||
    /can't scan this file for viruses/i.test(s) ||
    /executable and may harm your computer/i.test(s) ||
    /id=["']download-form["']/i.test(s) ||
    /uc-download-link/i.test(s)
  );
}

function renderGoogleDriveConfirmPage({ title, fileName, sizeBytes, confirmUrl, backUrl }) {
  const safeName = sanitizeDownloadFileName(fileName || title, 'download.bin');
  const sizeLabel = Number(sizeBytes) > 0 ? formatBytes(Number(sizeBytes)) : '';
  const safeBack = isSafeHref(backUrl) && String(backUrl || '').startsWith('/') ? backUrl : '/';
  const safeConfirm = (() => {
    try {
      const u = new URL(String(confirmUrl || ''));
      const h = u.hostname.toLowerCase();
      if (u.protocol === 'https:' && (h === 'drive.usercontent.google.com' || h === 'drive.google.com')) {
        return u.toString();
      }
    } catch {
      // Ignore malformed confirm URL
    }
    return '';
  })();
  if (!safeConfirm) return '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Download ${escapeHtml(safeName)} — ${escapeHtml(SITE_NAME)}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;700&family=JetBrains+Mono:wght@400;500;600&family=Noto+Sans+Khmer:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/styles.css?v=20261233" />
</head>
<body class="share-body">
  <main class="share-shell" style="max-width:460px;min-height:100vh;display:flex;flex-direction:column;justify-content:center;">
    <a class="share-back" href="${escapeHtml(safeBack)}" style="margin-bottom:16px;">Back</a>
    <article class="share-card" style="text-align:center;">
      <div class="share-card-inner" style="padding:32px 24px;">
        <p class="share-filename mono" style="margin:0 0 22px;word-break:break-word;font-size:15px;color:var(--text, #f5f5f5);">${escapeHtml(safeName)}${sizeLabel ? ` <span style="color:var(--text-muted, #a1a1aa);">(${escapeHtml(sizeLabel)})</span>` : ''}</p>
        <a id="gd-download-anyway-btn" class="btn btn-primary" href="${escapeHtml(safeConfirm)}" rel="noopener noreferrer" style="width:100%;justify-content:center;min-height:48px;font-size:15px;font-weight:700;">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          <span>Download Anyway</span>
        </a>
        <p class="share-note" style="margin-top:16px;margin-bottom:0;">Google Drive</p>
      </div>
    </article>
  </main>
</body>
</html>`;
}

function getCachedGoogleDriveDirectUrl(driveFileId) {
  const entry = gdDirectUrlCache.get(driveFileId);
  if (!entry) return '';
  if (Date.now() > entry.expiresAt) {
    gdDirectUrlCache.delete(driveFileId);
    return '';
  }
  return entry.url;
}

function setCachedGoogleDriveDirectUrl(driveFileId, url) {
  if (!driveFileId || !url) return;
  if (gdDirectUrlCache.size >= GD_DIRECT_URL_CACHE_MAX) {
    const firstKey = gdDirectUrlCache.keys().next().value;
    if (firstKey) gdDirectUrlCache.delete(firstKey);
  }
  gdDirectUrlCache.set(driveFileId, {
    url,
    expiresAt: Date.now() + GD_DIRECT_URL_CACHE_TTL_MS,
  });
}

function sanitizeDownloadFileName(rawName, fallback = 'download.bin') {
  const raw = String(rawName || '').trim();
  const base = raw.split(/[\\/]/).pop() || '';
  const cleaned = base
    .replace(/[\x00-\x1f\x7f"';<>:|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

function getConfiguredCloudflareWorkerBaseUrl() {
  const raw = String(process.env.CLOUDFLARE_DOWNLOAD_WORKER_URL || '').trim();
  if (!raw) return '';
  const check = sanitizeExternalDownloadUrl(raw);
  return check.valid ? check.url : '';
}

function buildCloudflareWorkerDownloadUrl(driveFileId, downloadFileName) {
  const workerBase = getConfiguredCloudflareWorkerBaseUrl();
  if (!workerBase) return '';
  const cleanId = String(driveFileId || '').trim();
  if (!isValidGoogleDriveFileId(cleanId)) return '';
  const safeName = sanitizeDownloadFileName(downloadFileName, 'download.bin');
  try {
    const target = new URL(workerBase);
    target.hash = '';
    target.searchParams.set('id', cleanId);
    target.searchParams.set('name', safeName);
    return target.toString();
  } catch {
    return '';
  }
}

async function resolveGoogleDriveDownloadInfo(driveFileId, downloadFileName = '') {
  const cleanId = String(driveFileId || '').trim();
  const baseUrl = buildGoogleDriveDirectDownloadUrl(cleanId);
  if (!baseUrl) return { url: '', isWorker: false, warningDetected: false, confirmed: false };

  const workerUrl = buildCloudflareWorkerDownloadUrl(cleanId, downloadFileName);
  if (workerUrl) {
    return { url: workerUrl, isWorker: true, warningDetected: false, confirmed: true };
  }

  const cached = getCachedGoogleDriveDirectUrl(cleanId);
  if (cached) {
    try {
      const parsedCached = new URL(cached);
      const cachedHost = parsedCached.hostname.toLowerCase();
      if (cachedHost === 'drive.usercontent.google.com' || cachedHost === 'drive.google.com') {
        const hasUuid = parsedCached.searchParams.has('uuid');
        return { url: cached, isWorker: false, warningDetected: hasUuid, confirmed: true };
      }
    } catch {
      // Ignore malformed cache entry and re-probe
    }
    gdDirectUrlCache.delete(cleanId);
  }

  let currentUrl = baseUrl;
  let cookieJar = '';
  try {
    for (let hop = 0; hop < 3; hop += 1) {
      const safeUrl = await validateGoogleDriveUrl(currentUrl);
      const parsed = new URL(safeUrl);

      const probe = await new Promise((resolve) => {
        let settled = false;
        const done = (out) => {
          if (settled) return;
          settled = true;
          resolve(out);
        };
        const headers = {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'User-Agent':
            'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        };
        if (cookieJar) headers.Cookie = cookieJar;
        const req = https.request(
          {
            protocol: 'https:',
            hostname: parsed.hostname,
            port: parsed.port || 443,
            path: parsed.pathname + parsed.search,
            method: 'GET',
            headers,
            timeout: 6000,
          },
          (upRes) => {
            const setCookies = upRes.headers['set-cookie'];
            const nextCookie = Array.isArray(setCookies) && setCookies.length > 0
              ? setCookies.map((c) => String(c).split(';')[0]).filter(Boolean).join('; ')
              : '';
            const code = upRes.statusCode || 0;
            const loc = upRes.headers.location;
            if ([301, 302, 303, 307, 308].includes(code) && loc) {
              upRes.destroy();
              try {
                done({ redirect: new URL(loc, safeUrl).toString(), cookie: nextCookie });
              } catch {
                done({ fallback: true });
              }
              return;
            }
            const ctype = String(upRes.headers['content-type'] || '').toLowerCase();
            if (!ctype.includes('text/html')) {
              // Binary download ready immediately — destroy socket right away (0 APK bytes sent through Render)
              upRes.destroy();
              done({ direct: safeUrl });
              return;
            }
            let total = 0;
            const chunks = [];
            upRes.on('data', (chunk) => {
              total += chunk.length;
              if (total <= 262144) {
                chunks.push(chunk);
              } else {
                upRes.destroy();
                done({ html: Buffer.concat(chunks).toString('utf8') });
              }
            });
            upRes.on('end', () => done({ html: Buffer.concat(chunks).toString('utf8') }));
            upRes.on('error', () => done({ fallback: true }));
          }
        );
        req.on('timeout', () => {
          req.destroy();
          done({ fallback: true });
        });
        req.on('error', () => done({ fallback: true }));
        req.end();
      });

      if (probe.cookie) cookieJar = probe.cookie;
      if (probe.redirect) {
        currentUrl = probe.redirect;
        continue;
      }
      if (probe.direct) {
        const directHost = new URL(probe.direct).hostname.toLowerCase();
        const finalUrl =
          directHost === 'drive.usercontent.google.com' || directHost === 'drive.google.com'
            ? probe.direct
            : baseUrl;
        setCachedGoogleDriveDirectUrl(cleanId, finalUrl);
        return { url: finalUrl, isWorker: false, warningDetected: false, confirmed: true };
      }
      if (probe.html) {
        const warned = isGoogleDriveWarningHtml(probe.html);
        const bypassUrl = extractGoogleDriveConfirmUrl(probe.html, safeUrl, cleanId);
        if (bypassUrl) {
          setCachedGoogleDriveDirectUrl(cleanId, bypassUrl);
          return { url: bypassUrl, isWorker: false, warningDetected: true, confirmed: true };
        }
        if (warned) {
          return { url: baseUrl, isWorker: false, warningDetected: true, confirmed: false };
        }
      }
      break;
    }
  } catch {
    // Fall back safely to default direct download URL
  }

  return { url: baseUrl, isWorker: false, warningDetected: true, confirmed: false };
}

async function resolveGoogleDriveDirectDownloadUrl(driveFileId, downloadFileName = '') {
  const info = await resolveGoogleDriveDownloadInfo(driveFileId, downloadFileName);
  return info.url;
}

async function streamGoogleDriveDownloadToClient(
  req,
  res,
  driveFileId,
  downloadFileName,
  { inlineImage = false, accessToken = '' } = {}
) {
  if (!inlineImage) {
    throw new Error('Direct file proxying through Render is disabled. Downloads redirect directly to Google Drive.');
  }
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
              const contentLen = Number(upRes.headers['content-length'] || 0);
              if (contentLen > 10 * 1024 * 1024) {
                upRes.resume();
                finished = true;
                reject(new Error('Cover image exceeds 10 MB proxy limit.'));
                return;
              }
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
  const expiresAt = new Date(Date.now() + DEVICE_COOKIE_MAX_AGE * 1000).toUTCString();
  const attrs = [
    `${DEVICE_COOKIE}=${encodeURIComponent(rawDeviceId)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${DEVICE_COOKIE_MAX_AGE}`,
    `Expires=${expiresAt}`,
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
  const expiresAt = new Date(Date.now() + ADMIN_COOKIE_MAX_AGE * 1000).toUTCString();
  const attrs = [
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${ADMIN_COOKIE_MAX_AGE}`,
    `Expires=${expiresAt}`,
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
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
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
    return res.status(401).json({ ok: false, code: 'ADMIN_AUTH_REQUIRED', error: 'Admin sign-in required.' });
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
        : primaryFile.storage === 'MEDIAFIRE'
          ? 'MEDIAFIRE'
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
      if (primaryFile.mediafireQuickKey) entry.mediafireQuickKey = String(primaryFile.mediafireQuickKey);
    }
    files.push(entry);
  }

  const rawAtts = Array.isArray(attachments) ? attachments : [];
  for (const att of rawAtts) {
    if (!att || typeof att !== 'object' || !att.id) continue;
    const isGoogleDriveAtt = att.storage === 'GOOGLE_DRIVE' || Boolean(att.driveFileId);
    const isMediaFireAtt = att.storage === 'MEDIAFIRE' || Boolean(att.mediafireQuickKey);
    if (!isGoogleDriveAtt && !isMediaFireAtt && !att.remoteId) continue;
    const attId = String(att.id);
    const remoteObj =
      !isGoogleDriveAtt && !isMediaFireAtt && remoteById && att.remoteId
        ? remoteById.get(String(att.remoteId))
        : null;
    const sizeBytes = Number(att.sizeBytes) || Number(remoteObj?.sizeBytes) || 0;
    const attStorage = isGoogleDriveAtt ? 'GOOGLE_DRIVE' : isMediaFireAtt ? 'MEDIAFIRE' : 'DARKRED_DB_URL';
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
      if (att.driveFileId) entry.driveFileId = String(att.driveFileId);
      if (att.mediafireQuickKey) entry.mediafireQuickKey = String(att.mediafireQuickKey);
    }
    files.push(entry);
  }

  return files;
}

async function getMergedMods(deviceTokens, includeAdminFields = false) {
  await hydrateCloudState(false);
  const analytics = loadAnalytics();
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
        ? overlay.attachments.filter((a) => a && a.id && (a.remoteId || a.driveFileId))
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
        ? rel.attachments.filter((a) => a && a.id && (a.driveFileId || a.remoteId))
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
        externalDownloadUrl: sanitizeExternalDownloadUrl(rel.externalDownloadUrl).url || '',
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

  const mfMap =
    analytics.mediafireReleases && typeof analytics.mediafireReleases === 'object'
      ? analytics.mediafireReleases
      : {};
  const mediafireMods = Object.entries(mfMap)
    .filter(([modId, rel]) => rel && typeof rel === 'object' && !hidden.has(String(modId)))
    .map(([modId, rel]) => {
      const loveList = Array.isArray(analytics.loves[modId]) ? analytics.loves[modId] : [];
      const dlList = Array.isArray(analytics.downloads[modId]) ? analytics.downloads[modId] : [];
      const safeVideo = cleanYouTubeUrl(rel.videoUrl);
      const cover = getCoverInfo(rel.photoUrl, rel.photoWidth, rel.photoHeight);
      const validAtts = Array.isArray(rel.attachments)
        ? rel.attachments.filter((a) => a && a.id && (a.mediafireQuickKey || a.driveFileId || a.remoteId))
        : [];
      const files = buildReleaseFilesList({
        modId,
        primaryRemoved: Boolean(rel.primaryRemoved) && validAtts.length > 0,
        primaryFile: {
          originalName: String(rel.originalName || modId),
          label: rel.primaryLabel || '',
          sizeBytes: Number(rel.sizeBytes) || 0,
          storage: 'MEDIAFIRE',
          mediafireQuickKey: String(rel.mediafireQuickKey || ''),
          md5: String(rel.hash || rel.md5 || ''),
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
        externalDownloadUrl: sanitizeExternalDownloadUrl(rel.externalDownloadUrl).url || '',
        photoUrl: cover.url,
        photoWidth: cover.width,
        photoHeight: cover.height,
        sizeBytes: totalSizeBytes || Number(rel.sizeBytes) || 0,
        totalSizeBytes: totalSizeBytes || Number(rel.sizeBytes) || 0,
        fileCount: files.length,
        files,
        uploadedAt: rel.uploadedAt || new Date().toISOString(),
        storage: 'MEDIAFIRE',
        loveCount: loveList.length,
        downloadCount: dlList.length,
        lovedByDevice: listMatchesDevice(loveList, deviceTokens, loveIndexes.get(modId)),
        downloadedByDevice: listMatchesDevice(dlList, deviceTokens, downloadIndexes.get(modId)),
        shareUrl: '/share/' + encodeURIComponent(modId),
        downloadUrl: leadFile ? leadFile.downloadUrl : '/download/' + encodeURIComponent(modId),
      };
      if (includeAdminFields) {
        baseRecord.mediafireQuickKey = String(rel.mediafireQuickKey || '');
        baseRecord.sha256 = String(rel.hash || rel.md5 || '');
      }
      return baseRecord;
    });

  const tbMap =
    analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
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
        ? rel.attachments.filter((a) => a && a.id && (a.driveFileId || a.remoteId))
        : [];
      const files = buildReleaseFilesList({
        modId,
        primaryRemoved: Boolean(rel.primaryRemoved) && validAtts.length > 0,
        primaryFile: {
          originalName: String(rel.originalName || modId),
          label: rel.primaryLabel || '',
          sizeBytes: Number(rel.sizeBytes) || 0,
          storage: 'TERABOX_CLOUD',
          fsId: String(rel.teraboxFsId || ''),
          remotePath: String(rel.teraboxPath || ''),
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
        externalDownloadUrl: sanitizeExternalDownloadUrl(rel.externalDownloadUrl).url || '',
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
        baseRecord.teraboxShareKey = String(rel.teraboxShareKey || '');
        baseRecord.teraboxFsId = String(rel.teraboxFsId || '');
        baseRecord.teraboxPath = String(rel.teraboxPath || '');
        baseRecord.sha256 = String(rel.md5 || '');
      }
      return baseRecord;
    });

  const combined = [...remoteMods, ...googleDriveMods, ...mediafireMods, ...teraboxMods];
  combined.sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());
  knownVisibleModIds.clear();
  for (const m of combined) knownVisibleModIds.add(m.id);
  return {
    merged: combined,
    analytics,
    localCount: 0,
    remoteCount: remoteMods.length,
    googleDriveCount: googleDriveMods.length,
    mediafireCount: mediafireMods.length,
    teraboxCount: teraboxMods.length,
  };
}

function buildSummary(mods, analytics) {
  const { totalLoves, totalDownloads } = sumPreservedEngagementTotals(analytics);
  return {
    totalVisits: analytics.visits.length,
    totalMods: mods.length,
    totalLoves,
    totalDownloads,
  };
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.get('/robots.txt', (req, res) => {
  const siteUrl = resolvePublicSiteUrl(req);
  const body =
    'User-agent: *\n' +
    'Allow: /\n' +
    'Allow: /share/\n' +
    'Disallow: /aaadminpanel\n' +
    'Disallow: /api/\n' +
    'Disallow: /download/\n\n' +
    `Sitemap: ${siteUrl}/sitemap.xml\n`;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  return res.send(body);
});

app.get(['/', '/index.html'], (req, res) => {
  const siteUrl = resolvePublicSiteUrl(req);
  const indexPath = path.join(__dirname, 'public', 'index.html');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (siteUrl === 'https://gmod-store.onrender.com') {
    return res.sendFile(indexPath);
  }
  try {
    const html = fs
      .readFileSync(indexPath, 'utf8')
      .replaceAll('https://gmod-store.onrender.com/', siteUrl + '/');
    return res.send(html);
  } catch {
    return res.sendFile(indexPath);
  }
});

app.get('/sitemap.xml', async (req, res) => {
  try {
    await hydrateCloudState(false);
    const siteUrl = resolvePublicSiteUrl(req);
    const { merged } = await getMergedMods([], false);
    const urls = [
      `  <url>\n    <loc>${escapeHtml(siteUrl + '/')}</loc>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n  </url>`,
    ];
    for (const mod of merged) {
      if (!mod || !mod.id) continue;
      const loc = siteUrl + '/share/' + encodeURIComponent(String(mod.id));
      const dt = new Date(mod.uploadedAt || Date.now());
      const lastmod = Number.isNaN(dt.getTime()) ? '' : `\n    <lastmod>${dt.toISOString().slice(0, 10)}</lastmod>`;
      urls.push(
        `  <url>\n    <loc>${escapeHtml(loc)}</loc>${lastmod}\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>`
      );
    }
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      urls.join('\n') +
      `\n</urlset>\n`;
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.send(xml);
  } catch {
    return res.status(500).type('text/plain').send('Unable to generate sitemap.');
  }
});

app.get(['/aaadminpanel', '/aaadminpanel/'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get(['/admin', '/admin/', '/admin.html'], (_req, res) => {
  res.status(404).type('text/plain').send('Not Found');
});

app.use(
  express.static(path.join(__dirname, 'public'), {
    extensions: ['html'],
    setHeaders: (res, filePath) => {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico', '.woff2'].includes(ext)) {
        res.setHeader('Cache-Control', 'public, max-age=604800');
      } else if (ext === '.css' || ext === '.js') {
        res.setHeader('Cache-Control', 'public, max-age=300');
      }
    },
  })
);

function buildSafeBandwidthSummary() {
  return {
    zeroProxyDownloads: true,
    renderBandwidthMode: 'direct-redirect',
    realFilenameMode: true,
    cloudflareWorkerConfigured: Boolean(getConfiguredCloudflareWorkerBaseUrl()),
    driveApiKeyConfigured: Boolean(String(process.env.GOOGLE_DRIVE_API_KEY || '').trim()),
  };
}

app.get('/api/health', (_req, res) => {
  const bw = buildSafeBandwidthSummary();
  res.json({
    ok: true,
    status: 'healthy',
    siteName: SITE_NAME,
    hostedConnected: hasDarkRedHostedDb(),
    mongoConnected: Boolean(hasDirectMongo() && dbStatusState.connected),
    persistentDb: hasPersistentCloudDb(),
    zeroProxyDownloads: bw.zeroProxyDownloads,
    renderBandwidthMode: bw.renderBandwidthMode,
    realFilenameMode: bw.realFilenameMode,
    cloudflareWorkerConfigured: bw.cloudflareWorkerConfigured,
    driveApiKeyConfigured: bw.driveApiKeyConfigured,
    zeroRenderDisk: !shouldUseLocalDiskStorage(),
    uptimeSec: Math.round(process.uptime()),
  });
});

app.get('/api/store/mods', async (req, res) => {
  try {
    const deviceTokens = getDeviceTokens(req, res, true);
    const { merged, analytics } = await getMergedMods(deviceTokens, false);
    const { totalLoves, totalDownloads } = sumPreservedEngagementTotals(analytics);
    res.setHeader('Cache-Control', 'private, max-age=15');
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
      const tbAttachments = Array.isArray(tbRel.attachments)
        ? tbRel.attachments.filter((a) => a && a.id && (a.driveFileId || a.remoteId))
        : [];
      const tbPrimaryActive = !(Boolean(tbRel.primaryRemoved) && tbAttachments.length > 0);
      const tbAtt =
        requestedFileId && requestedFileId !== 'primary'
          ? tbAttachments.find((a) => String(a.id) === requestedFileId) || null
          : !requestedFileId && !tbPrimaryActive && tbAttachments[0]
            ? tbAttachments[0]
            : null;
      if ((requestedFileId && requestedFileId !== 'primary') || tbAtt) {
        if (!tbAtt) return res.status(404).send('File not found.');
        if (tbAtt.storage === 'GOOGLE_DRIVE' || tbAtt.driveFileId) {
          const dlInfo = await resolveGoogleDriveDownloadInfo(
            tbAtt.driveFileId,
            tbAtt.originalName || tbRel.originalName
          );
          if (!dlInfo.url) return res.status(400).send('Invalid Google Drive file ID.');
          recordReleaseDownload(modId, deviceTokens);
          res.setHeader('Cache-Control', 'no-store');
          const forceDirect = String(req.query?.direct || '') === '1';
          if (!forceDirect && !dlInfo.isWorker && dlInfo.warningDetected) {
            const confirmHtml = renderGoogleDriveConfirmPage({
              title: tbRel.title || tbAtt.originalName || tbRel.originalName,
              fileName: tbAtt.originalName || tbRel.originalName,
              sizeBytes: Number(tbAtt.sizeBytes) || 0,
              confirmUrl: dlInfo.url,
              backUrl: '/share/' + encodeURIComponent(modId),
            });
            if (confirmHtml) {
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              return res.send(confirmHtml);
            }
          }
          return res.redirect(302, dlInfo.url);
        }
        return res.status(404).send('File not found.');
      }
      const extUrl = sanitizeExternalDownloadUrl(tbRel.externalDownloadUrl).url || '';
      if (extUrl) {
        recordReleaseDownload(modId, deviceTokens);
        res.setHeader('Cache-Control', 'no-store');
        return res.redirect(302, extUrl);
      }
      let targetUrl = isSafeTeraBoxUrl(tbRel.shareUrl)
        ? String(tbRel.shareUrl).trim()
        : buildTeraBoxCanonicalShareUrl(tbRel.teraboxShareKey);
      if (!targetUrl && tbRel.teraboxFsId) {
        const auth = getActiveTeraBoxAuth();
        if (auth && auth.authType === 'cookie') {
          try {
            const created = await createTeraBoxShareLink({ ...auth, fsId: tbRel.teraboxFsId });
            targetUrl = created.shareUrl;
          } catch {
            // Fall through to error
          }
        }
      }
      if (!targetUrl || !isSafeTeraBoxUrl(targetUrl)) {
        return res.status(400).send('Invalid TeraBox download link.');
      }
      recordReleaseDownload(modId, deviceTokens);
      res.setHeader('Cache-Control', 'no-store');
      return res.redirect(302, targetUrl);
    }

    const mfRel =
      analytics.mediafireReleases && typeof analytics.mediafireReleases === 'object'
        ? analytics.mediafireReleases[modId]
        : null;

    if (mfRel && typeof mfRel === 'object') {
      const attachments = Array.isArray(mfRel.attachments)
        ? mfRel.attachments.filter((a) => a && a.id && (a.mediafireQuickKey || a.driveFileId || a.remoteId))
        : [];
      const primaryActive = !(Boolean(mfRel.primaryRemoved) && attachments.length > 0);
      let chosenFile = null;
      if (requestedFileId && requestedFileId !== 'primary') {
        chosenFile = attachments.find((a) => String(a.id) === requestedFileId) || null;
      } else if (!requestedFileId && !primaryActive && attachments[0]) {
        chosenFile = attachments[0];
      } else if ((!requestedFileId || requestedFileId === 'primary') && primaryActive) {
        chosenFile = {
          storage: 'MEDIAFIRE',
          mediafireQuickKey: mfRel.mediafireQuickKey,
          downloadUrl: mfRel.downloadUrl || '',
          externalDownloadUrl: sanitizeExternalDownloadUrl(mfRel.externalDownloadUrl).url || '',
          originalName: mfRel.originalName || modId,
        };
      }
      if (!chosenFile) {
        return res.status(404).send('File not found.');
      }
      if (chosenFile.externalDownloadUrl) {
        recordReleaseDownload(modId, deviceTokens);
        res.setHeader('Cache-Control', 'no-store');
        return res.redirect(302, chosenFile.externalDownloadUrl);
      }
      if (chosenFile.storage === 'GOOGLE_DRIVE' || chosenFile.driveFileId) {
        const dlInfo = await resolveGoogleDriveDownloadInfo(
          chosenFile.driveFileId,
          chosenFile.originalName || mfRel.originalName
        );
        if (!dlInfo.url) return res.status(400).send('Invalid Google Drive file ID.');
        recordReleaseDownload(modId, deviceTokens);
        res.setHeader('Cache-Control', 'no-store');
        const forceDirect = String(req.query?.direct || '') === '1';
        if (!forceDirect && !dlInfo.isWorker && dlInfo.warningDetected) {
          const confirmHtml = renderGoogleDriveConfirmPage({
            title: mfRel.title || chosenFile.originalName || mfRel.originalName,
            fileName: chosenFile.originalName || mfRel.originalName,
            sizeBytes: Number(chosenFile.sizeBytes) || 0,
            confirmUrl: dlInfo.url,
            backUrl: '/share/' + encodeURIComponent(modId),
          });
          if (confirmHtml) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(confirmHtml);
          }
        }
        return res.redirect(302, dlInfo.url);
      }
      const qk = String(chosenFile.mediafireQuickKey || '').trim();
      let targetUrl = isSafeMediaFireUrl(chosenFile.downloadUrl)
        ? String(chosenFile.downloadUrl).trim()
        : buildMediaFireCanonicalUrl(qk, chosenFile.originalName);
      if (qk && mediafireConfigState && mediafireConfigState.sessionToken) {
        try {
          const resolved = await getMediaFireFileLinks(mediafireConfigState.sessionToken, qk);
          if (resolved.directDownload) targetUrl = resolved.directDownload;
          else if (resolved.normalDownload) targetUrl = resolved.normalDownload;
        } catch {
          // Fall back to canonical MediaFire link
        }
      }
      if (!targetUrl || !isSafeMediaFireUrl(targetUrl)) {
        return res.status(400).send('Invalid MediaFire download link.');
      }
      recordReleaseDownload(modId, deviceTokens);
      res.setHeader('Cache-Control', 'no-store');
      return res.redirect(302, targetUrl);
    }

    const gdRel =
      analytics.googleDriveReleases && typeof analytics.googleDriveReleases === 'object'
        ? analytics.googleDriveReleases[modId]
        : null;

    if (gdRel && typeof gdRel === 'object') {
      const attachments = Array.isArray(gdRel.attachments)
        ? gdRel.attachments.filter((a) => a && a.id && (a.driveFileId || a.remoteId))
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
          externalDownloadUrl: sanitizeExternalDownloadUrl(gdRel.externalDownloadUrl).url || '',
          originalName: gdRel.originalName || modId,
          sizeBytes: Number(gdRel.sizeBytes) || 0,
        };
      }

      if (!chosenFile) {
        return res.status(404).send('File not found.');
      }

      if (chosenFile.externalDownloadUrl) {
        recordReleaseDownload(modId, deviceTokens);
        res.setHeader('Cache-Control', 'no-store');
        return res.redirect(302, chosenFile.externalDownloadUrl);
      }

      if (chosenFile.storage === 'GOOGLE_DRIVE' || chosenFile.driveFileId) {
        const dlInfo = await resolveGoogleDriveDownloadInfo(
          chosenFile.driveFileId,
          chosenFile.originalName
        );
        if (!dlInfo.url) return res.status(400).send('Invalid Google Drive file ID.');
        recordReleaseDownload(modId, deviceTokens);
        res.setHeader('Cache-Control', 'no-store');
        const forceDirect = String(req.query?.direct || '') === '1';
        if (!forceDirect && !dlInfo.isWorker && dlInfo.warningDetected) {
          const confirmHtml = renderGoogleDriveConfirmPage({
            title: gdRel.title || chosenFile.originalName,
            fileName: chosenFile.originalName,
            sizeBytes: chosenFile.sizeBytes,
            confirmUrl: dlInfo.url,
            backUrl: '/share/' + encodeURIComponent(modId),
          });
          if (confirmHtml) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(confirmHtml);
          }
        }
        return res.redirect(302, dlInfo.url);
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
      ? overlay.attachments.filter((a) => a && a.id && (a.remoteId || a.driveFileId))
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
      const dlInfo = await resolveGoogleDriveDownloadInfo(
        targetAtt.driveFileId,
        targetAtt.originalName || overlay.originalName
      );
      if (!dlInfo.url) return res.status(400).send('Invalid Google Drive file ID.');
      recordReleaseDownload(modId, deviceTokens);
      res.setHeader('Cache-Control', 'no-store');
      const forceDirect = String(req.query?.direct || '') === '1';
      if (!forceDirect && !dlInfo.isWorker && dlInfo.warningDetected) {
        const confirmHtml = renderGoogleDriveConfirmPage({
          title: overlay.title || targetAtt.originalName || overlay.originalName,
          fileName: targetAtt.originalName || overlay.originalName,
          sizeBytes: Number(targetAtt.sizeBytes) || Number(overlay.sizeBytes) || 0,
          confirmUrl: dlInfo.url,
          backUrl: '/share/' + encodeURIComponent(modId),
        });
        if (confirmHtml) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          return res.send(confirmHtml);
        }
      }
      return res.redirect(302, dlInfo.url);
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
            <a class="btn btn-primary share-file-dl" href="${escapeHtml(f.downloadUrl)}" data-mod-id="${escapeHtml(mod.id)}" data-share-dl-btn="true" aria-label="Download file ${idx + 1}: ${escapeHtml(displayTitle)}">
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
  <meta name="description" content="${escapeHtml((mod.description || `Download ${mod.title} (v${mod.version}) on ${SITE_NAME} Store.`).slice(0, 160))}" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${escapeHtml(resolvePublicSiteUrl(req) + '/share/' + encodeURIComponent(mod.id))}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="${escapeHtml(SITE_NAME)}" />
  <meta property="og:title" content="${escapeHtml(mod.title)} — ${escapeHtml(SITE_NAME)}" />
  <meta property="og:description" content="${escapeHtml((mod.description || `Download ${mod.title} (v${mod.version}) on ${SITE_NAME} Store.`).slice(0, 160))}" />
  <meta property="og:url" content="${escapeHtml(resolvePublicSiteUrl(req) + '/share/' + encodeURIComponent(mod.id))}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escapeHtml(mod.title)} — ${escapeHtml(SITE_NAME)}" />
  <meta name="twitter:description" content="${escapeHtml((mod.description || `Download ${mod.title} (v${mod.version}) on ${SITE_NAME} Store.`).slice(0, 160))}" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;700&family=JetBrains+Mono:wght@400;500;600&family=Noto+Sans+Khmer:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/styles.css?v=20261233" />
</head>
<body class="share-body" data-context-mod-id="${escapeHtml(mod.id)}" data-context-mod-title="${escapeHtml(mod.title)}">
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
          ${!isMultiFile ? `<a id="share-dl-btn" class="btn btn-primary" href="${escapeHtml(releaseFiles[0].downloadUrl)}" data-mod-id="${escapeHtml(mod.id)}" data-share-dl-btn="true">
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
  if (hasPersistentCloudDb()) {
    try {
      await persistCloudAuthNow();
    } catch {
      claimedAdminState = null;
      deleteSessionByToken(token);
      return res.status(503).json({
        ok: false,
        error: hasDirectMongo()
          ? 'Could not save admin account to Cloud MongoDB. Check MONGODB_URI and retry.'
          : 'Could not save admin account to Cloud DB. Check MONGODB_URI / DARKRED_DB_URL and retry.',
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

function buildSafeGoogleDriveSummary() {
  const cfg = googleDriveConfigState;
  const available = Boolean((FIREBASE_WEB_CONFIG && FIREBASE_WEB_CONFIG.apiKey) || GOOGLE_OAUTH_CLIENT_ID);
  const projectId = (FIREBASE_WEB_CONFIG && FIREBASE_WEB_CONFIG.projectId) || '';
  if (!cfg || !cfg.folderId) {
    return {
      connected: false,
      available,
      projectId,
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
    projectId,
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
    const { merged, analytics, localCount, remoteCount, googleDriveCount, mediafireCount, teraboxCount } = await getMergedMods(null, true);
    const summary = buildSummary(merged, analytics);
    return res.json({
      ok: true,
      siteName: SITE_NAME,
      storageMode: activeStorageProvider,
      activeStorageProvider: normalizeActiveStorageProvider(activeStorageProvider),
      summary,
      localCount,
      remoteCount,
      googleDriveCount,
      mediafireCount,
      teraboxCount,
      authMode: getAuthModeInfo().mode,
      googleDrive: buildSafeGoogleDriveSummary(),
      mediafire: buildSafeMediaFireSummary(),
      terabox: buildSafeTeraBoxSummary(),
      database: buildSafeDatabaseSummary(),
      bandwidth: buildSafeBandwidthSummary(),
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to load admin statistics.' });
  }
});

app.post('/api/admin/db/sync', requireAdmin, async (_req, res) => {
  try {
    await hydrateCloudState(true);
    if (!hasPersistentCloudDb()) {
      return res.json({
        ok: true,
        synced: false,
        message: 'No Cloud MongoDB configured yet. Set MONGODB_URI on Render Environment Variables to persist Login, Loves, Downloads, and Releases across upgrades.',
        database: buildSafeDatabaseSummary(),
      });
    }
    await Promise.all([persistCloudStateNow(), persistCloudAuthNow()]);
    return res.json({
      ok: true,
      synced: true,
      message: 'Synced metadata, stats, and login session to ' + buildSafeDatabaseSummary().label + '.',
      database: buildSafeDatabaseSummary(),
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: sanitizeDbError(err) || 'Failed to sync with Cloud Database.',
      database: buildSafeDatabaseSummary(),
    });
  }
});

const AI_ASSISTANT_EXPORT_PATH = path.join(__dirname, 'backups', 'ai-assistant-export.zip');

app.get('/api/admin/exports/ai-assistant/info', requireAdmin, (_req, res) => {
  try {
    if (!fs.existsSync(AI_ASSISTANT_EXPORT_PATH)) {
      return res.json({
        ok: true,
        available: false,
        filename: 'ai-assistant-export.zip',
        sizeBytes: 0,
        updatedAt: '',
      });
    }
    const stat = fs.statSync(AI_ASSISTANT_EXPORT_PATH);
    return res.json({
      ok: true,
      available: stat.isFile(),
      filename: 'ai-assistant-export.zip',
      sizeBytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Unable to inspect backup archive.' });
  }
});

app.get('/api/admin/exports/ai-assistant', requireAdmin, (_req, res) => {
  try {
    if (!fs.existsSync(AI_ASSISTANT_EXPORT_PATH)) {
      return res.status(404).json({ ok: false, error: 'Backup ZIP file not found.' });
    }
    const stat = fs.statSync(AI_ASSISTANT_EXPORT_PATH);
    if (!stat.isFile()) {
      return res.status(404).json({ ok: false, error: 'Backup ZIP file not found.' });
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="ai-assistant-export.zip"');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const stream = fs.createReadStream(AI_ASSISTANT_EXPORT_PATH);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error: 'Failed to read backup archive.' });
      } else {
        res.end();
      }
    });
    return stream.pipe(res);
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to download backup archive.' });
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

    if (!googleDriveConfigState || !googleDriveConfigState.folderId) {
      return res.status(503).json({
        ok: false,
        error: 'Google Drive is not connected.',
      });
    }

    if (containsBinaryOrDataUrl(req.body)) {
      return res.status(400).json({
        ok: false,
        error: 'Binary files and data URLs cannot be saved in MongoDB. Upload files to Google Drive first.',
      });
    }

    const requestedStorage = String(req.body?.storage || 'GOOGLE_DRIVE').trim().toUpperCase();
    if (requestedStorage !== 'GOOGLE_DRIVE') {
      return res.status(400).json({
        ok: false,
        error: 'Only Google Drive file uploads are allowed. MongoDB stores metadata only.',
      });
    }

    const primaryRemoteId = String(req.body?.primaryRemoteId || '').trim();
    const rawDriveFileId = String(req.body?.driveFileId || primaryRemoteId.replace(/^gd-/, '')).trim();
    const originalName = path.basename(String(req.body?.originalName || '').trim() || 'file.bin');
    if (!isValidGoogleDriveRemoteId(primaryRemoteId) || !isValidGoogleDriveFileId(rawDriveFileId)) {
      return res.status(400).json({
        ok: false,
        error: 'A valid Google Drive file ID (gd-...) is required. Non-Drive uploads are blocked.',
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

    const rawPhotoInput = typeof req.body?.photoUrl === 'string' ? req.body.photoUrl.trim() : '';
    if (rawPhotoInput && /^data:/i.test(rawPhotoInput)) {
      return res.status(400).json({
        ok: false,
        error: 'Cover photos must be uploaded to Google Drive, not sent as inline data URLs.',
      });
    }
    const photoUrl = sanitizeCloudPhotoUrl(rawPhotoInput);
    const photoWidth = photoUrl ? sanitizeDimension(req.body?.photoWidth) : 0;
    const photoHeight = photoUrl ? sanitizeDimension(req.body?.photoHeight) : 0;

    const rawAtts = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
    const attachments = [];
    const childRemoteIds = [];
    const nowIso = new Date().toISOString();

    for (const rawAtt of rawAtts) {
      if (!rawAtt || typeof rawAtt !== 'object') continue;
      const attStorage = String(rawAtt.storage || 'GOOGLE_DRIVE').trim().toUpperCase();
      if (attStorage !== 'GOOGLE_DRIVE') {
        return res.status(400).json({
          ok: false,
          error: 'Only Google Drive attachments are allowed. MongoDB stores metadata only.',
        });
      }
      const childId = String(
        rawAtt.remoteId || rawAtt.id || (rawAtt.driveFileId ? 'gd-' + rawAtt.driveFileId : '')
      ).trim();
      const childDriveId = String(rawAtt.driveFileId || childId.replace(/^gd-/, '')).trim();
      if (!isValidGoogleDriveRemoteId(childId) || !isValidGoogleDriveFileId(childDriveId)) {
        return res.status(400).json({
          ok: false,
          error: 'Every attachment must reference a valid Google Drive file ID.',
        });
      }
      if (childId === primaryRemoteId) continue;
      const attId = 'att-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
      const attObj = {
        id: attId,
        originalName: path.basename(String(rawAtt.originalName || 'file.bin').trim() || 'file.bin'),
        label: cleanFileLabel(rawAtt.label),
        sizeBytes: Math.max(0, Number(rawAtt.sizeBytes) || 0),
        storage: 'GOOGLE_DRIVE',
        remoteId: childId,
        driveFileId: childDriveId,
        md5: String(rawAtt.md5 || rawAtt.sha256 || '').trim().slice(0, 128),
        sha256: String(rawAtt.sha256 || rawAtt.md5 || '').trim().slice(0, 128),
        uploadedAt: String(rawAtt.uploadedAt || nowIso),
      };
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
    knownVisibleModIds.add(primaryRemoteId);

    try {
      await persistCloudStateNow();
      const gToken = getGoogleAccessTokenFromReq(req);
      if (gToken) await saveGoogleDriveManifestStandalone(gToken);
    } catch (err) {
      return res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to save release metadata.',
      });
    }

    broadcastCatalogUpdate('upload', primaryRemoteId);
    return res.status(201).json({
      ok: true,
      mode: 'GOOGLE_DRIVE',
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

    if (containsBinaryOrDataUrl(req.body)) {
      return res.status(400).json({
        ok: false,
        error: 'Binary files and data URLs cannot be saved in MongoDB. Upload attachments to Google Drive first.',
      });
    }

    const attStorage = String(req.body?.storage || 'GOOGLE_DRIVE').trim().toUpperCase();
    if (attStorage !== 'GOOGLE_DRIVE') {
      return res.status(400).json({
        ok: false,
        error: 'Only Google Drive attachments are allowed. MongoDB stores metadata only.',
      });
    }

    const childRemoteId = String(
      req.body?.remoteId || (req.body?.driveFileId ? 'gd-' + req.body.driveFileId : '')
    ).trim();
    const childDriveId = String(req.body?.driveFileId || childRemoteId.replace(/^gd-/, '')).trim();
    const originalName = path.basename(String(req.body?.originalName || '').trim() || 'file.bin');
    if (!isValidGoogleDriveRemoteId(childRemoteId) || !isValidGoogleDriveFileId(childDriveId)) {
      return res.status(400).json({
        ok: false,
        error: 'A valid Google Drive file ID (gd-...) is required for attachments.',
      });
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
    const mfParent =
      analytics.mediafireReleases && typeof analytics.mediafireReleases === 'object'
        ? analytics.mediafireReleases[parentModId]
        : null;
    const tbParent =
      analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
        ? analytics.teraboxReleases[parentModId]
        : null;

    let parentExists =
      !hidden.has(parentModId) &&
      (Boolean(gdParent) || Boolean(mfParent) || Boolean(tbParent) || knownVisibleModIds.has(parentModId));
    if (!parentExists && !hidden.has(parentModId) && DARKRED_HOSTED_URL && DARKRED_DB_URL) {
      const remoteRaw = await fetchRemoteObjects();
      parentExists = remoteRaw.some((o) => o && String(o.id) === parentModId && !isCoverStorageObject(o));
    }
    if (!parentExists) {
      return res.status(404).json({ ok: false, error: 'Parent release not found.' });
    }

    const attId = 'att-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
    const uploadedAt = String(req.body?.uploadedAt || new Date().toISOString());
    const attachment = {
      id: attId,
      originalName,
      label: cleanFileLabel(req.body?.label),
      sizeBytes: Math.max(0, Number(req.body?.sizeBytes) || 0),
      storage: 'GOOGLE_DRIVE',
      remoteId: childRemoteId,
      driveFileId: String(req.body?.driveFileId || childRemoteId.replace(/^gd-/, '')).trim(),
      md5: String(req.body?.md5 || req.body?.sha256 || '').trim().slice(0, 128),
      sha256: String(req.body?.sha256 || req.body?.md5 || '').trim().slice(0, 128),
      uploadedAt,
    };

    if (!analytics.hiddenRemoteIds.includes(childRemoteId)) {
      analytics.hiddenRemoteIds.push(childRemoteId);
    }

    if (gdParent) {
      const existingAtts = Array.isArray(gdParent.attachments) ? gdParent.attachments : [];
      gdParent.attachments = [...existingAtts, attachment];
    } else if (mfParent) {
      const existingAtts = Array.isArray(mfParent.attachments) ? mfParent.attachments : [];
      mfParent.attachments = [...existingAtts, attachment];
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
        error: err instanceof Error ? err.message : 'Failed to save attachment.',
      });
    }

    broadcastCatalogUpdate('edit', parentModId);
    return res.status(201).json({
      ok: true,
      mode: 'GOOGLE_DRIVE',
      parentModId,
      attachment: {
        id: attachment.id,
        originalName: attachment.originalName,
        label: attachment.label,
        sizeBytes: attachment.sizeBytes,
        storage: 'GOOGLE_DRIVE',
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

    if (containsBinaryOrDataUrl(req.body)) {
      return res.status(400).json({
        ok: false,
        error: 'Binary files and inline data URLs cannot be stored in MongoDB. Upload covers and files to Google Drive.',
      });
    }

    const mfRelCheck =
      analytics.mediafireReleases && typeof analytics.mediafireReleases === 'object'
        ? analytics.mediafireReleases[modId]
        : null;
    const tbRelCheck =
      analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
        ? analytics.teraboxReleases[modId]
        : null;
    if (!gdRel && !mfRelCheck && !tbRelCheck && !analytics.remoteMeta[modId] && (!DARKRED_HOSTED_URL || !DARKRED_DB_URL)) {
      return res.status(404).json({
        ok: false,
        error: 'Release not found.',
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

    const mfRel =
      analytics.mediafireReleases && typeof analytics.mediafireReleases === 'object'
        ? analytics.mediafireReleases[modId]
        : null;
    const tbRel =
      analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
        ? analytics.teraboxReleases[modId]
        : null;
    const existingRecord = gdRel || mfRel || tbRel || analytics.remoteMeta[modId] || {};
    const currentAtts = Array.isArray(existingRecord.attachments)
      ? existingRecord.attachments.filter((a) => a && a.id && (a.remoteId || a.driveFileId || a.mediafireQuickKey))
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
      const hasIncomingExt = Object.prototype.hasOwnProperty.call(req.body || {}, 'externalDownloadUrl');
      const extCheck = hasIncomingExt
        ? sanitizeExternalDownloadUrl(req.body?.externalDownloadUrl)
        : sanitizeExternalDownloadUrl(gdRel.externalDownloadUrl);
      if (!extCheck.valid) {
        return res.status(400).json({ ok: false, error: extCheck.error });
      }
      analytics.googleDriveReleases[modId] = {
        ...gdRel,
        title: String(req.body?.title || gdRel.title || '').trim().slice(0, 120),
        version: cleanVersion(req.body?.version ?? gdRel.version),
        category: nextRemoteCategory || detectCategory(gdRel.originalName, ''),
        description: cleanDescription(req.body?.description ?? gdRel.description),
        owner: cleanOwner(req.body?.owner ?? gdRel.owner),
        videoUrl: videoCheck.url,
        externalDownloadUrl: extCheck.url,
        photoUrl: nextPhotoUrl,
        photoWidth: nextPhotoWidth,
        photoHeight: nextPhotoHeight,
        primaryLabel: nextPrimaryLabel,
        primaryRemoved: nextPrimaryRemoved,
        attachments: keptAtts,
      };
    } else if (mfRel) {
      const hasIncomingExt = Object.prototype.hasOwnProperty.call(req.body || {}, 'externalDownloadUrl');
      const extCheck = hasIncomingExt
        ? sanitizeExternalDownloadUrl(req.body?.externalDownloadUrl)
        : sanitizeExternalDownloadUrl(mfRel.externalDownloadUrl);
      if (!extCheck.valid) {
        return res.status(400).json({ ok: false, error: extCheck.error });
      }
      analytics.mediafireReleases[modId] = {
        ...mfRel,
        title: String(req.body?.title || mfRel.title || '').trim().slice(0, 120),
        version: cleanVersion(req.body?.version ?? mfRel.version),
        category: nextRemoteCategory || detectCategory(mfRel.originalName, ''),
        description: cleanDescription(req.body?.description ?? mfRel.description),
        owner: cleanOwner(req.body?.owner ?? mfRel.owner),
        videoUrl: videoCheck.url,
        externalDownloadUrl: extCheck.url,
        photoUrl: nextPhotoUrl,
        photoWidth: nextPhotoWidth,
        photoHeight: nextPhotoHeight,
        primaryLabel: nextPrimaryLabel,
        primaryRemoved: nextPrimaryRemoved,
        attachments: keptAtts,
      };
    } else if (tbRel) {
      const hasIncomingExt = Object.prototype.hasOwnProperty.call(req.body || {}, 'externalDownloadUrl');
      const extCheck = hasIncomingExt
        ? sanitizeExternalDownloadUrl(req.body?.externalDownloadUrl)
        : sanitizeExternalDownloadUrl(tbRel.externalDownloadUrl);
      if (!extCheck.valid) {
        return res.status(400).json({ ok: false, error: extCheck.error });
      }
      analytics.teraboxReleases[modId] = {
        ...tbRel,
        title: String(req.body?.title || tbRel.title || '').trim().slice(0, 120),
        version: cleanVersion(req.body?.version ?? tbRel.version),
        category: nextRemoteCategory || detectCategory(tbRel.originalName, ''),
        description: cleanDescription(req.body?.description ?? tbRel.description),
        owner: cleanOwner(req.body?.owner ?? tbRel.owner),
        videoUrl: videoCheck.url,
        externalDownloadUrl: extCheck.url,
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
        error: err instanceof Error ? err.message : 'Failed to save changes.',
      });
    }

    broadcastCatalogUpdate('edit', modId);
    const cover = getCoverInfo(nextPhotoUrl, nextPhotoWidth, nextPhotoHeight);
    return res.json({
      ok: true,
      id: modId,
      scope: gdRel ? 'google_drive' : mfRel ? 'mediafire' : tbRel ? 'terabox' : 'cloud',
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

    const mfRel =
      analytics.mediafireReleases && typeof analytics.mediafireReleases === 'object'
        ? analytics.mediafireReleases[modId]
        : null;

    const tbRel =
      analytics.teraboxReleases && typeof analytics.teraboxReleases === 'object'
        ? analytics.teraboxReleases[modId]
        : null;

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

    if (mfRel && deleteDriveFiles && mfRel.mediafireQuickKey) {
      await withMediaFireSession((token) => deleteMediaFireFile(token, mfRel.mediafireQuickKey)).catch(() => {});
    }

    if (tbRel && deleteDriveFiles && tbRel.teraboxPath) {
      const tbAuth = getActiveTeraBoxAuth();
      if (tbAuth) {
        await deleteTeraBoxFile({ ...tbAuth, filePath: tbRel.teraboxPath }).catch(() => {});
      }
    }

    if (gdRel || mfRel || tbRel || !analytics.hiddenRemoteIds.includes(modId)) {
      const oldRecord = gdRel || mfRel || tbRel || analytics.remoteMeta[modId];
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
      if (mfRel) {
        delete analytics.mediafireReleases[modId];
      }
      if (tbRel) {
        delete analytics.teraboxReleases[modId];
      }
      // Preserve analytics.loves[modId] and analytics.downloads[modId] permanently so store totals never decrease
      delete analytics.remoteMeta[modId];
      knownVisibleModIds.delete(modId);

      try {
        await persistCloudStateNow();
        if (gdRel && gToken) {
          await saveGoogleDriveManifestStandalone(gToken);
        }
      } catch (err) {
        return res.status(502).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to update store state.',
        });
      }
      broadcastCatalogUpdate('delete', modId);
    }
    const preservedLoves = Array.isArray(analytics.loves[modId]) ? analytics.loves[modId].length : 0;
    const preservedDownloads = Array.isArray(analytics.downloads[modId]) ? analytics.downloads[modId].length : 0;
    return res.json({
      ok: true,
      deletedId: modId,
      scope: gdRel ? 'google_drive_removed' : mfRel ? 'mediafire_removed' : tbRel ? 'terabox_removed' : 'cloud_hidden',
      preservedLoves,
      preservedDownloads,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to delete mod.' });
  }
});

app.get('/api/status', requireAdmin, (_req, res) => {
  res.json({
    ok: true,
    siteName: SITE_NAME,
    storageMode: 'GOOGLE_DRIVE',
    activeStorageProvider: 'GOOGLE_DRIVE',
    googleDrive: buildSafeGoogleDriveSummary(),
    database: buildSafeDatabaseSummary(),
  });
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
  const metaMap = analyticsState.remoteMeta || {};
  for (const meta of Object.values(metaMap)) {
    if (meta && meta.photoUrl === expectedPath) return true;
  }
  return false;
}

app.get('/api/google-drive/firebase-config', requireAdmin, (_req, res) => {
  if (!FIREBASE_WEB_CONFIG && !GOOGLE_OAUTH_CLIENT_ID) {
    return res.status(503).json({
      ok: false,
      error: 'Google sign-in configuration is not available.',
    });
  }
  const clientFirebaseConfig = FIREBASE_WEB_CONFIG
    ? {
        apiKey: FIREBASE_WEB_CONFIG.apiKey,
        authDomain: FIREBASE_WEB_CONFIG.authDomain,
        projectId: FIREBASE_WEB_CONFIG.projectId,
        storageBucket: FIREBASE_WEB_CONFIG.storageBucket,
        messagingSenderId: FIREBASE_WEB_CONFIG.messagingSenderId,
        appId: FIREBASE_WEB_CONFIG.appId,
      }
    : null;
  return res.json({
    ok: true,
    config: clientFirebaseConfig,
    googleClientId: GOOGLE_OAUTH_CLIENT_ID,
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
      activeStorageProvider: 'GOOGLE_DRIVE',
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
  activeStorageProvider = 'GOOGLE_DRIVE';
  await persistCloudAuthNow().catch(() => false);
  broadcastCatalogUpdate('google-drive-disconnect', '');
  return res.json({
    ok: true,
    googleDrive: buildSafeGoogleDriveSummary(),
    activeStorageProvider: 'GOOGLE_DRIVE',
  });
});

app.get('/api/google-drive/files', requireAdmin, async (req, res) => {
  try {
    await hydrateCloudState(false);
    if (!googleDriveConfigState || !googleDriveConfigState.folderId) {
      return res.status(503).json({ ok: false, error: 'Google Drive is not connected.' });
    }
    const folderName = googleDriveConfigState.folderName || GOOGLE_DRIVE_DEFAULT_FOLDER;
    const accessToken = getGoogleAccessTokenFromReq(req);
    const sendCachedResponse = (notice) => {
      const cachedItems = enrichVaultCacheItems(analyticsState.googleDriveVaultCache);
      return res.json({
        ok: true,
        source: 'cache',
        needsGoogleSync: true,
        syncedAt: analyticsState.googleDriveVaultSyncedAt || '',
        folderName,
        notice: notice || '',
        items: cachedItems,
      });
    };

    if (!accessToken) {
      return sendCachedResponse('');
    }

    const q = `'${googleDriveConfigState.folderId}' in parents and mimeType!='application/vnd.google-apps.folder' and trashed=false`;
    const listUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,size,md5Checksum,modifiedTime,mimeType,shared,webViewLink)&orderBy=modifiedTime desc&pageSize=${MAX_GOOGLE_DRIVE_CACHE_ITEMS}`;
    const resp = await googleDriveFetchJson(listUrl, accessToken);
    if (resp.status === 401) {
      return sendCachedResponse('Google Drive access expired. Showing saved file list.');
    }
    if (!resp.ok) {
      return sendCachedResponse(resp.json?.error?.message || 'Unable to reach Google Drive right now. Showing saved file list.');
    }

    const publishedIds = collectPublishedDriveFileIds();
    const rawFiles = Array.isArray(resp.json?.files) ? resp.json.files : [];
    const sanitizedForCache = sanitizeGoogleDriveVaultCache(
      rawFiles
        .filter((f) => f && f.id && f.name !== GOOGLE_DRIVE_MANIFEST_NAME)
        .map((f) => {
          const id = String(f.id);
          const isPublished = publishedIds.has(id);
          return {
            driveFileId: id,
            name: String(f.name || 'file.bin'),
            sizeBytes: Number(f.size) || 0,
            md5: String(f.md5Checksum || ''),
            mtime: String(f.modifiedTime || ''),
            mimeType: String(f.mimeType || ''),
            shared: Boolean(f.shared),
            webViewLink: String(f.webViewLink || ''),
            uploadedVia: isPublished || Boolean(f.shared) ? 'app' : 'drive-app',
          };
        })
    );

    const prevCache = sanitizeGoogleDriveVaultCache(analyticsState.googleDriveVaultCache);
    const prevSig = prevCache
      .map((f) => `${f.driveFileId}:${f.sizeBytes}:${f.mtime}:${f.shared ? 1 : 0}`)
      .join('|');
    const nextSig = sanitizedForCache
      .map((f) => `${f.driveFileId}:${f.sizeBytes}:${f.mtime}:${f.shared ? 1 : 0}`)
      .join('|');
    const changed = prevSig !== nextSig;
    const prevSyncMs = Date.parse(analyticsState.googleDriveVaultSyncedAt || '') || 0;
    const syncedAt = new Date().toISOString();
    analyticsState.googleDriveVaultCache = sanitizedForCache;
    analyticsState.googleDriveVaultSyncedAt = syncedAt;
    if (changed || Date.now() - prevSyncMs > 5 * 60 * 1000) {
      await persistCloudStateNow().catch(() => {});
    }
    if (changed) {
      broadcastToSet(adminSseClients, 'vault-sync', {
        count: sanitizedForCache.length,
        syncedAt,
      });
    }

    return res.json({
      ok: true,
      source: 'live',
      needsGoogleSync: false,
      changed,
      syncedAt,
      folderName,
      items: enrichVaultCacheItems(sanitizedForCache),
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
    if (!isValidGoogleDriveFileId(driveFileId)) {
      return res.status(400).json({ ok: false, error: 'Invalid Google Drive file ID.' });
    }
    const cachedEntry = (Array.isArray(analyticsState.googleDriveVaultCache)
      ? analyticsState.googleDriveVaultCache
      : []
    ).find((it) => it && it.driveFileId === driveFileId);
    const accessToken = getGoogleAccessTokenFromReq(req);
    let sharedPublicly = Boolean(cachedEntry && cachedEntry.shared);
    if (accessToken) {
      const granted = await grantGoogleDrivePublicRead(accessToken, driveFileId).catch(() => false);
      if (granted) sharedPublicly = true;
    }
    const originalName = path.basename(String(req.body?.originalName || 'file.bin').trim() || 'file.bin');
    const sizeBytes = Math.max(0, Number(req.body?.sizeBytes) || 0);
    const md5 = String(req.body?.md5 || '').trim().slice(0, 128);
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
      md5,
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
    upsertGoogleDriveVaultCacheEntry({
      driveFileId,
      name: originalName,
      sizeBytes,
      md5,
      mtime: (cachedEntry && cachedEntry.mtime) || new Date().toISOString(),
      mimeType: (cachedEntry && cachedEntry.mimeType) || '',
      shared: sharedPublicly,
      webViewLink: (cachedEntry && cachedEntry.webViewLink) || '',
      uploadedVia: (cachedEntry && cachedEntry.uploadedVia) || (sharedPublicly ? 'app' : 'drive-app'),
    });
    knownVisibleModIds.add(modId);
    await persistCloudStateNow();
    if (accessToken) await saveGoogleDriveManifestStandalone(accessToken);
    broadcastCatalogUpdate('upload', modId);
    return res.status(201).json({ ok: true, id: modId, sharedPublicly });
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
    if (!isValidGoogleDriveFileId(fileId)) {
      return res.status(400).json({ ok: false, error: 'Invalid Google Drive file ID.' });
    }
    const accessToken = getGoogleAccessTokenFromReq(req);
    if (!accessToken) {
      return res.status(401).json({
        ok: false,
        needsGoogleReauth: true,
        error: 'Tap Sync Live first to authorize deleting files from Google Drive.',
      });
    }
    await deleteGoogleDriveFile(accessToken, fileId);
    removeGoogleDriveVaultCacheEntry(fileId);
    await persistCloudStateNow().catch(() => {});
    return res.json({ ok: true, deletedFileId: fileId });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'Could not delete Google Drive file.';
    const lower = rawMsg.toLowerCase();
    const isPermissionError =
      lower.includes('403') ||
      lower.includes('insufficient') ||
      lower.includes('permission') ||
      lower.includes('app does not have permission') ||
      lower.includes('forbidden');
    return res.status(isPermissionError ? 403 : 400).json({
      ok: false,
      error: isPermissionError
        ? 'This file was uploaded directly inside the Google Drive app. Delete it in Google Drive directly, or remove only the store listing.'
        : rawMsg,
    });
  }
});

app.get('/api/google-drive/cover/:fileId', async (req, res) => {
  try {
    await hydrateCloudState(false);
    const fileId = String(req.params.fileId || '').trim();
    if (!isValidGoogleDriveFileId(fileId) || !isAllowedGoogleDriveCoverId(fileId)) {
      return res.status(404).send('Cover not found.');
    }
    const wantsProxy = String(req.query.proxy || '') === '1';
    if (wantsProxy && getValidSession(req)) {
      await streamGoogleDriveDownloadToClient(req, res, fileId, 'cover-' + fileId + '.jpg', {
        inlineImage: true,
      });
      return undefined;
    }
    const thumbnailUrl = buildGoogleDriveThumbnailUrl(fileId);
    if (!thumbnailUrl) {
      return res.status(404).send('Cover not found.');
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.redirect(302, thumbnailUrl);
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
      storageTarget: 'GOOGLE_DRIVE',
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
            const uploadedAt = new Date().toISOString();
            upsertGoogleDriveVaultCacheEntry({
              driveFileId,
              name: session.safeName,
              sizeBytes: Number(parsed.size) || session.sizeBytes,
              md5: String(parsed.md5Checksum || ''),
              mtime: uploadedAt,
              mimeType: session.mimeType || '',
              shared: true,
              webViewLink: '',
              uploadedVia: 'app',
            });
            scheduleAnalyticsSave();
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
                uploadedAt,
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

// ========================
// MediaFire Cloud Storage Routes (Admin Protected)
// ========================

app.get('/api/mediafire/status', requireAdmin, (_req, res) => {
  return res.json({
    ok: true,
    activeStorageProvider: normalizeActiveStorageProvider(activeStorageProvider),
    mediafire: buildSafeMediaFireSummary(),
  });
});

app.post('/api/mediafire/provider', requireAdmin, async (req, res) => {
  const nextProvider = normalizeActiveStorageProvider(req.body?.provider);
  activeStorageProvider = nextProvider;
  await persistCloudAuthNow().catch(() => {});
  return res.json({
    ok: true,
    activeStorageProvider,
    mediafire: buildSafeMediaFireSummary(),
  });
});

app.post('/api/mediafire/connect', requireAdmin, async (req, res) => {
  try {
    const mode = String(req.body?.mode || 'credentials').trim().toLowerCase();
    const requestedFolderName = sanitizeMediaFireFolderName(req.body?.folderName || MEDIAFIRE_DEFAULT_FOLDER);
    const requestedFolderKey = String(req.body?.folderKey || '').trim();
    if (requestedFolderKey && !isValidMediaFireFolderKey(requestedFolderKey)) {
      return res.status(400).json({ ok: false, error: 'Invalid MediaFire folder key.' });
    }

    let sessionToken = '';
    let appId = '';
    let authSource = 'admin';

    if (mode === 'token') {
      const pasted = String(req.body?.sessionToken || '').trim();
      if (!pasted || pasted.length < 16) {
        return res.status(400).json({ ok: false, error: 'Enter a valid MediaFire session token.' });
      }
      sessionToken = pasted;
    } else if (mode === 'env') {
      const envCfg = getMediaFireEnvConfig();
      if (!envCfg.configured) {
        return res.status(400).json({
          ok: false,
          error: 'MEDIAFIRE_APP_ID, MEDIAFIRE_EMAIL, and MEDIAFIRE_PASSWORD are not set on the server.',
        });
      }
      const auth = await getMediaFireSessionToken({
        email: envCfg.email,
        password: envCfg.password,
        applicationId: envCfg.appId,
        apiKey: envCfg.apiKey,
      });
      sessionToken = auth.sessionToken;
      appId = envCfg.appId;
      authSource = 'env';
    } else {
      const email = String(req.body?.email || '').trim();
      const password = String(req.body?.password || '');
      appId = String(req.body?.appId || '').trim();
      const apiKey = String(req.body?.apiKey || '').trim();
      if (!email || !password || !appId) {
        return res.status(400).json({
          ok: false,
          error: 'MediaFire Email, Password, and App ID are required.',
        });
      }
      const auth = await getMediaFireSessionToken({
        email,
        password,
        applicationId: appId,
        apiKey,
      });
      sessionToken = auth.sessionToken;
    }

    const info = await getMediaFireUserInfo(sessionToken);
    let folder = { folderKey: 'myfiles', folderName: requestedFolderName };
    if (requestedFolderKey) {
      folder = await getMediaFireFolderInfo(sessionToken, requestedFolderKey);
    } else {
      folder = await ensureMediaFireFolder(sessionToken, requestedFolderName).catch(() => ({
        folderKey: 'myfiles',
        folderName: 'My Files',
      }));
    }

    mediafireConfigState = {
      sessionToken,
      email: info.email || String(req.body?.email || '').trim(),
      displayName: info.displayName,
      appId,
      folderKey: folder.folderKey,
      folderName: folder.folderName,
      premium: info.premium,
      quota: info.quota,
      authSource,
      connectedAt: new Date().toISOString(),
    };
    activeStorageProvider = 'MEDIAFIRE';
    await persistCloudAuthNow().catch(() => {});

    return res.json({
      ok: true,
      activeStorageProvider,
      mediafire: buildSafeMediaFireSummary(),
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to connect MediaFire account.',
    });
  }
});

app.post('/api/mediafire/disconnect', requireAdmin, async (_req, res) => {
  mediafireConfigState = null;
  if (activeStorageProvider === 'MEDIAFIRE') {
    activeStorageProvider = 'GOOGLE_DRIVE';
  }
  await persistCloudAuthNow().catch(() => {});
  return res.json({
    ok: true,
    activeStorageProvider,
    mediafire: buildSafeMediaFireSummary(),
  });
});

app.get('/api/mediafire/files', requireAdmin, async (req, res) => {
  try {
    const requestedFolder = String(req.query?.folderKey || '').trim();
    const targetFolder = requestedFolder && isValidMediaFireFolderKey(requestedFolder)
      ? requestedFolder
      : (mediafireConfigState && mediafireConfigState.folderKey) || 'myfiles';
    const chunk = Math.max(1, Number(req.query?.chunk) || 1);

    const listing = await withMediaFireSession((token) =>
      listMediaFireFolderContent(token, targetFolder, 'all', chunk)
    );
    const publishedKeys = collectPublishedMediaFireKeys();
    const files = listing.files.map((f) => ({
      ...f,
      published: publishedKeys.has(f.quickKey),
    }));

    // Refresh account quota in the background when listing
    withMediaFireSession((token) => getMediaFireUserInfo(token))
      .then((info) => {
        if (mediafireConfigState) {
          mediafireConfigState.quota = info.quota;
          mediafireConfigState.email = info.email || mediafireConfigState.email;
          mediafireConfigState.displayName = info.displayName || mediafireConfigState.displayName;
          mediafireConfigState.premium = info.premium;
        }
      })
      .catch(() => {});

    return res.json({
      ok: true,
      folderKey: listing.folderKey,
      folderName: (mediafireConfigState && mediafireConfigState.folderName) || MEDIAFIRE_DEFAULT_FOLDER,
      folders: listing.folders,
      files,
      moreChunks: listing.moreChunks,
      chunkNumber: listing.chunkNumber,
      mediafire: buildSafeMediaFireSummary(),
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to list MediaFire files.',
    });
  }
});

app.post('/api/mediafire/import', requireAdmin, async (req, res) => {
  try {
    let quickKey = String(req.body?.quickKey || '').trim();
    let filename = path.basename(String(req.body?.filename || '').trim());
    let shareUrl = String(req.body?.shareUrl || '').trim();
    const sizeBytes = Math.max(0, Number(req.body?.sizeBytes) || 0);

    if (!quickKey && shareUrl) {
      const parsed = parseMediaFireShareUrl(shareUrl);
      if (!parsed) {
        return res.status(400).json({ ok: false, error: 'Enter a valid MediaFire file link (https://www.mediafire.com/file/...).' });
      }
      quickKey = parsed.quickKey;
      if (!filename) filename = parsed.filename || quickKey;
      shareUrl = parsed.shareUrl;
    }

    if (!isValidMediaFireKey(quickKey)) {
      return res.status(400).json({ ok: false, error: 'Invalid MediaFire quick key.' });
    }

    const finalFilename = filename || quickKey;
    const downloadUrl = isSafeMediaFireUrl(shareUrl)
      ? shareUrl
      : buildMediaFireCanonicalUrl(quickKey, finalFilename);
    const modId = 'mf-' + quickKey;
    const nowIso = new Date().toISOString();
    const category = ALLOWED_CATEGORIES.has(String(req.body?.category || '').trim().toLowerCase())
      ? String(req.body.category).trim().toLowerCase()
      : detectCategory(finalFilename, '');

    const analytics = loadAnalytics();
    analytics.hiddenRemoteIds = analytics.hiddenRemoteIds.filter((id) => id !== modId);
    if (!analytics.mediafireReleases || typeof analytics.mediafireReleases !== 'object') {
      analytics.mediafireReleases = {};
    }
    analytics.mediafireReleases[modId] = {
      id: modId,
      title: String(req.body?.title || cleanDisplayTitle('', finalFilename)).trim().slice(0, 120),
      originalName: finalFilename,
      category,
      version: cleanVersion(req.body?.version || '1.0'),
      description: cleanDescription(req.body?.description || ''),
      owner: cleanOwner(req.body?.owner || ''),
      videoUrl: '',
      externalDownloadUrl: '',
      photoUrl: '',
      photoWidth: 0,
      photoHeight: 0,
      sizeBytes,
      storage: 'MEDIAFIRE',
      mediafireQuickKey: quickKey,
      downloadUrl,
      hash: String(req.body?.hash || '').trim().slice(0, 128),
      attachments: [],
      uploadedAt: nowIso,
    };

    await persistCloudStateNow();
    broadcastCatalogUpdate('create', modId);

    return res.json({
      ok: true,
      modId,
      quickKey,
      downloadUrl,
      filename: finalFilename,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to publish MediaFire file.',
    });
  }
});

app.post(
  '/api/mediafire/upload',
  requireAdmin,
  (req, res, next) => {
    mediafireUploadTemp.single('file')(req, res, (err) => {
      if (err) {
        return res.status(400).json({ ok: false, error: err.message || 'Invalid upload file.' });
      }
      return next();
    });
  },
  async (req, res) => {
    const uploaded = req.file;
    if (!uploaded || !uploaded.path) {
      return res.status(400).json({ ok: false, error: 'Choose a file to upload to MediaFire.' });
    }
    try {
      const targetFolder = (mediafireConfigState && mediafireConfigState.folderKey) || 'myfiles';
      const originalName = path.basename(String(uploaded.originalname || 'file.bin').trim() || 'file.bin');
      const result = await withMediaFireSession((token) =>
        uploadFileStreamToMediaFire({
          sessionToken: token,
          folderKey: targetFolder,
          filePath: uploaded.path,
          fileName: originalName,
          sizeBytes: uploaded.size,
          contentType: uploaded.mimetype || 'application/octet-stream',
        })
      );

      const publish = String(req.body?.publish ?? 'true').toLowerCase() !== 'false';
      const modId = 'mf-' + result.quickKey;

      if (publish) {
        const rawCategory = String(req.body?.category || '').trim().toLowerCase();
        const category = ALLOWED_CATEGORIES.has(rawCategory)
          ? rawCategory
          : detectCategory(result.filename || originalName, '');
        const videoCheck = cleanYouTubeUrl(typeof req.body?.videoUrl === 'string' ? req.body.videoUrl : '');
        const analytics = loadAnalytics();
        analytics.hiddenRemoteIds = analytics.hiddenRemoteIds.filter((id) => id !== modId);
        if (!analytics.mediafireReleases || typeof analytics.mediafireReleases !== 'object') {
          analytics.mediafireReleases = {};
        }
        analytics.mediafireReleases[modId] = {
          id: modId,
          title: String(req.body?.title || cleanDisplayTitle('', result.filename || originalName)).trim().slice(0, 120),
          originalName: result.filename || originalName,
          category,
          version: cleanVersion(req.body?.version || '1.0'),
          description: cleanDescription(req.body?.description || ''),
          owner: cleanOwner(req.body?.owner || ''),
          videoUrl: videoCheck.valid ? videoCheck.url : '',
          externalDownloadUrl: '',
          photoUrl: '',
          photoWidth: 0,
          photoHeight: 0,
          sizeBytes: result.sizeBytes || uploaded.size || 0,
          storage: 'MEDIAFIRE',
          mediafireQuickKey: result.quickKey,
          downloadUrl: result.normalDownload,
          hash: result.hash || '',
          attachments: [],
          uploadedAt: new Date().toISOString(),
        };
        await persistCloudStateNow();
        broadcastCatalogUpdate('create', modId);
      }

      return res.json({
        ok: true,
        published: publish,
        modId,
        quickKey: result.quickKey,
        filename: result.filename || originalName,
        sizeBytes: result.sizeBytes || uploaded.size || 0,
        downloadUrl: result.normalDownload,
      });
    } catch (err) {
      return res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'MediaFire upload failed.',
      });
    } finally {
      try {
        if (uploaded && uploaded.path && fs.existsSync(uploaded.path)) {
          fs.unlinkSync(uploaded.path);
        }
      } catch {
        // Ignore temp cleanup failure
      }
    }
  }
);

app.delete('/api/mediafire/files/:quickKey', requireAdmin, async (req, res) => {
  try {
    const quickKey = String(req.params.quickKey || '').trim();
    if (!isValidMediaFireKey(quickKey)) {
      return res.status(400).json({ ok: false, error: 'Invalid MediaFire quick key.' });
    }
    await withMediaFireSession((token) => deleteMediaFireFile(token, quickKey));
    return res.json({ ok: true, deletedQuickKey: quickKey });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to delete MediaFire file.',
    });
  }
});

// ========================
// TeraBox Cloud Storage Routes (Admin Protected)
// ========================

app.get('/api/terabox/status', requireAdmin, (_req, res) => {
  return res.json({
    ok: true,
    activeStorageProvider: normalizeActiveStorageProvider(activeStorageProvider),
    terabox: buildSafeTeraBoxSummary(),
  });
});

app.post('/api/terabox/connect', requireAdmin, async (req, res) => {
  try {
    const mode = String(req.body?.mode || 'cookie').trim().toLowerCase();
    const folderPath = sanitizeTeraBoxFolderPath(req.body?.folderPath || TERABOX_DEFAULT_FOLDER);

    let authType = '';
    let accessToken = '';
    let ndusCookie = '';
    let authSource = 'admin';

    if (mode === 'env') {
      const envCfg = getTeraBoxEnvConfig();
      if (!envCfg.configured) {
        return res.status(400).json({
          ok: false,
          error: 'TERABOX_ACCESS_TOKEN or TERABOX_NDUS_COOKIE is not configured on the server.',
        });
      }
      authType = envCfg.authType;
      accessToken = envCfg.accessToken;
      ndusCookie = envCfg.ndusCookie;
      authSource = 'env';
    } else if (mode === 'oauth') {
      accessToken = String(req.body?.accessToken || '').trim();
      if (!accessToken || accessToken.length < 12) {
        return res.status(400).json({ ok: false, error: 'Enter a valid TeraBox Open Platform access token.' });
      }
      authType = 'oauth';
    } else {
      ndusCookie = sanitizeTeraBoxNdusCookie(req.body?.ndusCookie || '');
      if (!ndusCookie || ndusCookie.length < 12) {
        return res.status(400).json({ ok: false, error: 'Enter a valid TeraBox ndus cookie value.' });
      }
      authType = 'cookie';
    }

    const quota = await getTeraBoxQuota({ authType, accessToken, ndusCookie });

    teraboxConfigState = {
      authType,
      accessToken,
      ndusCookie,
      folderPath,
      quota,
      authSource,
      connectedAt: new Date().toISOString(),
    };
    activeStorageProvider = 'TERABOX';
    await persistCloudAuthNow().catch(() => {});

    return res.json({
      ok: true,
      activeStorageProvider,
      terabox: buildSafeTeraBoxSummary(),
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to connect TeraBox account.',
    });
  }
});

app.post('/api/terabox/disconnect', requireAdmin, async (_req, res) => {
  teraboxConfigState = null;
  if (activeStorageProvider === 'TERABOX') {
    activeStorageProvider = 'GOOGLE_DRIVE';
  }
  await persistCloudAuthNow().catch(() => {});
  return res.json({
    ok: true,
    activeStorageProvider,
    terabox: buildSafeTeraBoxSummary(),
  });
});

app.get('/api/terabox/files', requireAdmin, async (req, res) => {
  try {
    const auth = getActiveTeraBoxAuth();
    if (!auth) {
      return res.status(400).json({ ok: false, error: 'TeraBox is not connected.' });
    }
    const dirPath = sanitizeTeraBoxFolderPath(req.query?.path || '/');
    const page = Math.max(1, Number(req.query?.page) || 1);
    const listing = await listTeraBoxDirectory({ ...auth, dirPath, page });
    const published = collectPublishedTeraBoxKeys();
    const files = listing.files.map((f) => ({
      ...f,
      published: published.has(String(f.fsId)),
    }));
    getTeraBoxQuota(auth)
      .then((quota) => {
        if (teraboxConfigState) teraboxConfigState.quota = quota;
      })
      .catch(() => {});
    return res.json({
      ok: true,
      path: listing.path,
      folders: listing.folders,
      files,
      page: listing.page,
      terabox: buildSafeTeraBoxSummary(),
    });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to list TeraBox files.',
    });
  }
});

app.post('/api/terabox/import', requireAdmin, async (req, res) => {
  try {
    let shareUrl = String(req.body?.shareUrl || '').trim();
    let shareKey = String(req.body?.shareKey || '').trim();
    const fsId = String(req.body?.fsId || '').replace(/[^\d]/g, '');
    const filePath = req.body?.filePath ? sanitizeTeraBoxFolderPath(req.body.filePath) : '';
    let filename = path.basename(String(req.body?.filename || '').trim());
    const sizeBytes = Math.max(0, Number(req.body?.sizeBytes) || 0);

    if (shareUrl) {
      const parsed = parseTeraBoxShareUrl(shareUrl);
      if (!parsed) {
        return res.status(400).json({
          ok: false,
          error: 'Enter a valid TeraBox share link (terabox.com/s/..., 1024terabox.com/s/..., or teraboxapp.com/s/...).',
        });
      }
      shareUrl = parsed.shareUrl;
      shareKey = parsed.shareKey;
    } else if (fsId) {
      const auth = getActiveTeraBoxAuth();
      if (!auth || auth.authType !== 'cookie') {
        return res.status(400).json({
          ok: false,
          error: 'Auto-generating a TeraBox share link requires ndus cookie connection. Or paste a share link manually.',
        });
      }
      const created = await createTeraBoxShareLink({ ...auth, fsId });
      shareUrl = created.shareUrl;
      shareKey = created.shareKey;
    } else if (shareKey && isValidTeraBoxShareKey(shareKey)) {
      shareUrl = buildTeraBoxCanonicalShareUrl(shareKey);
    } else {
      return res.status(400).json({ ok: false, error: 'Provide a TeraBox share link or file ID.' });
    }

    if (!shareUrl || !isSafeTeraBoxUrl(shareUrl)) {
      return res.status(400).json({ ok: false, error: 'Invalid TeraBox URL.' });
    }

    const idPart = fsId || shareKey;
    const modId = 'tb-' + idPart;
    const finalFilename = filename || ('terabox-' + idPart.slice(0, 12));
    const rawCategory = String(req.body?.category || '').trim().toLowerCase();
    const category = ALLOWED_CATEGORIES.has(rawCategory)
      ? rawCategory
      : detectCategory(finalFilename, '');

    const analytics = loadAnalytics();
    analytics.hiddenRemoteIds = analytics.hiddenRemoteIds.filter((id) => id !== modId);
    if (!analytics.teraboxReleases || typeof analytics.teraboxReleases !== 'object') {
      analytics.teraboxReleases = {};
    }
    analytics.teraboxReleases[modId] = {
      id: modId,
      title: String(req.body?.title || cleanDisplayTitle('', finalFilename)).trim().slice(0, 120),
      originalName: finalFilename,
      category,
      version: cleanVersion(req.body?.version || '1.0'),
      description: cleanDescription(req.body?.description || ''),
      owner: cleanOwner(req.body?.owner || ''),
      videoUrl: '',
      externalDownloadUrl: '',
      photoUrl: '',
      photoWidth: 0,
      photoHeight: 0,
      sizeBytes,
      storage: 'TERABOX_CLOUD',
      teraboxShareKey: shareKey,
      teraboxFsId: fsId,
      teraboxPath: filePath,
      shareUrl,
      md5: String(req.body?.md5 || '').trim().slice(0, 128),
      attachments: [],
      uploadedAt: new Date().toISOString(),
    };

    await persistCloudStateNow();
    broadcastCatalogUpdate('create', modId);

    return res.json({
      ok: true,
      modId,
      shareKey,
      shareUrl,
      filename: finalFilename,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to publish TeraBox release.',
    });
  }
});

app.delete('/api/terabox/files', requireAdmin, async (req, res) => {
  try {
    const auth = getActiveTeraBoxAuth();
    if (!auth) {
      return res.status(400).json({ ok: false, error: 'TeraBox is not connected.' });
    }
    const targetPath = sanitizeTeraBoxFolderPath(req.body?.path || req.query?.path || '');
    if (!targetPath || targetPath === '/') {
      return res.status(400).json({ ok: false, error: 'Invalid TeraBox file path.' });
    }
    await deleteTeraBoxFile({ ...auth, filePath: targetPath });
    return res.json({ ok: true, deletedPath: targetPath });
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to delete TeraBox file.',
    });
  }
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
    Promise.all([
      persistCloudStateNow().catch(() => false),
      persistCloudAuthNow().catch(() => false),
    ]).then(() => (mongoClient ? mongoClient.close().catch(() => {}) : undefined)),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ]).finally(() => {
    process.exit(0);
  });
}

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);

cleanupDisallowedLocalDiskFiles();
void hydrateCloudState(false);

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`${SITE_NAME} running on http://0.0.0.0:${PORT}`);
});
server.timeout = 0;
server.requestTimeout = 0;
server.headersTimeout = 120000;
