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

  if (dlBtn) {
    dlBtn.addEventListener('click', async () => {
      const modId = dlBtn.getAttribute('data-mod-id');
      if (!modId) return;
      try {
        const res = await fetch('/api/mods/' + encodeURIComponent(modId) + '/download-track', {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
        });
        const data = await res.json();
        if (res.ok && data.ok) {
          dlCountEl.textContent = String(Math.max(Number(dlCountEl.textContent) || 0, Number(data.downloadCount) || 0));
          feedbackEl.textContent = data.alreadyDownloaded
            ? 'Download started (already counted for this device).'
            : 'Download started and counted for this device.';
        }
      } catch {
        // Let file download continue normally
      }
    });
  }
})();
