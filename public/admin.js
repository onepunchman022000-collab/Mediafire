(function () {
  // Keep admin bearer token strictly in JS memory (never localStorage/sessionStorage)
  let adminToken = '';
  let authMode = 'login';
  let adminMods = [];
  let adminSearch = '';
  let pendingDeleteId = '';
  let stagedFiles = [];
  let stagedSeq = 0;
  let stagedFileSeq = 0;
  let uploadGroupMode = 'group';
  let activeXhr = null;
  let isUploading = false;
  let isAdminUnlocked = false;
  let adminEventSource = null;
  let adminStreamSawDisconnect = false;
  let editState = {
    modId: '',
    photoFile: null,
    originalPhotoFile: null,
    previewUrl: '',
    existingPhotoUrl: '',
    existingPhotoWidth: 0,
    existingPhotoHeight: 0,
    photoWidth: 0,
    photoHeight: 0,
    removePhoto: false,
    files: [],
    removedFileIds: [],
    pendingFiles: [],
    isSaving: false,
  };
  let uploadCanceled = false;
  let isCloudConnected = false;
  let currentCloudBucket = '';
  const MAX_STAGED_FILES = 100;
  const MAX_COVER_BYTES = 8 * 1024 * 1024;
  const ALLOWED_CATEGORIES = new Set(['mod', 'xapk', 'apk', 'zip', 'lua']);
  const ALLOWED_YOUTUBE_HOSTS = new Set([
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'youtu.be',
    'youtube-nocookie.com',
    'www.youtube-nocookie.com',
  ]);

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
    return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function categoryLabel(cat) {
    const c = String(cat || '').trim().toLowerCase();
    if (c === 'xapk') return 'XAPK';
    if (c === 'apk') return 'APK';
    if (c === 'zip') return 'ZIP';
    if (c === 'lua') return 'LUA';
    return 'MOD';
  }

  function isValidYouTubeInput(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return true;
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
      return ALLOWED_YOUTUBE_HOSTS.has(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  function revokeUrlSafe(url) {
    if (url && typeof url === 'string' && url.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke error
      }
    }
  }

  function clearStagedFiles() {
    for (const item of stagedFiles) {
      revokeUrlSafe(item.photoPreviewUrl);
    }
    stagedFiles = [];
  }

  function isSafeHref(url) {
    const s = String(url || '').trim();
    if (!s) return false;
    if (s.startsWith('/') && !s.startsWith('//')) return true;
    try {
      const u = new URL(s);
      return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
      return false;
    }
  }

  function authHeaders(extra) {
    const h = Object.assign({ 'X-Requested-With': 'DarkRedAdmin' }, extra || {});
    if (adminToken) h['Authorization'] = 'Bearer ' + adminToken;
    return h;
  }

  let toastTimer = null;
  function showToast(msg, kind) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'toast is-visible' + (kind === 'ok' ? ' is-ok' : kind === 'err' ? ' is-err' : '');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      el.className = 'toast';
    }, 3000);
  }

  function setBanner(id, msg, kind) {
    const el = document.getElementById(id);
    if (!el) return;
    if (!msg) {
      el.textContent = '';
      el.className = 'banner';
      return;
    }
    el.textContent = msg;
    el.className = 'banner is-visible ' + (kind === 'ok' ? 'banner-ok' : kind === 'warn' ? 'banner-warn' : 'banner-err');
  }

  function showAuthGate(mode) {
    const topbar = document.getElementById('admin-topbar');
    const gate = document.getElementById('auth-gate');
    const dash = document.getElementById('admin-dashboard');
    const heading = document.getElementById('auth-heading');
    const subtitle = document.getElementById('auth-subtitle');
    const confirmWrap = document.getElementById('auth-confirm-wrap');
    const submitBtn = document.getElementById('auth-submit');
    const hint = document.getElementById('auth-hint');
    const passInput = document.getElementById('auth-password');

    topbar.hidden = true;
    gate.hidden = false;
    dash.hidden = true;

    authMode = mode === 'setup_required' ? 'setup' : 'login';

    if (authMode === 'setup') {
      heading.textContent = 'Create Admin Account';
      heading.classList.add('has-sub');
      subtitle.hidden = false;
      subtitle.textContent = 'Set up your admin email and password to lock this panel.';
      confirmWrap.hidden = false;
      submitBtn.textContent = 'Save Admin Account';
      passInput.setAttribute('autocomplete', 'new-password');
      hint.hidden = false;
      hint.textContent = 'Setting ADMIN_EMAIL and ADMIN_PASSWORD on Render will always override this setup account.';
    } else {
      heading.textContent = 'Admin Sign In';
      heading.classList.remove('has-sub');
      subtitle.hidden = true;
      subtitle.textContent = '';
      confirmWrap.hidden = true;
      submitBtn.textContent = 'Login Admin Panel';
      passInput.setAttribute('autocomplete', 'current-password');
      hint.hidden = true;
      hint.textContent = '';
    }
  }

  function pulseEl(el) {
    if (!el) return;
    el.classList.remove('count-pulse');
    void el.offsetWidth;
    el.classList.add('count-pulse');
  }

  function setTextWithPulse(el, nextValue) {
    if (!el) return;
    const text = String(nextValue);
    if (el.textContent !== text) {
      el.textContent = text;
      pulseEl(el);
    }
  }

  function closeAdminLiveStream() {
    if (adminEventSource) {
      try { adminEventSource.close(); } catch {}
      adminEventSource = null;
    }
    adminStreamSawDisconnect = false;
  }

  function openAdminLiveStream() {
    closeAdminLiveStream();
    if (typeof window.EventSource !== 'function') return;
    const stream = new window.EventSource('/api/admin/events');
    adminEventSource = stream;

    stream.addEventListener('counts', (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (!data) return;
        if (data.totalVisits !== undefined) {
          setTextWithPulse(document.getElementById('kpi-visits'), Number(data.totalVisits) || 0);
        }
        if (data.totalMods !== undefined) {
          setTextWithPulse(document.getElementById('kpi-mods'), Number(data.totalMods) || 0);
        }
        if (data.totalLoves !== undefined) {
          setTextWithPulse(document.getElementById('kpi-loves'), Number(data.totalLoves) || 0);
        }
        if (data.totalDownloads !== undefined) {
          setTextWithPulse(document.getElementById('kpi-downloads'), Number(data.totalDownloads) || 0);
        }
        if (data.modId) {
          const item = adminMods.find((m) => m.id === data.modId);
          if (item) {
            item.loveCount = Number(data.loveCount) || 0;
            item.downloadCount = Number(data.downloadCount) || 0;
          }
          const tbody = document.getElementById('admin-mods-tbody');
          const row = tbody ? Array.from(tbody.querySelectorAll('tr[data-mod-id]')).find((tr) => tr.getAttribute('data-mod-id') === data.modId) : null;
          if (row) {
            setTextWithPulse(row.querySelector('[data-col="loves"]'), Number(data.loveCount) || 0);
            setTextWithPulse(row.querySelector('[data-col="downloads"]'), Number(data.downloadCount) || 0);
          }
        }
      } catch {
        // Ignore malformed event payload
      }
    });

    stream.addEventListener('visit', (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (!data || data.totalVisits === undefined) return;
        setTextWithPulse(document.getElementById('kpi-visits'), Number(data.totalVisits) || 0);
      } catch {
        // Ignore malformed event payload
      }
    });

    stream.addEventListener('catalog', () => {
      if (isAdminUnlocked) void loadDashboardData();
    });

    stream.onopen = () => {
      if (adminStreamSawDisconnect) {
        adminStreamSawDisconnect = false;
        if (isAdminUnlocked) void loadDashboardData();
      }
    };

    stream.onerror = () => {
      adminStreamSawDisconnect = true;
    };
  }

  function showDashboard(email) {
    isAdminUnlocked = true;
    document.getElementById('admin-topbar').hidden = false;
    document.getElementById('auth-gate').hidden = true;
    document.getElementById('admin-dashboard').hidden = false;
    document.getElementById('admin-email-label').textContent = email || '';
    setBanner('auth-banner', '', '');
    openAdminLiveStream();
  }

  function forceLockout(message) {
    uploadCanceled = true;
    if (activeXhr) {
      const xhr = activeXhr;
      activeXhr = null;
      xhr.abort();
    }
    closeAdminLiveStream();
    isAdminUnlocked = false;
    isCloudConnected = false;
    currentCloudBucket = '';
    isUploading = false;
    adminToken = '';
    adminMods = [];
    if (window.DarkRedCropper && window.DarkRedCropper.close) {
      window.DarkRedCropper.close();
    }
    closeEditModal();
    clearStagedFiles();
    pendingDeleteId = '';
    resetProgressUi();
    renderStagedQueue();
    document.getElementById('auth-password').value = '';
    document.getElementById('auth-password-confirm').value = '';
    showAuthGate('login');
    if (message) setBanner('auth-banner', message, 'err');
  }

  function renderModsTable() {
    const tbody = document.getElementById('admin-mods-tbody');
    const q = adminSearch.trim().toLowerCase();
    const list = adminMods.filter((m) => {
      if (!q) return true;
      return [m.title, m.originalName, m.category, m.version, m.storage, m.owner].join(' ').toLowerCase().includes(q);
    });

    tbody.replaceChildren();

    if (list.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 8;
      td.style.textAlign = 'center';
      td.style.padding = '28px';
      td.style.color = 'var(--text-muted)';
      td.textContent = adminMods.length === 0
        ? 'No files uploaded yet. Upload an APK, ZIP, or mod above.'
        : 'No releases match your filter.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const m of list) {
      const tr = document.createElement('tr');
      tr.setAttribute('data-mod-id', m.id);

      const tdTitle = document.createElement('td');
      const titleDiv = document.createElement('div');
      titleDiv.className = 'mod-cell-title';
      titleDiv.textContent = m.title || m.originalName;
      const fileDiv = document.createElement('div');
      fileDiv.className = 'mod-cell-file';
      const fCount = Array.isArray(m.files) && m.files.length > 0 ? m.files.length : (Number(m.fileCount) || 1);
      const filePart = fCount > 1 ? fCount + ' files · ' + m.originalName : m.originalName;
      fileDiv.textContent = filePart + (m.owner ? ' · By ' + m.owner : '');
      tdTitle.appendChild(titleDiv);
      tdTitle.appendChild(fileDiv);
      tr.appendChild(tdTitle);

      const tdType = document.createElement('td');
      tdType.className = 'mono';
      tdType.textContent = categoryLabel(m.category);
      tr.appendChild(tdType);

      const tdVer = document.createElement('td');
      tdVer.className = 'mono';
      tdVer.textContent = 'v' + (m.version || '1.0');
      tr.appendChild(tdVer);

      const tdSize = document.createElement('td');
      tdSize.className = 'num';
      tdSize.textContent = formatBytes(m.sizeBytes);
      tr.appendChild(tdSize);

      const tdLoves = document.createElement('td');
      tdLoves.className = 'num';
      tdLoves.setAttribute('data-col', 'loves');
      tdLoves.textContent = String(Number(m.loveCount) || 0);
      tr.appendChild(tdLoves);

      const tdDls = document.createElement('td');
      tdDls.className = 'num';
      tdDls.setAttribute('data-col', 'downloads');
      tdDls.textContent = String(Number(m.downloadCount) || 0);
      tr.appendChild(tdDls);

      const tdStorage = document.createElement('td');
      tdStorage.className = 'mono';
      tdStorage.style.fontSize = '12px';
      tdStorage.style.color = 'var(--text-muted)';
      tdStorage.textContent = 'Native S3';
      tr.appendChild(tdStorage);

      const tdAct = document.createElement('td');
      tdAct.className = 'num';
      const actions = document.createElement('div');
      actions.className = 'row-actions';

      const shareBtn = document.createElement('a');
      shareBtn.className = 'btn btn-ghost';
      shareBtn.style.minHeight = '34px';
      shareBtn.style.padding = '6px 10px';
      shareBtn.href = isSafeHref(m.shareUrl) ? m.shareUrl : '#';
      shareBtn.textContent = 'Share';
      actions.appendChild(shareBtn);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost';
      copyBtn.style.minHeight = '34px';
      copyBtn.style.padding = '6px 10px';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', () => copyShareUrl(m.shareUrl));
      actions.appendChild(copyBtn);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn-secondary';
      editBtn.style.minHeight = '34px';
      editBtn.style.padding = '6px 10px';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => openEditModal(m));
      actions.appendChild(editBtn);

      if (pendingDeleteId === m.id) {
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'btn btn-primary';
        confirmBtn.style.minHeight = '34px';
        confirmBtn.style.padding = '6px 10px';
        confirmBtn.textContent = 'Confirm';
        confirmBtn.addEventListener('click', () => deleteMod(m.id));
        actions.appendChild(confirmBtn);

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-ghost';
        cancelBtn.style.minHeight = '34px';
        cancelBtn.style.padding = '6px 10px';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
          pendingDeleteId = '';
          renderModsTable();
        });
        actions.appendChild(cancelBtn);
      } else {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger';
        delBtn.style.minHeight = '34px';
        delBtn.style.padding = '6px 10px';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', () => {
          pendingDeleteId = m.id;
          renderModsTable();
        });
        actions.appendChild(delBtn);
      }

      tdAct.appendChild(actions);
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    }
  }

  async function copyShareUrl(sharePath) {
    try {
      const fullUrl = new URL(sharePath, window.location.origin).toString();
      await navigator.clipboard.writeText(fullUrl);
      showToast('Share link copied.', 'ok');
    } catch {
      showToast('Copy failed. Open Share page to copy URL.', 'err');
    }
  }

  async function loadDashboardData() {
    if (!isAdminUnlocked && !adminToken) return;
    try {
      const [statsRes, modsRes] = await Promise.all([
        fetch('/api/admin/stats', { credentials: 'same-origin', headers: authHeaders() }),
        fetch('/api/admin/mods', { credentials: 'same-origin', headers: authHeaders() }),
      ]);

      if (statsRes.status === 401 || modsRes.status === 401) {
        forceLockout('Your admin session expired. Please sign in again.');
        return;
      }

      const statsData = await statsRes.json();
      const modsData = await modsRes.json();

      if (statsRes.ok && statsData.ok) {
        const s = statsData.summary || {};
        document.getElementById('kpi-visits').textContent = String(Number(s.totalVisits) || 0);
        document.getElementById('kpi-mods').textContent = String(Number(s.totalMods) || 0);
        document.getElementById('kpi-loves').textContent = String(Number(s.totalLoves) || 0);
        document.getElementById('kpi-downloads').textContent = String(Number(s.totalDownloads) || 0);

        if (statsData.hostedUrl) {
          document.getElementById('hosted-url').value = statsData.hostedUrl;
        }
        const dbText = document.getElementById('db-status-text');
        isCloudConnected = Boolean(statsData.remote && statsData.remote.connected);
        currentCloudBucket = (statsData.remote && statsData.remote.bucket) || '';
        if (isCloudConnected) {
          dbText.textContent = 'Native S3 Connected: ' + (statsData.remote.projectName || 'DarkRed') + ' (bucket ' + (currentCloudBucket || 'default') + ')';
          dbText.className = 'db-state is-ok';
        } else if (statsData.hasDbUrl) {
          dbText.textContent = 'DarkRed Native S3 unreachable (' + ((statsData.remote && statsData.remote.error) || 'disconnected') + ') — uploads blocked (Render storage disabled).';
          dbText.className = 'db-state is-warn';
        } else {
          dbText.textContent = 'DarkRed Native S3 not connected. Enter DARKRED_DB_URL below — local Render storage is disabled.';
          dbText.className = 'db-state is-warn';
        }
      }

      if (modsRes.ok && modsData.ok) {
        adminMods = Array.isArray(modsData.mods) ? modsData.mods : [];
        renderModsTable();
      }
    } catch {
      setBanner('admin-banner', 'Unable to refresh admin data.', 'err');
    }
  }

  async function deleteMod(modId) {
    try {
      const res = await fetch('/api/admin/mods/' + encodeURIComponent(modId), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showToast(data.error || 'Delete failed.', 'err');
        return;
      }
      pendingDeleteId = '';
      showToast('Release removed from store.', 'ok');
      await loadDashboardData();
    } catch {
      showToast('Network error while deleting.', 'err');
    }
  }

  function detectClientCategory(fileName) {
    const lower = String(fileName || '').toLowerCase();
    if (lower.endsWith('.xapk')) return 'xapk';
    if (lower.endsWith('.apk') || lower.endsWith('.apks')) return 'apk';
    if (lower.endsWith('.zip') || lower.endsWith('.rar') || lower.endsWith('.7z') || lower.endsWith('.tar') || lower.endsWith('.gz')) return 'zip';
    if (lower.endsWith('.lua') || lower.endsWith('.luac')) return 'lua';
    return 'mod';
  }

  function defaultTitleFromFilename(fileName) {
    const base = String(fileName || '').split(/[\\/]/).pop() || 'Untitled Mod';
    return base.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || base;
  }

  function formatMb(bytes) {
    return ((Number(bytes) || 0) / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatSpeed(bps) {
    const v = Math.max(0, Number(bps) || 0);
    const mbps = v / (1024 * 1024);
    if (mbps >= 0.05) return mbps.toFixed(2) + ' MB/s';
    const kbps = v / 1024;
    if (kbps >= 1) return Math.round(kbps) + ' KB/s';
    return mbps.toFixed(2) + ' MB/s';
  }

  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return 'Calculating...';
    const s = Math.ceil(seconds);
    if (s <= 1) return 'Almost done';
    if (s < 60) return s + 's left';
    if (s < 3600) {
      const mins = Math.floor(s / 60);
      const rem = s % 60;
      return mins + 'm ' + String(rem).padStart(2, '0') + 's left';
    }
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    return hrs + 'h ' + String(mins).padStart(2, '0') + 'm left';
  }

  function resetProgressUi() {
    const wrap = document.getElementById('upload-progress-wrap');
    if (wrap) wrap.hidden = true;
    const fill = document.getElementById('progress-fill');
    if (fill) fill.style.transform = 'scaleX(0)';
    const track = document.getElementById('progress-track');
    if (track) track.setAttribute('aria-valuenow', '0');
    const pct = document.getElementById('progress-pct');
    if (pct) pct.textContent = '0%';
    const phase = document.getElementById('progress-phase');
    if (phase) phase.textContent = 'Uploading...';
    const speed = document.getElementById('progress-speed');
    if (speed) speed.textContent = '0.00 MB/s';
    const bytes = document.getElementById('progress-bytes');
    if (bytes) bytes.textContent = '0 B / 0 B';
    const eta = document.getElementById('progress-eta');
    if (eta) eta.textContent = 'Calculating...';
  }

  function updateProgressUi(opts) {
    const wrap = document.getElementById('upload-progress-wrap');
    if (wrap) wrap.hidden = false;
    const pctNum = Math.max(0, Math.min(100, Math.round(opts.percent || 0)));
    document.getElementById('progress-phase').textContent = opts.phase || 'Uploading...';
    document.getElementById('progress-pct').textContent = pctNum + '%';
    document.getElementById('progress-fill').style.transform = 'scaleX(' + (pctNum / 100).toFixed(4) + ')';
    document.getElementById('progress-track').setAttribute('aria-valuenow', String(pctNum));
    document.getElementById('progress-speed').textContent = formatSpeed(opts.speedBps);
    document.getElementById('progress-bytes').textContent = formatBytes(opts.loaded) + ' / ' + formatBytes(opts.total);
    document.getElementById('progress-eta').textContent = opts.etaText || 'Calculating...';
    document.getElementById('cancel-upload-btn').disabled = opts.phase === 'Saving release...';
  }

  function syncUploadModeUi() {
    document.querySelectorAll('[data-upload-mode]').forEach((btn) => {
      const mode = btn.getAttribute('data-upload-mode');
      const active = mode === uploadGroupMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.disabled = isUploading;
    });
  }

  function setUploadGroupMode(nextMode) {
    if (isUploading) return;
    const normalized = nextMode === 'separate' ? 'separate' : 'group';
    if (normalized === uploadGroupMode) {
      syncUploadModeUi();
      return;
    }
    uploadGroupMode = normalized;
    if (stagedFiles.length > 0) {
      if (uploadGroupMode === 'group' && stagedFiles.length > 1) {
        const first = stagedFiles[0];
        const mergedFiles = [];
        for (const rel of stagedFiles) {
          if (rel !== first) revokeUrlSafe(rel.photoPreviewUrl);
          for (const entry of rel.files) mergedFiles.push(entry);
        }
        first.files = mergedFiles;
        stagedFiles = [first];
      } else if (uploadGroupMode === 'separate') {
        const expanded = [];
        for (const rel of stagedFiles) {
          rel.files.forEach((entry, idx) => {
            if (idx === 0) {
              expanded.push({ ...rel, files: [entry] });
            } else {
              stagedSeq += 1;
              expanded.push({
                uid: String(stagedSeq),
                files: [entry],
                title: defaultTitleFromFilename(entry.file.name),
                version: rel.version || '1.0',
                category: detectClientCategory(entry.file.name),
                description: rel.description || '',
                owner: rel.owner || '',
                videoUrl: rel.videoUrl || '',
                photoFile: null,
                originalPhotoFile: null,
                photoPreviewUrl: '',
                photoWidth: 0,
                photoHeight: 0,
              });
            }
          });
        }
        stagedFiles = expanded;
      }
    }
    renderStagedQueue();
  }

  function renderStagedQueue() {
    const wrap = document.getElementById('staged-queue-wrap');
    const list = document.getElementById('staged-list');
    const summary = document.getElementById('staged-summary');
    const uploadBtn = document.getElementById('start-upload-btn');
    const clearBtn = document.getElementById('clear-queue-btn');
    const pickBtn = document.getElementById('pick-file-btn');
    const sampleXapkBtn = document.getElementById('sample-xapk-btn');
    const sampleApkBtn = document.getElementById('sample-apk-btn');
    const sampleZipBtn = document.getElementById('sample-zip-btn');
    const sampleLuaBtn = document.getElementById('sample-lua-btn');

    if (pickBtn) pickBtn.disabled = isUploading;
    if (sampleXapkBtn) sampleXapkBtn.disabled = isUploading;
    if (sampleApkBtn) sampleApkBtn.disabled = isUploading;
    if (sampleZipBtn) sampleZipBtn.disabled = isUploading;
    if (sampleLuaBtn) sampleLuaBtn.disabled = isUploading;
    syncUploadModeUi();

    if (!wrap || !list) return;
    if (stagedFiles.length === 0) {
      wrap.hidden = true;
      list.replaceChildren();
      return;
    }

    wrap.hidden = false;
    let totalBytes = 0;
    let totalFilesCount = 0;
    for (const item of stagedFiles) {
      for (const entry of item.files) {
        totalFilesCount += 1;
        totalBytes += Number(entry.file.size) || 0;
      }
    }
    const relWord = stagedFiles.length === 1 ? 'release' : 'releases';
    const fileWord = totalFilesCount === 1 ? 'file' : 'files';
    summary.textContent =
      stagedFiles.length + ' ' + relWord + ' · ' + totalFilesCount + ' ' + fileWord + ' · ' + formatBytes(totalBytes);
    uploadBtn.disabled = isUploading;
    uploadBtn.textContent = isUploading
      ? 'Uploading...'
      : 'Upload ' + stagedFiles.length + (stagedFiles.length === 1 ? ' Release' : ' Releases');
    clearBtn.disabled = isUploading;

    list.replaceChildren();
    for (const item of stagedFiles) {
      const row = document.createElement('div');
      row.className = 'staged-item';

      const itemBytes = item.files.reduce((sum, entry) => sum + (Number(entry.file.size) || 0), 0);
      const top = document.createElement('div');
      top.className = 'staged-item-top';

      const info = document.createElement('div');
      info.className = 'staged-file-info';
      const fn = document.createElement('div');
      fn.className = 'staged-filename';
      fn.textContent = item.files.length === 1
        ? item.files[0].file.name
        : item.files.length + ' files under one release';
      const fs = document.createElement('div');
      fs.className = 'staged-filesize';
      fs.textContent = formatBytes(itemBytes);
      info.appendChild(fn);
      info.appendChild(fs);

      const topActions = document.createElement('div');
      topActions.className = 'staged-top-actions';

      const addMoreInput = document.createElement('input');
      addMoreInput.type = 'file';
      addMoreInput.multiple = true;
      addMoreInput.accept = '.xapk,.apk,.zip,.lua,*/*';
      addMoreInput.hidden = true;
      addMoreInput.addEventListener('change', (e) => {
        if (e.target.files && e.target.files.length > 0) {
          stageFiles(e.target.files, item.uid);
        }
        e.target.value = '';
      });

      const addMoreBtn = document.createElement('button');
      addMoreBtn.type = 'button';
      addMoreBtn.className = 'btn btn-secondary';
      addMoreBtn.style.minHeight = '32px';
      addMoreBtn.style.padding = '4px 10px';
      addMoreBtn.textContent = '+ Add Files';
      addMoreBtn.disabled = isUploading;
      addMoreBtn.addEventListener('click', () => addMoreInput.click());

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-ghost';
      rmBtn.style.minHeight = '32px';
      rmBtn.style.padding = '4px 10px';
      rmBtn.textContent = 'Remove';
      rmBtn.disabled = isUploading;
      rmBtn.addEventListener('click', () => {
        revokeUrlSafe(item.photoPreviewUrl);
        stagedFiles = stagedFiles.filter((x) => x.uid !== item.uid);
        renderStagedQueue();
      });

      topActions.appendChild(addMoreInput);
      topActions.appendChild(addMoreBtn);
      topActions.appendChild(rmBtn);
      top.appendChild(info);
      top.appendChild(topActions);
      row.appendChild(top);

      // Attached files list inside this release (supports 2+ APKs even with identical filenames)
      const attachedWrap = document.createElement('div');
      attachedWrap.className = 'attached-files-list';
      item.files.forEach((entry, fIdx) => {
        const fileRow = document.createElement('div');
        fileRow.className = 'attached-file-row';

        const fileMeta = document.createElement('div');
        fileMeta.className = 'attached-file-meta';
        const fNameEl = document.createElement('div');
        fNameEl.className = 'attached-file-name mono';
        fNameEl.textContent = (fIdx + 1) + '. ' + entry.file.name;
        const fSizeEl = document.createElement('span');
        fSizeEl.className = 'attached-file-size mono tabular';
        fSizeEl.textContent = formatBytes(entry.file.size);
        fileMeta.appendChild(fNameEl);
        fileMeta.appendChild(fSizeEl);

        const controls = document.createElement('div');
        controls.className = 'attached-file-controls';

        const lblInput = document.createElement('input');
        lblInput.type = 'text';
        lblInput.className = 'input attached-label-input';
        lblInput.maxLength = 60;
        lblInput.value = entry.label || '';
        lblInput.placeholder = item.files.length > 1
          ? 'Button label (optional, e.g. 64-bit, Part ' + (fIdx + 1) + ')'
          : 'File label (optional)';
        lblInput.disabled = isUploading;
        lblInput.addEventListener('input', (e) => {
          entry.label = e.target.value;
        });

        const rmFileBtn = document.createElement('button');
        rmFileBtn.type = 'button';
        rmFileBtn.className = 'btn btn-ghost';
        rmFileBtn.style.minHeight = '34px';
        rmFileBtn.style.padding = '4px 10px';
        rmFileBtn.textContent = 'Remove';
        rmFileBtn.disabled = isUploading;
        rmFileBtn.addEventListener('click', () => {
          item.files = item.files.filter((x) => x.fid !== entry.fid);
          if (item.files.length === 0) {
            revokeUrlSafe(item.photoPreviewUrl);
            stagedFiles = stagedFiles.filter((x) => x.uid !== item.uid);
          }
          renderStagedQueue();
        });

        controls.appendChild(lblInput);
        controls.appendChild(rmFileBtn);
        fileRow.appendChild(fileMeta);
        fileRow.appendChild(controls);
        attachedWrap.appendChild(fileRow);
      });
      row.appendChild(attachedWrap);

      const fields = document.createElement('div');
      fields.className = 'staged-fields';

      const titleField = document.createElement('div');
      titleField.className = 'field';
      const titleLabel = document.createElement('label');
      titleLabel.className = 'field-label';
      titleLabel.setAttribute('for', 'st-title-' + item.uid);
      titleLabel.textContent = 'Mod Name';
      const titleInput = document.createElement('input');
      titleInput.id = 'st-title-' + item.uid;
      titleInput.className = 'input';
      titleInput.type = 'text';
      titleInput.maxLength = 120;
      titleInput.value = item.title;
      titleInput.placeholder = 'Enter display name';
      titleInput.disabled = isUploading;
      titleInput.addEventListener('input', (e) => {
        item.title = e.target.value;
      });
      titleField.appendChild(titleLabel);
      titleField.appendChild(titleInput);

      const verField = document.createElement('div');
      verField.className = 'field';
      const verLabel = document.createElement('label');
      verLabel.className = 'field-label';
      verLabel.setAttribute('for', 'st-ver-' + item.uid);
      verLabel.textContent = 'Version';
      const verInput = document.createElement('input');
      verInput.id = 'st-ver-' + item.uid;
      verInput.className = 'input mono';
      verInput.type = 'text';
      verInput.maxLength = 32;
      verInput.value = item.version;
      verInput.placeholder = '1.0';
      verInput.disabled = isUploading;
      verInput.addEventListener('input', (e) => {
        item.version = e.target.value;
      });
      verField.appendChild(verLabel);
      verField.appendChild(verInput);

      const catField = document.createElement('div');
      catField.className = 'field';
      const catLabel = document.createElement('label');
      catLabel.className = 'field-label';
      catLabel.setAttribute('for', 'st-cat-' + item.uid);
      catLabel.textContent = 'Category';
      const catSelect = document.createElement('select');
      catSelect.id = 'st-cat-' + item.uid;
      catSelect.className = 'select';
      catSelect.disabled = isUploading;
      [
        { value: 'mod', label: 'Mod File' },
        { value: 'xapk', label: 'XAPK' },
        { value: 'apk', label: 'APK' },
        { value: 'zip', label: 'ZIP Archive' },
        { value: 'lua', label: 'LUA Script' },
      ].forEach((optDef) => {
        const opt = document.createElement('option');
        opt.value = optDef.value;
        opt.textContent = optDef.label;
        if (item.category === optDef.value) opt.selected = true;
        catSelect.appendChild(opt);
      });
      catSelect.addEventListener('change', (e) => {
        item.category = e.target.value;
      });
      catField.appendChild(catLabel);
      catField.appendChild(catSelect);

      fields.appendChild(titleField);
      fields.appendChild(verField);
      fields.appendChild(catField);
      row.appendChild(fields);

      const descField = document.createElement('div');
      descField.className = 'field staged-desc-field';
      const descLabel = document.createElement('label');
      descLabel.className = 'field-label';
      descLabel.setAttribute('for', 'st-desc-' + item.uid);
      descLabel.textContent = 'Description';
      const descInput = document.createElement('input');
      descInput.id = 'st-desc-' + item.uid;
      descInput.className = 'input';
      descInput.type = 'text';
      descInput.maxLength = 240;
      descInput.value = item.description;
      descInput.placeholder = 'Brief notes shown on the Store card (optional)';
      descInput.disabled = isUploading;
      descInput.addEventListener('input', (e) => {
        item.description = e.target.value;
      });
      descField.appendChild(descLabel);
      descField.appendChild(descInput);
      row.appendChild(descField);

      const extraGrid = document.createElement('div');
      extraGrid.className = 'staged-extra-grid';

      const ownerField = document.createElement('div');
      ownerField.className = 'field';
      const ownerLabel = document.createElement('label');
      ownerLabel.className = 'field-label';
      ownerLabel.setAttribute('for', 'st-owner-' + item.uid);
      ownerLabel.textContent = 'By Owner';
      const ownerInput = document.createElement('input');
      ownerInput.id = 'st-owner-' + item.uid;
      ownerInput.className = 'input';
      ownerInput.type = 'text';
      ownerInput.maxLength = 60;
      ownerInput.value = item.owner || '';
      ownerInput.placeholder = 'Owner or uploader name (optional)';
      ownerInput.disabled = isUploading;
      ownerInput.addEventListener('input', (e) => {
        item.owner = e.target.value;
      });
      ownerField.appendChild(ownerLabel);
      ownerField.appendChild(ownerInput);

      const videoField = document.createElement('div');
      videoField.className = 'field';
      const videoLabel = document.createElement('label');
      videoLabel.className = 'field-label';
      videoLabel.setAttribute('for', 'st-video-' + item.uid);
      videoLabel.textContent = 'YouTube Video Link';
      const videoInput = document.createElement('input');
      videoInput.id = 'st-video-' + item.uid;
      videoInput.className = 'input mono';
      videoInput.type = 'url';
      videoInput.value = item.videoUrl || '';
      videoInput.placeholder = 'https://youtu.be/... (optional)';
      videoInput.disabled = isUploading;
      videoInput.addEventListener('input', (e) => {
        item.videoUrl = e.target.value;
      });
      videoField.appendChild(videoLabel);
      videoField.appendChild(videoInput);

      extraGrid.appendChild(ownerField);
      extraGrid.appendChild(videoField);
      row.appendChild(extraGrid);

      const photoField = document.createElement('div');
      photoField.className = 'field staged-desc-field';
      const photoLabel = document.createElement('span');
      photoLabel.className = 'field-label';
      photoLabel.textContent = 'Cover Photo';
      const photoRow = document.createElement('div');
      photoRow.className = 'photo-field-row';

      const previewBox = document.createElement('div');
      previewBox.className = 'photo-preview-box';
      if (item.photoPreviewUrl) {
        const img = document.createElement('img');
        img.className = 'photo-preview-img';
        img.src = item.photoPreviewUrl;
        img.alt = 'Cover preview for ' + item.title;
        previewBox.appendChild(img);
      } else {
        const empty = document.createElement('span');
        empty.className = 'photo-preview-empty';
        empty.textContent = 'No photo';
        previewBox.appendChild(empty);
      }

      const photoActions = document.createElement('div');
      photoActions.className = 'photo-field-actions';
      const photoInput = document.createElement('input');
      photoInput.type = 'file';
      photoInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
      photoInput.hidden = true;
      photoInput.disabled = isUploading;
      photoInput.addEventListener('change', (e) => {
        const picked = e.target.files && e.target.files[0];
        if (!picked) return;
        if (picked.size > MAX_COVER_BYTES) {
          showToast('Cover photo must be 8 MB or smaller.', 'err');
          photoInput.value = '';
          return;
        }
        if (!/^image\/(png|jpeg|webp|gif)$/i.test(picked.type || '')) {
          showToast('Choose a PNG, JPG, WebP, or GIF image.', 'err');
          photoInput.value = '';
          return;
        }
        photoInput.value = '';
        if (window.DarkRedCropper) {
          window.DarkRedCropper.open({
            source: picked,
            fileName: picked.name,
            mime: picked.type,
            onApply: (result) => {
              revokeUrlSafe(item.photoPreviewUrl);
              item.originalPhotoFile = picked;
              item.photoFile = result.file;
              item.photoPreviewUrl = result.previewUrl;
              item.photoWidth = result.width;
              item.photoHeight = result.height;
              renderStagedQueue();
            },
            onError: (msg) => showToast(msg, 'err'),
          });
        } else {
          revokeUrlSafe(item.photoPreviewUrl);
          item.originalPhotoFile = picked;
          item.photoFile = picked;
          item.photoPreviewUrl = URL.createObjectURL(picked);
          item.photoWidth = 0;
          item.photoHeight = 0;
          renderStagedQueue();
        }
      });

      const pickPhotoBtn = document.createElement('button');
      pickPhotoBtn.type = 'button';
      pickPhotoBtn.className = 'btn btn-secondary';
      pickPhotoBtn.style.minHeight = '36px';
      pickPhotoBtn.style.padding = '6px 12px';
      pickPhotoBtn.textContent = item.photoFile ? 'Change Photo' : 'Add Photo';
      pickPhotoBtn.disabled = isUploading;
      pickPhotoBtn.addEventListener('click', () => photoInput.click());

      photoActions.appendChild(photoInput);
      photoActions.appendChild(pickPhotoBtn);

      if (item.photoFile) {
        const cropPhotoBtn = document.createElement('button');
        cropPhotoBtn.type = 'button';
        cropPhotoBtn.className = 'btn btn-secondary';
        cropPhotoBtn.style.minHeight = '36px';
        cropPhotoBtn.style.padding = '6px 12px';
        cropPhotoBtn.textContent = 'Edit Photo';
        cropPhotoBtn.disabled = isUploading;
        cropPhotoBtn.addEventListener('click', () => {
          const src = item.originalPhotoFile || item.photoFile;
          if (!src || !window.DarkRedCropper) return;
          window.DarkRedCropper.open({
            source: src,
            fileName: src.name,
            mime: src.type,
            onApply: (result) => {
              revokeUrlSafe(item.photoPreviewUrl);
              item.photoFile = result.file;
              item.photoPreviewUrl = result.previewUrl;
              item.photoWidth = result.width;
              item.photoHeight = result.height;
              renderStagedQueue();
            },
            onError: (msg) => showToast(msg, 'err'),
          });
        });
        photoActions.appendChild(cropPhotoBtn);

        const rmPhotoBtn = document.createElement('button');
        rmPhotoBtn.type = 'button';
        rmPhotoBtn.className = 'btn btn-danger';
        rmPhotoBtn.style.minHeight = '36px';
        rmPhotoBtn.style.padding = '6px 12px';
        rmPhotoBtn.textContent = 'Remove';
        rmPhotoBtn.disabled = isUploading;
        rmPhotoBtn.addEventListener('click', () => {
          revokeUrlSafe(item.photoPreviewUrl);
          item.photoFile = null;
          item.originalPhotoFile = null;
          item.photoPreviewUrl = '';
          item.photoWidth = 0;
          item.photoHeight = 0;
          renderStagedQueue();
        });
        photoActions.appendChild(rmPhotoBtn);
      }

      const photoHint = document.createElement('span');
      photoHint.className = 'photo-hint';
      if (item.photoFile) {
        const dimText = item.photoWidth > 0 && item.photoHeight > 0
          ? ' · ' + item.photoWidth + ' × ' + item.photoHeight + ' px'
          : '';
        photoHint.textContent = item.photoFile.name + dimText;
      } else {
        photoHint.textContent = 'PNG, JPG, WebP, or GIF (optional, max 8 MB)';
      }
      photoActions.appendChild(photoHint);

      photoRow.appendChild(previewBox);
      photoRow.appendChild(photoActions);
      photoField.appendChild(photoLabel);
      photoField.appendChild(photoRow);
      row.appendChild(photoField);

      list.appendChild(row);
    }
  }

  function countTotalStagedFiles() {
    let total = 0;
    for (const rel of stagedFiles) total += rel.files.length;
    return total;
  }

  function stageFiles(fileList, targetReleaseUid) {
    if (isUploading) {
      showToast('Wait for the active upload to finish or cancel it first.', 'err');
      return;
    }
    if (!fileList || fileList.length === 0) return;
    let added = 0;
    let skippedLimit = false;
    let targetRelease = targetReleaseUid
      ? stagedFiles.find((x) => x.uid === targetReleaseUid) || null
      : null;

    if (!targetRelease && uploadGroupMode === 'group' && stagedFiles.length > 0) {
      targetRelease = stagedFiles[0];
    }

    for (const f of fileList) {
      if (countTotalStagedFiles() >= MAX_STAGED_FILES) {
        skippedLimit = true;
        break;
      }
      stagedFileSeq += 1;
      const entry = {
        fid: String(stagedFileSeq),
        file: f,
        label: '',
      };

      if (targetRelease) {
        targetRelease.files.push(entry);
      } else if (uploadGroupMode === 'group') {
        stagedSeq += 1;
        targetRelease = {
          uid: String(stagedSeq),
          files: [entry],
          title: defaultTitleFromFilename(f.name),
          version: '1.0',
          category: detectClientCategory(f.name),
          description: '',
          owner: '',
          videoUrl: '',
          photoFile: null,
          originalPhotoFile: null,
          photoPreviewUrl: '',
          photoWidth: 0,
          photoHeight: 0,
        };
        stagedFiles.push(targetRelease);
      } else {
        stagedSeq += 1;
        stagedFiles.push({
          uid: String(stagedSeq),
          files: [entry],
          title: defaultTitleFromFilename(f.name),
          version: '1.0',
          category: detectClientCategory(f.name),
          description: '',
          owner: '',
          videoUrl: '',
          photoFile: null,
          originalPhotoFile: null,
          photoPreviewUrl: '',
          photoWidth: 0,
          photoHeight: 0,
        });
      }
      added += 1;
    }
    const picker = document.getElementById('file-picker');
    if (picker) picker.value = '';
    if (added > 0) {
      setBanner('admin-banner', '', '');
      renderStagedQueue();
      showToast(
        added + (added === 1 ? ' file staged. Edit details then click Upload.' : ' files staged. Edit details then click Upload.'),
        'ok'
      );
    }
    if (skippedLimit) {
      showToast('Maximum ' + MAX_STAGED_FILES + ' files per batch.', 'err');
    }
  }

  function stageSample(ext) {
    const bodyText =
      ext === 'lua'
        ? '-- DarkRed MediaFire Sample LUA\nprint("Loaded ' + new Date().toISOString() + '")\n'
        : 'PK\x03\x04DarkRed MediaFire Sample ' + ext.toUpperCase() + '\nCreated ' + new Date().toISOString();
    const bytes = new TextEncoder().encode(bodyText);
    const name = 'darkred-sample-' + Date.now() + '.' + ext;
    const type =
      ext === 'apk'
        ? 'application/vnd.android.package-archive'
        : ext === 'lua'
          ? 'text/x-lua'
          : 'application/zip';
    const file = new File([bytes], name, { type });
    stageFiles([file]);
  }

  function cancelActiveUpload() {
    uploadCanceled = true;
    if (activeXhr) {
      const xhr = activeXhr;
      activeXhr = null;
      xhr.abort();
    }
    isUploading = false;
    resetProgressUi();
    renderStagedQueue();
    setBanner('admin-banner', 'Upload canceled. Your staged files and edits are still ready.', 'warn');
  }

  function makeUniqueS3Prefix(folder) {
    const rand = Math.random().toString(36).slice(2, 8);
    return folder + '/' + Date.now().toString(36) + '-' + rand;
  }

  function streamFileToCloudS3({ file, endpoint, prefixFolder, onProgress, onFinalizing }) {
    return new Promise((resolve, reject) => {
      if (uploadCanceled) {
        resolve({ canceled: true });
        return;
      }
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('POST', endpoint);
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-Requested-With', 'DarkRedAdmin');
      if (adminToken) {
        xhr.setRequestHeader('Authorization', 'Bearer ' + adminToken);
      }

      const fileSize = Number(file.size) || 0;
      let finalizingNotified = false;

      xhr.upload.addEventListener('progress', (event) => {
        if (activeXhr !== xhr) return;
        const loaded = event.lengthComputable && event.total > 0
          ? Math.min(fileSize, Math.round((event.loaded / event.total) * fileSize))
          : Math.min(fileSize, event.loaded || 0);
        if (typeof onProgress === 'function') onProgress(loaded);
        if (event.lengthComputable && event.loaded >= event.total && !finalizingNotified) {
          finalizingNotified = true;
          if (typeof onFinalizing === 'function') onFinalizing();
        }
      });

      xhr.addEventListener('load', () => {
        if (activeXhr === xhr) activeXhr = null;
        if (xhr.status === 401) {
          forceLockout('Your admin session expired.');
          resolve({ unauthorized: true });
          return;
        }
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          data = {};
        }
        if (xhr.status < 200 || xhr.status >= 300 || !data.ok) {
          reject(new Error(data.error || 'DarkRed Native S3 upload failed (HTTP ' + xhr.status + ').'));
          return;
        }
        if (typeof onProgress === 'function') onProgress(fileSize);
        resolve({ ok: true, data });
      });

      xhr.addEventListener('error', () => {
        if (activeXhr === xhr) activeXhr = null;
        reject(new Error('NETWORK_ERROR'));
      });

      xhr.addEventListener('abort', () => {
        if (activeXhr === xhr) activeXhr = null;
        resolve({ canceled: true });
      });

      const form = new FormData();
      // Append unique prefix BEFORE file so identical filenames never collide in Native S3
      form.append('prefix', makeUniqueS3Prefix(prefixFolder));
      form.append('siteName', 'DarkRed MediaFire');
      form.append('files', file, file.name);
      xhr.send(form);
    });
  }

  async function startStagedUpload() {
    if (isUploading) return;
    if (stagedFiles.length === 0) {
      setBanner('admin-banner', 'Select at least one file to stage before uploading.', 'err');
      return;
    }
    if (!isCloudConnected) {
      setBanner(
        'admin-banner',
        'DarkRed Cloud Native S3 (DARKRED_DB_URL) is not connected. Connect your cloud bucket before uploading — local Render storage is disabled.',
        'err'
      );
      return;
    }

    for (const item of stagedFiles) {
      if (!Array.isArray(item.files) || item.files.length === 0) continue;
      if (!String(item.title || '').trim()) {
        item.title = defaultTitleFromFilename(item.files[0].file.name);
      }
      if (!String(item.version || '').trim()) {
        item.version = '1.0';
      }
      if (!isValidYouTubeInput(item.videoUrl)) {
        setBanner('admin-banner', 'Invalid YouTube link for "' + item.title + '". Use youtube.com or youtu.be.', 'err');
        return;
      }
    }

    let totalFileBytes = 0;
    let totalFilesCount = 0;
    for (const item of stagedFiles) {
      for (const entry of item.files) {
        totalFilesCount += 1;
        totalFileBytes += Number(entry.file.size) || 0;
      }
      if (item.photoFile) totalFileBytes += Number(item.photoFile.size) || 0;
    }

    uploadCanceled = false;
    isUploading = true;
    setBanner('admin-banner', '', '');
    renderStagedQueue();

    const startedAt = performance.now();
    let lastSampleTime = startedAt;
    let lastSampleBytes = 0;
    let smoothedSpeedBps = 0;
    let uploadedBeforeCurrentFile = 0;
    let uploadedReleases = 0;
    let uploadedFilesDone = 0;

    const reportProgress = (loadedBytes, phaseText, forceFinishing) => {
      const now = performance.now();
      const total = Math.max(totalFileBytes, loadedBytes);
      const dtSec = Math.max((now - lastSampleTime) / 1000, 0.001);

      if (now - lastSampleTime >= 120 || loadedBytes >= total) {
        const instantSpeed = (loadedBytes - lastSampleBytes) / dtSec;
        if (instantSpeed >= 0) {
          smoothedSpeedBps = smoothedSpeedBps === 0 ? instantSpeed : (smoothedSpeedBps * 0.65 + instantSpeed * 0.35);
        }
        lastSampleTime = now;
        lastSampleBytes = loadedBytes;
      }

      const elapsedSec = Math.max((now - startedAt) / 1000, 0.001);
      const effectiveSpeed = smoothedSpeedBps > 0 ? smoothedSpeedBps : loadedBytes / elapsedSec;
      const percent = total > 0 ? (loadedBytes / total) * 100 : 0;
      const remainingBytes = Math.max(0, total - loadedBytes);

      updateProgressUi({
        phase: phaseText,
        percent,
        speedBps: effectiveSpeed,
        loaded: loadedBytes,
        total,
        etaText: forceFinishing
          ? 'Confirming in Native S3...'
          : formatEta(effectiveSpeed > 0 ? remainingBytes / effectiveSpeed : Infinity),
      });
    };

    updateProgressUi({
      phase: 'Connecting stream to DarkRed Native S3...',
      percent: 0,
      speedBps: 0,
      loaded: 0,
      total: totalFileBytes,
      etaText: 'Calculating...',
    });

    try {
      for (let i = 0; i < stagedFiles.length; i += 1) {
        if (uploadCanceled) return;
        const item = stagedFiles[i];
        if (!Array.isArray(item.files) || item.files.length === 0) continue;

        let uploadedPhotoUrl = '';
        if (item.photoFile) {
          const coverPhase = 'Streaming cover photo to Native S3...';
          const coverRes = await streamFileToCloudS3({
            file: item.photoFile,
            endpoint: '/api/cloud/upload-cover',
            prefixFolder: 'mediafire-covers',
            onProgress: (bytesInFile) => {
              reportProgress(uploadedBeforeCurrentFile + bytesInFile, coverPhase, false);
            },
            onFinalizing: () => {
              reportProgress(uploadedBeforeCurrentFile + (Number(item.photoFile.size) || 0), 'Confirming cover in Native S3...', true);
            },
          });
          if (!coverRes || coverRes.unauthorized || coverRes.canceled) return;
          uploadedPhotoUrl = coverRes.data && coverRes.data.photoUrl ? String(coverRes.data.photoUrl) : '';
          uploadedBeforeCurrentFile += Number(item.photoFile.size) || 0;
        }

        let primaryCloudFile = null;
        let primaryOriginalName = '';
        let primaryLabel = '';
        const attachments = [];

        for (let fIdx = 0; fIdx < item.files.length; fIdx += 1) {
          if (uploadCanceled) return;
          const entry = item.files[fIdx];
          const file = entry.file;
          const globalIndex = uploadedFilesDone + 1;
          const fileLabel = totalFilesCount > 1
            ? 'Streaming file ' + globalIndex + '/' + totalFilesCount + ' to Native S3: ' + file.name
            : 'Streaming ' + item.title + ' to Native S3...';

          const streamRes = await streamFileToCloudS3({
            file,
            endpoint: '/api/cloud/upload-file',
            prefixFolder: 'mediafire-render',
            onProgress: (bytesInFile) => {
              reportProgress(uploadedBeforeCurrentFile + bytesInFile, fileLabel, false);
            },
            onFinalizing: () => {
              reportProgress(uploadedBeforeCurrentFile + (Number(file.size) || 0), 'Confirming in Native S3...', true);
            },
          });

          if (!streamRes || streamRes.unauthorized || streamRes.canceled) return;
          const cloudFile = streamRes.data && streamRes.data.file ? streamRes.data.file : null;
          if (!cloudFile || !cloudFile.id) {
            throw new Error('DarkRed Native S3 did not return a file ID for "' + file.name + '".');
          }

          if (fIdx === 0) {
            primaryCloudFile = cloudFile;
            primaryOriginalName = file.name;
            primaryLabel = String(entry.label || '').trim();
          } else {
            attachments.push({
              remoteId: cloudFile.id,
              originalName: file.name,
              label: String(entry.label || '').trim(),
              sizeBytes: Number(file.size) || Number(cloudFile.sizeBytes) || 0,
              sha256: cloudFile.sha256 || '',
              uploadedAt: cloudFile.uploadedAt || new Date().toISOString(),
            });
          }

          uploadedBeforeCurrentFile += Number(file.size) || 0;
          uploadedFilesDone += 1;
        }

        if (uploadCanceled) return;
        reportProgress(uploadedBeforeCurrentFile, 'Saving release...', true);

        const commitRes = await fetch('/api/admin/releases', {
          method: 'POST',
          credentials: 'same-origin',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            primaryRemoteId: primaryCloudFile.id,
            originalName: primaryOriginalName,
            title: String(item.title || '').trim(),
            version: String(item.version || '1.0').trim(),
            category: String(item.category || 'mod').trim(),
            description: String(item.description || '').trim(),
            owner: String(item.owner || '').trim(),
            videoUrl: String(item.videoUrl || '').trim(),
            primaryLabel,
            photoUrl: uploadedPhotoUrl,
            photoWidth: uploadedPhotoUrl ? (Number(item.photoWidth) || 0) : 0,
            photoHeight: uploadedPhotoUrl ? (Number(item.photoHeight) || 0) : 0,
            attachments,
          }),
        });
        if (commitRes.status === 401) {
          forceLockout('Your admin session expired.');
          return;
        }
        const commitData = await commitRes.json().catch(() => ({}));
        if (!commitRes.ok || !commitData.ok) {
          throw new Error(commitData.error || 'Failed to save release "' + item.title + '" to DarkRed Cloud DB.');
        }

        uploadedReleases += 1;
      }

      if (uploadCanceled) return;
      const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.01);
      const avgSpeedBps = totalFileBytes / elapsedSec;
      isUploading = false;
      clearStagedFiles();
      resetProgressUi();
      renderStagedQueue();
      const summaryLabel =
        uploadedFilesDone > uploadedReleases
          ? uploadedReleases + (uploadedReleases === 1 ? ' release' : ' releases') + ' (' + uploadedFilesDone + ' files)'
          : uploadedReleases + (uploadedReleases === 1 ? ' release' : ' releases');
      setBanner(
        'admin-banner',
        'Uploaded ' + summaryLabel + ' directly to DarkRed Native S3 (avg ' + formatSpeed(avgSpeedBps) + ').',
        'ok'
      );
      showToast('Uploaded to DarkRed Native S3!', 'ok');
      await loadDashboardData();
    } catch (err) {
      if (uploadCanceled) return;
      isUploading = false;
      resetProgressUi();
      renderStagedQueue();
      setBanner(
        'admin-banner',
        err instanceof Error && err.message && err.message !== 'NETWORK_ERROR'
          ? err.message
          : 'DarkRed Native S3 upload failed. Nothing was saved to Render — check connection and retry.',
        'err'
      );
    }
  }

  async function handleAuthSubmit(e) {
    e.preventDefault();
    const email = document.getElementById('auth-email').value.trim();
    const password = document.getElementById('auth-password').value;
    const confirmPass = document.getElementById('auth-password-confirm').value;
    const submitBtn = document.getElementById('auth-submit');

    if (!email || !password) {
      setBanner('auth-banner', 'Email and password are required.', 'err');
      return;
    }
    if (authMode === 'setup') {
      if (password.length < 8) {
        setBanner('auth-banner', 'Password must be at least 8 characters.', 'err');
        return;
      }
      if (password !== confirmPass) {
        setBanner('auth-banner', 'Passwords do not match.', 'err');
        return;
      }
    }

    submitBtn.disabled = true;
    setBanner('auth-banner', '', '');
    try {
      const endpoint = authMode === 'setup' ? '/api/admin/setup' : '/api/admin/login';
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'DarkRedAdmin' },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBanner('auth-banner', data.error || 'Authentication failed.', 'err');
        return;
      }
      adminToken = data.token || '';
      document.getElementById('auth-password').value = '';
      document.getElementById('auth-password-confirm').value = '';
      showDashboard(data.email || email);
      await loadDashboardData();
      showToast(authMode === 'setup' ? 'Admin account created and unlocked.' : 'Signed in to Admin Panel.', 'ok');
    } catch {
      setBanner('auth-banner', 'Network error while signing in.', 'err');
    } finally {
      submitBtn.disabled = false;
    }
  }

  async function handleLogout() {
    try {
      await fetch('/api/admin/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders(),
      });
    } catch {
      // Proceed with client lockout
    }
    forceLockout('');
    showToast('Signed out.', 'ok');
  }

  async function handleConnectDb(e) {
    e.preventDefault();
    const hostedUrl = document.getElementById('hosted-url').value.trim();
    const dbUrl = document.getElementById('db-url').value.trim();
    const btn = document.getElementById('connect-btn');

    if (!hostedUrl || !dbUrl) {
      setBanner('admin-banner', 'Enter both DARKRED_HOSTED_URL and DARKRED_DB_URL.', 'err');
      return;
    }

    btn.disabled = true;
    try {
      const res = await fetch('/api/connect', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ hostedUrl, dbUrl }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBanner('admin-banner', data.error || 'Database connect failed.', 'err');
        return;
      }
      document.getElementById('db-url').value = '';
      setBanner('admin-banner', 'Connected to ' + (data.projectName || 'DarkRed') + ' (bucket ' + (data.bucket || 'default') + ').', 'ok');
      await loadDashboardData();
    } catch {
      setBanner('admin-banner', 'Network error while connecting database.', 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function bootstrapAuth() {
    try {
      const res = await fetch('/api/admin/auth-state', {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (data.authenticated) {
        showDashboard(data.email || '');
        await loadDashboardData();
      } else {
        showAuthGate(data.mode || 'login');
      }
    } catch {
      showAuthGate('login');
      setBanner('auth-banner', 'Unable to reach authentication server.', 'err');
    }
  }

  document.getElementById('auth-form').addEventListener('submit', handleAuthSubmit);
  document.getElementById('signout-btn').addEventListener('click', handleLogout);
  document.getElementById('top-auth-btn').addEventListener('click', handleLogout);
  document.getElementById('refresh-admin-btn').addEventListener('click', loadDashboardData);
  document.getElementById('connect-form').addEventListener('submit', handleConnectDb);

  function updateEditPhotoPreview() {
    const img = document.getElementById('edit-photo-preview');
    const empty = document.getElementById('edit-photo-empty');
    const rmBtn = document.getElementById('edit-remove-photo-btn');
    const cropBtn = document.getElementById('edit-crop-photo-btn');
    const hint = document.getElementById('edit-photo-hint');
    const activeSrc = editState.previewUrl || (!editState.removePhoto ? editState.existingPhotoUrl : '');
    if (activeSrc) {
      img.src = activeSrc;
      img.hidden = false;
      empty.hidden = true;
      rmBtn.hidden = false;
      if (cropBtn) cropBtn.hidden = false;
      if (hint) {
        const w = editState.photoFile ? editState.photoWidth : editState.existingPhotoWidth;
        const h = editState.photoFile ? editState.photoHeight : editState.existingPhotoHeight;
        const dimText = w > 0 && h > 0 ? ' · ' + w + ' × ' + h + ' px' : '';
        hint.textContent = (editState.photoFile ? editState.photoFile.name : 'Current cover photo') + dimText;
      }
    } else {
      img.removeAttribute('src');
      img.hidden = true;
      empty.hidden = false;
      rmBtn.hidden = true;
      if (cropBtn) cropBtn.hidden = true;
      if (hint) hint.textContent = 'PNG, JPG, WebP, or GIF (max 8 MB)';
    }
  }

  function setEditProgressUi(visible, phaseText, pct) {
    const wrap = document.getElementById('edit-upload-progress');
    if (!wrap) return;
    wrap.hidden = !visible;
    const clamped = Math.max(0, Math.min(100, Math.round(pct || 0)));
    const phaseEl = document.getElementById('edit-progress-phase');
    const pctEl = document.getElementById('edit-progress-pct');
    const fillEl = document.getElementById('edit-progress-fill');
    if (phaseEl) phaseEl.textContent = phaseText || 'Uploading file...';
    if (pctEl) pctEl.textContent = clamped + '%';
    if (fillEl) fillEl.style.transform = 'scaleX(' + (clamped / 100).toFixed(4) + ')';
  }

  function renderEditFilesList() {
    const listEl = document.getElementById('edit-files-list');
    const countEl = document.getElementById('edit-files-count');
    const addBtn = document.getElementById('edit-add-files-btn');
    if (!listEl) return;

    const removedSet = new Set(editState.removedFileIds);
    const activeExisting = editState.files.filter((f) => !removedSet.has(f.id));
    const totalActive = activeExisting.length + editState.pendingFiles.length;
    if (countEl) countEl.textContent = String(totalActive);
    if (addBtn) addBtn.disabled = editState.isSaving;

    listEl.replaceChildren();
    let idx = 0;

    for (const f of activeExisting) {
      idx += 1;
      const row = document.createElement('div');
      row.className = 'attached-file-row';

      const meta = document.createElement('div');
      meta.className = 'attached-file-meta';
      const nameEl = document.createElement('div');
      nameEl.className = 'attached-file-name mono';
      nameEl.textContent = idx + '. ' + f.originalName;
      const sizeEl = document.createElement('span');
      sizeEl.className = 'attached-file-size mono tabular';
      sizeEl.textContent = formatBytes(f.sizeBytes);
      meta.appendChild(nameEl);
      meta.appendChild(sizeEl);

      const controls = document.createElement('div');
      controls.className = 'attached-file-controls';

      const lblInput = document.createElement('input');
      lblInput.type = 'text';
      lblInput.className = 'input attached-label-input';
      lblInput.maxLength = 60;
      lblInput.value = f.label || '';
      lblInput.placeholder = totalActive > 1 ? 'Button label (optional)' : 'File label (optional)';
      lblInput.disabled = editState.isSaving;
      lblInput.addEventListener('input', (e) => {
        f.label = e.target.value;
      });

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-ghost';
      rmBtn.style.minHeight = '34px';
      rmBtn.style.padding = '4px 10px';
      rmBtn.textContent = 'Remove';
      rmBtn.disabled = editState.isSaving || totalActive <= 1;
      if (totalActive <= 1) rmBtn.title = 'A release must keep at least one file';
      rmBtn.addEventListener('click', () => {
        if (totalActive <= 1) return;
        editState.removedFileIds.push(f.id);
        renderEditFilesList();
      });

      controls.appendChild(lblInput);
      controls.appendChild(rmBtn);
      row.appendChild(meta);
      row.appendChild(controls);
      listEl.appendChild(row);
    }

    for (const pf of editState.pendingFiles) {
      idx += 1;
      const row = document.createElement('div');
      row.className = 'attached-file-row is-pending';

      const meta = document.createElement('div');
      meta.className = 'attached-file-meta';
      const nameEl = document.createElement('div');
      nameEl.className = 'attached-file-name mono';
      nameEl.textContent = idx + '. ' + pf.file.name + ' (new)';
      const sizeEl = document.createElement('span');
      sizeEl.className = 'attached-file-size mono tabular';
      sizeEl.textContent = formatBytes(pf.file.size);
      meta.appendChild(nameEl);
      meta.appendChild(sizeEl);

      const controls = document.createElement('div');
      controls.className = 'attached-file-controls';

      const lblInput = document.createElement('input');
      lblInput.type = 'text';
      lblInput.className = 'input attached-label-input';
      lblInput.maxLength = 60;
      lblInput.value = pf.label || '';
      lblInput.placeholder = 'Button label (optional)';
      lblInput.disabled = editState.isSaving;
      lblInput.addEventListener('input', (e) => {
        pf.label = e.target.value;
      });

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-ghost';
      rmBtn.style.minHeight = '34px';
      rmBtn.style.padding = '4px 10px';
      rmBtn.textContent = 'Remove';
      rmBtn.disabled = editState.isSaving || totalActive <= 1;
      rmBtn.addEventListener('click', () => {
        if (totalActive <= 1) return;
        editState.pendingFiles = editState.pendingFiles.filter((x) => x.fid !== pf.fid);
        renderEditFilesList();
      });

      controls.appendChild(lblInput);
      controls.appendChild(rmBtn);
      row.appendChild(meta);
      row.appendChild(controls);
      listEl.appendChild(row);
    }
  }

  function openEditModal(mod) {
    revokeUrlSafe(editState.previewUrl);
    const modFiles = Array.isArray(mod.files) && mod.files.length > 0
      ? mod.files.map((f) => ({
          id: String(f.id),
          originalName: String(f.originalName || mod.originalName || mod.id),
          label: String(f.label || ''),
          sizeBytes: Number(f.sizeBytes) || 0,
        }))
      : [{
          id: 'primary',
          originalName: String(mod.originalName || mod.id),
          label: '',
          sizeBytes: Number(mod.sizeBytes) || 0,
        }];
    editState = {
      modId: mod.id,
      photoFile: null,
      originalPhotoFile: null,
      previewUrl: '',
      existingPhotoUrl: mod.photoUrl || '',
      existingPhotoWidth: Number(mod.photoWidth) || 0,
      existingPhotoHeight: Number(mod.photoHeight) || 0,
      photoWidth: 0,
      photoHeight: 0,
      removePhoto: false,
      files: modFiles,
      removedFileIds: [],
      pendingFiles: [],
      isSaving: false,
    };
    document.getElementById('edit-modal-file').textContent =
      modFiles.length > 1 ? modFiles.length + ' files attached' : (mod.originalName || mod.id);
    document.getElementById('edit-title').value = mod.title || '';
    document.getElementById('edit-version').value = mod.version || '1.0';
    const normalizedCat = String(mod.category || 'mod').trim().toLowerCase();
    document.getElementById('edit-category').value = ALLOWED_CATEGORIES.has(normalizedCat) ? normalizedCat : 'mod';
    document.getElementById('edit-owner').value = mod.owner || '';
    document.getElementById('edit-video-url').value = mod.videoUrl || '';
    document.getElementById('edit-description').value = mod.description || '';
    document.getElementById('edit-photo-input').value = '';
    const addFilesInput = document.getElementById('edit-add-files-input');
    if (addFilesInput) addFilesInput.value = '';
    setBanner('edit-banner', '', '');
    setEditProgressUi(false, '', 0);
    updateEditPhotoPreview();
    renderEditFilesList();
    document.getElementById('edit-modal').hidden = false;
    document.getElementById('edit-title').focus();
  }

  function closeEditModal() {
    if (editState.isSaving) return;
    revokeUrlSafe(editState.previewUrl);
    editState = {
      modId: '',
      photoFile: null,
      originalPhotoFile: null,
      previewUrl: '',
      existingPhotoUrl: '',
      existingPhotoWidth: 0,
      existingPhotoHeight: 0,
      photoWidth: 0,
      photoHeight: 0,
      removePhoto: false,
      files: [],
      removedFileIds: [],
      pendingFiles: [],
      isSaving: false,
    };
    const modal = document.getElementById('edit-modal');
    if (modal) modal.hidden = true;
    const input = document.getElementById('edit-photo-input');
    if (input) input.value = '';
    const addFilesInput = document.getElementById('edit-add-files-input');
    if (addFilesInput) addFilesInput.value = '';
    setEditProgressUi(false, '', 0);
    setBanner('edit-banner', '', '');
  }

  async function handleEditSubmit(e) {
    e.preventDefault();
    if (!editState.modId || editState.isSaving) return;

    if (!isCloudConnected) {
      setBanner('edit-banner', 'DarkRed Cloud Native S3 (DARKRED_DB_URL) is not connected. Connect before saving.', 'err');
      return;
    }

    const title = document.getElementById('edit-title').value.trim();
    const version = document.getElementById('edit-version').value.trim() || '1.0';
    const category = document.getElementById('edit-category').value;
    const owner = document.getElementById('edit-owner').value.trim();
    const videoUrl = document.getElementById('edit-video-url').value.trim();
    const description = document.getElementById('edit-description').value.trim();

    if (!title) {
      setBanner('edit-banner', 'Enter a release name.', 'err');
      return;
    }
    if (!isValidYouTubeInput(videoUrl)) {
      setBanner('edit-banner', 'Enter a valid YouTube link (youtube.com or youtu.be).', 'err');
      return;
    }

    const removedSet = new Set(editState.removedFileIds);
    const remainingExisting = editState.files.filter((f) => !removedSet.has(f.id));
    if (remainingExisting.length + editState.pendingFiles.length === 0) {
      setBanner('edit-banner', 'A release must keep at least one file.', 'err');
      return;
    }

    const saveBtn = document.getElementById('edit-save-btn');
    const cancelBtn = document.getElementById('edit-cancel-btn');
    const closeBtn = document.getElementById('edit-close-btn');
    editState.isSaving = true;
    saveBtn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;
    if (closeBtn) closeBtn.disabled = true;
    renderEditFilesList();
    setBanner('edit-banner', '', '');

    try {
      uploadCanceled = false;

      // 1. Stream any newly added files directly to DarkRed Native S3 & attach in Cloud DB
      if (editState.pendingFiles.length > 0) {
        const totalPendingBytes = editState.pendingFiles.reduce((s, pf) => s + (Number(pf.file.size) || 0), 0);
        let uploadedPendingBytes = 0;
        const pendingCopy = [...editState.pendingFiles];

        for (let i = 0; i < pendingCopy.length; i += 1) {
          const pf = pendingCopy[i];
          const phase = 'Streaming file ' + (i + 1) + '/' + pendingCopy.length + ' to Native S3: ' + pf.file.name;
          setEditProgressUi(true, phase, totalPendingBytes > 0 ? (uploadedPendingBytes / totalPendingBytes) * 100 : 0);

          const streamRes = await streamFileToCloudS3({
            file: pf.file,
            endpoint: '/api/cloud/upload-file',
            prefixFolder: 'mediafire-render',
            onProgress: (bytesInFile) => {
              const pct = totalPendingBytes > 0 ? ((uploadedPendingBytes + bytesInFile) / totalPendingBytes) * 100 : 100;
              setEditProgressUi(true, phase, pct);
            },
            onFinalizing: () => {
              setEditProgressUi(true, 'Attaching ' + pf.file.name + ' in Cloud DB...', 99);
            },
          });
          if (!streamRes || streamRes.unauthorized || streamRes.canceled) {
            return;
          }
          const cloudFile = streamRes.data && streamRes.data.file ? streamRes.data.file : null;
          if (!cloudFile || !cloudFile.id) {
            throw new Error('DarkRed Native S3 did not return a file ID for "' + pf.file.name + '".');
          }

          const attachHttp = await fetch('/api/admin/mods/' + encodeURIComponent(editState.modId) + '/attachments', {
            method: 'POST',
            credentials: 'same-origin',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              remoteId: cloudFile.id,
              originalName: pf.file.name,
              label: String(pf.label || '').trim(),
              sizeBytes: Number(pf.file.size) || Number(cloudFile.sizeBytes) || 0,
              sha256: cloudFile.sha256 || '',
              uploadedAt: cloudFile.uploadedAt || new Date().toISOString(),
            }),
          });
          if (attachHttp.status === 401) {
            forceLockout('Your admin session expired.');
            return;
          }
          const attachData = await attachHttp.json().catch(() => ({}));
          if (!attachHttp.ok || !attachData.ok) {
            throw new Error(attachData.error || 'Could not attach "' + pf.file.name + '" in DarkRed Cloud DB.');
          }

          uploadedPendingBytes += Number(pf.file.size) || 0;
          // Move uploaded file from pendingFiles into existing files list so retries never re-upload it
          editState.pendingFiles = editState.pendingFiles.filter((x) => x.fid !== pf.fid);
          if (attachData.attachment) {
            editState.files.push({
              id: attachData.attachment.id,
              originalName: attachData.attachment.originalName,
              label: attachData.attachment.label || '',
              sizeBytes: Number(attachData.attachment.sizeBytes) || 0,
            });
          }
        }
      }

      // 2. Stream new/edited cover photo directly to DarkRed Native S3 (if selected)
      let newPhotoUrl = '';
      if (editState.photoFile) {
        const photoSize = Number(editState.photoFile.size) || 0;
        setEditProgressUi(true, 'Streaming cover photo to Native S3...', 10);
        const coverRes = await streamFileToCloudS3({
          file: editState.photoFile,
          endpoint: '/api/cloud/upload-cover',
          prefixFolder: 'mediafire-covers',
          onProgress: (bytesInFile) => {
            const pct = photoSize > 0 ? (bytesInFile / photoSize) * 100 : 100;
            setEditProgressUi(true, 'Streaming cover photo to Native S3...', pct);
          },
          onFinalizing: () => {
            setEditProgressUi(true, 'Confirming cover in Native S3...', 99);
          },
        });
        if (!coverRes || coverRes.unauthorized || coverRes.canceled) {
          return;
        }
        newPhotoUrl = coverRes.data && coverRes.data.photoUrl ? String(coverRes.data.photoUrl) : '';
        if (!newPhotoUrl) {
          throw new Error('DarkRed Native S3 did not return a cover photo URL.');
        }
      }

      setEditProgressUi(true, 'Saving changes to DarkRed Cloud DB...', 100);

      // 3. Save metadata, cover photo URL/dimensions, file labels, and file removals as pure JSON
      const labels = {};
      for (const f of editState.files) {
        if (!removedSet.has(f.id)) {
          labels[f.id] = String(f.label || '').trim();
        }
      }

      const payload = {
        title,
        version,
        category,
        owner,
        videoUrl,
        description,
        removePhoto: Boolean(editState.removePhoto && !newPhotoUrl),
        photoUrl: newPhotoUrl || '',
        photoWidth: newPhotoUrl ? (Number(editState.photoWidth) || 0) : 0,
        photoHeight: newPhotoUrl ? (Number(editState.photoHeight) || 0) : 0,
        fileUpdates: {
          labels,
          removeFileIds: Array.from(removedSet),
        },
      };

      const res = await fetch('/api/admin/mods/' + encodeURIComponent(editState.modId), {
        method: 'PUT',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBanner('edit-banner', data.error || 'Could not save changes.', 'err');
        return;
      }
      const editedId = editState.modId;
      const savedCategory = ALLOWED_CATEGORIES.has(String(data.category || category).trim().toLowerCase())
        ? String(data.category || category).trim().toLowerCase()
        : category;
      const localIdx = adminMods.findIndex((m) => m.id === editedId);
      if (localIdx !== -1) {
        adminMods[localIdx] = {
          ...adminMods[localIdx],
          title,
          version,
          category: savedCategory,
          owner,
          videoUrl,
          description,
          photoUrl: typeof data.photoUrl === 'string' ? data.photoUrl : adminMods[localIdx].photoUrl,
          photoWidth: Number.isFinite(Number(data.photoWidth)) ? Number(data.photoWidth) : adminMods[localIdx].photoWidth,
          photoHeight: Number.isFinite(Number(data.photoHeight)) ? Number(data.photoHeight) : adminMods[localIdx].photoHeight,
        };
        renderModsTable();
      }
      editState.isSaving = false;
      closeEditModal();
      showToast('Release updated in DarkRed Cloud!', 'ok');
      await loadDashboardData();
    } catch (err) {
      setBanner(
        'edit-banner',
        err instanceof Error && err.message && err.message !== 'NETWORK_ERROR'
          ? err.message
          : 'Network error while saving changes to DarkRed Cloud.',
        'err'
      );
    } finally {
      editState.isSaving = false;
      setEditProgressUi(false, '', 0);
      saveBtn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
      if (closeBtn) closeBtn.disabled = false;
      renderEditFilesList();
    }
  }

  document.getElementById('pick-file-btn').addEventListener('click', () => {
    document.getElementById('file-picker').click();
  });
  document.getElementById('file-picker').addEventListener('change', (e) => {
    stageFiles(e.target.files);
  });
  document.querySelectorAll('[data-upload-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setUploadGroupMode(btn.getAttribute('data-upload-mode'));
    });
  });
  document.getElementById('sample-xapk-btn').addEventListener('click', () => stageSample('xapk'));
  document.getElementById('sample-apk-btn').addEventListener('click', () => stageSample('apk'));
  document.getElementById('sample-zip-btn').addEventListener('click', () => stageSample('zip'));
  document.getElementById('sample-lua-btn').addEventListener('click', () => stageSample('lua'));
  document.getElementById('clear-queue-btn').addEventListener('click', () => {
    if (isUploading) return;
    clearStagedFiles();
    renderStagedQueue();
  });
  document.getElementById('start-upload-btn').addEventListener('click', startStagedUpload);
  document.getElementById('cancel-upload-btn').addEventListener('click', cancelActiveUpload);

  document.getElementById('edit-add-files-btn').addEventListener('click', () => {
    if (editState.isSaving) return;
    document.getElementById('edit-add-files-input').click();
  });
  document.getElementById('edit-add-files-input').addEventListener('change', (e) => {
    const picked = e.target.files;
    if (!picked || picked.length === 0) return;
    for (const f of picked) {
      stagedFileSeq += 1;
      editState.pendingFiles.push({
        fid: String(stagedFileSeq),
        file: f,
        label: '',
      });
    }
    e.target.value = '';
    setBanner('edit-banner', '', '');
    renderEditFilesList();
  });

  document.getElementById('edit-form').addEventListener('submit', handleEditSubmit);
  document.getElementById('edit-close-btn').addEventListener('click', closeEditModal);
  document.getElementById('edit-cancel-btn').addEventListener('click', closeEditModal);
  document.getElementById('edit-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeEditModal();
  });
  document.getElementById('edit-pick-photo-btn').addEventListener('click', () => {
    document.getElementById('edit-photo-input').click();
  });
  document.getElementById('edit-photo-input').addEventListener('change', (e) => {
    const picked = e.target.files && e.target.files[0];
    if (!picked) return;
    if (picked.size > MAX_COVER_BYTES) {
      setBanner('edit-banner', 'Cover photo must be 8 MB or smaller.', 'err');
      e.target.value = '';
      return;
    }
    if (!/^image\/(png|jpeg|webp|gif)$/i.test(picked.type || '')) {
      setBanner('edit-banner', 'Choose a PNG, JPG, WebP, or GIF image.', 'err');
      e.target.value = '';
      return;
    }
    e.target.value = '';
    setBanner('edit-banner', '', '');
    if (window.DarkRedCropper) {
      window.DarkRedCropper.open({
        source: picked,
        fileName: picked.name,
        mime: picked.type,
        onApply: (result) => {
          revokeUrlSafe(editState.previewUrl);
          editState.originalPhotoFile = picked;
          editState.photoFile = result.file;
          editState.previewUrl = result.previewUrl;
          editState.photoWidth = result.width;
          editState.photoHeight = result.height;
          editState.removePhoto = false;
          updateEditPhotoPreview();
        },
        onError: (msg) => setBanner('edit-banner', msg, 'err'),
      });
    } else {
      revokeUrlSafe(editState.previewUrl);
      editState.originalPhotoFile = picked;
      editState.photoFile = picked;
      editState.previewUrl = URL.createObjectURL(picked);
      editState.photoWidth = 0;
      editState.photoHeight = 0;
      editState.removePhoto = false;
      updateEditPhotoPreview();
    }
  });
  document.getElementById('edit-crop-photo-btn').addEventListener('click', () => {
    const src = editState.originalPhotoFile || editState.photoFile || (!editState.removePhoto ? editState.existingPhotoUrl : '');
    if (!src || !window.DarkRedCropper) return;
    const isFile = src instanceof File;
    setBanner('edit-banner', '', '');
    window.DarkRedCropper.open({
      source: src,
      fileName: isFile ? src.name : 'cover.jpg',
      mime: isFile ? src.type : (/\.png(\?|$)/i.test(String(src)) ? 'image/png' : 'image/jpeg'),
      onApply: (result) => {
        revokeUrlSafe(editState.previewUrl);
        editState.photoFile = result.file;
        editState.previewUrl = result.previewUrl;
        editState.photoWidth = result.width;
        editState.photoHeight = result.height;
        editState.removePhoto = false;
        updateEditPhotoPreview();
      },
      onError: (msg) => setBanner('edit-banner', msg, 'err'),
    });
  });
  document.getElementById('edit-remove-photo-btn').addEventListener('click', () => {
    revokeUrlSafe(editState.previewUrl);
    editState.photoFile = null;
    editState.originalPhotoFile = null;
    editState.previewUrl = '';
    editState.photoWidth = 0;
    editState.photoHeight = 0;
    editState.removePhoto = true;
    document.getElementById('edit-photo-input').value = '';
    updateEditPhotoPreview();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (window.DarkRedCropper && window.DarkRedCropper.isOpen()) return;
      if (!document.getElementById('edit-modal').hidden) {
        closeEditModal();
      }
    }
  });

  const dropzone = document.getElementById('dropzone');
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!isUploading) dropzone.classList.add('is-drag');
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('is-drag');
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-drag');
    if (e.dataTransfer && e.dataTransfer.files) {
      stageFiles(e.dataTransfer.files);
    }
  });

  document.getElementById('admin-search').addEventListener('input', (e) => {
    adminSearch = e.target.value || '';
    renderModsTable();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isAdminUnlocked) {
      void loadDashboardData();
    }
  });

  window.addEventListener('pagehide', () => {
    closeAdminLiveStream();
  });

  bootstrapAuth();
})();
