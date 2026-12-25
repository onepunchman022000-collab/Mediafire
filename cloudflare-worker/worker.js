/**
 * Cloudflare Worker — Warning-Free Google Drive Direct Downloader
 *
 * Matches server.js buildCloudflareWorkerDownloadUrl():
 *   GET https://<your-worker>.workers.dev/?id=<GOOGLE_DRIVE_FILE_ID>&name=<FILENAME>
 *
 * Optional Worker Secret:
 *   GOOGLE_DRIVE_API_KEY  (if set, uses Drive API v3 alt=media directly in 1 hop)
 *
 * Security:
 *   - Accepts GET / HEAD only
 *   - Strictly validates Google Drive file IDs and sanitizes filenames
 *   - Allowlists every upstream HTTPS redirect host (no open proxy)
 *   - Streams binary body directly (zero buffering) with Range support
 */

const MAX_REDIRECT_HOPS = 5;
const MAX_WARNING_HTML_BYTES = 262144;
const USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

function isValidDriveFileId(id) {
  return /^[a-zA-Z0-9_-]{10,128}$/.test(String(id || '').trim());
}

function isAllowedUpstreamUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return (
      h === 'drive.usercontent.google.com' ||
      h === 'drive.google.com' ||
      h === 'www.googleapis.com' ||
      h.endsWith('.googleusercontent.com')
    );
  } catch {
    return false;
  }
}

function sanitizeFilename(rawName, fallback = 'download.bin') {
  const base = String(rawName || '').trim().split(/[\\/]/).pop() || '';
  const cleaned = base
    .replace(/[\x00-\x1f\x7f"';<>:|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

function decodeHtmlAttr(val) {
  return String(val || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractConfirmUrl(html, baseUrl, fileId) {
  const text = String(html || '');
  if (!text) return '';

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
    const hrefMatch = text.match(
      /href=["'](https:\/\/drive\.usercontent\.google\.com\/download\?[^"']*uuid=[a-zA-Z0-9._-]{8,200}[^"']*)["']/i
    );
    if (hrefMatch && hrefMatch[1]) {
      const candidate = decodeHtmlAttr(hrefMatch[1]);
      if (isAllowedUpstreamUrl(candidate)) {
        const u = new URL(candidate);
        if (!u.searchParams.get('id')) u.searchParams.set('id', fileId);
        if (!u.searchParams.get('export')) u.searchParams.set('export', 'download');
        if (!u.searchParams.get('confirm')) u.searchParams.set('confirm', 't');
        return u.toString();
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
  if (!params.get('id')) params.set('id', fileId);
  if (!params.get('export')) params.set('export', 'download');
  if (!params.get('confirm')) params.set('confirm', 't');

  try {
    const target = new URL(actionRaw, baseUrl || 'https://drive.usercontent.google.com/download');
    target.search = params.toString();
    return isAllowedUpstreamUrl(target.toString()) ? target.toString() : '';
  } catch {
    return '';
  }
}

function collectCookieHeader(prevCookie, headers) {
  const rawList = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const nextPairs = rawList.map((c) => String(c).split(';')[0].trim()).filter(Boolean);
  if (nextPairs.length === 0) return prevCookie;
  return [prevCookie, ...nextPairs].filter(Boolean).join('; ');
}

async function fetchDriveWithRedirect(startUrl, method, rangeHeader, initialCookie = '') {
  let currentUrl = startUrl;
  let cookieJar = initialCookie;

  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    if (!isAllowedUpstreamUrl(currentUrl)) {
      throw new Error('Blocked unexpected upstream host.');
    }
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: '*/*',
    };
    if (rangeHeader) headers.Range = rangeHeader;
    if (cookieJar) headers.Cookie = cookieJar;

    const res = await fetch(currentUrl, {
      method,
      headers,
      redirect: 'manual',
    });
    cookieJar = collectCookieHeader(cookieJar, res.headers);

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) return { res, url: currentUrl, cookieJar };
      const nextUrl = new URL(loc, currentUrl).toString();
      if (!isAllowedUpstreamUrl(nextUrl)) {
        throw new Error('Blocked unexpected redirect host.');
      }
      currentUrl = nextUrl;
      continue;
    }

    return { res, url: currentUrl, cookieJar };
  }

  throw new Error('Too many redirects from Google Drive.');
}

async function readHtmlPrefix(response) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let total = 0;
  try {
    while (total < MAX_WARNING_HTML_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel error
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

function buildDownloadResponse(upstreamRes, filename, method) {
  const outHeaders = new Headers();
  const passthrough = [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified',
  ];
  for (const h of passthrough) {
    const v = upstreamRes.headers.get(h);
    if (v) outHeaders.set(h, v);
  }
  if (!outHeaders.get('content-type') || outHeaders.get('content-type').includes('text/html')) {
    outHeaders.set('content-type', 'application/octet-stream');
  }
  const safeName = sanitizeFilename(filename, 'download.bin');
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, '_');
  outHeaders.set(
    'content-disposition',
    `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
  );
  outHeaders.set('cache-control', 'no-store');
  outHeaders.set('x-content-type-options', 'nosniff');

  return new Response(method === 'HEAD' ? null : upstreamRes.body, {
    status: upstreamRes.status,
    headers: outHeaders,
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const reqUrl = new URL(request.url);
    const fileId = String(reqUrl.searchParams.get('id') || '').trim();
    if (!fileId) {
      return new Response(
        JSON.stringify({
          ok: true,
          service: 'google-drive-direct-download-worker',
          apiKeyConfigured: Boolean(env && env.GOOGLE_DRIVE_API_KEY),
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        }
      );
    }

    if (!isValidDriveFileId(fileId)) {
      return new Response('Invalid Google Drive file ID.', { status: 400 });
    }

    const filename = sanitizeFilename(reqUrl.searchParams.get('name') || `${fileId}.bin`, 'download.bin');
    const rangeHeader = request.headers.get('range') || '';
    const apiKey = env && typeof env.GOOGLE_DRIVE_API_KEY === 'string' ? env.GOOGLE_DRIVE_API_KEY.trim() : '';

    try {
      // 1. Best path: Drive API v3 alt=media when optional Worker secret GOOGLE_DRIVE_API_KEY is set
      if (apiKey) {
        const apiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&key=${encodeURIComponent(apiKey)}`;
        const apiOut = await fetchDriveWithRedirect(apiUrl, request.method, rangeHeader);
        const apiType = String(apiOut.res.headers.get('content-type') || '').toLowerCase();
        if (apiOut.res.ok && !apiType.includes('text/html')) {
          return buildDownloadResponse(apiOut.res, filename, request.method);
        }
      }

      // 2. Public warning-free path: auto-confirm Google Drive virus-scan / executable warning
      const initialUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;
      const first = await fetchDriveWithRedirect(initialUrl, request.method === 'HEAD' ? 'GET' : request.method, rangeHeader);
      const firstType = String(first.res.headers.get('content-type') || '').toLowerCase();

      if (first.res.ok && !firstType.includes('text/html')) {
        return buildDownloadResponse(first.res, filename, request.method);
      }

      if (!firstType.includes('text/html')) {
        return new Response(`Google Drive error (HTTP ${first.res.status}).`, { status: first.res.status || 502 });
      }

      const html = await readHtmlPrefix(first.res);
      const confirmUrl = extractConfirmUrl(html, first.url, fileId);
      if (!confirmUrl) {
        return new Response('Unable to obtain Google Drive direct download confirmation token.', { status: 502 });
      }

      const second = await fetchDriveWithRedirect(confirmUrl, request.method, rangeHeader, first.cookieJar);
      const secondType = String(second.res.headers.get('content-type') || '').toLowerCase();
      if (!second.res.ok || secondType.includes('text/html')) {
        return new Response('Google Drive refused direct download. Check file sharing is "Anyone with the link".', {
          status: 502,
        });
      }

      return buildDownloadResponse(second.res, filename, request.method);
    } catch (err) {
      return new Response(err instanceof Error ? err.message : 'Worker download error.', { status: 502 });
    }
  },
};
