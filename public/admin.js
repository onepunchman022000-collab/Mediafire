(function () {
  // Keep admin bearer token strictly in JS memory (never localStorage/sessionStorage)
  let adminToken = '';
  let authMode = 'login';
  let adminMods = [];
  let adminSearch = '';
  let pendingDeleteId = '';
  let stagedFiles = [];
  let stagedSeq = 0;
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
  };
  let uploadCanceled = false;
  let activeChunkUploadId = '';
  const MAX_STAGED_FILES = 100;
  const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;
  const MAX_COVER_BYTES = 8 * 1024 * 1024;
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
    if (cat === 'apk') return 'APK';
    if (cat === 'zip') return 'ZIP';
    if (cat === 'lua') return 'LUA';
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
    if (activeChunkUploadId) {
      const idToCancel = activeChunkUploadId;
      activeChunkUploadId = '';
      void fetch('/api/upload/cancel/' + encodeURIComponent(idToCancel), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: authHeaders(),
      }).catch(() => {});
    }
    closeAdminLiveStream();
    isAdminUnlocked = false;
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
      fileDiv.textContent = m.originalName + (m.owner ? ' · By ' + m.owner : '');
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
      tdStorage.textContent = m.storage === 'DARKRED_DB_URL' ? 'Cloud' : 'Local';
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
        if (statsData.remote && statsData.remote.connected) {
          dbText.textContent = 'Connected: ' + (statsData.remote.projectName || 'DarkRed') + ' (bucket ' + (statsData.remote.bucket || 'default') + ')';
          dbText.className = 'db-state is-ok';
        } else if (statsData.hasDbUrl) {
          dbText.textContent = 'Local mode active (' + ((statsData.remote && statsData.remote.error) || 'remote unreachable') + ')';
          dbText.className = 'db-state is-warn';
        } else {
          dbText.textContent = 'Local storage active. Connect DARKRED_DB_URL for cloud bucket sync.';
          dbText.className = 'db-state';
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
      showToast(data.scope === 'remote_hidden' ? 'Remote item hidden from store.' : 'Release deleted.', 'ok');
      await loadDashboardData();
    } catch {
      showToast('Network error while deleting.', 'err');
    }
  }

  function detectClientCategory(fileName) {
    const lower = String(fileName || '').toLowerCase();
    if (lower.endsWith('.apk') || lower.endsWith('.xapk') || lower.endsWith('.apks')) return 'apk';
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

  function renderStagedQueue() {
    const wrap = document.getElementById('staged-queue-wrap');
    const list = document.getElementById('staged-list');
    const summary = document.getElementById('staged-summary');
    const uploadBtn = document.getElementById('start-upload-btn');
    const clearBtn = document.getElementById('clear-queue-btn');
    const pickBtn = document.getElementById('pick-file-btn');
    const sampleApkBtn = document.getElementById('sample-apk-btn');
    const sampleZipBtn = document.getElementById('sample-zip-btn');
    const sampleLuaBtn = document.getElementById('sample-lua-btn');

    if (pickBtn) pickBtn.disabled = isUploading;
    if (sampleApkBtn) sampleApkBtn.disabled = isUploading;
    if (sampleZipBtn) sampleZipBtn.disabled = isUploading;
    if (sampleLuaBtn) sampleLuaBtn.disabled = isUploading;

    if (!wrap || !list) return;
    if (stagedFiles.length === 0) {
      wrap.hidden = true;
      list.replaceChildren();
      return;
    }

    wrap.hidden = false;
    let totalBytes = 0;
    for (const item of stagedFiles) totalBytes += Number(item.file.size) || 0;
    summary.textContent = stagedFiles.length + (stagedFiles.length === 1 ? ' file' : ' files') + ' · ' + formatBytes(totalBytes);
    uploadBtn.disabled = isUploading;
    uploadBtn.textContent = isUploading
      ? 'Uploading...'
      : 'Upload ' + stagedFiles.length + (stagedFiles.length === 1 ? ' Release' : ' Releases');
    clearBtn.disabled = isUploading;

    list.replaceChildren();
    for (const item of stagedFiles) {
      const row = document.createElement('div');
      row.className = 'staged-item';

      const top = document.createElement('div');
      top.className = 'staged-item-top';

      const info = document.createElement('div');
      info.className = 'staged-file-info';
      const fn = document.createElement('div');
      fn.className = 'staged-filename';
      fn.textContent = item.file.name;
      const fs = document.createElement('div');
      fs.className = 'staged-filesize';
      fs.textContent = formatBytes(item.file.size);
      info.appendChild(fn);
      info.appendChild(fs);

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

      top.appendChild(info);
      top.appendChild(rmBtn);
      row.appendChild(top);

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
        { value: 'apk', label: 'APK' },
        { value: 'zip', label: 'ZIP Archive' },
        { value: 'lua', label: 'LUA Script' },
        { value: 'mod', label: 'Mod File' },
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

  function stageFiles(fileList) {
    if (isUploading) {
      showToast('Wait for the active upload to finish or cancel it first.', 'err');
      return;
    }
    if (!fileList || fileList.length === 0) return;
    let added = 0;
    let skippedLimit = false;
    for (const f of fileList) {
      if (stagedFiles.length >= MAX_STAGED_FILES) {
        skippedLimit = true;
        break;
      }
      stagedSeq += 1;
      stagedFiles.push({
        uid: String(stagedSeq),
        file: f,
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
      added += 1;
    }
    document.getElementById('file-picker').value = '';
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
    if (activeChunkUploadId) {
      const idToCancel = activeChunkUploadId;
      activeChunkUploadId = '';
      void fetch('/api/upload/cancel/' + encodeURIComponent(idToCancel), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: authHeaders(),
      }).catch(() => {});
    }
    isUploading = false;
    resetProgressUi();
    renderStagedQueue();
    setBanner('admin-banner', 'Upload canceled. Your staged files and edits are still ready.', 'warn');
  }

  function sendChunkXhr(uploadId, offset, blob, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('POST', '/api/upload/chunk/' + encodeURIComponent(uploadId));
      xhr.withCredentials = true;
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-Chunk-Offset', String(offset));
      xhr.setRequestHeader('X-Requested-With', 'DarkRedAdmin');
      if (adminToken) {
        xhr.setRequestHeader('Authorization', 'Bearer ' + adminToken);
      }

      xhr.upload.addEventListener('progress', (event) => {
        if (activeXhr !== xhr) return;
        const loaded = Math.min(blob.size, event.loaded || 0);
        if (typeof onProgress === 'function') onProgress(loaded);
      });

      xhr.addEventListener('load', () => {
        if (activeXhr === xhr) activeXhr = null;
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          data = {};
        }
        resolve({ status: xhr.status, data });
      });

      xhr.addEventListener('error', () => {
        if (activeXhr === xhr) activeXhr = null;
        reject(new Error('NETWORK_ERROR'));
      });

      xhr.addEventListener('abort', () => {
        if (activeXhr === xhr) activeXhr = null;
        reject(new Error('ABORTED'));
      });

      xhr.send(blob);
    });
  }

  async function startStagedUpload() {
    if (isUploading) return;
    if (stagedFiles.length === 0) {
      setBanner('admin-banner', 'Select at least one file to stage before uploading.', 'err');
      return;
    }

    for (const item of stagedFiles) {
      if (!String(item.title || '').trim()) {
        item.title = defaultTitleFromFilename(item.file.name);
      }
      if (!String(item.version || '').trim()) {
        item.version = '1.0';
      }
      if (!isValidYouTubeInput(item.videoUrl)) {
        setBanner('admin-banner', 'Invalid YouTube link for "' + item.title + '". Use youtube.com or youtu.be.', 'err');
        return;
      }
    }

    const totalFileBytes = stagedFiles.reduce(
      (sum, item) => sum + (Number(item.file.size) || 0) + (item.photoFile ? Number(item.photoFile.size) || 0 : 0),
      0
    );

    uploadCanceled = false;
    isUploading = true;
    activeChunkUploadId = '';
    setBanner('admin-banner', '', '');
    renderStagedQueue();

    const startedAt = performance.now();
    let lastSampleTime = startedAt;
    let lastSampleBytes = 0;
    let smoothedSpeedBps = 0;
    let uploadedBeforeCurrentFile = 0;
    let uploadedCount = 0;
    let lastMode = 'LOCAL_FALLBACK';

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
          ? 'Finishing...'
          : formatEta(effectiveSpeed > 0 ? remainingBytes / effectiveSpeed : Infinity),
      });
    };

    updateProgressUi({
      phase: 'Starting upload...',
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
        const file = item.file;
        const fileLabel = stagedFiles.length > 1
          ? 'Uploading ' + (i + 1) + '/' + stagedFiles.length + ': ' + item.title
          : 'Uploading ' + item.title + '...';

        // 1. Init chunked upload session
        const initRes = await fetch('/api/upload/init', {
          method: 'POST',
          credentials: 'same-origin',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            fileName: file.name,
            mimeType: file.type || 'application/octet-stream',
            sizeBytes: Number(file.size) || 0,
            title: String(item.title || '').trim(),
            version: String(item.version || '1.0').trim(),
            category: String(item.category || 'mod').trim(),
            description: String(item.description || '').trim(),
            owner: String(item.owner || '').trim(),
            videoUrl: String(item.videoUrl || '').trim(),
          }),
        });
        if (initRes.status === 401) {
          forceLockout('Your admin session expired.');
          return;
        }
        const initData = await initRes.json().catch(() => ({}));
        if (!initRes.ok || !initData.ok || !initData.uploadId) {
          throw new Error(initData.error || 'Could not start upload for "' + item.title + '".');
        }

        const uploadId = initData.uploadId;
        const chunkSize = Number(initData.chunkSize) || DEFAULT_CHUNK_SIZE;
        activeChunkUploadId = uploadId;

        // 2. Upload file sequentially in 8 MB slices (supports unlimited GB with constant low RAM)
        let offset = 0;
        while (offset < file.size) {
          if (uploadCanceled) return;
          const end = Math.min(file.size, offset + chunkSize);
          const slice = file.slice(offset, end);

          let attempt = 0;
          let chunkDone = false;
          while (!chunkDone) {
            attempt += 1;
            try {
              const res = await sendChunkXhr(uploadId, offset, slice, (inChunkLoaded) => {
                reportProgress(uploadedBeforeCurrentFile + offset + inChunkLoaded, fileLabel, false);
              });
              if (res.status === 401) {
                forceLockout('Your admin session expired.');
                return;
              }
              if (res.status === 409 && res.data && Number.isFinite(Number(res.data.receivedBytes))) {
                offset = Number(res.data.receivedBytes);
                chunkDone = true;
                break;
              }
              if (res.status < 200 || res.status >= 300 || !res.data.ok) {
                if (attempt <= 2 && res.status >= 500) {
                  await new Promise((r) => setTimeout(r, 800 * attempt));
                  continue;
                }
                throw new Error(res.data.error || 'Chunk upload failed (HTTP ' + res.status + ').');
              }
              offset = Number(res.data.receivedBytes) || end;
              reportProgress(uploadedBeforeCurrentFile + offset, fileLabel, false);
              chunkDone = true;
            } catch (err) {
              if (uploadCanceled || (err && err.message === 'ABORTED')) return;
              if (attempt <= 2 && err && err.message === 'NETWORK_ERROR') {
                await new Promise((r) => setTimeout(r, 900 * attempt));
                continue;
              }
              throw err;
            }
          }
        }

        if (uploadCanceled) return;

        // 3. Finalize release (attaching optional cropped cover photo <= 8 MB)
        reportProgress(uploadedBeforeCurrentFile + file.size, 'Saving release...', true);
        const completeForm = new FormData();
        if (item.photoFile) {
          completeForm.append('photo', item.photoFile);
        }
        const completeRes = await fetch('/api/upload/complete/' + encodeURIComponent(uploadId), {
          method: 'POST',
          credentials: 'same-origin',
          headers: authHeaders(),
          body: completeForm,
        });
        if (completeRes.status === 401) {
          forceLockout('Your admin session expired.');
          return;
        }
        const completeData = await completeRes.json().catch(() => ({}));
        if (!completeRes.ok || !completeData.ok) {
          throw new Error(completeData.error || 'Failed to finalize "' + item.title + '".');
        }

        activeChunkUploadId = '';
        uploadedBeforeCurrentFile += (Number(file.size) || 0) + (item.photoFile ? Number(item.photoFile.size) || 0 : 0);
        uploadedCount += 1;
        lastMode = completeData.mode || lastMode;
        reportProgress(uploadedBeforeCurrentFile, i === stagedFiles.length - 1 ? 'Saving release...' : fileLabel, i === stagedFiles.length - 1);
      }

      if (uploadCanceled) return;
      const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.01);
      const avgSpeedBps = totalFileBytes / elapsedSec;
      isUploading = false;
      activeChunkUploadId = '';
      clearStagedFiles();
      resetProgressUi();
      renderStagedQueue();
      setBanner(
        'admin-banner',
        'Uploaded ' + uploadedCount + (uploadedCount === 1 ? ' release' : ' releases') + ' via ' + lastMode + ' (avg ' + formatSpeed(avgSpeedBps) + ').',
        'ok'
      );
      showToast('Upload complete!', 'ok');
      await loadDashboardData();
    } catch (err) {
      if (uploadCanceled) return;
      if (activeChunkUploadId) {
        const idToCancel = activeChunkUploadId;
        activeChunkUploadId = '';
        void fetch('/api/upload/cancel/' + encodeURIComponent(idToCancel), {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: authHeaders(),
        }).catch(() => {});
      }
      isUploading = false;
      resetProgressUi();
      renderStagedQueue();
      setBanner(
        'admin-banner',
        err instanceof Error && err.message && err.message !== 'NETWORK_ERROR'
          ? err.message
          : 'Network error during upload. Your staged files are still ready to retry.',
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

  function openEditModal(mod) {
    revokeUrlSafe(editState.previewUrl);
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
    };
    document.getElementById('edit-modal-file').textContent = mod.originalName || mod.id;
    document.getElementById('edit-title').value = mod.title || '';
    document.getElementById('edit-version').value = mod.version || '1.0';
    document.getElementById('edit-category').value = mod.category || 'mod';
    document.getElementById('edit-owner').value = mod.owner || '';
    document.getElementById('edit-video-url').value = mod.videoUrl || '';
    document.getElementById('edit-description').value = mod.description || '';
    document.getElementById('edit-photo-input').value = '';
    setBanner('edit-banner', '', '');
    updateEditPhotoPreview();
    document.getElementById('edit-modal').hidden = false;
    document.getElementById('edit-title').focus();
  }

  function closeEditModal() {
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
    };
    const modal = document.getElementById('edit-modal');
    if (modal) modal.hidden = true;
    const input = document.getElementById('edit-photo-input');
    if (input) input.value = '';
    setBanner('edit-banner', '', '');
  }

  async function handleEditSubmit(e) {
    e.preventDefault();
    if (!editState.modId) return;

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

    const saveBtn = document.getElementById('edit-save-btn');
    saveBtn.disabled = true;
    setBanner('edit-banner', '', '');

    try {
      const form = new FormData();
      form.append('title', title);
      form.append('version', version);
      form.append('category', category);
      form.append('owner', owner);
      form.append('videoUrl', videoUrl);
      form.append('description', description);
      if (editState.removePhoto && !editState.photoFile) {
        form.append('removePhoto', 'true');
      }
      if (editState.photoFile) {
        form.append('photo', editState.photoFile);
      }

      const res = await fetch('/api/admin/mods/' + encodeURIComponent(editState.modId), {
        method: 'PUT',
        credentials: 'same-origin',
        headers: authHeaders(),
        body: form,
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
      closeEditModal();
      showToast('Release updated!', 'ok');
      await loadDashboardData();
    } catch {
      setBanner('edit-banner', 'Network error while saving changes.', 'err');
    } finally {
      saveBtn.disabled = false;
    }
  }

  document.getElementById('pick-file-btn').addEventListener('click', () => {
    document.getElementById('file-picker').click();
  });
  document.getElementById('file-picker').addEventListener('change', (e) => {
    stageFiles(e.target.files);
  });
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
