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
      } else {
        tdStorage.style.color = 'var(--text-muted)';
        tdStorage.textContent = 'Legacy (Read-Only)';
        tdStorage.title = 'Existing legacy release — new uploads always go to Google Drive';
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

      void loadAiProviderConfig();
      void loadGatewayUpstreams();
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
          ? 'Release removed from Store & Google Drive (Loves & Downloads saved).'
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
  document.getElementById('gd-browse-btn').addEventListener('click', openGoogleDriveBrowseModal);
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

  // ================= AI Assistant Provider Manager =================
  let aiProviderState = {
    configured: false,
    source: 'none',
    name: 'Freellmapi',
    baseUrl: '',
    modelsUrl: '',
    authHeader: 'bearer',
    protocol: 'openai',
    activeModel: 'auto',
    models: [],
    systemInstructions: '',
    hasApiKey: false,
    apiKeyPreview: '',
  };
  let aiDraftModels = [];
  let aiDraftActiveModel = 'auto';
  let aiDraftAuthHeader = 'bearer';
  let aiFetchedModels = [];
  let aiPickerSelectedIds = new Set();
  const SAMPLE_SYSTEM_INSTRUCTIONS =
    'You are the helpful Store Assistant for DarkRed MediaFire Vault.\n' +
    'Reply naturally in the user\'s language (Khmer or English).\n' +
    'Keep answers concise, friendly, and accurate for mobile visitors.\n' +
    'Only share real releases and /share/... links from our Store catalog.';

  function formatContextWindowLabel(tokens) {
    const n = Number(tokens) || 0;
    if (n <= 0) return '';
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M ctx';
    if (n >= 1000) return Math.round(n / 1000) + 'k ctx';
    return n + ' ctx';
  }

  function renderAiProviderSummary() {
    const nameEl = document.getElementById('ai-prov-summary-name');
    const detailEl = document.getElementById('ai-prov-summary-detail');
    const statusEl = document.getElementById('ai-prov-summary-status');
    const openBtn = document.getElementById('ai-prov-open-btn');
    const quickTestBtn = document.getElementById('ai-prov-quick-test-btn');
    const useBuiltinBtn = document.getElementById('ai-prov-use-builtin-btn');
    if (!nameEl || !detailEl || !statusEl) return;

    const p = aiProviderState || {};
    const gw = p.builtInGateway || aiGatewayState.gateway || {};
    const usingBuiltIn = Boolean(p.isBuiltIn) || p.source === 'builtin' || String(p.baseUrl || '').trim() === DEFAULT_LOCAL_FREELLMAPI_URL;
    if (useBuiltinBtn) {
      useBuiltinBtn.hidden = usingBuiltIn;
    }
    if (p.configured) {
      nameEl.textContent = (p.name || 'Freellmapi') + ' · ' + (p.activeModel || 'auto');
      const parts = [];
      if (p.baseUrl) parts.push(p.baseUrl);
      if (usingBuiltIn) {
        const upCount = Number(gw.activeUpstreams) || 0;
        parts.push(upCount > 0 ? upCount + ' upstream key(s)' : 'Add an upstream key below');
      } else {
        if (p.apiKeyPreview) parts.push('Key ' + p.apiKeyPreview);
        else parts.push('No API key');
        if (Array.isArray(p.models) && p.models.length > 0) parts.push(p.models.length + ' model(s)');
        if (p.source === 'env') parts.push('from server env');
      }
      detailEl.textContent = parts.join(' · ') || 'Connected';
      if (usingBuiltIn && (Number(gw.activeUpstreams) || 0) === 0) {
        statusEl.textContent = 'Needs Upstream Key';
        statusEl.className = 'db-state is-warn';
      } else {
        statusEl.textContent = 'Active';
        statusEl.className = 'db-state is-ok';
      }
      if (openBtn) openBtn.textContent = 'Add New Provider';
      if (quickTestBtn) quickTestBtn.hidden = false;
    } else {
      nameEl.textContent = 'No AI provider configured';
      detailEl.textContent = 'Click Add New Provider to connect Claude Code FreeLLMAPI, fetch models, and enable Store chat.';
      statusEl.textContent = 'Not Configured';
      statusEl.className = 'db-state is-warn';
      if (openBtn) openBtn.textContent = 'Add New Provider';
      if (quickTestBtn) quickTestBtn.hidden = true;
    }

    syncAiSystemInstructionsUi();
  }

  function formatSysInstructionsCount(len) {
    const n = Math.max(0, Number(len) || 0);
    return 'Unlimited · ' + n.toLocaleString() + ' chars';
  }

  function syncAiSystemInstructionsUi() {
    const inp = document.getElementById('ai-sys-instructions');
    const countEl = document.getElementById('ai-sys-count');
    if (!inp) return;
    const savedText = typeof aiProviderState.systemInstructions === 'string' ? aiProviderState.systemInstructions : '';
    if (document.activeElement !== inp) {
      inp.value = savedText;
    }
    if (countEl) {
      countEl.textContent = formatSysInstructionsCount(inp.value.length);
    }
  }

  async function loadAiProviderConfig() {
    if (!isAdminUnlocked && !adminToken) return;
    try {
      const res = await fetch('/api/admin/ai-provider', {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) return;
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok && data.provider) {
        aiProviderState = data.provider;
        renderAiProviderSummary();
      }
    } catch {
      // Keep current summary silently on transient failure
    }
  }

  function syncAiAuthToggleUi() {
    const bearerBtn = document.getElementById('ai-auth-bearer-btn');
    const xkeyBtn = document.getElementById('ai-auth-xkey-btn');
    const hint = document.getElementById('ai-auth-hint');
    if (bearerBtn) bearerBtn.classList.toggle('is-active', aiDraftAuthHeader === 'bearer');
    if (xkeyBtn) xkeyBtn.classList.toggle('is-active', aiDraftAuthHeader === 'x-api-key');
    if (hint) {
      hint.textContent = aiDraftAuthHeader === 'x-api-key'
        ? 'x-api-key: <key> — used by Anthropic-compatible gateways.'
        : 'Authorization: Bearer <key> — used by FreeLLMAPI and most providers.';
    }
  }

  const DEFAULT_LOCAL_FREELLMAPI_URL = 'http://localhost:3001';
  let aiGatewayState = { gateway: null, upstreams: [], allModels: [] };
  const aiExpandedModelKeyIds = new Set();
  const aiModelFilterByKeyId = new Map();
  let aiAutoOpenedFirstKey = false;
  let aiAllModelsStatusFilter = 'all';
  let aiAllModelsSearch = '';
  const GW_DEFAULT_MODELS = {
    'claude-code-freellmapi': 'claude-sonnet-4-5',
    freellmapi: 'auto',
    gemini: 'gemini-2.5-flash',
    groq: 'llama-3.3-70b-versatile',
    openrouter: 'meta-llama/llama-3.3-70b-instruct:free',
    mistral: 'mistral-small-latest',
    openai: 'gpt-4o-mini',
    anthropic: 'claude-sonnet-4-5',
    'custom-openai': 'auto',
  };

  function buildClaudeCodeEnvSnippet(baseUrl, apiKey, modelId, authHeader) {
    const cleanBase = String(baseUrl || DEFAULT_LOCAL_FREELLMAPI_URL).trim().replace(/\/+$/, '');
    const cleanKey = String(apiKey || '').trim() || 'freellmapi-your-key-here';
    const cleanModel = String(modelId || 'claude-sonnet-4-5').trim() || 'claude-sonnet-4-5';
    const envVarName = authHeader === 'x-api-key' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN';
    return (
      'export ANTHROPIC_BASE_URL="' + cleanBase + '"\n' +
      'export ' + envVarName + '="' + cleanKey + '"\n' +
      'export ANTHROPIC_MODEL="' + cleanModel + '"'
    );
  }

  function syncClaudeCodeModalPreview() {
    const box = document.getElementById('ai-prov-claude-box');
    const pre = document.getElementById('ai-prov-claude-env');
    const protoEl = document.getElementById('ai-prov-protocol');
    const baseInp = document.getElementById('ai-prov-base-url');
    const keyInp = document.getElementById('ai-prov-api-key');
    if (!box || !pre) return;
    const isAnthropic = protoEl && protoEl.value === 'anthropic';
    box.hidden = !isAnthropic;
    if (isAnthropic) {
      const enteredKey = keyInp && keyInp.value.trim()
        ? keyInp.value.trim()
        : ((aiProviderState && aiProviderState.hasApiKey) ? '<your-saved-freellmapi-key>' : 'freellmapi-your-key-here');
      pre.textContent = buildClaudeCodeEnvSnippet(
        baseInp ? baseInp.value.trim() : DEFAULT_LOCAL_FREELLMAPI_URL,
        enteredKey,
        aiDraftActiveModel || 'claude-sonnet-4-5',
        aiDraftAuthHeader
      );
    }
  }

  function syncAiProtocolHint() {
    const protoEl = document.getElementById('ai-prov-protocol');
    const hint = document.getElementById('ai-prov-endpoint-hint');
    if (!hint) return;
    const isAnthropic = protoEl && protoEl.value === 'anthropic';
    hint.textContent = (isAnthropic
      ? 'Calls <base URL>/v1/messages (Claude Code FreeLLMAPI)'
      : 'Calls <base URL>/v1/chat/completions') + ' — Built-in URL: ' + DEFAULT_LOCAL_FREELLMAPI_URL;
    syncClaudeCodeModalPreview();
  }

  function normalizeClientProviderUrl(rawUrl) {
    let input = String(rawUrl || '').trim();
    if (!input) return '';
    if (/^https?:\/{0,1}(?!\/)/i.test(input)) {
      input = input.replace(/^(https?):\/?/i, '$1://');
    } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
      if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(input)) {
        input = 'http://' + input;
      } else if (/^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(input)) {
        input = 'https://' + input;
      }
    }
    return input;
  }

  function isSelfStoreClientUrl(rawUrl) {
    const trimmed = normalizeClientProviderUrl(rawUrl);
    if (!trimmed) return false;
    try {
      const parsed = new URL(trimmed);
      const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
      const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      const currentHost = String(window.location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
      const currentPort = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
      return Boolean(currentHost && host === currentHost && port === currentPort);
    } catch {
      return false;
    }
  }

  function isBuiltInLocalClientUrl(rawUrl) {
    const trimmed = normalizeClientProviderUrl(rawUrl);
    if (!trimmed) return false;
    try {
      const parsed = new URL(trimmed);
      const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
      const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      return (host === 'localhost' || host === '127.0.0.1') && port === '3001';
    } catch {
      return false;
    }
  }

  function validateClientProviderUrl(rawUrl, fieldLabel) {
    const trimmed = normalizeClientProviderUrl(rawUrl);
    if (!trimmed) return '';
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return 'Enter a valid http:// or https:// ' + fieldLabel + ' (for example http://localhost:3001).';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fieldLabel + ' must start with http:// or https://.';
    }
    const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const currentHost = String(window.location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const currentPort = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
    if (currentHost && host === currentHost && port === currentPort) {
      return 'Do not enter this Store website URL (' + host + ':' + port + ') as the ' + fieldLabel + '. Click "Use localhost:3001" for the built-in FreeLLMAPI server.';
    }
    if ((host === 'localhost' || host === '127.0.0.1') && (port === '80' || port === '443')) {
      return 'Include the FreeLLMAPI port (for example http://localhost:3001) or use an external gateway domain.';
    }
    if (
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      host.startsWith('169.254.')
    ) {
      return 'Private LAN or metadata IP addresses (' + host + ') cannot be used as the ' + fieldLabel + '.';
    }
    return '';
  }

  async function readApiJsonOrError(res, fallbackMsg) {
    const raw = await res.text().catch(() => '');
    let data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    if (data && typeof data === 'object') {
      return { data, error: data.error || fallbackMsg };
    }
    if (res.status === 404) {
      return { data: null, error: 'Backend API route not found (HTTP 404). Redeploy the latest server.js on Render.' };
    }
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      return {
        data: null,
        error: 'Server proxy error (HTTP ' + res.status + '). Use built-in http://localhost:3001 with a valid upstream API key (Gemini/Groq/OpenRouter) or check Render logs.',
      };
    }
    if (res.status >= 500) {
      return { data: null, error: 'Server returned HTTP ' + res.status + '. Check Render logs or try again.' };
    }
    const snippet = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return {
      data: null,
      error: snippet ? ('HTTP ' + res.status + ': ' + snippet.slice(0, 140)) : (fallbackMsg + ' (HTTP ' + res.status + ')'),
    };
  }

  function isAdminSessionExpiredResponse(res, parsed) {
    if (!res || res.status !== 401) return false;
    const data = parsed && parsed.data && typeof parsed.data === 'object' ? parsed.data : null;
    if (data && (data.code === 'UPSTREAM_ERROR' || data.code === 'GATEWAY_ERROR' || Number(data.upstreamStatus) > 0)) {
      return false;
    }
    if (data && (data.code === 'ADMIN_AUTH_REQUIRED' || data.error === 'Admin sign-in required.')) {
      return true;
    }
    return !data;
  }

  function renderAiDraftModelsList() {
    const listEl = document.getElementById('ai-prov-saved-models');
    const countEl = document.getElementById('ai-prov-models-count');
    if (countEl) countEl.textContent = String(aiDraftModels.length);
    if (!listEl) return;
    listEl.replaceChildren();

    if (aiDraftModels.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'photo-hint';
      empty.textContent = 'No models added yet. Click "Fetch the provider\'s list" or type a model ID above (default: auto).';
      listEl.appendChild(empty);
      return;
    }

    for (const m of aiDraftModels) {
      const isActive = m.id === aiDraftActiveModel;
      const row = document.createElement('div');
      row.className = 'ai-saved-model-row' + (isActive ? ' is-active' : '');

      const info = document.createElement('div');
      info.className = 'ai-saved-model-info';
      const nameDiv = document.createElement('div');
      nameDiv.className = 'ai-saved-model-name';
      nameDiv.textContent = m.id === 'auto' && (!m.name || m.name === 'auto')
        ? 'auto (FreeLLMAPI Auto Router)'
        : (m.name || m.id);
      const idDiv = document.createElement('div');
      idDiv.className = 'ai-saved-model-id mono';
      const ctxLbl = formatContextWindowLabel(m.contextWindow);
      idDiv.textContent = m.id + (ctxLbl ? ' · ' + ctxLbl : '');
      info.appendChild(nameDiv);
      info.appendChild(idDiv);

      const btns = document.createElement('div');
      btns.className = 'ai-saved-model-btns';

      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = isActive ? 'btn btn-primary' : 'btn btn-ghost';
      useBtn.style.minHeight = '32px';
      useBtn.style.padding = '4px 10px';
      useBtn.style.fontSize = '12px';
      useBtn.textContent = isActive ? 'Active' : 'Use';
      useBtn.disabled = isActive;
      useBtn.addEventListener('click', () => {
        aiDraftActiveModel = m.id;
        renderAiDraftModelsList();
      });

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'btn btn-secondary';
      testBtn.style.minHeight = '32px';
      testBtn.style.padding = '4px 10px';
      testBtn.style.fontSize = '12px';
      testBtn.textContent = 'Test';
      testBtn.addEventListener('click', () => {
        void runAiProviderConnectionTest(m.id, testBtn);
      });

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-ghost';
      rmBtn.style.minHeight = '32px';
      rmBtn.style.padding = '4px 9px';
      rmBtn.style.fontSize = '12px';
      rmBtn.textContent = '×';
      rmBtn.setAttribute('aria-label', 'Remove model ' + m.id);
      rmBtn.addEventListener('click', () => {
        aiDraftModels = aiDraftModels.filter((x) => x.id !== m.id);
        if (aiDraftActiveModel === m.id) {
          aiDraftActiveModel = aiDraftModels[0] ? aiDraftModels[0].id : 'auto';
        }
        renderAiDraftModelsList();
      });

      btns.appendChild(useBtn);
      btns.appendChild(testBtn);
      btns.appendChild(rmBtn);
      row.appendChild(info);
      row.appendChild(btns);
      listEl.appendChild(row);
    }
  }

  const CLAUDE_CODE_DEFAULT_MODELS = [
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    { id: 'claude-opus-4-5', name: 'Claude Opus 4.5 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    { id: 'claude-opus-4-1', name: 'Claude Opus 4.1 (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4 (2025-05-14)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    { id: 'claude-opus-4-20250514', name: 'Claude Opus 4 (2025-05-14)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    { id: 'claude-3-7-sonnet-latest', name: 'Claude 3.7 Sonnet (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet (2024-10-22)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    { id: 'claude-3-5-haiku-latest', name: 'Claude 3.5 Haiku (Claude Code)', ownedBy: 'claude-code-freellmapi', contextWindow: 200000 },
    { id: 'auto', name: 'auto (FreeLLMAPI Smart Router)', ownedBy: 'freellmapi-local', contextWindow: 128000 },
  ];

  function applyClaudeCodeProviderPreset() {
    const nameEl = document.getElementById('ai-prov-name');
    const baseInp = document.getElementById('ai-prov-base-url');
    const modelsInp = document.getElementById('ai-prov-models-url');
    const protoEl = document.getElementById('ai-prov-protocol');
    const manualInp = document.getElementById('ai-prov-manual-model');
    if (nameEl) nameEl.value = 'Claude Code FreeLLMAPI';
    const currentBase = baseInp ? baseInp.value.trim() : '';
    const nextBase = !currentBase || isSelfStoreClientUrl(currentBase) ? DEFAULT_LOCAL_FREELLMAPI_URL : currentBase;
    if (baseInp) baseInp.value = nextBase;
    if (modelsInp) modelsInp.value = nextBase.replace(/\/+$/, '') + '/v1/models';
    if (protoEl) protoEl.value = 'anthropic';
    aiDraftAuthHeader = 'bearer';
    for (let i = CLAUDE_CODE_DEFAULT_MODELS.length - 1; i >= 0; i -= 1) {
      const m = CLAUDE_CODE_DEFAULT_MODELS[i];
      if (!aiDraftModels.some((x) => x.id === m.id)) {
        aiDraftModels.unshift({ ...m });
      }
    }
    aiDraftActiveModel = 'claude-sonnet-4-5';
    if (manualInp) manualInp.value = '';
    setBanner('ai-prov-banner', '', '');
    syncAiAuthToggleUi();
    syncAiProtocolHint();
    renderAiDraftModelsList();
    syncClaudeCodeModalPreview();
  }

  function openAiProviderModal(presetMode) {
    const p = aiProviderState || {};
    const modal = document.getElementById('ai-provider-modal');
    if (!modal) return;
    document.getElementById('ai-provider-modal-title').textContent =
      presetMode === 'claude-code'
        ? 'Add New Provider — Claude Code FreeLLMAPI'
        : 'Add New Provider';
    document.getElementById('ai-prov-name').value = p.name || 'Claude Code FreeLLMAPI';
    const rawBase = String(p.baseUrl || '').trim();
    const safeBase = !rawBase || isSelfStoreClientUrl(rawBase) ? DEFAULT_LOCAL_FREELLMAPI_URL : rawBase;
    const rawModels = String(p.modelsUrl || p.resolvedModelsUrl || '').trim();
    const safeModels = !rawModels || isSelfStoreClientUrl(rawModels) ? (safeBase + '/v1/models') : rawModels;
    document.getElementById('ai-prov-base-url').value = safeBase;
    document.getElementById('ai-prov-models-url').value = safeModels;
    document.getElementById('ai-prov-protocol').value = p.protocol === 'anthropic' ? 'anthropic' : 'openai';
    const keyInput = document.getElementById('ai-prov-api-key');
    keyInput.value = '';
    keyInput.placeholder = p.hasApiKey
      ? 'Saved (' + (p.apiKeyPreview || '••••') + ') — leave blank to keep'
      : 'freellmapi-... (or leave blank if keyless)';
    document.getElementById('ai-prov-key-hint').textContent = p.hasApiKey
      ? 'A key is already saved on the server (' + (p.apiKeyPreview || '••••') + '). Enter a new one only to replace it.'
      : 'Stored securely in Cloud MongoDB on the server — never exposed to visitors.';
    document.getElementById('ai-prov-manual-model').value = '';
    aiDraftAuthHeader = p.authHeader === 'x-api-key' ? 'x-api-key' : 'bearer';
    aiDraftModels = Array.isArray(p.models)
      ? p.models.map((m) => ({
          id: String(m.id || ''),
          name: String(m.name || m.id || ''),
          ownedBy: String(m.ownedBy || ''),
          contextWindow: Number(m.contextWindow) || 0,
        })).filter((m) => m.id)
      : [];
    aiDraftActiveModel = String(p.activeModel || (aiDraftModels[0] ? aiDraftModels[0].id : 'auto') || 'auto');
    if (aiDraftModels.length === 0 && aiDraftActiveModel) {
      aiDraftModels = [{ id: aiDraftActiveModel, name: aiDraftActiveModel, ownedBy: '', contextWindow: 0 }];
    }

    const delBtn = document.getElementById('ai-prov-delete-btn');
    if (delBtn) delBtn.hidden = p.source !== 'admin';
    const testStatus = document.getElementById('ai-prov-test-status');
    if (testStatus) {
      testStatus.textContent = 'Sends one short message to the active model below.';
      testStatus.className = 'ai-prov-test-status';
    }
    const fetchStatus = document.getElementById('ai-prov-fetch-status');
    if (fetchStatus) {
      fetchStatus.textContent = '';
      fetchStatus.className = 'ai-prov-test-status';
    }
    setBanner('ai-prov-banner', '', '');
    if (presetMode === 'claude-code') {
      applyClaudeCodeProviderPreset();
    } else {
      syncAiAuthToggleUi();
      syncAiProtocolHint();
      renderAiDraftModelsList();
      syncClaudeCodeModalPreview();
    }
    modal.hidden = false;
    document.getElementById('ai-prov-base-url').focus();
  }

  function closeAiProviderModal() {
    const modal = document.getElementById('ai-provider-modal');
    if (modal) modal.hidden = true;
    closeAiModelsPickerModal();
  }

  function openAiModelsPickerModal(providerName, modelsUrlLabel) {
    const modal = document.getElementById('ai-models-modal');
    if (!modal) return;
    document.getElementById('ai-models-modal-title').textContent =
      (providerName || 'Provider') + ': ' + aiFetchedModels.length + ' models';
    document.getElementById('ai-models-modal-sub').textContent = modelsUrlLabel || '';
    document.getElementById('ai-models-search').value = '';
    aiPickerSelectedIds = new Set(aiDraftModels.map((m) => m.id));
    renderAiModelsPickerList();
    modal.hidden = false;
    document.getElementById('ai-models-search').focus();
  }

  function closeAiModelsPickerModal() {
    const modal = document.getElementById('ai-models-modal');
    if (modal) modal.hidden = true;
  }

  function renderAiModelsPickerList() {
    const listEl = document.getElementById('ai-models-picker-list');
    const searchEl = document.getElementById('ai-models-search');
    const countEl = document.getElementById('ai-models-selected-count');
    if (!listEl) return;

    const q = searchEl ? searchEl.value.trim().toLowerCase() : '';
    const existingIds = new Set(aiDraftModels.map((m) => m.id));
    const filtered = aiFetchedModels.filter((m) => {
      if (!q) return true;
      return String(m.name || '').toLowerCase().includes(q) || String(m.id || '').toLowerCase().includes(q);
    });

    if (countEl) {
      countEl.textContent = aiPickerSelectedIds.size + ' selected' + (q ? ' · ' + filtered.length + ' shown' : '');
    }

    listEl.replaceChildren();
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'photo-hint';
      empty.style.padding = '16px 4px';
      empty.textContent = 'No models match your search.';
      listEl.appendChild(empty);
      return;
    }

    for (const m of filtered) {
      const label = document.createElement('label');
      label.className = 'ai-model-pick-row';

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = aiPickerSelectedIds.has(m.id);
      chk.addEventListener('change', () => {
        if (chk.checked) aiPickerSelectedIds.add(m.id);
        else aiPickerSelectedIds.delete(m.id);
        if (countEl) {
          countEl.textContent = aiPickerSelectedIds.size + ' selected' + (q ? ' · ' + filtered.length + ' shown' : '');
        }
      });

      const meta = document.createElement('div');
      meta.className = 'ai-model-pick-meta';
      const nameDiv = document.createElement('div');
      nameDiv.className = 'ai-model-pick-name';
      nameDiv.textContent = m.name || m.id;
      const idDiv = document.createElement('div');
      idDiv.className = 'ai-model-pick-id mono';
      const parts = [m.id];
      const ctxLbl = formatContextWindowLabel(m.contextWindow);
      if (ctxLbl) parts.push(ctxLbl);
      if (existingIds.has(m.id)) parts.push('added');
      idDiv.textContent = parts.join(' · ');

      meta.appendChild(nameDiv);
      meta.appendChild(idDiv);
      label.appendChild(chk);
      label.appendChild(meta);
      listEl.appendChild(label);
    }
  }

  async function fetchProviderModelsList() {
    const btn = document.getElementById('ai-prov-fetch-models-btn');
    const statusEl = document.getElementById('ai-prov-fetch-status');
    const baseInpEl = document.getElementById('ai-prov-base-url');
    const modelsInpEl = document.getElementById('ai-prov-models-url');
    const baseUrl = normalizeClientProviderUrl(baseInpEl ? baseInpEl.value : '');
    const modelsUrl = normalizeClientProviderUrl(modelsInpEl ? modelsInpEl.value : '');
    if (baseInpEl && baseUrl) baseInpEl.value = baseUrl;
    if (modelsInpEl && modelsUrl) modelsInpEl.value = modelsUrl;
    const apiKey = document.getElementById('ai-prov-api-key').value.trim();
    const protocol = document.getElementById('ai-prov-protocol').value;
    const provName = document.getElementById('ai-prov-name').value.trim() || 'Freellmapi';

    if (!baseUrl && !modelsUrl) {
      setBanner('ai-prov-banner', 'Enter a Base URL or Models URL first.', 'err');
      return;
    }
    const urlErr = modelsUrl
      ? validateClientProviderUrl(modelsUrl, 'Models URL')
      : validateClientProviderUrl(baseUrl, 'Base URL');
    if (urlErr) {
      setBanner('ai-prov-banner', urlErr, 'err');
      if (statusEl) {
        statusEl.textContent = urlErr;
        statusEl.className = 'ai-prov-test-status is-err';
      }
      return;
    }

    setBanner('ai-prov-banner', '', '');
    if (btn) btn.disabled = true;
    if (statusEl) {
      statusEl.textContent = 'Fetching models...';
      statusEl.className = 'ai-prov-test-status';
    }
    try {
      const res = await fetch('/api/admin/ai-provider/models', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          baseUrl,
          modelsUrl,
          apiKey,
          authHeader: aiDraftAuthHeader,
          protocol,
        }),
      });
      const parsed = await readApiJsonOrError(res, 'Failed to fetch models list.');
      if (isAdminSessionExpiredResponse(res, parsed)) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = parsed.data;
      if (!res.ok || !data || !data.ok) {
        const msg = parsed.error || 'Failed to fetch models list.';
        if (statusEl) {
          statusEl.textContent = msg;
          statusEl.className = 'ai-prov-test-status is-err';
        }
        setBanner('ai-prov-banner', msg, 'err');
        return;
      }
      aiFetchedModels = Array.isArray(data.models) ? data.models : [];
      if (statusEl) {
        statusEl.textContent = 'Found ' + aiFetchedModels.length + ' model(s).';
        statusEl.className = 'ai-prov-test-status is-ok';
      }
      openAiModelsPickerModal(provName, data.modelsUrl || modelsUrl);
    } catch {
      const msg = 'Network error reaching this server while fetching models.';
      if (statusEl) {
        statusEl.textContent = msg;
        statusEl.className = 'ai-prov-test-status is-err';
      }
      setBanner('ai-prov-banner', msg, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function runAiProviderConnectionTest(overrideModelId, triggerBtn) {
    const statusEl = document.getElementById('ai-prov-test-status');
    const modal = document.getElementById('ai-provider-modal');
    const fromModal = modal && !modal.hidden;
    const baseInpEl = document.getElementById('ai-prov-base-url');
    const baseUrl = fromModal
      ? normalizeClientProviderUrl(baseInpEl ? baseInpEl.value : '')
      : normalizeClientProviderUrl(aiProviderState.baseUrl);
    if (fromModal && baseInpEl && baseUrl) baseInpEl.value = baseUrl;
    const apiKey = fromModal ? document.getElementById('ai-prov-api-key').value.trim() : '';
    const protocol = fromModal ? document.getElementById('ai-prov-protocol').value : aiProviderState.protocol;
    const authHeader = fromModal ? aiDraftAuthHeader : aiProviderState.authHeader;
    const model = overrideModelId || (fromModal ? aiDraftActiveModel : aiProviderState.activeModel) || 'auto';

    if (fromModal) {
      const urlErr = validateClientProviderUrl(baseUrl, 'Base URL');
      if (urlErr) {
        setBanner('ai-prov-banner', urlErr, 'err');
        if (statusEl) {
          statusEl.textContent = urlErr;
          statusEl.className = 'ai-prov-test-status is-err';
        }
        showToast(urlErr, 'err');
        return;
      }
      setBanner('ai-prov-banner', '', '');
    }

    if (triggerBtn) triggerBtn.disabled = true;
    if (fromModal && statusEl) {
      statusEl.textContent = 'Testing ' + model + '...';
      statusEl.className = 'ai-prov-test-status';
    }
    try {
      const res = await fetch('/api/admin/ai-provider/test', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          baseUrl,
          apiKey,
          authHeader,
          protocol,
          model,
        }),
      });
      const parsed = await readApiJsonOrError(res, 'Connection test failed.');
      if (isAdminSessionExpiredResponse(res, parsed)) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = parsed.data;
      if (!res.ok || !data || !data.ok) {
        const msg = parsed.error || 'Connection test failed.';
        if (fromModal && statusEl) {
          statusEl.textContent = msg;
          statusEl.className = 'ai-prov-test-status is-err';
        }
        if (fromModal) setBanner('ai-prov-banner', msg, 'err');
        showToast(msg, 'err');
        return;
      }
      const okMsg = 'Connected (' + data.latencyMs + ' ms) · ' + (data.model || model) + ': ' + (data.reply || 'OK');
      if (fromModal && statusEl) {
        statusEl.textContent = okMsg;
        statusEl.className = 'ai-prov-test-status is-ok';
      }
      if (fromModal) setBanner('ai-prov-banner', '', '');
      showToast('AI provider connected (' + data.latencyMs + ' ms)!', 'ok');
    } catch {
      const msg = 'Network error reaching this server while testing provider.';
      if (fromModal && statusEl) {
        statusEl.textContent = msg;
        statusEl.className = 'ai-prov-test-status is-err';
      }
      if (fromModal) setBanner('ai-prov-banner', msg, 'err');
      showToast(msg, 'err');
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  async function saveAiProviderForm(e) {
    e.preventDefault();
    const saveBtn = document.getElementById('ai-prov-save-btn');
    const name = document.getElementById('ai-prov-name').value.trim() || 'Freellmapi';
    const baseInpEl = document.getElementById('ai-prov-base-url');
    const modelsInpEl = document.getElementById('ai-prov-models-url');
    const baseUrl = normalizeClientProviderUrl(baseInpEl ? baseInpEl.value : '');
    const modelsUrl = normalizeClientProviderUrl(modelsInpEl ? modelsInpEl.value : '');
    if (baseInpEl && baseUrl) baseInpEl.value = baseUrl;
    if (modelsInpEl && modelsUrl) modelsInpEl.value = modelsUrl;
    const apiKey = document.getElementById('ai-prov-api-key').value.trim();
    const protocol = document.getElementById('ai-prov-protocol').value;

    if (!baseUrl) {
      setBanner('ai-prov-banner', 'Enter your FreeLLMAPI Base URL.', 'err');
      return;
    }
    const urlErr = validateClientProviderUrl(baseUrl, 'Base URL') || validateClientProviderUrl(modelsUrl, 'Models URL');
    if (urlErr) {
      setBanner('ai-prov-banner', urlErr, 'err');
      return;
    }

    setBanner('ai-prov-banner', '', '');
    saveBtn.disabled = true;
    try {
      const res = await fetch('/api/admin/ai-provider', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name,
          baseUrl,
          modelsUrl,
          apiKey,
          authHeader: aiDraftAuthHeader,
          protocol,
          activeModel: aiDraftActiveModel || 'auto',
          models: aiDraftModels,
        }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const parsed = await readApiJsonOrError(res, 'Could not save AI provider settings.');
      const data = parsed.data;
      if (!res.ok || !data || !data.ok || !data.provider) {
        setBanner('ai-prov-banner', parsed.error || 'Could not save AI provider settings.', 'err');
        return;
      }
      aiProviderState = data.provider;
      renderAiProviderSummary();
      renderAllModelsStatusCatalog();
      closeAiProviderModal();
      showToast('AI provider saved! Store AI Assistant is now connected.', 'ok');
    } catch {
      setBanner('ai-prov-banner', 'Network error saving AI provider settings.', 'err');
    } finally {
      saveBtn.disabled = false;
    }
  }

  const aiOpenBtn = document.getElementById('ai-prov-open-btn');
  if (aiOpenBtn) aiOpenBtn.addEventListener('click', () => openAiProviderModal(''));
  const aiClaudeOpenBtn = document.getElementById('ai-prov-claude-open-btn');
  if (aiClaudeOpenBtn) aiClaudeOpenBtn.addEventListener('click', () => openAiProviderModal('claude-code'));
  const aiQuickTestBtn = document.getElementById('ai-prov-quick-test-btn');
  if (aiQuickTestBtn) aiQuickTestBtn.addEventListener('click', () => void runAiProviderConnectionTest('', aiQuickTestBtn));
  const aiUseBuiltinBtn = document.getElementById('ai-prov-use-builtin-btn');
  if (aiUseBuiltinBtn) {
    aiUseBuiltinBtn.addEventListener('click', async () => {
      aiUseBuiltinBtn.disabled = true;
      try {
        const res = await fetch('/api/admin/ai-provider/use-builtin', {
          method: 'POST',
          credentials: 'same-origin',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ protocol: 'anthropic', activeModel: 'claude-sonnet-4-5' }),
        });
        if (res.status === 401) {
          forceLockout('Your admin session expired.');
          return;
        }
        const parsed = await readApiJsonOrError(res, 'Could not switch to http://localhost:3001.');
        if (!res.ok || !parsed.data || !parsed.data.ok || !parsed.data.provider) {
          showToast(parsed.error || 'Could not switch to http://localhost:3001.', 'err');
          return;
        }
        aiProviderState = parsed.data.provider;
        if (parsed.data.gateway || Array.isArray(parsed.data.upstreams) || Array.isArray(parsed.data.allModels)) {
          applyGatewayResponseState(parsed.data);
          renderGatewayUpstreams();
        }
        renderAiProviderSummary();
        renderAllModelsStatusCatalog();
        showToast('Switched to built-in http://localhost:3001 with all Claude Code models!', 'ok');
      } catch {
        showToast('Network error switching to http://localhost:3001.', 'err');
      } finally {
        aiUseBuiltinBtn.disabled = false;
      }
    });
  }
  const aiCloseBtn = document.getElementById('ai-prov-close-btn');
  if (aiCloseBtn) aiCloseBtn.addEventListener('click', closeAiProviderModal);
  const aiCancelBtn = document.getElementById('ai-prov-cancel-btn');
  if (aiCancelBtn) aiCancelBtn.addEventListener('click', closeAiProviderModal);
  const aiPresetClaudeBtn = document.getElementById('ai-prov-preset-claude-code');
  if (aiPresetClaudeBtn) {
    aiPresetClaudeBtn.addEventListener('click', () => {
      applyClaudeCodeProviderPreset();
      showToast('Filled Claude Code FreeLLMAPI (/v1/messages) with all Claude models.', 'ok');
    });
  }
  const aiRenderPresetBtn = document.getElementById('ai-prov-render-preset-btn');
  if (aiRenderPresetBtn) {
    aiRenderPresetBtn.addEventListener('click', () => {
      const nameInp = document.getElementById('ai-prov-name');
      const baseInp = document.getElementById('ai-prov-base-url');
      const modelsInp = document.getElementById('ai-prov-models-url');
      const protoEl = document.getElementById('ai-prov-protocol');
      if (nameInp) nameInp.value = 'FreeLLMAPI (Built-in)';
      if (baseInp) baseInp.value = DEFAULT_LOCAL_FREELLMAPI_URL;
      if (modelsInp) modelsInp.value = DEFAULT_LOCAL_FREELLMAPI_URL + '/v1/models';
      if (protoEl) protoEl.value = 'openai';
      aiDraftAuthHeader = 'bearer';
      syncAiAuthToggleUi();
      syncAiProtocolHint();
      setBanner('ai-prov-banner', '', '');
      showToast('Filled built-in http://localhost:3001 URL.', 'ok');
    });
  }
  const aiPresetCustomBtn = document.getElementById('ai-prov-preset-custom');
  if (aiPresetCustomBtn) {
    aiPresetCustomBtn.addEventListener('click', () => {
      const nameInp = document.getElementById('ai-prov-name');
      const baseInp = document.getElementById('ai-prov-base-url');
      const modelsInp = document.getElementById('ai-prov-models-url');
      if (nameInp) nameInp.value = 'External FreeLLMAPI';
      if (baseInp) {
        baseInp.value = '';
        baseInp.placeholder = 'https://your-freellmapi.example.com';
        baseInp.focus();
      }
      if (modelsInp) modelsInp.value = '';
      syncClaudeCodeModalPreview();
    });
  }
  const aiForm = document.getElementById('ai-prov-form');
  if (aiForm) aiForm.addEventListener('submit', saveAiProviderForm);
  const aiProtoEl = document.getElementById('ai-prov-protocol');
  if (aiProtoEl) aiProtoEl.addEventListener('change', syncAiProtocolHint);
  const aiBaseUrlInp = document.getElementById('ai-prov-base-url');
  if (aiBaseUrlInp) {
    aiBaseUrlInp.addEventListener('input', () => {
      const v = normalizeClientProviderUrl(aiBaseUrlInp.value);
      const modelsInp = document.getElementById('ai-prov-models-url');
      if (modelsInp && isBuiltInLocalClientUrl(v)) {
        modelsInp.value = DEFAULT_LOCAL_FREELLMAPI_URL + '/v1/models';
      }
      syncClaudeCodeModalPreview();
    });
    aiBaseUrlInp.addEventListener('blur', () => {
      const normalized = normalizeClientProviderUrl(aiBaseUrlInp.value);
      if (normalized && normalized !== aiBaseUrlInp.value.trim()) {
        aiBaseUrlInp.value = normalized;
      }
      const modelsInp = document.getElementById('ai-prov-models-url');
      if (modelsInp && isBuiltInLocalClientUrl(normalized)) {
        aiBaseUrlInp.value = DEFAULT_LOCAL_FREELLMAPI_URL;
        modelsInp.value = DEFAULT_LOCAL_FREELLMAPI_URL + '/v1/models';
      }
      syncClaudeCodeModalPreview();
    });
  }
  const aiKeyModalInp = document.getElementById('ai-prov-api-key');
  if (aiKeyModalInp) aiKeyModalInp.addEventListener('input', syncClaudeCodeModalPreview);
  const aiBearerBtn = document.getElementById('ai-auth-bearer-btn');
  if (aiBearerBtn) aiBearerBtn.addEventListener('click', () => { aiDraftAuthHeader = 'bearer'; syncAiAuthToggleUi(); syncClaudeCodeModalPreview(); });
  const aiXkeyBtn = document.getElementById('ai-auth-xkey-btn');
  if (aiXkeyBtn) aiXkeyBtn.addEventListener('click', () => { aiDraftAuthHeader = 'x-api-key'; syncAiAuthToggleUi(); syncClaudeCodeModalPreview(); });
  const aiCopyClaudeModalBtn = document.getElementById('ai-prov-copy-claude-env-btn');
  if (aiCopyClaudeModalBtn) {
    aiCopyClaudeModalBtn.addEventListener('click', async () => {
      const pre = document.getElementById('ai-prov-claude-env');
      const txt = pre ? pre.textContent.trim() : '';
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Copied Claude Code env variables!', 'ok');
      } catch {
        showToast('Copy the snippet manually.', 'err');
      }
    });
  }
  const aiTestBtn = document.getElementById('ai-prov-test-btn');
  if (aiTestBtn) aiTestBtn.addEventListener('click', () => void runAiProviderConnectionTest('', aiTestBtn));
  const aiFetchModelsBtn = document.getElementById('ai-prov-fetch-models-btn');
  if (aiFetchModelsBtn) aiFetchModelsBtn.addEventListener('click', () => void fetchProviderModelsList());

  const aiAddModelBtn = document.getElementById('ai-prov-add-model-btn');
  if (aiAddModelBtn) {
    aiAddModelBtn.addEventListener('click', () => {
      const inp = document.getElementById('ai-prov-manual-model');
      const id = inp ? inp.value.trim() : '';
      if (!id) return;
      if (!aiDraftModels.some((m) => m.id === id)) {
        aiDraftModels.unshift({ id, name: id, ownedBy: '', contextWindow: 0 });
      }
      aiDraftActiveModel = id;
      if (inp) inp.value = '';
      renderAiDraftModelsList();
    });
  }

  const aiDelBtn = document.getElementById('ai-prov-delete-btn');
  if (aiDelBtn) {
    aiDelBtn.addEventListener('click', async () => {
      aiDelBtn.disabled = true;
      try {
        const res = await fetch('/api/admin/ai-provider', {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: authHeaders(),
        });
        if (res.status === 401) {
          forceLockout('Your admin session expired.');
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok && data.provider) {
          aiProviderState = data.provider;
          renderAiProviderSummary();
          closeAiProviderModal();
          showToast('Saved AI provider removed.', 'ok');
        }
      } finally {
        aiDelBtn.disabled = false;
      }
    });
  }

  const aiModelsCloseBtn = document.getElementById('ai-models-close-btn');
  if (aiModelsCloseBtn) aiModelsCloseBtn.addEventListener('click', closeAiModelsPickerModal);
  const aiModelsCancelBtn = document.getElementById('ai-models-cancel-btn');
  if (aiModelsCancelBtn) aiModelsCancelBtn.addEventListener('click', closeAiModelsPickerModal);
  const aiModelsSearch = document.getElementById('ai-models-search');
  if (aiModelsSearch) aiModelsSearch.addEventListener('input', renderAiModelsPickerList);
  const aiModelsSelectAll = document.getElementById('ai-models-select-all');
  if (aiModelsSelectAll) {
    aiModelsSelectAll.addEventListener('click', () => {
      const q = (document.getElementById('ai-models-search').value || '').trim().toLowerCase();
      for (const m of aiFetchedModels) {
        if (!q || String(m.name || '').toLowerCase().includes(q) || String(m.id || '').toLowerCase().includes(q)) {
          aiPickerSelectedIds.add(m.id);
        }
      }
      renderAiModelsPickerList();
    });
  }
  const aiModelsSelectNone = document.getElementById('ai-models-select-none');
  if (aiModelsSelectNone) {
    aiModelsSelectNone.addEventListener('click', () => {
      aiPickerSelectedIds.clear();
      renderAiModelsPickerList();
    });
  }
  const aiModelsApplyBtn = document.getElementById('ai-models-apply-btn');
  if (aiModelsApplyBtn) {
    aiModelsApplyBtn.addEventListener('click', () => {
      const fetchedById = new Map(aiFetchedModels.map((m) => [m.id, m]));
      const prevById = new Map(aiDraftModels.map((m) => [m.id, m]));
      const next = [];
      for (const id of aiPickerSelectedIds) {
        const chosen = fetchedById.get(id) || prevById.get(id);
        if (chosen) next.push(chosen);
      }
      aiDraftModels = next;
      if (!aiDraftModels.some((m) => m.id === aiDraftActiveModel)) {
        aiDraftActiveModel = aiDraftModels[0] ? aiDraftModels[0].id : 'auto';
      }
      renderAiDraftModelsList();
      closeAiModelsPickerModal();
      showToast('Updated model list (' + aiDraftModels.length + ' selected). Click Save to apply.', 'ok');
    });
  }

  async function saveAiSystemInstructions(nextText) {
    const saveBtn = document.getElementById('ai-sys-save-btn');
    const inp = document.getElementById('ai-sys-instructions');
    const val = typeof nextText === 'string' ? nextText : (inp ? inp.value : '');
    setBanner('ai-sys-banner', '', '');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await fetch('/api/admin/ai-provider/instructions', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ systemInstructions: val }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const parsed = await readApiJsonOrError(res, 'Could not save system instructions.');
      const data = parsed.data;
      if (!res.ok || !data || !data.ok || !data.provider) {
        setBanner('ai-sys-banner', parsed.error || 'Could not save system instructions.', 'err');
        return;
      }
      aiProviderState = data.provider;
      if (inp) inp.value = aiProviderState.systemInstructions || '';
      syncAiSystemInstructionsUi();
      showToast(aiProviderState.systemInstructions ? 'System instructions saved!' : 'Reset to default Store instructions.', 'ok');
    } catch {
      setBanner('ai-sys-banner', 'Network error saving system instructions.', 'err');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  const aiSysInput = document.getElementById('ai-sys-instructions');
  if (aiSysInput) {
    aiSysInput.addEventListener('input', () => {
      const countEl = document.getElementById('ai-sys-count');
      if (countEl) countEl.textContent = formatSysInstructionsCount(aiSysInput.value.length);
    });
  }
  const aiSysSaveBtn = document.getElementById('ai-sys-save-btn');
  if (aiSysSaveBtn) {
    aiSysSaveBtn.addEventListener('click', () => void saveAiSystemInstructions());
  }
  const aiSysTemplateBtn = document.getElementById('ai-sys-template-btn');
  if (aiSysTemplateBtn) {
    aiSysTemplateBtn.addEventListener('click', () => {
      if (aiSysInput) {
        aiSysInput.value = SAMPLE_SYSTEM_INSTRUCTIONS;
        const countEl = document.getElementById('ai-sys-count');
        if (countEl) countEl.textContent = formatSysInstructionsCount(aiSysInput.value.length);
      }
    });
  }
  const aiSysClearBtn = document.getElementById('ai-sys-clear-btn');
  if (aiSysClearBtn) {
    aiSysClearBtn.addEventListener('click', () => {
      if (aiSysInput) aiSysInput.value = '';
      void saveAiSystemInstructions('');
    });
  }

  // Built-in FreeLLMAPI (http://localhost:3001) Upstream Pool & Per-Key Models Explorer
  function syncGatewayTypeFields() {
    const typeEl = document.getElementById('ai-gw-type');
    const modelEl = document.getElementById('ai-gw-model');
    const customWrap = document.getElementById('ai-gw-custom-url-wrap');
    const customLabel = document.getElementById('ai-gw-custom-url-label');
    const customInp = document.getElementById('ai-gw-custom-url');
    const authWrap = document.getElementById('ai-gw-auth-wrap');
    if (!typeEl) return;
    const t = typeEl.value || 'claude-code-freellmapi';
    if (modelEl) {
      modelEl.value = GW_DEFAULT_MODELS[t] || 'auto';
      modelEl.placeholder = GW_DEFAULT_MODELS[t] || 'auto';
    }
    if (customWrap) {
      const needsUrl = t === 'custom-openai' || t === 'freellmapi' || t === 'claude-code-freellmapi';
      customWrap.hidden = !needsUrl;
      if (authWrap) {
        authWrap.hidden = t !== 'claude-code-freellmapi';
      }
      if (customLabel) {
        customLabel.textContent = t === 'claude-code-freellmapi'
          ? 'Claude Code FreeLLMAPI Base URL (HTTPS)'
          : t === 'freellmapi'
            ? 'External FreeLLMAPI Gateway Base URL (HTTPS)'
            : 'Custom OpenAI Endpoint URL (HTTPS)';
      }
      if (customInp) {
        customInp.placeholder = (t === 'freellmapi' || t === 'claude-code-freellmapi')
          ? 'https://your-freellmapi.example.com'
          : 'https://api.example.com/v1/chat/completions';
      }
    }
  }

  function renderGatewayUniversalKeyStatus() {
    const keyStatusEl = document.getElementById('ai-gw-key-status');
    const gw = aiGatewayState.gateway || {};
    if (!keyStatusEl) return;
    if (gw.hasGatewayKey) {
      const srcLabel = gw.gatewayKeySource === 'env' ? 'Render Env' : 'Saved on server';
      keyStatusEl.textContent = srcLabel + ' · ' + (gw.gatewayKeyPreview || '••••');
    } else {
      keyStatusEl.textContent = 'Open local gateway (or paste/generate a freellmapi-... key)';
    }
  }

  async function saveGatewayUniversalKey(action) {
    const keyInp = document.getElementById('ai-gw-universal-key');
    const saveBtn = document.getElementById('ai-gw-key-save-btn');
    const genBtn = document.getElementById('ai-gw-key-gen-btn');
    const genWrap = document.getElementById('ai-gw-generated-wrap');
    const genCode = document.getElementById('ai-gw-generated-key');

    const payload = action === 'regenerate'
      ? { action: 'regenerate' }
      : { apiKey: keyInp ? keyInp.value.trim() : '' };

    if (action !== 'regenerate' && !payload.apiKey) {
      setBanner('ai-gw-banner', 'Enter a FreeLLMAPI API key (e.g. freellmapi-...) or click Generate.', 'err');
      return;
    }

    setBanner('ai-gw-banner', '', '');
    if (saveBtn) saveBtn.disabled = true;
    if (genBtn) genBtn.disabled = true;
    try {
      const res = await fetch('/api/admin/freellmapi/gateway-key', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const parsed = await readApiJsonOrError(res, 'Could not update FreeLLMAPI gateway key.');
      const data = parsed.data;
      if (!res.ok || !data || !data.ok) {
        setBanner('ai-gw-banner', parsed.error || 'Could not update FreeLLMAPI gateway key.', 'err');
        return;
      }
      if (keyInp) keyInp.value = '';
      if (data.gateway) {
        aiGatewayState.gateway = data.gateway;
        aiProviderState.builtInGateway = data.gateway;
      }
      if (data.provider) {
        aiProviderState = data.provider;
      }
      if (genWrap && genCode) {
        if (data.generatedKey) {
          genCode.textContent = data.generatedKey;
          genWrap.hidden = false;
        } else {
          genWrap.hidden = true;
          genCode.textContent = '';
        }
      }
      renderGatewayUniversalKeyStatus();
      renderAiProviderSummary();
      showToast(data.generatedKey ? 'New FreeLLMAPI gateway key generated!' : 'FreeLLMAPI gateway key saved!', 'ok');
    } catch {
      setBanner('ai-gw-banner', 'Network error saving FreeLLMAPI gateway key.', 'err');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
      if (genBtn) genBtn.disabled = false;
    }
  }

  function applyGatewayResponseState(data) {
    if (!data || typeof data !== 'object') return;
    aiGatewayState = {
      gateway: data.gateway || aiGatewayState.gateway,
      upstreams: Array.isArray(data.upstreams) ? data.upstreams : aiGatewayState.upstreams,
      allModels: Array.isArray(data.allModels) ? data.allModels : aiGatewayState.allModels,
    };
    if (aiGatewayState.gateway) {
      aiProviderState.builtInGateway = aiGatewayState.gateway;
    }
  }

  function formatPingClass(latencyMs) {
    const ms = Number(latencyMs) || 0;
    if (ms <= 0) return '';
    if (ms < 650) return ' is-ping-fast';
    if (ms < 1800) return ' is-ping-mid';
    return ' is-ping-slow';
  }

  function createModelStatusTag(online, reasonText, latencyMs, verified) {
    const tag = document.createElement('span');
    const ms = Math.round(Number(latencyMs) || 0);
    if (!online) {
      tag.className = 'ai-model-status-tag is-offline';
      tag.textContent = 'Offline';
    } else if (verified && ms > 0) {
      tag.className = 'ai-model-status-tag is-online tabular mono' + formatPingClass(ms);
      tag.textContent = 'Online · ' + ms + ' ms';
    } else {
      tag.className = 'ai-model-status-tag is-unverified';
      tag.textContent = 'Online · Unchecked';
    }
    if (reasonText) {
      tag.title = reasonText;
    }
    return tag;
  }

  function renderAllModelsStatusCatalog() {
    const listEl = document.getElementById('ai-gw-all-models-list');
    const countsEl = document.getElementById('ai-gw-all-models-counts');
    if (!listEl) return;

    const allRows = Array.isArray(aiGatewayState.allModels) ? aiGatewayState.allModels : [];
    const activeStoreModel = String((aiProviderState && aiProviderState.activeModel) || '').trim();
    const normalizedRows = allRows.map((row) => ({
      ...row,
      latencyMs: Number(row.latencyMs || row.pingMs) || 0,
      verified: Boolean(row.verified),
      isStoreActive: activeStoreModel ? row.id === activeStoreModel : Boolean(row.isStoreActive),
    }));

    // Keep auto first, then verified Online sorted fastest real ping ms first, then unverified, then Offline
    normalizedRows.sort((a, b) => {
      if (a.id === 'auto' && b.id !== 'auto') return -1;
      if (b.id === 'auto' && a.id !== 'auto') return 1;
      const rank = (r) => {
        if (r.online && r.verified && r.latencyMs > 0) return 0;
        if (r.online) return 1;
        return 2;
      };
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      if (ra === 0 && a.latencyMs !== b.latencyMs) return a.latencyMs - b.latencyMs;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

    const onlineCount = normalizedRows.filter((r) => Boolean(r.online)).length;
    const offlineCount = Math.max(0, normalizedRows.length - onlineCount);
    const verifiedOnline = normalizedRows.filter((r) => Boolean(r.online && r.verified && r.latencyMs > 0));
    const fastestMs = verifiedOnline.length > 0
      ? Math.min(...verifiedOnline.map((r) => r.latencyMs))
      : 0;
    if (countsEl) {
      countsEl.textContent =
        normalizedRows.length + ' Total · ' +
        onlineCount + ' Online · ' +
        offlineCount + ' Offline · Fastest: ' +
        (fastestMs > 0 ? Math.round(fastestMs) + ' ms' : '— ms');
    }

    const q = String(aiAllModelsSearch || '').trim().toLowerCase();
    const filtered = normalizedRows.filter((r) => {
      if (aiAllModelsStatusFilter === 'online' && !r.online) return false;
      if (aiAllModelsStatusFilter === 'offline' && r.online) return false;
      if (!q) return true;
      return (
        String(r.id || '').toLowerCase().includes(q) ||
        String(r.name || '').toLowerCase().includes(q) ||
        String(r.upstreamLabel || '').toLowerCase().includes(q) ||
        String(r.statusReason || '').toLowerCase().includes(q)
      );
    });

    listEl.replaceChildren();
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'photo-hint';
      empty.style.padding = '10px 2px';
      empty.textContent = normalizedRows.length === 0
        ? 'No models loaded yet. Add an API key below or click Ping All Models (ms).'
        : 'No models match this status filter or search query.';
      listEl.appendChild(empty);
      return;
    }

    for (const m of filtered) {
      const item = document.createElement('div');
      item.className = 'ai-gw-model-item' + (m.isStoreActive ? ' is-active' : '');

      const meta = document.createElement('div');
      meta.className = 'ai-gw-model-meta';

      const nameRow = document.createElement('div');
      nameRow.className = 'ai-gw-model-name-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'ai-gw-model-name';
      nameEl.textContent = m.name && m.name !== m.id ? m.name : m.id;

      nameRow.appendChild(createModelStatusTag(Boolean(m.online), m.statusReason || '', m.latencyMs, m.verified));
      nameRow.appendChild(nameEl);

      const idEl = document.createElement('div');
      idEl.className = 'ai-gw-model-id mono tabular';
      const parts = [m.id];
      if (m.upstreamLabel) parts.push(m.upstreamLabel);
      const ctxLbl = formatContextWindowLabel(m.contextWindow);
      if (ctxLbl) parts.push(ctxLbl);
      if (m.statusReason) parts.push(m.statusReason);
      if (m.isStoreActive) parts.push('Store Active');
      idEl.textContent = parts.join(' · ');

      meta.appendChild(nameRow);
      meta.appendChild(idEl);

      const actions = document.createElement('div');
      actions.className = 'ai-gw-model-actions';

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'btn btn-ghost';
      testBtn.style.minHeight = '30px';
      testBtn.style.padding = '4px 9px';
      testBtn.style.fontSize = '12px';
      testBtn.textContent = 'Ping';
      testBtn.addEventListener('click', () => void testGatewayUpstream(m.upstreamId || 'builtin-router', testBtn, m.id));
      actions.appendChild(testBtn);

      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = m.isStoreActive ? 'btn btn-primary' : 'btn btn-secondary';
      useBtn.style.minHeight = '30px';
      useBtn.style.padding = '4px 10px';
      useBtn.style.fontSize = '12px';
      useBtn.textContent = m.isStoreActive ? 'Active' : 'Use';
      useBtn.disabled = m.isStoreActive;
      useBtn.addEventListener('click', () => {
        void activateModelFromUpstream(
          { id: m.upstreamId || 'builtin-router', source: m.source || 'builtin' },
          m.id,
          useBtn
        );
      });
      actions.appendChild(useBtn);

      item.appendChild(meta);
      item.appendChild(actions);
      listEl.appendChild(item);
    }
  }

  async function activateModelFromUpstream(upstream, modelId, btn) {
    if (!modelId) return;
    if (btn) btn.disabled = true;
    setBanner('ai-gw-banner', '', '');
    try {
      const res = await fetch('/api/admin/ai-provider/active-model', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ modelId }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const parsed = await readApiJsonOrError(res, 'Could not activate model.');
      const data = parsed.data;
      if (!res.ok || !data || !data.ok) {
        setBanner('ai-gw-banner', parsed.error || 'Could not activate model.', 'err');
        return;
      }
      if (data.provider) {
        aiProviderState = data.provider;
      }
      applyGatewayResponseState(data);
      if (upstream && upstream.source !== 'env' && upstream.source !== 'builtin' && upstream.id && upstream.id !== 'builtin-router') {
        const patchRes = await fetch('/api/admin/freellmapi/upstreams/' + encodeURIComponent(upstream.id), {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ defaultModel: modelId }),
        });
        const patchData = await patchRes.json().catch(() => null);
        if (patchRes.ok && patchData && patchData.ok) {
          applyGatewayResponseState(patchData);
        }
      }
      renderGatewayUpstreams();
      renderAllModelsStatusCatalog();
      renderAiProviderSummary();
      showToast('Active Store AI model set to ' + modelId, 'ok');
    } catch {
      setBanner('ai-gw-banner', 'Network error setting active model.', 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderGatewayModelsList(u, listEl, countEl) {
    const models = Array.isArray(u.models) ? u.models : [];
    const q = String(aiModelFilterByKeyId.get(u.id) || '').trim().toLowerCase();
    const filtered = q
      ? models.filter((m) => String(m.id || '').toLowerCase().includes(q) || String(m.name || '').toLowerCase().includes(q))
      : models;

    if (countEl) {
      const onlineCount = models.filter((m) => m.online !== false).length;
      countEl.textContent = q
        ? 'Showing ' + filtered.length + ' of ' + models.length + ' models (' + onlineCount + ' Online)'
        : models.length + ' model(s) · ' + onlineCount + ' Online';
    }

    listEl.replaceChildren();
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'photo-hint';
      empty.style.padding = '8px 2px';
      empty.textContent = models.length === 0
        ? 'No models discovered yet. Click "Refresh Models" to query this API key.'
        : 'No models match your search.';
      listEl.appendChild(empty);
      return;
    }

    const activeStoreModel = String(aiProviderState && aiProviderState.activeModel || '').trim();
    for (const m of filtered) {
      const isStoreActive = m.id === activeStoreModel;
      const isKeyDefault = m.id === u.defaultModel;
      const isOnline = m.online !== undefined ? Boolean(m.online) : Boolean(u.online !== false);
      const item = document.createElement('div');
      item.className = 'ai-gw-model-item' + (isStoreActive ? ' is-active' : '');

      const meta = document.createElement('div');
      meta.className = 'ai-gw-model-meta';

      const nameRow = document.createElement('div');
      nameRow.className = 'ai-gw-model-name-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'ai-gw-model-name';
      nameEl.textContent = m.name && m.name !== m.id ? m.name : m.id;

      nameRow.appendChild(createModelStatusTag(isOnline, m.statusReason || '', m.latencyMs || m.pingMs || 0, Boolean(m.verified)));
      nameRow.appendChild(nameEl);

      const idEl = document.createElement('div');
      idEl.className = 'ai-gw-model-id mono tabular';
      const idParts = [m.id];
      const ctxLbl = formatContextWindowLabel(m.contextWindow);
      if (ctxLbl) idParts.push(ctxLbl);
      if (m.statusReason) idParts.push(m.statusReason);
      if (isKeyDefault) idParts.push('Key Default');
      if (isStoreActive) idParts.push('Store Active');
      idEl.textContent = idParts.join(' · ');

      meta.appendChild(nameRow);
      meta.appendChild(idEl);

      const actions = document.createElement('div');
      actions.className = 'ai-gw-model-actions';

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'btn btn-ghost';
      testBtn.style.minHeight = '30px';
      testBtn.style.padding = '4px 9px';
      testBtn.style.fontSize = '12px';
      testBtn.textContent = 'Ping';
      testBtn.addEventListener('click', () => void testGatewayUpstream(u.id, testBtn, m.id));
      actions.appendChild(testBtn);

      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = isStoreActive ? 'btn btn-primary' : 'btn btn-secondary';
      useBtn.style.minHeight = '30px';
      useBtn.style.padding = '4px 10px';
      useBtn.style.fontSize = '12px';
      useBtn.textContent = isStoreActive ? 'Active' : 'Use Model';
      useBtn.disabled = isStoreActive;
      useBtn.addEventListener('click', () => void activateModelFromUpstream(u, m.id, useBtn));
      actions.appendChild(useBtn);

      item.appendChild(meta);
      item.appendChild(actions);
      listEl.appendChild(item);
    }
  }

  function renderGatewayUpstreams() {
    const badgeEl = document.getElementById('ai-gw-status-badge');
    const listEl = document.getElementById('ai-gw-upstreams-list');
    const gw = aiGatewayState.gateway || {};
    const list = Array.isArray(aiGatewayState.upstreams) ? aiGatewayState.upstreams : [];

    renderGatewayUniversalKeyStatus();

    if (badgeEl) {
      if (!gw.running) {
        badgeEl.textContent = gw.bindError ? 'Port Error (' + gw.bindError + ')' : 'Offline';
        badgeEl.className = 'db-state is-warn';
      } else if ((Number(gw.activeUpstreams) || 0) === 0) {
        badgeEl.textContent = 'Running · Add Key Below';
        badgeEl.className = 'db-state is-warn';
      } else {
        const onlineKeys = Number(gw.onlineUpstreams) || 0;
        badgeEl.textContent = 'Running · ' + onlineKeys + '/' + gw.activeUpstreams + ' Online';
        badgeEl.className = onlineKeys > 0 ? 'db-state is-ok' : 'db-state is-warn';
      }
    }

    if (!listEl) return;
    listEl.replaceChildren();

    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'photo-hint';
      empty.textContent = 'No API keys added yet. Add Google Gemini, Groq, OpenRouter, FreeLLMAPI, or another key below (or set GEMINI_API_KEY / GROQ_API_KEY in Render Environment Variables) to list all available models.';
      listEl.appendChild(empty);
      return;
    }

    if (!aiAutoOpenedFirstKey && list.length > 0 && aiExpandedModelKeyIds.size === 0) {
      aiExpandedModelKeyIds.add(list[0].id);
      aiAutoOpenedFirstKey = true;
    }

    for (const u of list) {
      const modelCount = Number(u.modelCount) || (Array.isArray(u.models) ? u.models.length : 0);
      const isExpanded = aiExpandedModelKeyIds.has(u.id);
      const isOnline = u.online !== undefined ? Boolean(u.online) : (u.enabled !== false && !u.coolingDown);

      const row = document.createElement('div');
      row.className = 'ai-gw-row' + (u.enabled === false ? ' is-disabled' : '');

      const mainRow = document.createElement('div');
      mainRow.className = 'ai-gw-row-main';

      const info = document.createElement('div');
      info.className = 'ai-gw-row-info';

      const nameRow = document.createElement('div');
      nameRow.className = 'ai-gw-model-name-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'ai-gw-row-name';
      nameEl.textContent = (u.label || u.type) + ' · ' + (u.defaultModel || 'auto');

      nameRow.appendChild(createModelStatusTag(isOnline, u.statusReason || '', u.latencyMs || u.pingMs || 0, Boolean(u.verified)));
      nameRow.appendChild(nameEl);

      const metaParts = [];
      if (u.keyPreview) metaParts.push('Key ' + u.keyPreview);
      metaParts.push(u.source === 'env' ? 'Render Env (' + (u.envVar || 'ENV') + ')' : 'Saved in Admin');
      if (u.type === 'claude-code-freellmapi') {
        metaParts.push(u.authHeader === 'x-api-key' ? 'x-api-key' : 'Bearer');
      }
      metaParts.push(modelCount + ' models');
      if (u.baseUrl) metaParts.push(u.baseUrl);
      if (u.statusReason) metaParts.push(u.statusReason);
      else if (u.coolingDown) metaParts.push('Cooldown ' + u.cooldownRemainingSec + 's');
      else metaParts.push(u.enabled === false ? 'Paused' : 'Online');

      const metaEl = document.createElement('div');
      metaEl.className = 'ai-gw-row-meta mono tabular';
      metaEl.textContent = metaParts.join(' · ');

      info.appendChild(nameRow);
      info.appendChild(metaEl);

      const actions = document.createElement('div');
      actions.className = 'ai-gw-row-actions';

      const modelsToggleBtn = document.createElement('button');
      modelsToggleBtn.type = 'button';
      modelsToggleBtn.className = isExpanded ? 'btn btn-primary' : 'btn btn-secondary';
      modelsToggleBtn.style.minHeight = '32px';
      modelsToggleBtn.style.padding = '4px 10px';
      modelsToggleBtn.style.fontSize = '12px';
      modelsToggleBtn.textContent = (isExpanded ? 'Hide Models (' : 'Models (') + modelCount + ')';
      modelsToggleBtn.addEventListener('click', () => {
        if (aiExpandedModelKeyIds.has(u.id)) aiExpandedModelKeyIds.delete(u.id);
        else aiExpandedModelKeyIds.add(u.id);
        renderGatewayUpstreams();
      });
      actions.appendChild(modelsToggleBtn);

      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'btn btn-secondary';
      refreshBtn.style.minHeight = '32px';
      refreshBtn.style.padding = '4px 10px';
      refreshBtn.style.fontSize = '12px';
      refreshBtn.textContent = 'Refresh Models';
      refreshBtn.addEventListener('click', () => void refreshModelsForKey(u.id, refreshBtn));
      actions.appendChild(refreshBtn);

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'btn btn-secondary';
      testBtn.style.minHeight = '32px';
      testBtn.style.padding = '4px 10px';
      testBtn.style.fontSize = '12px';
      testBtn.textContent = 'Test';
      testBtn.addEventListener('click', () => void testGatewayUpstream(u.id, testBtn));
      actions.appendChild(testBtn);

      if (u.source !== 'env') {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'btn btn-ghost';
        toggleBtn.style.minHeight = '32px';
        toggleBtn.style.padding = '4px 10px';
        toggleBtn.style.fontSize = '12px';
        toggleBtn.textContent = u.enabled === false ? 'Enable' : 'Pause';
        toggleBtn.addEventListener('click', () => void toggleGatewayUpstream(u.id, u.enabled === false, toggleBtn));
        actions.appendChild(toggleBtn);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-danger';
        delBtn.style.minHeight = '32px';
        delBtn.style.padding = '4px 10px';
        delBtn.style.fontSize = '12px';
        delBtn.textContent = 'Remove';
        delBtn.addEventListener('click', () => void deleteGatewayUpstream(u.id, delBtn));
        actions.appendChild(delBtn);
      }

      mainRow.appendChild(info);
      mainRow.appendChild(actions);
      row.appendChild(mainRow);

      if (isExpanded) {
        const drawer = document.createElement('div');
        drawer.className = 'ai-gw-models-drawer';

        const bar = document.createElement('div');
        bar.className = 'ai-gw-models-bar';

        const searchInp = document.createElement('input');
        searchInp.type = 'search';
        searchInp.className = 'input ai-gw-models-search';
        searchInp.placeholder = 'Search models for ' + (u.label || u.type) + '...';
        searchInp.value = aiModelFilterByKeyId.get(u.id) || '';

        const countSpan = document.createElement('span');
        countSpan.className = 'photo-hint mono tabular';

        bar.appendChild(searchInp);
        bar.appendChild(countSpan);
        drawer.appendChild(bar);

        if (u.modelsError) {
          const warnEl = document.createElement('div');
          warnEl.className = 'photo-hint';
          warnEl.style.marginBottom = '6px';
          warnEl.style.color = '#fca5a5';
          warnEl.textContent = 'Live lookup note: ' + u.modelsError + ' (showing available defaults).';
          drawer.appendChild(warnEl);
        }

        const modelsListEl = document.createElement('div');
        modelsListEl.className = 'ai-gw-models-list';
        renderGatewayModelsList(u, modelsListEl, countSpan);

        searchInp.addEventListener('input', () => {
          aiModelFilterByKeyId.set(u.id, searchInp.value);
          renderGatewayModelsList(u, modelsListEl, countSpan);
        });

        drawer.appendChild(modelsListEl);
        row.appendChild(drawer);
      }

      listEl.appendChild(row);
    }
  }

  async function refreshModelsForKey(id, btn) {
    if (btn) btn.disabled = true;
    setBanner('ai-gw-banner', '', '');
    try {
      const res = await fetch('/api/admin/freellmapi/upstreams/' + encodeURIComponent(id) + '/models', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      const parsed = await readApiJsonOrError(res, 'Could not fetch models for this key.');
      if (isAdminSessionExpiredResponse(res, parsed)) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = parsed.data;
      if (!data) {
        setBanner('ai-gw-banner', parsed.error || 'Could not fetch models for this key.', 'err');
        return;
      }
      applyGatewayResponseState(data);
      aiExpandedModelKeyIds.add(id);
      renderGatewayUpstreams();
      renderAllModelsStatusCatalog();
      renderAiProviderSummary();
      if (!res.ok || !data.ok) {
        const msg = data.error || parsed.error || 'Live model lookup returned an error.';
        setBanner('ai-gw-banner', msg, 'err');
        showToast(msg, 'err');
      } else {
        showToast('Loaded ' + data.count + ' model(s) for this API key!', 'ok');
      }
    } catch {
      setBanner('ai-gw-banner', 'Network error fetching models for this key.', 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function refreshAllGatewayModels(btn) {
    if (btn) btn.disabled = true;
    setBanner('ai-gw-banner', '', '');
    try {
      const res = await fetch('/api/admin/freellmapi/models/refresh', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      const parsed = await readApiJsonOrError(res, 'Could not refresh models.');
      if (isAdminSessionExpiredResponse(res, parsed)) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = parsed.data;
      if (!res.ok || !data || !data.ok) {
        setBanner('ai-gw-banner', parsed.error || 'Could not refresh models.', 'err');
        return;
      }
      applyGatewayResponseState(data);
      for (const u of aiGatewayState.upstreams) aiExpandedModelKeyIds.add(u.id);
      renderGatewayUpstreams();
      renderAllModelsStatusCatalog();
      renderAiProviderSummary();
      showToast('Refreshed models for all API keys!', 'ok');
    } catch {
      setBanner('ai-gw-banner', 'Network error refreshing models.', 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function checkAllModelsOnlineOffline(btn) {
    const prevLabel = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Pinging...';
    }
    setBanner('ai-gw-banner', '', '');
    try {
      const res = await fetch('/api/admin/freellmapi/models/check', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      const parsed = await readApiJsonOrError(res, 'Could not check model statuses.');
      if (isAdminSessionExpiredResponse(res, parsed)) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = parsed.data;
      if (!res.ok || !data || !data.ok) {
        setBanner('ai-gw-banner', parsed.error || 'Could not check model statuses.', 'err');
        return;
      }
      applyGatewayResponseState(data);
      renderGatewayUpstreams();
      renderAllModelsStatusCatalog();
      renderAiProviderSummary();
      const s = data.summary || {};
      const fastestPart = (Number(s.fastestPingMs) || 0) > 0
        ? ' · Fastest ' + Math.round(Number(s.fastestPingMs)) + ' ms'
        : '';
      showToast('Pinged: ' + (Number(s.online) || 0) + ' Online · ' + (Number(s.offline) || 0) + ' Offline' + fastestPart, 'ok');
    } catch {
      setBanner('ai-gw-banner', 'Network error checking Online/Offline status.', 'err');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = prevLabel || 'Ping All Models (ms)';
      }
    }
  }

  async function loadGatewayUpstreams() {
    if (!isAdminUnlocked && !adminToken) return;
    try {
      const res = await fetch('/api/admin/freellmapi/upstreams', {
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) return;
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) {
        applyGatewayResponseState(data);
        renderGatewayUpstreams();
        renderAllModelsStatusCatalog();
        renderAiProviderSummary();
      }
    } catch {
      // Keep current state silently on transient error
    }
  }

  async function addGatewayUpstreamSubmit(e) {
    e.preventDefault();
    const typeEl = document.getElementById('ai-gw-type');
    const keyEl = document.getElementById('ai-gw-api-key');
    const modelEl = document.getElementById('ai-gw-model');
    const customUrlEl = document.getElementById('ai-gw-custom-url');
    const authHeaderEl = document.getElementById('ai-gw-auth-header');
    const addBtn = document.getElementById('ai-gw-add-btn');

    const type = typeEl ? typeEl.value : 'claude-code-freellmapi';
    const apiKey = keyEl ? keyEl.value.trim() : '';
    const defaultModel = modelEl ? modelEl.value.trim() : '';
    const baseUrl = normalizeClientProviderUrl(customUrlEl ? customUrlEl.value : '');
    if (customUrlEl && baseUrl) customUrlEl.value = baseUrl;
    const authHeader = (type === 'claude-code-freellmapi' && authHeaderEl) ? authHeaderEl.value : 'bearer';

    if (!apiKey) {
      setBanner('ai-gw-banner', 'Enter the API key first.', 'err');
      return;
    }
    if ((type === 'custom-openai' || type === 'freellmapi' || type === 'claude-code-freellmapi') && !baseUrl) {
      setBanner(
        'ai-gw-banner',
        type === 'claude-code-freellmapi'
          ? 'Enter your Claude Code FreeLLMAPI HTTPS Base URL (or connect Claude Code directly to http://localhost:3001 using the Universal Key above).'
          : type === 'freellmapi'
            ? 'Enter your external FreeLLMAPI HTTPS Base URL (or save your localhost:3001 key in the FreeLLMAPI Universal Key box above).'
            : 'Enter a valid HTTPS Custom OpenAI endpoint URL.',
        'err'
      );
      return;
    }
    if ((type === 'custom-openai' || type === 'freellmapi' || type === 'claude-code-freellmapi') && isBuiltInLocalClientUrl(baseUrl)) {
      setBanner(
        'ai-gw-banner',
        'http://localhost:3001 is already the built-in FreeLLMAPI server. Save your freellmapi-... key in the Universal API Key box above, then add an upstream key (Gemini, Groq, OpenRouter, or an external HTTPS URL).',
        'err'
      );
      return;
    }

    setBanner('ai-gw-banner', '', '');
    if (addBtn) addBtn.disabled = true;
    try {
      const res = await fetch('/api/admin/freellmapi/upstreams', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type, apiKey, defaultModel, baseUrl, authHeader }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const parsed = await readApiJsonOrError(res, 'Could not add API key.');
      const data = parsed.data;
      if (!res.ok || !data || !data.ok) {
        setBanner('ai-gw-banner', parsed.error || 'Could not add API key.', 'err');
        return;
      }
      if (keyEl) keyEl.value = '';
      if (customUrlEl) customUrlEl.value = '';
      applyGatewayResponseState(data);
      if (data.addedId) aiExpandedModelKeyIds.add(data.addedId);
      renderGatewayUpstreams();
      renderAllModelsStatusCatalog();
      renderAiProviderSummary();
      if (data.modelsWarning) {
        setBanner('ai-gw-banner', 'Key saved, model lookup note: ' + data.modelsWarning, 'err');
      }
      showToast('API key saved and models loaded!', 'ok');
    } catch {
      setBanner('ai-gw-banner', 'Network error saving API key.', 'err');
    } finally {
      if (addBtn) addBtn.disabled = false;
    }
  }

  async function toggleGatewayUpstream(id, enabled, btn) {
    if (btn) btn.disabled = true;
    setBanner('ai-gw-banner', '', '');
    try {
      const res = await fetch('/api/admin/freellmapi/upstreams/' + encodeURIComponent(id), {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ enabled }),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const parsed = await readApiJsonOrError(res, 'Could not update upstream key.');
      const data = parsed.data;
      if (!res.ok || !data || !data.ok) {
        setBanner('ai-gw-banner', parsed.error || 'Could not update upstream key.', 'err');
        return;
      }
      applyGatewayResponseState(data);
      renderGatewayUpstreams();
      renderAllModelsStatusCatalog();
      renderAiProviderSummary();
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function deleteGatewayUpstream(id, btn) {
    if (btn) btn.disabled = true;
    setBanner('ai-gw-banner', '', '');
    try {
      const res = await fetch('/api/admin/freellmapi/upstreams/' + encodeURIComponent(id), {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const parsed = await readApiJsonOrError(res, 'Could not remove upstream key.');
      const data = parsed.data;
      if (!res.ok || !data || !data.ok) {
        setBanner('ai-gw-banner', parsed.error || 'Could not remove upstream key.', 'err');
        return;
      }
      aiExpandedModelKeyIds.delete(id);
      aiModelFilterByKeyId.delete(id);
      applyGatewayResponseState(data);
      renderGatewayUpstreams();
      renderAllModelsStatusCatalog();
      renderAiProviderSummary();
      showToast('Upstream key removed.', 'ok');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function testGatewayUpstream(id, btn, modelId) {
    const prevLabel = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Pinging...';
    }
    setBanner('ai-gw-banner', '', '');
    try {
      const res = await fetch('/api/admin/freellmapi/upstreams/' + encodeURIComponent(id) + '/test', {
        method: 'POST',
        credentials: 'same-origin',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(modelId ? { modelId } : {}),
      });
      const parsed = await readApiJsonOrError(res, 'Upstream test failed.');
      if (isAdminSessionExpiredResponse(res, parsed)) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = parsed.data;
      if (data) {
        applyGatewayResponseState(data);
        renderGatewayUpstreams();
        renderAllModelsStatusCatalog();
        renderAiProviderSummary();
      }
      if (!res.ok || !data || !data.ok) {
        const msg = parsed.error || 'Upstream test failed.';
        setBanner('ai-gw-banner', msg, 'err');
        showToast(msg, 'err');
        return;
      }
      const okMsg = 'Online · ' + Math.round(Number(data.latencyMs) || 1) + ' ms · ' + (data.model || modelId || '') + ': ' + (data.reply || 'OK');
      setBanner('ai-gw-banner', okMsg, 'ok');
      showToast((data.model || 'Model') + ' Online · ' + Math.round(Number(data.latencyMs) || 1) + ' ms!', 'ok');
    } catch {
      setBanner('ai-gw-banner', 'Network error testing upstream key.', 'err');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = prevLabel || 'Ping';
      }
    }
  }

  const allModelsTabs = document.getElementById('ai-gw-all-models-tabs');
  if (allModelsTabs) {
    allModelsTabs.addEventListener('click', (e) => {
      const tabBtn = e.target && e.target.closest ? e.target.closest('[data-model-status-filter]') : null;
      if (!tabBtn) return;
      aiAllModelsStatusFilter = tabBtn.getAttribute('data-model-status-filter') || 'all';
      for (const el of allModelsTabs.querySelectorAll('[data-model-status-filter]')) {
        const active = el === tabBtn;
        el.classList.toggle('is-active', active);
        el.setAttribute('aria-selected', active ? 'true' : 'false');
      }
      renderAllModelsStatusCatalog();
    });
  }

  const allModelsSearchInp = document.getElementById('ai-gw-all-models-search');
  if (allModelsSearchInp) {
    allModelsSearchInp.addEventListener('input', () => {
      aiAllModelsSearch = allModelsSearchInp.value;
      renderAllModelsStatusCatalog();
    });
  }

  const gwCheckStatusBtn = document.getElementById('ai-gw-check-status-btn');
  if (gwCheckStatusBtn) {
    gwCheckStatusBtn.addEventListener('click', () => void checkAllModelsOnlineOffline(gwCheckStatusBtn));
  }

  const gwTypeEl = document.getElementById('ai-gw-type');
  if (gwTypeEl) {
    gwTypeEl.addEventListener('change', syncGatewayTypeFields);
    syncGatewayTypeFields();
  }
  const gwAddForm = document.getElementById('ai-gw-add-form');
  if (gwAddForm) gwAddForm.addEventListener('submit', addGatewayUpstreamSubmit);

  const gwRefreshAllBtn = document.getElementById('ai-gw-refresh-all-btn');
  if (gwRefreshAllBtn) {
    gwRefreshAllBtn.addEventListener('click', () => void refreshAllGatewayModels(gwRefreshAllBtn));
  }
  const gwKeySaveBtn = document.getElementById('ai-gw-key-save-btn');
  if (gwKeySaveBtn) {
    gwKeySaveBtn.addEventListener('click', () => void saveGatewayUniversalKey('save'));
  }
  const gwKeyGenBtn = document.getElementById('ai-gw-key-gen-btn');
  if (gwKeyGenBtn) {
    gwKeyGenBtn.addEventListener('click', () => void saveGatewayUniversalKey('regenerate'));
  }
  const gwGenCopyBtn = document.getElementById('ai-gw-generated-copy-btn');
  if (gwGenCopyBtn) {
    gwGenCopyBtn.addEventListener('click', async () => {
      const codeEl = document.getElementById('ai-gw-generated-key');
      const txt = codeEl ? codeEl.textContent.trim() : '';
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Copied FreeLLMAPI key!', 'ok');
      } catch {
        showToast('Select and copy the key manually.', 'err');
      }
    });
  }
  const gwCopyClaudeEnvBtn = document.getElementById('ai-gw-copy-claude-env-btn');
  if (gwCopyClaudeEnvBtn) {
    gwCopyClaudeEnvBtn.addEventListener('click', async () => {
      const genEl = document.getElementById('ai-gw-generated-key');
      const univInp = document.getElementById('ai-gw-universal-key');
      const keyVal = (genEl && genEl.textContent.trim()) || (univInp && univInp.value.trim()) || 'freellmapi-your-key-here';
      const activeM = (aiProviderState && aiProviderState.activeModel) || 'claude-sonnet-4-5';
      const txt = buildClaudeCodeEnvSnippet(DEFAULT_LOCAL_FREELLMAPI_URL, keyVal, activeM, 'bearer');
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Copied Claude Code env (http://localhost:3001)!', 'ok');
      } catch {
        showToast('Copy the command manually.', 'err');
      }
    });
  }

  bootstrapAuth();
})();
