const DEFAULT_PI_URL = 'http://192.168.0.65:3002';
const tabSessions = new Map();

function resetSessionState(session, videoId = null) {
  session.videoId = videoId;
  session.lockedVideoRoot = null;
  session.state = 'SYNCING';
  session.ringBuffer = [];
  session.lastMatchedIdx = -1;
  session.lastReport = { state: 'SYNCING', reason: 'Resetting for new video stream...' };
}

function getSession(tabId) {
  if (!tabSessions.has(tabId)) {
    const s = {
      videoId: null,
      registry: null,
      lastRegistryFetchMs: 0,
      lastFetchError: null,
      lockedVideoRoot: null,
      state: 'SYNCING',
      ringBuffer: [],
      lastMatchedIdx: -1,
      lastReport: null,
      lastLoggedState: null,
      lastDebugPostMs: 0
    };
    resetSessionState(s, null);
    tabSessions.set(tabId, s);
  }
  return tabSessions.get(tabId);
}

function postDebugReport(session, report) {
  const now = Date.now();
  const stateChanged = report.state !== session.lastLoggedState;
  if (!stateChanged && now - (session.lastDebugPostMs || 0) < 1000) return;
  session.lastLoggedState = report.state;
  session.lastDebugPostMs = now;
  chrome.storage.local.get({ piApiUrl: DEFAULT_PI_URL }, ({ piApiUrl }) => {
    const baseUrl = (piApiUrl || DEFAULT_PI_URL).trim().replace(/\/+$/, '');
    fetch(`${baseUrl}/api/debug-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: session.videoId,
        state: report.state,
        reason: report.reason || null,
        telemetry: report.telemetry || null
      })
    }).catch(() => {});
  });
}

function hexToBits(hex) {
  const bits = new Uint8Array(hex.length * 4);
  for (let i = 0; i < hex.length; i++) {
    const val = parseInt(hex[i], 16) || 0;
    bits[i * 4] = (val >> 3) & 1;
    bits[i * 4 + 1] = (val >> 2) & 1;
    bits[i * 4 + 2] = (val >> 1) & 1;
    bits[i * 4 + 3] = val & 1;
  }
  return bits;
}

function weightedGlobalDistance(liveHex, refHex, liveStabHex, refStabHex) {
  const a = hexToBits(liveHex), b = hexToBits(refHex);
  const sA = liveStabHex ? hexToBits(liveStabHex) : null;
  const sB = refStabHex ? hexToBits(refStabHex) : null;
  let diffWeight = 0, totalWeight = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 1; i < len; i++) {
    const stable = (!sA || sA[i] === 1) && (!sB || sB[i] === 1);
    const w = stable ? 1.0 : 0.25;
    totalWeight += w;
    if (a[i] !== b[i]) diffWeight += w;
  }
  return totalWeight > 0 ? diffWeight / totalWeight : 0;
}

function normalizedHamming(hexA, hexB) {
  if (!hexA || !hexB) return 0;
  const a = hexToBits(hexA), b = hexToBits(hexB);
  const len = Math.min(a.length, b.length);
  let diff = 0;
  for (let i = 0; i < len; i++) if (a[i] !== b[i]) diff++;
  return len > 0 ? diff / len : 0;
}

function maxQuadrantDistance(quadHexA, quadHexB) {
  if (!quadHexA || !quadHexB || quadHexA.length < 16 || quadHexB.length < 16) return 0;
  let maxDist = 0;
  for (let q = 0; q < 4; q++) {
    const d = normalizedHamming(quadHexA.slice(q * 4, (q + 1) * 4), quadHexB.slice(q * 4, (q + 1) * 4));
    if (d > maxDist) maxDist = d;
  }
  return maxDist;
}

let sharedRegistry = null;
let sharedRegistryTs = 0;

async function ensureRegistry(session, force = false) {
  const now = Date.now();
  if (!sharedRegistry) {
    const stored = await chrome.storage.local.get({ cachedRegistry: null });
    if (stored.cachedRegistry) sharedRegistry = stored.cachedRegistry;
  }
  if (sharedRegistry) session.registry = sharedRegistry;
  if (!force && sharedRegistry && now - sharedRegistryTs < 60000) {
    return sharedRegistry;
  }

  const { piApiUrl } = await chrome.storage.local.get({ piApiUrl: DEFAULT_PI_URL });
  const baseUrl = (piApiUrl || DEFAULT_PI_URL).trim().replace(/\/+$/, "");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("Pi API timeout after 12s")), 12000);
  try {
    const resp = await fetch(`${baseUrl}/api/registry`, { signal: ctrl.signal });
    if (!resp.ok) {
      session.lastFetchError = `HTTP ${resp.status} from ${baseUrl}/api/registry`;
    } else {
      const data = await resp.json();
      sharedRegistry = data;
      sharedRegistryTs = now;
      session.registry = data;
      session.lastFetchError = null;
      chrome.storage.local.set({ cachedRegistry: data });
    }
  } catch (err) {
    session.lastFetchError = `Cannot reach ${baseUrl}/api/registry (${err?.message || "timeout"})`;
  } finally {
    clearTimeout(timer);
  }
  return session.registry;
}

function scoreCheckpoint(liveFp, refCp) {
  const gDist = weightedGlobalDistance(liveFp.globalDctHex, refCp.globalDctHex, liveFp.stabilityHex, refCp.stabilityHex);
  const qMax = maxQuadrantDistance(liveFp.quadDctHex, refCp.quadDctHex);
  const tDist = normalizedHamming(liveFp.tileDhashHex, refCp.tileDhashHex);
  const composite = 0.45 * gDist + 0.35 * qMax + 0.20 * tDist;
  return { composite, gDist, qMax, tDist };
}

function evaluateFrame(session, msg) {
  if (!msg.durationMs || msg.durationMs <= 0) {
    return { state: 'SYNCING', reason: 'Waiting for stream duration metadata...' };
  }
  const reg = session.registry;
  if (!reg || !Array.isArray(reg.videos) || reg.videos.length === 0) {
    return { state: 'UNPROVED', reason: session.lastFetchError || 'Pi manifest is empty (0 videos)' };
  }
  const v2Videos = reg.videos.filter((v) => v.manifestV2?.checkpoints?.length);
  if (v2Videos.length === 0) {
    return { state: 'UNPROVED', reason: `Found ${reg.videos.length} v1 video(s), 0 v2` };
  }

  const targetMs = msg.mediaTimeMs;
  const comparisons = [];
  let bestCandidate = null;

  for (const vid of v2Videos) {
    const m = vid.manifestV2;
    const durationMatches = Math.abs(m.durationMs - msg.durationMs) <= 1500;
    const isLocked = session.lockedVideoRoot === vid.videoRoot;
    const startIdx = isLocked ? Math.max(0, session.lastMatchedIdx - 1) : 0;

    let localBestIdx = -1, localBest = null;
    for (let i = startIdx; i < m.checkpoints.length; i++) {
      const cp = m.checkpoints[i];
      if (cp.timestampMs < targetMs - 300) continue;
      if (cp.timestampMs > targetMs + 300) break;
      const s = scoreCheckpoint(msg.fingerprint, cp);
      if (!localBest || s.composite < localBest.composite) { localBest = { ...s, refTimeMs: cp.timestampMs }; localBestIdx = i; }
    }
    if (!localBest && isLocked) {
      for (let i = 0; i < m.checkpoints.length; i++) {
        const cp = m.checkpoints[i];
        if (cp.timestampMs < targetMs - 300) continue;
        if (cp.timestampMs > targetMs + 300) break;
        const s = scoreCheckpoint(msg.fingerprint, cp);
        if (!localBest || s.composite < localBest.composite) { localBest = { ...s, refTimeMs: cp.timestampMs }; localBestIdx = i; }
      }
    }

    if (localBest) {
      comparisons.push({
        fileName: vid.fileName, slotIndex: vid.slotIndex, rootVerified: vid.rootVerified,
        durationMatches, expectedDurationSec: +(m.durationMs / 1000).toFixed(2),
        matchedTimeSec: +(localBest.refTimeMs / 1000).toFixed(2),
        compositeDist: +localBest.composite.toFixed(3), maxQuadDist: +localBest.qMax.toFixed(3),
        deltaMs: targetMs - localBest.refTimeMs
      });
      const effectiveScore = localBest.composite + (durationMatches ? 0 : 1.0);
      if (!bestCandidate || effectiveScore < bestCandidate.effectiveScore) {
        bestCandidate = { vid, localBest, localBestIdx, durationMatches, effectiveScore };
      }
    }
  }

  if (!bestCandidate) {
    session.lastMatchedIdx = -1;
    session.state = 'SYNCING';
    return { state: 'SYNCING', reason: 'Aligning playback clock...' };
  }

  if (!bestCandidate.durationMatches) {
    session.ringBuffer.push({ isPass: false, isFail: true });
    if (session.ringBuffer.length < 5) {
      session.state = 'SYNCING';
      session.lastReport = { state: 'SYNCING', reason: 'Sampling new stream (confirming playback)...', comparisons };
      return session.lastReport;
    }
    const provedMs = bestCandidate.vid.manifestV2.durationMs;
    const ratioDiff = Math.abs(msg.durationMs - provedMs) / Math.max(1, provedMs);
    const isTrimmedDerivative = Boolean(session.lockedVideoRoot) || ratioDiff <= 0.30;
    session.lockedVideoRoot = null;
    if (isTrimmedDerivative) {
      session.state = 'TAMPERED';
      const reason = `Trimmed / altered duration: stream ${(msg.durationMs / 1000).toFixed(1)}s vs proved ${(provedMs / 1000).toFixed(1)}s`;
      session.lastReport = { state: 'TAMPERED', reason, comparisons };
    } else {
      session.state = 'UNPROVED';
      const reason = `Not registered on Mina (stream ${(msg.durationMs / 1000).toFixed(1)}s)`;
      session.lastReport = { state: 'UNPROVED', reason, comparisons };
    }
    return session.lastReport;
  }

  session.lockedVideoRoot = bestCandidate.vid.videoRoot;
  session.lastMatchedIdx = bestCandidate.localBestIdx;

  const { composite, qMax, tDist, refTimeMs } = bestCandidate.localBest;
  const telemetry = {
    fileName: bestCandidate.vid.fileName, slotIndex: bestCandidate.vid.slotIndex, rootVerified: bestCandidate.vid.rootVerified,
    weightedDist: composite.toFixed(3), maxQuadDist: qMax.toFixed(3), deltaMs: targetMs - refTimeMs,
    res: `${msg.width}x${msg.height}`, droppedFrames: msg.droppedFrames
  };

  const isPass = composite <= 0.16 && qMax <= 0.28 && tDist <= 0.30;
  const isFail = composite > 0.24 || qMax > 0.38 || tDist > 0.42;

  session.ringBuffer.push({ isPass, isFail });
  if (session.ringBuffer.length > 20) session.ringBuffer.shift();

  if (session.ringBuffer.length < 5) {
    session.state = 'SYNCING';
  } else {
    const total = session.ringBuffer.length;
    const passRatio = session.ringBuffer.filter((x) => x.isPass).length / total;
    const failRatio = session.ringBuffer.filter((x) => x.isFail).length / total;
    if (passRatio >= 0.75) session.state = 'VERIFIED';
    else if (failRatio >= 0.50) session.state = 'TAMPERED';
    else session.state = 'SYNCING';
  }

  session.lastReport = {
    state: session.state, telemetry, comparisons,
    zkAppAddress: reg.zkAppAddress, onChainRoot: reg.onChainRoot, videoCount: reg.videoCount
  };
  return session.lastReport;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id ?? msg.tabId;
  if (msg.type === 'GET_TAB_STATUS') {
    const session = tabId != null ? tabSessions.get(tabId) : null;
    sendResponse(session?.lastReport || { state: session?.state || 'IDLE', reason: session?.lastFetchError });
    return false;
  }
  if (tabId == null) return false;
  const session = getSession(tabId);

  if (msg.type === 'RESET_WINDOW') {
    resetSessionState(session, msg.videoId || session.videoId);
    sendResponse({ state: 'SYNCING' });
    return false;
  }
  if (msg.type === 'LOAD_PROOF') {
    resetSessionState(session, msg.videoId);
    ensureRegistry(session, true).then((reg) => {
      if (session.videoId !== msg.videoId) return;
      const v2Count = reg?.videos?.filter((v) => v.manifestV2)?.length || 0;
      if (v2Count === 0) {
        session.state = 'UNPROVED';
        session.lastReport = { state: 'UNPROVED', reason: session.lastFetchError || 'No v2 proofs on Pi' };
        sendResponse(session.lastReport);
      } else {
        session.lastReport = { state: 'SYNCING', reason: `Loaded ${v2Count} v2 proof(s) — press Play` }; sendResponse(session.lastReport);
      }
    });
    return true;
  }
  if (msg.type === 'VERIFY_FRAME') {
    if (msg.videoId && session.videoId && msg.videoId !== session.videoId) {
      resetSessionState(session, msg.videoId);
    }
    ensureRegistry(session, false).then(() => {
      const result = evaluateFrame(session, msg);
      postDebugReport(session, result);
      sendResponse(result);
    });
    return true;
  }
  return false;
});
