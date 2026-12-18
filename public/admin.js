(function () {
  // Keep admin bearer token strictly in JS memory (never localStorage/sessionStorage)
  let adminToken = '';
  let authMode = 'login';
  let adminMods = [];
  let adminSearch = '';
  let pendingDeleteId = '';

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
    return 'MOD';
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
    const h = Object.assign({}, extra || {});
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
    const gate = document.getElementById('auth-gate');
    const dash = document.getElementById('admin-dashboard');
    const topAuthBtn = document.getElementById('top-auth-btn');
    const topStoreBtn = document.getElementById('top-store-btn');
    const heading = document.getElementById('auth-heading');
    const subtitle = document.getElementById('auth-subtitle');
    const confirmWrap = document.getElementById('auth-confirm-wrap');
    const submitBtn = document.getElementById('auth-submit');
    const hint = document.getElementById('auth-hint');
    const passInput = document.getElementById('auth-password');

    gate.hidden = false;
    dash.hidden = true;
    topAuthBtn.hidden = true;
    topStoreBtn.hidden = false;

    authMode = mode === 'setup_required' ? 'setup' : 'login';

    if (authMode === 'setup') {
      heading.textContent = 'Create Admin Account';
      subtitle.textContent = 'ADMIN_EMAIL and ADMIN_PASSWORD are not set yet. Claim the one-time admin password to lock this panel.';
      confirmWrap.hidden = false;
      submitBtn.textContent = 'Save Admin Account';
      passInput.setAttribute('autocomplete', 'new-password');
      hint.textContent = 'Setting ADMIN_EMAIL and ADMIN_PASSWORD on Render will always take priority over this setup account.';
    } else {
      heading.textContent = 'Admin Sign In';
      subtitle.textContent = 'Enter your admin email and password to unlock DarkRed MediaFire Vault.';
      confirmWrap.hidden = true;
      submitBtn.textContent = 'Unlock Admin Panel';
      passInput.setAttribute('autocomplete', 'current-password');
      hint.textContent = mode === 'env'
        ? 'Protected by server environment variables (ADMIN_EMAIL / ADMIN_PASSWORD).'
        : 'Protected by your claimed admin account. Set ADMIN_EMAIL and ADMIN_PASSWORD on Render for production.';
    }
  }

  function showDashboard(email) {
    document.getElementById('auth-gate').hidden = true;
    document.getElementById('admin-dashboard').hidden = false;
    document.getElementById('top-auth-btn').hidden = false;
    document.getElementById('top-store-btn').hidden = true;
    document.getElementById('admin-email-label').textContent = email || '';
    setBanner('auth-banner', '', '');
  }

  function forceLockout(message) {
    adminToken = '';
    adminMods = [];
    pendingDeleteId = '';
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
      return [m.title, m.originalName, m.category, m.version, m.storage].join(' ').toLowerCase().includes(q);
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

      const tdTitle = document.createElement('td');
      const titleDiv = document.createElement('div');
      titleDiv.className = 'mod-cell-title';
      titleDiv.textContent = m.title || m.originalName;
      const fileDiv = document.createElement('div');
      fileDiv.className = 'mod-cell-file';
      fileDiv.textContent = m.originalName;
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
      tdLoves.textContent = String(Number(m.loveCount) || 0);
      tr.appendChild(tdLoves);

      const tdDls = document.createElement('td');
      tdDls.className = 'num';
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
    if (!adminToken) return;
    try {
      const [statsRes, modsRes] = await Promise.all([
        fetch('/api/admin/stats', { headers: authHeaders() }),
        fetch('/api/admin/mods', { headers: authHeaders() }),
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

  async function uploadFiles(fileList) {
    if (!fileList || fileList.length === 0) return;
    setBanner('admin-banner', 'Uploading ' + fileList.length + ' file(s)...', 'warn');

    const form = new FormData();
    for (const f of fileList) form.append('files', f);
    form.append('title', document.getElementById('up-title').value.trim());
    form.append('version', document.getElementById('up-version').value.trim());
    form.append('category', document.getElementById('up-category').value.trim());
    form.append('description', document.getElementById('up-desc').value.trim());

    try {
      const res = await fetch('/api/upload', {
        method: 'POST',
        headers: authHeaders(),
        body: form,
      });
      if (res.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBanner('admin-banner', data.error || 'Upload failed.', 'err');
        return;
      }
      setBanner('admin-banner', 'Uploaded ' + (data.uploaded ? data.uploaded.length : fileList.length) + ' release(s) via ' + data.mode + '.', 'ok');
      document.getElementById('up-title').value = '';
      document.getElementById('up-desc').value = '';
      document.getElementById('file-picker').value = '';
      await loadDashboardData();
    } catch {
      setBanner('admin-banner', 'Network error during upload.', 'err');
    }
  }

  async function uploadSample(ext) {
    const bytes = new TextEncoder().encode('PK\x03\x04DarkRed MediaFire Sample ' + ext.toUpperCase() + '\nCreated ' + new Date().toISOString());
    const name = 'darkred-sample-' + Date.now() + '.' + ext;
    const type = ext === 'apk' ? 'application/vnd.android.package-archive' : 'application/zip';
    const file = new File([bytes], name, { type });
    await uploadFiles([file]);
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBanner('auth-banner', data.error || 'Authentication failed.', 'err');
        return;
      }
      adminToken = data.token;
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
    if (adminToken) {
      try {
        await fetch('/api/admin/logout', { method: 'POST', headers: authHeaders() });
      } catch {
        // Proceed with client lockout
      }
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
      const res = await fetch('/api/admin/auth-state', { headers: authHeaders() });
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

  document.getElementById('pick-file-btn').addEventListener('click', () => {
    document.getElementById('file-picker').click();
  });
  document.getElementById('file-picker').addEventListener('change', (e) => {
    uploadFiles(e.target.files);
  });
  document.getElementById('sample-apk-btn').addEventListener('click', () => uploadSample('apk'));
  document.getElementById('sample-zip-btn').addEventListener('click', () => uploadSample('zip'));

  const dropzone = document.getElementById('dropzone');
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-drag');
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('is-drag');
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-drag');
    if (e.dataTransfer && e.dataTransfer.files) {
      uploadFiles(e.dataTransfer.files);
    }
  });

  document.getElementById('admin-search').addEventListener('input', (e) => {
    adminSearch = e.target.value || '';
    renderModsTable();
  });

  bootstrapAuth();
})();
