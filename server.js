import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dns from 'dns';
import net from 'net';
import multer from 'multer';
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

let DARKRED_HOSTED_URL = (process.env.DARKRED_HOSTED_URL || '').trim().replace(/\/+$/, '');
let DARKRED_DB_URL = (process.env.DARKRED_DB_URL || '').trim();

const DATA_DIR = path.resolve(__dirname, 'data');
const FILES_DIR = path.join(DATA_DIR, 'files');
const TMP_UPLOADS_DIR = path.join(DATA_DIR, 'uploads_tmp');
const COVERS_DIR = path.join(DATA_DIR, 'covers');
const INDEX_FILE = path.join(DATA_DIR, 'mediafire_files.json');
const ANALYTICS_FILE = path.join(DATA_DIR, 'store_analytics.json');
const ADMIN_AUTH_FILE = path.join(DATA_DIR, 'admin_auth.json');
const ADMIN_SESSIONS_FILE = path.join(DATA_DIR, 'admin_sessions.json');
const DEVICE_SALT_FILE = path.join(DATA_DIR, 'device_salt.txt');
const MAX_COVER_BYTES = 8 * 1024 * 1024;
const CHUNK_SIZE_BYTES = 8 * 1024 * 1024;
const STALE_CHUNK_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

fs.mkdirSync(FILES_DIR, { recursive: true });
fs.mkdirSync(TMP_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(COVERS_DIR, { recursive: true });

// Clean up any orphaned temp upload files left from prior process exits
try {
  for (const name of fs.readdirSync(TMP_UPLOADS_DIR)) {
    const full = path.resolve(TMP_UPLOADS_DIR, name);
    if (full.startsWith(TMP_UPLOADS_DIR + path.sep)) {
      try { fs.unlinkSync(full); } catch {}
    }
  }
} catch {
  // Ignore startup cleanup error
}

function loadOrCreateDeviceSalt() {
  const fromEnv = String(process.env.DEVICE_SALT || '').trim();
  if (fromEnv) return fromEnv;
  try {
    if (fs.existsSync(DEVICE_SALT_FILE)) {
      const existing = fs.readFileSync(DEVICE_SALT_FILE, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
  } catch {}
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(DEVICE_SALT_FILE, generated, 'utf8');
  } catch {}
  return generated;
}

const DEVICE_SALT = loadOrCreateDeviceSalt();

function resolveSafeTempPath(fileName) {
  if (!fileName || typeof fileName !== 'string') return null;
  if (path.basename(fileName) !== fileName) return null;
  const resolved = path.resolve(TMP_UPLOADS_DIR, fileName);
  if (!resolved.startsWith(TMP_UPLOADS_DIR + path.sep)) return null;
  return resolved;
}

function unlinkTempFileSafely(filePath) {
  if (!filePath || typeof filePath !== 'string') return;
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(TMP_UPLOADS_DIR + path.sep)) return;
  try {
    if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
  } catch {
    // Ignore if already removed
  }
}

async function moveFileToVault(srcPath, destPath) {
  try {
    await fs.promises.rename(srcPath, destPath);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(srcPath);
        const ws = fs.createWriteStream(destPath);
        rs.on('error', reject);
        ws.on('error', reject);
        ws.on('close', resolve);
        rs.pipe(ws);
      });
      unlinkTempFileSafely(srcPath);
    } else {
      throw err;
    }
  }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

// Cover photo edits remain strictly capped at 8 MB in memory
const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_COVER_BYTES },
});

// Release uploads stream directly to disk with NO file size limit (supports unlimited GB)
const releaseUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, TMP_UPLOADS_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(String(file.originalname || '')).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 16);
      cb(null, `up-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
    },
  }),
  limits: {
    fieldSize: 4 * 1024 * 1024,
    fields: 100,
  },
});

const activeChunkUploads = new Map();

function cleanupChunkUpload(uploadId) {
  const session = activeChunkUploads.get(uploadId);
  if (!session) return;
  activeChunkUploads.delete(uploadId);
  unlinkTempFileSafely(session.tempPath);
}

const staleChunkTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, session] of activeChunkUploads.entries()) {
    if (now - session.lastActiveAt > STALE_CHUNK_MAX_AGE_MS) {
      cleanupChunkUpload(id);
    }
  }
}, 30 * 60 * 1000);
if (typeof staleChunkTimer.unref === 'function') staleChunkTimer.unref();

const loginAttempts = new Map();

const ALLOWED_CATEGORIES = new Set(['mod', 'xapk', 'apk', 'zip', 'lua']);

function atomicWriteJson(filePath, data) {
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function loadJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    return fallback;
  }
  return fallback;
}

function loadLocalIndex() {
  const data = loadJson(INDEX_FILE, []);
  return Array.isArray(data) ? data : [];
}

function saveLocalIndex(items) {
  atomicWriteJson(INDEX_FILE, items);
}

function loadAnalyticsFromDisk() {
  const raw = loadJson(ANALYTICS_FILE, {});
  return {
    visits: Array.isArray(raw.visits) ? raw.visits : [],
    loves: raw.loves && typeof raw.loves === 'object' ? raw.loves : {},
    downloads: raw.downloads && typeof raw.downloads === 'object' ? raw.downloads : {},
    remoteMeta: raw.remoteMeta && typeof raw.remoteMeta === 'object' ? raw.remoteMeta : {},
    hiddenRemoteIds: Array.isArray(raw.hiddenRemoteIds) ? raw.hiddenRemoteIds : [],
  };
}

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

const analyticsState = loadAnalyticsFromDisk();
let visitIndex = buildTokenIndex(analyticsState.visits);
const loveIndexes = new Map();
const downloadIndexes = new Map();
const knownVisibleModIds = new Set();

for (const [modId, list] of Object.entries(analyticsState.loves)) {
  if (Array.isArray(list)) loveIndexes.set(modId, buildTokenIndex(list));
}
for (const [modId, list] of Object.entries(analyticsState.downloads)) {
  if (Array.isArray(list)) downloadIndexes.set(modId, buildTokenIndex(list));
}

function getOrBuildModIndex(indexMap, modId, list) {
  let idx = indexMap.get(modId);
  if (!idx) {
    idx = buildTokenIndex(list);
    indexMap.set(modId, idx);
  }
  return idx;
}

let analyticsDirty = false;
let analyticsWriteInFlight = false;
let analyticsFlushTimer = null;

async function writeAnalyticsSnapshotAsync() {
  if (analyticsWriteInFlight) return;
  if (!analyticsDirty) return;
  analyticsWriteInFlight = true;
  try {
    while (analyticsDirty) {
      analyticsDirty = false;
      const payload = JSON.stringify(analyticsState);
      const tmpPath = `${ANALYTICS_FILE}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.promises.writeFile(tmpPath, payload, 'utf8');
      await fs.promises.rename(tmpPath, ANALYTICS_FILE);
    }
  } catch {
    analyticsDirty = true;
  } finally {
    analyticsWriteInFlight = false;
  }
}

function scheduleAnalyticsSave() {
  analyticsDirty = true;
  if (analyticsFlushTimer) return;
  analyticsFlushTimer = setTimeout(() => {
    analyticsFlushTimer = null;
    void writeAnalyticsSnapshotAsync();
  }, 50);
  if (typeof analyticsFlushTimer.unref === 'function') {
    analyticsFlushTimer.unref();
  }
}

function flushAnalyticsSync() {
  if (analyticsFlushTimer) {
    clearTimeout(analyticsFlushTimer);
    analyticsFlushTimer = null;
  }
  if (!analyticsDirty) return;
  try {
    const tmpPath = `${ANALYTICS_FILE}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(analyticsState), 'utf8');
    fs.renameSync(tmpPath, ANALYTICS_FILE);
    analyticsDirty = false;
  } catch {
    // Best-effort flush on exit
  }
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
  const localIds = new Set(loadLocalIndex().map((f) => String(f.id)));
  const activeIds = new Set([...knownVisibleModIds, ...localIds]);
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
  const raw = loadJson(ADMIN_AUTH_FILE, null);
  if (raw && typeof raw.email === 'string' && typeof raw.passwordHash === 'string' && typeof raw.salt === 'string') {
    return raw;
  }
  return null;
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

function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // GIF: GIF87a / GIF89a
  if (
    buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 &&
    buffer[3] === 0x38 && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61
  ) {
    return { ext: 'gif', mime: 'image/gif' };
  }
  // WebP: RIFF....WEBP
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function resolveSafeFilePath(storedFileName) {
  if (!storedFileName || typeof storedFileName !== 'string') return null;
  if (path.basename(storedFileName) !== storedFileName) return null;
  const resolved = path.resolve(FILES_DIR, storedFileName);
  if (!resolved.startsWith(FILES_DIR + path.sep)) return null;
  return resolved;
}

function resolveSafeCoverPath(fileName) {
  if (!fileName || typeof fileName !== 'string') return null;
  if (path.basename(fileName) !== fileName) return null;
  if (!/^cover-[a-zA-Z0-9_-]+\.(png|jpg|webp|gif)$/.test(fileName)) return null;
  const resolved = path.resolve(COVERS_DIR, fileName);
  if (!resolved.startsWith(COVERS_DIR + path.sep)) return null;
  return resolved;
}

const coverDimensionsCache = new Map();

function sanitizeDimension(val) {
  const n = Math.round(Number(val));
  return Number.isFinite(n) && n >= 1 && n <= 20000 ? n : 0;
}

function extractImageDimensions(buffer, mime) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 10) return { width: 0, height: 0 };
  try {
    if (mime === 'image/png' && buffer.length >= 24) {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      return { width: sanitizeDimension(width), height: sanitizeDimension(height) };
    }
    if (mime === 'image/gif' && buffer.length >= 10) {
      const width = buffer.readUInt16LE(6);
      const height = buffer.readUInt16LE(8);
      return { width: sanitizeDimension(width), height: sanitizeDimension(height) };
    }
    if (mime === 'image/jpeg') {
      let offset = 2;
      while (offset + 4 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
        if (offset >= buffer.length) break;
        const marker = buffer[offset];
        offset += 1;
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (offset + 2 > buffer.length) break;
        const segLen = buffer.readUInt16BE(offset);
        if (segLen < 2 || offset + segLen > buffer.length) break;
        if (
          marker >= 0xc0 && marker <= 0xcf &&
          marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc &&
          segLen >= 7
        ) {
          const height = buffer.readUInt16BE(offset + 3);
          const width = buffer.readUInt16BE(offset + 5);
          return { width: sanitizeDimension(width), height: sanitizeDimension(height) };
        }
        offset += segLen;
      }
      return { width: 0, height: 0 };
    }
    if (mime === 'image/webp' && buffer.length >= 25) {
      const chunk = buffer.toString('ascii', 12, 16);
      if (chunk === 'VP8X' && buffer.length >= 30) {
        const width = 1 + buffer.readUIntLE(24, 3);
        const height = 1 + buffer.readUIntLE(27, 3);
        return { width: sanitizeDimension(width), height: sanitizeDimension(height) };
      }
      if (chunk === 'VP8 ' && buffer.length >= 30) {
        if (buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
          const width = buffer.readUInt16LE(26) & 0x3fff;
          const height = buffer.readUInt16LE(28) & 0x3fff;
          return { width: sanitizeDimension(width), height: sanitizeDimension(height) };
        }
      }
      if (chunk === 'VP8L' && buffer.length >= 25) {
        if (buffer[20] === 0x2f) {
          const bits = buffer.readUInt32LE(21);
          const width = 1 + (bits & 0x3fff);
          const height = 1 + ((bits >> 14) & 0x3fff);
          return { width: sanitizeDimension(width), height: sanitizeDimension(height) };
        }
      }
    }
  } catch {
    return { width: 0, height: 0 };
  }
  return { width: 0, height: 0 };
}

function saveCoverBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, error: 'Empty image file.' };
  }
  if (buffer.length > MAX_COVER_BYTES) {
    return { ok: false, error: 'Cover photo must be 8 MB or smaller.' };
  }
  const fmt = detectImageFormat(buffer);
  if (!fmt) {
    return { ok: false, error: 'Cover photo must be a valid PNG, JPG, WebP, or GIF image.' };
  }
  const dims = extractImageDimensions(buffer, fmt.mime);
  const fileName = `cover-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${fmt.ext}`;
  const target = resolveSafeCoverPath(fileName);
  if (!target) return { ok: false, error: 'Could not save cover photo.' };
  fs.writeFileSync(target, buffer);
  if (dims.width > 0 && dims.height > 0) {
    coverDimensionsCache.set(fileName, dims);
  }
  return { ok: true, fileName, mime: fmt.mime, width: dims.width, height: dims.height };
}

function unlinkCoverSafely(fileName) {
  coverDimensionsCache.delete(fileName);
  const safe = resolveSafeCoverPath(fileName);
  if (safe && fs.existsSync(safe)) {
    try {
      fs.unlinkSync(safe);
    } catch {
      // Ignore if already removed
    }
  }
}

function buildCoverUrl(fileName) {
  const safe = resolveSafeCoverPath(fileName);
  return safe && fs.existsSync(safe)
    ? '/covers/' + encodeURIComponent(fileName)
    : '';
}

function getCoverInfo(fileName, storedWidth, storedHeight) {
  const safe = resolveSafeCoverPath(fileName);
  if (!safe || !fs.existsSync(safe)) {
    return { url: '', width: 0, height: 0 };
  }
  let width = sanitizeDimension(storedWidth);
  let height = sanitizeDimension(storedHeight);
  if (!width || !height) {
    const cached = coverDimensionsCache.get(fileName);
    if (cached) {
      width = cached.width;
      height = cached.height;
    } else {
      try {
        const buf = fs.readFileSync(safe);
        const fmt = detectImageFormat(buf);
        const parsed = fmt ? extractImageDimensions(buf, fmt.mime) : { width: 0, height: 0 };
        coverDimensionsCache.set(fileName, parsed);
        width = parsed.width;
        height = parsed.height;
      } catch {
        width = 0;
        height = 0;
      }
    }
  }
  return { url: '/covers/' + encodeURIComponent(fileName), width, height };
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
  const raw = loadJson(ADMIN_SESSIONS_FILE, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((s) => s && typeof s.tokenHash === 'string' && typeof s.email === 'string');
}

function saveAdminSessions(list) {
  atomicWriteJson(ADMIN_SESSIONS_FILE, list);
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
  const list = loadAdminSessions();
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

function requireAdmin(req, res, next) {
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
    const entry = {
      id: 'primary',
      originalName: String(primaryFile.originalName || modId),
      label: cleanFileLabel(primaryFile.label),
      sizeBytes: Number(primaryFile.sizeBytes) || 0,
      storage: primaryFile.storage === 'DARKRED_DB_URL' ? 'DARKRED_DB_URL' : 'LOCAL_FALLBACK',
      downloadUrl: '/download/' + encodeURIComponent(modId) + '/primary',
      uploadedAt: primaryFile.uploadedAt || '',
    };
    if (includeAdminFields) {
      entry.sha256 = primaryFile.sha256 || '';
      if (primaryFile.storedFileName) entry.storedFileName = primaryFile.storedFileName;
      if (primaryFile.remoteId) entry.remoteId = primaryFile.remoteId;
    }
    files.push(entry);
  }

  const rawAtts = Array.isArray(attachments) ? attachments : [];
  for (const att of rawAtts) {
    if (!att || typeof att !== 'object' || !att.id) continue;
    const attId = String(att.id);
    const isRemote = att.storage === 'DARKRED_DB_URL';
    const remoteObj = isRemote && remoteById ? remoteById.get(String(att.remoteId || '')) : null;
    const sizeBytes = Number(att.sizeBytes) || Number(remoteObj?.sizeBytes) || 0;
    const entry = {
      id: attId,
      originalName: String(att.originalName || remoteObj?.originalName || attId),
      label: cleanFileLabel(att.label),
      sizeBytes,
      storage: isRemote ? 'DARKRED_DB_URL' : 'LOCAL_FALLBACK',
      downloadUrl: '/download/' + encodeURIComponent(modId) + '/' + encodeURIComponent(attId),
      uploadedAt: att.uploadedAt || remoteObj?.uploadedAt || '',
    };
    if (includeAdminFields) {
      entry.sha256 = att.sha256 || remoteObj?.etagSha256 || '';
      if (att.storedFileName) entry.storedFileName = att.storedFileName;
      if (att.remoteId) entry.remoteId = String(att.remoteId);
    }
    files.push(entry);
  }

  return files;
}

async function getMergedMods(deviceTokens, includeAdminFields = false) {
  const analytics = loadAnalytics();
  const hidden = new Set(analytics.hiddenRemoteIds);
  const remoteRaw = await fetchRemoteObjects();
  const remoteById = new Map();
  for (const o of remoteRaw) {
    if (o && o.id) remoteById.set(String(o.id), o);
  }

  const remoteMods = remoteRaw
    .filter((o) => o && o.id && !hidden.has(o.id))
    .map((o) => {
      const overlay = analytics.remoteMeta[o.id] || {};
      const loveList = Array.isArray(analytics.loves[o.id]) ? analytics.loves[o.id] : [];
      const dlList = Array.isArray(analytics.downloads[o.id]) ? analytics.downloads[o.id] : [];
      const remoteDownloadPath = o.presignedUrl || o.publicUrl || '';
      const rawRemoteUrl = remoteDownloadPath.startsWith('http')
        ? remoteDownloadPath
        : o._safeBase + remoteDownloadPath;
      const safeVideo = cleanYouTubeUrl(overlay.videoUrl);
      const cover = getCoverInfo(overlay.photoFileName, overlay.photoWidth, overlay.photoHeight);
      const files = buildReleaseFilesList({
        modId: String(o.id),
        primaryRemoved: Boolean(overlay.primaryRemoved) && Array.isArray(overlay.attachments) && overlay.attachments.length > 0,
        primaryFile: {
          originalName: String(o.originalName || o.id),
          label: overlay.primaryLabel || '',
          sizeBytes: Number(o.sizeBytes) || 0,
          storage: 'DARKRED_DB_URL',
          remoteId: String(o.id),
          sha256: o.etagSha256 || '',
          uploadedAt: o.uploadedAt || new Date().toISOString(),
        },
        attachments: overlay.attachments,
        remoteById,
        includeAdminFields,
      });
      const totalSizeBytes = files.reduce((sum, f) => sum + (Number(f.sizeBytes) || 0), 0);
      const leadFile = files[0];
      const baseRecord = {
        id: String(o.id),
        title: cleanDisplayTitle(overlay.title, leadFile ? leadFile.originalName : o.originalName),
        originalName: leadFile ? leadFile.originalName : String(o.originalName || o.id),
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
        lovedByDevice: listMatchesDevice(loveList, deviceTokens, loveIndexes.get(o.id)),
        downloadedByDevice: listMatchesDevice(dlList, deviceTokens, downloadIndexes.get(o.id)),
        shareUrl: '/share/' + encodeURIComponent(o.id),
        downloadUrl: leadFile ? leadFile.downloadUrl : '/download/' + encodeURIComponent(o.id),
      };
      if (includeAdminFields) {
        baseRecord.sha256 = o.etagSha256 || '';
        baseRecord.bucket = o.bucket || '';
        baseRecord.remoteUrl = isSafeHref(rawRemoteUrl) ? rawRemoteUrl : '';
      }
      return baseRecord;
    });

  const localMods = loadLocalIndex().map((f) => {
    const loveList = Array.isArray(analytics.loves[f.id]) ? analytics.loves[f.id] : [];
    const dlList = Array.isArray(analytics.downloads[f.id]) ? analytics.downloads[f.id] : [];
    const safeVideo = cleanYouTubeUrl(f.videoUrl);
    const cover = getCoverInfo(f.photoFileName, f.photoWidth, f.photoHeight);
    const files = buildReleaseFilesList({
      modId: String(f.id),
      primaryRemoved: Boolean(f.primaryRemoved) && Array.isArray(f.attachments) && f.attachments.length > 0,
      primaryFile: {
        originalName: String(f.originalName || f.id),
        label: f.primaryLabel || '',
        sizeBytes: Number(f.sizeBytes) || 0,
        storage: 'LOCAL_FALLBACK',
        storedFileName: f.storedFileName || '',
        sha256: f.sha256 || '',
        uploadedAt: f.uploadedAt || new Date().toISOString(),
      },
      attachments: f.attachments,
      remoteById,
      includeAdminFields,
    });
    const totalSizeBytes = files.reduce((sum, item) => sum + (Number(item.sizeBytes) || 0), 0);
    const leadFile = files[0];
    const baseRecord = {
      id: String(f.id),
      title: cleanDisplayTitle(f.title, leadFile ? leadFile.originalName : f.originalName),
      originalName: leadFile ? leadFile.originalName : String(f.originalName || f.id),
      category: detectCategory(f.originalName, f.category),
      version: cleanVersion(f.version),
      description: cleanDescription(f.description),
      owner: cleanOwner(f.owner),
      videoUrl: safeVideo.valid ? safeVideo.url : '',
      photoUrl: cover.url,
      photoWidth: cover.width,
      photoHeight: cover.height,
      sizeBytes: totalSizeBytes || Number(f.sizeBytes) || 0,
      totalSizeBytes: totalSizeBytes || Number(f.sizeBytes) || 0,
      fileCount: files.length,
      files,
      uploadedAt: f.uploadedAt || new Date().toISOString(),
      storage: 'LOCAL_FALLBACK',
      loveCount: loveList.length,
      downloadCount: dlList.length,
      lovedByDevice: listMatchesDevice(loveList, deviceTokens, loveIndexes.get(f.id)),
      downloadedByDevice: listMatchesDevice(dlList, deviceTokens, downloadIndexes.get(f.id)),
      shareUrl: '/share/' + encodeURIComponent(f.id),
      downloadUrl: leadFile ? leadFile.downloadUrl : '/download/' + encodeURIComponent(f.id),
    };
    if (includeAdminFields) {
      baseRecord.sha256 = f.sha256 || '';
      baseRecord.storedFileName = f.storedFileName || '';
    }
    return baseRecord;
  });

  const seen = new Set(remoteMods.map((m) => m.id));
  const merged = [...localMods.filter((m) => !seen.has(m.id)), ...remoteMods];
  merged.sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());
  knownVisibleModIds.clear();
  for (const m of merged) knownVisibleModIds.add(m.id);
  return { merged, analytics, localCount: localMods.length, remoteCount: remoteMods.length };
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
    const modId = String(req.params.id || '').trim();
    const requestedFileId = String(req.params.fileId || '').trim();
    if (!modId) return res.status(400).send('Invalid file id.');
    const deviceTokens = getDeviceTokens(req, res, true);
    const analytics = loadAnalytics();

    const localItem = loadLocalIndex().find((f) => f.id === modId);
    let targetFile = null;

    if (localItem) {
      const attachments = Array.isArray(localItem.attachments) ? localItem.attachments : [];
      const primaryActive = !(Boolean(localItem.primaryRemoved) && attachments.length > 0);
      if (!requestedFileId) {
        if (primaryActive) {
          targetFile = { storage: 'LOCAL_FALLBACK', storedFileName: localItem.storedFileName, originalName: localItem.originalName };
        } else if (attachments[0]) {
          targetFile = attachments[0];
        }
      } else if (requestedFileId === 'primary' && primaryActive) {
        targetFile = { storage: 'LOCAL_FALLBACK', storedFileName: localItem.storedFileName, originalName: localItem.originalName };
      } else {
        targetFile = attachments.find((a) => a && String(a.id) === requestedFileId) || null;
      }
    } else {
      const hidden = new Set(analytics.hiddenRemoteIds);
      if (hidden.has(modId)) {
        return res.status(404).send('File not found.');
      }
      const overlay = analytics.remoteMeta[modId] || {};
      const attachments = Array.isArray(overlay.attachments) ? overlay.attachments : [];
      const primaryActive = !(Boolean(overlay.primaryRemoved) && attachments.length > 0);

      if (requestedFileId && requestedFileId !== 'primary') {
        targetFile = attachments.find((a) => a && String(a.id) === requestedFileId) || null;
      } else if (!requestedFileId && !primaryActive && attachments[0]) {
        targetFile = attachments[0];
      } else if ((!requestedFileId || requestedFileId === 'primary') && primaryActive) {
        targetFile = { storage: 'DARKRED_DB_URL', remoteId: modId, originalName: '' };
      }
    }

    if (!targetFile) {
      return res.status(404).send('File not found.');
    }

    if (targetFile.storage !== 'DARKRED_DB_URL') {
      const fullPath = resolveSafeFilePath(targetFile.storedFileName);
      if (!fullPath || !fs.existsSync(fullPath)) {
        return res.status(404).send('File missing on disk.');
      }
      recordReleaseDownload(modId, deviceTokens);
      return res.download(fullPath, path.basename(String(targetFile.originalName || 'download.bin')));
    }

    const remoteRaw = await fetchRemoteObjects();
    const remoteItem = remoteRaw.find((o) => o && String(o.id) === String(targetFile.remoteId));
    if (!remoteItem) {
      return res.status(404).send('File not found.');
    }
    const remoteDownloadPath = remoteItem.presignedUrl || remoteItem.publicUrl || '';
    const rawUrl = remoteDownloadPath.startsWith('http')
      ? remoteDownloadPath
      : remoteItem._safeBase + remoteDownloadPath;
    if (!isSafeHref(rawUrl)) {
      return res.status(400).send('Invalid remote download link.');
    }
    recordReleaseDownload(modId, deviceTokens);
    return res.redirect(302, rawUrl);
  } catch {
    return res.status(500).send('Download error.');
  }
}

app.get('/download/:id', handleDownloadRequest);
app.get('/download/:id/:fileId', handleDownloadRequest);

app.get('/covers/:file', (req, res) => {
  const fileName = String(req.params.file || '');
  const fullPath = resolveSafeCoverPath(fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    return res.status(404).send('Cover not found.');
  }
  const ext = path.extname(fileName).toLowerCase();
  const mime =
    ext === '.png' ? 'image/png' :
    ext === '.jpg' ? 'image/jpeg' :
    ext === '.webp' ? 'image/webp' :
    ext === '.gif' ? 'image/gif' : 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  return res.sendFile(fullPath);
});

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

app.get('/api/admin/auth-state', (req, res) => {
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

app.post('/api/admin/setup', (req, res) => {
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
  atomicWriteJson(ADMIN_AUTH_FILE, {
    email,
    salt,
    passwordHash,
    claimedAt: new Date().toISOString(),
  });

  const token = createSession(email);
  setAdminSessionCookie(req, res, token);
  return res.status(201).json({ ok: true, token, email, mode: 'claimed' });
});

app.post('/api/admin/login', (req, res) => {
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
  setAdminSessionCookie(req, res, token);
  return res.json({ ok: true, token, email: claimed.email, mode: 'claimed' });
});

app.post('/api/admin/logout', (req, res) => {
  const bearer = getBearerToken(req);
  const cookieToken = getCookieAdminToken(req);
  if (!bearer && cookieToken && !isSameOriginMutationAllowed(req)) {
    return res.status(403).json({ ok: false, error: 'Cross-origin request rejected.' });
  }
  if (bearer) deleteSessionByToken(bearer);
  if (cookieToken) deleteSessionByToken(cookieToken);
  clearAdminSessionCookie(req, res);
  return res.json({ ok: true });
});

// ========================
// Protected Admin Routes
// ========================

app.get('/api/admin/stats', requireAdmin, async (_req, res) => {
  try {
    const [{ merged, analytics, localCount, remoteCount }, remote] = await Promise.all([
      getMergedMods(null, true),
      checkRemoteConnection(),
    ]);
    const summary = buildSummary(merged, analytics);
    return res.json({
      ok: true,
      siteName: SITE_NAME,
      summary,
      localCount,
      remoteCount,
      hostedUrl: DARKRED_HOSTED_URL,
      hasDbUrl: Boolean(DARKRED_DB_URL),
      authMode: getAuthModeInfo().mode,
      remote,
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

app.put('/api/admin/mods/:id', requireAdmin, coverUpload.single('photo'), (req, res) => {
  try {
    const modId = String(req.params.id || '').trim();
    if (!modId) return res.status(400).json({ ok: false, error: 'Invalid mod id.' });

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
    if (typeof req.body?.fileUpdates === 'string' && req.body.fileUpdates.trim()) {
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

    const index = loadLocalIndex();
    const itemIdx = index.findIndex((f) => f.id === modId);
    const analytics = loadAnalytics();

    // Validate that at least one active file remains before writing any cover image
    if (removeIds.size > 0) {
      if (itemIdx !== -1) {
        const existing = index[itemIdx];
        const currentAtts = Array.isArray(existing.attachments) ? existing.attachments : [];
        const primaryWillStay = !Boolean(existing.primaryRemoved) && !removeIds.has('primary');
        const remainingAtts = currentAtts.filter((a) => a && !removeIds.has(String(a.id)));
        if (!primaryWillStay && remainingAtts.length === 0) {
          return res.status(400).json({ ok: false, error: 'A release must keep at least one file.' });
        }
      } else {
        const existingOverlay = analytics.remoteMeta[modId] || {};
        const currentAtts = Array.isArray(existingOverlay.attachments) ? existingOverlay.attachments : [];
        const primaryWillStay = !Boolean(existingOverlay.primaryRemoved) && !removeIds.has('primary');
        const remainingAtts = currentAtts.filter((a) => a && !removeIds.has(String(a.id)));
        if (!primaryWillStay && remainingAtts.length === 0) {
          return res.status(400).json({ ok: false, error: 'A release must keep at least one file.' });
        }
      }
    }

    const removePhoto = String(req.body?.removePhoto || '').toLowerCase() === 'true';
    let newPhotoFileName = '';
    let newPhotoWidth = 0;
    let newPhotoHeight = 0;
    if (req.file) {
      const savedPhoto = saveCoverBuffer(req.file.buffer);
      if (!savedPhoto.ok) {
        return res.status(400).json({ ok: false, error: savedPhoto.error });
      }
      newPhotoFileName = savedPhoto.fileName;
      newPhotoWidth = savedPhoto.width;
      newPhotoHeight = savedPhoto.height;
    }

    if (itemIdx !== -1) {
      const existing = index[itemIdx];
      const oldPhoto = existing.photoFileName || '';
      const nextPhoto = newPhotoFileName ? newPhotoFileName : (removePhoto ? '' : oldPhoto);
      const nextWidth = newPhotoFileName ? newPhotoWidth : (removePhoto ? 0 : sanitizeDimension(existing.photoWidth));
      const nextHeight = newPhotoFileName ? newPhotoHeight : (removePhoto ? 0 : sanitizeDimension(existing.photoHeight));

      existing.title = cleanDisplayTitle(req.body?.title, existing.originalName);
      existing.version = cleanVersion(req.body?.version);
      existing.category = rawCategory
        ? rawCategory
        : detectCategory(existing.originalName, existing.category);
      existing.description = cleanDescription(req.body?.description);
      existing.owner = cleanOwner(req.body?.owner);
      existing.videoUrl = videoCheck.url;
      existing.photoFileName = nextPhoto;
      existing.photoWidth = nextWidth;
      existing.photoHeight = nextHeight;

      if (Object.prototype.hasOwnProperty.call(labelMap, 'primary')) {
        existing.primaryLabel = cleanFileLabel(labelMap.primary);
      }
      const currentAtts = Array.isArray(existing.attachments) ? existing.attachments : [];
      const keptAtts = [];
      for (const att of currentAtts) {
        if (!att || !att.id) continue;
        const attId = String(att.id);
        if (removeIds.has(attId)) {
          if (att.storage !== 'DARKRED_DB_URL' && att.storedFileName) {
            const safeAttPath = resolveSafeFilePath(att.storedFileName);
            if (safeAttPath && fs.existsSync(safeAttPath)) {
              try { fs.unlinkSync(safeAttPath); } catch {}
            }
          }
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(labelMap, attId)) {
          att.label = cleanFileLabel(labelMap[attId]);
        }
        keptAtts.push(att);
      }
      existing.attachments = keptAtts;
      if (removeIds.has('primary') && !existing.primaryRemoved && keptAtts.length > 0) {
        existing.primaryRemoved = true;
        if (existing.storedFileName) {
          const safePrimPath = resolveSafeFilePath(existing.storedFileName);
          if (safePrimPath && fs.existsSync(safePrimPath)) {
            try { fs.unlinkSync(safePrimPath); } catch {}
          }
          existing.storedFileName = '';
        }
      }

      saveLocalIndex(index);
      if (oldPhoto && oldPhoto !== nextPhoto) unlinkCoverSafely(oldPhoto);
      broadcastCatalogUpdate('edit', modId);
      const cover = getCoverInfo(nextPhoto, nextWidth, nextHeight);
      return res.json({
        ok: true,
        id: modId,
        scope: 'local',
        category: existing.category,
        photoUrl: cover.url,
        photoWidth: cover.width,
        photoHeight: cover.height,
      });
    }

    const existingOverlay = analytics.remoteMeta[modId] || {};
    const oldPhoto = existingOverlay.photoFileName || '';
    const nextPhoto = newPhotoFileName ? newPhotoFileName : (removePhoto ? '' : oldPhoto);
    const nextWidth = newPhotoFileName ? newPhotoWidth : (removePhoto ? 0 : sanitizeDimension(existingOverlay.photoWidth));
    const nextHeight = newPhotoFileName ? newPhotoHeight : (removePhoto ? 0 : sanitizeDimension(existingOverlay.photoHeight));
    const nextRemoteCategory = rawCategory
      ? rawCategory
      : (ALLOWED_CATEGORIES.has(existingOverlay.category) ? existingOverlay.category : '');

    const currentAtts = Array.isArray(existingOverlay.attachments) ? existingOverlay.attachments : [];
    const keptAtts = [];
    for (const att of currentAtts) {
      if (!att || !att.id) continue;
      const attId = String(att.id);
      if (removeIds.has(attId)) {
        if (att.storage !== 'DARKRED_DB_URL' && att.storedFileName) {
          const safeAttPath = resolveSafeFilePath(att.storedFileName);
          if (safeAttPath && fs.existsSync(safeAttPath)) {
            try { fs.unlinkSync(safeAttPath); } catch {}
          }
        }
        continue;
      }
      const nextAtt = { ...att };
      if (Object.prototype.hasOwnProperty.call(labelMap, attId)) {
        nextAtt.label = cleanFileLabel(labelMap[attId]);
      }
      keptAtts.push(nextAtt);
    }
    const nextPrimaryRemoved = Boolean(existingOverlay.primaryRemoved) || (removeIds.has('primary') && keptAtts.length > 0);
    const nextPrimaryLabel = Object.prototype.hasOwnProperty.call(labelMap, 'primary')
      ? cleanFileLabel(labelMap.primary)
      : cleanFileLabel(existingOverlay.primaryLabel);

    analytics.remoteMeta[modId] = {
      title: String(req.body?.title || existingOverlay.title || '').trim().slice(0, 120),
      version: cleanVersion(req.body?.version ?? existingOverlay.version),
      category: nextRemoteCategory,
      description: cleanDescription(req.body?.description ?? existingOverlay.description),
      owner: cleanOwner(req.body?.owner ?? existingOverlay.owner),
      videoUrl: videoCheck.url,
      photoFileName: nextPhoto,
      photoWidth: nextWidth,
      photoHeight: nextHeight,
      primaryLabel: nextPrimaryLabel,
      primaryRemoved: nextPrimaryRemoved,
      attachments: keptAtts,
    };
    saveAnalytics(analytics);
    if (oldPhoto && oldPhoto !== nextPhoto) unlinkCoverSafely(oldPhoto);
    broadcastCatalogUpdate('edit', modId);
    const cover = getCoverInfo(nextPhoto, nextWidth, nextHeight);
    return res.json({
      ok: true,
      id: modId,
      scope: 'remote',
      category: nextRemoteCategory,
      photoUrl: cover.url,
      photoWidth: cover.width,
      photoHeight: cover.height,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to update release.' });
  }
});

app.delete('/api/admin/mods/:id', requireAdmin, (req, res) => {
  try {
    const modId = String(req.params.id || '').trim();
    if (!modId) return res.status(400).json({ ok: false, error: 'Invalid mod id.' });

    const index = loadLocalIndex();
    const itemIdx = index.findIndex((f) => f.id === modId);
    const analytics = loadAnalytics();

    if (itemIdx !== -1) {
      const [removed] = index.splice(itemIdx, 1);
      saveLocalIndex(index);
      if (removed.storedFileName) {
        const safePath = resolveSafeFilePath(removed.storedFileName);
        if (safePath && fs.existsSync(safePath)) {
          try { fs.unlinkSync(safePath); } catch {}
        }
      }
      if (Array.isArray(removed.attachments)) {
        for (const att of removed.attachments) {
          if (att && att.storage !== 'DARKRED_DB_URL' && att.storedFileName) {
            const safeAttPath = resolveSafeFilePath(att.storedFileName);
            if (safeAttPath && fs.existsSync(safeAttPath)) {
              try { fs.unlinkSync(safeAttPath); } catch {}
            }
          }
        }
      }
      if (removed.photoFileName) unlinkCoverSafely(removed.photoFileName);
      delete analytics.loves[modId];
      delete analytics.downloads[modId];
      loveIndexes.delete(modId);
      downloadIndexes.delete(modId);
      knownVisibleModIds.delete(modId);
      saveAnalytics(analytics);
      broadcastCatalogUpdate('delete', modId);
      return res.json({ ok: true, deletedId: modId, scope: 'local' });
    }

    if (!analytics.hiddenRemoteIds.includes(modId)) {
      const oldOverlay = analytics.remoteMeta[modId];
      if (oldOverlay && oldOverlay.photoFileName) {
        unlinkCoverSafely(oldOverlay.photoFileName);
      }
      if (oldOverlay && Array.isArray(oldOverlay.attachments)) {
        for (const att of oldOverlay.attachments) {
          if (att && att.storage !== 'DARKRED_DB_URL' && att.storedFileName) {
            const safeAttPath = resolveSafeFilePath(att.storedFileName);
            if (safeAttPath && fs.existsSync(safeAttPath)) {
              try { fs.unlinkSync(safeAttPath); } catch {}
            }
          }
        }
      }
      analytics.hiddenRemoteIds.push(modId);
      delete analytics.loves[modId];
      delete analytics.downloads[modId];
      delete analytics.remoteMeta[modId];
      loveIndexes.delete(modId);
      downloadIndexes.delete(modId);
      knownVisibleModIds.delete(modId);
      saveAnalytics(analytics);
      broadcastCatalogUpdate('delete', modId);
    }
    return res.json({ ok: true, deletedId: modId, scope: 'remote_hidden' });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to delete mod.' });
  }
});

app.get('/api/status', requireAdmin, async (_req, res) => {
  const localCount = loadLocalIndex().length;
  const remote = await checkRemoteConnection();
  res.json({
    ok: true,
    siteName: SITE_NAME,
    hostedUrl: DARKRED_HOSTED_URL,
    hasDbUrl: Boolean(DARKRED_DB_URL),
    localCount,
    remote,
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
    const j = await r.json();
    if (!r.ok || !j.ok) {
      return res.status(r.status || 400).json({ ok: false, error: j.error || 'Connect failed' });
    }
    DARKRED_HOSTED_URL = safeHostedUrl;
    DARKRED_DB_URL = nextDbUrl;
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

async function finalizeUploadedRelease({
  req,
  tempPath,
  originalName,
  mimeType,
  sizeBytes,
  sha256,
  meta,
}) {
  const safeOriginal = path.basename(String(originalName || 'file.bin'));
  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) {
    const abortCtrl = new AbortController();
    const onClose = () => {
      if (req && req.aborted) abortCtrl.abort();
    };
    if (req) req.on('aborted', onClose);
    try {
      const safeHostedUrl = await validateExternalUrl(DARKRED_HOSTED_URL);
      const fileBlob = await fs.openAsBlob(tempPath, { type: mimeType || 'application/octet-stream' });
      const form = new FormData();
      form.append('files', fileBlob, safeOriginal);
      form.append('dbUrl', DARKRED_DB_URL);
      form.append('siteName', SITE_NAME);
      form.append('prefix', 'mediafire-render');

      const r = await fetch(safeHostedUrl + '/api/hosted/upload', {
        method: 'POST',
        headers: { 'X-DarkRed-DB-URL': DARKRED_DB_URL },
        body: form,
        signal: abortCtrl.signal,
      });
      const j = await r.json();
      if (r.ok && j.ok && Array.isArray(j.uploaded) && j.uploaded.length > 0) {
        const analytics = loadAnalytics();
        const remoteObj = j.uploaded[0];
        if (remoteObj && remoteObj.id) {
          analytics.remoteMeta[remoteObj.id] = meta;
          knownVisibleModIds.add(String(remoteObj.id));
        }
        saveAnalytics(analytics);
        unlinkTempFileSafely(tempPath);
        broadcastCatalogUpdate('upload', remoteObj?.id || '');
        return {
          mode: 'DARKRED_DB_URL',
          bucket: j.bucket,
          item: remoteObj,
        };
      }
    } catch {
      // Fall through cleanly to local disk storage when remote host rejects/fails
    } finally {
      if (req) req.off('aborted', onClose);
    }
  }

  const id = 'mf-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  const safeStored = `${Date.now()}-${crypto.randomBytes(2).toString('hex')}-${safeOriginal.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const targetPath = resolveSafeFilePath(safeStored);
  if (!targetPath) {
    throw new Error('Could not determine safe storage path.');
  }
  await moveFileToVault(tempPath, targetPath);
  const digest = sha256 || await sha256File(targetPath);
  const stat = await fs.promises.stat(targetPath);
  const finalSize = Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : stat.size;

  const item = {
    id,
    title: meta.title,
    originalName: safeOriginal,
    storedFileName: safeStored,
    category: meta.category,
    version: meta.version,
    description: meta.description,
    owner: meta.owner,
    videoUrl: meta.videoUrl,
    photoFileName: meta.photoFileName || '',
    photoWidth: sanitizeDimension(meta.photoWidth),
    photoHeight: sanitizeDimension(meta.photoHeight),
    primaryLabel: cleanFileLabel(meta.primaryLabel),
    primaryRemoved: false,
    attachments: [],
    sizeBytes: finalSize,
    sha256: digest,
    uploadedAt: new Date().toISOString(),
  };
  const index = loadLocalIndex();
  index.unshift(item);
  saveLocalIndex(index);
  knownVisibleModIds.add(id);
  broadcastCatalogUpdate('upload', id);
  return {
    mode: 'LOCAL_FALLBACK',
    bucket: null,
    item,
  };
}

async function finalizeAttachedFile({
  req,
  parentModId,
  tempPath,
  originalName,
  mimeType,
  sizeBytes,
  sha256,
  label,
}) {
  const safeOriginal = path.basename(String(originalName || 'file.bin'));
  const attId = 'att-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  const uploadedAt = new Date().toISOString();
  let attachment = null;
  let mode = 'LOCAL_FALLBACK';
  let bucket = null;
  let hiddenRemoteChildId = null;

  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) {
    const abortCtrl = new AbortController();
    const onClose = () => {
      if (req && req.aborted) abortCtrl.abort();
    };
    if (req) req.on('aborted', onClose);
    try {
      const safeHostedUrl = await validateExternalUrl(DARKRED_HOSTED_URL);
      const fileBlob = await fs.openAsBlob(tempPath, { type: mimeType || 'application/octet-stream' });
      const form = new FormData();
      form.append('files', fileBlob, safeOriginal);
      form.append('dbUrl', DARKRED_DB_URL);
      form.append('siteName', SITE_NAME);
      form.append('prefix', 'mediafire-render');

      const r = await fetch(safeHostedUrl + '/api/hosted/upload', {
        method: 'POST',
        headers: { 'X-DarkRed-DB-URL': DARKRED_DB_URL },
        body: form,
        signal: abortCtrl.signal,
      });
      const j = await r.json();
      if (r.ok && j.ok && Array.isArray(j.uploaded) && j.uploaded.length > 0 && j.uploaded[0]?.id) {
        const remoteObj = j.uploaded[0];
        hiddenRemoteChildId = String(remoteObj.id);
        attachment = {
          id: attId,
          originalName: safeOriginal,
          label: cleanFileLabel(label),
          sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : (Number(remoteObj.sizeBytes) || 0),
          storage: 'DARKRED_DB_URL',
          remoteId: hiddenRemoteChildId,
          sha256: sha256 || remoteObj.etagSha256 || '',
          uploadedAt,
        };
        mode = 'DARKRED_DB_URL';
        bucket = j.bucket || null;
        unlinkTempFileSafely(tempPath);
      }
    } catch {
      // Fall through cleanly to local disk storage when remote host rejects/fails
    } finally {
      if (req) req.off('aborted', onClose);
    }
  }

  if (!attachment) {
    const safeStored = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}-${safeOriginal.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const targetPath = resolveSafeFilePath(safeStored);
    if (!targetPath) {
      throw new Error('Could not determine safe storage path.');
    }
    await moveFileToVault(tempPath, targetPath);
    const digest = sha256 || await sha256File(targetPath);
    const stat = await fs.promises.stat(targetPath);
    const finalSize = Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : stat.size;
    attachment = {
      id: attId,
      originalName: safeOriginal,
      label: cleanFileLabel(label),
      sizeBytes: finalSize,
      storage: 'LOCAL_FALLBACK',
      storedFileName: safeStored,
      sha256: digest,
      uploadedAt,
    };
  }

  const index = loadLocalIndex();
  const localIdx = index.findIndex((f) => f.id === parentModId);
  const analytics = loadAnalytics();
  if (hiddenRemoteChildId && !analytics.hiddenRemoteIds.includes(hiddenRemoteChildId)) {
    analytics.hiddenRemoteIds.push(hiddenRemoteChildId);
  }

  if (localIdx !== -1) {
    const parent = index[localIdx];
    if (!Array.isArray(parent.attachments)) parent.attachments = [];
    parent.attachments.push(attachment);
    saveLocalIndex(index);
    saveAnalytics(analytics);
  } else {
    const hidden = new Set(analytics.hiddenRemoteIds);
    let remoteParentExists = !hidden.has(parentModId) && knownVisibleModIds.has(parentModId);
    if (!remoteParentExists && !hidden.has(parentModId)) {
      const remoteRaw = await fetchRemoteObjects();
      remoteParentExists = remoteRaw.some((o) => o && String(o.id) === parentModId);
    }
    if (!remoteParentExists) {
      if (hiddenRemoteChildId) saveAnalytics(analytics);
      if (attachment.storedFileName) {
        const orphanPath = resolveSafeFilePath(attachment.storedFileName);
        if (orphanPath) unlinkTempFileSafely(orphanPath);
      }
      throw new Error('Parent release no longer exists.');
    }
    const existingOverlay = analytics.remoteMeta[parentModId] || {};
    const existingAtts = Array.isArray(existingOverlay.attachments) ? existingOverlay.attachments : [];
    analytics.remoteMeta[parentModId] = {
      ...existingOverlay,
      attachments: [...existingAtts, attachment],
    };
    saveAnalytics(analytics);
  }

  broadcastCatalogUpdate('edit', parentModId);
  return {
    mode,
    bucket,
    parentModId,
    attachment: {
      id: attachment.id,
      originalName: attachment.originalName,
      label: attachment.label,
      sizeBytes: attachment.sizeBytes,
      storage: attachment.storage,
      downloadUrl: '/download/' + encodeURIComponent(parentModId) + '/' + encodeURIComponent(attachment.id),
      uploadedAt: attachment.uploadedAt,
    },
  };
}

// Unlimited-GB chunked upload flow (8 MB chunks bypass reverse-proxy single-request limits)
app.post('/api/upload/init', requireAdmin, async (req, res) => {
  try {
    const rawName = path.basename(String(req.body?.fileName || '').trim() || 'file.bin');
    const sizeBytes = Number(req.body?.sizeBytes);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      return res.status(400).json({ ok: false, error: 'Invalid file size.' });
    }
    const parentModId = String(req.body?.parentModId || '').trim();
    const fileLabel = cleanFileLabel(req.body?.fileLabel);

    let videoUrl = '';
    if (parentModId) {
      const localMatch = loadLocalIndex().some((f) => f.id === parentModId);
      const analytics = loadAnalytics();
      const hidden = new Set(analytics.hiddenRemoteIds);
      let parentExists = localMatch || (!hidden.has(parentModId) && knownVisibleModIds.has(parentModId));
      if (!parentExists && !hidden.has(parentModId)) {
        const remoteRaw = await fetchRemoteObjects();
        parentExists = remoteRaw.some((o) => o && String(o.id) === parentModId);
      }
      if (!parentExists) {
        return res.status(404).json({ ok: false, error: 'Parent release not found.' });
      }
    } else {
      const videoCheck = cleanYouTubeUrl(String(req.body?.videoUrl || ''));
      if (!videoCheck.valid) {
        return res.status(400).json({
          ok: false,
          error: `Invalid YouTube link for "${rawName}". Use youtube.com or youtu.be.`,
        });
      }
      videoUrl = videoCheck.url;
    }

    const uploadId = `up-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    const tempPath = resolveSafeTempPath(`${uploadId}.part`);
    if (!tempPath) {
      return res.status(500).json({ ok: false, error: 'Could not initialize upload.' });
    }
    fs.writeFileSync(tempPath, Buffer.alloc(0));

    activeChunkUploads.set(uploadId, {
      id: uploadId,
      ownerEmail: req.adminSession.email,
      parentModId,
      fileLabel,
      tempPath,
      originalName: rawName,
      mimeType: String(req.body?.mimeType || 'application/octet-stream').slice(0, 120),
      expectedSize: sizeBytes,
      receivedBytes: 0,
      busy: false,
      canceled: false,
      hash: crypto.createHash('sha256'),
      meta: {
        title: cleanDisplayTitle(req.body?.title, rawName),
        category: detectCategory(rawName, req.body?.category),
        version: cleanVersion(req.body?.version),
        description: cleanDescription(req.body?.description),
        owner: cleanOwner(req.body?.owner),
        videoUrl,
        primaryLabel: fileLabel,
        photoFileName: '',
        photoWidth: 0,
        photoHeight: 0,
      },
      lastActiveAt: Date.now(),
    });

    return res.status(201).json({
      ok: true,
      uploadId,
      chunkSize: CHUNK_SIZE_BYTES,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to initialize upload.' });
  }
});

app.post(
  '/api/upload/chunk/:uploadId',
  requireAdmin,
  express.raw({ type: 'application/octet-stream', limit: '24mb' }),
  async (req, res) => {
    const uploadId = String(req.params.uploadId || '').trim();
    if (!/^up-\d+-[a-f0-9]{16}$/.test(uploadId)) {
      return res.status(400).json({ ok: false, error: 'Invalid upload id.' });
    }
    const session = activeChunkUploads.get(uploadId);
    if (!session || session.ownerEmail !== req.adminSession.email) {
      return res.status(404).json({ ok: false, error: 'Upload session not found or expired.' });
    }
    if (session.busy) {
      return res.status(409).json({
        ok: false,
        error: 'Previous chunk is still being written. Please retry.',
        receivedBytes: session.receivedBytes,
      });
    }
    const rawOffset = req.headers['x-chunk-offset'];
    const offsetStr = rawOffset === undefined ? '' : String(rawOffset).trim();
    const offset = offsetStr === '' ? NaN : Number(offsetStr);
    if (!Number.isSafeInteger(offset) || offset !== session.receivedBytes) {
      return res.status(409).json({
        ok: false,
        error: 'Chunk offset mismatch. Please retry.',
        receivedBytes: session.receivedBytes,
      });
    }
    const chunk = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (session.receivedBytes + chunk.length > session.expectedSize) {
      return res.status(400).json({ ok: false, error: 'Received more bytes than declared file size.' });
    }

    session.busy = true;
    try {
      await fs.promises.appendFile(session.tempPath, chunk);
      if (session.canceled || !activeChunkUploads.has(uploadId)) {
        unlinkTempFileSafely(session.tempPath);
        return res.status(409).json({ ok: false, error: 'Upload was canceled.' });
      }
      session.hash.update(chunk);
      session.receivedBytes += chunk.length;
      session.lastActiveAt = Date.now();
      return res.json({ ok: true, receivedBytes: session.receivedBytes });
    } catch {
      return res.status(500).json({ ok: false, error: 'Failed to write uploaded chunk.' });
    } finally {
      session.busy = false;
    }
  }
);

app.post(
  '/api/upload/complete/:uploadId',
  requireAdmin,
  coverUpload.single('photo'),
  async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    const uploadId = String(req.params.uploadId || '').trim();
    if (!/^up-\d+-[a-f0-9]{16}$/.test(uploadId)) {
      return res.status(400).json({ ok: false, error: 'Invalid upload id.' });
    }
    const session = activeChunkUploads.get(uploadId);
    if (!session || session.ownerEmail !== req.adminSession.email) {
      return res.status(404).json({ ok: false, error: 'Upload session not found or expired.' });
    }
    if (session.busy) {
      return res.status(409).json({ ok: false, error: 'Final chunk is still being written. Please retry.' });
    }
    if (session.receivedBytes !== session.expectedSize) {
      return res.status(400).json({
        ok: false,
        error: `Upload incomplete (${session.receivedBytes} / ${session.expectedSize} bytes received).`,
      });
    }

    let savedCover = null;
    if (req.file && !session.parentModId) {
      savedCover = saveCoverBuffer(req.file.buffer);
      if (!savedCover.ok) {
        return res.status(400).json({ ok: false, error: savedCover.error });
      }
      session.meta.photoFileName = savedCover.fileName;
      session.meta.photoWidth = savedCover.width;
      session.meta.photoHeight = savedCover.height;
    }

    activeChunkUploads.delete(uploadId);
    try {
      const digest = session.hash.digest('hex');
      if (session.parentModId) {
        const attached = await finalizeAttachedFile({
          req,
          parentModId: session.parentModId,
          tempPath: session.tempPath,
          originalName: session.originalName,
          mimeType: session.mimeType,
          sizeBytes: session.receivedBytes,
          sha256: digest,
          label: session.fileLabel,
        });
        return res.status(201).json({
          ok: true,
          mode: attached.mode,
          bucket: attached.bucket,
          parentModId: attached.parentModId,
          attachment: attached.attachment,
        });
      }
      const result = await finalizeUploadedRelease({
        req,
        tempPath: session.tempPath,
        originalName: session.originalName,
        mimeType: session.mimeType,
        sizeBytes: session.receivedBytes,
        sha256: digest,
        meta: session.meta,
      });
      return res.status(201).json({
        ok: true,
        mode: result.mode,
        bucket: result.bucket,
        uploaded: [result.item],
      });
    } catch {
      unlinkTempFileSafely(session.tempPath);
      if (savedCover && savedCover.fileName) unlinkCoverSafely(savedCover.fileName);
      return res.status(500).json({ ok: false, error: 'Failed to finalize uploaded release.' });
    }
  }
);

app.delete('/api/upload/cancel/:uploadId', requireAdmin, (req, res) => {
  const uploadId = String(req.params.uploadId || '').trim();
  if (!/^up-\d+-[a-f0-9]{16}$/.test(uploadId)) {
    return res.status(400).json({ ok: false, error: 'Invalid upload id.' });
  }
  const session = activeChunkUploads.get(uploadId);
  if (session && session.ownerEmail === req.adminSession.email) {
    session.canceled = true;
    cleanupChunkUpload(uploadId);
  }
  return res.json({ ok: true });
});

// Direct unlimited-GB streaming upload endpoint (kept for API clients and non-chunked uploads)
app.post(
  '/api/upload',
  requireAdmin,
  (req, res, next) => {
    req.setTimeout(0);
    res.setTimeout(0);
    next();
  },
  releaseUpload.fields([
    { name: 'files', maxCount: 100 },
    { name: 'photos', maxCount: 100 },
  ]),
  async (req, res) => {
    const files = (req.files && Array.isArray(req.files.files)) ? req.files.files : [];
    const photoFiles = (req.files && Array.isArray(req.files.photos)) ? req.files.photos : [];
    const allTempPaths = new Set([...files, ...photoFiles].map((f) => f.path).filter(Boolean));
    const cleanupAllTemps = () => {
      for (const p of allTempPaths) unlinkTempFileSafely(p);
      allTempPaths.clear();
    };

    if (files.length === 0) {
      cleanupAllTemps();
      return res.status(400).json({ ok: false, error: 'Select at least one .mod, .xapk, .apk, .zip, or .lua file.' });
    }

    let itemsMeta = [];
    if (typeof req.body?.itemsMeta === 'string' && req.body.itemsMeta.trim()) {
      try {
        const parsed = JSON.parse(req.body.itemsMeta);
        if (Array.isArray(parsed)) itemsMeta = parsed;
      } catch {
        itemsMeta = [];
      }
    }

    const fallbackTitle = String(req.body?.title || '').trim();
    const fallbackVersion = cleanVersion(req.body?.version);
    const fallbackCategory = String(req.body?.category || '').trim().toLowerCase();
    const fallbackDescription = cleanDescription(req.body?.description);
    const fallbackOwner = cleanOwner(req.body?.owner);
    const fallbackVideo = String(req.body?.videoUrl || '').trim();

    for (let idx = 0; idx < files.length; idx += 1) {
      const raw = itemsMeta[idx] && typeof itemsMeta[idx] === 'object' ? itemsMeta[idx] : {};
      const candidate = typeof raw.videoUrl === 'string' ? raw.videoUrl : fallbackVideo;
      const check = cleanYouTubeUrl(candidate);
      if (!check.valid) {
        cleanupAllTemps();
        return res.status(400).json({
          ok: false,
          error: `Invalid YouTube link for "${files[idx].originalname}". Use youtube.com or youtu.be.`,
        });
      }
    }

    const savedCoverNames = [];
    const photoMetaByIdx = new Map();
    for (let idx = 0; idx < files.length; idx += 1) {
      const raw = itemsMeta[idx] && typeof itemsMeta[idx] === 'object' ? itemsMeta[idx] : {};
      const pIdx = Number.isInteger(raw.photoIndex) ? raw.photoIndex : -1;
      if (pIdx >= 0 && pIdx < photoFiles.length) {
        const pf = photoFiles[pIdx];
        if (pf.size > MAX_COVER_BYTES) {
          savedCoverNames.forEach(unlinkCoverSafely);
          cleanupAllTemps();
          return res.status(400).json({ ok: false, error: 'Cover photo must be 8 MB or smaller.' });
        }
        const photoBuf = await fs.promises.readFile(pf.path);
        const saved = saveCoverBuffer(photoBuf);
        if (!saved.ok) {
          savedCoverNames.forEach(unlinkCoverSafely);
          cleanupAllTemps();
          return res.status(400).json({ ok: false, error: saved.error });
        }
        savedCoverNames.push(saved.fileName);
        photoMetaByIdx.set(idx, { fileName: saved.fileName, width: saved.width, height: saved.height });
      }
    }
    for (const pf of photoFiles) {
      unlinkTempFileSafely(pf.path);
      allTempPaths.delete(pf.path);
    }

    const getFileMeta = (idx, originalName) => {
      const raw = itemsMeta[idx] && typeof itemsMeta[idx] === 'object' ? itemsMeta[idx] : {};
      const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
      const rawVersion = typeof raw.version === 'string' ? raw.version : fallbackVersion;
      const rawCat = typeof raw.category === 'string' ? raw.category : fallbackCategory;
      const rawDesc = typeof raw.description === 'string' ? raw.description : fallbackDescription;
      const rawOwner = typeof raw.owner === 'string' ? raw.owner : fallbackOwner;
      const rawVideo = typeof raw.videoUrl === 'string' ? raw.videoUrl : fallbackVideo;
      const videoCheck = cleanYouTubeUrl(rawVideo);
      const pm = photoMetaByIdx.get(idx) || { fileName: '', width: 0, height: 0 };
      return {
        title: cleanDisplayTitle(rawTitle || (files.length === 1 ? fallbackTitle : ''), originalName),
        category: detectCategory(originalName, rawCat),
        version: cleanVersion(rawVersion),
        description: cleanDescription(rawDesc),
        owner: cleanOwner(rawOwner),
        videoUrl: videoCheck.valid ? videoCheck.url : '',
        photoFileName: pm.fileName,
        photoWidth: pm.width,
        photoHeight: pm.height,
      };
    };

    try {
      const uploadedItems = [];
      let lastMode = 'LOCAL_FALLBACK';
      let lastBucket = null;
      for (let idx = 0; idx < files.length; idx += 1) {
        const f = files[idx];
        const meta = getFileMeta(idx, f.originalname);
        allTempPaths.delete(f.path);
        const result = await finalizeUploadedRelease({
          req,
          tempPath: f.path,
          originalName: f.originalname,
          mimeType: f.mimetype,
          sizeBytes: Number(f.size) || 0,
          sha256: '',
          meta,
        });
        lastMode = result.mode;
        lastBucket = result.bucket;
        uploadedItems.push(result.item);
      }
      return res.status(201).json({
        ok: true,
        mode: lastMode,
        bucket: lastBucket,
        uploaded: uploadedItems,
      });
    } catch {
      cleanupAllTemps();
      return res.status(500).json({ ok: false, error: 'Failed to store uploaded file.' });
    }
  }
);

app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ ok: false, error: 'Cover photo exceeds the 8 MB limit.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'Chunk payload too large.' });
  }
  return res.status(500).json({ ok: false, error: 'Internal server error.' });
});

function handleShutdown() {
  flushAnalyticsSync();
  for (const res of publicSseClients) {
    try { res.end(); } catch {}
  }
  for (const res of adminSseClients) {
    try { res.end(); } catch {}
  }
  publicSseClients.clear();
  adminSseClients.clear();
  process.exit(0);
}

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`${SITE_NAME} running on http://0.0.0.0:${PORT}`);
});
server.timeout = 0;
server.requestTimeout = 0;
server.headersTimeout = 120000;
