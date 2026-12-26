(function () {
  const ADMIN_TOKEN_STORAGE_KEY = 'mf_admin_session_token';
  function readStoredAdminToken() {
    try {
      const raw = String(window.localStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) || '').trim();
      return /^[a-f0-9]{64}$/i.test(raw) ? raw : '';
    } catch {
      return '';
    }
  }
  function writeStoredAdminToken(token) {
    try {
      const clean = String(token || '').trim();
      if (clean && /^[a-f0-9]{64}$/i.test(clean)) {
        window.localStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, clean);
      } else {
        window.localStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  let adminToken = readStoredAdminToken();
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
    storage: 'GOOGLE_DRIVE',
    isSaving: false,
  };
  let uploadCanceled = false;
  let isGoogleDriveConnected = false;
  let googleDriveInfo = null;
  let activeStorageProvider = 'GOOGLE_DRIVE';
  let isMediaFireConnected = false;
  let mediafireInfo = null;
  let mfConnectMode = 'credentials';
  let mfCurrentFolderKey = 'myfiles';
  let isTeraBoxConnected = false;
  let teraboxInfo = null;
  let tbConnectMode = 'cookie';
  let tbCurrentPath = '/';
  // Strictly in-memory OAuth access token (never localStorage/sessionStorage)
  let googleDriveAccessToken = '';
  let activeGoogleDriveSessionId = '';
  let gdSignedInEmail = '';
  let gdFirebaseSdk = null;
  let gdFirebaseAuth = null;
  let gdFirebaseProjectId = '';
  let gdGsiClient = null;
  let gdGsiPromiseResolve = null;
  let gdGsiPromiseReject = null;
  let gdPreloadPromise = null;
  let gdConfirmResolver = null;
  const MF_GD_AUTO_SYNC_KEY = 'mf_gd_auto_sync';
  const GD_AUTO_SYNC_INTERVAL_MS = 30 * 1000;
  const GD_AUTO_SYNC_MIN_GAP_MS = 8 * 1000;
  let gdAutoSyncEnabled = (() => {
    try {
      const v = window.localStorage.getItem(MF_GD_AUTO_SYNC_KEY);
      return v === null ? true : v === '1';
    } catch {
      return true;
    }
  })();
  let gdAutoSyncTimer = null;
  let gdAutoSyncInFlight = false;
  let gdLastAutoSyncAt = 0;
  let gdLastSyncedAtIso = '';
  let gdBrowseFileIds = new Set();
  const GOOGLE_DRIVE_CHUNK_SIZE = 8 * 1024 * 1024;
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

    stream.addEventListener('vault-sync', () => {
      if (isAdminUnlocked && isBrowseModalOpen()) {
        void loadGoogleDriveBrowseFiles({ userTriggered: false, silent: true });
      }
    });

    stream.onopen = () => {
      if (adminStreamSawDisconnect) {
        adminStreamSawDisconnect = false;
        if (isAdminUnlocked) {
          void loadDashboardData();
          void runGoogleDriveAutoSync('reconnect');
        }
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
    startGoogleDriveAutoSync();
  }

  function forceLockout(message) {
    uploadCanceled = true;
    if (activeXhr) {
      const xhr = activeXhr;
      activeXhr = null;
      xhr.abort();
    }
    stopGoogleDriveAutoSync();
    closeAdminLiveStream();
    isAdminUnlocked = false;
    isGoogleDriveConnected = false;
    googleDriveInfo = null;
    googleDriveAccessToken = '';
    gdLastSyncedAtIso = '';
    gdBrowseFileIds = new Set();
    activeGoogleDriveSessionId = '';
    isUploading = false;
    adminToken = '';
    writeStoredAdminToken('');
    adminMods = [];
    if (window.DarkRedCropper && window.DarkRedCropper.close) {
      window.DarkRedCropper.close();
    }
    closeEditModal();
    closeGoogleDriveBrowseModal();
    hideGdDomainHelp();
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
      if (m.storage === 'GOOGLE_DRIVE') {
        tdStorage.style.color = 'var(--ok, #4ade80)';
        tdStorage.textContent = 'Google Drive';
        tdStorage.title = 'File stored in Google Drive (metadata only in Cloud MongoDB)';
      } else if (m.storage === 'MEDIAFIRE') {
        tdStorage.style.color = '#38bdf8';
        tdStorage.textContent = 'MediaFire';
        tdStorage.title = 'File hosted on MediaFire Cloud Storage (metadata only in Cloud MongoDB)';
      } else if (m.storage === 'TERABOX_CLOUD') {
        tdStorage.style.color = '#a78bfa';
        tdStorage.textContent = 'TeraBox';
        tdStorage.title = 'File hosted on TeraBox Cloud Storage (metadata only in Cloud MongoDB)';
      } else {
        tdStorage.style.color = 'var(--text-muted)';
        tdStorage.textContent = 'Legacy (Read-Only)';
        tdStorage.title = 'Existing legacy release — new uploads go to Google Drive, MediaFire, or TeraBox';
      }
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
          if (m.storage === 'MEDIAFIRE') {
            void confirmAndDeleteMediaFireRelease(m);
            return;
          }
          if (m.storage === 'TERABOX_CLOUD') {
            void confirmAndDeleteTeraBoxRelease(m);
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

  function getSavedGoogleEmail() {
    return (googleDriveInfo && googleDriveInfo.email) || gdSignedInEmail || '';
  }

  function renderGoogleDriveStatus(gdData) {
    if (gdData !== undefined) {
      googleDriveInfo = gdData && typeof gdData === 'object' ? gdData : null;
      isGoogleDriveConnected = Boolean(googleDriveInfo && googleDriveInfo.connected);
    }

    const statusEl = document.getElementById('gd-status-text');
    const quotaWrap = document.getElementById('gd-quota-wrap');
    const accLabelEl = document.getElementById('gd-account-label');
    const quotaTextEl = document.getElementById('gd-quota-text');
    const quotaFillEl = document.getElementById('gd-quota-fill');
    const folderInput = document.getElementById('gd-folder-name');
    const signedOutBox = document.getElementById('gd-signedout-box');
    const signinNoteEl = document.getElementById('gd-signin-note');
    const signinBtn = document.getElementById('gd-signin-btn');
    const signinBtnLabel = document.getElementById('gd-signin-btn-label');
    const switchBtn = document.getElementById('gd-switch-btn');

    const folderName = (googleDriveInfo && googleDriveInfo.folderName) || 'DarkRedVault';
    if (folderInput && googleDriveInfo && googleDriveInfo.folderName && !folderInput.matches(':focus')) {
      folderInput.value = googleDriveInfo.folderName;
    }

    const available = !googleDriveInfo || googleDriveInfo.available !== false;
    const savedEmail = getSavedGoogleEmail();

    if (signinBtnLabel) {
      signinBtnLabel.textContent = savedEmail ? 'Continue as ' + savedEmail : 'Sign in with Google';
    }
    if (signinBtn) {
      signinBtn.setAttribute('aria-label', savedEmail ? 'Continue as ' + savedEmail : 'Sign in with Google');
      signinBtn.disabled = !available;
    }
    if (switchBtn) {
      switchBtn.hidden = !isGoogleDriveConnected;
      switchBtn.disabled = !available;
    }

    if (isGoogleDriveConnected) {
      const label = savedEmail || (googleDriveInfo && googleDriveInfo.displayName) || 'Google Drive';
      if (statusEl) {
        statusEl.textContent = 'Google Drive Connected: ' + label + ' · ' + folderName;
        statusEl.className = 'db-state is-ok';
      }
      if (quotaWrap) {
        quotaWrap.hidden = false;
        if (accLabelEl) accLabelEl.textContent = (googleDriveInfo && googleDriveInfo.displayName) || label;
        const q = googleDriveInfo && googleDriveInfo.quota;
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
        signedOutBox.hidden = true;
      }
    } else {
      if (statusEl) {
        if (googleDriveAccessToken) {
          statusEl.textContent = 'Google Drive Authorized · Linking vault folder...';
          statusEl.className = 'db-state is-ok';
        } else if (savedEmail) {
          statusEl.textContent = 'Google Account Saved (' + savedEmail + ') · Tap Continue below to connect Google Drive.';
          statusEl.className = 'db-state is-warn';
        } else {
          statusEl.textContent = available
            ? 'Google Drive: Not connected. Tap Sign in with Google below.'
            : 'Google Drive: Sign-in configuration unavailable.';
          statusEl.className = 'db-state is-warn';
        }
      }
      if (quotaWrap) quotaWrap.hidden = true;
      if (signedOutBox) signedOutBox.hidden = false;
      if (signinNoteEl) {
        signinNoteEl.textContent = savedEmail
          ? 'Your Google login (' + savedEmail + ') is remembered on this browser. Tap Continue below to link your Google Drive vault folder.'
          : 'Sign in with Google to stream APKs, XAPKs, ZIPs, LUAs, and cover photos directly into your Google Drive vault folder — zero Render disk or RAM used.';
      }
    }
  }

  function renderDatabaseStatus(dbData) {
    const statusEl = document.getElementById('db-status-text');
    const noteEl = document.getElementById('db-sync-note');
    if (!statusEl) return;
    if (!dbData || typeof dbData !== 'object') {
      statusEl.textContent = 'Database: Checking...';
      statusEl.className = 'db-state';
      return;
    }
    const label = dbData.label || 'Cloud Database';
    const dbName = dbData.dbName ? ' · ' + dbData.dbName : '';
    const metaSize = Number(dbData.metadataBytes) > 0 ? ' · Metadata: ' + formatBytes(dbData.metadataBytes) : '';
    if (dbData.configured && dbData.connected) {
      statusEl.textContent = label + ': Connected' + dbName + metaSize;
      statusEl.className = 'db-state is-ok';
      if (noteEl) {
        const syncedLabel = dbData.lastSyncedAt
          ? ' Last synced: ' + new Date(dbData.lastSyncedAt).toLocaleTimeString() + '.'
          : '';
        noteEl.textContent =
          'Metadata only (' +
          (Number(dbData.metadataBytes) > 0 ? formatBytes(dbData.metadataBytes) : 'JSON only') +
          '): Admin Login, Sessions, Visits, Loves, Downloads, and Release IDs. All APKs, files, and covers upload exclusively to Google Drive (0 B on MongoDB/Render).' +
          syncedLabel;
      }
    } else if (dbData.configured && !dbData.connected) {
      statusEl.textContent = label + ': Error' + (dbData.lastError ? ' — ' + dbData.lastError : '');
      statusEl.className = 'db-state is-warn';
      if (noteEl) {
        noteEl.textContent =
          'Set MONGODB_URI on Render Environment Variables (or check database access) so Admin Login, Loves, and Downloads never reset on upgrade. Files always upload to Google Drive only.';
      }
    } else {
      statusEl.textContent = 'Local Fallback Only — Add MONGODB_URI on Render' + metaSize;
      statusEl.className = 'db-state is-warn';
      if (noteEl) {
        noteEl.textContent =
          'Set MONGODB_URI in Render Environment Variables to permanently save Admin Login, Sessions, Visits, Loves, Downloads, and Release metadata. Google Drive stores all APKs and large files.';
      }
    }
  }

  async function handleDbSync() {
    const btn = document.getElementById('db-sync-btn');
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/admin/db/sync', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (data.database) renderDatabaseStatus(data.database);
      if (!res.ok || !data.ok) {
        setBanner('admin-banner', data.error || 'Database sync failed.', 'err');
        return;
      }
      setBanner('admin-banner', data.message || 'Database synced.', data.synced ? 'ok' : 'warn');
      showToast(data.synced ? 'Cloud DB synced!' : 'Add MONGODB_URI on Render.', data.synced ? 'ok' : '');
    } catch {
      setBanner('admin-banner', 'Network error syncing database.', 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderBandwidthStatus(bw) {
    const zpEl = document.getElementById('bw-zero-proxy-text');
    const keyEl = document.getElementById('bw-drive-key-text');
    const zeroProxy = !bw || bw.zeroProxyDownloads !== false;
    const hasWorker = Boolean(bw && bw.cloudflareWorkerConfigured);
    const hasRealName = !bw || bw.realFilenameMode !== false;
    if (zpEl) {
      zpEl.textContent = zeroProxy
        ? 'Zero-Proxy Downloads: Active (0 MB APK on Render)'
        : 'Zero-Proxy Downloads: Check server config';
      zpEl.className = 'db-state ' + (zeroProxy ? 'is-ok' : 'is-warn');
    }
    if (keyEl) {
      if (hasWorker) {
        keyEl.textContent = 'Real Filename + Cloudflare Worker: Active (Warning-Free)';
        keyEl.className = 'db-state is-ok';
      } else {
        keyEl.textContent = hasRealName
          ? 'Real Filename Mode: Active (Drive direct; Worker optional)'
          : 'Real Filename Mode: Check server config';
        keyEl.className = 'db-state ' + (hasRealName ? 'is-ok' : 'is-warn');
      }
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
        forceLockout('Your admin session expired.');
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

        renderGoogleDriveStatus(statsData.googleDrive || null);
        renderMediaFireStatus(statsData.mediafire || null);
        renderTeraBoxStatus(statsData.terabox || null);
        if (statsData.activeStorageProvider) {
          applyStorageProviderTab(statsData.activeStorageProvider, false);
        }
        renderDatabaseStatus(statsData.database || null);
        renderBandwidthStatus(statsData.bandwidth || null);
        if (statsData.googleDrive && statsData.googleDrive.available) {
          void preloadGoogleSignInSdk().catch(() => {});
        }
      }

      if (modsRes.ok && modsData.ok) {
        adminMods = Array.isArray(modsData.mods) ? modsData.mods : [];
        renderModsTable();
      }

      void loadAiExportInfo();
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
      showToast(
        deleteDriveFiles
          ? 'Release removed from Store & Cloud Storage (Loves & Downloads saved).'
          : 'Release removed from store (Loves & Downloads saved).',
        'ok'
      );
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
    document.getElementById('cancel-upload-btn').disabled = opts.phase === 'Saving metadata to Cloud MongoDB...';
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
    isUploading = false;
    resetProgressUi();
    renderStagedQueue();
    setBanner('admin-banner', 'Upload canceled. Your staged files and edits are still ready.', 'warn');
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

  async function uploadAssetToCloud({ file, purpose, onProgress, onFinalizing }) {
    return uploadFileToGoogleDrive({
      file,
      purpose: purpose === 'cover' ? 'cover' : 'release',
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

    if (activeStorageProvider === 'MEDIAFIRE') {
      await uploadStagedToMediaFire();
      return;
    }

    if (activeStorageProvider === 'TERABOX') {
      setBanner(
        'admin-banner',
        'For TeraBox, upload files on terabox.com and paste the share link(s) in Quick Publish on the right — or switch to Google Drive / MediaFire for direct upload.',
        'warn'
      );
      const tbPane = document.getElementById('conn-pane-terabox');
      if (tbPane && typeof tbPane.scrollIntoView === 'function') {
        tbPane.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      return;
    }

    if (isGoogleDriveConnected && !googleDriveAccessToken && (gdGsiClient || gdFirebaseSdk)) {
      const ok = await handleGoogleDriveSignIn({
        forceAccountPicker: false,
        skipReload: true,
        quietSuccess: true,
      });
      if (!ok || !googleDriveAccessToken) return;
    }

    if (!isGoogleDriveConnected || !googleDriveAccessToken) {
      const savedEmail = getSavedGoogleEmail();
      setBanner(
        'admin-banner',
        savedEmail
          ? 'Google Drive login (' + savedEmail + ') is saved — tap Continue as ' + savedEmail + ' on the right to start uploading.'
          : 'Google Drive is not connected. Tap Sign in with Google on the right first.',
        'warn'
      );
      const gdPane = document.getElementById('conn-pane-gdrive');
      if (gdPane && typeof gdPane.scrollIntoView === 'function') {
        gdPane.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      return;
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
    activeGoogleDriveSessionId = '';
    isUploading = true;
    setBanner('admin-banner', '', '');
    renderStagedQueue();

    const cloudName = 'Google Drive';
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
          ? 'Confirming in Google Drive...'
          : formatEta(effectiveSpeed > 0 ? remainingBytes / effectiveSpeed : Infinity),
      });
    };

    updateProgressUi({
      phase: 'Connecting stream to Google Drive...',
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
          const coverPhase = 'Streaming cover photo to Google Drive...';
          const coverRes = await uploadAssetToCloud({
            file: item.photoFile,
            purpose: 'cover',
            onProgress: (bytesInFile) => {
              reportProgress(uploadedBeforeCurrentFile + bytesInFile, coverPhase, false);
            },
            onFinalizing: () => {
              reportProgress(uploadedBeforeCurrentFile + (Number(item.photoFile.size) || 0), 'Confirming cover in Google Drive...', true);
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
            ? 'Streaming file ' + globalIndex + '/' + totalFilesCount + ' to Google Drive (0 B on MongoDB/Render): ' + file.name
            : 'Streaming ' + item.title + ' to Google Drive (0 B on MongoDB/Render)...';

          const streamRes = await uploadAssetToCloud({
            file,
            purpose: 'release',
            onProgress: (bytesInFile) => {
              reportProgress(uploadedBeforeCurrentFile + bytesInFile, fileLabel, false);
            },
            onFinalizing: () => {
              reportProgress(uploadedBeforeCurrentFile + (Number(file.size) || 0), 'Confirming in Google Drive...', true);
            },
          });

          if (!streamRes || streamRes.unauthorized || streamRes.canceled) return;
          const cloudFile = streamRes.data && streamRes.data.file ? streamRes.data.file : null;
          if (!cloudFile || !cloudFile.id) {
            throw new Error('Google Drive did not return a file ID for "' + file.name + '".');
          }

          if (fIdx === 0) {
            primaryCloudFile = cloudFile;
            primaryOriginalName = file.name;
            primaryLabel = String(entry.label || '').trim();
          } else {
            attachments.push({
              storage: 'GOOGLE_DRIVE',
              remoteId: cloudFile.id,
              driveFileId: cloudFile.driveFileId || '',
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
        reportProgress(uploadedBeforeCurrentFile, 'Saving metadata to Cloud MongoDB...', true);

        const commitRes = await fetch('/api/admin/releases', {
          method: 'POST',
          credentials: 'same-origin',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            storage: 'GOOGLE_DRIVE',
            primaryRemoteId: primaryCloudFile.id,
            driveFileId: primaryCloudFile.driveFileId || '',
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
        'Uploaded ' + summaryLabel + ' to ' + cloudName + ' (0 B on Render/MongoDB). Metadata saved to Cloud MongoDB (avg ' + formatSpeed(avgSpeedBps) + ').',
        'ok'
      );
      showToast('File in Google Drive · Metadata in MongoDB!', 'ok');
      await loadDashboardData();
    } catch (err) {
      if (uploadCanceled) return;
      isUploading = false;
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
      writeStoredAdminToken(adminToken);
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

  async function bootstrapAuth() {
    adminToken = adminToken || readStoredAdminToken();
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
        adminToken = '';
        writeStoredAdminToken('');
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
        'Remove "' + (mod.title || mod.originalName) + '" (' + fCount + (fCount === 1 ? ' file' : ' files') + ') from the DarkRed Store? Total Loves and Downloads will remain permanently saved.',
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

  function hideGdDomainHelp() {
    const box = document.getElementById('gd-domain-help');
    if (box) box.hidden = true;
  }

  function showGdDomainHelp(projectId) {
    const box = document.getElementById('gd-domain-help');
    const hostEl = document.getElementById('gd-domain-host');
    const linkEl = document.getElementById('gd-console-link');
    const currentHost = window.location.hostname || window.location.host;
    if (hostEl) hostEl.textContent = currentHost;
    if (linkEl) {
      linkEl.href = projectId
        ? 'https://console.firebase.google.com/project/' + encodeURIComponent(projectId) + '/authentication/settings'
        : 'https://console.firebase.google.com/';
    }
    if (box) {
      box.hidden = false;
      if (typeof box.scrollIntoView === 'function') {
        box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  }

  function loadExternalScript(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[src="' + src + '"]');
      if (existing) {
        if (existing.getAttribute('data-loaded') === '1') {
          resolve();
          return;
        }
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('Failed to load Google Sign-In script.')), { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.defer = true;
      s.addEventListener('load', () => {
        s.setAttribute('data-loaded', '1');
        resolve();
      }, { once: true });
      s.addEventListener('error', () => reject(new Error('Failed to load Google Sign-In script.')), { once: true });
      document.head.appendChild(s);
    });
  }

  async function preloadGoogleSignInSdk() {
    if (gdGsiClient || (gdFirebaseAuth && gdFirebaseSdk)) {
      return { mode: gdGsiClient ? 'gsi' : 'firebase' };
    }
    if (gdPreloadPromise) return gdPreloadPromise;

    gdPreloadPromise = (async () => {
      const cfgRes = await fetch('/api/google-drive/firebase-config', {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (cfgRes.status === 401) {
        forceLockout('Your admin session expired.');
        throw new Error('SESSION_EXPIRED');
      }
      const cfgData = await cfgRes.json().catch(() => ({}));
      if (!cfgRes.ok || !cfgData.ok) {
        throw new Error(cfgData.error || 'Google sign-in configuration is unavailable.');
      }

      const scopes = Array.isArray(cfgData.scopes) && cfgData.scopes.length > 0
        ? cfgData.scopes
        : [
            'https://www.googleapis.com/auth/drive.file',
            'https://www.googleapis.com/auth/drive.readonly',
          ];
      const isRunAppHost = /\.run\.app$/i.test(window.location.hostname || '');

      // Use GIS token client only when GOOGLE_CLIENT_ID is explicitly set on a non-run.app host (or when Firebase config is absent)
      if (cfgData.googleClientId && (!cfgData.config || !isRunAppHost)) {
        await loadExternalScript('https://accounts.google.com/gsi/client');
        if (window.google && window.google.accounts && window.google.accounts.oauth2) {
          gdGsiClient = window.google.accounts.oauth2.initTokenClient({
            client_id: String(cfgData.googleClientId),
            scope: scopes.join(' '),
            callback: (resp) => {
              if (resp && resp.access_token) {
                const fn = gdGsiPromiseResolve;
                gdGsiPromiseResolve = null;
                gdGsiPromiseReject = null;
                if (fn) fn(String(resp.access_token));
              } else {
                const fnErr = gdGsiPromiseReject;
                gdGsiPromiseResolve = null;
                gdGsiPromiseReject = null;
                if (fnErr) fnErr(new Error((resp && (resp.error_description || resp.error)) || 'Google sign-in was cancelled.'));
              }
            },
            error_callback: (err) => {
              const fnErr = gdGsiPromiseReject;
              gdGsiPromiseResolve = null;
              gdGsiPromiseReject = null;
              if (fnErr) {
                fnErr(new Error((err && err.type === 'popup_closed')
                  ? 'Google Sign-In popup was closed before finishing.'
                  : (err && err.message) || 'Google Sign-In popup was blocked or failed.'));
              }
            },
          });
          return { mode: 'gsi' };
        }
      }

      if (!cfgData.config) {
        throw new Error('Google sign-in configuration is unavailable.');
      }

      gdFirebaseProjectId = String(cfgData.config.projectId || '');
      const [appMod, authMod] = await Promise.all([
        import('https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js'),
        import('https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js'),
      ]);
      const existingApps = typeof appMod.getApps === 'function' ? appMod.getApps() : [];
      const existing = existingApps.find((a) => a && a.name === 'DarkRedGoogleDrive');
      const app = existing || appMod.initializeApp(cfgData.config, 'DarkRedGoogleDrive');
      const auth = authMod.getAuth(app);

      await authMod.setPersistence(auth, authMod.browserLocalPersistence).catch(() => {});

      authMod.onAuthStateChanged(auth, (user) => {
        if (user) {
          gdSignedInEmail = String(user.email || '').trim();
          if (isAdminUnlocked) renderGoogleDriveStatus(googleDriveInfo);
        } else {
          gdSignedInEmail = '';
          googleDriveAccessToken = '';
          if (isAdminUnlocked) renderGoogleDriveStatus(googleDriveInfo);
        }
      });

      if (auth.currentUser && auth.currentUser.email) {
        gdSignedInEmail = String(auth.currentUser.email).trim();
      }

      gdFirebaseAuth = auth;
      gdFirebaseSdk = { auth, authMod, scopes };
      return { mode: 'firebase' };
    })();

    try {
      return await gdPreloadPromise;
    } catch (err) {
      gdPreloadPromise = null;
      throw err;
    }
  }

  function startGsiPopupSync(hintEmail, forceAccountPicker) {
    return new Promise((resolve, reject) => {
      gdGsiPromiseResolve = resolve;
      gdGsiPromiseReject = reject;
      if (!forceAccountPicker && hintEmail) {
        gdGsiClient.requestAccessToken({ hint: hintEmail });
      } else {
        gdGsiClient.requestAccessToken({ prompt: 'consent select_account' });
      }
    });
  }

  async function handleGoogleDriveSignIn(opts) {
    const forceAccountPicker = Boolean(opts && opts.forceAccountPicker);
    const skipReload = Boolean(opts && opts.skipReload);
    const quietSuccess = Boolean(opts && opts.quietSuccess);
    const btn = document.getElementById('gd-signin-btn');
    const switchBtn = document.getElementById('gd-switch-btn');
    if (btn) btn.disabled = true;
    if (switchBtn) switchBtn.disabled = true;
    if (!quietSuccess) setBanner('admin-banner', '', '');
    hideGdDomainHelp();
    try {
      // Keep signInWithPopup / requestAccessToken synchronous from user tap when already preloaded (critical for Android Chrome)
      if (!gdGsiClient && !gdFirebaseSdk) {
        await preloadGoogleSignInSdk();
      }

      const savedEmail = getSavedGoogleEmail();
      let accessToken = '';
      if (gdGsiClient) {
        accessToken = await startGsiPopupSync(savedEmail, forceAccountPicker);
      } else if (gdFirebaseSdk) {
        const { auth, authMod, scopes } = gdFirebaseSdk;
        const provider = new authMod.GoogleAuthProvider();
        for (const s of scopes) {
          provider.addScope(s);
        }
        if (!forceAccountPicker && savedEmail) {
          provider.setCustomParameters({ login_hint: savedEmail });
        } else {
          provider.setCustomParameters({ prompt: 'consent select_account' });
        }
        const result = await authMod.signInWithPopup(auth, provider);
        if (result && result.user && result.user.email) {
          gdSignedInEmail = String(result.user.email).trim();
        }
        const cred = authMod.GoogleAuthProvider.credentialFromResult(result);
        accessToken = cred && cred.accessToken ? String(cred.accessToken).trim() : '';
      }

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
        return false;
      }
      const connectData = await connectRes.json().catch(() => ({}));
      if (!connectRes.ok || !connectData.ok) {
        googleDriveAccessToken = '';
        throw new Error(connectData.error || 'Could not link Google Drive vault folder.');
      }

      hideGdDomainHelp();
      renderGoogleDriveStatus(connectData.googleDrive || googleDriveInfo);
      if (gdAutoSyncEnabled) {
        void runGoogleDriveAutoSync('signin', true);
      } else {
        updateAutoSyncStatusUi();
      }
      if (!quietSuccess) {
        setBanner('admin-banner', 'Connected to Google Drive! Auto Sync Live is active and files stream into "' + folderName + '" in 8 MB chunks.', 'ok');
        showToast('Google Drive connected!', 'ok');
      }
      if (!skipReload) {
        await loadDashboardData();
      }
      return true;
    } catch (err) {
      if (err && err.message === 'SESSION_EXPIRED') return false;
      const code = err && err.code ? String(err.code) : '';
      const rawMsg = err instanceof Error && err.message ? err.message : 'Google Sign-In failed.';
      let msg = rawMsg;
      if (code === 'auth/unauthorized-domain' || rawMsg.includes('auth/unauthorized-domain')) {
        const host = window.location.hostname || window.location.host;
        const pid = gdFirebaseProjectId || (googleDriveInfo && googleDriveInfo.projectId) || '';
        showGdDomainHelp(pid);
        msg = 'Google Sign-In is blocked on "' + host + '" until this domain is added to Firebase Console -> Authentication -> Authorized domains (see card on the right).';
      } else if (rawMsg.includes('origin_mismatch')) {
        msg = 'Google OAuth origin_mismatch for "' + window.location.origin + '". Add this origin to Google Cloud Console Authorized JavaScript origins or remove GOOGLE_CLIENT_ID to use Firebase Auth.';
      } else if (code === 'auth/popup-blocked') {
        msg = 'Popup blocked by browser. Allow popups for this site and tap Sign in with Google again.';
      } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        msg = 'Google Sign-In popup was closed before finishing.';
      }
      setBanner('admin-banner', msg, 'warn');
      return false;
    } finally {
      if (btn) btn.disabled = false;
      if (switchBtn) switchBtn.disabled = false;
    }
  }

  async function handleDisconnectGoogleDrive() {
    const btn = document.getElementById('gd-disconnect-btn');
    if (btn) btn.disabled = true;
    try {
      if (gdFirebaseAuth && gdFirebaseSdk && typeof gdFirebaseSdk.authMod.signOut === 'function') {
        await gdFirebaseSdk.authMod.signOut(gdFirebaseAuth).catch(() => false);
      }
      gdSignedInEmail = '';
      googleDriveAccessToken = '';
      gdLastSyncedAtIso = '';
      gdBrowseFileIds = new Set();
      updateAutoSyncStatusUi();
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

  function isSafeDriveViewUrl(rawUrl, driveFileId) {
    const raw = String(rawUrl || '').trim();
    if (raw) {
      try {
        const u = new URL(raw);
        if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'drive.google.com') {
          return u.toString();
        }
      } catch {
        // Fall through to canonical Drive viewer link
      }
    }
    const cleanId = String(driveFileId || '').trim();
    if (/^[a-zA-Z0-9_-]{4,128}$/.test(cleanId)) {
      return 'https://drive.google.com/file/d/' + encodeURIComponent(cleanId) + '/view';
    }
    return '';
  }

  function formatSyncTimestamp(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }

  function isBrowseModalOpen() {
    const modal = document.getElementById('gd-browse-modal');
    return Boolean(modal && !modal.hidden);
  }

  function writeAutoSyncPreference(enabled) {
    gdAutoSyncEnabled = Boolean(enabled);
    try {
      window.localStorage.setItem(MF_GD_AUTO_SYNC_KEY, gdAutoSyncEnabled ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
    updateAutoSyncStatusUi();
  }

  function updateAutoSyncStatusUi(overrideText) {
    const togglePairs = [
      [document.getElementById('gd-autosync-toggle'), document.getElementById('gd-autosync-status')],
    ];
    const timeLabel = formatSyncTimestamp(gdLastSyncedAtIso);
    let text = '';
    let cls = 'gd-autosync-status mono';

    if (overrideText) {
      text = overrideText;
      cls += ' is-live';
    } else if (!gdAutoSyncEnabled) {
      text = 'Paused' + (timeLabel ? ' · Last ' + timeLabel : '');
      cls += ' is-off';
    } else if (googleDriveAccessToken) {
      text = 'Live · Auto every 30s' + (timeLabel ? ' · Synced ' + timeLabel : '');
      cls += ' is-live';
    } else {
      text = 'Waiting for 1-tap Sync Live' + (timeLabel ? ' · Saved ' + timeLabel : '');
      cls += ' is-wait';
    }

    for (const [toggle, statusEl] of togglePairs) {
      if (toggle) toggle.checked = gdAutoSyncEnabled;
      if (statusEl) {
        statusEl.textContent = text;
        statusEl.className = cls;
      }
    }
  }

  function stopGoogleDriveAutoSync() {
    if (gdAutoSyncTimer) {
      clearInterval(gdAutoSyncTimer);
      gdAutoSyncTimer = null;
    }
  }

  function startGoogleDriveAutoSync() {
    stopGoogleDriveAutoSync();
    updateAutoSyncStatusUi();
    gdAutoSyncTimer = setInterval(() => {
      if (!isAdminUnlocked || !isGoogleDriveConnected || !gdAutoSyncEnabled) return;
      if (document.visibilityState !== 'visible' || isUploading) return;
      if (!googleDriveAccessToken && !isBrowseModalOpen()) return;
      void runGoogleDriveAutoSync('interval');
    }, GD_AUTO_SYNC_INTERVAL_MS);
  }

  async function runGoogleDriveAutoSync(reason, bypassCooldown) {
    if (!isAdminUnlocked || !isGoogleDriveConnected || !gdAutoSyncEnabled) return;
    if (isUploading || gdAutoSyncInFlight) return;
    const now = Date.now();
    if (!bypassCooldown && now - gdLastAutoSyncAt < GD_AUTO_SYNC_MIN_GAP_MS) return;
    if (!googleDriveAccessToken && !isBrowseModalOpen()) return;

    gdLastAutoSyncAt = now;
    if (isBrowseModalOpen()) {
      await loadGoogleDriveBrowseFiles({ userTriggered: false, silent: true });
      return;
    }

    gdAutoSyncInFlight = true;
    try {
      const res = await fetch('/api/google-drive/files', {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) return;
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) return;
      if (data.syncedAt) gdLastSyncedAtIso = String(data.syncedAt);
      if (data.source === 'live' && data.changed) {
        const count = Array.isArray(data.items) ? data.items.length : 0;
        if (reason !== 'signin') {
          showToast('Auto Sync Live: updated ' + count + (count === 1 ? ' file' : ' files') + ' from Google Drive.', 'ok');
        }
      }
      updateAutoSyncStatusUi();
    } catch {
      // Silent background sync ignores transient network blips
    } finally {
      gdAutoSyncInFlight = false;
    }
  }

  let gdBrowsePickerMode = 'vault';

  function closeGoogleDriveBrowseModal() {
    const modal = document.getElementById('gd-browse-modal');
    if (modal) modal.hidden = true;
    const titleEl = document.getElementById('gd-browse-title');
    if (titleEl) titleEl.textContent = 'Google Drive Vault';
    gdBrowsePickerMode = 'vault';
    setBanner('gd-browse-banner', '', '');
  }

  async function openGoogleDriveBrowseModal(mode) {
    const nextMode = mode === 'edit-attach' ? 'edit-attach' : 'vault';
    if (!isGoogleDriveConnected) {
      const targetBanner = nextMode === 'edit-attach' ? 'edit-banner' : 'admin-banner';
      setBanner(targetBanner, 'Sign in with Google first to browse your Google Drive vault.', 'warn');
      return;
    }
    gdBrowsePickerMode = nextMode;
    const titleEl = document.getElementById('gd-browse-title');
    if (titleEl) {
      titleEl.textContent = nextMode === 'edit-attach' ? 'Attach from Google Drive' : 'Google Drive Vault';
    }
    const modal = document.getElementById('gd-browse-modal');
    if (modal) modal.hidden = false;
    updateAutoSyncStatusUi();
    await loadGoogleDriveBrowseFiles({ userTriggered: false, silent: false });
  }

  async function loadGoogleDriveBrowseFiles(opts) {
    const userTriggered = Boolean(opts && opts.userTriggered);
    const silent = Boolean(opts && opts.silent);
    const folderEl = document.getElementById('gd-browse-folder');
    const listEl = document.getElementById('gd-browse-list');
    const refreshBtn = document.getElementById('gd-browse-refresh-btn');
    if (folderEl) {
      folderEl.textContent = (googleDriveInfo && googleDriveInfo.folderName) || 'DarkRedVault';
    }
    if (refreshBtn && !silent) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = userTriggered && !googleDriveAccessToken ? 'Signing in...' : 'Syncing...';
    }

    if (userTriggered && !googleDriveAccessToken) {
      const signedIn = await handleGoogleDriveSignIn({
        forceAccountPicker: false,
        skipReload: true,
        quietSuccess: true,
      });
      if (!signedIn || !googleDriveAccessToken) {
        setBanner(
          'gd-browse-banner',
          'Could not refresh live Google Drive access. Showing saved file list.',
          'warn'
        );
      }
    }

    if (listEl && listEl.children.length === 0 && !silent) {
      const loading = document.createElement('div');
      loading.style.padding = '20px';
      loading.style.color = 'var(--text-muted)';
      loading.style.textAlign = 'center';
      loading.textContent = 'Loading Google Drive vault...';
      listEl.replaceChildren(loading);
    }

    if (silent) {
      gdAutoSyncInFlight = true;
      if (googleDriveAccessToken) updateAutoSyncStatusUi('Syncing live...');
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
          updateAutoSyncStatusUi();
          if (!silent) {
            setBanner('gd-browse-banner', data.error || 'Google Drive session expired. Tap Sync Live to refresh.', 'warn');
          }
          return;
        }
        forceLockout('Your admin session expired.');
        return;
      }
      if (!res.ok || !data.ok) {
        if (!silent) {
          setBanner('gd-browse-banner', data.error || 'Could not load Google Drive vault.', 'err');
          if (listEl) listEl.replaceChildren();
        }
        return;
      }

      if (folderEl && data.folderName) {
        folderEl.textContent = String(data.folderName);
      }

      if (data.syncedAt) {
        gdLastSyncedAtIso = String(data.syncedAt);
      }
      gdLastAutoSyncAt = Date.now();

      const items = Array.isArray(data.items) ? data.items : [];
      const isCached = data.source === 'cache' || Boolean(data.needsGoogleSync);
      if (refreshBtn && !silent) {
        refreshBtn.textContent = isCached || !googleDriveAccessToken ? 'Sync Live' : 'Refresh';
      } else if (refreshBtn && refreshBtn.textContent !== 'Syncing...' && refreshBtn.textContent !== 'Signing in...') {
        refreshBtn.textContent = isCached || !googleDriveAccessToken ? 'Sync Live' : 'Refresh';
      }

      const nextIds = new Set(items.map((it) => it && it.driveFileId).filter(Boolean));
      let newlyAddedCount = 0;
      if (gdBrowseFileIds.size > 0 && !userTriggered) {
        for (const id of nextIds) {
          if (!gdBrowseFileIds.has(id)) newlyAddedCount += 1;
        }
      }
      gdBrowseFileIds = nextIds;

      const currentBanner = document.getElementById('gd-browse-banner');
      const hasPublishShareWarning =
        currentBanner &&
        currentBanner.classList.contains('is-warn') &&
        currentBanner.textContent &&
        currentBanner.textContent.includes('Anyone with the link');

      if (isCached) {
        if (!hasPublishShareWarning) {
          const syncedLabel = formatSyncTimestamp(data.syncedAt);
          const noticeMsg = data.notice
            ? String(data.notice)
            : items.length > 0
              ? 'Showing saved file list' + (syncedLabel ? ' (synced ' + syncedLabel + ')' : '') + '. Tap Sync Live once to activate automatic live sync with Google Drive.'
              : 'No saved files yet. Tap Sync Live once to load files from your Google Drive folder and turn on automatic live sync.';
          setBanner('gd-browse-banner', noticeMsg, 'warn');
        }
      } else if (userTriggered) {
        setBanner('gd-browse-banner', '', '');
        showToast('Synced ' + items.length + (items.length === 1 ? ' file' : ' files') + ' from Google Drive.', 'ok');
      } else {
        if (!hasPublishShareWarning) {
          setBanner('gd-browse-banner', '', '');
        }
        if (silent && newlyAddedCount > 0) {
          showToast(
            'Auto Sync Live: found ' + newlyAddedCount + ' new ' + (newlyAddedCount === 1 ? 'file' : 'files') + ' in Google Drive.',
            'ok'
          );
        }
      }

      updateAutoSyncStatusUi();

      if (!listEl) return;
      listEl.replaceChildren();

      if (items.length === 0) {
        const empty = document.createElement('div');
        empty.style.padding = '24px';
        empty.style.color = 'var(--text-muted)';
        empty.style.textAlign = 'center';
        empty.textContent = isCached
          ? 'Tap Sync Live above to load your Google Drive vault files (including APKs uploaded directly in the Google Drive app).'
          : 'No uploaded files found in this Google Drive folder yet.';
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

        const tags = [formatBytes(it.sizeBytes)];
        if (it.published) tags.push('Published in Store');
        if (it.uploadedVia === 'drive-app') tags.push('Direct Drive Upload');
        if (it.shared === false) tags.push('Not Public');

        const subEl = document.createElement('div');
        subEl.className = 'tb-browse-meta mono tabular';
        subEl.textContent = tags.join(' · ');
        meta.appendChild(nameEl);
        meta.appendChild(subEl);

        const actions = document.createElement('div');
        actions.className = 'row-actions tb-browse-actions';

        const viewUrl = isSafeDriveViewUrl(it.webViewLink, it.driveFileId);
        if (viewUrl && isSafeHref(viewUrl)) {
          const openLink = document.createElement('a');
          openLink.href = viewUrl;
          openLink.target = '_blank';
          openLink.rel = 'noopener noreferrer';
          openLink.className = 'btn btn-ghost gd-drive-link';
          openLink.textContent = 'Open in Drive';
          actions.appendChild(openLink);
        }

        if (gdBrowsePickerMode === 'edit-attach' && editState.modId) {
          const removedSet = new Set(editState.removedFileIds);
          const alreadyAttached = editState.files.some(
            (f) => !removedSet.has(f.id) && String(f.driveFileId || '') === String(it.driveFileId || '')
          );
          const attachBtn = document.createElement('button');
          attachBtn.type = 'button';
          attachBtn.className = alreadyAttached ? 'btn btn-ghost' : 'btn btn-primary';
          attachBtn.style.minHeight = '34px';
          attachBtn.style.padding = '4px 12px';
          attachBtn.textContent = alreadyAttached ? 'Attached' : 'Attach';
          attachBtn.disabled = alreadyAttached;
          attachBtn.addEventListener('click', () => attachGoogleDriveFileToEditRelease(it, attachBtn));
          actions.appendChild(attachBtn);
        } else {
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
        }

        row.appendChild(meta);
        row.appendChild(actions);
        listEl.appendChild(row);
      }
    } catch {
      if (!silent) {
        setBanner('gd-browse-banner', 'Network error reading Google Drive vault.', 'err');
      }
    } finally {
      if (silent) {
        gdAutoSyncInFlight = false;
        updateAutoSyncStatusUi();
      }
      if (refreshBtn && !silent) {
        refreshBtn.disabled = false;
        if (refreshBtn.textContent === 'Syncing...' || refreshBtn.textContent === 'Signing in...') {
          refreshBtn.textContent = googleDriveAccessToken ? 'Refresh' : 'Sync Live';
        }
      }
    }
  }

  async function attachGoogleDriveFileToEditRelease(item, btnEl) {
    if (!editState.modId || !item || !item.driveFileId) return;
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Attaching...';
    }
    try {
      const res = await fetch('/api/admin/mods/' + encodeURIComponent(editState.modId) + '/attachments', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          storage: 'GOOGLE_DRIVE',
          remoteId: 'gd-' + item.driveFileId,
          driveFileId: item.driveFileId,
          md5: item.md5 || item.md5Checksum || '',
          originalName: item.name || 'file.bin',
          label: '',
          sizeBytes: Number(item.sizeBytes) || 0,
          sha256: item.sha256 || item.md5 || '',
          uploadedAt: item.modifiedTime || item.createdTime || new Date().toISOString(),
        }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !data.attachment) {
        setBanner('gd-browse-banner', data.error || 'Could not attach Google Drive file.', 'err');
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.textContent = 'Attach';
        }
        return;
      }
      editState.files.push({
        id: String(data.attachment.id),
        originalName: String(data.attachment.originalName || item.name || 'file.bin'),
        label: String(data.attachment.label || ''),
        sizeBytes: Number(data.attachment.sizeBytes) || Number(item.sizeBytes) || 0,
        driveFileId: String(item.driveFileId),
      });
      const removedSet = new Set(editState.removedFileIds);
      const activeCount = editState.files.filter((f) => !removedSet.has(f.id)).length + editState.pendingFiles.length;
      const modalFileEl = document.getElementById('edit-modal-file');
      if (modalFileEl && activeCount > 1) {
        modalFileEl.textContent = activeCount + ' files attached';
      }
      renderEditFilesList();
      if (btnEl) {
        btnEl.className = 'btn btn-ghost';
        btnEl.textContent = 'Attached';
        btnEl.disabled = true;
      }
      showToast('Attached "' + (item.name || 'file') + '" from Google Drive.', 'ok');
      await loadDashboardData();
    } catch {
      setBanner('gd-browse-banner', 'Network error attaching Google Drive file.', 'err');
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = 'Attach';
      }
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
      if (data.sharedPublicly === false) {
        setBanner(
          'gd-browse-banner',
          'Published "' + item.name + '" to Store! Because it was uploaded directly in Google Drive, tap Open in Drive and set access to "Anyone with the link" so visitors can download it.',
          'warn'
        );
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
    if (!googleDriveAccessToken) {
      setBanner('gd-browse-banner', 'Tap Sync Live first to authorize deleting files from Google Drive.', 'warn');
      return;
    }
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
          setBanner('gd-browse-banner', data.error || 'Tap Sync Live first to authorize deleting files from Google Drive.', 'warn');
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
      await loadGoogleDriveBrowseFiles({ userTriggered: false });
    } catch {
      setBanner('gd-browse-banner', 'Network error deleting Google Drive file.', 'err');
      if (btnEl) btnEl.disabled = false;
    }
  }

  document.getElementById('auth-form').addEventListener('submit', handleAuthSubmit);
  document.getElementById('signout-btn').addEventListener('click', handleLogout);
  document.getElementById('top-auth-btn').addEventListener('click', handleLogout);
  document.getElementById('refresh-admin-btn').addEventListener('click', loadDashboardData);
  document.getElementById('gd-signin-btn').addEventListener('click', () => handleGoogleDriveSignIn({ forceAccountPicker: false }));
  document.getElementById('gd-switch-btn').addEventListener('click', () => handleGoogleDriveSignIn({ forceAccountPicker: true }));
  document.getElementById('gd-copy-domain-btn').addEventListener('click', async () => {
    const host = window.location.hostname || window.location.host;
    try {
      await navigator.clipboard.writeText(host);
      showToast('Copied "' + host + '".', 'ok');
    } catch {
      showToast('Domain: ' + host, 'err');
    }
  });
  document.getElementById('gd-disconnect-btn').addEventListener('click', handleDisconnectGoogleDrive);
  document.getElementById('gd-browse-btn').addEventListener('click', () => openGoogleDriveBrowseModal('vault'));
  document.getElementById('db-sync-btn').addEventListener('click', handleDbSync);
  document.getElementById('gd-browse-close-btn').addEventListener('click', closeGoogleDriveBrowseModal);
  document.getElementById('gd-browse-refresh-btn').addEventListener('click', () => loadGoogleDriveBrowseFiles({ userTriggered: true, silent: false }));
  const gdAutoSyncToggleEl = document.getElementById('gd-autosync-toggle');
  if (gdAutoSyncToggleEl) {
    gdAutoSyncToggleEl.checked = gdAutoSyncEnabled;
    gdAutoSyncToggleEl.addEventListener('change', (e) => {
      const enabled = Boolean(e.target && e.target.checked);
      writeAutoSyncPreference(enabled);
      if (enabled) {
        void runGoogleDriveAutoSync('toggle', true);
      }
    });
  }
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
    const browseGdBtn = document.getElementById('edit-browse-gd-btn');
    if (!listEl) return;

    const removedSet = new Set(editState.removedFileIds);
    const activeExisting = editState.files.filter((f) => !removedSet.has(f.id));
    const totalActive = activeExisting.length + editState.pendingFiles.length;
    if (countEl) countEl.textContent = String(totalActive);
    if (addBtn) addBtn.disabled = editState.isSaving;
    if (browseGdBtn) browseGdBtn.disabled = editState.isSaving;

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
          driveFileId: String(f.driveFileId || (f.id === 'primary' ? (mod.driveFileId || '') : '')),
        }))
      : [{
          id: 'primary',
          originalName: String(mod.originalName || mod.id),
          label: '',
          sizeBytes: Number(mod.sizeBytes) || 0,
          driveFileId: String(mod.driveFileId || ''),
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
      storage: mod.storage === 'GOOGLE_DRIVE' ? 'GOOGLE_DRIVE' : 'LEGACY',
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
    const extInput = document.getElementById('edit-external-url');
    if (extInput) extInput.value = mod.externalDownloadUrl || '';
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
      storage: 'GOOGLE_DRIVE',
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

    const needsGoogleDriveUpload = editState.pendingFiles.length > 0 || Boolean(editState.photoFile);
    if (needsGoogleDriveUpload && isGoogleDriveConnected && !googleDriveAccessToken && (gdGsiClient || gdFirebaseSdk)) {
      const ok = await handleGoogleDriveSignIn({
        forceAccountPicker: false,
        skipReload: true,
        quietSuccess: true,
      });
      if (!ok || !googleDriveAccessToken) {
        setBanner('edit-banner', 'Authorize Google Drive access to upload new files or cover photos.', 'warn');
        return;
      }
    }
    if (needsGoogleDriveUpload && (!isGoogleDriveConnected || !googleDriveAccessToken)) {
      setBanner('edit-banner', 'Sign in with Google Drive before uploading new files or cover photos.', 'err');
      return;
    }

    const title = document.getElementById('edit-title').value.trim();
    const version = document.getElementById('edit-version').value.trim() || '1.0';
    const category = document.getElementById('edit-category').value;
    const owner = document.getElementById('edit-owner').value.trim();
    const videoUrl = document.getElementById('edit-video-url').value.trim();
    const description = document.getElementById('edit-description').value.trim();
    const extInputEl = document.getElementById('edit-external-url');
    const externalDownloadUrl = extInputEl ? extInputEl.value.trim() : '';
    if (externalDownloadUrl && !/^https:\/\//i.test(externalDownloadUrl)) {
      setBanner('edit-banner', 'Direct external download URL must start with https://', 'err');
      return;
    }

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

      // 1. Stream any newly added files directly to Google Drive & attach metadata
      if (editState.pendingFiles.length > 0) {
        const totalPendingBytes = editState.pendingFiles.reduce((s, pf) => s + (Number(pf.file.size) || 0), 0);
        let uploadedPendingBytes = 0;
        const pendingCopy = [...editState.pendingFiles];

        for (let i = 0; i < pendingCopy.length; i += 1) {
          const pf = pendingCopy[i];
          const phase = 'Streaming file ' + (i + 1) + '/' + pendingCopy.length + ' to Google Drive: ' + pf.file.name;
          setEditProgressUi(true, phase, totalPendingBytes > 0 ? (uploadedPendingBytes / totalPendingBytes) * 100 : 0);

          const streamRes = await uploadAssetToCloud({
            file: pf.file,
            purpose: 'release',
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
            throw new Error('Google Drive did not return a file ID for "' + pf.file.name + '".');
          }

          const attachHttp = await fetch('/api/admin/mods/' + encodeURIComponent(editState.modId) + '/attachments', {
            method: 'POST',
            credentials: 'same-origin',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              storage: 'GOOGLE_DRIVE',
              remoteId: cloudFile.id,
              driveFileId: cloudFile.driveFileId || '',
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

      // 2. Stream new/edited cover photo directly to Google Drive (if selected)
      let newPhotoUrl = '';
      if (editState.photoFile) {
        const photoSize = Number(editState.photoFile.size) || 0;
        setEditProgressUi(true, 'Streaming cover photo to Google Drive...', 10);
        const coverRes = await uploadAssetToCloud({
          file: editState.photoFile,
          purpose: 'cover',
          onProgress: (bytesInFile) => {
            const pct = photoSize > 0 ? (bytesInFile / photoSize) * 100 : 100;
            setEditProgressUi(true, 'Streaming cover photo to Google Drive...', pct);
          },
          onFinalizing: () => {
            setEditProgressUi(true, 'Confirming cover in Google Drive...', 99);
          },
        });
        if (!coverRes || coverRes.unauthorized || coverRes.canceled) {
          return;
        }
        newPhotoUrl = coverRes.data && coverRes.data.photoUrl ? String(coverRes.data.photoUrl) : '';
        if (!newPhotoUrl) {
          throw new Error('Google Drive did not return a cover photo URL.');
        }
      }

      setEditProgressUi(true, 'Saving metadata to Cloud MongoDB...', 100);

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
        externalDownloadUrl,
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
          externalDownloadUrl,
          photoUrl: typeof data.photoUrl === 'string' ? data.photoUrl : adminMods[localIdx].photoUrl,
          photoWidth: Number.isFinite(Number(data.photoWidth)) ? Number(data.photoWidth) : adminMods[localIdx].photoWidth,
          photoHeight: Number.isFinite(Number(data.photoHeight)) ? Number(data.photoHeight) : adminMods[localIdx].photoHeight,
        };
        renderModsTable();
      }
      editState.isSaving = false;
      closeEditModal();
      showToast('Release updated (files in Google Drive, metadata in MongoDB)!', 'ok');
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

  document.getElementById('edit-browse-gd-btn')?.addEventListener('click', () => {
    if (editState.isSaving) return;
    void openGoogleDriveBrowseModal('edit-attach');
  });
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
    let cropSource = src;
    if (!isFile && typeof src === 'string') {
      const thumbMatch = src.match(/^https:\/\/drive\.google\.com\/thumbnail\?(?:.*&)?id=([a-zA-Z0-9_-]{4,128})/i);
      if (thumbMatch && thumbMatch[1]) {
        cropSource = '/api/google-drive/cover/' + encodeURIComponent(thumbMatch[1]) + '?proxy=1';
      } else if (src.startsWith('/api/google-drive/cover/') && !src.includes('proxy=1')) {
        cropSource = src + (src.includes('?') ? '&' : '?') + 'proxy=1';
      }
    }
    setBanner('edit-banner', '', '');
    window.DarkRedCropper.open({
      source: cropSource,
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
      if (!document.getElementById('mf-browse-modal').hidden) {
        closeMediaFireBrowseModal();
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
      void runGoogleDriveAutoSync('visibility');
    }
  });

  window.addEventListener('focus', () => {
    if (isAdminUnlocked && document.visibilityState === 'visible') {
      void runGoogleDriveAutoSync('focus');
    }
  });

  window.addEventListener('online', () => {
    if (isAdminUnlocked) {
      void runGoogleDriveAutoSync('online', true);
    }
  });

  window.addEventListener('pageshow', (e) => {
    if (e.persisted && isAdminUnlocked) {
      void loadDashboardData();
      void runGoogleDriveAutoSync('pageshow');
    }
  });

  window.addEventListener('pagehide', () => {
    stopGoogleDriveAutoSync();
    closeAdminLiveStream();
  });

  async function loadAiExportInfo() {
    const statusEl = document.getElementById('ai-export-status-text');
    const btn = document.getElementById('ai-export-download-btn');
    if (!statusEl || !btn) return;
    try {
      const res = await fetch('/api/admin/exports/ai-assistant/info', {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) return;
      const data = await res.json();
      if (res.ok && data.ok && data.available) {
        statusEl.textContent = 'Archive: ' + (data.filename || 'ai-assistant-export.zip') + ' (' + formatBytes(data.sizeBytes) + ') — Ready';
        statusEl.className = 'db-state is-ok';
        btn.disabled = false;
      } else {
        statusEl.textContent = 'Archive: Not available on server';
        statusEl.className = 'db-state is-warn';
        btn.disabled = true;
      }
    } catch {
      statusEl.textContent = 'Archive: Unable to check status';
      statusEl.className = 'db-state is-warn';
    }
  }

  const aiExportBtn = document.getElementById('ai-export-download-btn');
  if (aiExportBtn) {
    aiExportBtn.addEventListener('click', async () => {
      if (aiExportBtn.disabled) return;
      const originalLabel = aiExportBtn.textContent;
      aiExportBtn.disabled = true;
      aiExportBtn.textContent = 'Downloading...';
      try {
        const res = await fetch('/api/admin/exports/ai-assistant', {
          credentials: 'same-origin',
          headers: authHeaders(),
        });
        if (res.status === 401) {
          forceLockout('Your admin session expired.');
          return;
        }
        if (!res.ok) {
          let errMsg = 'Failed to download backup ZIP.';
          try {
            const errData = await res.json();
            if (errData && errData.error) errMsg = errData.error;
          } catch {}
          showToast(errMsg, 'err');
          return;
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'ai-assistant-export.zip';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        showToast('Downloaded ai-assistant-export.zip', 'ok');
      } catch {
        showToast('Network error while downloading backup ZIP.', 'err');
      } finally {
        aiExportBtn.textContent = originalLabel;
        aiExportBtn.disabled = false;
      }
    });
  }

  // ================= MediaFire Cloud Storage Manager =================
  function applyStorageProviderTab(provider, persist = false) {
    const raw = String(provider || '').toUpperCase();
    const next =
      raw === 'MEDIAFIRE'
        ? 'MEDIAFIRE'
        : raw === 'TERABOX' || raw === 'TERABOX_CLOUD'
          ? 'TERABOX'
          : 'GOOGLE_DRIVE';
    activeStorageProvider = next;
    const isGd = next === 'GOOGLE_DRIVE';
    const isMf = next === 'MEDIAFIRE';
    const isTb = next === 'TERABOX';

    const tabGd = document.getElementById('storage-tab-gdrive');
    const tabMf = document.getElementById('storage-tab-mediafire');
    const tabTb = document.getElementById('storage-tab-terabox');
    const paneGd = document.getElementById('conn-pane-gdrive');
    const paneMf = document.getElementById('conn-pane-mediafire');
    const paneTb = document.getElementById('conn-pane-terabox');
    const statusGd = document.getElementById('gd-status-text');
    const statusMf = document.getElementById('mf-status-text');
    const statusTb = document.getElementById('tb-status-text');
    const uploadDesc = document.getElementById('upload-target-desc');

    if (tabGd) {
      tabGd.classList.toggle('is-active', isGd);
      tabGd.setAttribute('aria-selected', String(isGd));
    }
    if (tabMf) {
      tabMf.classList.toggle('is-active', isMf);
      tabMf.setAttribute('aria-selected', String(isMf));
    }
    if (tabTb) {
      tabTb.classList.toggle('is-active', isTb);
      tabTb.setAttribute('aria-selected', String(isTb));
    }
    if (paneGd) paneGd.hidden = !isGd;
    if (paneMf) paneMf.hidden = !isMf;
    if (paneTb) paneTb.hidden = !isTb;
    if (statusGd) statusGd.hidden = !isGd;
    if (statusMf) statusMf.hidden = !isMf;
    if (statusTb) statusTb.hidden = !isTb;
    if (uploadDesc) {
      if (isMf) {
        uploadDesc.textContent =
          'Files upload to your connected MediaFire Vault folder and publish automatically to the Store (0 MB permanent Render disk storage).';
      } else if (isTb) {
        uploadDesc.textContent =
          'For TeraBox, upload files on terabox.com and paste the share link(s) in Quick Publish on the right (0 MB Render disk storage).';
      } else {
        uploadDesc.textContent =
          'All APK, XAPK, ZIP, LUA files and cover photos stream directly in 8 MB chunks to Google Drive only (0 B on Render & MongoDB). Cloud MongoDB saves only lightweight release metadata.';
      }
    }

    if (persist) {
      fetch('/api/mediafire/provider', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ provider: next }),
      }).catch(() => {});
    }
  }

  function renderMediaFireStatus(mfData) {
    if (mfData !== undefined) {
      mediafireInfo = mfData && typeof mfData === 'object' ? mfData : null;
      isMediaFireConnected = Boolean(mediafireInfo && mediafireInfo.connected);
    }

    const statusEl = document.getElementById('mf-status-text');
    const quotaWrap = document.getElementById('mf-quota-wrap');
    const accLabel = document.getElementById('mf-account-label');
    const quotaText = document.getElementById('mf-quota-text');
    const quotaFill = document.getElementById('mf-quota-fill');
    const signedOutBox = document.getElementById('mf-signedout-box');
    const envBtn = document.getElementById('mf-env-connect-btn');
    const folderInput = document.getElementById('mf-folder-name');

    if (folderInput && mediafireInfo && mediafireInfo.folderName && !folderInput.matches(':focus')) {
      folderInput.value = mediafireInfo.folderName;
    }
    if (envBtn) {
      envBtn.hidden = !(mediafireInfo && mediafireInfo.envConfigured);
    }

    if (isMediaFireConnected && mediafireInfo) {
      if (statusEl) {
        statusEl.textContent = 'MediaFire: Connected (' + (mediafireInfo.folderName || 'DarkRedVault') + ')';
        statusEl.className = 'db-state is-ok';
      }
      if (quotaWrap) quotaWrap.hidden = false;
      if (signedOutBox) signedOutBox.hidden = true;
      if (accLabel) {
        accLabel.textContent = mediafireInfo.email || mediafireInfo.displayName || 'MediaFire Account';
      }
      const usage = Number(mediafireInfo.quota && mediafireInfo.quota.usage) || 0;
      const limit = Number(mediafireInfo.quota && mediafireInfo.quota.limit) || 0;
      if (quotaText) {
        quotaText.textContent = limit > 0 ? formatBytes(usage) + ' / ' + formatBytes(limit) : formatBytes(usage) + ' used';
      }
      if (quotaFill) {
        const pct = limit > 0 ? Math.min(100, Math.round((usage / limit) * 100)) : 0;
        quotaFill.style.transform = 'scaleX(' + (pct / 100).toFixed(4) + ')';
      }
    } else {
      if (statusEl) {
        statusEl.textContent =
          mediafireInfo && mediafireInfo.envConfigured
            ? 'MediaFire: Ready (click Use Server .env to connect)'
            : 'MediaFire: Not connected';
        statusEl.className = mediafireInfo && mediafireInfo.envConfigured ? 'db-state is-warn' : 'db-state';
      }
      if (quotaWrap) quotaWrap.hidden = true;
      if (signedOutBox) signedOutBox.hidden = false;
    }
  }

  function setMfConnectMode(mode) {
    mfConnectMode = mode === 'token' ? 'token' : 'credentials';
    const credsBtn = document.getElementById('mf-mode-creds-btn');
    const tokenBtn = document.getElementById('mf-mode-token-btn');
    const credsFields = document.getElementById('mf-creds-fields');
    const tokenFields = document.getElementById('mf-token-fields');
    if (credsBtn) {
      credsBtn.classList.toggle('is-active', mfConnectMode === 'credentials');
      credsBtn.setAttribute('aria-selected', String(mfConnectMode === 'credentials'));
    }
    if (tokenBtn) {
      tokenBtn.classList.toggle('is-active', mfConnectMode === 'token');
      tokenBtn.setAttribute('aria-selected', String(mfConnectMode === 'token'));
    }
    if (credsFields) credsFields.hidden = mfConnectMode !== 'credentials';
    if (tokenFields) tokenFields.hidden = mfConnectMode !== 'token';
    setBanner('mf-connect-banner', '', '');
  }

  async function handleMediaFireConnect(overrideMode) {
    const connectBtn = document.getElementById('mf-connect-btn');
    const envBtn = document.getElementById('mf-env-connect-btn');
    const mode = overrideMode || mfConnectMode;
    const folderName = (document.getElementById('mf-folder-name')?.value || 'DarkRedVault').trim();

    const payload = { mode, folderName };
    if (mode === 'token') {
      const token = (document.getElementById('mf-session-token')?.value || '').trim();
      if (!token) {
        setBanner('mf-connect-banner', 'Enter a MediaFire session token.', 'err');
        return;
      }
      payload.sessionToken = token;
    } else if (mode === 'credentials') {
      payload.email = (document.getElementById('mf-email')?.value || '').trim();
      payload.password = document.getElementById('mf-password')?.value || '';
      payload.appId = (document.getElementById('mf-app-id')?.value || '').trim();
      payload.apiKey = (document.getElementById('mf-api-key')?.value || '').trim();
      if (!payload.email || !payload.password || !payload.appId) {
        setBanner('mf-connect-banner', 'Enter MediaFire Email, Password, and App ID.', 'err');
        return;
      }
    }

    setBanner('mf-connect-banner', '', '');
    if (connectBtn) connectBtn.disabled = true;
    if (envBtn) envBtn.disabled = true;
    try {
      const res = await fetch('/api/mediafire/connect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBanner('mf-connect-banner', data.error || 'Unable to connect MediaFire.', 'err');
        return;
      }
      // Clear sensitive inputs immediately after successful sign-in
      const pwEl = document.getElementById('mf-password');
      const keyEl = document.getElementById('mf-api-key');
      const tokEl = document.getElementById('mf-session-token');
      if (pwEl) pwEl.value = '';
      if (keyEl) keyEl.value = '';
      if (tokEl) tokEl.value = '';

      renderMediaFireStatus(data.mediafire || null);
      applyStorageProviderTab('MEDIAFIRE', false);
      showToast('Connected to MediaFire Vault!', 'ok');
    } catch {
      setBanner('mf-connect-banner', 'Network error while connecting to MediaFire.', 'err');
    } finally {
      if (connectBtn) connectBtn.disabled = false;
      if (envBtn) envBtn.disabled = false;
    }
  }

  async function handleMediaFireDisconnect() {
    try {
      const res = await fetch('/api/mediafire/disconnect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showToast(data.error || 'Failed to disconnect MediaFire.', 'err');
        return;
      }
      renderMediaFireStatus(data.mediafire || null);
      showToast('MediaFire disconnected.', 'ok');
    } catch {
      showToast('Network error while disconnecting MediaFire.', 'err');
    }
  }

  async function handleMediaFireQuickPublish() {
    const urlInput = document.getElementById('mf-quick-url');
    const titleInput = document.getElementById('mf-quick-title');
    const catSelect = document.getElementById('mf-quick-category');
    const verInput = document.getElementById('mf-quick-version');
    const btn = document.getElementById('mf-quick-publish-btn');
    const rawLines = String(urlInput?.value || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const title = (titleInput?.value || '').trim();
    const category = (catSelect?.value || '').trim();
    const version = (verInput?.value || '1.0').trim() || '1.0';
    if (rawLines.length === 0) {
      showToast('Paste at least one MediaFire file link first.', 'err');
      return;
    }
    if (btn) btn.disabled = true;
    let publishedCount = 0;
    let lastError = '';
    try {
      for (const shareUrl of rawLines) {
        const res = await fetch('/api/mediafire/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            shareUrl,
            title: rawLines.length === 1 ? title : '',
            category,
            version,
          }),
        });
        if (res.status === 401) {
          forceLockout('Your admin session expired.');
          return;
        }
        const data = await res.json();
        if (!res.ok || !data.ok) {
          lastError = data.error || 'Unable to publish MediaFire link.';
          continue;
        }
        publishedCount += 1;
      }
      if (publishedCount > 0) {
        if (urlInput) urlInput.value = '';
        if (titleInput) titleInput.value = '';
        showToast(
          publishedCount === 1
            ? 'Published 1 MediaFire release to Store!'
            : 'Published ' + publishedCount + ' MediaFire releases to Store!',
          'ok'
        );
        await loadDashboardData();
      }
      if (lastError) {
        showToast(lastError, 'err');
      }
    } catch {
      showToast('Network error while publishing MediaFire link.', 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function closeMediaFireBrowseModal() {
    const modal = document.getElementById('mf-browse-modal');
    if (modal) modal.hidden = true;
  }

  async function loadMediaFireFiles(folderKey) {
    const listEl = document.getElementById('mf-browse-list');
    const folderLabel = document.getElementById('mf-browse-folder');
    const upBtn = document.getElementById('mf-browse-up-btn');
    if (!listEl) return;
    mfCurrentFolderKey = folderKey || (mediafireInfo && mediafireInfo.folderKey) || 'myfiles';
    if (upBtn) upBtn.hidden = mfCurrentFolderKey === 'myfiles';
    setBanner('mf-browse-banner', '', '');
    listEl.replaceChildren();
    const loading = document.createElement('div');
    loading.style.padding = '18px';
    loading.style.color = 'var(--text-muted)';
    loading.textContent = 'Loading MediaFire files...';
    listEl.appendChild(loading);

    try {
      const qs = '?folderKey=' + encodeURIComponent(mfCurrentFolderKey);
      const res = await fetch('/api/mediafire/files' + qs, {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBanner('mf-browse-banner', data.error || 'Unable to load MediaFire files.', 'err');
        listEl.replaceChildren();
        return;
      }
      if (folderLabel) {
        folderLabel.textContent = (mfCurrentFolderKey === 'myfiles' ? 'My Files (Root)' : data.folderName || mfCurrentFolderKey);
      }
      if (data.mediafire) renderMediaFireStatus(data.mediafire);

      const folders = Array.isArray(data.folders) ? data.folders : [];
      const files = Array.isArray(data.files) ? data.files : [];
      listEl.replaceChildren();

      if (folders.length === 0 && files.length === 0) {
        const empty = document.createElement('div');
        empty.style.padding = '22px';
        empty.style.textAlign = 'center';
        empty.style.color = 'var(--text-muted)';
        empty.textContent = 'This MediaFire folder is empty.';
        listEl.appendChild(empty);
        return;
      }

      for (const folder of folders) {
        const row = document.createElement('div');
        row.className = 'tb-browse-row';
        const info = document.createElement('div');
        info.className = 'tb-browse-info';
        const name = document.createElement('div');
        name.className = 'tb-browse-name';
        name.textContent = '📁 ' + (folder.name || folder.folderKey);
        const meta = document.createElement('div');
        meta.className = 'tb-browse-meta mono';
        meta.textContent = folder.fileCount + ' files · ' + folder.folderCount + ' folders';
        info.appendChild(name);
        info.appendChild(meta);
        const act = document.createElement('div');
        act.className = 'tb-browse-actions';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn btn-secondary';
        openBtn.style.minHeight = '32px';
        openBtn.style.padding = '4px 10px';
        openBtn.textContent = 'Open';
        openBtn.addEventListener('click', () => void loadMediaFireFiles(folder.folderKey));
        act.appendChild(openBtn);
        row.appendChild(info);
        row.appendChild(act);
        listEl.appendChild(row);
      }

      for (const file of files) {
        const row = document.createElement('div');
        row.className = 'tb-browse-row';
        const info = document.createElement('div');
        info.className = 'tb-browse-info';
        const name = document.createElement('div');
        name.className = 'tb-browse-name';
        name.textContent = file.filename;
        const meta = document.createElement('div');
        meta.className = 'tb-browse-meta mono';
        meta.textContent = formatBytes(file.sizeBytes) + (file.published ? ' · Published' : '') + ' · ' + file.downloads + ' dl';
        info.appendChild(name);
        info.appendChild(meta);
        const act = document.createElement('div');
        act.className = 'tb-browse-actions';
        const pubBtn = document.createElement('button');
        pubBtn.type = 'button';
        pubBtn.className = file.published ? 'btn btn-secondary' : 'btn btn-primary';
        pubBtn.style.minHeight = '32px';
        pubBtn.style.padding = '4px 10px';
        pubBtn.textContent = file.published ? 'Re-Publish' : 'Publish';
        pubBtn.addEventListener('click', async () => {
          pubBtn.disabled = true;
          try {
            const pRes = await fetch('/api/mediafire/import', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
              body: JSON.stringify({
                quickKey: file.quickKey,
                filename: file.filename,
                sizeBytes: file.sizeBytes,
                shareUrl: file.downloadUrl,
                hash: file.hash || '',
              }),
            });
            const pData = await pRes.json();
            if (!pRes.ok || !pData.ok) {
              showToast(pData.error || 'Publish failed.', 'err');
              return;
            }
            showToast('Published ' + file.filename + ' to Store!', 'ok');
            await loadDashboardData();
            await loadMediaFireFiles(mfCurrentFolderKey);
          } catch {
            showToast('Network error while publishing.', 'err');
          } finally {
            pubBtn.disabled = false;
          }
        });
        act.appendChild(pubBtn);
        row.appendChild(info);
        row.appendChild(act);
        listEl.appendChild(row);
      }
    } catch {
      setBanner('mf-browse-banner', 'Network error while loading MediaFire files.', 'err');
      listEl.replaceChildren();
    }
  }

  async function confirmAndDeleteMediaFireRelease(mod) {
    const canDeleteRemote = Boolean(isMediaFireConnected);
    const result = await openGdConfirmDialog({
      title: 'Delete MediaFire Release',
      description:
        'Remove "' + (mod.title || mod.originalName) + '" from the DarkRed Store? Total Loves and Downloads will remain permanently saved.',
      confirmText: 'Delete Release',
      showDriveCheckbox: canDeleteRemote,
      driveCheckboxChecked: false,
      driveCheckboxDisabled: !canDeleteRemote,
      driveCheckboxLabel: 'Also permanently delete file from MediaFire',
    });
    if (!result || !result.confirmed) return;
    await deleteMod(mod.id, Boolean(result.deleteDriveFiles && canDeleteRemote));
  }

  async function uploadStagedToMediaFire() {
    if (!isMediaFireConnected) {
      setBanner(
        'admin-banner',
        'MediaFire is not connected. Sign in on the MediaFire tab on the right first, or switch back to Google Drive.',
        'warn'
      );
      const mfPane = document.getElementById('conn-pane-mediafire');
      if (mfPane && typeof mfPane.scrollIntoView === 'function') {
        mfPane.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      return;
    }

    isUploading = true;
    uploadCanceled = false;
    setBanner('admin-banner', '', '');
    renderStagedQueue();
    const progWrap = document.getElementById('upload-progress-wrap');
    const phaseEl = document.getElementById('progress-phase');
    const pctEl = document.getElementById('progress-pct');
    const fillEl = document.getElementById('progress-fill');
    const bytesEl = document.getElementById('progress-bytes');
    const speedEl = document.getElementById('progress-speed');
    const etaEl = document.getElementById('progress-eta');
    if (progWrap) progWrap.hidden = false;

    let uploadedCount = 0;
    try {
      for (const item of stagedFiles) {
        for (const entry of item.files) {
          if (uploadCanceled) break;
          const file = entry.file;
          if (phaseEl) phaseEl.textContent = 'Uploading to MediaFire: ' + file.name;
          await new Promise((resolve, reject) => {
            const fd = new FormData();
            fd.append('file', file, file.name);
            fd.append('title', item.title || defaultTitleFromFilename(file.name));
            fd.append('version', item.version || '1.0');
            fd.append('category', item.category || detectClientCategory(file.name));
            fd.append('description', item.description || '');
            fd.append('owner', item.owner || '');
            fd.append('videoUrl', item.videoUrl || '');
            fd.append('publish', 'true');

            const xhr = new XMLHttpRequest();
            activeXhr = xhr;
            const t0 = performance.now();
            xhr.open('POST', '/api/mediafire/upload');
            xhr.withCredentials = true;
            if (adminToken) xhr.setRequestHeader('Authorization', 'Bearer ' + adminToken);
            xhr.upload.onprogress = (ev) => {
              if (!ev.lengthComputable) return;
              const pct = Math.max(0, Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
              if (pctEl) pctEl.textContent = pct + '%';
              if (fillEl) fillEl.style.transform = 'scaleX(' + (pct / 100).toFixed(4) + ')';
              if (bytesEl) bytesEl.textContent = formatBytes(ev.loaded) + ' / ' + formatBytes(ev.total);
              const dt = Math.max((performance.now() - t0) / 1000, 0.001);
              const bps = ev.loaded / dt;
              if (speedEl) speedEl.textContent = formatBytes(bps) + '/s';
              if (etaEl && bps > 0) etaEl.textContent = Math.max(1, Math.round((ev.total - ev.loaded) / bps)) + 's left';
            };
            xhr.onload = () => {
              activeXhr = null;
              let data = null;
              try { data = JSON.parse(xhr.responseText); } catch {}
              if (xhr.status === 401) {
                forceLockout('Your admin session expired.');
                reject(new Error('Admin session expired.'));
                return;
              }
              if (xhr.status >= 200 && xhr.status < 300 && data && data.ok) {
                resolve(data);
              } else {
                reject(new Error((data && data.error) || 'MediaFire upload failed (HTTP ' + xhr.status + ').'));
              }
            };
            xhr.onerror = () => {
              activeXhr = null;
              reject(new Error('Network error uploading to MediaFire.'));
            };
            xhr.onabort = () => {
              activeXhr = null;
              reject(new Error('Upload canceled.'));
            };
            xhr.send(fd);
          });
          uploadedCount += 1;
        }
      }
      if (!uploadCanceled && uploadedCount > 0) {
        if (pctEl) pctEl.textContent = '100%';
        if (fillEl) fillEl.style.transform = 'scaleX(1)';
        stagedFiles = [];
        setBanner('admin-banner', 'Uploaded ' + uploadedCount + ' file(s) to MediaFire and published to Store!', 'ok');
        await loadDashboardData();
      }
    } catch (err) {
      if (!uploadCanceled) {
        setBanner('admin-banner', err instanceof Error ? err.message : 'MediaFire upload failed.', 'err');
      }
    } finally {
      isUploading = false;
      activeXhr = null;
      if (progWrap) setTimeout(() => { progWrap.hidden = true; }, 1200);
      renderStagedQueue();
    }
  }

  // ================= TeraBox Cloud Storage Manager =================
  function renderTeraBoxStatus(tbData) {
    if (tbData !== undefined) {
      teraboxInfo = tbData && typeof tbData === 'object' ? tbData : null;
      isTeraBoxConnected = Boolean(teraboxInfo && teraboxInfo.connected);
    }

    const statusEl = document.getElementById('tb-status-text');
    const quotaWrap = document.getElementById('tb-quota-wrap');
    const accLabel = document.getElementById('tb-account-label');
    const quotaText = document.getElementById('tb-quota-text');
    const quotaFill = document.getElementById('tb-quota-fill');
    const signedOutBox = document.getElementById('tb-signedout-box');
    const envBtn = document.getElementById('tb-env-connect-btn');
    const folderInput = document.getElementById('tb-folder-path');

    if (folderInput && teraboxInfo && teraboxInfo.folderPath && !folderInput.matches(':focus')) {
      folderInput.value = teraboxInfo.folderPath;
    }
    if (envBtn) {
      envBtn.hidden = !(teraboxInfo && teraboxInfo.envConfigured);
    }

    if (isTeraBoxConnected && teraboxInfo) {
      const modeLabel = teraboxInfo.authType === 'oauth' ? 'Open Platform' : 'ndus Cookie';
      if (statusEl) {
        statusEl.textContent = 'TeraBox: Connected (' + modeLabel + ')';
        statusEl.className = 'db-state is-ok';
      }
      if (quotaWrap) quotaWrap.hidden = false;
      if (signedOutBox) signedOutBox.hidden = true;
      if (accLabel) {
        accLabel.textContent = 'TeraBox (' + modeLabel + ')';
      }
      const usage = Number(teraboxInfo.quota && (teraboxInfo.quota.usage ?? teraboxInfo.quota.used)) || 0;
      const limit = Number(teraboxInfo.quota && (teraboxInfo.quota.limit ?? teraboxInfo.quota.total)) || 0;
      if (quotaText) {
        quotaText.textContent = limit > 0 ? formatBytes(usage) + ' / ' + formatBytes(limit) : formatBytes(usage) + ' used';
      }
      if (quotaFill) {
        const pct = limit > 0 ? Math.min(100, Math.round((usage / limit) * 100)) : 0;
        quotaFill.style.transform = 'scaleX(' + (pct / 100).toFixed(4) + ')';
      }
    } else {
      if (statusEl) {
        statusEl.textContent =
          teraboxInfo && teraboxInfo.envConfigured
            ? 'TeraBox: Ready (click Use Server .env to connect)'
            : 'TeraBox: Not connected (Quick Publish works anytime)';
        statusEl.className = teraboxInfo && teraboxInfo.envConfigured ? 'db-state is-warn' : 'db-state';
      }
      if (quotaWrap) quotaWrap.hidden = true;
      if (signedOutBox) signedOutBox.hidden = false;
    }
  }

  function setTbConnectMode(mode) {
    tbConnectMode = mode === 'oauth' ? 'oauth' : 'cookie';
    const cookieBtn = document.getElementById('tb-mode-cookie-btn');
    const oauthBtn = document.getElementById('tb-mode-oauth-btn');
    const cookieFields = document.getElementById('tb-cookie-fields');
    const oauthFields = document.getElementById('tb-oauth-fields');
    if (cookieBtn) {
      cookieBtn.classList.toggle('is-active', tbConnectMode === 'cookie');
      cookieBtn.setAttribute('aria-selected', String(tbConnectMode === 'cookie'));
    }
    if (oauthBtn) {
      oauthBtn.classList.toggle('is-active', tbConnectMode === 'oauth');
      oauthBtn.setAttribute('aria-selected', String(tbConnectMode === 'oauth'));
    }
    if (cookieFields) cookieFields.hidden = tbConnectMode !== 'cookie';
    if (oauthFields) oauthFields.hidden = tbConnectMode !== 'oauth';
    setBanner('tb-connect-banner', '', '');
  }

  async function handleTeraBoxConnect(overrideMode) {
    const connectBtn = document.getElementById('tb-connect-btn');
    const envBtn = document.getElementById('tb-env-connect-btn');
    const mode = overrideMode || tbConnectMode;
    const folderPath = (document.getElementById('tb-folder-path')?.value || '/DarkRedVault').trim();

    const payload = { mode, folderPath };
    if (mode === 'oauth') {
      const accessToken = (document.getElementById('tb-oauth-token-input')?.value || '').trim();
      if (!accessToken) {
        setBanner('tb-connect-banner', 'Enter a TeraBox Open Platform access token.', 'err');
        return;
      }
      payload.accessToken = accessToken;
    } else if (mode === 'cookie') {
      const ndusCookie = (document.getElementById('tb-ndus-input')?.value || '').trim();
      if (!ndusCookie) {
        setBanner('tb-connect-banner', 'Enter a TeraBox ndus cookie value.', 'err');
        return;
      }
      payload.ndusCookie = ndusCookie;
    }

    setBanner('tb-connect-banner', '', '');
    if (connectBtn) connectBtn.disabled = true;
    if (envBtn) envBtn.disabled = true;
    try {
      const res = await fetch('/api/terabox/connect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBanner('tb-connect-banner', data.error || 'Unable to connect TeraBox.', 'err');
        return;
      }
      const ndusEl = document.getElementById('tb-ndus-input');
      const oauthEl = document.getElementById('tb-oauth-token-input');
      if (ndusEl) ndusEl.value = '';
      if (oauthEl) oauthEl.value = '';

      renderTeraBoxStatus(data.terabox || null);
      applyStorageProviderTab('TERABOX', false);
      showToast('Connected to TeraBox Vault!', 'ok');
    } catch {
      setBanner('tb-connect-banner', 'Network error while connecting to TeraBox.', 'err');
    } finally {
      if (connectBtn) connectBtn.disabled = false;
      if (envBtn) envBtn.disabled = false;
    }
  }

  async function handleTeraBoxDisconnect() {
    try {
      const res = await fetch('/api/terabox/disconnect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showToast(data.error || 'Failed to disconnect TeraBox.', 'err');
        return;
      }
      renderTeraBoxStatus(data.terabox || null);
      showToast('TeraBox disconnected.', 'ok');
    } catch {
      showToast('Network error while disconnecting TeraBox.', 'err');
    }
  }

  async function handleTeraBoxQuickPublish() {
    const urlInput = document.getElementById('tb-quick-url');
    const titleInput = document.getElementById('tb-quick-title');
    const catSelect = document.getElementById('tb-quick-category');
    const verInput = document.getElementById('tb-quick-version');
    const btn = document.getElementById('tb-quick-publish-btn');
    const rawLines = String(urlInput?.value || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const title = (titleInput?.value || '').trim();
    const category = (catSelect?.value || '').trim();
    const version = (verInput?.value || '1.0').trim() || '1.0';
    if (rawLines.length === 0) {
      showToast('Paste at least one TeraBox share link first.', 'err');
      return;
    }
    if (btn) btn.disabled = true;
    let publishedCount = 0;
    let lastError = '';
    try {
      for (const shareUrl of rawLines) {
        const res = await fetch('/api/terabox/import', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            shareUrl,
            title: rawLines.length === 1 ? title : '',
            category,
            version,
          }),
        });
        if (res.status === 401) {
          forceLockout('Your admin session expired.');
          return;
        }
        const data = await res.json();
        if (!res.ok || !data.ok) {
          lastError = data.error || 'Unable to publish TeraBox link.';
          continue;
        }
        publishedCount += 1;
      }
      if (publishedCount > 0) {
        if (urlInput) urlInput.value = '';
        if (titleInput) titleInput.value = '';
        showToast(
          publishedCount === 1
            ? 'Published 1 TeraBox release to Store!'
            : 'Published ' + publishedCount + ' TeraBox releases to Store!',
          'ok'
        );
        await loadDashboardData();
      }
      if (lastError) {
        showToast(lastError, 'err');
      }
    } catch {
      showToast('Network error while publishing TeraBox link.', 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function closeTeraBoxBrowseModal() {
    const modal = document.getElementById('tb-browse-modal');
    if (modal) modal.hidden = true;
  }

  async function loadTeraBoxFiles(dirPath) {
    const listEl = document.getElementById('tb-browse-list');
    const pathLabel = document.getElementById('tb-browse-path');
    const upBtn = document.getElementById('tb-browse-up-btn');
    if (!listEl) return;
    tbCurrentPath = dirPath || '/';
    if (upBtn) upBtn.hidden = tbCurrentPath === '/';
    setBanner('tb-browse-banner', '', '');
    listEl.replaceChildren();
    const loading = document.createElement('div');
    loading.style.padding = '18px';
    loading.style.color = 'var(--text-muted)';
    loading.textContent = 'Loading TeraBox files...';
    listEl.appendChild(loading);

    try {
      const qs = '?path=' + encodeURIComponent(tbCurrentPath);
      const res = await fetch('/api/terabox/files' + qs, {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBanner('tb-browse-banner', data.error || 'Unable to load TeraBox files.', 'err');
        listEl.replaceChildren();
        return;
      }
      tbCurrentPath = data.path || tbCurrentPath;
      if (pathLabel) pathLabel.textContent = tbCurrentPath;
      if (upBtn) upBtn.hidden = tbCurrentPath === '/';
      if (data.terabox) renderTeraBoxStatus(data.terabox);

      const folders = Array.isArray(data.folders) ? data.folders : [];
      const files = Array.isArray(data.files) ? data.files : [];
      listEl.replaceChildren();

      if (folders.length === 0 && files.length === 0) {
        const empty = document.createElement('div');
        empty.style.padding = '22px';
        empty.style.textAlign = 'center';
        empty.style.color = 'var(--text-muted)';
        empty.textContent = 'This TeraBox folder is empty.';
        listEl.appendChild(empty);
        return;
      }

      for (const folder of folders) {
        const row = document.createElement('div');
        row.className = 'tb-browse-row';
        const info = document.createElement('div');
        info.className = 'tb-browse-info';
        const name = document.createElement('div');
        name.className = 'tb-browse-name';
        name.textContent = '📁 ' + (folder.name || folder.path);
        const meta = document.createElement('div');
        meta.className = 'tb-browse-meta mono';
        meta.textContent = folder.path || '/';
        info.appendChild(name);
        info.appendChild(meta);
        const act = document.createElement('div');
        act.className = 'tb-browse-actions';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn btn-secondary';
        openBtn.style.minHeight = '32px';
        openBtn.style.padding = '4px 10px';
        openBtn.textContent = 'Open';
        openBtn.addEventListener('click', () => void loadTeraBoxFiles(folder.path));
        act.appendChild(openBtn);
        row.appendChild(info);
        row.appendChild(act);
        listEl.appendChild(row);
      }

      for (const file of files) {
        const row = document.createElement('div');
        row.className = 'tb-browse-row';
        const info = document.createElement('div');
        info.className = 'tb-browse-info';
        const name = document.createElement('div');
        name.className = 'tb-browse-name';
        name.textContent = file.filename || file.fsId;
        const meta = document.createElement('div');
        meta.className = 'tb-browse-meta mono';
        meta.textContent = formatBytes(file.sizeBytes) + (file.published ? ' · Published' : '');
        info.appendChild(name);
        info.appendChild(meta);
        const act = document.createElement('div');
        act.className = 'tb-browse-actions';
        const pubBtn = document.createElement('button');
        pubBtn.type = 'button';
        pubBtn.className = file.published ? 'btn btn-secondary' : 'btn btn-primary';
        pubBtn.style.minHeight = '32px';
        pubBtn.style.padding = '4px 10px';
        pubBtn.textContent = file.published ? 'Re-Publish' : 'Publish';
        pubBtn.addEventListener('click', async () => {
          pubBtn.disabled = true;
          try {
            const pRes = await fetch('/api/terabox/import', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
              body: JSON.stringify({
                fsId: file.fsId,
                filename: file.filename,
                sizeBytes: file.sizeBytes,
                filePath: file.path || '',
                md5: file.md5 || '',
              }),
            });
            const pData = await pRes.json();
            if (!pRes.ok || !pData.ok) {
              showToast(pData.error || 'Publish failed.', 'err');
              return;
            }
            showToast('Published ' + file.filename + ' to Store!', 'ok');
            await loadDashboardData();
            await loadTeraBoxFiles(tbCurrentPath);
          } catch {
            showToast('Network error while publishing.', 'err');
          } finally {
            pubBtn.disabled = false;
          }
        });
        act.appendChild(pubBtn);
        row.appendChild(info);
        row.appendChild(act);
        listEl.appendChild(row);
      }
    } catch {
      setBanner('tb-browse-banner', 'Network error while loading TeraBox files.', 'err');
      listEl.replaceChildren();
    }
  }

  async function confirmAndDeleteTeraBoxRelease(mod) {
    const canDeleteRemote = Boolean(isTeraBoxConnected && mod.teraboxPath);
    const result = await openGdConfirmDialog({
      title: 'Delete TeraBox Release',
      description:
        'Remove "' + (mod.title || mod.originalName) + '" from the DarkRed Store? Total Loves and Downloads will remain permanently saved.',
      confirmText: 'Delete Release',
      showDriveCheckbox: canDeleteRemote,
      driveCheckboxChecked: false,
      driveCheckboxDisabled: !canDeleteRemote,
      driveCheckboxLabel: 'Also permanently delete file from TeraBox',
    });
    if (!result || !result.confirmed) return;
    await deleteMod(mod.id, Boolean(result.deleteDriveFiles && canDeleteRemote));
  }

  document.getElementById('storage-tab-gdrive')?.addEventListener('click', () => applyStorageProviderTab('GOOGLE_DRIVE', true));
  document.getElementById('storage-tab-mediafire')?.addEventListener('click', () => applyStorageProviderTab('MEDIAFIRE', true));
  document.getElementById('storage-tab-terabox')?.addEventListener('click', () => applyStorageProviderTab('TERABOX', true));
  document.getElementById('mf-mode-creds-btn')?.addEventListener('click', () => setMfConnectMode('credentials'));
  document.getElementById('mf-mode-token-btn')?.addEventListener('click', () => setMfConnectMode('token'));
  document.getElementById('mf-connect-btn')?.addEventListener('click', () => void handleMediaFireConnect());
  document.getElementById('mf-env-connect-btn')?.addEventListener('click', () => void handleMediaFireConnect('env'));
  document.getElementById('mf-disconnect-btn')?.addEventListener('click', () => void handleMediaFireDisconnect());
  document.getElementById('mf-quick-publish-btn')?.addEventListener('click', () => void handleMediaFireQuickPublish());
  document.getElementById('mf-switch-gdrive-btn')?.addEventListener('click', () => applyStorageProviderTab('GOOGLE_DRIVE', true));
  document.getElementById('mf-browse-btn')?.addEventListener('click', () => {
    const modal = document.getElementById('mf-browse-modal');
    if (modal) modal.hidden = false;
    void loadMediaFireFiles((mediafireInfo && mediafireInfo.folderKey) || 'myfiles');
  });
  document.getElementById('mf-browse-refresh-btn')?.addEventListener('click', () => void loadMediaFireFiles(mfCurrentFolderKey));
  document.getElementById('mf-browse-up-btn')?.addEventListener('click', () => void loadMediaFireFiles('myfiles'));
  document.getElementById('mf-browse-close-btn')?.addEventListener('click', closeMediaFireBrowseModal);
  document.getElementById('mf-browse-modal')?.addEventListener('click', (e) => {
    if (e.target && e.target.id === 'mf-browse-modal') closeMediaFireBrowseModal();
  });

  document.getElementById('tb-mode-cookie-btn')?.addEventListener('click', () => setTbConnectMode('cookie'));
  document.getElementById('tb-mode-oauth-btn')?.addEventListener('click', () => setTbConnectMode('oauth'));
  document.getElementById('tb-connect-btn')?.addEventListener('click', () => void handleTeraBoxConnect());
  document.getElementById('tb-env-connect-btn')?.addEventListener('click', () => void handleTeraBoxConnect('env'));
  document.getElementById('tb-disconnect-btn')?.addEventListener('click', () => void handleTeraBoxDisconnect());
  document.getElementById('tb-quick-publish-btn')?.addEventListener('click', () => void handleTeraBoxQuickPublish());
  document.getElementById('tb-switch-gdrive-btn')?.addEventListener('click', () => applyStorageProviderTab('GOOGLE_DRIVE', true));
  document.getElementById('tb-browse-btn')?.addEventListener('click', () => {
    const modal = document.getElementById('tb-browse-modal');
    if (modal) modal.hidden = false;
    void loadTeraBoxFiles((teraboxInfo && teraboxInfo.folderPath) || '/');
  });
  document.getElementById('tb-browse-refresh-btn')?.addEventListener('click', () => void loadTeraBoxFiles(tbCurrentPath));
  document.getElementById('tb-browse-up-btn')?.addEventListener('click', () => void loadTeraBoxFiles('/'));
  document.getElementById('tb-browse-close-btn')?.addEventListener('click', closeTeraBoxBrowseModal);
  document.getElementById('tb-browse-modal')?.addEventListener('click', (e) => {
    if (e.target && e.target.id === 'tb-browse-modal') closeTeraBoxBrowseModal();
  });

  bootstrapAuth();
})();
