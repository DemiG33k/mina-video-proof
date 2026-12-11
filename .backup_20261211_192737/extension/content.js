function computeDHashFromImageData(data) {
  const gray = new Uint8Array(72);
  for (let i = 0; i < 72; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    gray[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }

  let hash = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      if (gray[y * 9 + x] > gray[y * 9 + x + 1]) {
        hash |= 1n << BigInt(y * 8 + x);
      }
    }
  }
  return hash.toString();
}

function computeTwoStepRegionDHash(source, sx, sy, sw, sh) {
  const midCanvas = document.createElement('canvas');
  midCanvas.width = 36;
  midCanvas.height = 32;
  const midCtx = midCanvas.getContext('2d');
  midCtx.imageSmoothingEnabled = true;
  midCtx.imageSmoothingQuality = 'high';
  midCtx.drawImage(source, sx, sy, sw, sh, 0, 0, 36, 32);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = 9;
  outCanvas.height = 8;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';
  outCtx.drawImage(midCanvas, 0, 0, 36, 32, 0, 0, 9, 8);

  return computeDHashFromImageData(outCtx.getImageData(0, 0, 9, 8).data);
}

function extractTiledFingerprint(video) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;

  // Legacy single-step 9x8 hash for backward compatibility with older manifest entries
  const legacyCanvas = document.createElement('canvas');
  legacyCanvas.width = 9;
  legacyCanvas.height = 8;
  const legacyCtx = legacyCanvas.getContext('2d', { willReadFrequently: true });
  legacyCtx.drawImage(video, 0, 0, 9, 8);
  const legacyDHash = computeDHashFromImageData(legacyCtx.getImageData(0, 0, 9, 8).data);

  // Two-step 36x32 -> 9x8 full frame + 3x3 spatial tiles
  const full = computeTwoStepRegionDHash(video, 0, 0, vw, vh);
  const tiles = [];
  const tileW = vw / 3;
  const tileH = vh / 3;

  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      tiles.push(computeTwoStepRegionDHash(video, col * tileW, row * tileH, tileW, tileH));
    }
  }

  return { legacyDHash, frameSample: { full, tiles } };
}

function findPrimaryVideo() {
  const videos = Array.from(document.querySelectorAll('video')).filter(
    (v) => v.readyState >= 2 && v.videoWidth > 0
  );
  if (!videos.length) return null;
  videos.sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return rb.width * rb.height - ra.width * ra.height;
  });
  return videos[0];
}

function showOverlayBadge(video, authentic, text) {
  const parent = video.parentElement;
  if (!parent) return;

  if (getComputedStyle(parent).position === 'static') {
    parent.style.position = 'relative';
  }

  let badge = parent.querySelector('#mina-zk-video-badge');
  if (!badge) {
    badge = document.createElement('div');
    badge.id = 'mina-zk-video-badge';
    Object.assign(badge.style, {
      position: 'absolute',
      top: '12px',
      right: '12px',
      zIndex: '2147483647',
      padding: '6px 12px',
      borderRadius: '6px',
      fontFamily: 'system-ui, sans-serif',
      fontSize: '12px',
      fontWeight: '700',
      color: '#ffffff',
      boxShadow: '0 2px 8px rgba(0,0,0,0.45)',
      pointerEvents: 'none',
    });
    parent.appendChild(badge);
  }

  badge.style.visibility = 'visible';
  badge.style.background = authentic ? '#1a7f37' : '#cf222e';
  badge.textContent = text;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'SAMPLE_FRAME') {
    const video = findPrimaryVideo();
    if (!video) {
      sendResponse({
        error: 'No active <video> element found on this page.',
        videoTagCount: document.querySelectorAll('video').length,
        pageUrl: window.location.href,
      });
      return true;
    }

    const rect = video.getBoundingClientRect();
    const meta = {
      pageUrl: window.location.href,
      videoSrc: video.currentSrc || video.src || 'inline',
      paused: video.paused,
      readyState: video.readyState,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      resolution: `${video.videoWidth}x${video.videoHeight}`,
      currentTime: Number(video.currentTime.toFixed(3)),
      duration: Number.isFinite(video.duration) ? Number(video.duration.toFixed(3)) : null,
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      dpr: window.devicePixelRatio || 1,
    };

    try {
      const { legacyDHash, frameSample } = extractTiledFingerprint(video);
      sendResponse({ dHash: legacyDHash, frameSample, ...meta });
    } catch (corsErr) {
      const badge = document.getElementById('mina-zk-video-badge');
      if (badge) badge.style.visibility = 'hidden';
      sendResponse({ tainted: true, corsMessage: corsErr?.message, ...meta });
    }
    return true;
  }

  if (msg.type === 'RENDER_BADGE') {
    const video = findPrimaryVideo();
    if (video) {
      showOverlayBadge(video, msg.authentic, msg.text);
    }
    sendResponse({ ok: true });
    return true;
  }
});
