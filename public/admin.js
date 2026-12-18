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
  const MAX_STAGED_FILES = 20;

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
    if (activeXhr) {
      const xhr = activeXhr;
      activeXhr = null;
      xhr.abort();
    }
    closeAdminLiveStream();
    isAdminUnlocked = false;
    isUploading = false;
    adminToken = '';
    adminMods = [];
    stagedFiles = [];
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
      tr.setAttribute('data-mod-id', m.id);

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
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    return mins + 'm ' + String(rem).padStart(2, '0') + 's left';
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
    if (bytes) bytes.textContent = '0.00 MB / 0.00 MB';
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
    document.getElementById('progress-bytes').textContent = formatMb(opts.loaded) + ' / ' + formatMb(opts.total);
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

    if (pickBtn) pickBtn.disabled = isUploading;
    if (sampleApkBtn) sampleApkBtn.disabled = isUploading;
    if (sampleZipBtn) sampleZipBtn.disabled = isUploading;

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
      showToast('Maximum 20 files per batch.', 'err');
    }
  }

  function stageSample(ext) {
    const bytes = new TextEncoder().encode('PK\x03\x04DarkRed MediaFire Sample ' + ext.toUpperCase() + '\nCreated ' + new Date().toISOString());
    const name = 'darkred-sample-' + Date.now() + '.' + ext;
    const type = ext === 'apk' ? 'application/vnd.android.package-archive' : 'application/zip';
    const file = new File([bytes], name, { type });
    stageFiles([file]);
  }

  function cancelActiveUpload() {
    if (!activeXhr) return;
    const xhr = activeXhr;
    activeXhr = null;
    xhr.abort();
    isUploading = false;
    resetProgressUi();
    renderStagedQueue();
    setBanner('admin-banner', 'Upload canceled. Your staged files and edits are still ready.', 'warn');
  }

  function startStagedUpload() {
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
    }

    const totalFileBytes = stagedFiles.reduce((sum, item) => sum + (Number(item.file.size) || 0), 0);
    const itemsMeta = stagedFiles.map((item) => ({
      title: String(item.title || '').trim(),
      version: String(item.version || '1.0').trim(),
      category: String(item.category || 'mod').trim(),
      description: String(item.description || '').trim(),
    }));

    const form = new FormData();
    for (const item of stagedFiles) {
      form.append('files', item.file);
    }
    form.append('itemsMeta', JSON.stringify(itemsMeta));

    const xhr = new XMLHttpRequest();
    activeXhr = xhr;
    isUploading = true;
    setBanner('admin-banner', '', '');
    renderStagedQueue();

    const startedAt = performance.now();
    let lastSampleTime = startedAt;
    let lastSampleBytes = 0;
    let smoothedSpeedBps = 0;

    updateProgressUi({
      phase: 'Uploading ' + stagedFiles.length + (stagedFiles.length === 1 ? ' release...' : ' releases...'),
      percent: 0,
      speedBps: 0,
      loaded: 0,
      total: totalFileBytes,
      etaText: 'Calculating...',
    });

    xhr.upload.addEventListener('progress', (event) => {
      if (activeXhr !== xhr) return;
      const now = performance.now();
      const loaded = event.loaded || 0;
      const total = event.lengthComputable && event.total > 0 ? event.total : Math.max(totalFileBytes, loaded);
      const dtSec = Math.max((now - lastSampleTime) / 1000, 0.001);

      if (now - lastSampleTime >= 120 || loaded >= total) {
        const instantSpeed = (loaded - lastSampleBytes) / dtSec;
        smoothedSpeedBps = smoothedSpeedBps === 0 ? instantSpeed : (smoothedSpeedBps * 0.65 + instantSpeed * 0.35);
        lastSampleTime = now;
        lastSampleBytes = loaded;
      }

      const elapsedSec = Math.max((now - startedAt) / 1000, 0.001);
      const effectiveSpeed = smoothedSpeedBps > 0 ? smoothedSpeedBps : loaded / elapsedSec;
      const percent = total > 0 ? (loaded / total) * 100 : 0;
      const remainingBytes = Math.max(0, total - loaded);
      const isFinishing = loaded >= total && total > 0;

      updateProgressUi({
        phase: isFinishing ? 'Saving release...' : 'Uploading ' + stagedFiles.length + (stagedFiles.length === 1 ? ' release...' : ' releases...'),
        percent,
        speedBps: effectiveSpeed,
        loaded,
        total,
        etaText: isFinishing ? 'Finishing...' : formatEta(effectiveSpeed > 0 ? remainingBytes / effectiveSpeed : Infinity),
      });
    });

    xhr.addEventListener('load', async () => {
      if (activeXhr !== xhr) return;
      const elapsedSec = Math.max((performance.now() - startedAt) / 1000, 0.01);
      const avgSpeedBps = totalFileBytes / elapsedSec;
      activeXhr = null;
      isUploading = false;

      if (xhr.status === 401) {
        forceLockout('Your admin session expired.');
        return;
      }

      let data = null;
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }

      if (xhr.status < 200 || xhr.status >= 300 || !data.ok) {
        resetProgressUi();
        renderStagedQueue();
        setBanner('admin-banner', data.error || 'Upload failed (HTTP ' + xhr.status + ').', 'err');
        return;
      }

      const count = Array.isArray(data.uploaded) ? data.uploaded.length : stagedFiles.length;
      stagedFiles = [];
      resetProgressUi();
      renderStagedQueue();
      setBanner(
        'admin-banner',
        'Uploaded ' + count + (count === 1 ? ' release' : ' releases') + ' via ' + data.mode + ' (avg ' + formatSpeed(avgSpeedBps) + ').',
        'ok'
      );
      showToast('Upload complete!', 'ok');
      await loadDashboardData();
    });

    xhr.addEventListener('error', () => {
      if (activeXhr !== xhr) return;
      activeXhr = null;
      isUploading = false;
      resetProgressUi();
      renderStagedQueue();
      setBanner('admin-banner', 'Network error during upload. Your staged files are still ready to retry.', 'err');
    });

    xhr.addEventListener('abort', () => {
      // Handled cleanly in cancelActiveUpload / forceLockout
    });

    xhr.open('POST', '/api/upload');
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'DarkRedAdmin');
    if (adminToken) {
      xhr.setRequestHeader('Authorization', 'Bearer ' + adminToken);
    }
    xhr.send(form);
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

  document.getElementById('pick-file-btn').addEventListener('click', () => {
    document.getElementById('file-picker').click();
  });
  document.getElementById('file-picker').addEventListener('change', (e) => {
    stageFiles(e.target.files);
  });
  document.getElementById('sample-apk-btn').addEventListener('click', () => stageSample('apk'));
  document.getElementById('sample-zip-btn').addEventListener('click', () => stageSample('zip'));
  document.getElementById('clear-queue-btn').addEventListener('click', () => {
    if (isUploading) return;
    stagedFiles = [];
    renderStagedQueue();
  });
  document.getElementById('start-upload-btn').addEventListener('click', startStagedUpload);
  document.getElementById('cancel-upload-btn').addEventListener('click', cancelActiveUpload);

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
