const piUrlInput = document.getElementById('piUrl');
const verifyOnceBtn = document.getElementById('verifyOnceBtn');
const watchBtn = document.getElementById('watchBtn');
const copyLogBtn = document.getElementById('copyLogBtn');
const statusBox = document.getElementById('statusBox');
const detailsEl = document.getElementById('details');

let watchTimer = null;
let lastReportJson = '';
let lastWatchedTime = -1;

chrome.storage.local.get({ piApiUrl: 'http://192.168.0.65:3002' }, ({ piApiUrl }) => {
  piUrlInput.value = piApiUrl;
});

piUrlInput.onchange = () => {
  chrome.storage.local.set({ piApiUrl: piUrlInput.value.trim() });
};

copyLogBtn.onclick = async () => {
  if (!lastReportJson) return;
  await navigator.clipboard.writeText(lastReportJson);
  copyLogBtn.textContent = 'Copied to Clipboard!';
  setTimeout(() => (copyLogBtn.textContent = 'Copy Full Debug Report'), 2000);
};

function computeDHashFromImageData(data) {
  const gray = new Uint8Array(72);
  for (let i = 0; i < 72; i++) {
    gray[i] = Math.round(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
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

async function captureTaintedVideoFrame(rect, dpr, videoWidth, videoHeight) {
  const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: 'png' });
  const img = new Image();
  img.src = dataUrl;
  await new Promise((r) => (img.onload = r));

  // Exclude black letterbox/pillarbox bars inside object-fit:contain video elements
  let sx = rect.x;
  let sy = rect.y;
  let sw = rect.width;
  let sh = rect.height;
  if (videoWidth > 0 && videoHeight > 0 && rect.width > 0 && rect.height > 0) {
    const elemRatio = rect.width / rect.height;
    const vidRatio = videoWidth / videoHeight;
    if (elemRatio > vidRatio) {
      sw = rect.height * vidRatio;
      sx = rect.x + (rect.width - sw) / 2;
    } else {
      sh = rect.width / vidRatio;
      sy = rect.y + (rect.height - sh) / 2;
    }
  }

  const px = sx * dpr;
  const py = sy * dpr;
  const pw = sw * dpr;
  const ph = sh * dpr;

  // Legacy single-step 9x8 hash
  const legacyCanvas = document.createElement('canvas');
  legacyCanvas.width = 9;
  legacyCanvas.height = 8;
  const legacyCtx = legacyCanvas.getContext('2d');
  legacyCtx.drawImage(img, px, py, pw, ph, 0, 0, 9, 8);
  const legacyDHash = computeDHashFromImageData(legacyCtx.getImageData(0, 0, 9, 8).data);

  // Two-step 36x32 -> 9x8 full frame + 3x3 spatial tiles
  const full = computeTwoStepRegionDHash(img, px, py, pw, ph);
  const tiles = [];
  const tileW = pw / 3;
  const tileH = ph / 3;

  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      tiles.push(computeTwoStepRegionDHash(img, px + col * tileW, py + row * tileH, tileW, tileH));
    }
  }

  return { legacyDHash, frameSample: { full, tiles } };
}

async function runVerificationPass(isWatchTick = false) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;

    const sample = await chrome.tabs.sendMessage(tab.id, { type: 'SAMPLE_FRAME' });
    if (!sample || sample.error) {
      statusBox.className = 'status';
      statusBox.textContent = 'No video detected';
      lastReportJson = JSON.stringify(sample || { error: 'No response from content script' }, null, 2);
      detailsEl.textContent = lastReportJson;
      return;
    }

    if (isWatchTick) {
      if (sample.paused || (sample.duration && sample.currentTime >= sample.duration)) {
        return;
      }
      if (Math.abs(sample.currentTime - lastWatchedTime) < 0.2) {
        return;
      }
    }
    lastWatchedTime = sample.currentTime;

    let dHash = sample.dHash;
    let frameSample = sample.frameSample;
    let captureMode = 'Direct Canvas';

    if (sample.tainted) {
      const captured = await captureTaintedVideoFrame(
        sample.rect,
        sample.dpr,
        sample.videoWidth,
        sample.videoHeight
      );
      dHash = captured.legacyDHash;
      frameSample = captured.frameSample;
      captureMode = 'Cross-Origin Tab Crop';
    }

    if (BigInt(frameSample?.full ?? dHash) === 0n) {
      detailsEl.textContent = `Skipped solid-black frame at t=${sample.currentTime}s (dHash=0x0)`;
      return;
    }

    const result = await chrome.runtime.sendMessage({
      type: 'VERIFY_HASH',
      dHash,
      frameSample,
      captureMode,
      pageUrl: sample.pageUrl,
      videoSrc: sample.videoSrc,
      paused: sample.paused,
      currentTime: sample.currentTime,
      duration: sample.duration,
      resolution: sample.resolution,
    });

    if (result.error) {
      statusBox.className = 'status bad';
      statusBox.textContent = 'Verification Error';
      detailsEl.textContent = result.error;
      return;
    }

    lastReportJson = JSON.stringify(result.report, null, 2);
    console.log('[MinaVerifier]', result.report);

    if (result.authentic) {
      statusBox.className = 'status ok';
      const tileInfo =
        result.bestMatch.maxTileDistance !== null
          ? `, maxTile=${result.bestMatch.maxTileDistance}/64`
          : '';
      statusBox.textContent = `VERIFIED AUTHENTIC (${result.bestMatch.distance}/64 bit diff${tileInfo})`;
      await chrome.tabs.sendMessage(tab.id, {
        type: 'RENDER_BADGE',
        authentic: true,
        text: `MINA VERIFIED • ${result.bestMatch.fileName} (${result.bestMatch.distance}/64 bits)`,
      });
    } else {
      statusBox.className = 'status bad';
      statusBox.textContent = 'UNVERIFIED / TAMPERED';
      await chrome.tabs.sendMessage(tab.id, {
        type: 'RENDER_BADGE',
        authentic: false,
        text: 'MINA WARNING • UNVERIFIED OR TAMPERED VIDEO',
      });
    }

    const compLines = (result.report.videoComparisons || []).map(
      (v) =>
        `• ${v.fileName} [slot #${v.slotIndex}, onChain=${v.confirmedOnChain}, durMatch=${v.durationMatches} (${v.expectedDuration}s)]:\n` +
        `  sameSec(${v.sameSecIndex}s)=${v.sameSecDist}/64 | best(${v.bestSec}s)=${v.bestDist}/64` +
        (v.bestTileDists ? ` | tiles=[${v.bestTileDists.join(',')}]` : '')
    );

    detailsEl.textContent = [
      `Reason:      ${result.failureReason || 'PASSED'}`,
      `Video State: t=${sample.currentTime}s / ${sample.duration}s (paused=${sample.paused}, ${sample.resolution})`,
      `Capture:     ${captureMode}`,
      `Live dHash:  ${frameSample?.full ?? result.liveDHash}`,
      `Devnet Info: videoCount=${result.videoCount}, rootMatch=${result.rootMatchesDevnet}`,
      `Manifest:    ${result.report.manifestCount} video(s) in Pi data/videos.json`,
      ...compLines,
    ].join('\n');
  } catch (err) {
    statusBox.className = 'status bad';
    statusBox.textContent = 'Extension Error';
    detailsEl.textContent = err.message || String(err);
  }
}

verifyOnceBtn.onclick = () => runVerificationPass(false);

watchBtn.onclick = () => {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
    watchBtn.textContent = 'Start Live Watch';
    watchBtn.className = 'secondary';
    return;
  }
  lastWatchedTime = -1;
  runVerificationPass(false);
  watchTimer = setInterval(() => runVerificationPass(true), 1000);
  watchBtn.textContent = 'Stop Live Watch';
  watchBtn.className = 'stop';
};
