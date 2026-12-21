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
    storage: 'DARKRED_DB_URL',
    isSaving: false,
  };
  let uploadCanceled = false;
  let isCloudConnected = false;
  let currentCloudBucket = '';
  let isTeraBoxConnected = false;
  let teraBoxInfo = null;
  let isGoogleDriveConnected = false;
  let googleDriveInfo = null;
  // Strictly in-memory OAuth access token (never localStorage/sessionStorage)
  let googleDriveAccessToken = '';
  let activeGoogleDriveSessionId = '';
  let gdFirebaseSdk = null;
  let gdFirebaseAuth = null;
  let gdConfirmResolver = null;
  let activeStorageProvider = 'DARKRED_DB_URL';
  let activeConnTab = 'gdrive';
  let connTabTouched = false;
  let teraBoxAuthMode = 'cookie';
  let activeTeraBoxSessionId = '';
  let teraBoxBrowseDir = '/DarkRedVault';
  const GOOGLE_DRIVE_CHUNK_SIZE = 8 * 1024 * 1024;
  const TERABOX_CHUNK_SIZE = 4 * 1024 * 1024;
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
    if (googleDriveAccessToken) h['X-Google-Access-Token'] = googleDriveAccessToken;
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
    isTeraBoxConnected = false;
    teraBoxInfo = null;
    isGoogleDriveConnected = false;
    googleDriveInfo = null;
    googleDriveAccessToken = '';
    activeGoogleDriveSessionId = '';
    activeStorageProvider = 'DARKRED_DB_URL';
    activeTeraBoxSessionId = '';
    isUploading = false;
    adminToken = '';
    adminMods = [];
    if (window.DarkRedCropper && window.DarkRedCropper.close) {
      window.DarkRedCropper.close();
    }
    closeEditModal();
    closeTeraBoxBrowseModal();
    closeGoogleDriveBrowseModal();
    resolveGdConfirm(false);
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
      tdStorage.textContent = m.storage === 'GOOGLE_DRIVE'
        ? 'Google Drive'
        : m.storage === 'TERABOX_CLOUD'
          ? 'TeraBox'
          : 'Native S3';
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
          if (m.storage === 'GOOGLE_DRIVE') {
            void confirmAndDeleteGoogleDriveRelease(m);
            return;
          }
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

  function syncStorageTargetUi() {
    document.querySelectorAll('[data-storage-target]').forEach((btn) => {
      const target = btn.getAttribute('data-storage-target');
      const active = target === activeStorageProvider;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const descEl = document.getElementById('upload-target-desc');
    if (descEl) {
      if (activeStorageProvider === 'GOOGLE_DRIVE') {
        descEl.textContent = 'Select files to edit Name, Version, Category, Owner, YouTube Link, Description, and Cover Photo before streaming directly in 8 MB chunks to Google Drive.';
      } else if (activeStorageProvider === 'TERABOX_CLOUD') {
        descEl.textContent = 'Select files to edit Name, Version, Category, Owner, YouTube Link, Description, and Cover Photo before streaming directly in 4 MB chunks to TeraBox Cloud.';
      } else {
        descEl.textContent = 'Select files to edit Name, Version, Category, Owner, YouTube Link, Description, and Cover Photo before streaming directly to DarkRed Native S3.';
      }
    }
  }

  function syncConnTabUi() {
    document.querySelectorAll('[data-conn-tab]').forEach((btn) => {
      const tab = btn.getAttribute('data-conn-tab');
      const active = tab === activeConnTab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const gdPane = document.getElementById('conn-pane-gdrive');
    const tbPane = document.getElementById('conn-pane-terabox');
    const drPane = document.getElementById('conn-pane-darkred');
    if (gdPane) gdPane.hidden = activeConnTab !== 'gdrive';
    if (tbPane) tbPane.hidden = activeConnTab !== 'terabox';
    if (drPane) drPane.hidden = activeConnTab !== 'darkred';
  }

  function renderGoogleDriveStatus(gdData) {
    googleDriveInfo = gdData && typeof gdData === 'object' ? gdData : null;
    isGoogleDriveConnected = Boolean(googleDriveInfo && googleDriveInfo.connected);

    const statusEl = document.getElementById('gd-status-text');
    const quotaWrap = document.getElementById('gd-quota-wrap');
    const accLabelEl = document.getElementById('gd-account-label');
    const quotaTextEl = document.getElementById('gd-quota-text');
    const quotaFillEl = document.getElementById('gd-quota-fill');
    const folderInput = document.getElementById('gd-folder-name');
    const signedOutBox = document.getElementById('gd-signedout-box');
    const signinNoteEl = document.getElementById('gd-signin-note');
    const signinBtn = document.getElementById('gd-signin-btn');

    const folderName = (googleDriveInfo && googleDriveInfo.folderName) || 'DarkRedVault';
    if (folderInput && googleDriveInfo && googleDriveInfo.folderName && !folderInput.matches(':focus')) {
      folderInput.value = googleDriveInfo.folderName;
    }

    const available = !googleDriveInfo || googleDriveInfo.available !== false;

    if (isGoogleDriveConnected) {
      const label = googleDriveInfo.email || googleDriveInfo.displayName || 'Google Drive';
      if (statusEl) {
        if (googleDriveAccessToken) {
          statusEl.textContent = 'Google Drive Connected: ' + label + ' · ' + folderName;
          statusEl.className = 'db-state is-ok';
        } else {
          statusEl.textContent = 'Google Drive Linked (' + label + ') · Click Sign in with Google below to upload/browse.';
          statusEl.className = 'db-state is-warn';
        }
      }
      if (quotaWrap) {
        quotaWrap.hidden = false;
        if (accLabelEl) accLabelEl.textContent = googleDriveInfo.displayName || label;
        const q = googleDriveInfo.quota;
        if (q && Number(q.total) > 0) {
          const used = Number(q.used) || 0;
          const total = Number(q.total) || 1;
          const pct = Math.max(0, Math.min(100, (used / total) * 100));
          if (quotaTextEl) quotaTextEl.textContent = formatBytes(used) + ' / ' + formatBytes(total);
          if (quotaFillEl) quotaFillEl.style.transform = 'scaleX(' + (pct / 100).toFixed(4) + ')';
        } else {
          if (quotaTextEl) quotaTextEl.textContent = 'Connected';
          if (quotaFillEl) quotaFillEl.style.transform = 'scaleX(0)';
        }
      }
      if (signedOutBox) {
        signedOutBox.hidden = Boolean(googleDriveAccessToken);
      }
      if (signinNoteEl && !googleDriveAccessToken) {
        signinNoteEl.textContent = 'Your Google Drive vault (' + label + ') is live for public downloads. Tap Sign in with Google below to unlock uploads, file browsing, or deletions in this browser tab.';
      }
    } else {
      if (statusEl) {
        statusEl.textContent = available
          ? 'Google Drive: Not connected. Tap Sign in with Google below (recommended for Android).'
          : 'Google Drive: Sign-in configuration unavailable.';
        statusEl.className = 'db-state is-warn';
      }
      if (quotaWrap) quotaWrap.hidden = true;
      if (signedOutBox) signedOutBox.hidden = false;
      if (signinNoteEl) {
        signinNoteEl.textContent = 'Sign in with Google to stream APKs, XAPKs, ZIPs, LUAs, and cover photos directly into your Google Drive vault folder — zero Render disk or RAM used.';
      }
    }
    if (signinBtn) {
      signinBtn.disabled = !available;
    }
  }

  function syncTeraBoxAuthModeUi() {
    document.querySelectorAll('[data-tb-auth-mode]').forEach((btn) => {
      const mode = btn.getAttribute('data-tb-auth-mode');
      const active = mode === teraBoxAuthMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const cookiePane = document.getElementById('tb-cookie-pane');
    const oauthPane = document.getElementById('tb-oauth-pane');
    if (cookiePane) cookiePane.hidden = teraBoxAuthMode !== 'cookie';
    if (oauthPane) oauthPane.hidden = teraBoxAuthMode !== 'oauth';
  }

  function renderTeraBoxStatus(tbData) {
    teraBoxInfo = tbData && typeof tbData === 'object' ? tbData : null;
    isTeraBoxConnected = Boolean(teraBoxInfo && teraBoxInfo.connected);

    const tbStatusEl = document.getElementById('tb-status-text');
    const quotaWrap = document.getElementById('tb-quota-wrap');
    const accLabelEl = document.getElementById('tb-account-label');
    const quotaTextEl = document.getElementById('tb-quota-text');
    const quotaFillEl = document.getElementById('tb-quota-fill');
    const domainEl = document.getElementById('tb-domain');
    const folderEl = document.getElementById('tb-folder');
    const callbackEl = document.getElementById('tb-oauth-callback-url');

    if (callbackEl) {
      callbackEl.textContent = window.location.origin + '/auth/terabox/callback';
    }
    if (teraBoxInfo) {
      if (domainEl && teraBoxInfo.domain && !domainEl.matches(':focus')) {
        domainEl.value = teraBoxInfo.domain;
      }
      if (folderEl && teraBoxInfo.folder && !folderEl.matches(':focus')) {
        folderEl.value = teraBoxInfo.folder;
        teraBoxBrowseDir = teraBoxInfo.folder;
      }
    }

    if (isTeraBoxConnected) {
      const modeTag = teraBoxInfo.mode === 'oauth' ? 'OAuth' : 'Cookie';
      const label = teraBoxInfo.accountLabel || teraBoxInfo.domain || 'TeraBox';
      const folder = teraBoxInfo.folder || '/DarkRedVault';
      if (tbStatusEl) {
        tbStatusEl.textContent = 'TeraBox Connected (' + modeTag + '): ' + label + ' · ' + folder;
        tbStatusEl.className = 'db-state is-ok';
      }
      if (quotaWrap) {
        quotaWrap.hidden = false;
        const q = teraBoxInfo.quota;
        if (accLabelEl) accLabelEl.textContent = label + ' (' + modeTag + ')';
        if (q && Number(q.total) > 0) {
          const used = Number(q.used) || 0;
          const total = Number(q.total) || 1;
          const pct = Math.max(0, Math.min(100, (used / total) * 100));
          if (quotaTextEl) quotaTextEl.textContent = formatBytes(used) + ' / ' + formatBytes(total);
          if (quotaFillEl) quotaFillEl.style.transform = 'scaleX(' + (pct / 100).toFixed(4) + ')';
        } else {
          if (quotaTextEl) quotaTextEl.textContent = 'Connected';
          if (quotaFillEl) quotaFillEl.style.transform = 'scaleX(0)';
        }
      }
    } else {
      if (tbStatusEl) {
        tbStatusEl.textContent = 'TeraBox Cloud: Not connected. Paste your ndus cookie or authorize via OAuth below.';
        tbStatusEl.className = 'db-state is-warn';
      }
      if (quotaWrap) quotaWrap.hidden = true;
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
          dbText.textContent = 'DarkRed Native S3 Connected: ' + (statsData.remote.projectName || 'DarkRed') + ' (bucket ' + (currentCloudBucket || 'default') + ')';
          dbText.className = 'db-state is-ok';
        } else if (statsData.hasDbUrl) {
          dbText.textContent = 'DarkRed Native S3 unreachable (' + ((statsData.remote && statsData.remote.error) || 'disconnected') + ').';
          dbText.className = 'db-state is-warn';
        } else {
          dbText.textContent = 'DarkRed Native S3: Not connected (enter DARKRED_DB_URL in DarkRed S3 tab).';
          dbText.className = 'db-state is-warn';
        }

        renderGoogleDriveStatus(statsData.googleDrive || null);
        renderTeraBoxStatus(statsData.terabox || null);
        activeStorageProvider = statsData.activeStorageProvider === 'GOOGLE_DRIVE'
          ? 'GOOGLE_DRIVE'
          : statsData.activeStorageProvider === 'TERABOX_CLOUD'
            ? 'TERABOX_CLOUD'
            : (isGoogleDriveConnected && !isCloudConnected && !isTeraBoxConnected
                ? 'GOOGLE_DRIVE'
                : isTeraBoxConnected && !isCloudConnected
                  ? 'TERABOX_CLOUD'
                  : 'DARKRED_DB_URL');

        if (!connTabTouched) {
          activeConnTab = activeStorageProvider === 'GOOGLE_DRIVE'
            ? 'gdrive'
            : activeStorageProvider === 'TERABOX_CLOUD'
              ? 'terabox'
              : (!isCloudConnected ? 'gdrive' : 'darkred');
        }
        syncStorageTargetUi();
        syncConnTabUi();
        syncTeraBoxAuthModeUi();
      }

      if (modsRes.ok && modsData.ok) {
        adminMods = Array.isArray(modsData.mods) ? modsData.mods : [];
        renderModsTable();
      }
    } catch {
      setBanner('admin-banner', 'Unable to refresh admin data.', 'err');
    }
  }

  async function deleteMod(modId, deleteDriveFiles) {
    try {
      const qs = deleteDriveFiles ? '?deleteDriveFiles=true' : '';
      const res = await fetch('/api/admin/mods/' + encodeURIComponent(modId) + qs, {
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
      showToast(deleteDriveFiles ? 'Release removed from Store & Google Drive.' : 'Release removed from store.', 'ok');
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
    if (activeGoogleDriveSessionId) {
      const gsid = activeGoogleDriveSessionId;
      activeGoogleDriveSessionId = '';
      fetch('/api/google-drive/upload/cancel/' + encodeURIComponent(gsid), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: authHeaders(),
      }).catch(() => false);
    }
    if (activeTeraBoxSessionId) {
      const sid = activeTeraBoxSessionId;
      activeTeraBoxSessionId = '';
      fetch('/api/terabox/upload/cancel/' + encodeURIComponent(sid), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: authHeaders(),
      }).catch(() => false);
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

  // RFC 1321 MD5 for 4 MB TeraBox chunk slices (keeps browser RAM bounded to ~4 MB)
  const MD5_K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
  ];
  const MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];

  function md5ArrayBuffer(arrayBuffer) {
    const src = new Uint8Array(arrayBuffer);
    const origLen = src.length;
    const bitLen = origLen * 8;
    const padLen = ((origLen + 8) >> 6) + 1;
    const words = new Uint32Array(padLen * 16);
    for (let i = 0; i < origLen; i += 1) {
      words[i >> 2] |= src[i] << ((i % 4) * 8);
    }
    words[origLen >> 2] |= 0x80 << ((origLen % 4) * 8);
    words[words.length - 2] = bitLen >>> 0;
    words[words.length - 1] = Math.floor(bitLen / 0x100000000) >>> 0;

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;

    for (let offset = 0; offset < words.length; offset += 16) {
      let a = a0;
      let b = b0;
      let c = c0;
      let d = d0;
      for (let i = 0; i < 64; i += 1) {
        let f;
        let g;
        if (i < 16) {
          f = (b & c) | (~b & d);
          g = i;
        } else if (i < 32) {
          f = (d & b) | (~d & c);
          g = (5 * i + 1) % 16;
        } else if (i < 48) {
          f = b ^ c ^ d;
          g = (3 * i + 5) % 16;
        } else {
          f = c ^ (b | ~d);
          g = (7 * i) % 16;
        }
        const temp = d;
        d = c;
        c = b;
        const x = (a + f + MD5_K[i] + (words[offset + g] | 0)) | 0;
        const s = MD5_S[i];
        b = (b + ((x << s) | (x >>> (32 - s)))) | 0;
        a = temp;
      }
      a0 = (a0 + a) | 0;
      b0 = (b0 + b) | 0;
      c0 = (c0 + c) | 0;
      d0 = (d0 + d) | 0;
    }

    const out = [a0, b0, c0, d0];
    let hex = '';
    for (let i = 0; i < 4; i += 1) {
      const w = out[i] >>> 0;
      for (let bIdx = 0; bIdx < 4; bIdx += 1) {
        hex += ((w >>> (bIdx * 8)) & 0xff).toString(16).padStart(2, '0');
      }
    }
    return hex;
  }

  async function computeTeraBoxBlockList(file) {
    const size = Number(file.size) || 0;
    if (size <= 0) return [];
    const blocks = [];
    for (let start = 0; start < size; start += TERABOX_CHUNK_SIZE) {
      if (uploadCanceled) return [];
      const end = Math.min(size, start + TERABOX_CHUNK_SIZE);
      const buf = await file.slice(start, end).arrayBuffer();
      blocks.push(md5ArrayBuffer(buf));
    }
    return blocks;
  }

  function uploadPartToTeraBox({ sessionId, partseq, blob, fileName, onChunkProgress }) {
    return new Promise((resolve, reject) => {
      if (uploadCanceled) {
        resolve({ canceled: true });
        return;
      }
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open(
        'POST',
        '/api/terabox/upload/part/' + encodeURIComponent(sessionId) + '?partseq=' + encodeURIComponent(String(partseq))
      );
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-Requested-With', 'DarkRedAdmin');
      if (adminToken) {
        xhr.setRequestHeader('Authorization', 'Bearer ' + adminToken);
      }

      const partSize = Number(blob.size) || 0;
      xhr.upload.addEventListener('progress', (event) => {
        if (activeXhr !== xhr) return;
        const loaded = event.lengthComputable && event.total > 0
          ? Math.min(partSize, Math.round((event.loaded / event.total) * partSize))
          : Math.min(partSize, event.loaded || 0);
        if (typeof onChunkProgress === 'function') onChunkProgress(loaded);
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
          reject(new Error(data.error || 'TeraBox chunk ' + (partseq + 1) + ' upload failed (HTTP ' + xhr.status + ').'));
          return;
        }
        if (typeof onChunkProgress === 'function') onChunkProgress(partSize);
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
      form.append('file', blob, fileName || 'chunk.bin');
      xhr.send(form);
    });
  }

  async function uploadFileToTeraBox({ file, purpose, onProgress, onFinalizing }) {
    if (uploadCanceled) return { canceled: true };
    const blockList = await computeTeraBoxBlockList(file);
    if (uploadCanceled) return { canceled: true };

    const initRes = await fetch('/api/terabox/upload/init', {
      method: 'POST',
      credentials: 'same-origin',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        purpose: purpose === 'cover' ? 'cover' : 'release',
        fileName: file.name,
        sizeBytes: Number(file.size) || 0,
        blockList,
      }),
    });

    if (initRes.status === 401) {
      forceLockout('Your admin session expired.');
      return { unauthorized: true };
    }
    const initData = await initRes.json().catch(() => ({}));
    if (!initRes.ok || !initData.ok) {
      throw new Error(initData.error || 'Could not initialize TeraBox upload.');
    }

    const totalSize = Number(file.size) || 0;
    if (initData.rapidUpload) {
      if (typeof onProgress === 'function') onProgress(totalSize);
      return { ok: true, data: initData };
    }

    const sessionId = String(initData.uploadSessionId || '');
    if (!sessionId) {
      throw new Error('TeraBox upload session ID missing.');
    }
    activeTeraBoxSessionId = sessionId;

    const totalParts = blockList.length;
    let bytesDone = 0;
    for (let i = 0; i < totalParts; i += 1) {
      if (uploadCanceled) return { canceled: true };
      const start = i * TERABOX_CHUNK_SIZE;
      const end = Math.min(totalSize, start + TERABOX_CHUNK_SIZE);
      const chunkBlob = file.slice(start, end);
      const partRes = await uploadPartToTeraBox({
        sessionId,
        partseq: i,
        blob: chunkBlob,
        fileName: file.name,
        onChunkProgress: (loadedInPart) => {
          if (typeof onProgress === 'function') {
            onProgress(Math.min(totalSize, bytesDone + loadedInPart));
          }
        },
      });
      if (!partRes || partRes.unauthorized || partRes.canceled) {
        return partRes || { canceled: true };
      }
      bytesDone += end - start;
    }

    if (uploadCanceled) return { canceled: true };
    if (typeof onFinalizing === 'function') onFinalizing();

    const completeRes = await fetch('/api/terabox/upload/complete/' + encodeURIComponent(sessionId), {
      method: 'POST',
      credentials: 'same-origin',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
    });
    activeTeraBoxSessionId = '';
    if (completeRes.status === 401) {
      forceLockout('Your admin session expired.');
      return { unauthorized: true };
    }
    const completeData = await completeRes.json().catch(() => ({}));
    if (!completeRes.ok || !completeData.ok) {
      throw new Error(completeData.error || 'Failed to finalize file on TeraBox.');
    }
    if (typeof onProgress === 'function') onProgress(totalSize);
    return { ok: true, data: completeData };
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

  function uploadChunkToGoogleDrive({ sessionId, blob, start, end, totalSize, mimeType, onChunkProgress }) {
    return new Promise((resolve, reject) => {
      if (uploadCanceled) {
        resolve({ canceled: true });
        return;
      }
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('PUT', '/api/google-drive/upload/chunk/' + encodeURIComponent(sessionId));
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-Requested-With', 'DarkRedAdmin');
      if (adminToken) {
        xhr.setRequestHeader('Authorization', 'Bearer ' + adminToken);
      }
      if (googleDriveAccessToken) {
        xhr.setRequestHeader('X-Google-Access-Token', googleDriveAccessToken);
      }
      xhr.setRequestHeader('Content-Type', mimeType || 'application/octet-stream');
      xhr.setRequestHeader('Content-Range', 'bytes ' + start + '-' + (end - 1) + '/' + totalSize);

      const chunkSize = Math.max(0, end - start);
      xhr.upload.addEventListener('progress', (event) => {
        if (activeXhr !== xhr) return;
        const loaded = event.lengthComputable && event.total > 0
          ? Math.min(chunkSize, Math.round((event.loaded / event.total) * chunkSize))
          : Math.min(chunkSize, event.loaded || 0);
        if (typeof onChunkProgress === 'function') onChunkProgress(loaded);
      });

      xhr.addEventListener('load', () => {
        if (activeXhr === xhr) activeXhr = null;
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          data = {};
        }
        if (xhr.status === 401) {
          if (data && data.needsGoogleReauth) {
            googleDriveAccessToken = '';
            renderGoogleDriveStatus(googleDriveInfo);
            reject(new Error(data.error || 'Google Drive session expired. Click Sign in with Google again.'));
            return;
          }
          forceLockout('Your admin session expired.');
          resolve({ unauthorized: true });
          return;
        }
        if (xhr.status < 200 || xhr.status >= 300 || !data.ok) {
          reject(new Error(data.error || 'Google Drive chunk upload failed (HTTP ' + xhr.status + ').'));
          return;
        }
        if (typeof onChunkProgress === 'function') onChunkProgress(chunkSize);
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

      xhr.send(blob);
    });
  }

  async function uploadFileToGoogleDrive({ file, purpose, onProgress, onFinalizing }) {
    if (uploadCanceled) return { canceled: true };
    if (!googleDriveAccessToken) {
      throw new Error('Google Drive sign-in is required in this browser session. Click Sign in with Google on the right.');
    }

    const totalSize = Number(file.size) || 0;
    const mimeType = file.type || (purpose === 'cover' ? 'image/jpeg' : 'application/octet-stream');

    const initRes = await fetch('/api/google-drive/upload/init', {
      method: 'POST',
      credentials: 'same-origin',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        purpose: purpose === 'cover' ? 'cover' : 'release',
        fileName: file.name,
        sizeBytes: totalSize,
        mimeType,
      }),
    });

    const initData = await initRes.json().catch(() => ({}));
    if (initRes.status === 401) {
      if (initData && initData.needsGoogleReauth) {
        googleDriveAccessToken = '';
        renderGoogleDriveStatus(googleDriveInfo);
        throw new Error(initData.error || 'Google Drive session expired. Click Sign in with Google again.');
      }
      forceLockout('Your admin session expired.');
      return { unauthorized: true };
    }
    if (!initRes.ok || !initData.ok) {
      throw new Error(initData.error || 'Could not initialize Google Drive upload.');
    }

    const sessionId = String(initData.uploadSessionId || '');
    if (!sessionId) {
      throw new Error('Google Drive upload session ID missing.');
    }
    const chunkSize = Math.max(256 * 1024, Number(initData.chunkSize) || GOOGLE_DRIVE_CHUNK_SIZE);
    activeGoogleDriveSessionId = sessionId;

    let finalData = null;
    for (let start = 0; start < totalSize; start += chunkSize) {
      if (uploadCanceled) return { canceled: true };
      const end = Math.min(totalSize, start + chunkSize);
      const isLast = end >= totalSize;
      if (isLast && typeof onFinalizing === 'function') {
        // Defer finalizing notification until right before response on final chunk
      }
      const chunkRes = await uploadChunkToGoogleDrive({
        sessionId,
        blob: file.slice(start, end),
        start,
        end,
        totalSize,
        mimeType,
        onChunkProgress: (loadedInChunk) => {
          if (typeof onProgress === 'function') {
            onProgress(Math.min(totalSize, start + loadedInChunk));
          }
          if (isLast && loadedInChunk >= end - start && typeof onFinalizing === 'function') {
            onFinalizing();
          }
        },
      });
      if (!chunkRes || chunkRes.unauthorized || chunkRes.canceled) {
        return chunkRes || { canceled: true };
      }
      if (chunkRes.data && chunkRes.data.complete) {
        finalData = chunkRes.data;
      }
    }

    activeGoogleDriveSessionId = '';
    if (!finalData) {
      throw new Error('Google Drive did not confirm upload completion.');
    }
    if (typeof onProgress === 'function') onProgress(totalSize);
    return { ok: true, data: finalData };
  }

  async function uploadAssetToCloud({ file, purpose, storageTarget, onProgress, onFinalizing }) {
    if (purpose === 'cover') {
      if (storageTarget === 'GOOGLE_DRIVE') {
        return uploadFileToGoogleDrive({
          file,
          purpose: 'cover',
          onProgress,
          onFinalizing,
        });
      }
      // Prefer public DarkRed Native S3 cover URL when connected; fallback to TeraBox or Google Drive
      if (isCloudConnected) {
        return streamFileToCloudS3({
          file,
          endpoint: '/api/cloud/upload-cover',
          prefixFolder: 'mediafire-covers',
          onProgress,
          onFinalizing,
        });
      }
      if (storageTarget === 'TERABOX_CLOUD' || isTeraBoxConnected) {
        return uploadFileToTeraBox({
          file,
          purpose: 'cover',
          onProgress,
          onFinalizing,
        });
      }
      return uploadFileToGoogleDrive({
        file,
        purpose: 'cover',
        onProgress,
        onFinalizing,
      });
    }

    if (storageTarget === 'GOOGLE_DRIVE') {
      return uploadFileToGoogleDrive({
        file,
        purpose: 'release',
        onProgress,
        onFinalizing,
      });
    }
    if (storageTarget === 'TERABOX_CLOUD') {
      return uploadFileToTeraBox({
        file,
        purpose: 'release',
        onProgress,
        onFinalizing,
      });
    }
    return streamFileToCloudS3({
      file,
      endpoint: '/api/cloud/upload-file',
      prefixFolder: 'mediafire-render',
      onProgress,
      onFinalizing,
    });
  }

  async function startStagedUpload() {
    if (isUploading) return;
    if (stagedFiles.length === 0) {
      setBanner('admin-banner', 'Select at least one file to stage before uploading.', 'err');
      return;
    }

    const uploadTarget = activeStorageProvider === 'GOOGLE_DRIVE'
      ? 'GOOGLE_DRIVE'
      : activeStorageProvider === 'TERABOX_CLOUD'
        ? 'TERABOX_CLOUD'
        : 'DARKRED_DB_URL';

    if (uploadTarget === 'GOOGLE_DRIVE') {
      if (!isGoogleDriveConnected || !googleDriveAccessToken) {
        connTabTouched = true;
        activeConnTab = 'gdrive';
        syncConnTabUi();
        setBanner(
          'admin-banner',
          !isGoogleDriveConnected
            ? 'Google Drive is not connected. Click Sign in with Google on the right first.'
            : 'Click Sign in with Google on the right to refresh your upload session.',
          'warn'
        );
        return;
      }
    } else if (uploadTarget === 'TERABOX_CLOUD' && !isTeraBoxConnected) {
      setBanner(
        'admin-banner',
        'TeraBox Cloud Storage is not connected. Connect TeraBox or switch Upload To -> Google Drive / DarkRed S3.',
        'err'
      );
      return;
    } else if (uploadTarget === 'DARKRED_DB_URL' && !isCloudConnected) {
      setBanner(
        'admin-banner',
        'DarkRed Native S3 (DARKRED_DB_URL) is not connected. Connect your cloud bucket or switch Upload To -> Google Drive.',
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
    activeTeraBoxSessionId = '';
    activeGoogleDriveSessionId = '';
    isUploading = true;
    setBanner('admin-banner', '', '');
    renderStagedQueue();

    const cloudName = uploadTarget === 'GOOGLE_DRIVE'
      ? 'Google Drive'
      : uploadTarget === 'TERABOX_CLOUD'
        ? 'TeraBox Cloud'
        : 'DarkRed Native S3';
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
          ? 'Confirming in ' + cloudName + '...'
          : formatEta(effectiveSpeed > 0 ? remainingBytes / effectiveSpeed : Infinity),
      });
    };

    updateProgressUi({
      phase: 'Connecting stream to ' + cloudName + '...',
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
          const coverTargetName = uploadTarget === 'GOOGLE_DRIVE'
            ? 'Google Drive'
            : (isCloudConnected ? 'Native S3' : (isTeraBoxConnected ? 'TeraBox' : 'Google Drive'));
          const coverPhase = 'Streaming cover photo to ' + coverTargetName + '...';
          const coverRes = await uploadAssetToCloud({
            file: item.photoFile,
            purpose: 'cover',
            storageTarget: uploadTarget,
            onProgress: (bytesInFile) => {
              reportProgress(uploadedBeforeCurrentFile + bytesInFile, coverPhase, false);
            },
            onFinalizing: () => {
              reportProgress(uploadedBeforeCurrentFile + (Number(item.photoFile.size) || 0), 'Confirming cover in ' + coverTargetName + '...', true);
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
            ? 'Streaming file ' + globalIndex + '/' + totalFilesCount + ' to ' + cloudName + ': ' + file.name
            : 'Streaming ' + item.title + ' to ' + cloudName + '...';

          if (uploadTarget === 'TERABOX_CLOUD') {
            reportProgress(uploadedBeforeCurrentFile, 'Hashing 4 MB slices: ' + file.name, false);
          }

          const streamRes = await uploadAssetToCloud({
            file,
            purpose: 'release',
            storageTarget: uploadTarget,
            onProgress: (bytesInFile) => {
              reportProgress(uploadedBeforeCurrentFile + bytesInFile, fileLabel, false);
            },
            onFinalizing: () => {
              reportProgress(uploadedBeforeCurrentFile + (Number(file.size) || 0), 'Confirming in ' + cloudName + '...', true);
            },
          });

          if (!streamRes || streamRes.unauthorized || streamRes.canceled) return;
          const cloudFile = streamRes.data && streamRes.data.file ? streamRes.data.file : null;
          if (!cloudFile || !cloudFile.id) {
            throw new Error(cloudName + ' did not return a file ID for "' + file.name + '".');
          }

          if (fIdx === 0) {
            primaryCloudFile = cloudFile;
            primaryOriginalName = file.name;
            primaryLabel = String(entry.label || '').trim();
          } else {
            attachments.push({
              storage: uploadTarget,
              remoteId: cloudFile.id,
              driveFileId: cloudFile.driveFileId || '',
              fsId: cloudFile.fsId || '',
              remotePath: cloudFile.remotePath || '',
              md5: cloudFile.md5 || '',
              originalName: file.name,
              label: String(entry.label || '').trim(),
              sizeBytes: Number(file.size) || Number(cloudFile.sizeBytes) || 0,
              sha256: cloudFile.sha256 || cloudFile.md5 || '',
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
            storage: uploadTarget,
            primaryRemoteId: primaryCloudFile.id,
            driveFileId: primaryCloudFile.driveFileId || '',
            fsId: primaryCloudFile.fsId || '',
            remotePath: primaryCloudFile.remotePath || '',
            md5: primaryCloudFile.md5 || '',
            sizeBytes: Number(primaryCloudFile.sizeBytes) || 0,
            uploadedAt: primaryCloudFile.uploadedAt || new Date().toISOString(),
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
          throw new Error(commitData.error || 'Failed to save release "' + item.title + '" to Cloud metadata.');
        }

        uploadedReleases += 1;
      }

      if (uploadCanceled) return;
      const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.01);
      const avgSpeedBps = totalFileBytes / elapsedSec;
      isUploading = false;
      activeTeraBoxSessionId = '';
      activeGoogleDriveSessionId = '';
      clearStagedFiles();
      resetProgressUi();
      renderStagedQueue();
      const summaryLabel =
        uploadedFilesDone > uploadedReleases
          ? uploadedReleases + (uploadedReleases === 1 ? ' release' : ' releases') + ' (' + uploadedFilesDone + ' files)'
          : uploadedReleases + (uploadedReleases === 1 ? ' release' : ' releases');
      setBanner(
        'admin-banner',
        'Uploaded ' + summaryLabel + ' directly to ' + cloudName + ' (avg ' + formatSpeed(avgSpeedBps) + ').',
        'ok'
      );
      showToast('Uploaded to ' + cloudName + '!', 'ok');
      await loadDashboardData();
    } catch (err) {
      if (uploadCanceled) return;
      isUploading = false;
      activeTeraBoxSessionId = '';
      activeGoogleDriveSessionId = '';
      resetProgressUi();
      renderStagedQueue();
      setBanner(
        'admin-banner',
        err instanceof Error && err.message && err.message !== 'NETWORK_ERROR'
          ? err.message
          : cloudName + ' upload failed. Nothing was saved to Render — check connection and retry.',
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

  async function handleSelectStorageProvider(nextProvider) {
    if (isUploading) {
      showToast('Wait for the active upload to finish or cancel it first.', 'err');
      return;
    }
    if (nextProvider === 'GOOGLE_DRIVE' && !isGoogleDriveConnected) {
      connTabTouched = true;
      activeConnTab = 'gdrive';
      syncConnTabUi();
      setBanner('admin-banner', 'Sign in with Google on the right before selecting Google Drive as your upload target.', 'warn');
      return;
    }
    if (nextProvider === 'TERABOX_CLOUD' && !isTeraBoxConnected) {
      connTabTouched = true;
      activeConnTab = 'terabox';
      syncConnTabUi();
      setBanner('admin-banner', 'Connect TeraBox Cloud Storage on the right before selecting it as upload target.', 'warn');
      return;
    }
    if (nextProvider === 'DARKRED_DB_URL' && !isCloudConnected) {
      connTabTouched = true;
      activeConnTab = 'darkred';
      syncConnTabUi();
      setBanner('admin-banner', 'Connect DarkRed Native S3 on the right before selecting it as upload target.', 'warn');
      return;
    }
    try {
      const res = await fetch('/api/storage/provider', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ provider: nextProvider }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        showToast(data.error || 'Could not switch storage target.', 'err');
        return;
      }
      activeStorageProvider = data.activeStorageProvider || nextProvider;
      syncStorageTargetUi();
      const targetName = activeStorageProvider === 'GOOGLE_DRIVE'
        ? 'Google Drive'
        : activeStorageProvider === 'TERABOX_CLOUD'
          ? 'TeraBox Cloud'
          : 'DarkRed Native S3';
      showToast('Active upload target: ' + targetName, 'ok');
    } catch {
      showToast('Network error switching upload target.', 'err');
    }
  }

  async function handleConnectTeraBoxCookie(e) {
    e.preventDefault();
    if (teraBoxAuthMode === 'oauth') {
      await handleConnectTeraBoxToken();
      return;
    }
    const domain = document.getElementById('tb-domain').value;
    const folder = document.getElementById('tb-folder').value.trim() || '/DarkRedVault';
    const cookie = document.getElementById('tb-cookie').value.trim();
    const btn = document.getElementById('tb-connect-btn');

    if (!cookie) {
      setBanner('admin-banner', 'Paste your TeraBox ndus cookie or Cookie header.', 'err');
      return;
    }

    btn.disabled = true;
    setBanner('admin-banner', '', '');
    try {
      const res = await fetch('/api/terabox/connect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ mode: 'cookie', domain, folder, cookie }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setBanner('admin-banner', data.error || 'TeraBox connection failed.', 'err');
        return;
      }
      document.getElementById('tb-cookie').value = '';
      setBanner('admin-banner', 'Connected to TeraBox Cloud Storage! Files will now stream directly in 4 MB chunks.', 'ok');
      showToast('TeraBox connected!', 'ok');
      await loadDashboardData();
    } catch {
      setBanner('admin-banner', 'Network error while connecting TeraBox.', 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function handleConnectTeraBoxToken() {
    const domain = document.getElementById('tb-domain').value;
    const folder = document.getElementById('tb-folder').value.trim() || '/DarkRedVault';
    const accessToken = document.getElementById('tb-access-token').value.trim();
    const btn = document.getElementById('tb-connect-token-btn');

    if (!accessToken) {
      setBanner('admin-banner', 'Paste an Open Platform access_token or click Authorize via OAuth.', 'err');
      return;
    }

    btn.disabled = true;
    setBanner('admin-banner', '', '');
    try {
      const res = await fetch('/api/terabox/connect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ mode: 'oauth', domain, folder, accessToken }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setBanner('admin-banner', data.error || 'TeraBox token connection failed.', 'err');
        return;
      }
      document.getElementById('tb-access-token').value = '';
      setBanner('admin-banner', 'Connected to TeraBox via Open Platform OAuth!', 'ok');
      showToast('TeraBox connected!', 'ok');
      await loadDashboardData();
    } catch {
      setBanner('admin-banner', 'Network error while verifying TeraBox token.', 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function handleStartTeraBoxOAuth() {
    const domain = document.getElementById('tb-domain').value;
    const folder = document.getElementById('tb-folder').value.trim() || '/DarkRedVault';
    const btn = document.getElementById('tb-oauth-popup-btn');
    btn.disabled = true;
    setBanner('admin-banner', '', '');
    try {
      const qp = new URLSearchParams({ domain, folder });
      const res = await fetch('/api/terabox/oauth/url?' + qp.toString(), {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !data.url) {
        setBanner('admin-banner', data.error || 'Unable to generate TeraBox OAuth URL.', 'err');
        return;
      }
      const popup = window.open(data.url, 'terabox_oauth', 'width=560,height=700,noopener=no');
      if (!popup) {
        setBanner('admin-banner', 'Popup blocked. Allow popups for this site and click Authorize via OAuth again.', 'warn');
      }
    } catch {
      setBanner('admin-banner', 'Network error starting TeraBox OAuth.', 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function handleDisconnectTeraBox() {
    const btn = document.getElementById('tb-disconnect-btn');
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/terabox/disconnect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        showToast(data.error || 'Disconnect failed.', 'err');
        return;
      }
      showToast('TeraBox disconnected.', 'ok');
      await loadDashboardData();
    } catch {
      showToast('Network error disconnecting TeraBox.', 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function closeTeraBoxBrowseModal() {
    const modal = document.getElementById('tb-browse-modal');
    if (modal) modal.hidden = true;
    setBanner('tb-browse-banner', '', '');
  }

  async function openTeraBoxBrowseModal(startDir) {
    if (!isTeraBoxConnected) {
      setBanner('admin-banner', 'Connect TeraBox Cloud Storage first.', 'warn');
      return;
    }
    const modal = document.getElementById('tb-browse-modal');
    if (modal) modal.hidden = false;
    const initialDir = startDir || (teraBoxInfo && teraBoxInfo.folder) || '/DarkRedVault';
    await loadTeraBoxBrowseFolder(initialDir);
  }

  async function loadTeraBoxBrowseFolder(dir) {
    const cleanDir = String(dir || '/').trim() || '/';
    teraBoxBrowseDir = cleanDir;
    const pathEl = document.getElementById('tb-browse-path');
    const upBtn = document.getElementById('tb-browse-up-btn');
    const listEl = document.getElementById('tb-browse-list');
    if (pathEl) pathEl.textContent = cleanDir;
    if (upBtn) upBtn.disabled = cleanDir === '/';
    setBanner('tb-browse-banner', '', '');
    if (listEl) {
      const loading = document.createElement('div');
      loading.style.padding = '20px';
      loading.style.color = 'var(--text-muted)';
      loading.style.textAlign = 'center';
      loading.textContent = 'Loading TeraBox folder...';
      listEl.replaceChildren(loading);
    }

    try {
      const res = await fetch('/api/terabox/files?dir=' + encodeURIComponent(cleanDir), {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setBanner('tb-browse-banner', data.error || 'Could not load TeraBox folder.', 'err');
        if (listEl) listEl.replaceChildren();
        return;
      }

      const items = Array.isArray(data.items) ? data.items : [];
      if (!listEl) return;
      listEl.replaceChildren();

      if (items.length === 0) {
        const empty = document.createElement('div');
        empty.style.padding = '24px';
        empty.style.color = 'var(--text-muted)';
        empty.style.textAlign = 'center';
        empty.textContent = 'This TeraBox folder is empty.';
        listEl.appendChild(empty);
        return;
      }

      for (const it of items) {
        const row = document.createElement('div');
        row.className = 'tb-browse-row';

        const meta = document.createElement('div');
        meta.className = 'tb-browse-meta';
        const nameEl = document.createElement('div');
        nameEl.className = 'tb-browse-name mono';
        nameEl.textContent = (it.isDir ? '[Folder] ' : '') + it.name;
        const subEl = document.createElement('div');
        subEl.className = 'tb-browse-sub mono tabular';
        subEl.textContent = it.isDir
          ? it.path
          : formatBytes(it.sizeBytes) + (it.published ? ' · Published in Store' : '');
        meta.appendChild(nameEl);
        meta.appendChild(subEl);

        const actions = document.createElement('div');
        if (it.isDir) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'btn btn-secondary';
          openBtn.style.minHeight = '34px';
          openBtn.style.padding = '4px 12px';
          openBtn.textContent = 'Open';
          openBtn.addEventListener('click', () => loadTeraBoxBrowseFolder(it.path));
          actions.appendChild(openBtn);
        } else {
          const pubBtn = document.createElement('button');
          pubBtn.type = 'button';
          pubBtn.className = it.published ? 'btn btn-ghost' : 'btn btn-primary';
          pubBtn.style.minHeight = '34px';
          pubBtn.style.padding = '4px 12px';
          pubBtn.textContent = it.published ? 'Published' : 'Publish to Store';
          pubBtn.disabled = Boolean(it.published);
          pubBtn.addEventListener('click', () => importTeraBoxFile(it, pubBtn));
          actions.appendChild(pubBtn);
        }

        row.appendChild(meta);
        row.appendChild(actions);
        listEl.appendChild(row);
      }
    } catch {
      setBanner('tb-browse-banner', 'Network error reading TeraBox folder.', 'err');
      if (listEl) listEl.replaceChildren();
    }
  }

  async function importTeraBoxFile(item, btnEl) {
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Publishing...';
    }
    try {
      const res = await fetch('/api/terabox/import', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          fsId: item.fsId,
          path: item.path,
          originalName: item.name,
          sizeBytes: item.sizeBytes,
          md5: item.md5 || '',
        }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setBanner('tb-browse-banner', data.error || 'Could not publish TeraBox file.', 'err');
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.textContent = 'Publish to Store';
        }
        return;
      }
      if (btnEl) {
        btnEl.textContent = 'Published';
        btnEl.className = 'btn btn-ghost';
      }
      showToast('Published "' + item.name + '" to Store!', 'ok');
      await loadDashboardData();
    } catch {
      setBanner('tb-browse-banner', 'Network error publishing TeraBox file.', 'err');
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = 'Publish to Store';
      }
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

  function resolveGdConfirm(result) {
    const modal = document.getElementById('gd-confirm-modal');
    if (modal) modal.hidden = true;
    if (gdConfirmResolver) {
      const fn = gdConfirmResolver;
      gdConfirmResolver = null;
      fn(result);
    }
  }

  function openGdConfirmDialog(opts) {
    if (gdConfirmResolver) {
      resolveGdConfirm({ confirmed: false, deleteDriveFiles: false });
    }
    const modal = document.getElementById('gd-confirm-modal');
    const titleEl = document.getElementById('gd-confirm-title');
    const descEl = document.getElementById('gd-confirm-desc');
    const extraWrap = document.getElementById('gd-confirm-extra-wrap');
    const cb = document.getElementById('gd-confirm-delete-drive');
    const cbLabel = document.getElementById('gd-confirm-delete-drive-label');
    const proceedBtn = document.getElementById('gd-confirm-proceed-btn');

    if (titleEl) titleEl.textContent = opts.title || 'Confirm Google Drive Action';
    if (descEl) descEl.textContent = opts.description || 'Are you sure you want to proceed?';
    if (proceedBtn) proceedBtn.textContent = opts.confirmText || 'Confirm';

    if (extraWrap && cb && cbLabel) {
      if (opts.showDriveCheckbox) {
        extraWrap.hidden = false;
        cb.checked = Boolean(opts.driveCheckboxChecked);
        cb.disabled = Boolean(opts.driveCheckboxDisabled);
        cbLabel.textContent = opts.driveCheckboxLabel || 'Also permanently delete file(s) from Google Drive';
      } else {
        extraWrap.hidden = true;
        cb.checked = false;
        cb.disabled = false;
      }
    }
    if (modal) modal.hidden = false;

    return new Promise((resolve) => {
      gdConfirmResolver = resolve;
    });
  }

  async function confirmAndDeleteGoogleDriveRelease(mod) {
    const fCount = Array.isArray(mod.files) && mod.files.length > 0 ? mod.files.length : (Number(mod.fileCount) || 1);
    const hasToken = Boolean(googleDriveAccessToken);
    const res = await openGdConfirmDialog({
      title: 'Delete Google Drive Release',
      description:
        'Remove "' + (mod.title || mod.originalName) + '" (' + fCount + (fCount === 1 ? ' file' : ' files') + ') from the DarkRed Store?',
      confirmText: 'Delete Release',
      showDriveCheckbox: true,
      driveCheckboxChecked: hasToken,
      driveCheckboxDisabled: !hasToken,
      driveCheckboxLabel: hasToken
        ? 'Also permanently delete ' + (fCount === 1 ? 'this file' : 'all ' + fCount + ' files') + ' from Google Drive'
        : 'Also delete from Google Drive (Sign in with Google first to enable)',
    });
    if (!res || !res.confirmed) return;
    await deleteMod(mod.id, Boolean(res.deleteDriveFiles && hasToken));
  }

  async function ensureGoogleFirebaseAuth() {
    if (gdFirebaseAuth && gdFirebaseSdk) {
      return gdFirebaseSdk;
    }
    const cfgRes = await fetch('/api/google-drive/firebase-config', {
      credentials: 'same-origin',
      headers: authHeaders(),
    });
    if (cfgRes.status === 401) {
      forceLockout('Your admin session expired.');
      throw new Error('SESSION_EXPIRED');
    }
    const cfgData = await cfgRes.json().catch(() => ({}));
    if (!cfgRes.ok || !cfgData.ok || !cfgData.config) {
      throw new Error(cfgData.error || 'Google sign-in configuration is unavailable.');
    }

    const [appMod, authMod] = await Promise.all([
      import('https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js'),
      import('https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js'),
    ]);
    const existingApps = typeof appMod.getApps === 'function' ? appMod.getApps() : [];
    const existing = existingApps.find((a) => a && a.name === 'DarkRedGoogleDrive');
    const app = existing || appMod.initializeApp(cfgData.config, 'DarkRedGoogleDrive');
    const auth = authMod.getAuth(app);

    authMod.onAuthStateChanged(auth, (user) => {
      if (!user) {
        googleDriveAccessToken = '';
        if (isAdminUnlocked) renderGoogleDriveStatus(googleDriveInfo);
      }
    });

    gdFirebaseAuth = auth;
    gdFirebaseSdk = {
      auth,
      authMod,
      scopes: Array.isArray(cfgData.scopes) && cfgData.scopes.length > 0
        ? cfgData.scopes
        : ['https://www.googleapis.com/auth/drive.file'],
    };
    return gdFirebaseSdk;
  }

  async function handleGoogleDriveSignIn() {
    const btn = document.getElementById('gd-signin-btn');
    if (btn) btn.disabled = true;
    setBanner('admin-banner', '', '');
    try {
      const { auth, authMod, scopes } = await ensureGoogleFirebaseAuth();
      const provider = new authMod.GoogleAuthProvider();
      for (const s of scopes) {
        provider.addScope(s);
      }
      provider.setCustomParameters({ prompt: 'consent select_account' });

      const result = await authMod.signInWithPopup(auth, provider);
      const cred = authMod.GoogleAuthProvider.credentialFromResult(result);
      const accessToken = cred && cred.accessToken ? String(cred.accessToken).trim() : '';
      if (!accessToken) {
        throw new Error('Google sign-in did not return a Drive access token. Allow Drive permission and try again.');
      }

      const folderInput = document.getElementById('gd-folder-name');
      const folderName = (folderInput && folderInput.value.trim()) || 'DarkRedVault';

      // Cache OAuth access token strictly in JS memory
      googleDriveAccessToken = accessToken;

      const connectRes = await fetch('/api/google-drive/connect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ folderName }),
      });
      if (connectRes.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const connectData = await connectRes.json().catch(() => ({}));
      if (!connectRes.ok || !connectData.ok) {
        googleDriveAccessToken = '';
        throw new Error(connectData.error || 'Could not link Google Drive vault folder.');
      }

      setBanner('admin-banner', 'Connected to Google Drive! Files will stream directly into "' + folderName + '" in 8 MB chunks.', 'ok');
      showToast('Google Drive connected!', 'ok');
      await loadDashboardData();
    } catch (err) {
      if (err && err.message === 'SESSION_EXPIRED') return;
      const code = err && err.code ? String(err.code) : '';
      let msg = err instanceof Error && err.message ? err.message : 'Google Sign-In failed.';
      if (code === 'auth/popup-blocked') {
        msg = 'Popup blocked by browser. Allow popups for this site and tap Sign in with Google again.';
      } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        msg = 'Google Sign-In popup was closed before finishing.';
      }
      setBanner('admin-banner', msg, 'warn');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function handleDisconnectGoogleDrive() {
    const btn = document.getElementById('gd-disconnect-btn');
    if (btn) btn.disabled = true;
    try {
      if (gdFirebaseAuth && gdFirebaseSdk && typeof gdFirebaseSdk.authMod.signOut === 'function') {
        await gdFirebaseSdk.authMod.signOut(gdFirebaseAuth).catch(() => false);
      }
      googleDriveAccessToken = '';
      const res = await fetch('/api/google-drive/disconnect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        showToast(data.error || 'Disconnect failed.', 'err');
        return;
      }
      showToast('Google Drive disconnected.', 'ok');
      await loadDashboardData();
    } catch {
      showToast('Network error disconnecting Google Drive.', 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function closeGoogleDriveBrowseModal() {
    const modal = document.getElementById('gd-browse-modal');
    if (modal) modal.hidden = true;
    setBanner('gd-browse-banner', '', '');
  }

  async function openGoogleDriveBrowseModal() {
    if (!isGoogleDriveConnected) {
      setBanner('admin-banner', 'Sign in with Google first to browse your Google Drive vault.', 'warn');
      return;
    }
    if (!googleDriveAccessToken) {
      connTabTouched = true;
      activeConnTab = 'gdrive';
      syncConnTabUi();
      setBanner('admin-banner', 'Tap Sign in with Google on the right to refresh access before browsing files.', 'warn');
      return;
    }
    const modal = document.getElementById('gd-browse-modal');
    if (modal) modal.hidden = false;
    await loadGoogleDriveBrowseFiles();
  }

  async function loadGoogleDriveBrowseFiles() {
    const folderEl = document.getElementById('gd-browse-folder');
    const listEl = document.getElementById('gd-browse-list');
    if (folderEl) {
      folderEl.textContent = (googleDriveInfo && googleDriveInfo.folderName) || 'DarkRedVault';
    }
    setBanner('gd-browse-banner', '', '');
    if (listEl) {
      const loading = document.createElement('div');
      loading.style.padding = '20px';
      loading.style.color = 'var(--text-muted)';
      loading.style.textAlign = 'center';
      loading.textContent = 'Loading Google Drive vault...';
      listEl.replaceChildren(loading);
    }

    try {
      const res = await fetch('/api/google-drive/files', {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        if (data && data.needsGoogleReauth) {
          googleDriveAccessToken = '';
          renderGoogleDriveStatus(googleDriveInfo);
          setBanner('gd-browse-banner', data.error || 'Google Drive session expired. Close and tap Sign in with Google again.', 'warn');
          if (listEl) listEl.replaceChildren();
          return;
        }
        forceLockout('Your admin session expired.');
        return;
      }
      if (!res.ok || !data.ok) {
        setBanner('gd-browse-banner', data.error || 'Could not load Google Drive vault.', 'err');
        if (listEl) listEl.replaceChildren();
        return;
      }

      const items = Array.isArray(data.items) ? data.items : [];
      if (!listEl) return;
      listEl.replaceChildren();

      if (items.length === 0) {
        const empty = document.createElement('div');
        empty.style.padding = '24px';
        empty.style.color = 'var(--text-muted)';
        empty.style.textAlign = 'center';
        empty.textContent = 'No uploaded files found in this Google Drive folder yet.';
        listEl.appendChild(empty);
        return;
      }

      for (const it of items) {
        const row = document.createElement('div');
        row.className = 'tb-browse-row';

        const meta = document.createElement('div');
        meta.className = 'tb-browse-info';
        const nameEl = document.createElement('div');
        nameEl.className = 'tb-browse-name mono';
        nameEl.textContent = it.name;
        const subEl = document.createElement('div');
        subEl.className = 'tb-browse-meta mono tabular';
        subEl.textContent = formatBytes(it.sizeBytes) + (it.published ? ' · Published in Store' : '');
        meta.appendChild(nameEl);
        meta.appendChild(subEl);

        const actions = document.createElement('div');
        actions.className = 'row-actions';

        const pubBtn = document.createElement('button');
        pubBtn.type = 'button';
        pubBtn.className = it.published ? 'btn btn-ghost' : 'btn btn-primary';
        pubBtn.style.minHeight = '34px';
        pubBtn.style.padding = '4px 12px';
        pubBtn.textContent = it.published ? 'Published' : 'Publish to Store';
        pubBtn.disabled = Boolean(it.published);
        pubBtn.addEventListener('click', () => importGoogleDriveFile(it, pubBtn));
        actions.appendChild(pubBtn);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger';
        delBtn.style.minHeight = '34px';
        delBtn.style.padding = '4px 10px';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', () => deleteGoogleDriveFileFromBrowser(it, delBtn));
        actions.appendChild(delBtn);

        row.appendChild(meta);
        row.appendChild(actions);
        listEl.appendChild(row);
      }
    } catch {
      setBanner('gd-browse-banner', 'Network error reading Google Drive vault.', 'err');
      if (listEl) listEl.replaceChildren();
    }
  }

  async function importGoogleDriveFile(item, btnEl) {
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Publishing...';
    }
    try {
      const res = await fetch('/api/google-drive/import', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          driveFileId: item.driveFileId,
          originalName: item.name,
          sizeBytes: item.sizeBytes,
          md5: item.md5 || '',
        }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setBanner('gd-browse-banner', data.error || 'Could not publish Google Drive file.', 'err');
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.textContent = 'Publish to Store';
        }
        return;
      }
      if (btnEl) {
        btnEl.textContent = 'Published';
        btnEl.className = 'btn btn-ghost';
      }
      showToast('Published "' + item.name + '" to Store!', 'ok');
      await loadDashboardData();
    } catch {
      setBanner('gd-browse-banner', 'Network error publishing Google Drive file.', 'err');
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = 'Publish to Store';
      }
    }
  }

  async function deleteGoogleDriveFileFromBrowser(item, btnEl) {
    const confirmed = await openGdConfirmDialog({
      title: 'Delete File from Google Drive',
      description:
        'Permanently delete "' + item.name + '" (' + formatBytes(item.sizeBytes) + ') from your Google Drive vault folder? This cannot be undone.',
      confirmText: 'Delete from Drive',
      showDriveCheckbox: false,
    });
    if (!confirmed || !confirmed.confirmed) return;

    if (btnEl) btnEl.disabled = true;
    try {
      const res = await fetch('/api/google-drive/files/' + encodeURIComponent(item.driveFileId), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        if (data && data.needsGoogleReauth) {
          googleDriveAccessToken = '';
          renderGoogleDriveStatus(googleDriveInfo);
          setBanner('gd-browse-banner', data.error || 'Google Drive session expired. Tap Sign in with Google again.', 'warn');
          if (btnEl) btnEl.disabled = false;
          return;
        }
        forceLockout('Your admin session expired.');
        return;
      }
      if (!res.ok || !data.ok) {
        setBanner('gd-browse-banner', data.error || 'Could not delete Google Drive file.', 'err');
        if (btnEl) btnEl.disabled = false;
        return;
      }
      showToast('Deleted "' + item.name + '" from Google Drive.', 'ok');
      await loadGoogleDriveBrowseFiles();
    } catch {
      setBanner('gd-browse-banner', 'Network error deleting Google Drive file.', 'err');
      if (btnEl) btnEl.disabled = false;
    }
  }

  document.getElementById('auth-form').addEventListener('submit', handleAuthSubmit);
  document.getElementById('signout-btn').addEventListener('click', handleLogout);
  document.getElementById('top-auth-btn').addEventListener('click', handleLogout);
  document.getElementById('refresh-admin-btn').addEventListener('click', loadDashboardData);
  document.getElementById('connect-form').addEventListener('submit', handleConnectDb);

  document.querySelectorAll('[data-storage-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      handleSelectStorageProvider(btn.getAttribute('data-storage-target'));
    });
  });
  document.querySelectorAll('[data-conn-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      connTabTouched = true;
      const tab = btn.getAttribute('data-conn-tab');
      activeConnTab = tab === 'darkred' ? 'darkred' : tab === 'terabox' ? 'terabox' : 'gdrive';
      syncConnTabUi();
    });
  });
  document.getElementById('gd-signin-btn').addEventListener('click', handleGoogleDriveSignIn);
  document.getElementById('gd-disconnect-btn').addEventListener('click', handleDisconnectGoogleDrive);
  document.getElementById('gd-browse-btn').addEventListener('click', openGoogleDriveBrowseModal);
  document.getElementById('gd-browse-close-btn').addEventListener('click', closeGoogleDriveBrowseModal);
  document.getElementById('gd-browse-refresh-btn').addEventListener('click', loadGoogleDriveBrowseFiles);
  document.getElementById('gd-browse-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeGoogleDriveBrowseModal();
  });
  document.getElementById('gd-confirm-cancel-btn').addEventListener('click', () => {
    resolveGdConfirm({ confirmed: false, deleteDriveFiles: false });
  });
  document.getElementById('gd-confirm-proceed-btn').addEventListener('click', () => {
    const cb = document.getElementById('gd-confirm-delete-drive');
    resolveGdConfirm({
      confirmed: true,
      deleteDriveFiles: Boolean(cb && !cb.disabled && cb.checked),
    });
  });
  document.getElementById('gd-confirm-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      resolveGdConfirm({ confirmed: false, deleteDriveFiles: false });
    }
  });
  document.querySelectorAll('[data-tb-auth-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      teraBoxAuthMode = btn.getAttribute('data-tb-auth-mode') === 'oauth' ? 'oauth' : 'cookie';
      syncTeraBoxAuthModeUi();
    });
  });
  document.getElementById('tb-connect-form').addEventListener('submit', handleConnectTeraBoxCookie);
  document.getElementById('tb-connect-token-btn').addEventListener('click', handleConnectTeraBoxToken);
  document.getElementById('tb-oauth-popup-btn').addEventListener('click', handleStartTeraBoxOAuth);
  document.getElementById('tb-disconnect-btn').addEventListener('click', handleDisconnectTeraBox);
  document.getElementById('tb-browse-btn').addEventListener('click', () => openTeraBoxBrowseModal());
  document.getElementById('tb-browse-close-btn').addEventListener('click', closeTeraBoxBrowseModal);
  document.getElementById('tb-browse-refresh-btn').addEventListener('click', () => loadTeraBoxBrowseFolder(teraBoxBrowseDir));
  document.getElementById('tb-browse-up-btn').addEventListener('click', () => {
    const parts = teraBoxBrowseDir.replace(/\/+$/, '').split('/').filter(Boolean);
    parts.pop();
    loadTeraBoxBrowseFolder(parts.length > 0 ? '/' + parts.join('/') : '/');
  });
  document.getElementById('tb-browse-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeTeraBoxBrowseModal();
  });

  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.provider !== 'terabox') return;
    if (msg.type === 'OAUTH_AUTH_SUCCESS') {
      setBanner('admin-banner', 'TeraBox Open Platform OAuth connected!', 'ok');
      showToast('TeraBox OAuth connected!', 'ok');
      void loadDashboardData();
    } else if (msg.type === 'OAUTH_AUTH_ERROR') {
      setBanner('admin-banner', msg.error || 'TeraBox OAuth authorization failed.', 'err');
    }
  });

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
      storage: mod.storage === 'GOOGLE_DRIVE'
        ? 'GOOGLE_DRIVE'
        : mod.storage === 'TERABOX_CLOUD'
          ? 'TERABOX_CLOUD'
          : 'DARKRED_DB_URL',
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
      storage: 'DARKRED_DB_URL',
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

    const isGoogleDriveEdit = editState.storage === 'GOOGLE_DRIVE';
    const isTeraBoxEdit = editState.storage === 'TERABOX_CLOUD';
    if (!isGoogleDriveEdit && !isTeraBoxEdit && !isCloudConnected) {
      setBanner('edit-banner', 'DarkRed Cloud Native S3 (DARKRED_DB_URL) is not connected. Connect before saving.', 'err');
      return;
    }
    if ((isTeraBoxEdit || isGoogleDriveEdit) && !isGoogleDriveConnected && !isTeraBoxConnected && !isCloudConnected) {
      setBanner('edit-banner', 'Connect Google Drive, TeraBox Cloud, or DarkRed Native S3 before saving.', 'err');
      return;
    }

    const addTarget = activeStorageProvider === 'GOOGLE_DRIVE' && isGoogleDriveConnected && googleDriveAccessToken
      ? 'GOOGLE_DRIVE'
      : activeStorageProvider === 'TERABOX_CLOUD' && isTeraBoxConnected
        ? 'TERABOX_CLOUD'
        : isCloudConnected
          ? 'DARKRED_DB_URL'
          : (isGoogleDriveConnected && googleDriveAccessToken)
            ? 'GOOGLE_DRIVE'
            : isTeraBoxConnected
              ? 'TERABOX_CLOUD'
              : '';
    if (editState.pendingFiles.length > 0 && !addTarget) {
      setBanner('edit-banner', 'Sign in with Google Drive, or connect TeraBox / DarkRed S3 before uploading additional files.', 'err');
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

      // 1. Stream any newly added files directly to active Cloud Storage & attach metadata
      if (editState.pendingFiles.length > 0) {
        const totalPendingBytes = editState.pendingFiles.reduce((s, pf) => s + (Number(pf.file.size) || 0), 0);
        let uploadedPendingBytes = 0;
        const pendingCopy = [...editState.pendingFiles];
        const addCloudName = addTarget === 'GOOGLE_DRIVE'
          ? 'Google Drive'
          : addTarget === 'TERABOX_CLOUD'
            ? 'TeraBox Cloud'
            : 'Native S3';

        for (let i = 0; i < pendingCopy.length; i += 1) {
          const pf = pendingCopy[i];
          const phase = 'Streaming file ' + (i + 1) + '/' + pendingCopy.length + ' to ' + addCloudName + ': ' + pf.file.name;
          setEditProgressUi(true, phase, totalPendingBytes > 0 ? (uploadedPendingBytes / totalPendingBytes) * 100 : 0);

          const streamRes = await uploadAssetToCloud({
            file: pf.file,
            purpose: 'release',
            storageTarget: addTarget,
            onProgress: (bytesInFile) => {
              const pct = totalPendingBytes > 0 ? ((uploadedPendingBytes + bytesInFile) / totalPendingBytes) * 100 : 100;
              setEditProgressUi(true, phase, pct);
            },
            onFinalizing: () => {
              setEditProgressUi(true, 'Attaching ' + pf.file.name + '...', 99);
            },
          });
          if (!streamRes || streamRes.unauthorized || streamRes.canceled) {
            return;
          }
          const cloudFile = streamRes.data && streamRes.data.file ? streamRes.data.file : null;
          if (!cloudFile || !cloudFile.id) {
            throw new Error(addCloudName + ' did not return a file ID for "' + pf.file.name + '".');
          }

          const attachHttp = await fetch('/api/admin/mods/' + encodeURIComponent(editState.modId) + '/attachments', {
            method: 'POST',
            credentials: 'same-origin',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              storage: addTarget,
              remoteId: cloudFile.id,
              driveFileId: cloudFile.driveFileId || '',
              fsId: cloudFile.fsId || '',
              remotePath: cloudFile.remotePath || '',
              md5: cloudFile.md5 || '',
              originalName: pf.file.name,
              label: String(pf.label || '').trim(),
              sizeBytes: Number(pf.file.size) || Number(cloudFile.sizeBytes) || 0,
              sha256: cloudFile.sha256 || cloudFile.md5 || '',
              uploadedAt: cloudFile.uploadedAt || new Date().toISOString(),
            }),
          });
          if (attachHttp.status === 401) {
            forceLockout('Your admin session expired.');
            return;
          }
          const attachData = await attachHttp.json().catch(() => ({}));
          if (!attachHttp.ok || !attachData.ok) {
            throw new Error(attachData.error || 'Could not attach "' + pf.file.name + '" in cloud metadata.');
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

      // 2. Stream new/edited cover photo directly to Cloud Storage (if selected)
      let newPhotoUrl = '';
      if (editState.photoFile) {
        const photoSize = Number(editState.photoFile.size) || 0;
        const coverTarget = (isGoogleDriveEdit && isGoogleDriveConnected && googleDriveAccessToken)
          ? 'GOOGLE_DRIVE'
          : isCloudConnected
            ? 'DARKRED_DB_URL'
            : (isTeraBoxConnected ? 'TERABOX_CLOUD' : 'GOOGLE_DRIVE');
        const coverTargetName = coverTarget === 'GOOGLE_DRIVE'
          ? 'Google Drive'
          : coverTarget === 'TERABOX_CLOUD'
            ? 'TeraBox'
            : 'Native S3';
        setEditProgressUi(true, 'Streaming cover photo to ' + coverTargetName + '...', 10);
        const coverRes = await uploadAssetToCloud({
          file: editState.photoFile,
          purpose: 'cover',
          storageTarget: coverTarget,
          onProgress: (bytesInFile) => {
            const pct = photoSize > 0 ? (bytesInFile / photoSize) * 100 : 100;
            setEditProgressUi(true, 'Streaming cover photo to ' + coverTargetName + '...', pct);
          },
          onFinalizing: () => {
            setEditProgressUi(true, 'Confirming cover in ' + coverTargetName + '...', 99);
          },
        });
        if (!coverRes || coverRes.unauthorized || coverRes.canceled) {
          return;
        }
        newPhotoUrl = coverRes.data && coverRes.data.photoUrl ? String(coverRes.data.photoUrl) : '';
        if (!newPhotoUrl) {
          throw new Error(coverTargetName + ' did not return a cover photo URL.');
        }
      }

      setEditProgressUi(true, 'Saving changes to Cloud...', 100);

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
      if (!document.getElementById('gd-confirm-modal').hidden) {
        resolveGdConfirm({ confirmed: false, deleteDriveFiles: false });
        return;
      }
      if (!document.getElementById('gd-browse-modal').hidden) {
        closeGoogleDriveBrowseModal();
        return;
      }
      if (!document.getElementById('tb-browse-modal').hidden) {
        closeTeraBoxBrowseModal();
        return;
      }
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
