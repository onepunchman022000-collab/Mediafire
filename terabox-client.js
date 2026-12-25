import path from 'path';

export const TERABOX_DEFAULT_FOLDER = '/DarkRedVault';
const TERABOX_TIMEOUT_MS = 20000;

export const ALLOWED_TERABOX_HOSTS = new Set([
  'terabox.com',
  'www.terabox.com',
  '1024terabox.com',
  'www.1024terabox.com',
  'teraboxapp.com',
  'www.teraboxapp.com',
  'terabox.app',
  'www.terabox.app',
  'freeterabox.com',
  'www.freeterabox.com',
  'teraboxlink.com',
  'www.teraboxlink.com',
  'terasharelink.com',
  'www.terasharelink.com',
  'nephobox.com',
  'www.nephobox.com',
  '4funbox.com',
  'www.4funbox.com',
  'momerybox.com',
  'www.momerybox.com',
  'tibibox.com',
  'www.tibibox.com',
  'mirrobox.com',
  'www.mirrobox.com',
  '1024tera.com',
  'www.1024tera.com',
]);

const TERABOX_OPEN_API_HOST = 'www.terabox.com';
const TERABOX_WEB_API_HOST = 'www.1024terabox.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function isSafeTeraBoxUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return false;
    return ALLOWED_TERABOX_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function sanitizeTeraBoxFolderPath(rawPath) {
  const raw = String(rawPath || TERABOX_DEFAULT_FOLDER).trim().replace(/\\/g, '/');
  if (!raw || raw === '/') return '/';
  const segments = raw
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[:*?"<>|\u0000-\u001f]/g, ' ').trim())
    .filter(Boolean);
  if (segments.length === 0) return '/';
  return '/' + segments.join('/').slice(0, 180);
}

export function isValidTeraBoxShareKey(raw) {
  return /^[a-zA-Z0-9_-]{6,64}$/.test(String(raw || '').trim());
}

export function sanitizeTeraBoxNdusCookie(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  // Accept either raw ndus value or full "ndus=..." cookie snippet
  const m = s.match(/(?:^|;\s*)ndus=([^;\s]+)/i);
  if (!m && /[\r\n\u0000-\u001f]/.test(s)) return '';
  const val = (m ? m[1] : s).replace(/[;\r\n]/g, '').trim();
  return val.slice(0, 512);
}

export function parseTeraBoxShareUrl(rawUrl) {
  let s = String(rawUrl || '').trim();
  if (!s) return null;
  if (/^http:\/\//i.test(s)) {
    try {
      const tmp = new URL(s);
      if (ALLOWED_TERABOX_HOSTS.has(tmp.hostname.toLowerCase())) {
        tmp.protocol = 'https:';
        s = tmp.toString();
      }
    } catch {
      return null;
    }
  }
  if (!isSafeTeraBoxUrl(s)) return null;
  try {
    const u = new URL(s);
    const m = u.pathname.match(/^\/s\/([a-zA-Z0-9_-]{6,64})/i);
    if (m) {
      const shareKey = m[1];
      return {
        shareKey,
        shareUrl: `https://${u.hostname.toLowerCase()}/s/${encodeURIComponent(shareKey)}`,
      };
    }
    const surl = String(u.searchParams.get('surl') || '').trim();
    if (isValidTeraBoxShareKey(surl)) {
      return {
        shareKey: surl,
        shareUrl: `https://${u.hostname.toLowerCase()}/s/1${encodeURIComponent(surl.replace(/^1/, ''))}`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function buildTeraBoxCanonicalShareUrl(shareKey) {
  const clean = String(shareKey || '').trim();
  if (!isValidTeraBoxShareKey(clean)) return '';
  return `https://www.terabox.com/s/${encodeURIComponent(clean)}`;
}

async function fetchTeraBoxJson(urlObj, options = {}) {
  if (urlObj.protocol !== 'https:' || !ALLOWED_TERABOX_HOSTS.has(urlObj.hostname.toLowerCase())) {
    throw new Error('Blocked unexpected TeraBox endpoint.');
  }
  const res = await fetch(urlObj.toString(), {
    method: options.method || 'GET',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': USER_AGENT,
      ...(options.headers || {}),
    },
    body: options.body,
    signal: AbortSignal.timeout(options.timeoutMs || TERABOX_TIMEOUT_MS),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    throw new Error(`TeraBox returned non-JSON response (HTTP ${res.status}). Check your cookie/token.`);
  }
  if (!res.ok) {
    throw new Error(`TeraBox HTTP ${res.status}: ${data?.errmsg || 'Request failed'}`);
  }
  const errno = Number(data?.errno);
  if (Number.isFinite(errno) && errno !== 0) {
    const err = new Error(String(data?.errmsg || data?.show_msg || `TeraBox error code ${errno}`));
    err.errno = errno;
    throw err;
  }
  return data;
}

export async function getTeraBoxQuota({ authType, accessToken, ndusCookie }) {
  if (authType === 'oauth') {
    if (!accessToken) throw new Error('TeraBox access token is required.');
    const u = new URL(`https://${TERABOX_OPEN_API_HOST}/openapi/api/quota`);
    u.searchParams.set('access_token', String(accessToken).trim());
    u.searchParams.set('checkfree', '1');
    const data = await fetchTeraBoxJson(u);
    return {
      usage: Math.max(0, Number(data?.used) || 0),
      limit: Math.max(0, Number(data?.total) || 0),
      free: Math.max(0, Number(data?.free) || 0),
    };
  }
  const ndus = sanitizeTeraBoxNdusCookie(ndusCookie);
  if (!ndus) throw new Error('TeraBox ndus cookie is required.');
  const u = new URL(`https://${TERABOX_WEB_API_HOST}/api/quota`);
  u.searchParams.set('app_id', '250528');
  u.searchParams.set('web', '1');
  u.searchParams.set('channel', 'dubox');
  u.searchParams.set('checkfree', '1');
  const data = await fetchTeraBoxJson(u, {
    headers: {
      Cookie: `ndus=${ndus}`,
      Referer: `https://${TERABOX_WEB_API_HOST}/main?category=all`,
    },
  });
  return {
    usage: Math.max(0, Number(data?.used) || 0),
    limit: Math.max(0, Number(data?.total) || 0),
    free: Math.max(0, Number(data?.free) || 0),
  };
}

export async function listTeraBoxDirectory({ authType, accessToken, ndusCookie, dirPath = '/', page = 1 }) {
  const safePath = sanitizeTeraBoxFolderPath(dirPath);
  const safePage = Math.max(1, Number(page) || 1);

  let data = null;
  if (authType === 'oauth') {
    if (!accessToken) throw new Error('TeraBox access token is required.');
    const u = new URL(`https://${TERABOX_OPEN_API_HOST}/openapi/api/list`);
    u.searchParams.set('access_token', String(accessToken).trim());
    u.searchParams.set('path', safePath);
    u.searchParams.set('page', String(safePage));
    u.searchParams.set('num', '100');
    data = await fetchTeraBoxJson(u);
  } else {
    const ndus = sanitizeTeraBoxNdusCookie(ndusCookie);
    if (!ndus) throw new Error('TeraBox ndus cookie is required.');
    const u = new URL(`https://${TERABOX_WEB_API_HOST}/api/list`);
    u.searchParams.set('app_id', '250528');
    u.searchParams.set('web', '1');
    u.searchParams.set('channel', 'dubox');
    u.searchParams.set('order', 'time');
    u.searchParams.set('desc', '1');
    u.searchParams.set('dir', safePath);
    u.searchParams.set('num', '100');
    u.searchParams.set('page', String(safePage));
    u.searchParams.set('showempty', '0');
    data = await fetchTeraBoxJson(u, {
      headers: {
        Cookie: `ndus=${ndus}`,
        Referer: `https://${TERABOX_WEB_API_HOST}/main?category=all`,
      },
    });
  }

  const list = Array.isArray(data?.list) ? data.list : [];
  const folders = [];
  const files = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const isDir = Number(item.isdir) === 1;
    const itemPath = String(item.path || '').trim();
    const filename = path.basename(String(item.server_filename || itemPath || '').trim());
    const fsId = String(item.fs_id || '').trim();
    if (isDir) {
      folders.push({
        fsId,
        name: filename || itemPath,
        path: sanitizeTeraBoxFolderPath(itemPath),
      });
    } else if (fsId) {
      files.push({
        fsId,
        filename: filename || fsId,
        path: sanitizeTeraBoxFolderPath(itemPath),
        sizeBytes: Math.max(0, Number(item.size) || 0),
        md5: String(item.md5 || '').trim(),
        serverMtime: Number(item.server_mtime) || 0,
      });
    }
  }
  return {
    path: safePath,
    folders,
    files,
    page: safePage,
  };
}

export async function createTeraBoxShareLink({ authType, accessToken, ndusCookie, fsId }) {
  if (authType !== 'cookie') {
    throw new Error('Creating a share link automatically requires TeraBox ndus cookie login.');
  }
  const ndus = sanitizeTeraBoxNdusCookie(ndusCookie);
  if (!ndus) throw new Error('TeraBox ndus cookie is required.');
  const numericId = String(fsId || '').replace(/[^\d]/g, '');
  if (!numericId) throw new Error('Invalid TeraBox file ID.');

  const u = new URL(`https://${TERABOX_WEB_API_HOST}/share/set`);
  u.searchParams.set('app_id', '250528');
  u.searchParams.set('web', '1');
  u.searchParams.set('channel', 'dubox');
  const form = new URLSearchParams();
  form.set('fid_list', `[${numericId}]`);
  form.set('schannel', '0');
  form.set('channel_list', '[]');
  form.set('period', '0');

  const data = await fetchTeraBoxJson(u, {
    method: 'POST',
    headers: {
      Cookie: `ndus=${ndus}`,
      Referer: `https://${TERABOX_WEB_API_HOST}/main?category=all`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  const rawLink = String(data?.link || '').trim();
  if (!rawLink || !isSafeTeraBoxUrl(rawLink)) {
    throw new Error('TeraBox did not return a public share link.');
  }
  const parsed = parseTeraBoxShareUrl(rawLink);
  return {
    shareUrl: parsed ? parsed.shareUrl : rawLink,
    shareKey: parsed ? parsed.shareKey : '',
  };
}

export async function deleteTeraBoxFile({ authType, accessToken, ndusCookie, filePath }) {
  const safePath = sanitizeTeraBoxFolderPath(filePath);
  if (!safePath || safePath === '/') {
    throw new Error('Refusing to delete root TeraBox directory.');
  }
  if (authType === 'oauth') {
    const u = new URL(`https://${TERABOX_OPEN_API_HOST}/openapi/api/filemanager`);
    u.searchParams.set('access_token', String(accessToken || '').trim());
    u.searchParams.set('opera', 'delete');
    const form = new URLSearchParams();
    form.set('async', '0');
    form.set('filelist', JSON.stringify([safePath]));
    await fetchTeraBoxJson(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    return true;
  }
  const ndus = sanitizeTeraBoxNdusCookie(ndusCookie);
  if (!ndus) throw new Error('TeraBox ndus cookie is required.');
  const u = new URL(`https://${TERABOX_WEB_API_HOST}/api/filemanager`);
  u.searchParams.set('app_id', '250528');
  u.searchParams.set('web', '1');
  u.searchParams.set('channel', 'dubox');
  u.searchParams.set('opera', 'delete');
  const form = new URLSearchParams();
  form.set('async', '0');
  form.set('onnest', 'fail');
  form.set('filelist', JSON.stringify([safePath]));
  await fetchTeraBoxJson(u, {
    method: 'POST',
    headers: {
      Cookie: `ndus=${ndus}`,
      Referer: `https://${TERABOX_WEB_API_HOST}/main?category=all`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  return true;
}
