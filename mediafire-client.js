import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import path from 'path';

const MEDIAFIRE_API_HOST = 'www.mediafire.com';
const MEDIAFIRE_API_BASE = `https://${MEDIAFIRE_API_HOST}/api/1.5`;
const MEDIAFIRE_DEFAULT_TIMEOUT_MS = 25000;
const MEDIAFIRE_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

export const MEDIAFIRE_DEFAULT_FOLDER = 'DarkRedVault';

export function isValidMediaFireKey(raw) {
  return /^[a-zA-Z0-9]{6,32}$/.test(String(raw || '').trim());
}

export function isValidMediaFireFolderKey(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'myfiles') return true;
  return /^[a-zA-Z0-9]{6,32}$/.test(s);
}

export function isSafeMediaFireUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'mediafire.com' || host.endsWith('.mediafire.com');
  } catch {
    return false;
  }
}

export function parseMediaFireShareUrl(rawUrl) {
  let s = String(rawUrl || '').trim();
  if (!s) return null;
  if (/^http:\/\/(?:www\.)?mediafire\.com\//i.test(s)) {
    s = 'https://' + s.slice(7);
  }
  if (!isSafeMediaFireUrl(s)) return null;
  try {
    const u = new URL(s);
    const m = u.pathname.match(/^\/(?:file|file_premium|download|view)\/([a-zA-Z0-9]{6,32})(?:\/([^/?#]+))?/i);
    if (m) {
      const quickKey = m[1];
      const rawName = m[2] && m[2].toLowerCase() !== 'file' ? decodeURIComponent(m[2]) : '';
      const cleanName = rawName ? path.basename(rawName) : '';
      return {
        quickKey,
        filename: cleanName,
        shareUrl: buildMediaFireCanonicalUrl(quickKey, cleanName),
      };
    }
    const qk = String(u.searchParams.get('quickkey') || u.searchParams.get('sharekey') || '').trim();
    if (isValidMediaFireKey(qk)) {
      return {
        quickKey: qk,
        filename: '',
        shareUrl: buildMediaFireCanonicalUrl(qk, ''),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function buildMediaFireCanonicalUrl(quickKey, filename) {
  const qk = String(quickKey || '').trim();
  if (!isValidMediaFireKey(qk)) return '';
  const cleanName = path.basename(String(filename || '').trim()).replace(/[^\w.\-()+ ]+/g, '_').trim();
  if (cleanName) {
    return `https://www.mediafire.com/file/${encodeURIComponent(qk)}/${encodeURIComponent(cleanName)}/file`;
  }
  return `https://www.mediafire.com/file/${encodeURIComponent(qk)}/`;
}

export function sanitizeMediaFireFolderName(rawName) {
  const clean = String(rawName || MEDIAFIRE_DEFAULT_FOLDER)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return clean || MEDIAFIRE_DEFAULT_FOLDER;
}

export function computeMediaFireLoginSignature({ email, password, applicationId, apiKey = '' }) {
  const payload = `${String(email || '')}${String(password || '')}${String(applicationId || '')}${String(apiKey || '')}`;
  return crypto.createHash('sha1').update(payload, 'utf8').digest('hex');
}

function buildApiUrl(endpoint, params = {}) {
  const cleanEndpoint = String(endpoint || '').replace(/^\/+/, '');
  const url = new URL(`${MEDIAFIRE_API_BASE}/${cleanEndpoint}`);
  if (url.hostname.toLowerCase() !== MEDIAFIRE_API_HOST || url.protocol !== 'https:') {
    throw new Error('Blocked unexpected MediaFire API endpoint.');
  }
  url.searchParams.set('response_format', 'json');
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    url.searchParams.set(k, String(v));
  }
  return url;
}

function extractMediaFireError(data, fallback = 'MediaFire API request failed.') {
  const resp = data && typeof data === 'object' ? data.response : null;
  if (resp && typeof resp === 'object') {
    const msg = String(resp.message || '').trim();
    const errCode = resp.error !== undefined && resp.error !== null ? String(resp.error) : '';
    if (msg && errCode) return `${msg} (code ${errCode})`;
    if (msg) return msg;
    if (errCode) return `MediaFire error code ${errCode}`;
  }
  return fallback;
}

export function isSessionExpiredError(data) {
  const code = Number(data?.response?.error);
  return code === 105 || code === 109 || code === 110;
}

async function callMediaFireJson(endpoint, params = {}, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const url = buildApiUrl(endpoint, method === 'GET' ? params : {});
  const fetchOpts = {
    method,
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(options.timeoutMs || MEDIAFIRE_DEFAULT_TIMEOUT_MS),
  };
  if (method === 'POST') {
    const form = new URLSearchParams();
    form.set('response_format', 'json');
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      form.set(k, String(v));
    }
    fetchOpts.body = form.toString();
    fetchOpts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
  }
  const res = await fetch(url.toString(), fetchOpts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    throw new Error(`MediaFire returned invalid response (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const err = new Error(extractMediaFireError(data, `MediaFire HTTP ${res.status}`));
    err.httpStatus = res.status;
    err.mfCode = Number(data?.response?.error) || 0;
    err.raw = data;
    throw err;
  }
  const result = String(data?.response?.result || '').toLowerCase();
  if (result && result !== 'success') {
    const err = new Error(extractMediaFireError(data));
    err.mfCode = Number(data?.response?.error) || 0;
    err.raw = data;
    throw err;
  }
  return data?.response || {};
}

export async function getMediaFireSessionToken({ email, password, applicationId, apiKey = '' }) {
  const cleanEmail = String(email || '').trim();
  const cleanPassword = String(password || '');
  const cleanAppId = String(applicationId || '').trim();
  const cleanApiKey = String(apiKey || '').trim();
  if (!cleanEmail || !cleanPassword || !cleanAppId) {
    throw new Error('MediaFire Email, Password, and App ID are required.');
  }
  const signature = computeMediaFireLoginSignature({
    email: cleanEmail,
    password: cleanPassword,
    applicationId: cleanAppId,
    apiKey: cleanApiKey,
  });
  const resp = await callMediaFireJson(
    'user/get_session_token.php',
    {
      email: cleanEmail,
      password: cleanPassword,
      application_id: cleanAppId,
      signature,
    },
    { method: 'POST' }
  );
  const token = String(resp.session_token || '').trim();
  if (!token) throw new Error('MediaFire did not return a session token.');
  return {
    sessionToken: token,
    secretKey: String(resp.secret_key || '').trim(),
  };
}

export async function renewMediaFireSessionToken(sessionToken) {
  const token = String(sessionToken || '').trim();
  if (!token) throw new Error('No MediaFire session token to renew.');
  const resp = await callMediaFireJson('user/renew_session_token.php', { session_token: token });
  const next = String(resp.session_token || token).trim();
  return next;
}

export async function getMediaFireUserInfo(sessionToken) {
  const resp = await callMediaFireJson('user/get_info.php', { session_token: sessionToken });
  const ui = resp.user_info || {};
  const usedBytes = Math.max(0, Number(ui.used_storage_size) || 0);
  const limitBytes = Math.max(0, Number(ui.storage_limit) || 0);
  return {
    email: String(ui.email || '').trim(),
    displayName: String(ui.display_name || ui.first_name || ui.email || 'MediaFire Account').trim(),
    premium: String(ui.premium || '').toLowerCase() === 'yes',
    quota: {
      usage: usedBytes,
      limit: limitBytes,
    },
  };
}

export async function listMediaFireFolderContent(sessionToken, folderKey = 'myfiles', contentType = 'all', chunk = 1) {
  const safeFolder = isValidMediaFireFolderKey(folderKey) ? (folderKey || 'myfiles') : 'myfiles';
  const safeType = contentType === 'files' || contentType === 'folders' ? contentType : 'all';
  const params = {
    session_token: sessionToken,
    content_type: safeType,
    chunk: Math.max(1, Number(chunk) || 1),
    chunk_size: 100,
    details: 'yes',
  };
  if (safeFolder && safeFolder !== 'myfiles') {
    params.folder_key = safeFolder;
  }
  const resp = await callMediaFireJson('folder/get_content.php', params);
  const fc = resp.folder_content || {};
  const folders = Array.isArray(fc.folders)
    ? fc.folders.map((f) => ({
        folderKey: String(f.folderkey || '').trim(),
        name: String(f.name || '').trim(),
        fileCount: Number(f.file_count) || 0,
        folderCount: Number(f.folder_count) || 0,
        created: String(f.created || '').trim(),
      }))
    : [];
  const files = Array.isArray(fc.files)
    ? fc.files
        .filter((f) => f && isValidMediaFireKey(f.quickkey))
        .map((f) => {
          const quickKey = String(f.quickkey).trim();
          const filename = String(f.filename || quickKey).trim();
          const rawLink = String(f.links?.normal_download || '').trim();
          return {
            quickKey,
            filename,
            sizeBytes: Math.max(0, Number(f.size) || 0),
            created: String(f.created || '').trim(),
            downloads: Math.max(0, Number(f.downloads) || 0),
            privacy: String(f.privacy || 'public').trim().toLowerCase(),
            hash: String(f.hash || '').trim(),
            downloadUrl: isSafeMediaFireUrl(rawLink)
              ? rawLink
              : buildMediaFireCanonicalUrl(quickKey, filename),
          };
        })
    : [];
  return {
    folderKey: safeFolder,
    folders,
    files,
    moreChunks: String(fc.more_chunks || '').toLowerCase() === 'yes',
    chunkNumber: Number(fc.chunk_number) || 1,
  };
}

export async function ensureMediaFireFolder(sessionToken, folderName = MEDIAFIRE_DEFAULT_FOLDER) {
  const safeName = sanitizeMediaFireFolderName(folderName);
  const root = await listMediaFireFolderContent(sessionToken, 'myfiles', 'folders', 1);
  const existing = root.folders.find(
    (f) => f.folderKey && f.name.toLowerCase() === safeName.toLowerCase()
  );
  if (existing) {
    return { folderKey: existing.folderKey, folderName: existing.name };
  }
  const resp = await callMediaFireJson(
    'folder/create.php',
    {
      session_token: sessionToken,
      foldername: safeName,
      action_on_duplicate: 'keep',
    },
    { method: 'POST' }
  );
  const createdKey = String(resp.folder_key || '').trim();
  const createdName = String(resp.name || safeName).trim();
  if (!isValidMediaFireKey(createdKey)) {
    throw new Error('MediaFire did not return a valid folder key.');
  }
  return { folderKey: createdKey, folderName: createdName };
}

export async function getMediaFireFolderInfo(sessionToken, folderKey) {
  if (!isValidMediaFireFolderKey(folderKey)) {
    throw new Error('Invalid MediaFire folder key.');
  }
  if (!folderKey || folderKey === 'myfiles') {
    return { folderKey: 'myfiles', folderName: 'My Files' };
  }
  const resp = await callMediaFireJson('folder/get_info.php', {
    session_token: sessionToken,
    folder_key: folderKey,
  });
  const fi = resp.folder_info || {};
  return {
    folderKey: String(fi.folderkey || folderKey).trim(),
    folderName: String(fi.name || 'MediaFire Vault').trim(),
  };
}

export async function getMediaFireFileLinks(sessionToken, quickKey) {
  if (!isValidMediaFireKey(quickKey)) {
    throw new Error('Invalid MediaFire quick key.');
  }
  const params = {
    quick_key: quickKey,
    link_type: 'normal_download,direct_download',
  };
  if (sessionToken) params.session_token = sessionToken;
  const resp = await callMediaFireJson('file/get_links.php', params);
  const links = Array.isArray(resp.links) ? resp.links : [];
  const first = links[0] || {};
  const normal = isSafeMediaFireUrl(first.normal_download) ? String(first.normal_download).trim() : '';
  const direct = isSafeMediaFireUrl(first.direct_download) ? String(first.direct_download).trim() : '';
  return {
    normalDownload: normal || buildMediaFireCanonicalUrl(quickKey, ''),
    directDownload: direct,
  };
}

export async function deleteMediaFireFile(sessionToken, quickKey) {
  if (!isValidMediaFireKey(quickKey)) {
    throw new Error('Invalid MediaFire quick key.');
  }
  await callMediaFireJson(
    'file/delete.php',
    {
      session_token: sessionToken,
      quick_key: quickKey,
    },
    { method: 'POST' }
  );
  return true;
}

export async function uploadFileStreamToMediaFire({
  sessionToken,
  folderKey = 'myfiles',
  filePath,
  fileName,
  sizeBytes,
  contentType = 'application/octet-stream',
}) {
  if (!sessionToken) throw new Error('MediaFire session is not connected.');
  const safeName = path.basename(String(fileName || 'file.bin').trim() || 'file.bin');
  const params = {
    session_token: sessionToken,
    action_on_duplicate: 'keep',
  };
  if (folderKey && folderKey !== 'myfiles' && isValidMediaFireFolderKey(folderKey)) {
    params.folder_key = folderKey;
  }
  const url = buildApiUrl('upload/simple.php', params);

  const uploadResponse = await new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: 'https:',
        hostname: MEDIAFIRE_API_HOST,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        timeout: MEDIAFIRE_UPLOAD_TIMEOUT_MS,
        headers: {
          Accept: 'application/json',
          'Content-Type': contentType || 'application/octet-stream',
          'Content-Length': String(sizeBytes),
          'X-Filename': encodeURIComponent(safeName),
          'X-Filesize': String(sizeBytes),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk.toString('utf8');
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw);
            resolve({ status: res.statusCode || 500, data: parsed });
          } catch {
            reject(new Error(`MediaFire upload returned invalid JSON (HTTP ${res.statusCode}).`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('MediaFire upload timed out.'));
    });
    req.on('error', (err) => reject(err));

    const rs = fs.createReadStream(filePath);
    rs.on('error', (err) => {
      req.destroy(err);
      reject(err);
    });
    rs.pipe(req);
  });

  const resp = uploadResponse.data?.response || {};
  if (String(resp.result || '').toLowerCase() !== 'success') {
    const err = new Error(extractMediaFireError(uploadResponse.data, 'MediaFire upload failed.'));
    err.mfCode = Number(resp.error) || 0;
    throw err;
  }

  const uploadKey = String(resp.doupload?.key || '').trim();
  if (!uploadKey) {
    throw new Error('MediaFire did not return an upload polling key.');
  }

  // Poll until MediaFire confirms the file quickkey (up to ~60s)
  let quickKey = '';
  let finalFilename = safeName;
  let finalSize = Number(sizeBytes) || 0;
  let finalHash = '';
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 1500));
    }
    const poll = await callMediaFireJson('upload/poll_upload.php', {
      session_token: sessionToken,
      key: uploadKey,
    });
    const doUp = poll.doupload || {};
    const status = Number(doUp.status);
    if (doUp.quickkey && isValidMediaFireKey(doUp.quickkey)) {
      quickKey = String(doUp.quickkey).trim();
      finalFilename = String(doUp.filename || safeName).trim();
      finalSize = Number(doUp.size) || finalSize;
      finalHash = String(doUp.hash || '').trim();
      break;
    }
    if (status < 0) {
      throw new Error(String(doUp.description || 'MediaFire failed to process the uploaded file.'));
    }
  }

  if (!quickKey) {
    throw new Error('MediaFire upload finished processing slowly — check Browse Files to import it.');
  }

  const links = await getMediaFireFileLinks(sessionToken, quickKey).catch(() => ({
    normalDownload: buildMediaFireCanonicalUrl(quickKey, finalFilename),
    directDownload: '',
  }));

  return {
    quickKey,
    filename: finalFilename,
    sizeBytes: finalSize,
    hash: finalHash,
    normalDownload: links.normalDownload,
    directDownload: links.directDownload,
  };
}
