import { User } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { db, getCachedDriveAccessToken, isDriveBackupAvailable } from '../firebase';
import { CanonicalCharacter, getCharacterImages } from '../types';
import { CharacterVideoOption } from '../components/CharacterVideoModals';
import { extractGoogleDriveFileId, extractStreamFileKey } from './driveService';
import {
  fetchDriveVideoBlobToVault,
  getVideoBlobFromVault,
} from './videoVaultService';

const STUDIO_ID = 'hhh-main';
export const DEFAULT_HOLOBOX_HOST = 'hhhhologram.tailc77a60.ts.net:8444';

export interface HoloBoxTargetConfig {
  host: string;
  monitorToken: string;
}

export function normalizeHoloBoxOrigin(rawHost: string): string {
  const cleaned = String(rawHost || DEFAULT_HOLOBOX_HOST)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
  const host = cleaned || DEFAULT_HOLOBOX_HOST;
  return host.includes(':') ? `https://${host}` : `https://${host}:8444`;
}

export function getHoloBoxAvatarsUrl(rawHost?: string): string {
  return `${normalizeHoloBoxOrigin(rawHost || DEFAULT_HOLOBOX_HOST)}/management/avatars`;
}

export async function loadSavedHoloBoxTarget(): Promise<HoloBoxTargetConfig> {
  let host = DEFAULT_HOLOBOX_HOST;
  let monitorToken = '';
  try {
    const snap = await getDoc(doc(db, 'studios', STUDIO_ID, 'settings', 'live_feed'));
    if (snap.exists()) {
      const data = snap.data() as { host?: string; monitorToken?: string };
      if (typeof data.host === 'string' && data.host.trim()) {
        host = data.host.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
      }
      if (typeof data.monitorToken === 'string' && data.monitorToken.trim()) {
        monitorToken = data.monitorToken.trim();
      }
    }
  } catch {
    // Non-core admin or offline: use default host
  }
  return { host, monitorToken };
}

/**
 * Resolves the real MP4/WebM Blob for a Studio CharacterVideoOption so it can be
 * submitted to the HoloBox's native /management/avatars interface.
 */
async function resolveVideoOptionBlob(
  opt: CharacterVideoOption,
  firebaseUser: User | null | undefined,
  onProgress?: (msg: string) => void
): Promise<Blob> {
  const streamKey = extractStreamFileKey(opt.videoUrl);
  const driveFileId = extractGoogleDriveFileId(opt.videoUrl);
  const keys = Array.from(
    new Set(
      [
        ...(opt.cacheKeys || []),
        opt.id,
        streamKey,
        driveFileId ? `drive:${driveFileId}` : '',
      ].filter(Boolean)
    )
  );

  // 1. Browser IndexedDB vault (fastest, already local)
  if (keys.length > 0) {
    const cached = await getVideoBlobFromVault(keys);
    if (cached && cached.size > 1024) {
      return cached;
    }
  }

  // 2. Local Studio stream (/api/videos/stream/...) with automatic Drive restore fallback
  if (opt.videoUrl.startsWith('/api/videos/stream/')) {
    let streamUrl = opt.videoUrl;
    let streamReady = false;
    try {
      const headRes = await fetch(streamUrl, { method: 'HEAD', cache: 'no-store' });
      if (headRes.ok) streamReady = true;
    } catch {
      streamReady = false;
    }

    if (!streamReady && streamKey && firebaseUser) {
      onProgress?.(`Restoring "${opt.title}" from Google Drive...`);
      const idToken = await firebaseUser.getIdToken();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      };
      const driveToken = getCachedDriveAccessToken();
      if (driveToken) headers['X-Google-Drive-Token'] = driveToken;

      const restoreRes = await fetch('/api/projects/restore-video', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          fileKey: streamKey,
          projectTitle: opt.projectTitle || (opt.source === 'project' ? opt.title : undefined),
          videoTitle: opt.title,
          isRenderedFilm: opt.source === 'project',
          renderVersion: opt.renderVersion,
        }),
      });
      if (restoreRes.ok) {
        const restoredData = (await restoreRes.json().catch(() => ({}))) as {
          videoUrl?: string;
        };
        if (restoredData.videoUrl) {
          streamUrl = restoredData.videoUrl;
        }
        streamReady = true;
      }
    }

    if (streamReady) {
      const res = await fetch(streamUrl, { cache: 'no-store' });
      if (res.ok) {
        const blob = await res.blob();
        if (blob.size > 1024) return blob;
      }
    }
  }

  // 3. Google Drive URL
  if (driveFileId && firebaseUser && isDriveBackupAvailable()) {
    onProgress?.(`Downloading "${opt.title}" from Google Drive...`);
    const driveToken = getCachedDriveAccessToken();
    const blob = await fetchDriveVideoBlobToVault({
      fileId: driveFileId,
      cacheKeys: keys,
      firebaseUser,
      driveAccessToken: driveToken || undefined,
    });
    if (blob && blob.size > 1024) {
      return blob;
    }
  }

  // 4. Direct HTTPS video URL
  if (/^https:\/\//i.test(opt.videoUrl)) {
    const res = await fetch(opt.videoUrl, { cache: 'no-store' });
    if (res.ok) {
      const blob = await res.blob();
      if (blob.size > 1024) return blob;
    }
  }

  throw new Error(
    `Could not read video file for "${opt.title}". Open the video once in Studio or connect Google Drive, then try again.`
  );
}

async function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Failed to decode Pose 1 image.'));
      img.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

const KIOSK_NICHE_TEMPLATE_URL = '/assets/temple/niche.jpg';
const KIOSK_PORTRAIT_W = 800;
const KIOSK_PORTRAIT_H = 1200;

let cachedNicheTemplatePromise: Promise<HTMLImageElement | null> | null = null;

function loadKioskNicheTemplate(): Promise<HTMLImageElement | null> {
  if (typeof window === 'undefined' || typeof Image === 'undefined') {
    return Promise.resolve(null);
  }
  if (!cachedNicheTemplatePromise) {
    cachedNicheTemplatePromise = (async () => {
      const tryUrls = [KIOSK_NICHE_TEMPLATE_URL, `${KIOSK_NICHE_TEMPLATE_URL}?v=${Date.now()}`];
      for (const url of tryUrls) {
        const loaded = await new Promise<HTMLImageElement | null>((resolve) => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () =>
            resolve((img.naturalWidth || img.width) >= 100 ? img : null);
          img.onerror = () => resolve(null);
          img.src = url;
        });
        if (loaded) return loaded;
      }
      cachedNicheTemplatePromise = null;
      return null;
    })();
  }
  return cachedNicheTemplatePromise;
}

async function fetchPose1SourceBlob(rawUrl: string): Promise<Blob | null> {
  try {
    const res = await fetch(rawUrl, { cache: 'no-store' });
    if (res.ok) {
      const blob = await res.blob();
      if (blob.size > 0 && blob.size <= 20 * 1024 * 1024) {
        return blob;
      }
    }
  } catch {
    // Fallback to CORS image decode below
  }

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return null;
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = 'anonymous';
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image load failed'));
      el.src = rawUrl;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (w < 16 || h < 16) return null;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    return await new Promise<Blob | null>((resolve) => c.toBlob((b) => resolve(b), 'image/png'));
  } catch {
    return null;
  }
}

/**
 * Takes Pose 1 of a character (typically a full-body or 3/4 figure on a pure #FFFFFF studio backdrop)
 * and composites it cleanly onto the exact 800x1200 carved temple arch (/assets/temple/niche.jpg),
 * matching built-in HoloBox characters (Bhaskaracharya, Ramanujan, Saint Thyagaraja) identically
 * across /management/avatars, the Kiosk character grid, and the Speak screen:
 * - Zero white background and zero multiply washout/fading (100% opaque character foreground)
 * - Exact pixel-verified headroom below the carved marigold finial (y=200 on 800x1200 niche.jpg)
 * - Centered by upper-body visual mass (so handheld staffs/flags never pull the character off-center)
 * - Proper handling for both full-body standing figures (grounded on the sandstone floor at y=1152)
 *   and seated / waist-up portraits (framed inside pillars with natural lower blend and no harsh cut edge)
 */
interface PreparedKioskPortrait {
  blob: Blob;
  filename: string;
  compositedWithNiche: boolean;
}

const kioskPortraitCache = new Map<string, PreparedKioskPortrait>();
const inFlightKioskPortraits = new Map<string, Promise<PreparedKioskPortrait | null>>();

function dataUrlToBlob(dataUrl: string): Blob | null {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1] || 'image/jpeg';
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

export async function prepareKioskPortraitFromPose1(
  pose1Url?: string,
  firebaseUser?: User | null,
  characterName?: string
): Promise<PreparedKioskPortrait | null> {
  const raw = (pose1Url || '').trim();
  if (!raw) return null;

  const cacheKey = `${raw}::${firebaseUser ? 'ai' : 'local'}`;
  const cached = kioskPortraitCache.get(cacheKey) || kioskPortraitCache.get(`${raw}::ai`);
  if (cached) return cached;

  const pending = inFlightKioskPortraits.get(cacheKey) || inFlightKioskPortraits.get(`${raw}::ai`);
  if (pending) return pending;

  const runPromise = (async (): Promise<PreparedKioskPortrait | null> => {
    const sourceBlob = await fetchPose1SourceBlob(raw);
    if (!sourceBlob) return null;

  try {
    if (typeof document === 'undefined') {
      const mime = (sourceBlob.type || 'image/png').toLowerCase();
      const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
      return { blob: sourceBlob, filename: `portrait.${ext}`, compositedWithNiche: false };
    }

    const [img, nicheImg] = await Promise.all([
      loadImageFromBlob(sourceBlob),
      loadKioskNicheTemplate(),
    ]);
    const origW = img.naturalWidth || img.width;
    const origH = img.naturalHeight || img.height;
    if (origW < 16 || origH < 16) {
      return { blob: sourceBlob, filename: 'portrait.png', compositedWithNiche: false };
    }

    // Cap working scan size to <= 1200px longest side for fast, crisp BFS alpha matting
    const workScale = Math.min(1, 1200 / Math.max(origW, origH));
    const srcW = Math.max(32, Math.round(origW * workScale));
    const srcH = Math.max(32, Math.round(origH * workScale));

    const scanCanvas = document.createElement('canvas');
    scanCanvas.width = srcW;
    scanCanvas.height = srcH;
    const scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
    if (!scanCtx) {
      return { blob: sourceBlob, filename: 'portrait.png', compositedWithNiche: false };
    }

    scanCtx.clearRect(0, 0, srcW, srcH);
    scanCtx.imageSmoothingEnabled = true;
    scanCtx.imageSmoothingQuality = 'high';
    scanCtx.drawImage(img, 0, 0, srcW, srcH);

    const imgData = scanCtx.getImageData(0, 0, srcW, srcH);
    const data = imgData.data;
    const totalPixels = srcW * srcH;

    // 1. Detect whether the Pose 1 portrait sits on a light/white/transparent studio backdrop
    const visited = new Uint8Array(totalPixels);
    const bgMask = new Uint8Array(totalPixels);
    const queue = new Int32Array(totalPixels);
    let head = 0;
    let tail = 0;

    const isBorderBgSeed = (pIdx: number): boolean => {
      const o = pIdx * 4;
      const a = data[o + 3];
      if (a <= 28) return true;
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      return minC >= 218 && maxC - minC <= 22;
    };

    let borderCount = 0;
    let borderSeedCount = 0;
    const trySeed = (x: number, y: number) => {
      borderCount += 1;
      const idx = y * srcW + x;
      if (visited[idx]) return;
      if (isBorderBgSeed(idx)) {
        visited[idx] = 1;
        bgMask[idx] = 1;
        queue[tail++] = idx;
        borderSeedCount += 1;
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

    // Also check top + upper-side borders specifically so waist-up portraits whose bottom edge is
    // filled with clothing still reliably register as white-studio portraits
    let upperBorderTotal = 0;
    let upperBorderSeeds = 0;
    for (let x = 0; x < srcW; x += 1) {
      upperBorderTotal += 1;
      if (bgMask[x] === 1) upperBorderSeeds += 1;
    }
    const upperSideLimit = Math.floor(srcH * 0.6);
    for (let y = 1; y < upperSideLimit; y += 1) {
      upperBorderTotal += 2;
      if (bgMask[y * srcW] === 1) upperBorderSeeds += 1;
      if (bgMask[y * srcW + (srcW - 1)] === 1) upperBorderSeeds += 1;
    }

    const borderHasWhiteBg =
      (borderCount > 0 && borderSeedCount / borderCount >= 0.35) ||
      (upperBorderTotal > 0 && upperBorderSeeds / upperBorderTotal >= 0.55);

    if (borderHasWhiteBg && firebaseUser) {
      // Primary path: AI-assisted temple-arch compositing on the backend (/api/kiosk/composite-niche-portrait).
      // Semantically preserves 100% of white sarees, white dhotis, white hair, and white sacred forehead/body
      // markings (thiruman/vibhuti/tilak) while placing the character seamlessly inside the exact 800x1200 arch.
      try {
        const idToken = await firebaseUser.getIdToken();
        const uploadDataUrl = scanCanvas.toDataURL('image/png');
        const aiRes = await fetch('/api/kiosk/composite-niche-portrait', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            imageDataUrl: uploadDataUrl,
            characterName: characterName || '',
          }),
        });
        if (aiRes.ok) {
          const aiJson = (await aiRes.json().catch(() => ({}))) as { imageDataUrl?: string };
          if (aiJson.imageDataUrl) {
            const aiBlob = dataUrlToBlob(aiJson.imageDataUrl);
            if (aiBlob && aiBlob.size > 4096) {
              const result: PreparedKioskPortrait = {
                blob: aiBlob,
                filename: 'portrait.jpg',
                compositedWithNiche: true,
              };
              kioskPortraitCache.set(cacheKey, result);
              return result;
            }
          }
        }
      } catch {
        // Gracefully fall back to hardened pure-white-only canvas compositing below
      }
    }

    if (borderHasWhiteBg) {
      // Hardened fallback 4-edge BFS flood-fill: strictly removes ONLY near-pure #FFFFFF studio backdrop
      // (never bleeds into off-white sarees, white dhotis, white hair, or white sacred body markings,
      // and never punches holes inside enclosed foreground regions)
      const floorBandY = Math.floor(srcH * 0.82);
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % srcW;
        const cy = (cur - cx) / srcW;
        const co = cur * 4;
        const cr = data[co];
        const cg = data[co + 1];
        const cb = data[co + 2];

        const neighbors = [
          cx > 0 ? cur - 1 : -1,
          cx + 1 < srcW ? cur + 1 : -1,
          cy > 0 ? cur - srcW : -1,
          cy + 1 < srcH ? cur + srcW : -1,
        ];

        for (let k = 0; k < 4; k += 1) {
          const nIdx = neighbors[k];
          if (nIdx < 0 || visited[nIdx]) continue;
          const no = nIdx * 4;
          const na = data[no + 3];
          if (na <= 28) {
            visited[nIdx] = 1;
            bgMask[nIdx] = 1;
            queue[tail++] = nIdx;
            continue;
          }
          const nr = data[no];
          const ng = data[no + 1];
          const nb = data[no + 2];
          const nMin = nr < ng ? (nr < nb ? nr : nb) : ng < nb ? ng : nb;
          const nMax = nr > ng ? (nr > nb ? nr : nb) : ng > nb ? ng : nb;
          const nChroma = nMax - nMin;
          const dr = Math.abs(nr - cr);
          const dg = Math.abs(ng - cg);
          const db = Math.abs(nb - cb);
          const maxDelta = dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;

          const isPureStudioWhite = nMin >= 250 && nChroma <= 4;
          const isTightNearWhite = nMin >= 246 && nChroma <= 5 && maxDelta <= 5;
          const ny = (nIdx - (nIdx % srcW)) / srcW;
          const isBottomFloorShadow =
            ny >= floorBandY && nMin >= 185 && nChroma <= 6 && maxDelta <= 8;

          if (isPureStudioWhite || isTightNearWhite || isBottomFloorShadow) {
            visited[nIdx] = 1;
            bgMask[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }

      // Guard against accidentally flooding an almost blank image
      if (tail >= totalPixels * 0.97) {
        bgMask.fill(0);
      }
    }

    // 2. Measure tight foreground bounding box + upper-body visual centerline (ignoring thin staffs/flags)
    const rowCounts = new Int32Array(srcH);
    const colCounts = new Int32Array(srcW);
    for (let y = 0; y < srcH; y += 1) {
      const rowOff = y * srcW;
      for (let x = 0; x < srcW; x += 1) {
        const idx = rowOff + x;
        const isFg = borderHasWhiteBg ? bgMask[idx] === 0 : data[idx * 4 + 3] > 28;
        if (isFg) {
          rowCounts[y] += 1;
          colCounts[x] += 1;
        }
      }
    }

    const minRowPixels = Math.max(3, Math.round(srcW * 0.006));
    const minColPixels = Math.max(3, Math.round(srcH * 0.006));

    let minY = 0;
    while (minY < srcH && rowCounts[minY] < minRowPixels) minY += 1;
    let maxY = srcH - 1;
    while (maxY > minY && rowCounts[maxY] < minRowPixels) maxY -= 1;

    let minX = 0;
    while (minX < srcW && colCounts[minX] < minColPixels) minX += 1;
    let maxX = srcW - 1;
    while (maxX > minX && colCounts[maxX] < minColPixels) maxX -= 1;

    if (maxX <= minX || maxY <= minY) {
      minX = 0;
      minY = 0;
      maxX = srcW - 1;
      maxY = srcH - 1;
    }

    const boxW = Math.max(1, maxX - minX + 1);
    const boxH = Math.max(1, maxY - minY + 1);
    const boxAspect = boxH / boxW;
    const touchesBottomEdge = maxY >= srcH - 4 && rowCounts[srcH - 1] >= Math.max(12, Math.round(boxW * 0.2));

    // Find visual center of the person's head & torso by tracking the widest contiguous
    // horizontal foreground run per row in the upper 45% (prevents a side staff/flag from pulling off-center)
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
        const idx = rowOff + x;
        const isFg = borderHasWhiteBg ? bgMask[idx] === 0 : data[idx * 4 + 3] > 28;
        if (isFg) {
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
      if (bestLen >= 6 && bestStart >= 0) {
        const runMid = bestStart + bestLen * 0.5;
        weightedCenterSum += runMid * bestLen;
        weightTotal += bestLen;
      }
    }
    const bodyCenterX = weightTotal > 0 ? weightedCenterSum / weightTotal : (minX + maxX) * 0.5;

    // 3. Apply crisp alpha mask + anti-aliased white-fringe decontamination onto foreground canvas
    if (borderHasWhiteBg) {
      const edgeRing1 = new Uint8Array(totalPixels);
      for (let y = 0; y < srcH; y += 1) {
        const rowOff = y * srcW;
        for (let x = 0; x < srcW; x += 1) {
          const idx = rowOff + x;
          if (bgMask[idx] === 1) {
            data[idx * 4 + 3] = 0;
            continue;
          }
          const touchesBg =
            (x > 0 && bgMask[idx - 1] === 1) ||
            (x + 1 < srcW && bgMask[idx + 1] === 1) ||
            (y > 0 && bgMask[idx - srcW] === 1) ||
            (y + 1 < srcH && bgMask[idx + srcW] === 1);
          if (touchesBg) edgeRing1[idx] = 1;
        }
      }

      // Soften and un-premultiply white halo pixels along foreground silhouette
      for (let i = 0; i < totalPixels; i += 1) {
        if (edgeRing1[i] !== 1) continue;
        const o = i * 4;
        const r = data[o];
        const g = data[o + 1];
        const b = data[o + 2];
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const chroma = maxC - minC;
        if (minC >= 200 && chroma <= 26) {
          const alphaFrac = Math.max(0, Math.min(1, (248 - minC) / 50));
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
    }

    // 4. Composite onto exact 800x1200 carved temple niche (/assets/temple/niche.jpg)
    const outCanvas = document.createElement('canvas');
    outCanvas.width = KIOSK_PORTRAIT_W;
    outCanvas.height = KIOSK_PORTRAIT_H;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) {
      return { blob: sourceBlob, filename: 'portrait.png', compositedWithNiche: false };
    }

    outCtx.imageSmoothingEnabled = true;
    outCtx.imageSmoothingQuality = 'high';

    let didCompositeNiche = false;
    if (nicheImg && borderHasWhiteBg) {
      didCompositeNiche = true;
      // Draw the carved sandstone arch template full-bleed (800x1200)
      outCtx.drawImage(nicheImg, 0, 0, KIOSK_PORTRAIT_W, KIOSK_PORTRAIT_H);

      // Pixel-verified inner arch geometry of niche.jpg (800x1200):
      // - Carved lotus finial + marigold tip ends at y = 200
      // - Marigold garland curves down to y ~ 245 at x = 200..600
      // - Inner golden sandstone wall sits cleanly between x = 92 and x = 708 (width = 616px)
      // - Sandstone floor slab seam is at y = 1120; standing feet rest at y = 1152 between the two diyas
      const FLOOR_FEET_Y = 1152;
      const isFullBodyStanding = !touchesBottomEdge && boxAspect >= 1.55;

      const maxAllowedW = isFullBodyStanding ? 580 : 536;
      const headTopY = isFullBodyStanding ? 208 : 222;
      const maxAllowedH = FLOOR_FEET_Y - headTopY; // 944px standing, 930px seated/3-4

      const scale = Math.min(maxAllowedW / boxW, maxAllowedH / boxH);
      const drawW = boxW * scale;
      const drawH = boxH * scale;

      // Center character's head & upper torso at exact arch center (x = 400),
      // clamping softly so nothing clips off the carved stone pillars
      const torsoOffsetInBox = bodyCenterX - minX;
      let drawX = KIOSK_PORTRAIT_W * 0.5 - torsoOffsetInBox * scale;
      const pillarMargin = isFullBodyStanding ? 76 : 96;
      if (drawX < pillarMargin) drawX = pillarMargin;
      if (drawX + drawW > KIOSK_PORTRAIT_W - pillarMargin) {
        drawX = KIOSK_PORTRAIT_W - pillarMargin - drawW;
      }

      // Vertical placement:
      // - Standing full-body figures keep head cleanly below carved marigold finial (y=208..232)
      //   and feet grounded on the sandstone floor (y=1152)
      // - Seated / waist-up portraits ALWAYS keep head cleanly below the marigold arch (y=222)
      //   so both the Kiosk grid card (top slice) and Speak screen frame the face identically to Saint Thyagaraja
      const drawY =
        isFullBodyStanding && FLOOR_FEET_Y - drawH <= 238
          ? FLOOR_FEET_Y - drawH
          : headTopY;

      const isCroppedMidBody = touchesBottomEdge && drawY + drawH < 1090;

      if (!isCroppedMidBody) {
        // Paint a subtle grounded warm contact shadow under the feet/seated base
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

        // Draw crisp, 100% opaque character foreground directly inside the arch
        outCtx.drawImage(scanCanvas, minX, minY, boxW, boxH, drawX, drawY, drawW, drawH);
      } else {
        // Cropped waist-up/bust Pose 1: feather bottom 14% smoothly into the golden niche so there
        // is never a harsh severed horizontal line floating in mid-air on the tall Speak screen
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
    } else {
      // Non-white full-bleed custom photo fallback: cover cleanly to 800x1200 anchored top-center
      const coverScale = Math.max(KIOSK_PORTRAIT_W / srcW, KIOSK_PORTRAIT_H / srcH);
      const dw = srcW * coverScale;
      const dh = srcH * coverScale;
      const dx = (KIOSK_PORTRAIT_W - dw) * 0.5;
      const dy = 0;
      outCtx.fillStyle = '#140709';
      outCtx.fillRect(0, 0, KIOSK_PORTRAIT_W, KIOSK_PORTRAIT_H);
      outCtx.drawImage(scanCanvas, 0, 0, srcW, srcH, dx, dy, dw, dh);
    }

    const jpegBlob = await new Promise<Blob | null>((resolve) =>
      outCanvas.toBlob((b) => resolve(b), 'image/jpeg', 0.92)
    );
    if (jpegBlob && jpegBlob.size > 1024 && jpegBlob.size <= 19 * 1024 * 1024) {
      const result: PreparedKioskPortrait = {
        blob: jpegBlob,
        filename: 'portrait.jpg',
        compositedWithNiche: didCompositeNiche,
      };
      kioskPortraitCache.set(cacheKey, result);
      return result;
    }
  } catch {
    // Fallback to original Pose 1 blob if canvas processing fails
  }

  const mime = (sourceBlob.type || 'image/png').toLowerCase();
  const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
  return { blob: sourceBlob, filename: `portrait.${ext}`, compositedWithNiche: false };
  })();

  inFlightKioskPortraits.set(cacheKey, runPromise);
  try {
    return await runPromise;
  } finally {
    inFlightKioskPortraits.delete(cacheKey);
  }
}

function buildBridgeHeaders(params: {
  monitorToken: string;
  managementUsername?: string;
  managementPassword?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {};
  if (params.monitorToken.trim()) {
    headers.Authorization = `Bearer ${params.monitorToken.trim()}`;
  }
  if (params.managementUsername?.trim()) {
    headers['X-Management-Username'] = params.managementUsername.trim();
  }
  if (params.managementPassword) {
    headers['X-Management-Password'] = params.managementPassword;
  }
  return headers;
}

export interface NativeAvatarRecord {
  id?: string;
  name?: string;
  avatarName?: string;
  displayName?: string;
  description?: string;
}

export interface HoloBoxAvatarsStatusResult {
  reachable: boolean;
  avatarsUrl: string;
  avatarsCount: number;
  avatarPresent: boolean;
  existingAvatarId?: string;
  pluginVersion?: string;
  supportsDirectDraft?: boolean;
  supportsDirectUpdate?: boolean;
  needsManagementLogin?: boolean;
  needsPluginUpdate?: boolean;
  missingOrigin?: boolean;
  offline?: boolean;
  error?: string;
}

async function diagnoseHoloBoxNetworkFailure(
  origin: string,
  monitorToken: string
): Promise<{
  offline?: boolean;
  needsPluginUpdate?: boolean;
  missingOrigin?: boolean;
  error: string;
}> {
  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  // Step 1: Check whether the HoloBox is reachable at all over Tailscale (no-cors bypasses CORS)
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 3500);
  try {
    await fetch(`${origin}/management/login`, {
      mode: 'no-cors',
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch {
    return {
      offline: true,
      error: `Cannot reach ${origin}. Make sure the HoloBox is powered on and Tailscale is connected on this device.`,
    };
  } finally {
    window.clearTimeout(timer);
  }

  // Step 2: HoloBox IS online! Probe /management/monitor/avatars with minimal headers first
  // (catches transient server restarts, dropped uploads, or older CORS preflight rules)
  try {
    const simpleAvatarProbe = await fetch(`${origin}/management/monitor/avatars?t=${Date.now()}`, {
      method: 'GET',
      cache: 'no-store',
      credentials: monitorToken.trim() ? 'omit' : 'include',
      headers: monitorToken.trim() ? { Authorization: `Bearer ${monitorToken.trim()}` } : {},
    });
    if (simpleAvatarProbe.status === 200 || simpleAvatarProbe.status === 401) {
      const probeJson = (await simpleAvatarProbe.json().catch(() => ({}))) as {
        pluginVersion?: string;
        discovered?: { supportsDirectDraft?: boolean };
      };
      if (probeJson.discovered?.supportsDirectDraft !== true) {
        return {
          needsPluginUpdate: true,
          error: `HoloBox is still running an older plugin in memory (${probeJson.pluginVersion || 'pre-v7'}). Restart server.js (or reboot the HoloBox) after installing the latest bundle so the v8 streaming bridge loads.`,
        };
      }
      return {
        error:
          'Connection dropped mid-request, but HoloBox is back online. Click Check or retry.',
      };
    }
  } catch {
    // Still failed on /management/monitor/avatars
  }

  // Step 3: Probe existing /management/monitor/reboot with GET (safe, never reboots)
  // to check whether ALLOWED_MONITOR_ORIGINS already permits this Studio origin.
  try {
    const probeRes = await fetch(`${origin}/management/monitor/reboot`, {
      method: 'GET',
      cache: 'no-store',
      credentials: monitorToken.trim() ? 'omit' : 'include',
      headers: monitorToken.trim() ? { Authorization: `Bearer ${monitorToken.trim()}` } : {},
    });
    if (probeRes.status === 405 || probeRes.status === 401 || probeRes.status === 200) {
      return {
        needsPluginUpdate: true,
        error:
          'HoloBox is online (monitor/reboot responded HTTP ' +
          probeRes.status +
          '), but /management/monitor/avatars dropped or was not loaded by the running server.js yet. Make sure BharatHeritageLive restarted after install-temple-ui.sh, then click Check.',
      };
    }
  } catch {
    // Also blocked by CORS on /management/monitor/reboot
  }

  return {
    missingOrigin: true,
    needsPluginUpdate: true,
    error: `HoloBox is online, but ${currentOrigin || 'this Studio URL'} is not allowed yet (CORS blocked) or the updated plugin is not installed yet. Install the updated bundle below once to enable uploads from this URL.`,
  };
}

export async function verifyHoloBoxAvatarsConnection(params: {
  host: string;
  monitorToken: string;
  avatarName?: string;
  preferredAvatarId?: string;
  managementUsername?: string;
  managementPassword?: string;
}): Promise<HoloBoxAvatarsStatusResult> {
  const origin = normalizeHoloBoxOrigin(params.host);
  const avatarsUrl = `${origin}/management/avatars`;
  try {
    const res = await fetch(`${origin}/management/monitor/avatars?t=${Date.now()}`, {
      method: 'GET',
      cache: 'no-store',
      credentials: params.monitorToken.trim() ? 'omit' : 'include',
      headers: buildBridgeHeaders(params),
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const data = contentType.includes('application/json')
      ? ((await res.json().catch(() => ({}))) as {
          ok?: boolean;
          pluginVersion?: string;
          avatars?: NativeAvatarRecord[];
          count?: number;
          needsManagementLogin?: boolean;
          loginError?: string;
          error?: string;
          discovered?: { supportsDirectDraft?: boolean; supportsDirectUpdate?: boolean };
        })
      : {};

    if (res.status === 404 || (!contentType.includes('application/json') && res.ok)) {
      return {
        reachable: false,
        avatarsUrl,
        avatarsCount: 0,
        avatarPresent: false,
        needsPluginUpdate: true,
        error:
          'HoloBox is online, but the updated kiosk-monitor-plugin.js has not been installed on heritage_hologram@100.72.240.33 yet. Install the bundle below once, then retry.',
      };
    }

    if (res.status === 401 && data.needsManagementLogin) {
      return {
        reachable: true,
        avatarsUrl,
        avatarsCount: 0,
        avatarPresent: false,
        needsManagementLogin: true,
        error:
          data.error ||
          'Enter your /management login username and password below to connect to /management/avatars.',
      };
    }

    if (res.status === 401) {
      return {
        reachable: false,
        avatarsUrl,
        avatarsCount: 0,
        avatarPresent: false,
        error: 'Unauthorized (401) — check your Monitor Token in Live Feed settings.',
      };
    }

    if (res.status === 403) {
      return {
        reachable: false,
        avatarsUrl,
        avatarsCount: 0,
        avatarPresent: false,
        missingOrigin: true,
        error: `Origin blocked (403) — add ${window.location.origin} to ALLOWED_MONITOR_ORIGINS on the HoloBox.`,
      };
    }

    if (!res.ok || data.ok !== true || !Array.isArray(data.avatars)) {
      return {
        reachable: false,
        avatarsUrl,
        avatarsCount: 0,
        avatarPresent: false,
        error: data.error || `HoloBox returned HTTP ${res.status}.`,
      };
    }

    const targetLower = (params.avatarName || '').trim().toLowerCase();
    const preferredIdLower = (params.preferredAvatarId || '').trim().toLowerCase();
    const matchedAvatar = data.avatars.find((item) => {
      const id = String(item?.id || '').trim().toLowerCase();
      if (preferredIdLower && id === preferredIdLower) return true;
      const n = String(item?.name || item?.avatarName || item?.displayName || '')
        .trim()
        .toLowerCase();
      return Boolean(targetLower && n === targetLower);
    });
    const avatarPresent = Boolean(matchedAvatar);
    const existingAvatarId = matchedAvatar?.id ? String(matchedAvatar.id).trim() : undefined;

    const supportsDirectDraft = data.discovered?.supportsDirectDraft === true;
    const supportsDirectUpdate = data.discovered?.supportsDirectUpdate === true;
    const stalePlugin = !supportsDirectDraft;

    return {
      reachable: true,
      avatarsUrl,
      avatarsCount: data.avatars.length,
      avatarPresent,
      existingAvatarId,
      pluginVersion: data.pluginVersion,
      supportsDirectDraft,
      supportsDirectUpdate,
      needsPluginUpdate: stalePlugin,
      needsManagementLogin: data.needsManagementLogin === true,
      error: stalePlugin
        ? `HoloBox is still running an older plugin in memory (${data.pluginVersion || 'pre-v7'}). Run 1. Download Bundle + 2. Copy below, and if server.js doesn't restart automatically, reboot the HoloBox from Live Feed.`
        : data.needsManagementLogin === true
          ? data.loginError ||
            'Enter your /management login username and password below to create new avatars in /management/avatars.'
          : undefined,
    };
  } catch {
    const diag = await diagnoseHoloBoxNetworkFailure(origin, params.monitorToken);
    return {
      reachable: false,
      avatarsUrl,
      avatarsCount: 0,
      avatarPresent: false,
      ...diag,
    };
  }
}

export interface CreateAvatarOnHoloBoxInput {
  host: string;
  monitorToken: string;
  char: CanonicalCharacter;
  avatarName: string;
  description: string;
  systemPrompt: string;
  existingAvatarId?: string;
  introOption?: CharacterVideoOption | null;
  listeningOption: CharacterVideoOption;
  speakingOption: CharacterVideoOption;
  managementUsername?: string;
  managementPassword?: string;
  firebaseUser?: User | null;
  onProgress?: (statusText: string) => void;
}

export interface CreateAvatarOnHoloBoxResult {
  origin: string;
  avatarsUrl: string;
  avatarId?: string;
  updated?: boolean;
  verified: boolean;
  avatarsCount: number | null;
}

export class HoloBoxAuthRequiredError extends Error {
  needsManagementLogin = true;
  constructor(message: string) {
    super(message);
    this.name = 'HoloBoxAuthRequiredError';
  }
}

export class HoloBoxPluginUpdateError extends Error {
  needsPluginUpdate = true;
  constructor(message: string) {
    super(message);
    this.name = 'HoloBoxPluginUpdateError';
  }
}

function postMultipartWithProgress(params: {
  url: string;
  formData: FormData;
  monitorToken: string;
  managementUsername?: string;
  managementPassword?: string;
  onPercent?: (pct: number) => void;
}): Promise<{ status: number; json: Record<string, unknown>; rawText: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', params.url, true);
    xhr.withCredentials = !params.monitorToken.trim();
    if (params.monitorToken.trim()) {
      xhr.setRequestHeader('Authorization', `Bearer ${params.monitorToken.trim()}`);
    }
    if (params.managementUsername?.trim()) {
      xhr.setRequestHeader('X-Management-Username', params.managementUsername.trim());
    }
    if (params.managementPassword) {
      xhr.setRequestHeader('X-Management-Password', params.managementPassword);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
        params.onPercent?.(pct);
      }
    };

    xhr.onload = () => {
      const rawText = xhr.responseText || '';
      let json: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object') {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        json = {};
      }
      resolve({ status: xhr.status, json, rawText });
    };

    xhr.onerror = () => {
      reject(
        new Error(
          `Network error while uploading to ${params.url}. Check Tailscale connection and ALLOWED_MONITOR_ORIGINS.`
        )
      );
    };
    xhr.ontimeout = () => {
      reject(new Error('Upload timed out while sending avatar videos to the HoloBox.'));
    };
    xhr.timeout = 600_000;
    xhr.send(params.formData);
  });
}

async function detectImageBlobContentType(blob: Blob): Promise<'image/png' | 'image/jpeg' | 'image/webp'> {
  try {
    const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (
      header.length >= 8 &&
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47
    ) {
      return 'image/png';
    }
    if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return 'image/jpeg';
    }
    if (
      header.length >= 12 &&
      header[0] === 0x52 &&
      header[1] === 0x49 &&
      header[2] === 0x46 &&
      header[3] === 0x46 &&
      header[8] === 0x57 &&
      header[9] === 0x45 &&
      header[10] === 0x42 &&
      header[11] === 0x50
    ) {
      return 'image/webp';
    }
  } catch {
    // Fall back to declared type
  }
  const declared = (blob.type || '').toLowerCase();
  if (declared.includes('jpeg') || declared.includes('jpg')) return 'image/jpeg';
  if (declared.includes('webp')) return 'image/webp';
  return 'image/png';
}

function putBlobWithProgress(params: {
  url: string;
  blob: Blob;
  contentType: string;
  monitorToken: string;
  managementUsername?: string;
  managementPassword?: string;
  onLoadedBytes?: (loaded: number) => void;
}): Promise<{ status: number; json: Record<string, unknown>; rawText: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', params.url, true);
    xhr.withCredentials = !params.monitorToken.trim();
    xhr.setRequestHeader('Content-Type', params.contentType);
    if (params.monitorToken.trim()) {
      xhr.setRequestHeader('Authorization', `Bearer ${params.monitorToken.trim()}`);
    }
    if (params.managementUsername?.trim()) {
      xhr.setRequestHeader('X-Management-Username', params.managementUsername.trim());
    }
    if (params.managementPassword) {
      xhr.setRequestHeader('X-Management-Password', params.managementPassword);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        params.onLoadedBytes?.(ev.loaded);
      }
    };

    xhr.onload = () => {
      params.onLoadedBytes?.(params.blob.size);
      const rawText = xhr.responseText || '';
      let json: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object') {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        json = {};
      }
      resolve({ status: xhr.status, json, rawText });
    };

    xhr.onerror = () => {
      reject(
        new Error(
          `Network error while streaming asset to ${params.url}. Check Tailscale connection.`
        )
      );
    };
    xhr.timeout = 0;
    xhr.send(params.blob);
  });
}

export async function createAvatarInHoloBoxManagement(
  input: CreateAvatarOnHoloBoxInput
): Promise<CreateAvatarOnHoloBoxResult> {
  const origin = normalizeHoloBoxOrigin(input.host);
  const avatarsUrl = `${origin}/management/avatars`;
  const slug =
    input.avatarName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'avatar';

  // 0. Fast preflight auth check so login errors surface in <1s before uploading large MP4 videos
  input.onProgress?.(`Verifying access to ${avatarsUrl}...`);
  const preflight = await verifyHoloBoxAvatarsConnection({
    host: input.host,
    monitorToken: input.monitorToken,
    avatarName: input.avatarName,
    preferredAvatarId: input.existingAvatarId || input.char.kioskAvatarId,
    managementUsername: input.managementUsername,
    managementPassword: input.managementPassword,
  });
  if (preflight.needsPluginUpdate) {
    throw new HoloBoxPluginUpdateError(
      preflight.error ||
        'Install the updated HoloBox plugin bundle once on heritage_hologram@100.72.240.33, then retry.'
    );
  }
  if (preflight.needsManagementLogin) {
    throw new HoloBoxAuthRequiredError(
      preflight.error ||
        'Enter your /management login username and password to create this avatar in /management/avatars.'
    );
  }
  if (!preflight.reachable) {
    throw new Error(preflight.error || `Cannot reach ${avatarsUrl}.`);
  }

  const resolvedExistingId = preflight.existingAvatarId;
  const shouldUpdateInPlace = Boolean(resolvedExistingId);

  if (shouldUpdateInPlace && !preflight.supportsDirectUpdate) {
    throw new HoloBoxPluginUpdateError(
      `${input.avatarName} is already on the HoloBox (${resolvedExistingId}). Install the updated v9 HoloBox plugin bundle below once (1. Download Bundle + 2. Copy) so you can update existing avatars in place and auto-refresh the Hologram display.`
    );
  }

  // 1. Resolve Static Image strictly from Pose 1 (AI-composited to 800x1200 carved temple arch) + videos in parallel
  const pose1Url = getCharacterImages(input.char)[0]?.url || input.char.imageUrl;
  input.onProgress?.(`Framing ${input.avatarName} into the temple arch & preparing videos...`);
  const [staticImage, listeningBlob, speakingBlob, introBlob] = await Promise.all([
    prepareKioskPortraitFromPose1(pose1Url, input.firebaseUser, input.avatarName),
    resolveVideoOptionBlob(input.listeningOption, input.firebaseUser, input.onProgress),
    resolveVideoOptionBlob(input.speakingOption, input.firebaseUser, input.onProgress),
    input.introOption
      ? resolveVideoOptionBlob(input.introOption, input.firebaseUser, input.onProgress)
      : Promise.resolve(null),
  ]);

  // 1a. In-place update path for existing avatars (updates Pose 1 image, videos, description & prompt with zero duplicates)
  if (shouldUpdateInPlace && resolvedExistingId && preflight.supportsDirectUpdate) {
    if (!staticImage) {
      throw new Error(
        `Pose 1 portrait image is required for ${input.avatarName} in /management/avatars.`
      );
    }

    const commonHeaders = buildBridgeHeaders({
      monitorToken: input.monitorToken,
      managementUsername: input.managementUsername,
      managementPassword: input.managementPassword,
    });
    const imageMime = await detectImageBlobContentType(staticImage.blob);
    const encId = encodeURIComponent(resolvedExistingId);
    const uploadQueue: Array<{
      key: string;
      label: string;
      url: string;
      blob: Blob;
      contentType: string;
    }> = [
      {
        key: 'image',
        label: 'Pose 1 portrait',
        url: `${origin}/management/monitor/avatars/existing/${encId}/image`,
        blob: staticImage.blob,
        contentType: imageMime,
      },
      {
        key: 'listening',
        label: 'listening video',
        url: `${origin}/management/monitor/avatars/existing/${encId}/video/listening`,
        blob: listeningBlob,
        contentType: 'video/mp4',
      },
      {
        key: 'speaking',
        label: 'speaking video',
        url: `${origin}/management/monitor/avatars/existing/${encId}/video/speaking`,
        blob: speakingBlob,
        contentType: 'video/mp4',
      },
      ...(introBlob
        ? [
            {
              key: 'intro',
              label: 'intro video',
              url: `${origin}/management/monitor/avatars/existing/${encId}/video/intro`,
              blob: introBlob,
              contentType: 'video/mp4',
            },
          ]
        : []),
    ];

    const totalBytes = uploadQueue.reduce((sum, item) => sum + item.blob.size, 0);
    const loadedByKey: Record<string, number> = {};
    const reportCombinedProgress = () => {
      const loaded = Object.values(loadedByKey).reduce((sum, n) => sum + n, 0);
      const pct = totalBytes > 0 ? Math.min(99, Math.round((loaded / totalBytes) * 100)) : 0;
      const loadedMb = (loaded / 1024 / 1024).toFixed(1);
      const totalMbStr = (totalBytes / 1024 / 1024).toFixed(1);
      input.onProgress?.(
        `Reuploading ${input.avatarName} to HoloBox (${loadedMb} / ${totalMbStr} MB · ${pct}%)...`
      );
    };
    reportCombinedProgress();

    // Upload sequentially for existing avatar so managementSession.avatar stays cleanly locked
    for (const item of uploadQueue) {
      let succeeded = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        loadedByKey[item.key] = 0;
        const putRes = await putBlobWithProgress({
          url: item.url,
          blob: item.blob,
          contentType: item.contentType,
          monitorToken: input.monitorToken,
          managementUsername: input.managementUsername,
          managementPassword: input.managementPassword,
          onLoadedBytes: (n) => {
            loadedByKey[item.key] = n;
            reportCombinedProgress();
          },
        });
        if (putRes.status === 200 && putRes.json.ok === true) {
          succeeded = true;
          break;
        }
        if (attempt === 0 && (putRes.status === 401 || putRes.status >= 500)) {
          continue;
        }
        if (putRes.status === 401 && putRes.json.needsManagementLogin) {
          throw new HoloBoxAuthRequiredError(
            String(putRes.json.error || `Management login required while updating ${item.label}.`)
          );
        }
        throw new Error(
          String(putRes.json.error || `Failed to update ${item.label} (HTTP ${putRes.status}).`)
        );
      }
      if (!succeeded) {
        throw new Error(`Failed to update ${item.label}.`);
      }
    }

    input.onProgress?.(`Updating ${input.avatarName} description & system prompt...`);
    const detRes = await fetch(
      `${origin}/management/monitor/avatars/existing/${encId}/details`,
      {
        method: 'POST',
        cache: 'no-store',
        credentials: input.monitorToken.trim() ? 'omit' : 'include',
        headers: { ...commonHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: input.description.trim(),
          systemPrompt: input.systemPrompt.trim(),
        }),
      }
    );
    const detJson = (await detRes.json().catch(() => ({}))) as {
      ok?: boolean;
      verified?: boolean;
      avatarsCount?: number | null;
      needsManagementLogin?: boolean;
      error?: string;
    };
    if (detRes.status === 401 && detJson.needsManagementLogin) {
      throw new HoloBoxAuthRequiredError(
        detJson.error || 'Management login required to save updated avatar details.'
      );
    }
    if (!detRes.ok || detJson.ok !== true) {
      throw new Error(
        detJson.error || `Failed to update ${input.avatarName} details (HTTP ${detRes.status}).`
      );
    }

    return {
      origin,
      avatarsUrl,
      avatarId: resolvedExistingId,
      updated: true,
      verified: detJson.verified === true,
      avatarsCount: typeof detJson.avatarsCount === 'number' ? detJson.avatarsCount : preflight.avatarsCount,
    };
  }

  // 1b. Fast zero-copy direct streaming 4-step draft path for new avatars
  if (preflight.supportsDirectDraft) {
    if (!staticImage) {
      throw new Error(
        `A static portrait image is required for ${input.avatarName} in /management/avatars.`
      );
    }

    const commonHeaders = buildBridgeHeaders({
      monitorToken: input.monitorToken,
      managementUsername: input.managementUsername,
      managementPassword: input.managementPassword,
    });
    const detailsBody = JSON.stringify({
      name: input.avatarName.trim(),
      description: input.description.trim(),
      systemPrompt: input.systemPrompt.trim(),
    });

    input.onProgress?.(`Creating draft for ${input.avatarName} on HoloBox...`);
    const prepRes = await fetch(`${origin}/management/monitor/avatars/prepare`, {
      method: 'POST',
      cache: 'no-store',
      credentials: input.monitorToken.trim() ? 'omit' : 'include',
      headers: { ...commonHeaders, 'Content-Type': 'application/json' },
      body: detailsBody,
    });
    const prepJson = (await prepRes.json().catch(() => ({}))) as {
      ok?: boolean;
      avatarId?: string;
      needsManagementLogin?: boolean;
      error?: string;
    };
    if (prepRes.status === 401 && prepJson.needsManagementLogin) {
      throw new HoloBoxAuthRequiredError(
        prepJson.error || 'Management login required to prepare avatar draft.'
      );
    }
    if (!prepRes.ok || !prepJson.ok || !prepJson.avatarId) {
      throw new Error(prepJson.error || `Unable to prepare avatar draft (HTTP ${prepRes.status}).`);
    }

    const avatarId = prepJson.avatarId;
    const imageMime = await detectImageBlobContentType(staticImage.blob);
    const uploadQueue: Array<{
      key: string;
      label: string;
      url: string;
      blob: Blob;
      contentType: string;
    }> = [
      {
        key: 'image',
        label: 'Pose 1 portrait',
        url: `${origin}/management/monitor/avatars/draft/${encodeURIComponent(avatarId)}/image`,
        blob: staticImage.blob,
        contentType: imageMime,
      },
      {
        key: 'listening',
        label: 'listening video',
        url: `${origin}/management/monitor/avatars/draft/${encodeURIComponent(avatarId)}/video/listening`,
        blob: listeningBlob,
        contentType: 'video/mp4',
      },
      {
        key: 'speaking',
        label: 'speaking video',
        url: `${origin}/management/monitor/avatars/draft/${encodeURIComponent(avatarId)}/video/speaking`,
        blob: speakingBlob,
        contentType: 'video/mp4',
      },
      ...(introBlob
        ? [
            {
              key: 'intro',
              label: 'intro video',
              url: `${origin}/management/monitor/avatars/draft/${encodeURIComponent(avatarId)}/video/intro`,
              blob: introBlob,
              contentType: 'video/mp4',
            },
          ]
        : []),
    ];

    const totalBytes = uploadQueue.reduce((sum, item) => sum + item.blob.size, 0);
    const loadedByKey: Record<string, number> = {};
    const reportCombinedProgress = () => {
      const loaded = Object.values(loadedByKey).reduce((sum, n) => sum + n, 0);
      const pct = totalBytes > 0 ? Math.min(99, Math.round((loaded / totalBytes) * 100)) : 0;
      const loadedMb = (loaded / 1024 / 1024).toFixed(1);
      const totalMbStr = (totalBytes / 1024 / 1024).toFixed(1);
      input.onProgress?.(
        `Streaming ${input.avatarName} to HoloBox (${loadedMb} / ${totalMbStr} MB · ${pct}%)...`
      );
    };
    reportCombinedProgress();

    const uploadOneAsset = async (item: (typeof uploadQueue)[number]) => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        loadedByKey[item.key] = 0;
        const putRes = await putBlobWithProgress({
          url: item.url,
          blob: item.blob,
          contentType: item.contentType,
          monitorToken: input.monitorToken,
          managementUsername: input.managementUsername,
          managementPassword: input.managementPassword,
          onLoadedBytes: (n) => {
            loadedByKey[item.key] = n;
            reportCombinedProgress();
          },
        });
        if (putRes.status === 200 && putRes.json.ok === true) {
          return;
        }
        // Retry once automatically if the session refreshed or had a transient bounce
        if (attempt === 0 && (putRes.status === 401 || putRes.status >= 500)) {
          continue;
        }
        if (putRes.status === 401 && putRes.json.needsManagementLogin) {
          throw new HoloBoxAuthRequiredError(
            String(putRes.json.error || `Management login required while uploading ${item.label}.`)
          );
        }
        throw new Error(
          String(putRes.json.error || `Failed to upload ${item.label} (HTTP ${putRes.status}).`)
        );
      }
    };

    // Stream with concurrency 2 to saturate Tailscale upload link cleanly without stalling
    let cursor = 0;
    const workerCount = Math.min(2, uploadQueue.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < uploadQueue.length) {
          const nextItem = uploadQueue[cursor++];
          await uploadOneAsset(nextItem);
        }
      })
    );

    input.onProgress?.(`Finalizing ${input.avatarName} in ${avatarsUrl}...`);
    const finRes = await fetch(
      `${origin}/management/monitor/avatars/draft/${encodeURIComponent(avatarId)}/finalize`,
      {
        method: 'POST',
        cache: 'no-store',
        credentials: input.monitorToken.trim() ? 'omit' : 'include',
        headers: { ...commonHeaders, 'Content-Type': 'application/json' },
        body: detailsBody,
      }
    );
    const finJson = (await finRes.json().catch(() => ({}))) as {
      ok?: boolean;
      verified?: boolean;
      avatarsCount?: number | null;
      needsManagementLogin?: boolean;
      error?: string;
    };
    if (finRes.status === 401 && finJson.needsManagementLogin) {
      throw new HoloBoxAuthRequiredError(
        finJson.error || 'Management login required to finalize avatar.'
      );
    }
    if (!finRes.ok || finJson.ok !== true) {
      throw new Error(
        finJson.error || `Failed to finalize ${input.avatarName} (HTTP ${finRes.status}).`
      );
    }

    return {
      origin,
      avatarsUrl,
      avatarId,
      updated: false,
      verified: finJson.verified === true,
      avatarsCount: typeof finJson.avatarsCount === 'number' ? finJson.avatarsCount : null,
    };
  }

  // 2. Fallback: single multipart/form-data upload for older plugin versions
  const formData = new FormData();
  formData.append('name', input.avatarName.trim());
  formData.append('description', input.description.trim());
  formData.append('systemPrompt', input.systemPrompt.trim());
  if (input.managementUsername?.trim()) {
    formData.append('managementUsername', input.managementUsername.trim());
  }
  if (input.managementPassword) {
    formData.append('managementPassword', input.managementPassword);
  }
  if (staticImage) {
    formData.append('staticImage', staticImage.blob, `${slug}_${staticImage.filename}`);
  }
  if (introBlob) {
    formData.append('introVideo', introBlob, `${slug}_intro.mp4`);
  }
  formData.append('listeningVideo', listeningBlob, `${slug}_listening.mp4`);
  formData.append('speakingVideo', speakingBlob, `${slug}_speaking.mp4`);

  const totalMb = (
    ((staticImage?.blob.size || 0) +
      (introBlob?.size || 0) +
      listeningBlob.size +
      speakingBlob.size) /
    1024 /
    1024
  ).toFixed(1);

  input.onProgress?.(`Uploading ${input.avatarName} (${totalMb} MB) to ${avatarsUrl}...`);

  let resp: { status: number; json: Record<string, unknown>; rawText: string };
  try {
    resp = await postMultipartWithProgress({
      url: `${origin}/management/monitor/avatars`,
      formData,
      monitorToken: input.monitorToken,
      managementUsername: input.managementUsername,
      managementPassword: input.managementPassword,
      onPercent: (pct) => {
        input.onProgress?.(
          pct < 99
            ? `Uploading ${input.avatarName} (${totalMb} MB) to ${avatarsUrl}... ${pct}%`
            : `Creating ${input.avatarName} in ${avatarsUrl}...`
        );
      },
    });
  } catch {
    const diag = await diagnoseHoloBoxNetworkFailure(origin, input.monitorToken);
    throw new Error(diag.error);
  }

  if (resp.status === 404) {
    throw new HoloBoxPluginUpdateError(
      `HoloBox is online, but the updated kiosk-monitor-plugin.js has not been installed on heritage_hologram@100.72.240.33 yet. Use Download Bundle + Copy above once, then retry.`
    );
  }

  if (resp.status === 401 && resp.json.needsManagementLogin === true) {
    throw new HoloBoxAuthRequiredError(
      String(
        resp.json.error ||
          'Enter your /management login password to create this avatar in /management/avatars.'
      )
    );
  }

  if (resp.status < 200 || resp.status >= 300 || resp.json.ok !== true) {
    const rawError = typeof resp.json.error === 'string' ? resp.json.error : '';
    if (/returned HTTP 30[12378]\b/i.test(rawError) && !resp.json.location) {
      throw new HoloBoxPluginUpdateError(
        'The HoloBox is running an older kiosk-monitor-plugin.js that does not follow /management/avatars HTTP 303 redirects yet. Click Download Bundle + Copy above once to update the HoloBox, then retry.'
      );
    }
    const errText =
      rawError ||
      (resp.status === 401
        ? 'Unauthorized (401) — verify your Monitor Token in Live Feed settings.'
        : resp.status === 403
          ? `Origin blocked (403) — add ${window.location.origin} to ALLOWED_MONITOR_ORIGINS on the HoloBox.`
          : `Failed to create avatar in ${avatarsUrl} (HTTP ${resp.status}).`);
    throw new Error(errText);
  }

  return {
    origin,
    avatarsUrl,
    updated: false,
    verified: resp.json.verified === true,
    avatarsCount: typeof resp.json.avatarsCount === 'number' ? resp.json.avatarsCount : null,
  };
}
