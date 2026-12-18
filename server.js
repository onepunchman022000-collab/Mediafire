import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 10000;
const SITE_NAME = process.env.SITE_NAME || 'DarkRed MediaFire';
let DARKRED_HOSTED_URL = (process.env.DARKRED_HOSTED_URL || '').trim().replace(/\/+$/, '');
let DARKRED_DB_URL = (process.env.DARKRED_DB_URL || '').trim();

const DATA_DIR = path.resolve(__dirname, 'data');
const FILES_DIR = path.join(DATA_DIR, 'files');
const INDEX_FILE = path.join(DATA_DIR, 'mediafire_files.json');
fs.mkdirSync(FILES_DIR, { recursive: true });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 250 * 1024 * 1024 },
});

function loadLocalIndex() {
  try {
    if (fs.existsSync(INDEX_FILE)) {
      return JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
    }
  } catch {}
  return [];
}

function saveLocalIndex(items) {
  fs.writeFileSync(INDEX_FILE, JSON.stringify(items, null, 2));
}

function escapeHtml(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    status: 'healthy',
    siteName: SITE_NAME,
    hostedConnected: Boolean(DARKRED_HOSTED_URL && DARKRED_DB_URL),
    uptimeSec: Math.round(process.uptime()),
  });
});

app.get('/api/status', async (_req, res) => {
  const localCount = loadLocalIndex().length;
  let remote = { connected: false, bucket: null, projectName: null, error: null };
  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) {
    try {
      const r = await fetch(DARKRED_HOSTED_URL + '/api/hosted/connect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-DarkRed-DB-URL': DARKRED_DB_URL,
        },
        body: JSON.stringify({ dbUrl: DARKRED_DB_URL, siteName: SITE_NAME, siteOrigin: 'render-mediafire' }),
      });
      const j = await r.json();
      if (r.ok && j.ok) {
        remote = { connected: true, bucket: j.bucket, projectName: j.projectName, error: null };
      } else {
        remote.error = j.error || 'Handshake failed';
      }
    } catch (err) {
      remote.error = err instanceof Error ? err.message : 'DarkRed server unreachable';
    }
  }
  res.json({
    ok: true,
    siteName: SITE_NAME,
    hostedUrl: DARKRED_HOSTED_URL,
    hasDbUrl: Boolean(DARKRED_DB_URL),
    localCount,
    remote,
  });
});

app.post('/api/connect', async (req, res) => {
  const nextHostedUrl = String(req.body?.hostedUrl || DARKRED_HOSTED_URL || '').trim().replace(/\/+$/, '');
  const nextDbUrl = String(req.body?.dbUrl || DARKRED_DB_URL || '').trim();
  if (!nextHostedUrl || !nextDbUrl) {
    return res.status(400).json({ ok: false, error: 'Both DARKRED_HOSTED_URL and DARKRED_DB_URL are required.' });
  }
  try {
    const r = await fetch(nextHostedUrl + '/api/hosted/connect', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DarkRed-DB-URL': nextDbUrl,
      },
      body: JSON.stringify({ dbUrl: nextDbUrl, siteName: SITE_NAME, siteOrigin: req.headers.origin || 'render-mediafire' }),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) {
      return res.status(r.status || 400).json({ ok: false, error: j.error || 'Connect failed' });
    }
    DARKRED_HOSTED_URL = nextHostedUrl;
    DARKRED_DB_URL = nextDbUrl;
    return res.json({ ok: true, connected: true, projectName: j.projectName, bucket: j.bucket });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Network error' });
  }
});

app.get('/api/files', async (_req, res) => {
  let remoteFiles = [];
  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) {
    try {
      const r = await fetch(DARKRED_HOSTED_URL + '/api/hosted/storage', {
        headers: { 'X-DarkRed-DB-URL': DARKRED_DB_URL },
      });
      const j = await r.json();
      if (r.ok && j.ok && Array.isArray(j.objects)) {
        remoteFiles = j.objects.map((o) => ({
          id: o.id,
          originalName: o.originalName,
          sizeBytes: o.sizeBytes,
          bucket: o.bucket,
          downloadCount: o.downloadCount || 0,
          sha256: o.etagSha256,
          shareUrl: '/share/' + encodeURIComponent(o.id),
          downloadUrl: DARKRED_HOSTED_URL + (o.presignedUrl || o.publicUrl),
          uploadedAt: o.uploadedAt,
          storage: 'DARKRED_DB_URL',
        }));
      }
    } catch {}
  }

  const localFiles = loadLocalIndex().map((f) => ({
    ...f,
    shareUrl: '/share/' + encodeURIComponent(f.id),
    downloadUrl: '/download/' + encodeURIComponent(f.id),
    storage: 'LOCAL_FALLBACK',
  }));

  const seen = new Set(remoteFiles.map((f) => f.id));
  const merged = [...remoteFiles, ...localFiles.filter((f) => !seen.has(f.id))];
  res.json({ ok: true, files: merged });
});

app.post('/api/upload', upload.array('files', 20), async (req, res) => {
  const files = req.files || [];
  if (files.length === 0) {
    return res.status(400).json({ ok: false, error: 'Select at least one .apk, .zip, or binary file.' });
  }

  if (DARKRED_HOSTED_URL && DARKRED_DB_URL) {
    try {
      const form = new FormData();
      for (const f of files) {
        form.append('files', new Blob([f.buffer], { type: f.mimetype || 'application/octet-stream' }), f.originalname);
      }
      form.append('dbUrl', DARKRED_DB_URL);
      form.append('siteName', SITE_NAME);
      form.append('prefix', 'mediafire-render');

      const r = await fetch(DARKRED_HOSTED_URL + '/api/hosted/upload', {
        method: 'POST',
        headers: { 'X-DarkRed-DB-URL': DARKRED_DB_URL },
        body: form,
      });
      const j = await r.json();
      if (r.ok && j.ok) {
        return res.status(201).json({
          ok: true,
          mode: 'DARKRED_DB_URL',
          bucket: j.bucket,
          uploaded: j.uploaded,
        });
      }
    } catch {}
  }

  const index = loadLocalIndex();
  const saved = [];
  for (const f of files) {
    const id = 'mf-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    const safeName = Date.now() + '-' + f.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    fs.writeFileSync(path.join(FILES_DIR, safeName), f.buffer);
    const item = {
      id,
      originalName: f.originalname,
      storedFileName: safeName,
      sizeBytes: f.size,
      sha256: crypto.createHash('sha256').update(f.buffer).digest('hex'),
      downloadCount: 0,
      uploadedAt: new Date().toISOString(),
    };
    index.unshift(item);
    saved.push(item);
  }
  saveLocalIndex(index);
  return res.status(201).json({ ok: true, mode: 'LOCAL_FALLBACK', uploaded: saved });
});

app.get('/download/:id', (req, res) => {
  const index = loadLocalIndex();
  const item = index.find((f) => f.id === req.params.id);
  if (!item) return res.status(404).send('File not found.');
  const fullPath = path.join(FILES_DIR, item.storedFileName);
  if (!fs.existsSync(fullPath)) return res.status(404).send('File missing on disk.');
  item.downloadCount += 1;
  saveLocalIndex(index);
  return res.download(fullPath, item.originalName);
});

app.get('/share/:id', async (req, res) => {
  let file = loadLocalIndex().find((f) => f.id === req.params.id);
  let dlHref = file ? '/download/' + encodeURIComponent(file.id) : '';

  if (!file && DARKRED_HOSTED_URL && DARKRED_DB_URL) {
    try {
      const r = await fetch(DARKRED_HOSTED_URL + '/api/hosted/storage', {
        headers: { 'X-DarkRed-DB-URL': DARKRED_DB_URL },
      });
      const j = await r.json();
      const found = (j.objects || []).find((o) => o.id === req.params.id);
      if (found) {
        file = {
          id: found.id,
          originalName: found.originalName,
          sizeBytes: found.sizeBytes,
          sha256: found.etagSha256,
          downloadCount: found.downloadCount || 0,
          uploadedAt: found.uploadedAt,
        };
        dlHref = DARKRED_HOSTED_URL + (found.presignedUrl || found.publicUrl);
      }
    } catch {}
  }

  if (!file) {
    return res.status(404).send('Share file not found.');
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(file.originalName)} — ${escapeHtml(SITE_NAME)}</title></head>
<body style="margin:0;background:#090708;color:#f4ecee;font-family:system-ui,-apple-system,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;">
  <div style="max-width:520px;width:100%;background:#120b0d;border:1px solid #35181e;border-radius:10px;padding:28px;">
    <div style="font-family:monospace;font-size:12px;color:#60a5fa;margin-bottom:6px;">${escapeHtml(SITE_NAME)} · DARKRED_DB_URL</div>
    <h1 style="margin:0 0 16px;font-size:20px;color:#faf4f5;word-break:break-word;">${escapeHtml(file.originalName)}</h1>
    <div style="padding:12px;background:#090607;border:1px solid #261317;border-radius:8px;font-family:monospace;font-size:12px;color:#c6b1b5;margin-bottom:20px;">
      Size: ${escapeHtml(formatBytes(file.sizeBytes))} · Downloads: ${file.downloadCount}
    </div>
    <a href="${escapeHtml(dlHref)}" download style="display:block;text-align:center;padding:14px 20px;background:#0070f3;color:#fff;text-decoration:none;border-radius:8px;font-size:15px;font-weight:700;">DOWNLOAD (${escapeHtml(formatBytes(file.sizeBytes))})</a>
    <div style="margin-top:14px;text-align:center;"><a href="/" style="font-size:12px;color:#93c5fd;text-decoration:none;">Back to ${escapeHtml(SITE_NAME)}</a></div>
  </div>
</body></html>`);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`${SITE_NAME} running on http://0.0.0.0:${PORT}`);
});
