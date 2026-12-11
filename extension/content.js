(() => {
  const DCT_SIZE = 32, DCT_LOW = 8;
  const COS_TABLE = new Float64Array(DCT_LOW * DCT_SIZE);
  for (let u = 0; u < DCT_LOW; u++)
    for (let x = 0; x < DCT_SIZE; x++)
      COS_TABLE[u * DCT_SIZE + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * DCT_SIZE));

  const QUAD_SIZE = 16, QUAD_LOW = 4;
  const QUAD_COS = new Float64Array(QUAD_LOW * QUAD_SIZE);
  for (let u = 0; u < QUAD_LOW; u++)
    for (let x = 0; x < QUAD_SIZE; x++)
      QUAD_COS[u * QUAD_SIZE + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * QUAD_SIZE));

  function normalizeFrameTo64x64(rgba, width, height) {
    const fullLuma = new Float32Array(width * height);
    for (let i = 0, p = 0; i < fullLuma.length; i++, p += 4)
      fullLuma[i] = 0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0742 * rgba[p + 2];

    let top = 0, bottom = height - 1, left = 0, right = width - 1;
    while (top < height * 0.25) {
      let s = 0; for (let x = 0; x < width; x++) s += fullLuma[top * width + x];
      if (s / width >= 14) break; top++;
    }
    while (bottom > height * 0.75) {
      let s = 0; for (let x = 0; x < width; x++) s += fullLuma[bottom * width + x];
      if (s / width >= 14) break; bottom--;
    }
    while (left < width * 0.25) {
      let s = 0; for (let y = top; y <= bottom; y++) s += fullLuma[y * width + left];
      if (s / (bottom - top + 1) >= 14) break; left++;
    }
    while (right > width * 0.75) {
      let s = 0; for (let y = top; y <= bottom; y++) s += fullLuma[y * width + right];
      if (s / (bottom - top + 1) >= 14) break; right--;
    }

    const activeW = Math.max(16, right - left + 1), activeH = Math.max(16, bottom - top + 1);
    const cropX = left + Math.floor(activeW * 0.05), cropY = top + Math.floor(activeH * 0.05);
    const cropW = Math.max(16, Math.floor(activeW * 0.9)), cropH = Math.max(16, Math.floor(activeH * 0.9));
    const out = new Float32Array(4096), hist = new Uint32Array(256);

    for (let dy = 0; dy < 64; dy++) {
      const y0 = cropY + Math.floor((dy * cropH) / 64);
      const y1 = Math.max(y0 + 1, cropY + Math.floor(((dy + 1) * cropH) / 64));
      for (let dx = 0; dx < 64; dx++) {
        const x0 = cropX + Math.floor((dx * cropW) / 64);
        const x1 = Math.max(x0 + 1, cropX + Math.floor(((dx + 1) * cropW) / 64));
        let sum = 0, count = 0;
        for (let y = y0; y < y1; y++)
          for (let x = x0; x < x1; x++) { sum += fullLuma[y * width + x]; count++; }
        const val = sum / count;
        out[dy * 64 + dx] = val;
        hist[Math.min(255, Math.max(0, val | 0))]++;
      }
    }

    let acc = 0, p2 = 0, p98 = 255;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= 81) { p2 = i; break; } }
    acc = 0;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= 4014) { p98 = i; break; } }
    if (p98 - p2 < 18) return null; // Skip solid black/blank transition frames
    const span = Math.max(18, p98 - p2);
    for (let i = 0; i < 4096; i++) out[i] = Math.min(255, Math.max(0, ((out[i] - p2) * 255) / span));
    return out;
  }

  function downsample64ToN(grid64, n) {
    const out = new Float32Array(n * n), step = 64 / n;
    for (let dy = 0; dy < n; dy++) {
      const y0 = Math.floor(dy * step), y1 = Math.floor((dy + 1) * step);
      for (let dx = 0; dx < n; dx++) {
        const x0 = Math.floor(dx * step), x1 = Math.floor((dx + 1) * step);
        let sum = 0, cnt = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { sum += grid64[y * 64 + x]; cnt++; }
        out[dy * n + dx] = sum / cnt;
      }
    }
    return out;
  }

  function medianOf(arr) {
    const s = Float64Array.from(arr).sort(), m = s.length >> 1;
    return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
  }

  function bitsToHex(bits) {
    let hex = '';
    for (let i = 0; i < bits.length; i += 4)
      hex += ((bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3]).toString(16);
    return hex;
  }

  function computeFingerprint(grid64, prev) {
    const g32 = downsample64ToN(grid64, DCT_SIZE), temp = new Float64Array(DCT_LOW * DCT_SIZE);
    for (let y = 0; y < DCT_SIZE; y++)
      for (let u = 0; u < DCT_LOW; u++) {
        let sum = 0;
        for (let x = 0; x < DCT_SIZE; x++) sum += g32[y * DCT_SIZE + x] * COS_TABLE[u * DCT_SIZE + x];
        temp[u * DCT_SIZE + y] = sum;
      }

    const dctCoeffs = new Float64Array(64);
    for (let v = 0; v < DCT_LOW; v++)
      for (let u = 0; u < DCT_LOW; u++) {
        let sum = 0;
        for (let y = 0; y < DCT_SIZE; y++) sum += temp[u * DCT_SIZE + y] * COS_TABLE[v * DCT_SIZE + y];
        dctCoeffs[v * DCT_LOW + u] = sum;
      }

    const ac = dctCoeffs.slice(1), med = medianOf(ac);
    let madSum = 0;
    for (let i = 0; i < ac.length; i++) madSum += Math.abs(ac[i] - med);
    const margin = (madSum / ac.length) * 0.15;

    const globalBits = new Uint8Array(64), stabilityBits = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
      const diff = dctCoeffs[i] - med;
      globalBits[i] = diff > 0 ? 1 : 0;
      stabilityBits[i] = Math.abs(diff) >= margin ? 1 : 0;
    }

    const quadBits = new Uint8Array(64);
    let qBitIdx = 0;
    for (let qy = 0; qy < 2; qy++) {
      for (let qx = 0; qx < 2; qx++) {
        const q16 = new Float32Array(QUAD_SIZE * QUAD_SIZE);
        for (let y = 0; y < QUAD_SIZE; y++)
          for (let x = 0; x < QUAD_SIZE; x++) {
            const sy = qy * 32 + y * 2, sx = qx * 32 + x * 2;
            q16[y * QUAD_SIZE + x] = 0.25 * (grid64[sy * 64 + sx] + grid64[sy * 64 + sx + 1] + grid64[(sy + 1) * 64 + sx] + grid64[(sy + 1) * 64 + sx + 1]);
          }
        const qTemp = new Float64Array(QUAD_LOW * QUAD_SIZE);
        for (let y = 0; y < QUAD_SIZE; y++)
          for (let u = 0; u < QUAD_LOW; u++) {
            let s = 0;
            for (let x = 0; x < QUAD_SIZE; x++) s += q16[y * QUAD_SIZE + x] * QUAD_COS[u * QUAD_SIZE + x];
            qTemp[u * QUAD_SIZE + y] = s;
          }
        const qCoeffs = new Float64Array(16);
        for (let v = 0; v < QUAD_LOW; v++)
          for (let u = 0; u < QUAD_LOW; u++) {
            let s = 0;
            for (let y = 0; y < QUAD_SIZE; y++) s += qTemp[u * QUAD_SIZE + y] * QUAD_COS[v * QUAD_SIZE + y];
            qCoeffs[v * QUAD_LOW + u] = s;
          }
        const qMed = medianOf(qCoeffs.slice(1));
        for (let i = 0; i < 16; i++) quadBits[qBitIdx++] = qCoeffs[i] > qMed ? 1 : 0;
      }
    }

    const tileBits = new Uint8Array(72);
    let tIdx = 0;
    for (let ty = 0; ty < 3; ty++)
      for (let tx = 0; tx < 3; tx++) {
        const xStart = Math.floor((tx * 64) / 3), yStart = Math.floor((ty * 64) / 3);
        for (let row = 0; row < 3; row++) {
          const y = yStart + 3 + row * 6;
          for (let col = 0; col < 3; col++) {
            if (row === 2 && col === 2) continue;
            const xL = xStart + 2 + col * 5;
            tileBits[tIdx++] = grid64[y * 64 + xL] > grid64[y * 64 + xL + 5] ? 1 : 0;
          }
        }
      }

    const motionBits = new Uint8Array(32);
    if (prev) {
      const diffs = new Float64Array(32);
      let idx = 0;
      for (let by = 0; by < 4; by++)
        for (let bx = 0; bx < 8; bx++) {
          let dSum = 0;
          for (let y = by * 16; y < (by + 1) * 16; y += 2)
            for (let x = bx * 8; x < (bx + 1) * 8; x += 2)
              dSum += Math.abs(grid64[y * 64 + x] - prev[y * 64 + x]);
          diffs[idx++] = dSum;
        }
      const dMed = medianOf(diffs);
      for (let i = 0; i < 32; i++) motionBits[i] = diffs[i] > dMed ? 1 : 0;
    }

    return {
      globalDctHex: bitsToHex(globalBits),
      stabilityHex: bitsToHex(stabilityBits),
      quadDctHex: bitsToHex(quadBits),
      tileDhashHex: bitsToHex(tileBits),
      motionHex: bitsToHex(motionBits)
    };
  }

  let activeVideo = null, currentVideoId = null, readyVideoId = null, domObserver = null;
  let lastSampleWallMs = 0, lastSampleMediaMs = -1, prevGrid64 = null;
  let badgeHost = null, badgeShadow = null, badgeEl = null, detailEl = null;
  const sampleW = 160, sampleH = 90;
  const canvas = new OffscreenCanvas(sampleW, sampleH);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  function isContextAlive() {
    try { return Boolean(chrome.runtime && chrome.runtime.id); } catch (_) { return false; }
  }

  function cleanupOrphanedScript() {
    if (domObserver) { domObserver.disconnect(); domObserver = null; }
    if (badgeHost) { badgeHost.remove(); badgeHost = null; }
    activeVideo = null;
  }

  function safeSendMessage(msg, cb) {
    if (!isContextAlive()) { cleanupOrphanedScript(); return; }
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        try {
          if (chrome.runtime.lastError) return;
          if (cb && res) cb(res);
        } catch (_) { cleanupOrphanedScript(); }
      });
    } catch (_) { cleanupOrphanedScript(); }
  }

  function ensureBadge() {
    if (badgeEl) return;
    document.getElementById('mina-provenance-host')?.remove();
    badgeHost = document.createElement('div');
    badgeHost.id = 'mina-provenance-host';
    badgeHost.style.cssText = 'position:fixed;top:72px;right:20px;z-index:2147483647;pointer-events:auto;';
    document.documentElement.appendChild(badgeHost);
    badgeShadow = badgeHost.attachShadow({ mode: 'closed' });
    badgeShadow.innerHTML = `
      <style>
        .pill { font-family: system-ui, sans-serif; background: rgba(15,23,42,0.92); color: #f8fafc; border: 1px solid rgba(148,163,184,0.35); border-radius: 10px; padding: 8px 12px; font-size: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.4); min-width: 215px; }
        .header { display: flex; align-items: center; gap: 8px; font-weight: 700; }
        .dot { width: 9px; height: 9px; border-radius: 50%; background: #94a3b8; }
        .sub { margin-top: 4px; font-size: 11px; color: #cbd5e1; font-variant-numeric: tabular-nums; }
        .verified { border-color: #22c55e; } .verified .dot { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
        .tampered { border-color: #ef4444; } .tampered .dot { background: #ef4444; box-shadow: 0 0 8px #ef4444; }
        .degraded { border-color: #f59e0b; } .degraded .dot { background: #f59e0b; }
      </style>
      <div class="pill" id="pill">
        <div class="header"><span class="dot"></span><span id="title">MINA PROVENANCE: IDLE</span></div>
        <div class="sub" id="detail">Waiting for video stream...</div>
      </div>`;
    badgeEl = badgeShadow.getElementById('pill');
    detailEl = badgeShadow.getElementById('detail');
  }

  function updateBadge(res) {
    ensureBadge();
    const titleEl = badgeShadow.getElementById('title');
    badgeEl.className = 'pill';
    if (res.state === 'VERIFIED') { badgeEl.classList.add('verified'); titleEl.textContent = 'AUTHENTIC (MINA VERIFIED)'; }
    else if (res.state === 'TAMPERED') { badgeEl.classList.add('tampered'); titleEl.textContent = 'TAMPERED / ALTERED'; }
    else if (res.state === 'DEGRADED_STREAM') { badgeEl.classList.add('degraded'); titleEl.textContent = 'LOW RES / BUFFERING'; }
    else if (res.state === 'SUSPENDED') { badgeEl.classList.add('degraded'); titleEl.textContent = 'PAUSED / PLAYER NOTICE'; }
    else if (res.state === 'UNPROVED') { titleEl.textContent = 'NO MINA PROOF FOUND'; }
    else { titleEl.textContent = `CHECKING (${res.state || 'SYNC'})`; }

    if (res.telemetry) {
      const t = res.telemetry;
      detailEl.textContent = `dist=${t.weightedDist} | quad=${t.maxQuadDist} | Δt=${t.deltaMs}ms | ${t.res}`;
      window.__MINA_PROOF_DEBUG__ = res;
    } else if (res.reason) {
      detailEl.textContent = res.reason;
    }
  }

  function getYouTubeVideoId() {
    const url = new URL(window.location.href);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    if (url.pathname.startsWith('/shorts/')) return url.pathname.split('/')[2];
    return null;
  }

  function getPlayerInterruptionReason() {
    const p = document.querySelector('.html5-video-player');
    if (p && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting'))) {
      return 'Paused during YouTube ad';
    }
    for (const sel of ['yt-player-error-message-renderer', '#error-screen:not([hidden])', '.ytp-error', '.ytp-error-content-wrap-reason']) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const st = window.getComputedStyle(el);
      const rc = el.getBoundingClientRect();
      if (st.display !== 'none' && st.visibility !== 'hidden' && rc.width > 0 && rc.height > 0 && (el.textContent || '').trim()) {
        return 'Paused during YouTube player notice';
      }
    }
    return null;
  }

  function onVideoFrame(now, metadata) {
    if (!isContextAlive()) { cleanupOrphanedScript(); return; }
    if (!activeVideo || !document.contains(activeVideo)) return;
    activeVideo.requestVideoFrameCallback(onVideoFrame);

    const vid = getYouTubeVideoId();
    if (!vid) return;
    if (vid !== currentVideoId) {
      currentVideoId = vid;
      readyVideoId = null;
      lastSampleMediaMs = -1;
      prevGrid64 = null;
      updateBadge({ state: 'SYNCING', reason: 'New video detected, resetting...' });
      safeSendMessage({ type: 'LOAD_PROOF', videoId: vid }, (res) => {
        if (currentVideoId === vid) {
          readyVideoId = vid;
          updateBadge(res);
        }
      });
      return;
    }

        if (now - lastSampleWallMs < 95) return;
    const interruptReason = getPlayerInterruptionReason();
    if (interruptReason) { updateBadge({ state: 'SUSPENDED', reason: interruptReason }); return; }
    if (activeVideo.ended || activeVideo.seeking || activeVideo.paused || activeVideo.readyState < 3) return;
    if (!activeVideo.videoWidth || !activeVideo.videoHeight) return;
    if (metadata.width < 480 || metadata.height < 270) {
      updateBadge({ state: 'DEGRADED_STREAM', reason: `ABR stream too low (${metadata.width}x${metadata.height})` });
      return;
    }

    const mediaTimeMs = Math.round(metadata.mediaTime * 1000);
    const hasPrevGap = lastSampleMediaMs < 0 || Math.abs(mediaTimeMs - lastSampleMediaMs) > 350;
    lastSampleWallMs = now;
    lastSampleMediaMs = mediaTimeMs;

    try {
      ctx.drawImage(activeVideo, 0, 0, sampleW, sampleH);
      const imgData = ctx.getImageData(0, 0, sampleW, sampleH);
      const grid64 = normalizeFrameTo64x64(imgData.data, sampleW, sampleH);
      if (!grid64) return;
      const fingerprint = computeFingerprint(grid64, hasPrevGap ? null : prevGrid64);
      prevGrid64 = grid64;

      safeSendMessage({
        type: 'VERIFY_FRAME',
        videoId: currentVideoId,
        mediaTimeMs,
        width: metadata.width,
        height: metadata.height,
        durationMs: Math.round((activeVideo.duration || 0) * 1000),
        droppedFrames: activeVideo.getVideoPlaybackQuality?.().droppedVideoFrames || 0,
        fingerprint
      }, (res) => {
        if (currentVideoId === vid) updateBadge(res);
      });
    } catch (err) {
      updateBadge({ state: 'DEGRADED_STREAM', reason: err?.message || 'Canvas readback blocked' });
    }
  }

  function attachToVideo() {
    if (!isContextAlive()) { cleanupOrphanedScript(); return; }
    const video = document.querySelector('video.html5-main-video');
    if (!video || video === activeVideo) return;
    activeVideo = video;
    video.addEventListener('seeked', () => {
      lastSampleMediaMs = -1;
      prevGrid64 = null;
      if (currentVideoId) safeSendMessage({ type: 'RESET_WINDOW', videoId: currentVideoId });
    });
    video.addEventListener('pause', syncPlayerState);
    video.requestVideoFrameCallback(onVideoFrame);
  }

  const syncPlayerState = () => {
    attachToVideo();
    const reason = getPlayerInterruptionReason();
    if (reason) updateBadge({ state: 'SUSPENDED', reason });
  };
  window.addEventListener('yt-navigate-finish', () => { currentVideoId = null; syncPlayerState(); });
  domObserver = new MutationObserver(syncPlayerState);
  domObserver.observe(document.documentElement, { childList: true, subtree: true });
  attachToVideo();
})();
