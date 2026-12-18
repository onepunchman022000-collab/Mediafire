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
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 10;

let DARKRED_HOSTED_URL = (process.env.DARKRED_HOSTED_URL || '').trim().replace(/\/+$/, '');
let DARKRED_DB_URL = (process.env.DARKRED_DB_URL || '').trim();

const DATA_DIR = path.resolve(__dirname, 'data');
const FILES_DIR = path.join(DATA_DIR, 'files');
const INDEX_FILE = path.join(DATA_DIR, 'mediafire_files.json');
const ANALYTICS_FILE = path.join(DATA_DIR, 'store_analytics.json');
const ADMIN_AUTH_FILE = path.join(DATA_DIR, 'admin_auth.json');

fs.mkdirSync(FILES_DIR, { recursive: true });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 250 * 1024 * 1024 },
});

const sessions = new Map();
const loginAttempts = new Map();

const ALLOWED_CATEGORIES = new Set(['apk', 'zip', 'mod']);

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

function loadAnalytics() {
  const raw = loadJson(ANALYTICS_FILE, {});
  return {
    visits: Array.isArray(raw.visits) ? raw.visits : [],
    loves: raw.loves && typeof raw.loves === 'object' ? raw.loves : {},
    downloads: raw.downloads && typeof raw.downloads === 'object' ? raw.downloads : {},
    remoteMeta: raw.remoteMeta && typeof raw.remoteMeta === 'object' ? raw.remoteMeta : {},
    hiddenRemoteIds: Array.isArray(raw.hiddenRemoteIds) ? raw.hiddenRemoteIds : [],
  };
}

function saveAnalytics(analytics) {
  atomicWriteJson(ANALYTICS_FILE, analytics);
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
  if (ext === '.apk' || ext === '.xapk' || ext === '.apks') return 'apk';
  if (ext === '.zip' || ext === '.rar' || ext === '.7z' || ext === '.tar' || ext === '.gz') return 'zip';
  return 'mod';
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

function resolveSafeFilePath(storedFileName) {
  if (!storedFileName || typeof storedFileName !== 'string') return null;
  if (path.basename(storedFileName) !== storedFileName) return null;
  const resolved = path.resolve(FILES_DIR, storedFileName);
  if (!resolved.startsWith(FILES_DIR + path.sep)) return null;
  return resolved;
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
    'Max-Age=31536000',
  ];
  if (isHttpsRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.append('Set-Cookie', attrs.join('; '));
}

function getOrCreateDeviceKey(req, res) {
  const cookies = parseCookies(req);
  let rawId = cookies[DEVICE_COOKIE] || '';
  if (!rawId || !/^[a-zA-Z0-9_-]{16,128}$/.test(rawId)) {
    const headerId = String(req.headers['x-device-id'] || '').trim();
    if (/^[a-zA-Z0-9_-]{16,128}$/.test(headerId)) {
      rawId = headerId;
    } else {
      rawId = crypto.randomBytes(24).toString('base64url');
    }
    setDeviceCookie(req, res, rawId);
  }
  return crypto.createHmac('sha256', SESSION_SECRET).update(rawId).digest('hex').slice(0, 32);
}

function checkExistingDeviceKey(req) {
  const cookies = parseCookies(req);
  const rawId = cookies[DEVICE_COOKIE] || String(req.headers['x-device-id'] || '').trim();
  if (!rawId || !/^[a-zA-Z0-9_-]{16,128}$/.test(rawId)) return null;
  return crypto.createHmac('sha256', SESSION_SECRET).update(rawId).digest('hex').slice(0, 32);
}

function createSession(email) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  sessions.set(token, {
    email,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  });
  return token;
}

function getBearerToken(req) {
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return '';
  return auth.slice(7).trim();
}

function getValidSession(req) {
  const token = getBearerToken(req);
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    sessions.delete(token);
    return null;
  }
  return { token, ...session };
}

function requireAdmin(req, res, next) {
  const session = getValidSession(req);
  if (!session) {
    return res.status(401).json({ ok: false, error: 'Admin sign-in required.' });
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

async function getMergedMods(deviceKey, includeAdminFields = false) {
  const analytics = loadAnalytics();
  const hidden = new Set(analytics.hiddenRemoteIds);
  const remoteRaw = await fetchRemoteObjects();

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
      const baseRecord = {
        id: String(o.id),
        title: cleanDisplayTitle(overlay.title, o.originalName),
        originalName: String(o.originalName || o.id),
        category: detectCategory(o.originalName, overlay.category),
        version: cleanVersion(overlay.version),
        description: cleanDescription(overlay.description),
        sizeBytes: Number(o.sizeBytes) || 0,
        uploadedAt: o.uploadedAt || new Date().toISOString(),
        storage: 'DARKRED_DB_URL',
        loveCount: loveList.length,
        downloadCount: Math.max(dlList.length, Number(o.downloadCount) || 0),
        lovedByDevice: deviceKey ? loveList.includes(deviceKey) : false,
        downloadedByDevice: deviceKey ? dlList.includes(deviceKey) : false,
        shareUrl: '/share/' + encodeURIComponent(o.id),
        downloadUrl: '/download/' + encodeURIComponent(o.id),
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
    const baseRecord = {
      id: String(f.id),
      title: cleanDisplayTitle(f.title, f.originalName),
      originalName: String(f.originalName || f.id),
      category: detectCategory(f.originalName, f.category),
      version: cleanVersion(f.version),
      description: cleanDescription(f.description),
      sizeBytes: Number(f.sizeBytes) || 0,
      uploadedAt: f.uploadedAt || new Date().toISOString(),
      storage: 'LOCAL_FALLBACK',
      loveCount: loveList.length,
      downloadCount: dlList.length,
      lovedByDevice: deviceKey ? loveList.includes(deviceKey) : false,
      downloadedByDevice: deviceKey ? dlList.includes(deviceKey) : false,
      shareUrl: '/share/' + encodeURIComponent(f.id),
      downloadUrl: '/download/' + encodeURIComponent(f.id),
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
    const deviceKey = getOrCreateDeviceKey(req, res);
    const { merged } = await getMergedMods(deviceKey, false);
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

app.post('/api/store/visit', (req, res) => {
  try {
    const deviceKey = getOrCreateDeviceKey(req, res);
    const analytics = loadAnalytics();
    let counted = false;
    if (!analytics.visits.includes(deviceKey)) {
      analytics.visits.push(deviceKey);
      saveAnalytics(analytics);
      counted = true;
    }
    return res.json({ ok: true, counted });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to record visit.' });
  }
});

app.post('/api/mods/:id/love', async (req, res) => {
  try {
    const modId = String(req.params.id || '').trim();
    if (!modId) return res.status(400).json({ ok: false, error: 'Invalid mod id.' });

    const deviceKey = getOrCreateDeviceKey(req, res);
    const { merged, analytics } = await getMergedMods(deviceKey, false);
    const target = merged.find((m) => m.id === modId);
    if (!target) {
      return res.status(404).json({ ok: false, error: 'Mod not found.' });
    }

    if (!Array.isArray(analytics.loves[modId])) {
      analytics.loves[modId] = [];
    }
    let alreadyLoved = true;
    if (!analytics.loves[modId].includes(deviceKey)) {
      analytics.loves[modId].push(deviceKey);
      saveAnalytics(analytics);
      alreadyLoved = false;
    }
    return res.json({
      ok: true,
      id: modId,
      loveCount: analytics.loves[modId].length,
      lovedByDevice: true,
      alreadyLoved,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to record love.' });
  }
});

app.post('/api/mods/:id/download-track', async (req, res) => {
  try {
    const modId = String(req.params.id || '').trim();
    if (!modId) return res.status(400).json({ ok: false, error: 'Invalid mod id.' });

    const deviceKey = getOrCreateDeviceKey(req, res);
    const { merged, analytics } = await getMergedMods(deviceKey, false);
    const target = merged.find((m) => m.id === modId);
    if (!target) {
      return res.status(404).json({ ok: false, error: 'Mod not found.' });
    }
    if (!Array.isArray(analytics.downloads[modId])) {
      analytics.downloads[modId] = [];
    }
    let alreadyDownloaded = true;
    if (!analytics.downloads[modId].includes(deviceKey)) {
      analytics.downloads[modId].push(deviceKey);
      saveAnalytics(analytics);
      alreadyDownloaded = false;
    }
    return res.json({
      ok: true,
      id: modId,
      downloadCount: analytics.downloads[modId].length,
      downloadedByDevice: true,
      alreadyDownloaded,
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to track download.' });
  }
});

app.get('/download/:id', async (req, res) => {
  try {
    const modId = String(req.params.id || '').trim();
    const deviceKey = getOrCreateDeviceKey(req, res);
    const analytics = loadAnalytics();

    const localItem = loadLocalIndex().find((f) => f.id === modId);
    if (localItem) {
      const fullPath = resolveSafeFilePath(localItem.storedFileName);
      if (!fullPath || !fs.existsSync(fullPath)) {
        return res.status(404).send('File missing on disk.');
      }
      if (!Array.isArray(analytics.downloads[modId])) {
        analytics.downloads[modId] = [];
      }
      if (!analytics.downloads[modId].includes(deviceKey)) {
        analytics.downloads[modId].push(deviceKey);
        saveAnalytics(analytics);
      }
      return res.download(fullPath, localItem.originalName);
    }

    const remoteRaw = await fetchRemoteObjects();
    const remoteItem = remoteRaw.find((o) => o && o.id === modId);
    if (remoteItem) {
      const remoteDownloadPath = remoteItem.presignedUrl || remoteItem.publicUrl || '';
      const rawUrl = remoteDownloadPath.startsWith('http')
        ? remoteDownloadPath
        : remoteItem._safeBase + remoteDownloadPath;
      if (!isSafeHref(rawUrl)) {
        return res.status(400).send('Invalid remote download link.');
      }
      if (!Array.isArray(analytics.downloads[modId])) {
        analytics.downloads[modId] = [];
      }
      if (!analytics.downloads[modId].includes(deviceKey)) {
        analytics.downloads[modId].push(deviceKey);
        saveAnalytics(analytics);
      }
      return res.redirect(302, rawUrl);
    }

    return res.status(404).send('File not found.');
  } catch {
    return res.status(500).send('Download error.');
  }
});

app.get('/share/:id', async (req, res) => {
  try {
    const modId = String(req.params.id || '').trim();
    const deviceKey = checkExistingDeviceKey(req) || getOrCreateDeviceKey(req, res);
    const { merged } = await getMergedMods(deviceKey, false);
    const mod = merged.find((m) => m.id === modId);
    if (!mod) {
      return res.status(404).send('Shared file not found.');
    }

    const catLabel = mod.category === 'apk' ? 'APK' : mod.category === 'zip' ? 'ZIP' : 'MOD';
    const lovedClass = mod.lovedByDevice ? 'btn btn-love is-loved' : 'btn btn-love';
    const loveLabel = mod.lovedByDevice ? 'Loved' : 'Love';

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
    <article class="share-card">
      <div class="share-icon share-icon-${escapeHtml(mod.category)}">${escapeHtml(catLabel)}</div>
      <h1 class="share-title">${escapeHtml(mod.title)}</h1>
      <p class="share-filename mono">${escapeHtml(mod.originalName)}</p>
      ${mod.description ? `<p class="share-desc">${escapeHtml(mod.description)}</p>` : ''}
      <div class="share-meta mono tabular">
        <span>${escapeHtml(catLabel)}</span>
        <span aria-hidden="true">·</span>
        <span>v${escapeHtml(mod.version)}</span>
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
      <div class="share-actions">
        <button id="share-love-btn" class="${lovedClass}" type="button" data-mod-id="${escapeHtml(mod.id)}" data-loved="${mod.lovedByDevice ? 'true' : 'false'}">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="${mod.lovedByDevice ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>
          <span id="share-love-label">${loveLabel}</span>
        </button>
        <a id="share-dl-btn" class="btn btn-primary" href="${escapeHtml(mod.downloadUrl)}" data-mod-id="${escapeHtml(mod.id)}" download>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          <span>Download (${escapeHtml(formatBytes(mod.sizeBytes))})</span>
        </a>
      </div>
      <p id="share-feedback" class="share-feedback" role="status" aria-live="polite"></p>
      <p class="share-note">Each device counts once for Love and once for Download. Repeat downloads remain available anytime.</p>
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
  return res.json({ ok: true, token, email: claimed.email, mode: 'claimed' });
});

app.post('/api/admin/logout', (req, res) => {
  const token = getBearerToken(req);
  if (token) sessions.delete(token);
  res.json({ ok: true });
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

app.get('/api/admin/mods', requireAdmin, async (_req, res) => {
  try {
    const { merged, analytics } = await getMergedMods(null, true);
    return res.json({ ok: true, mods: merged, summary: buildSummary(merged, analytics) });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to load admin mods.' });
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
      const safePath = resolveSafeFilePath(removed.storedFileName);
      if (safePath && fs.existsSync(safePath)) {
        try {
          fs.unlinkSync(safePath);
        } catch {
          // Ignore file unlink failure if already removed
        }
      }
      delete analytics.loves[modId];
      delete analytics.downloads[modId];
      saveAnalytics(analytics);
      return res.json({ ok: true, deletedId: modId, scope: 'local' });
    }

    if (!analytics.hiddenRemoteIds.includes(modId)) {
      analytics.hiddenRemoteIds.push(modId);
      delete analytics.loves[modId];
      delete analytics.downloads[modId];
      delete analytics.remoteMeta[modId];
      saveAnalytics(analytics);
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

app.post('/api/upload', requireAdmin, upload.array('files', 20), async (req, res) => {
  const files = req.files || [];
  if (files.length === 0) {
    return res.status(400).json({ ok: false, error: 'Select at least one .apk, .zip, or mod file.' });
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

  const getFileMeta = (idx, originalName) => {
    const raw = itemsMeta[idx] && typeof itemsMeta[idx] === 'object' ? itemsMeta[idx] : {};
    const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
    const rawVersion = typeof raw.version === 'string' ? raw.version : fallbackVersion;
    const rawCat = typeof raw.category === 'string' ? raw.category : fallbackCategory;
    const rawDesc = typeof raw.description === 'string' ? raw.description : fallbackDescription;
    return {
      title: cleanDisplayTitle(rawTitle || (files.length === 1 ? fallbackTitle : ''), originalName),
      category: detectCategory(originalName, rawCat),
      version: cleanVersion(rawVersion),
      description: cleanDescription(rawDesc),
    };
  };

  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) {
    try {
      const safeHostedUrl = await validateExternalUrl(DARKRED_HOSTED_URL);
      const form = new FormData();
      for (const f of files) {
        form.append('files', new Blob([f.buffer], { type: f.mimetype || 'application/octet-stream' }), f.originalname);
      }
      form.append('dbUrl', DARKRED_DB_URL);
      form.append('siteName', SITE_NAME);
      form.append('prefix', 'mediafire-render');

      const r = await fetch(safeHostedUrl + '/api/hosted/upload', {
        method: 'POST',
        headers: { 'X-DarkRed-DB-URL': DARKRED_DB_URL },
        body: form,
        signal: AbortSignal.timeout(120000),
      });
      const j = await r.json();
      if (r.ok && j.ok && Array.isArray(j.uploaded)) {
        const analytics = loadAnalytics();
        j.uploaded.forEach((u, idx) => {
          if (u && u.id) {
            const meta = getFileMeta(idx, u.originalName || files[idx]?.originalname || u.id);
            analytics.remoteMeta[u.id] = meta;
          }
        });
        saveAnalytics(analytics);
        return res.status(201).json({
          ok: true,
          mode: 'DARKRED_DB_URL',
          bucket: j.bucket,
          uploaded: j.uploaded,
        });
      }
    } catch {
      // Fall through to local storage fallback when remote upload fails
    }
  }

  const index = loadLocalIndex();
  const saved = [];
  for (let idx = 0; idx < files.length; idx += 1) {
    const f = files[idx];
    const id = 'mf-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    const safeOriginal = path.basename(String(f.originalname || 'file.bin'));
    const safeStored = `${Date.now()}-${crypto.randomBytes(2).toString('hex')}-${safeOriginal.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const targetPath = resolveSafeFilePath(safeStored);
    if (!targetPath) continue;
    fs.writeFileSync(targetPath, f.buffer);

    const meta = getFileMeta(idx, safeOriginal);
    const item = {
      id,
      title: meta.title,
      originalName: safeOriginal,
      storedFileName: safeStored,
      category: meta.category,
      version: meta.version,
      description: meta.description,
      sizeBytes: f.size,
      sha256: sha256Hex(f.buffer),
      uploadedAt: new Date().toISOString(),
    };
    index.unshift(item);
    saved.push(item);
  }
  saveLocalIndex(index);
  return res.status(201).json({ ok: true, mode: 'LOCAL_FALLBACK', uploaded: saved });
});

app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ ok: false, error: 'File exceeds the 250 MB upload limit.' });
  }
  return res.status(500).json({ ok: false, error: 'Internal server error.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`${SITE_NAME} running on http://0.0.0.0:${PORT}`);
});
