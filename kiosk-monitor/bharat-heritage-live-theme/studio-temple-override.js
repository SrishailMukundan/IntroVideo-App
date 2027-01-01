/**
 * Bharat Heritage Live — Studio 3D Evening Temple Override
 *
 * Mounts the exact Hindu Heritage Hall Studio 3D evening temple model
 * (/theme/studio-world.js + /theme/studio-world-assets/*) cleanly behind
 * both the Hologram and Kiosk screens, replacing any legacy distorted
 * canvas without disturbing kiosk.js, lifecycle.js, or hologram video playback.
 */

const WORLD_MODULE_URL = '/theme/studio-world.js';
const ASSETS_BASE = '/theme/studio-world-assets';

const STATION_ALIASES = {
  gate: 'gate',
  welcome: 'gate',
  entrance: 'gate',
  home: 'gate',
  threshold: 'threshold',
  languages: 'languages',
  language: 'languages',
  guides: 'guides',
  guide: 'guides',
  avatars: 'guides',
  avatar: 'guides',
  characters: 'guides',
  verses: 'verses',
  verse: 'verses',
  shloka: 'verses',
  stories: 'stories',
  story: 'stories',
  sanctum: 'sanctum',
  chat: 'sanctum',
  live: 'sanctum',
  session: 'sanctum',
  conversation: 'sanctum',
};

function resolveStation() {
  const body = document.body;
  const raw =
    (body && (body.dataset.temple || body.dataset.station || body.dataset.chamber)) ||
    (document.querySelector('[data-chamber]') &&
      document.querySelector('[data-chamber]').getAttribute('data-chamber')) ||
    '';
  const key = String(raw).trim().toLowerCase();
  if (STATION_ALIASES[key]) return STATION_ALIASES[key];

  const path = (window.location.pathname || '').toLowerCase();
  if (path.includes('avatar') || path.includes('guide')) return 'guides';
  if (path.includes('lang')) return 'languages';
  if (path.includes('verse')) return 'verses';
  if (path.includes('stor')) return 'stories';
  if (path.includes('chat') || path.includes('sanctum') || path.includes('session')) {
    return 'sanctum';
  }
  return 'gate';
}

function isKioskDevicePage() {
  const path = (window.location.pathname || '').toLowerCase();
  if (path === '/kiosk' || path.startsWith('/kiosk/')) return true;
  if (document.body && document.body.classList.contains('temple-kiosk')) return true;
  return false;
}

function isVideoPlaybackActive() {
  const videos = document.querySelectorAll('video');
  for (const v of videos) {
    if (!v.paused && !v.ended && v.readyState >= 2) {
      if ((v.clientWidth || 0) > 80 && (v.clientHeight || 0) > 80) return true;
    }
  }
  return false;
}

function disableLegacyTempleCanvases() {
  const legacyBackdrops = document.querySelectorAll(
    '.temple-backdrop:not(#studio-temple-backdrop), #temple-backdrop:not(#studio-temple-backdrop)'
  );
  for (const el of legacyBackdrops) {
    if (el.getAttribute('data-studio-disabled') === '1') continue;
    el.setAttribute('data-studio-disabled', '1');
    el.style.display = 'none';
    el.style.visibility = 'hidden';
    el.style.opacity = '0';
    const canvases = el.querySelectorAll('canvas');
    for (const c of canvases) {
      try {
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        // Ignore if context is already lost or different type
      }
    }
  }

  // Also hide any direct body > canvas from legacy temple.js that is not ours or hologram video
  const directCanvases = document.querySelectorAll(
    'body > canvas:not([data-studio-temple-canvas="1"]):not(.hologram-canvas):not(.holobox-pure-canvas)'
  );
  for (const c of directCanvases) {
    if (c.getAttribute('data-studio-disabled') === '1') continue;
    c.setAttribute('data-studio-disabled', '1');
    c.style.display = 'none';
    try {
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // Ignore
    }
  }
}

async function mountStudioTemple() {
  if (document.getElementById('studio-temple-backdrop')) return;
  if (!document.body) {
    await new Promise((resolve) =>
      document.addEventListener('DOMContentLoaded', resolve, { once: true })
    );
  }
  if (document.getElementById('studio-temple-backdrop')) return;

  // Clear any stale distorted temple-picture snapshot baked into body.style.background
  try {
    if (document.body.style.background && document.body.style.background.includes('data:image')) {
      document.body.style.background = '';
    }
    delete document.body.dataset.arriving;
    sessionStorage.removeItem('temple-picture');
  } catch {
    // Ignore storage access errors
  }

  const backdrop = document.createElement('div');
  backdrop.id = 'studio-temple-backdrop';
  backdrop.className = 'temple-backdrop studio-temple-backdrop is-loading';
  backdrop.setAttribute('aria-hidden', 'true');

  const canvas = document.createElement('canvas');
  canvas.setAttribute('data-studio-temple-canvas', '1');
  backdrop.appendChild(canvas);

  // Insert as first child of body so all page UI sits cleanly above it
  document.body.insertBefore(backdrop, document.body.firstChild);

  let currentStation = resolveStation();
  if (currentStation !== 'gate') {
    backdrop.classList.add('is-inside');
  }

  const kioskStaticMode = isKioskDevicePage();

  try {
    const version =
      new URL(import.meta.url).searchParams.get('v') || String(Date.now());
    const { createWorld } = await import(`${WORLD_MODULE_URL}?v=${encodeURIComponent(version)}`);

    // On the Kiosk Pi, render the 3D temple in crisp static mode (still: true) so
    // zero continuous WebGL animation frames compete with Chromium touch/click input.
    const world = await createWorld(canvas, {
      station: currentStation,
      base: ASSETS_BASE,
      still: kioskStaticMode || window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    });

    backdrop.classList.remove('is-loading');
    backdrop.classList.add('is-ready');
    document.documentElement.setAttribute('data-studio-world-ready', '1');

    // Immediately hide & release any legacy distorted WebGL canvas (and re-check briefly in case temple.js mounts late)
    disableLegacyTempleCanvases();
    window.setTimeout(disableLegacyTempleCanvases, 300);
    window.setTimeout(disableLegacyTempleCanvases, 1200);
    window.setTimeout(disableLegacyTempleCanvases, 3000);

    const syncStation = () => {
      const next = resolveStation();
      if (next !== currentStation) {
        currentStation = next;
        backdrop.classList.toggle('is-inside', next !== 'gate');
        if (!kioskStaticMode) {
          world.setPace(next === 'gate' ? 'full' : 'gentle');
        }
        void world.goTo(next);
      }
      if (!kioskStaticMode) {
        if (isVideoPlaybackActive()) {
          world.setPace('rest');
        } else {
          world.setPace(currentStation === 'gate' ? 'full' : 'gentle');
        }
      }
    };

    let syncScheduled = false;
    const scheduleSync = () => {
      if (syncScheduled) return;
      syncScheduled = true;
      window.setTimeout(() => {
        syncScheduled = false;
        disableLegacyTempleCanvases();
        syncStation();
      }, 120);
    };

    const observer = new MutationObserver(scheduleSync);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-temple', 'data-station', 'data-chamber', 'class'],
      childList: true,
      subtree: false,
    });

    if (!kioskStaticMode) {
      document.addEventListener('play', syncStation, true);
      document.addEventListener('pause', syncStation, true);
      document.addEventListener('ended', syncStation, true);
    }

    // Expose handle for debugging / external integrations
    window.__studioTempleWorld = world;

    // Save undistorted snapshot for smooth page transitions (skip on Kiosk to avoid GPU readback stall on navigation)
    if (!kioskStaticMode) {
      window.addEventListener('pagehide', () => {
        try {
          const snap = world.picture();
          if (snap && snap.image) {
            sessionStorage.setItem('temple-picture', snap.image);
          }
        } catch {
          // Ignore
        }
      });
    }
  } catch (err) {
    console.warn('[studio-temple-override] Fallback to existing temple backdrop:', err);
    backdrop.remove();
  }
}

function startAvatarCatalogAutoSync() {
  const path = (window.location.pathname || '').replace(/\/+$/, '') || '/';
  const isHologramIdle = path === '/avatars';
  const isKioskPicker = path === '/kiosk/avatars';
  if (!isHologramIdle && !isKioskPicker) return;

  let lastInteractionAt = 0;
  const markInteracted = () => {
    lastInteractionAt = Date.now();
  };
  if (isKioskPicker) {
    window.addEventListener('pointerdown', markInteracted, { passive: true, capture: true });
    window.addEventListener('touchstart', markInteracted, { passive: true, capture: true });
    window.addEventListener('keydown', markInteracted, { passive: true, capture: true });
  }

  let baselineVersion = null;
  let baselineGuideSignature = null;
  let reloading = false;

  const canSafelyReload = () => {
    if (reloading || document.hidden) return false;
    if (isVideoPlaybackActive()) return false;
    if (isKioskPicker) {
      if (Date.now() - lastInteractionAt < 10000) return false;
      const openDialog = document.querySelector(
        'dialog[open], [role="dialog"]:not([hidden]), .modal.is-open, .overlay.is-open'
      );
      if (openDialog) return false;
    }
    return true;
  };

  const checkCatalog = async () => {
    if (reloading || document.hidden) return;
    try {
      const stamp = Date.now();
      const stateRes = await fetch(`/theme/avatar-catalog-state?t=${stamp}`, {
        cache: 'no-store',
      }).catch(() => null);

      let shouldReload = false;
      let hasVersionSource = false;

      if (stateRes && stateRes.ok) {
        const stateJson = await stateRes.json().catch(() => null);
        if (stateJson && typeof stateJson.version === 'number') {
          hasVersionSource = true;
          if (baselineVersion === null) {
            baselineVersion = stateJson.version;
          } else if (stateJson.version !== baselineVersion) {
            shouldReload = true;
          }
        }
      }

      // Only fall back to /kiosk/api/guides diffing if version endpoint is unavailable,
      // and compare strictly against the previous server list so DOM mismatches NEVER trigger a reload loop.
      if (!shouldReload && !hasVersionSource) {
        const guidesRes = await fetch(`/kiosk/api/guides?t=${stamp}`, {
          cache: 'no-store',
        }).catch(() => null);
        if (guidesRes && guidesRes.ok) {
          const guides = await guidesRes.json().catch(() => null);
          if (Array.isArray(guides) && guides.length > 0) {
            const sig = guides
              .map((g) => (g && typeof g.id === 'string' ? g.id.trim() : ''))
              .filter(Boolean)
              .sort()
              .join(',');
            if (baselineGuideSignature === null) {
              baselineGuideSignature = sig;
            } else if (sig !== baselineGuideSignature) {
              shouldReload = true;
            }
          }
        }
      }

      if (shouldReload && canSafelyReload()) {
        reloading = true;
        window.location.reload();
      }
    } catch {
      // Ignore transient network hiccups
    }
  };

  window.setTimeout(() => {
    void checkCatalog();
  }, 2500);
  window.setInterval(() => {
    void checkCatalog();
  }, isHologramIdle ? 8000 : 12000);
}

// ============================================================================
// Automatic Temple Arch Portrait Framing (Kiosk Grid & Speak Screen)
// ============================================================================
// Built-in guides (Ramanujan, Bhaskaracharya, Saint Thyagaraja) and portraits
// uploaded via Studio have the 800x1200 carved sandstone arch baked into their
// image. If any avatar on the HoloBox still has a raw white studio portrait
// (e.g. uploaded earlier or uploaded manually in /management/avatars), this
// composites it once onto /theme/studio-world-assets/niche.jpg so every guide
// looks identical across the Kiosk grid and the Speak screen (zero white box,
// zero multiply washout, proper headroom & torso centering).

const NICHE_IMAGE_URL = `${ASSETS_BASE}/niche.jpg`;
const PORTRAIT_OUT_W = 800;
const PORTRAIT_OUT_H = 1200;
const PORTRAIT_SELECTOR =
  '.guide-art img, .avatar-card img, .portrait img, .sanctum-portrait img, .guide-portrait img, .chat-portrait img, img[src*="/avatar"]';

let cachedNicheImgPromise = null;
const compositedPortraitUrlCache = new Map();

function loadKioskNicheImage() {
  if (!cachedNicheImgPromise) {
    cachedNicheImgPromise = new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve((img.naturalWidth || img.width) >= 100 ? img : null);
      img.onerror = () => {
        cachedNicheImgPromise = null;
        resolve(null);
      };
      img.src = NICHE_IMAGE_URL;
    });
  }
  return cachedNicheImgPromise;
}

function quickProbeHasWhiteStudioBg(imgEl) {
  try {
    const w = 48;
    const h = 48;
    const probe = document.createElement('canvas');
    probe.width = w;
    probe.height = h;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.drawImage(imgEl, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;

    let total = 0;
    let white = 0;
    let upperTotal = 0;
    let upperWhite = 0;
    const checkPx = (x, y, isUpper) => {
      const o = (y * w + x) * 4;
      const a = d[o + 3];
      const r = d[o];
      const g = d[o + 1];
      const b = d[o + 2];
      const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
      const isBg = a <= 28 || (mn >= 218 && mx - mn <= 22);
      total += 1;
      if (isBg) white += 1;
      if (isUpper) {
        upperTotal += 1;
        if (isBg) upperWhite += 1;
      }
    };

    for (let x = 0; x < w; x += 1) {
      checkPx(x, 0, true);
      checkPx(x, h - 1, false);
    }
    const upperLim = Math.floor(h * 0.6);
    for (let y = 1; y < h - 1; y += 1) {
      const up = y < upperLim;
      checkPx(0, y, up);
      checkPx(w - 1, y, up);
    }

    return (total > 0 && white / total >= 0.35) || (upperTotal > 0 && upperWhite / upperTotal >= 0.55);
  } catch {
    return false;
  }
}

async function compositeWhitePortraitIntoNiche(imgEl) {
  const nicheImg = await loadKioskNicheImage();
  if (!nicheImg) return null;

  const origW = imgEl.naturalWidth || imgEl.width;
  const origH = imgEl.naturalHeight || imgEl.height;
  if (origW < 24 || origH < 24) return null;

  // Cap working scan size to 720px on Kiosk Pi so compositing completes in ~20ms
  const maxDim = isKioskDevicePage() ? 720 : 1000;
  const workScale = Math.min(1, maxDim / Math.max(origW, origH));
  const srcW = Math.max(32, Math.round(origW * workScale));
  const srcH = Math.max(32, Math.round(origH * workScale));

  const scanCanvas = document.createElement('canvas');
  scanCanvas.width = srcW;
  scanCanvas.height = srcH;
  const scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
  if (!scanCtx) return null;

  scanCtx.clearRect(0, 0, srcW, srcH);
  scanCtx.imageSmoothingEnabled = true;
  scanCtx.imageSmoothingQuality = 'high';
  scanCtx.drawImage(imgEl, 0, 0, srcW, srcH);

  let imgData;
  try {
    imgData = scanCtx.getImageData(0, 0, srcW, srcH);
  } catch {
    return null;
  }
  const data = imgData.data;
  const totalPixels = srcW * srcH;

  const visited = new Uint8Array(totalPixels);
  const bgMask = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  let head = 0;
  let tail = 0;

  const isBorderSeed = (pIdx) => {
    const o = pIdx * 4;
    if (data[o + 3] <= 28) return true;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
    const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
    return mn >= 218 && mx - mn <= 22;
  };

  const trySeed = (x, y) => {
    const idx = y * srcW + x;
    if (visited[idx]) return;
    if (isBorderSeed(idx)) {
      visited[idx] = 1;
      bgMask[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < srcW; x += 1) {
    trySeed(x, 0);
    trySeed(x, srcH - 1);
  }
  for (let y = 1; y < srcH - 1; y += 1) {
    trySeed(0, y);
    trySeed(srcW - 1, y);
  }

  const floorBandY = Math.floor(srcH * 0.76);
  while (head < tail) {
    const cur = queue[head++];
    const cx = cur % srcW;
    const cy = (cur - cx) / srcW;
    const co = cur * 4;
    const cr = data[co];
    const cg = data[co + 1];
    const cb = data[co + 2];

    const nb = [
      cx > 0 ? cur - 1 : -1,
      cx + 1 < srcW ? cur + 1 : -1,
      cy > 0 ? cur - srcW : -1,
      cy + 1 < srcH ? cur + srcW : -1,
    ];
    for (let k = 0; k < 4; k += 1) {
      const nIdx = nb[k];
      if (nIdx < 0 || visited[nIdx]) continue;
      const no = nIdx * 4;
      if (data[no + 3] <= 28) {
        visited[nIdx] = 1;
        bgMask[nIdx] = 1;
        queue[tail++] = nIdx;
        continue;
      }
      const nr = data[no];
      const ng = data[no + 1];
      const nbVal = data[no + 2];
      const nMin = nr < ng ? (nr < nbVal ? nr : nbVal) : ng < nbVal ? ng : nbVal;
      const nMax = nr > ng ? (nr > nbVal ? nr : nbVal) : ng > nbVal ? ng : nbVal;
      const nChroma = nMax - nMin;
      const dr = Math.abs(nr - cr);
      const dg = Math.abs(ng - cg);
      const db = Math.abs(nbVal - cb);
      const maxDelta = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;

      const isPureWhite = nMin >= 244 && nChroma <= 10;
      const isNearWhiteSmooth = nMin >= 228 && nChroma <= 15 && maxDelta <= 14;
      const ny = (nIdx - (nIdx % srcW)) / srcW;
      const isFloorShadow = ny >= floorBandY && nMin >= 155 && nChroma <= 8 && maxDelta <= 12;

      if (isPureWhite || isNearWhiteSmooth || isFloorShadow) {
        visited[nIdx] = 1;
        bgMask[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
  }

  if (tail >= totalPixels * 0.97 || tail < totalPixels * 0.04) {
    return null;
  }

  // Remove strictly pure-white enclosed gaps (e.g. between arm/torso or staff/robe)
  const holeVisited = new Uint8Array(totalPixels);
  const holeQueue = new Int32Array(totalPixels);
  for (let i = 0; i < totalPixels; i += 1) {
    if (bgMask[i] === 1 || holeVisited[i]) continue;
    const o = i * 4;
    if (data[o] < 248 || data[o + 1] < 248 || data[o + 2] < 248) continue;
    let hHead = 0;
    let hTail = 0;
    let pureCount = 0;
    holeVisited[i] = 1;
    holeQueue[hTail++] = i;
    while (hHead < hTail) {
      const p = holeQueue[hHead++];
      const po = p * 4;
      if (data[po] >= 250 && data[po + 1] >= 250 && data[po + 2] >= 250) pureCount += 1;
      const px = p % srcW;
      const py = (p - px) / srcW;
      const nb = [
        px > 0 ? p - 1 : -1,
        px + 1 < srcW ? p + 1 : -1,
        py > 0 ? p - srcW : -1,
        py + 1 < srcH ? p + srcW : -1,
      ];
      for (let k = 0; k < 4; k += 1) {
        const ni = nb[k];
        if (ni < 0 || bgMask[ni] === 1 || holeVisited[ni]) continue;
        const nio = ni * 4;
        const r = data[nio];
        const g = data[nio + 1];
        const b = data[nio + 2];
        const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
        const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
        if (mn >= 242 && mx - mn <= 8) {
          holeVisited[ni] = 1;
          holeQueue[hTail++] = ni;
        }
      }
    }
    if (hTail >= 20 && pureCount / hTail >= 0.82) {
      for (let j = 0; j < hTail; j += 1) bgMask[holeQueue[j]] = 1;
    }
  }

  // Tight bounding box + upper-body visual centerline
  const rowCounts = new Int32Array(srcH);
  const colCounts = new Int32Array(srcW);
  for (let y = 0; y < srcH; y += 1) {
    const rowOff = y * srcW;
    for (let x = 0; x < srcW; x += 1) {
      if (bgMask[rowOff + x] === 0) {
        rowCounts[y] += 1;
        colCounts[x] += 1;
      }
    }
  }

  const minRowPx = Math.max(3, Math.round(srcW * 0.006));
  const minColPx = Math.max(3, Math.round(srcH * 0.006));
  let minY = 0;
  while (minY < srcH && rowCounts[minY] < minRowPx) minY += 1;
  let maxY = srcH - 1;
  while (maxY > minY && rowCounts[maxY] < minRowPx) maxY -= 1;
  let minX = 0;
  while (minX < srcW && colCounts[minX] < minColPx) minX += 1;
  let maxX = srcW - 1;
  while (maxX > minX && colCounts[maxX] < minColPx) maxX -= 1;
  if (maxX <= minX || maxY <= minY) return null;

  const boxW = Math.max(1, maxX - minX + 1);
  const boxH = Math.max(1, maxY - minY + 1);
  const boxAspect = boxH / boxW;
  const touchesBottomEdge =
    maxY >= srcH - 4 && rowCounts[srcH - 1] >= Math.max(10, Math.round(boxW * 0.2));

  const upperStart = minY + Math.floor(boxH * 0.04);
  const upperEnd = Math.min(maxY, minY + Math.floor(boxH * 0.46));
  let weightedCenterSum = 0;
  let weightTotal = 0;
  for (let y = upperStart; y <= upperEnd; y += 1) {
    const rowOff = y * srcW;
    let bestStart = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;
    for (let x = minX; x <= maxX; x += 1) {
      if (bgMask[rowOff + x] === 0) {
        if (curStart < 0) curStart = x;
        curLen += 1;
        if (curLen > bestLen) {
          bestLen = curLen;
          bestStart = curStart;
        }
      } else {
        curStart = -1;
        curLen = 0;
      }
    }
    if (bestLen >= 5 && bestStart >= 0) {
      weightedCenterSum += (bestStart + bestLen * 0.5) * bestLen;
      weightTotal += bestLen;
    }
  }
  const bodyCenterX = weightTotal > 0 ? weightedCenterSum / weightTotal : (minX + maxX) * 0.5;

  // Apply alpha mask + edge anti-aliasing
  const edgeRing = new Uint8Array(totalPixels);
  for (let y = 0; y < srcH; y += 1) {
    const rowOff = y * srcW;
    for (let x = 0; x < srcW; x += 1) {
      const idx = rowOff + x;
      if (bgMask[idx] === 1) {
        data[idx * 4 + 3] = 0;
        continue;
      }
      if (
        (x > 0 && bgMask[idx - 1] === 1) ||
        (x + 1 < srcW && bgMask[idx + 1] === 1) ||
        (y > 0 && bgMask[idx - srcW] === 1) ||
        (y + 1 < srcH && bgMask[idx + srcW] === 1)
      ) {
        edgeRing[idx] = 1;
      }
    }
  }
  for (let i = 0; i < totalPixels; i += 1) {
    if (edgeRing[i] !== 1) continue;
    const o = i * 4;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
    const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
    if (mn >= 200 && mx - mn <= 26) {
      const alphaFrac = Math.max(0, Math.min(1, (248 - mn) / 50));
      const inv = Math.max(0.28, alphaFrac);
      data[o] = Math.max(0, Math.min(255, Math.round((r - 255 * (1 - alphaFrac)) / inv)));
      data[o + 1] = Math.max(0, Math.min(255, Math.round((g - 255 * (1 - alphaFrac)) / inv)));
      data[o + 2] = Math.max(0, Math.min(255, Math.round((b - 255 * (1 - alphaFrac)) / inv)));
      data[o + 3] = Math.round(data[o + 3] * alphaFrac);
    } else {
      data[o + 3] = Math.round(data[o + 3] * 0.88);
    }
  }
  scanCtx.putImageData(imgData, 0, 0);

  // Composite onto 800x1200 carved sandstone arch template
  const outCanvas = document.createElement('canvas');
  outCanvas.width = PORTRAIT_OUT_W;
  outCanvas.height = PORTRAIT_OUT_H;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) return null;

  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';
  outCtx.drawImage(nicheImg, 0, 0, PORTRAIT_OUT_W, PORTRAIT_OUT_H);

  const FLOOR_FEET_Y = 1152;
  const isFullBodyStanding = !touchesBottomEdge && boxAspect >= 1.55;
  const maxAllowedW = isFullBodyStanding ? 580 : 536;
  const headTopY = isFullBodyStanding ? 208 : 222;
  const maxAllowedH = FLOOR_FEET_Y - headTopY;

  const scale = Math.min(maxAllowedW / boxW, maxAllowedH / boxH);
  const drawW = boxW * scale;
  const drawH = boxH * scale;

  const torsoOffsetInBox = bodyCenterX - minX;
  let drawX = PORTRAIT_OUT_W * 0.5 - torsoOffsetInBox * scale;
  const pillarMargin = isFullBodyStanding ? 76 : 96;
  if (drawX < pillarMargin) drawX = pillarMargin;
  if (drawX + drawW > PORTRAIT_OUT_W - pillarMargin) {
    drawX = PORTRAIT_OUT_W - pillarMargin - drawW;
  }

  const drawY =
    isFullBodyStanding && FLOOR_FEET_Y - drawH <= 238 ? FLOOR_FEET_Y - drawH : headTopY;

  const isCroppedMidBody = touchesBottomEdge && drawY + drawH < 1090;
  if (!isCroppedMidBody) {
    const shadowCenterX = drawX + torsoOffsetInBox * scale;
    const shadowCenterY = drawY + drawH - Math.max(6, drawH * 0.012);
    const shadowRx = Math.max(60, Math.min(210, drawW * 0.35));
    const shadowRy = Math.max(12, Math.min(24, drawH * 0.02));
    outCtx.save();
    outCtx.translate(shadowCenterX, shadowCenterY);
    outCtx.scale(1, shadowRy / shadowRx);
    const grad = outCtx.createRadialGradient(0, 0, shadowRx * 0.1, 0, 0, shadowRx);
    grad.addColorStop(0, 'rgba(34, 15, 6, 0.42)');
    grad.addColorStop(0.55, 'rgba(34, 15, 6, 0.2)');
    grad.addColorStop(1, 'rgba(34, 15, 6, 0)');
    outCtx.fillStyle = grad;
    outCtx.beginPath();
    outCtx.arc(0, 0, shadowRx, 0, Math.PI * 2);
    outCtx.fill();
    outCtx.restore();

    outCtx.drawImage(scanCanvas, minX, minY, boxW, boxH, drawX, drawY, drawW, drawH);
  } else {
    const fgCanvas = document.createElement('canvas');
    fgCanvas.width = Math.max(1, Math.ceil(drawW));
    fgCanvas.height = Math.max(1, Math.ceil(drawH));
    const fgCtx = fgCanvas.getContext('2d');
    if (fgCtx) {
      fgCtx.imageSmoothingEnabled = true;
      fgCtx.imageSmoothingQuality = 'high';
      fgCtx.drawImage(scanCanvas, minX, minY, boxW, boxH, 0, 0, drawW, drawH);
      fgCtx.globalCompositeOperation = 'destination-in';
      const fadeGrad = fgCtx.createLinearGradient(0, Math.max(0, drawH * 0.84), 0, drawH);
      fadeGrad.addColorStop(0, 'rgba(0, 0, 0, 1)');
      fadeGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      fgCtx.fillStyle = fadeGrad;
      fgCtx.fillRect(0, 0, fgCanvas.width, fgCanvas.height);
      outCtx.drawImage(fgCanvas, drawX, drawY);
    } else {
      outCtx.drawImage(scanCanvas, minX, minY, boxW, boxH, drawX, drawY, drawW, drawH);
    }
  }

  const blob = await new Promise((resolve) => outCanvas.toBlob((b) => resolve(b), 'image/jpeg', 0.91));
  if (!blob || blob.size < 1024) return null;
  return URL.createObjectURL(blob);
}

function processPortraitImageElement(imgEl) {
  if (!imgEl || imgEl.tagName !== 'IMG') return;
  const src = imgEl.currentSrc || imgEl.getAttribute('src') || '';
  if (!src || src.startsWith('blob:') || src.startsWith('data:')) return;
  if (imgEl.dataset.studioNicheProcessedSrc === src) return;

  if (!imgEl.complete || (imgEl.naturalWidth || 0) < 120 || (imgEl.naturalHeight || 0) < 120) {
    if (imgEl.dataset.studioNicheHooked !== '1') {
      imgEl.dataset.studioNicheHooked = '1';
      imgEl.addEventListener('load', () => processPortraitImageElement(imgEl), { passive: true });
    }
    return;
  }

  imgEl.dataset.studioNicheProcessedSrc = src;

  const cached = compositedPortraitUrlCache.get(src);
  if (cached === 'native-niche') return;
  if (typeof cached === 'string') {
    imgEl.dataset.studioNicheProcessedSrc = cached;
    imgEl.src = cached;
    return;
  }

  if (!quickProbeHasWhiteStudioBg(imgEl)) {
    compositedPortraitUrlCache.set(src, 'native-niche');
    return;
  }

  void compositeWhitePortraitIntoNiche(imgEl).then((blobUrl) => {
    if (!blobUrl) return;
    compositedPortraitUrlCache.set(src, blobUrl);
    if ((imgEl.currentSrc || imgEl.getAttribute('src') || '') === src) {
      imgEl.dataset.studioNicheProcessedSrc = blobUrl;
      imgEl.src = blobUrl;
    }
  });
}

function startPortraitNicheAutoFraming() {
  const scanAll = () => {
    const imgs = document.querySelectorAll(PORTRAIT_SELECTOR);
    for (const img of imgs) {
      processPortraitImageElement(img);
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scanAll, { once: true });
  } else {
    scanAll();
  }
  window.setTimeout(scanAll, 300);
  window.setTimeout(scanAll, 1200);

  let scheduled = false;
  const scheduleScan = () => {
    if (scheduled) return;
    scheduled = true;
    window.setTimeout(() => {
      scheduled = false;
      scanAll();
    }, 100);
  };

  const startObserver = () => {
    if (!document.body) return;
    const obs = new MutationObserver(scheduleScan);
    obs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    });
  };
  if (document.body) startObserver();
  else document.addEventListener('DOMContentLoaded', startObserver, { once: true });
}

void mountStudioTemple();
startAvatarCatalogAutoSync();
startPortraitNicheAutoFraming();
