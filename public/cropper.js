(function () {
  const MAX_EXPORT_EDGE = 2048;
  const MAX_EXPORT_BYTES = 7.5 * 1024 * 1024;
  const MIN_ZOOM = 1;
  const MAX_ZOOM = 3;
  const HANDLE_HIT_RADIUS = 28;
  const STAGE_PAD = 22;

  const PRESETS = [
    { key: 'free', label: 'Free', ratio: null, iconW: 18, iconH: 18 },
    { key: '1:1', label: '1:1', ratio: 1, iconW: 18, iconH: 18 },
    { key: '16:9', label: '16:9', ratio: 16 / 9, iconW: 24, iconH: 14 },
    { key: '4:3', label: '4:3', ratio: 4 / 3, iconW: 22, iconH: 16 },
    { key: '3:2', label: '3:2', ratio: 3 / 2, iconW: 23, iconH: 15 },
    { key: '9:16', label: '9:16', ratio: 9 / 16, iconW: 13, iconH: 22 },
    { key: '3:4', label: '3:4', ratio: 3 / 4, iconW: 15, iconH: 20 },
    { key: '2:3', label: '2:3', ratio: 2 / 3, iconW: 14, iconH: 21 },
    { key: '4:6', label: '4:6', ratio: 4 / 6, iconW: 14, iconH: 21 },
    { key: '6:8', label: '6:8', ratio: 6 / 8, iconW: 15, iconH: 20 },
  ];

  const state = {
    open: false,
    sourceImg: null,
    sourceMime: 'image/jpeg',
    sourceName: 'cover.jpg',
    orientedCanvas: null,
    rotation: 0, // 0, 90, 180, 270
    flipH: false,
    flipV: false,
    zoom: 1,
    panX: 0,
    panY: 0,
    crop: { x: 0, y: 0, w: 100, h: 100 },
    presetKey: 'free',
    aspectLocked: false,
    lockedRatio: 1,
    viewW: 320,
    viewH: 320,
    baseScale: 1,
    scale: 1,
    imgLeft: 0,
    imgTop: 0,
    drawW: 100,
    drawH: 100,
    pointers: new Map(),
    drag: null,
    pinchStart: null,
    onApply: null,
    onCancel: null,
    sourceObjectUrl: '',
    resizeObserver: null,
    exporting: false,
  };

  function el(id) {
    return document.getElementById(id);
  }

  function revokeTempUrl() {
    if (state.sourceObjectUrl) {
      try {
        URL.revokeObjectURL(state.sourceObjectUrl);
      } catch {
        // Ignore
      }
      state.sourceObjectUrl = '';
    }
  }

  function buildOrientedCanvas() {
    const img = state.sourceImg;
    if (!img) return;
    const sw = img.naturalWidth || img.width;
    const sh = img.naturalHeight || img.height;
    const rotated = state.rotation === 90 || state.rotation === 270;
    const ow = rotated ? sh : sw;
    const oh = rotated ? sw : sh;

    const canvas = document.createElement('canvas');
    canvas.width = ow;
    canvas.height = oh;
    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.translate(ow / 2, oh / 2);
    ctx.rotate((state.rotation * Math.PI) / 180);
    ctx.scale(state.flipH ? -1 : 1, state.flipV ? -1 : 1);
    ctx.drawImage(img, -sw / 2, -sh / 2, sw, sh);
    ctx.restore();
    state.orientedCanvas = canvas;
  }

  function getOrientedSize() {
    if (!state.orientedCanvas) return { w: 1, h: 1 };
    return { w: state.orientedCanvas.width, h: state.orientedCanvas.height };
  }

  function getMinCropSize(ow, oh) {
    return Math.max(16, Math.min(ow, oh, Math.round(Math.min(ow, oh) * 0.08)));
  }

  function clampCropRect() {
    const { w: ow, h: oh } = getOrientedSize();
    const minSz = getMinCropSize(ow, oh);
    if (state.crop.w > ow) state.crop.w = ow;
    if (state.crop.h > oh) state.crop.h = oh;
    if (state.crop.w < minSz) state.crop.w = Math.min(minSz, ow);
    if (state.crop.h < minSz) state.crop.h = Math.min(minSz, oh);
    if (state.crop.x < 0) state.crop.x = 0;
    if (state.crop.y < 0) state.crop.y = 0;
    if (state.crop.x + state.crop.w > ow) state.crop.x = Math.max(0, ow - state.crop.w);
    if (state.crop.y + state.crop.h > oh) state.crop.y = Math.max(0, oh - state.crop.h);
  }

  function fitCropFull() {
    const { w: ow, h: oh } = getOrientedSize();
    state.crop = { x: 0, y: 0, w: ow, h: oh };
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    if (state.aspectLocked) {
      state.lockedRatio = ow / oh;
    }
    syncZoomUi();
  }

  function fitCropToRatio(ratio) {
    const { w: ow, h: oh } = getOrientedSize();
    if (!ratio || !Number.isFinite(ratio) || ratio <= 0) {
      state.presetKey = 'free';
      state.aspectLocked = false;
      syncPresetUi();
      syncLockUi();
      render();
      return;
    }
    let cw = ow;
    let ch = ow / ratio;
    if (ch > oh) {
      ch = oh;
      cw = oh * ratio;
    }
    state.crop = {
      x: (ow - cw) / 2,
      y: (oh - ch) / 2,
      w: cw,
      h: ch,
    };
    state.lockedRatio = ratio;
    state.aspectLocked = true;
    state.panX = 0;
    state.panY = 0;
    syncLockUi();
    render();
  }

  function computeLayout() {
    const { w: ow, h: oh } = getOrientedSize();
    const availW = Math.max(40, state.viewW - STAGE_PAD * 2);
    const availH = Math.max(40, state.viewH - STAGE_PAD * 2);
    state.baseScale = Math.min(availW / ow, availH / oh);
    state.scale = state.baseScale * state.zoom;
    state.drawW = ow * state.scale;
    state.drawH = oh * state.scale;

    const maxPanX = state.drawW > state.viewW ? (state.drawW - state.viewW) / 2 + STAGE_PAD : 0;
    const maxPanY = state.drawH > state.viewH ? (state.drawH - state.viewH) / 2 + STAGE_PAD : 0;
    state.panX = Math.max(-maxPanX, Math.min(maxPanX, state.panX));
    state.panY = Math.max(-maxPanY, Math.min(maxPanY, state.panY));

    state.imgLeft = state.viewW / 2 - state.drawW / 2 + state.panX;
    state.imgTop = state.viewH / 2 - state.drawH / 2 + state.panY;
  }

  function imageToScreen(ix, iy) {
    return {
      x: state.imgLeft + ix * state.scale,
      y: state.imgTop + iy * state.scale,
    };
  }

  function screenToImage(sx, sy) {
    return {
      x: (sx - state.imgLeft) / state.scale,
      y: (sy - state.imgTop) / state.scale,
    };
  }

  function getOutputDimensions() {
    let sw = Math.max(1, Math.round(state.crop.w));
    let sh = Math.max(1, Math.round(state.crop.h));
    const maxEdge = Math.max(sw, sh);
    if (maxEdge > MAX_EXPORT_EDGE) {
      const factor = MAX_EXPORT_EDGE / maxEdge;
      sw = Math.max(1, Math.round(sw * factor));
      sh = Math.max(1, Math.round(sh * factor));
    }
    return { width: sw, height: sh };
  }

  function updateDimsReadout() {
    const out = getOutputDimensions();
    const dimsEl = el('crop-dims-label');
    if (dimsEl) {
      dimsEl.textContent = out.width + ' × ' + out.height + ' px';
    }
  }

  function syncZoomUi() {
    const slider = el('crop-zoom-slider');
    const pct = Math.round(state.zoom * 100);
    if (slider) slider.value = String(pct);
    const pctEl = el('crop-zoom-value');
    if (pctEl) pctEl.textContent = pct + '%';
  }

  function syncLockUi() {
    const btn = el('crop-lock-btn');
    if (!btn) return;
    btn.classList.toggle('is-active', state.aspectLocked);
    btn.setAttribute('aria-pressed', state.aspectLocked ? 'true' : 'false');
  }

  function syncPresetUi() {
    const strip = el('crop-presets');
    if (!strip) return;
    strip.querySelectorAll('.crop-preset-btn').forEach((btn) => {
      const active = btn.getAttribute('data-preset') === state.presetKey;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function resizeCanvas() {
    const stage = el('crop-stage');
    const canvas = el('crop-canvas');
    if (!stage || !canvas) return;
    const rect = stage.getBoundingClientRect();
    const w = Math.max(100, Math.floor(rect.width));
    const h = Math.max(120, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    state.viewW = w;
    state.viewH = h;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    render();
  }

  function render() {
    const canvas = el('crop-canvas');
    if (!canvas || !state.orientedCanvas) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, state.viewW, state.viewH);

    computeLayout();

    // Subtle checkerboard backdrop behind transparent PNG areas
    ctx.fillStyle = '#070405';
    ctx.fillRect(0, 0, state.viewW, state.viewH);

    ctx.drawImage(
      state.orientedCanvas,
      state.imgLeft,
      state.imgTop,
      state.drawW,
      state.drawH
    );

    const tl = imageToScreen(state.crop.x, state.crop.y);
    const br = imageToScreen(state.crop.x + state.crop.w, state.crop.y + state.crop.h);
    const cx = tl.x;
    const cy = tl.y;
    const cw = Math.max(1, br.x - tl.x);
    const ch = Math.max(1, br.y - tl.y);

    // Dim area outside the crop box
    ctx.fillStyle = 'rgba(0, 0, 0, 0.62)';
    // Top
    ctx.fillRect(0, 0, state.viewW, Math.max(0, cy));
    // Bottom
    ctx.fillRect(0, cy + ch, state.viewW, Math.max(0, state.viewH - (cy + ch)));
    // Left
    ctx.fillRect(0, cy, Math.max(0, cx), ch);
    // Right
    ctx.fillRect(cx + cw, cy, Math.max(0, state.viewW - (cx + cw)), ch);

    // Rule-of-thirds 3x3 grid lines
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx + cw / 3, cy);
    ctx.lineTo(cx + cw / 3, cy + ch);
    ctx.moveTo(cx + (cw * 2) / 3, cy);
    ctx.lineTo(cx + (cw * 2) / 3, cy + ch);
    ctx.moveTo(cx, cy + ch / 3);
    ctx.lineTo(cx + cw, cy + ch / 3);
    ctx.moveTo(cx, cy + (ch * 2) / 3);
    ctx.lineTo(cx + cw, cy + (ch * 2) / 3);
    ctx.stroke();

    // Crisp outer border frame
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.strokeRect(cx, cy, cw, ch);

    // L-shaped corner accents + circular grab handles matching PixelLab style
    const corners = [
      { x: cx, y: cy, sx: 1, sy: 1 },
      { x: cx + cw, y: cy, sx: -1, sy: 1 },
      { x: cx, y: cy + ch, sx: 1, sy: -1 },
      { x: cx + cw, y: cy + ch, sx: -1, sy: -1 },
    ];
    const arm = Math.min(20, Math.max(10, Math.min(cw, ch) * 0.22));
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    for (const c of corners) {
      ctx.moveTo(c.x, c.y + c.sy * arm);
      ctx.lineTo(c.x, c.y);
      ctx.lineTo(c.x + c.sx * arm, c.y);
    }
    ctx.stroke();

    for (const c of corners) {
      ctx.beginPath();
      ctx.arc(c.x, c.y, 7.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#0a0708';
      ctx.stroke();
    }

    updateDimsReadout();
  }

  function hitTestCorner(sx, sy) {
    const tl = imageToScreen(state.crop.x, state.crop.y);
    const br = imageToScreen(state.crop.x + state.crop.w, state.crop.y + state.crop.h);
    const pts = [
      { name: 'nw', x: tl.x, y: tl.y },
      { name: 'ne', x: br.x, y: tl.y },
      { name: 'sw', x: tl.x, y: br.y },
      { name: 'se', x: br.x, y: br.y },
    ];
    let best = null;
    let bestDist = HANDLE_HIT_RADIUS;
    for (const p of pts) {
      const d = Math.hypot(sx - p.x, sy - p.y);
      if (d <= bestDist) {
        bestDist = d;
        best = p.name;
      }
    }
    return best;
  }

  function isInsideCrop(sx, sy) {
    const tl = imageToScreen(state.crop.x, state.crop.y);
    const br = imageToScreen(state.crop.x + state.crop.w, state.crop.y + state.crop.h);
    return sx >= tl.x && sx <= br.x && sy >= tl.y && sy <= br.y;
  }

  function getCanvasCoords(evt) {
    const canvas = el('crop-canvas');
    const rect = canvas.getBoundingClientRect();
    return {
      x: evt.clientX - rect.left,
      y: evt.clientY - rect.top,
    };
  }

  function applyCornerDrag(corner, imgX, imgY) {
    const { w: ow, h: oh } = getOrientedSize();
    const minSz = getMinCropSize(ow, oh);
    const orig = state.drag.origCrop;

    // Anchor opposite corner
    const ax = corner.includes('w') ? orig.x + orig.w : orig.x;
    const ay = corner.includes('n') ? orig.y + orig.h : orig.y;
    const dirX = corner.includes('w') ? -1 : 1;
    const dirY = corner.includes('n') ? -1 : 1;

    const maxW = dirX > 0 ? ow - ax : ax;
    const maxH = dirY > 0 ? oh - ay : ay;

    let nw = (imgX - ax) * dirX;
    let nh = (imgY - ay) * dirY;

    if (!state.aspectLocked) {
      nw = Math.max(Math.min(minSz, maxW), Math.min(maxW, nw));
      nh = Math.max(Math.min(minSz, maxH), Math.min(maxH, nh));
    } else {
      const ratio = state.lockedRatio > 0 ? state.lockedRatio : orig.w / Math.max(1, orig.h);
      nw = Math.max(minSz, nw);
      nh = Math.max(minSz, nh);
      if (nw / nh > ratio) {
        nh = nw / ratio;
      } else {
        nw = nh * ratio;
      }
      if (nw > maxW) {
        nw = maxW;
        nh = nw / ratio;
      }
      if (nh > maxH) {
        nh = maxH;
        nw = nh * ratio;
      }
      if (nw < minSz && maxW >= minSz) {
        const candidateH = minSz / ratio;
        if (candidateH <= maxH) {
          nw = minSz;
          nh = candidateH;
        }
      }
      if (nh < minSz && maxH >= minSz) {
        const candidateW = minSz * ratio;
        if (candidateW <= maxW) {
          nh = minSz;
          nw = candidateW;
        }
      }
    }

    const x = dirX > 0 ? ax : ax - nw;
    const y = dirY > 0 ? ay : ay - nh;
    state.crop = { x, y, w: nw, h: nh };
    clampCropRect();
  }

  function onPointerDown(evt) {
    if (!state.open || !state.orientedCanvas) return;
    const canvas = el('crop-canvas');
    if (canvas && canvas.setPointerCapture) {
      try {
        canvas.setPointerCapture(evt.pointerId);
      } catch {
        // Ignore
      }
    }
    const pt = getCanvasCoords(evt);
    state.pointers.set(evt.pointerId, pt);

    if (state.pointers.size === 2) {
      const arr = Array.from(state.pointers.values());
      const dist = Math.max(10, Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y));
      state.pinchStart = { dist, zoom: state.zoom };
      state.drag = null;
      return;
    }

    if (state.pointers.size === 1) {
      const corner = hitTestCorner(pt.x, pt.y);
      if (corner) {
        state.drag = {
          mode: 'resize',
          corner,
          startPt: pt,
          origCrop: { ...state.crop },
        };
      } else if (isInsideCrop(pt.x, pt.y)) {
        state.drag = {
          mode: 'move',
          startPt: pt,
          origCrop: { ...state.crop },
        };
      } else if (state.zoom > 1.01) {
        state.drag = {
          mode: 'pan',
          startPt: pt,
          origPanX: state.panX,
          origPanY: state.panY,
        };
      } else {
        state.drag = null;
      }
    }
  }

  function onPointerMove(evt) {
    if (!state.open || !state.orientedCanvas) return;
    const pt = getCanvasCoords(evt);
    if (!state.pointers.has(evt.pointerId)) return;
    state.pointers.set(evt.pointerId, pt);

    if (state.pointers.size === 2 && state.pinchStart) {
      const arr = Array.from(state.pointers.values());
      const dist = Math.max(10, Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y));
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.pinchStart.zoom * (dist / state.pinchStart.dist)));
      state.zoom = nextZoom;
      syncZoomUi();
      render();
      return;
    }

    if (!state.drag) return;

    if (state.drag.mode === 'resize') {
      const imgPt = screenToImage(pt.x, pt.y);
      applyCornerDrag(state.drag.corner, imgPt.x, imgPt.y);
      render();
    } else if (state.drag.mode === 'move') {
      const dx = (pt.x - state.drag.startPt.x) / state.scale;
      const dy = (pt.y - state.drag.startPt.y) / state.scale;
      state.crop.x = state.drag.origCrop.x + dx;
      state.crop.y = state.drag.origCrop.y + dy;
      clampCropRect();
      render();
    } else if (state.drag.mode === 'pan') {
      state.panX = state.drag.origPanX + (pt.x - state.drag.startPt.x);
      state.panY = state.drag.origPanY + (pt.y - state.drag.startPt.y);
      render();
    }
  }

  function onPointerUp(evt) {
    state.pointers.delete(evt.pointerId);
    if (state.pointers.size < 2) state.pinchStart = null;
    if (state.pointers.size === 0) state.drag = null;
  }

  function onWheel(evt) {
    if (!state.open) return;
    evt.preventDefault();
    const delta = evt.deltaY < 0 ? 0.12 : -0.12;
    state.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number((state.zoom + delta).toFixed(3))));
    if (state.zoom <= 1) {
      state.panX = 0;
      state.panY = 0;
    }
    syncZoomUi();
    render();
  }

  function setZoom(next) {
    state.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
    if (state.zoom <= 1) {
      state.panX = 0;
      state.panY = 0;
    }
    syncZoomUi();
    render();
  }

  function rotateBy(deg) {
    state.rotation = ((state.rotation + deg) % 360 + 360) % 360;
    buildOrientedCanvas();
    const preset = PRESETS.find((p) => p.key === state.presetKey);
    state.panX = 0;
    state.panY = 0;
    if (preset && preset.ratio) {
      fitCropToRatio(preset.ratio);
    } else {
      const { w: ow, h: oh } = getOrientedSize();
      state.crop = { x: 0, y: 0, w: ow, h: oh };
      render();
    }
  }

  function flipAxis(axis) {
    const { w: ow, h: oh } = getOrientedSize();
    if (axis === 'h') {
      state.flipH = !state.flipH;
      state.crop.x = Math.max(0, ow - state.crop.x - state.crop.w);
    } else {
      state.flipV = !state.flipV;
      state.crop.y = Math.max(0, oh - state.crop.y - state.crop.h);
    }
    buildOrientedCanvas();
    render();
  }

  function canvasToBlob(canvas, mime, quality) {
    return new Promise((resolve) => {
      canvas.toBlob((blob) => resolve(blob), mime, quality);
    });
  }

  async function applyCrop() {
    if (!state.open || !state.orientedCanvas || state.exporting) return;
    state.exporting = true;
    const applyBtn = el('crop-apply-btn');
    if (applyBtn) {
      applyBtn.disabled = true;
      applyBtn.textContent = 'Applying...';
    }
    try {
      const sx = Math.max(0, Math.round(state.crop.x));
      const sy = Math.max(0, Math.round(state.crop.y));
      const sw = Math.max(1, Math.min(state.orientedCanvas.width - sx, Math.round(state.crop.w)));
      const sh = Math.max(1, Math.min(state.orientedCanvas.height - sy, Math.round(state.crop.h)));
      const out = getOutputDimensions();

      const outCanvas = document.createElement('canvas');
      outCanvas.width = out.width;
      outCanvas.height = out.height;
      const ctx = outCanvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(state.orientedCanvas, sx, sy, sw, sh, 0, 0, out.width, out.height);

      const isPng = /image\/png/i.test(state.sourceMime || '');
      let blob = isPng
        ? await canvasToBlob(outCanvas, 'image/png', 1)
        : await canvasToBlob(outCanvas, 'image/jpeg', 0.92);
      let outMime = isPng ? 'image/png' : 'image/jpeg';
      let ext = isPng ? '.png' : '.jpg';

      if (blob && blob.size > MAX_EXPORT_BYTES) {
        outMime = 'image/jpeg';
        ext = '.jpg';
        for (const q of [0.88, 0.78, 0.68, 0.56]) {
          blob = await canvasToBlob(outCanvas, 'image/jpeg', q);
          if (blob && blob.size <= MAX_EXPORT_BYTES) break;
        }
      }

      if (!blob) {
        throw new Error('Could not export cropped image.');
      }

      const baseName = String(state.sourceName || 'cover').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9._-]/g, '_') || 'cover';
      const file = new File([blob], baseName + '-cropped' + ext, { type: outMime });
      const callback = state.onApply;
      closeEditor(false);
      if (typeof callback === 'function') {
        callback({
          file,
          width: out.width,
          height: out.height,
          previewUrl: URL.createObjectURL(blob),
        });
      }
    } catch {
      const errEl = el('crop-error');
      if (errEl) {
        errEl.textContent = 'Could not process this image. Try another photo.';
        errEl.className = 'banner banner-err is-visible';
      }
    } finally {
      state.exporting = false;
      if (applyBtn) {
        applyBtn.disabled = false;
        applyBtn.textContent = 'Apply';
      }
    }
  }

  function closeEditor(triggerCancel) {
    const onCancel = state.onCancel;
    state.open = false;
    state.drag = null;
    state.pointers.clear();
    state.pinchStart = null;
    state.sourceImg = null;
    state.orientedCanvas = null;
    state.onApply = null;
    state.onCancel = null;
    revokeTempUrl();

    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }
    const modal = el('crop-modal');
    if (modal) modal.hidden = true;
    const errEl = el('crop-error');
    if (errEl) {
      errEl.textContent = '';
      errEl.className = 'banner';
    }
    if (triggerCancel && typeof onCancel === 'function') {
      onCancel();
    }
  }

  function buildPresetsStrip() {
    const strip = el('crop-presets');
    if (!strip || strip.children.length > 0) return;
    PRESETS.forEach((p) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crop-preset-btn';
      btn.setAttribute('data-preset', p.key);
      btn.setAttribute('aria-pressed', p.key === 'free' ? 'true' : 'false');

      const box = document.createElement('span');
      box.className = 'crop-preset-frame';
      const rect = document.createElement('span');
      rect.className = 'crop-preset-rect' + (p.ratio === null ? ' is-free' : '');
      rect.style.width = p.iconW + 'px';
      rect.style.height = p.iconH + 'px';
      box.appendChild(rect);

      const label = document.createElement('span');
      label.className = 'crop-preset-label mono';
      label.textContent = p.label;

      btn.appendChild(box);
      btn.appendChild(label);
      btn.addEventListener('click', () => {
        state.presetKey = p.key;
        syncPresetUi();
        if (p.ratio === null) {
          state.aspectLocked = false;
          syncLockUi();
          render();
        } else {
          fitCropToRatio(p.ratio);
        }
      });
      strip.appendChild(btn);
    });
  }

  let wired = false;
  function wireControlsOnce() {
    if (wired) return;
    wired = true;

    buildPresetsStrip();

    const canvas = el('crop-canvas');
    if (canvas) {
      canvas.addEventListener('pointerdown', onPointerDown);
      canvas.addEventListener('pointermove', onPointerMove);
      canvas.addEventListener('pointerup', onPointerUp);
      canvas.addEventListener('pointercancel', onPointerUp);
      canvas.addEventListener('wheel', onWheel, { passive: false });
    }

    el('crop-zoom-out')?.addEventListener('click', () => setZoom(state.zoom - 0.2));
    el('crop-zoom-in')?.addEventListener('click', () => setZoom(state.zoom + 0.2));
    el('crop-zoom-slider')?.addEventListener('input', (e) => {
      const val = Number(e.target.value) || 100;
      setZoom(val / 100);
    });

    el('crop-rot-left')?.addEventListener('click', () => rotateBy(-90));
    el('crop-rot-right')?.addEventListener('click', () => rotateBy(90));
    el('crop-fit-btn')?.addEventListener('click', () => {
      state.presetKey = 'free';
      state.aspectLocked = false;
      fitCropFull();
      syncPresetUi();
      syncLockUi();
      render();
    });
    el('crop-lock-btn')?.addEventListener('click', () => {
      state.aspectLocked = !state.aspectLocked;
      if (state.aspectLocked) {
        state.lockedRatio = state.crop.w / Math.max(1, state.crop.h);
      } else {
        state.presetKey = 'free';
        syncPresetUi();
      }
      syncLockUi();
      render();
    });
    el('crop-flip-h')?.addEventListener('click', () => flipAxis('h'));
    el('crop-flip-v')?.addEventListener('click', () => flipAxis('v'));

    el('crop-cancel-btn')?.addEventListener('click', () => closeEditor(true));
    el('crop-close-x')?.addEventListener('click', () => closeEditor(true));
    el('crop-apply-btn')?.addEventListener('click', applyCrop);
    el('crop-modal')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeEditor(true);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.open) {
        e.stopPropagation();
        closeEditor(true);
      }
    });
  }

  function loadImageFromSource(source) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not load image for cropping.'));
      if (source instanceof File || source instanceof Blob) {
        const tempUrl = URL.createObjectURL(source);
        state.sourceObjectUrl = tempUrl;
        img.src = tempUrl;
      } else {
        img.crossOrigin = 'anonymous';
        img.src = String(source);
      }
    });
  }

  async function openCropper(options) {
    wireControlsOnce();
    const modal = el('crop-modal');
    if (!modal || !options || !options.source) return;

    revokeTempUrl();
    const errEl = el('crop-error');
    if (errEl) {
      errEl.textContent = '';
      errEl.className = 'banner';
    }

    state.sourceMime = options.mime || (options.source instanceof File ? options.source.type : 'image/jpeg') || 'image/jpeg';
    state.sourceName = options.fileName || (options.source instanceof File ? options.source.name : 'cover.jpg') || 'cover.jpg';
    state.onApply = options.onApply || null;
    state.onCancel = options.onCancel || null;

    try {
      const img = await loadImageFromSource(options.source);
      state.sourceImg = img;
      state.rotation = 0;
      state.flipH = false;
      state.flipV = false;
      state.presetKey = 'free';
      state.aspectLocked = false;
      state.zoom = 1;
      state.panX = 0;
      state.panY = 0;
      state.pointers.clear();
      state.drag = null;
      state.pinchStart = null;

      buildOrientedCanvas();
      fitCropFull();
      syncPresetUi();
      syncLockUi();
      syncZoomUi();

      state.open = true;
      modal.hidden = false;

      requestAnimationFrame(() => {
        resizeCanvas();
        const stage = el('crop-stage');
        if (stage && typeof ResizeObserver === 'function') {
          if (state.resizeObserver) state.resizeObserver.disconnect();
          state.resizeObserver = new ResizeObserver(() => {
            if (state.open) resizeCanvas();
          });
          state.resizeObserver.observe(stage);
        }
      });
    } catch {
      revokeTempUrl();
      if (typeof options.onError === 'function') {
        options.onError('Could not load this image for editing.');
      }
    }
  }

  window.DarkRedCropper = {
    open: openCropper,
    close: () => closeEditor(false),
    isOpen: () => state.open,
  };
})();
