(function () {
  const DEVICE_STORAGE_KEY = 'mf_client_device_id';

  function getDeviceId() {
    try {
      let existing = window.localStorage.getItem(DEVICE_STORAGE_KEY);
      if (existing && /^[a-zA-Z0-9_-]{16,128}$/.test(existing)) return existing;
      const arr = new Uint8Array(20);
      window.crypto.getRandomValues(arr);
      existing = Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
      window.localStorage.setItem(DEVICE_STORAGE_KEY, existing);
      return existing;
    } catch {
      return '';
    }
  }

  const deviceId = getDeviceId();
  function apiHeaders(extra) {
    const h = Object.assign({}, extra || {});
    if (deviceId) h['X-Device-Id'] = deviceId;
    return h;
  }

  const loveBtn = document.getElementById('share-love-btn');
  const loveCountEl = document.getElementById('share-love-count');
  const loveLabelEl = document.getElementById('share-love-label');
  const dlBtn = document.getElementById('share-dl-btn');
  const dlCountEl = document.getElementById('share-dl-count');
  const feedbackEl = document.getElementById('share-feedback');
  const shareCoverImg = document.getElementById('share-cover-img');
  if (shareCoverImg) {
    const syncShareAspect = () => {
      const wrap = shareCoverImg.closest('.share-cover-wrap');
      if (wrap && !wrap.style.aspectRatio && shareCoverImg.naturalWidth > 0 && shareCoverImg.naturalHeight > 0) {
        wrap.style.aspectRatio = shareCoverImg.naturalWidth + ' / ' + shareCoverImg.naturalHeight;
      }
    };
    if (shareCoverImg.complete && shareCoverImg.naturalWidth > 0) {
      syncShareAspect();
    } else {
      shareCoverImg.addEventListener('load', syncShareAspect);
    }
    shareCoverImg.addEventListener('error', () => {
      const wrap = shareCoverImg.closest('.share-cover-wrap');
      if (wrap) {
        wrap.style.aspectRatio = '';
        wrap.hidden = true;
      }
      const card = shareCoverImg.closest('.share-card');
      if (card) card.classList.remove('has-cover');
    });
  }

  if (loveBtn) {
    loveBtn.addEventListener('click', async () => {
      const modId = loveBtn.getAttribute('data-mod-id');
      if (!modId) return;
      if (loveBtn.getAttribute('data-loved') === 'true') {
        feedbackEl.textContent = 'This device already loved this release.';
        return;
      }
      loveBtn.disabled = true;
      try {
        const res = await fetch('/api/mods/' + encodeURIComponent(modId) + '/love', {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
        });
        const data = await res.json();
        if (res.ok && data.ok) {
          loveCountEl.textContent = String(data.loveCount);
          loveBtn.classList.add('is-loved');
          loveBtn.setAttribute('data-loved', 'true');
          loveLabelEl.textContent = 'Loved';
          const svg = loveBtn.querySelector('svg');
          if (svg) svg.setAttribute('fill', 'currentColor');
          feedbackEl.textContent = data.alreadyLoved
            ? 'This device already loved this release.'
            : 'Love recorded for this device.';
        } else {
          feedbackEl.textContent = data.error || 'Could not record love.';
        }
      } catch {
        feedbackEl.textContent = 'Network error while recording love.';
      } finally {
        loveBtn.disabled = false;
      }
    });
  }

  const dlBtns = Array.from(document.querySelectorAll('[data-share-dl-btn="true"], #share-dl-btn'));
  const seenDlBtns = new Set();
  for (const btn of dlBtns) {
    if (!btn || seenDlBtns.has(btn)) continue;
    seenDlBtns.add(btn);
    btn.addEventListener('click', async () => {
      const modId = btn.getAttribute('data-mod-id');
      if (!modId) return;
      try {
        const res = await fetch('/api/mods/' + encodeURIComponent(modId) + '/download-track', {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
        });
        const data = await res.json();
        if (res.ok && data.ok) {
          if (dlCountEl) dlCountEl.textContent = String(Number(data.downloadCount) || 0);
          if (feedbackEl) {
            feedbackEl.textContent = data.alreadyDownloaded
              ? 'Download started (already counted for this device).'
              : 'Download started and counted for this device.';
          }
        }
      } catch {
        // Let file download continue normally
      }
    });
  }

  function pulseEl(el) {
    if (!el) return;
    el.classList.remove('count-pulse');
    void el.offsetWidth;
    el.classList.add('count-pulse');
  }

  const firstDlBtn = dlBtns[0] || dlBtn;
  const pageModId =
    (loveBtn && loveBtn.getAttribute('data-mod-id')) ||
    (firstDlBtn && firstDlBtn.getAttribute('data-mod-id')) ||
    '';

  async function resyncShareCounts() {
    if (!pageModId) return;
    try {
      const res = await fetch('/api/mods/' + encodeURIComponent(pageModId) + '/counts', {
        headers: apiHeaders(),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!data.ok) return;
      if (loveCountEl) {
        const nextLove = String(Number(data.loveCount) || 0);
        if (loveCountEl.textContent !== nextLove) {
          loveCountEl.textContent = nextLove;
          pulseEl(loveCountEl);
        }
      }
      if (dlCountEl) {
        const nextDl = String(Number(data.downloadCount) || 0);
        if (dlCountEl.textContent !== nextDl) {
          dlCountEl.textContent = nextDl;
          pulseEl(dlCountEl);
        }
      }
    } catch {
      // Silent retry on next event or reconnect
    }
  }

  if (pageModId && typeof window.EventSource === 'function') {
    let sawDisconnect = false;
    const stream = new window.EventSource('/api/events');
    stream.addEventListener('counts', (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (!data || data.modId !== pageModId) return;
        if (loveCountEl) {
          const nextLove = String(Number(data.loveCount) || 0);
          if (loveCountEl.textContent !== nextLove) {
            loveCountEl.textContent = nextLove;
            pulseEl(loveCountEl);
          }
        }
        if (dlCountEl) {
          const nextDl = String(Number(data.downloadCount) || 0);
          if (dlCountEl.textContent !== nextDl) {
            dlCountEl.textContent = nextDl;
            pulseEl(dlCountEl);
          }
        }
      } catch {
        // Ignore malformed event payload
      }
    });
    stream.onopen = () => {
      if (sawDisconnect) {
        sawDisconnect = false;
        void resyncShareCounts();
      }
    };
    stream.onerror = () => {
      sawDisconnect = true;
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void resyncShareCounts();
      }
    });
    window.addEventListener('pagehide', () => {
      stream.close();
    });
  }
})();
