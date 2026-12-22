(function () {
  const DEVICE_STORAGE_KEY = 'mf_client_device_id';
  const state = {
    mods: [],
    storeDownloadsEnabled: true,
    filter: 'all',
    search: '',
    sort: 'newest',
    loading: true,
    busyLove: new Set(),
  };

  function getOrCreateClientDeviceId() {
    try {
      let existing = window.localStorage.getItem(DEVICE_STORAGE_KEY);
      if (existing && /^[a-zA-Z0-9_-]{16,128}$/.test(existing)) {
        return existing;
      }
      const arr = new Uint8Array(20);
      window.crypto.getRandomValues(arr);
      existing = Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
      window.localStorage.setItem(DEVICE_STORAGE_KEY, existing);
      return existing;
    } catch {
      return '';
    }
  }

  const deviceId = getOrCreateClientDeviceId();

  function apiHeaders(extra) {
    const h = Object.assign({}, extra || {});
    if (deviceId) h['X-Device-Id'] = deviceId;
    return h;
  }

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

  function isSafeRelativeOrHttp(url) {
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

  function isSafeYouTubeUrl(url) {
    const s = String(url || '').trim();
    if (!s) return false;
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
      const host = u.hostname.toLowerCase();
      return (
        host === 'youtube.com' ||
        host === 'www.youtube.com' ||
        host === 'm.youtube.com' ||
        host === 'youtu.be' ||
        host === 'youtube-nocookie.com' ||
        host === 'www.youtube-nocookie.com'
      );
    } catch {
      return false;
    }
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
    }, 2800);
  }

  function makeSvg(paths, filled) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', filled ? 'currentColor' : 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const node = document.createElementNS(ns, def.tag);
      for (const [k, v] of Object.entries(def.attrs)) {
        node.setAttribute(k, v);
      }
      svg.appendChild(node);
    }
    return svg;
  }

  function heartIcon(filled) {
    return makeSvg(
      [
        {
          tag: 'path',
          attrs: { d: 'M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z' },
        },
      ],
      filled
    );
  }

  function downloadIcon() {
    return makeSvg(
      [
        { tag: 'path', attrs: { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' } },
        { tag: 'polyline', attrs: { points: '7 10 12 15 17 10' } },
        { tag: 'line', attrs: { x1: '12', y1: '15', x2: '12', y2: '3' } },
      ],
      false
    );
  }

  function shareIcon() {
    return makeSvg(
      [
        { tag: 'circle', attrs: { cx: '18', cy: '5', r: '3' } },
        { tag: 'circle', attrs: { cx: '6', cy: '12', r: '3' } },
        { tag: 'circle', attrs: { cx: '18', cy: '19', r: '3' } },
        { tag: 'line', attrs: { x1: '8.59', y1: '13.51', x2: '15.42', y2: '17.49' } },
        { tag: 'line', attrs: { x1: '15.41', y1: '6.51', x2: '8.59', y2: '10.49' } },
      ],
      false
    );
  }

  function playIcon() {
    return makeSvg(
      [{ tag: 'polygon', attrs: { points: '6 4 20 12 6 20 6 4' } }],
      false
    );
  }

  function fileGlyphIcon(cat) {
    if (cat === 'xapk') {
      return makeSvg(
        [
          { tag: 'polygon', attrs: { points: '12 2 2 7 12 12 22 7 12 2' } },
          { tag: 'polyline', attrs: { points: '2 17 12 22 22 17' } },
          { tag: 'polyline', attrs: { points: '2 12 12 17 22 12' } },
        ],
        false
      );
    }
    if (cat === 'apk') {
      return makeSvg(
        [
          { tag: 'rect', attrs: { x: '5', y: '2', width: '14', height: '20', rx: '2', ry: '2' } },
          { tag: 'line', attrs: { x1: '12', y1: '18', x2: '12.01', y2: '18' } },
        ],
        false
      );
    }
    if (cat === 'zip') {
      return makeSvg(
        [
          { tag: 'path', attrs: { d: 'M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z' } },
          { tag: 'path', attrs: { d: 'm3.3 7 8.7 5 8.7-5' } },
          { tag: 'path', attrs: { d: 'M12 22V12' } },
        ],
        false
      );
    }
    if (cat === 'lua') {
      return makeSvg(
        [
          { tag: 'polyline', attrs: { points: '16 18 22 12 16 6' } },
          { tag: 'polyline', attrs: { points: '8 6 2 12 8 18' } },
        ],
        false
      );
    }
    return makeSvg(
      [
        { tag: 'path', attrs: { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' } },
        { tag: 'polyline', attrs: { points: '14 2 14 8 20 8' } },
      ],
      false
    );
  }

  function updateSummary() {
    let loves = 0;
    let dls = 0;
    for (const m of state.mods) {
      loves += Number(m.loveCount) || 0;
      dls += Number(m.downloadCount) || 0;
    }
    document.getElementById('stat-mods').textContent = String(state.mods.length);
    document.getElementById('stat-loves').textContent = String(loves);
    document.getElementById('stat-downloads').textContent = String(dls);
  }

  function getFilteredMods() {
    const q = state.search.trim().toLowerCase();
    const list = state.mods.filter((m) => {
      if (state.filter !== 'all' && m.category !== state.filter) return false;
      if (q) {
        const fileHay = Array.isArray(m.files)
          ? m.files.map((f) => (f.label || '') + ' ' + (f.originalName || '')).join(' ')
          : '';
        const hay = [m.title, m.originalName, m.description, m.category, m.version, m.owner, fileHay].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    list.sort((a, b) => {
      if (state.sort === 'loved') {
        return (Number(b.loveCount) || 0) - (Number(a.loveCount) || 0) ||
          new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime();
      }
      if (state.sort === 'downloaded') {
        return (Number(b.downloadCount) || 0) - (Number(a.downloadCount) || 0) ||
          new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime();
      }
      return new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime();
    });
    return list;
  }

  function setFilter(nextFilter) {
    state.filter = nextFilter;
    document.querySelectorAll('[data-filter]').forEach((btn) => {
      const active = btn.getAttribute('data-filter') === nextFilter;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-nav-filter]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-nav-filter') === nextFilter);
    });
    renderGrid();
  }

  function renderSkeletons(grid) {
    grid.replaceChildren();
    for (let i = 0; i < 3; i += 1) {
      const card = document.createElement('div');
      card.className = 'skeleton-card skeleton-block';
      grid.appendChild(card);
    }
  }

  function buildModCard(mod) {
    const card = document.createElement('article');
    card.className = 'mod-card';
    card.setAttribute('data-mod-id', mod.id);

    const hasPhoto = Boolean(mod.photoUrl && isSafeRelativeOrHttp(mod.photoUrl));
    const art = document.createElement('div');
    art.className = 'mod-art mod-art-' + (mod.category || 'mod') + (hasPhoto ? ' has-photo' : '');

    const typeLabel = document.createElement('span');
    typeLabel.className = 'mod-art-type';
    typeLabel.textContent = categoryLabel(mod.category) + ' · v' + (mod.version || '1.0');

    const glyph = document.createElement('div');
    glyph.className = 'mod-art-glyph';
    glyph.appendChild(fileGlyphIcon(mod.category));

    if (hasPhoto) {
      const pw = Math.round(Number(mod.photoWidth) || 0);
      const ph = Math.round(Number(mod.photoHeight) || 0);
      if (pw > 0 && ph > 0) {
        art.style.aspectRatio = pw + ' / ' + ph;
      }
      const img = document.createElement('img');
      img.className = 'mod-art-img';
      img.src = mod.photoUrl;
      img.alt = mod.title || mod.originalName || 'Release cover';
      img.loading = 'lazy';
      img.setAttribute('referrerpolicy', 'no-referrer');
      const scrim = document.createElement('div');
      scrim.className = 'mod-art-scrim';
      glyph.hidden = true;
      img.addEventListener('load', () => {
        if (!art.style.aspectRatio && img.naturalWidth > 0 && img.naturalHeight > 0) {
          art.style.aspectRatio = img.naturalWidth + ' / ' + img.naturalHeight;
        }
      });
      img.addEventListener('error', () => {
        img.remove();
        scrim.remove();
        art.classList.remove('has-photo');
        art.style.aspectRatio = '';
        glyph.hidden = false;
      });
      art.appendChild(img);
      art.appendChild(scrim);
    }

    art.appendChild(typeLabel);
    art.appendChild(glyph);
    card.appendChild(art);

    const body = document.createElement('div');
    body.className = 'mod-body';

    const title = document.createElement('h2');
    title.className = 'mod-title';
    title.textContent = mod.title || mod.originalName;
    body.appendChild(title);

    const releaseFiles = Array.isArray(mod.files) && mod.files.length > 0
      ? mod.files
      : [{
          id: 'primary',
          originalName: mod.originalName || mod.id,
          label: '',
          sizeBytes: Number(mod.sizeBytes) || 0,
          downloadUrl: mod.downloadUrl,
        }];
    const isMultiFile = releaseFiles.length > 1;

    const fileLine = document.createElement('p');
    fileLine.className = 'mod-filename';
    fileLine.textContent = isMultiFile
      ? releaseFiles.length + ' files attached'
      : mod.originalName;
    body.appendChild(fileLine);

    if (mod.owner) {
      const ownerLine = document.createElement('p');
      ownerLine.className = 'mod-owner';
      ownerLine.textContent = 'By ' + mod.owner;
      body.appendChild(ownerLine);
    }

    if (mod.description) {
      const desc = document.createElement('p');
      desc.className = 'mod-desc';
      desc.textContent = mod.description;
      body.appendChild(desc);
    }

    const meta = document.createElement('div');
    meta.className = 'mod-meta';
    const metaDefs = [];
    if (isMultiFile) {
      metaDefs.push({ key: 'files', text: releaseFiles.length + ' files' });
    }
    metaDefs.push(
      { key: 'size', text: formatBytes(mod.sizeBytes) },
      { key: 'loves', text: (Number(mod.loveCount) || 0) + ' loves' },
      { key: 'downloads', text: (Number(mod.downloadCount) || 0) + ' downloads' }
    );
    metaDefs.forEach((p, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '·';
        meta.appendChild(sep);
      }
      const span = document.createElement('span');
      if (p.key === 'loves' || p.key === 'downloads') {
        span.setAttribute('data-count', p.key);
      }
      span.textContent = p.text;
      meta.appendChild(span);
    });
    body.appendChild(meta);

    if (mod.videoUrl && isSafeYouTubeUrl(mod.videoUrl)) {
      const videoLink = document.createElement('a');
      videoLink.className = 'btn btn-video mod-video-btn';
      videoLink.href = mod.videoUrl;
      videoLink.target = '_blank';
      videoLink.rel = 'noopener noreferrer';
      videoLink.appendChild(playIcon());
      const videoText = document.createElement('span');
      videoText.textContent = 'Watch Video';
      videoLink.appendChild(videoText);
      body.appendChild(videoLink);
    }

    if (isMultiFile) {
      const filesList = document.createElement('div');
      filesList.className = 'mod-files-list';
      filesList.setAttribute('aria-label', 'Downloadable files for ' + (mod.title || mod.originalName));

      releaseFiles.forEach((f, idx) => {
        const row = document.createElement('div');
        row.className = 'mod-file-row';

        const fInfo = document.createElement('div');
        fInfo.className = 'mod-file-info';

        const displayTitle = f.label ? f.label : f.originalName;
        const nameEl = document.createElement('div');
        nameEl.className = 'mod-file-name';
        nameEl.textContent = displayTitle;
        nameEl.title = f.originalName;

        const subEl = document.createElement('div');
        subEl.className = 'mod-file-meta mono tabular';
        const showSubName = Boolean(f.label && f.label !== f.originalName);
        subEl.textContent = (showSubName ? f.originalName + ' · ' : '') + formatBytes(f.sizeBytes);

        fInfo.appendChild(nameEl);
        fInfo.appendChild(subEl);

        const isDownloadEnabled = state.storeDownloadsEnabled !== false && mod.effectiveDownloadEnabled !== false && mod.downloadEnabled !== false;
        let fActionEl;
        if (isDownloadEnabled) {
          const fHref = isSafeRelativeOrHttp(f.downloadUrl) ? f.downloadUrl : '#';
          const fDl = document.createElement('a');
          fDl.className = 'btn btn-primary mod-file-dl';
          fDl.href = fHref;
          fDl.setAttribute('download', '');
          fDl.setAttribute('aria-label', 'Download file ' + (idx + 1) + ': ' + displayTitle);
          fDl.appendChild(downloadIcon());
          const fDlText = document.createElement('span');
          fDlText.textContent = 'Download';
          fDl.appendChild(fDlText);
          fDl.addEventListener('click', () => handleDownloadClick(mod.id));
          fActionEl = fDl;
        } else {
          const fDisabled = document.createElement('button');
          fDisabled.type = 'button';
          fDisabled.className = 'btn btn-primary mod-file-dl btn-dl-disabled';
          fDisabled.disabled = true;
          fDisabled.setAttribute('aria-label', 'Download disabled for ' + displayTitle);
          const fDlText = document.createElement('span');
          fDlText.textContent = 'Download Off';
          fDisabled.appendChild(fDlText);
          fActionEl = fDisabled;
        }

        row.appendChild(fInfo);
        row.appendChild(fActionEl);
        filesList.appendChild(row);
      });

      body.appendChild(filesList);
    }

    const actions = document.createElement('div');
    actions.className = 'mod-actions' + (isMultiFile ? ' is-multi' : '');

    const loveBtn = document.createElement('button');
    loveBtn.type = 'button';
    loveBtn.className = 'btn btn-love' + (mod.lovedByDevice ? ' is-loved' : '');
    loveBtn.disabled = state.busyLove.has(mod.id);
    loveBtn.setAttribute('aria-label', mod.lovedByDevice ? 'Already loved by this device' : 'Love ' + (mod.title || mod.originalName));
    loveBtn.appendChild(heartIcon(Boolean(mod.lovedByDevice)));
    const loveSpan = document.createElement('span');
    loveSpan.className = 'mono tabular';
    loveSpan.setAttribute('data-love-btn-count', 'true');
    loveSpan.textContent = String(Number(mod.loveCount) || 0);
    loveBtn.appendChild(loveSpan);
    loveBtn.addEventListener('click', () => handleLove(mod.id));

    actions.appendChild(loveBtn);

    if (!isMultiFile) {
      if (state.storeDownloadsEnabled !== false && mod.effectiveDownloadEnabled !== false && mod.downloadEnabled !== false) {
        const lead = releaseFiles[0];
        const dlHref = isSafeRelativeOrHttp(lead.downloadUrl) ? lead.downloadUrl : '#';
        const dlLink = document.createElement('a');
        dlLink.className = 'btn btn-primary';
        dlLink.href = dlHref;
        dlLink.setAttribute('download', '');
        dlLink.appendChild(downloadIcon());
        const dlText = document.createElement('span');
        dlText.textContent = 'Download';
        dlLink.appendChild(dlText);
        dlLink.addEventListener('click', () => handleDownloadClick(mod.id));
        actions.appendChild(dlLink);
      } else {
        const dlDisabled = document.createElement('button');
        dlDisabled.type = 'button';
        dlDisabled.className = 'btn btn-primary btn-dl-disabled';
        dlDisabled.disabled = true;
        const dlText = document.createElement('span');
        dlText.textContent = 'Download Off';
        dlDisabled.appendChild(dlText);
        actions.appendChild(dlDisabled);
      }
    }

    const shareHref = isSafeRelativeOrHttp(mod.shareUrl) ? mod.shareUrl : '#';
    const shareLink = document.createElement('a');
    shareLink.className = isMultiFile ? 'btn btn-ghost mod-share-full' : 'btn btn-ghost btn-icon';
    shareLink.href = shareHref;
    shareLink.setAttribute('aria-label', 'Open share page for ' + (mod.title || mod.originalName));
    shareLink.title = 'Open share page';
    shareLink.appendChild(shareIcon());
    if (isMultiFile) {
      const shText = document.createElement('span');
      shText.textContent = 'Share';
      shareLink.appendChild(shText);
    }
    actions.appendChild(shareLink);

    body.appendChild(actions);

    card.appendChild(body);
    return card;
  }

  function renderGrid() {
    const grid = document.getElementById('mod-grid');
    if (state.loading) {
      renderSkeletons(grid);
      return;
    }

    const filtered = getFilteredMods();
    grid.replaceChildren();

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'state-panel';
      empty.style.gridColumn = '1 / -1';

      const h = document.createElement('h2');
      h.className = 'state-title';
      h.textContent = state.mods.length === 0 ? 'No mods published yet' : 'No matching releases';

      const p = document.createElement('p');
      p.className = 'state-text';
      p.textContent = state.mods.length === 0
        ? 'Check back soon for new releases.'
        : 'Try clearing your search term or switching to a different file category.';

      empty.appendChild(h);
      empty.appendChild(p);

      if (state.mods.length > 0) {
        const cta = document.createElement('button');
        cta.className = 'btn btn-primary';
        cta.type = 'button';
        cta.textContent = 'Reset Filters';
        cta.addEventListener('click', () => {
          state.search = '';
          document.getElementById('store-search').value = '';
          setFilter('all');
        });
        empty.appendChild(cta);
      }

      grid.appendChild(empty);
      return;
    }

    for (const mod of filtered) {
      grid.appendChild(buildModCard(mod));
    }
  }

  async function handleLove(modId) {
    const target = state.mods.find((m) => m.id === modId);
    if (!target) return;
    if (target.lovedByDevice) {
      showToast('This device already loved this release.', 'ok');
      return;
    }
    state.busyLove.add(modId);
    renderGrid();
    try {
      const res = await fetch('/api/mods/' + encodeURIComponent(modId) + '/love', {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showToast(data.error || 'Could not record love.', 'err');
      } else {
        target.loveCount = data.loveCount;
        target.lovedByDevice = true;
        updateSummary();
        showToast(
          data.alreadyLoved ? 'Already loved by this device.' : 'Love added for this release.',
          'ok'
        );
      }
    } catch {
      showToast('Network error while recording love.', 'err');
    } finally {
      state.busyLove.delete(modId);
      renderGrid();
    }
  }

  async function handleDownloadClick(modId) {
    const target = state.mods.find((m) => m.id === modId);
    if (!target) return;
    try {
      const res = await fetch('/api/mods/' + encodeURIComponent(modId) + '/download-track', {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        target.downloadCount = Number(data.downloadCount) || 0;
        target.downloadedByDevice = true;
        updateSummary();
        renderGrid();
        showToast(
          data.alreadyDownloaded
            ? 'Download started (already counted for this device).'
            : 'Download started and counted for this device.',
          'ok'
        );
      }
    } catch {
      // Allow browser download link to proceed normally
    }
  }

  async function recordVisit() {
    try {
      await fetch('/api/store/visit', {
        method: 'POST',
        headers: apiHeaders(),
      });
    } catch {
      // Non-blocking visit metric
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

  async function loadMods(options) {
    const silent = Boolean(options && options.silent);
    const errBox = document.getElementById('store-error');
    if (!silent) {
      errBox.className = 'banner banner-err';
      errBox.textContent = '';
      state.loading = true;
      renderGrid();
    }
    try {
      const res = await fetch('/api/store/mods', { headers: apiHeaders() });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Failed to load catalog.');
      }
      if (data.siteName) {
        document.getElementById('footer-brand').textContent = data.siteName + ' Store';
      }
      state.storeDownloadsEnabled = data.storeDownloadsEnabled !== false;
      const pausedBanner = document.getElementById('store-dl-paused-banner');
      if (pausedBanner) {
        pausedBanner.hidden = state.storeDownloadsEnabled;
        pausedBanner.className = 'banner banner-warn store-dl-paused-banner' + (state.storeDownloadsEnabled ? '' : ' is-visible');
      }
      state.mods = Array.isArray(data.mods) ? data.mods : [];
      updateSummary();
      renderGrid();
    } catch (err) {
      if (!silent) {
        errBox.textContent = err instanceof Error ? err.message : 'Unable to load store items.';
        errBox.className = 'banner banner-err is-visible';
      }
    } finally {
      if (!silent) {
        state.loading = false;
        renderGrid();
      }
    }
  }

  function applyLiveCounts(data) {
    if (!data || !data.modId) return;
    const mod = state.mods.find((m) => m.id === data.modId);
    const nextLove = Number(data.loveCount) || 0;
    const nextDl = Number(data.downloadCount) || 0;
    if (mod) {
      mod.loveCount = nextLove;
      mod.downloadCount = nextDl;
    }

    const grid = document.getElementById('mod-grid');
    const card = grid ? Array.from(grid.querySelectorAll('.mod-card[data-mod-id]')).find((el) => el.getAttribute('data-mod-id') === data.modId) : null;
    if (card) {
      setTextWithPulse(card.querySelector('[data-count="loves"]'), nextLove + ' loves');
      setTextWithPulse(card.querySelector('[data-count="downloads"]'), nextDl + ' downloads');
      setTextWithPulse(card.querySelector('[data-love-btn-count]'), nextLove);
    }

    if (data.totalLoves !== undefined) {
      setTextWithPulse(document.getElementById('stat-loves'), Number(data.totalLoves) || 0);
    } else if (mod) {
      updateSummary();
    }
    if (data.totalDownloads !== undefined) {
      setTextWithPulse(document.getElementById('stat-downloads'), Number(data.totalDownloads) || 0);
    }
  }

  function connectLiveStream() {
    if (typeof window.EventSource !== 'function') return;
    let sawDisconnect = false;
    const stream = new window.EventSource('/api/events');
    stream.addEventListener('counts', (evt) => {
      try {
        applyLiveCounts(JSON.parse(evt.data));
      } catch {
        // Ignore malformed event payload
      }
    });
    stream.addEventListener('catalog', () => {
      void loadMods({ silent: true });
    });
    stream.onopen = () => {
      if (sawDisconnect) {
        sawDisconnect = false;
        void loadMods({ silent: true });
      }
    };
    stream.onerror = () => {
      sawDisconnect = true;
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void loadMods({ silent: true });
      }
    });
    window.addEventListener('pagehide', () => {
      stream.close();
    });
  }

  document.getElementById('store-search').addEventListener('input', (e) => {
    state.search = e.target.value || '';
    renderGrid();
  });

  document.getElementById('store-sort').addEventListener('change', (e) => {
    state.sort = e.target.value || 'newest';
    renderGrid();
  });

  document.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => setFilter(btn.getAttribute('data-filter')));
  });

  document.querySelectorAll('[data-nav-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setFilter(btn.getAttribute('data-nav-filter'));
      const grid = document.getElementById('mod-grid');
      if (grid) grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  recordVisit();
  loadMods();
  connectLiveStream();
})();
