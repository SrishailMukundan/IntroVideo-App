import { User } from 'firebase/auth';

const VAULT_DB_NAME = 'hhh_studio_video_vault';
const VAULT_DB_VERSION = 1;
const VAULT_STORE_NAME = 'videos';

interface StoredVideoRecord {
  key: string;
  blob: Blob;
  mimeType: string;
  savedAt: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openVaultDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const request = window.indexedDB.open(VAULT_DB_NAME, VAULT_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(VAULT_STORE_NAME)) {
          db.createObjectStore(VAULT_STORE_NAME, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

function normalizeKeys(keys: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const raw of keys) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      clean.push(trimmed);
    }
  }
  return clean;
}

const MIN_VALID_VIDEO_BYTES = 4096;

export async function saveVideoBlobToVault(
  keys: string | Array<string | null | undefined>,
  blob: Blob
): Promise<void> {
  if (!blob || blob.size < MIN_VALID_VIDEO_BYTES) return;
  const normalized = normalizeKeys(Array.isArray(keys) ? keys : [keys]);
  if (normalized.length === 0) return;

  const db = await openVaultDb();
  if (!db) return;

  const mimeType =
    blob.type && blob.type.startsWith('video/') ? blob.type : 'video/mp4';

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(VAULT_STORE_NAME, 'readwrite');
      const store = tx.objectStore(VAULT_STORE_NAME);
      const now = Date.now();
      for (const key of normalized) {
        const record: StoredVideoRecord = {
          key,
          blob,
          mimeType,
          savedAt: now,
        };
        store.put(record);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function getVideoBlobFromVault(
  keys: string | Array<string | null | undefined>
): Promise<Blob | null> {
  const normalized = normalizeKeys(Array.isArray(keys) ? keys : [keys]);
  if (normalized.length === 0) return null;

  const db = await openVaultDb();
  if (!db) return null;

  for (const key of normalized) {
    const found = await new Promise<Blob | null>((resolve) => {
      try {
        const tx = db.transaction(VAULT_STORE_NAME, 'readonly');
        const store = tx.objectStore(VAULT_STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => {
          const rec = req.result as StoredVideoRecord | undefined;
          if (rec?.blob && rec.blob.size >= MIN_VALID_VIDEO_BYTES) {
            resolve(rec.blob);
          } else {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (found) return found;
  }

  return null;
}

export async function deleteVideoBlobFromVault(
  keys: string | Array<string | null | undefined>
): Promise<void> {
  const normalized = normalizeKeys(Array.isArray(keys) ? keys : [keys]);
  if (normalized.length === 0) return;

  const db = await openVaultDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(VAULT_STORE_NAME, 'readwrite');
      const store = tx.objectStore(VAULT_STORE_NAME);
      for (const key of normalized) {
        store.delete(key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

const CHUNKED_DOWNLOAD_BYTES = 6 * 1024 * 1024; // 6 MiB per Range request (well below 32 MiB proxy limits)

async function fetchVideoBlobInChunks(
  url: string,
  extraHeaders?: Record<string, string>
): Promise<Blob | null> {
  try {
    const baseHeaders: Record<string, string> = { ...(extraHeaders || {}) };

    // Probe file size and Range support via HEAD first
    let totalSize = 0;
    let supportsRanges = false;
    let mimeType = 'video/mp4';

    try {
      const headRes = await fetch(url, {
        method: 'HEAD',
        cache: 'no-store',
        headers: baseHeaders,
      });
      if (!headRes.ok) {
        return null;
      }
      const headType = (headRes.headers.get('content-type') || '').toLowerCase();
      if (headType && !headType.startsWith('video/') && !headType.includes('octet-stream')) {
        return null;
      }
      if (headType.startsWith('video/')) {
        mimeType = headType.split(';')[0].trim() || 'video/mp4';
      }
      totalSize = Number.parseInt(headRes.headers.get('content-length') || '0', 10) || 0;
      supportsRanges = (headRes.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');
    } catch {
      // Fall through to ranged/direct GET attempt
    }

    // For small videos (<= 6 MiB) where size is known, a single GET is fastest
    if (totalSize > 0 && totalSize <= CHUNKED_DOWNLOAD_BYTES) {
      const res = await fetch(url, { cache: 'no-store', headers: baseHeaders });
      if (!res.ok) return null;
      const ct = (res.headers.get('content-type') || mimeType).toLowerCase();
      if (!ct.startsWith('video/') && !ct.includes('octet-stream')) return null;
      const rawBlob = await res.blob();
      if (!rawBlob || rawBlob.size < MIN_VALID_VIDEO_BYTES) return null;
      return rawBlob.type && rawBlob.type.startsWith('video/')
        ? rawBlob
        : new Blob([rawBlob], { type: ct.startsWith('video/') ? ct.split(';')[0] : mimeType });
    }

    // For larger videos (> 6 MiB) or unknown size with Range support, download in 6 MiB 206 chunks
    if (supportsRanges || totalSize > CHUNKED_DOWNLOAD_BYTES) {
      const parts: ArrayBuffer[] = [];
      let offset = 0;
      let expectedTotal = totalSize;

      while (expectedTotal === 0 || offset < expectedTotal) {
        const requestedEnd =
          expectedTotal > 0
            ? Math.min(offset + CHUNKED_DOWNLOAD_BYTES - 1, expectedTotal - 1)
            : offset + CHUNKED_DOWNLOAD_BYTES - 1;

        const chunkRes = await fetch(url, {
          method: 'GET',
          cache: 'no-store',
          headers: {
            ...baseHeaders,
            Range: `bytes=${offset}-${requestedEnd}`,
          },
        });

        if (chunkRes.status === 200) {
          const ct = (chunkRes.headers.get('content-type') || mimeType).toLowerCase();
          if (!ct.startsWith('video/') && !ct.includes('octet-stream')) return null;
          const fullBlob = await chunkRes.blob();
          if (!fullBlob || fullBlob.size < MIN_VALID_VIDEO_BYTES) return null;
          return fullBlob.type && fullBlob.type.startsWith('video/')
            ? fullBlob
            : new Blob([fullBlob], { type: ct.startsWith('video/') ? ct.split(';')[0] : mimeType });
        }

        if (chunkRes.status !== 206) {
          return null;
        }

        const ct = (chunkRes.headers.get('content-type') || mimeType).toLowerCase();
        if (ct.startsWith('video/')) {
          mimeType = ct.split(';')[0].trim() || mimeType;
        }

        const contentRange = chunkRes.headers.get('content-range') || '';
        const rangeMatch = contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);
        if (rangeMatch) {
          const parsedTotal = Number.parseInt(rangeMatch[3], 10);
          if (Number.isFinite(parsedTotal) && parsedTotal > 0) {
            expectedTotal = parsedTotal;
          }
        }

        const chunkBuf = await chunkRes.arrayBuffer();
        if (!chunkBuf || chunkBuf.byteLength === 0) {
          break;
        }
        parts.push(chunkBuf);
        offset += chunkBuf.byteLength;

        if (expectedTotal === 0) {
          break;
        }
      }

      if (parts.length === 0) return null;
      const assembled = new Blob(parts, { type: mimeType });
      if (assembled.size < MIN_VALID_VIDEO_BYTES) return null;
      if (expectedTotal > 0 && assembled.size < expectedTotal) {
        return null;
      }
      return assembled;
    }

    // Fallback single GET
    const res = await fetch(url, { cache: 'no-store', headers: baseHeaders });
    if (!res.ok) return null;
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('video/')) return null;
    const rawBlob = await res.blob();
    if (!rawBlob || rawBlob.size < MIN_VALID_VIDEO_BYTES) return null;
    return rawBlob.type && rawBlob.type.startsWith('video/')
      ? rawBlob
      : new Blob([rawBlob], { type: contentType.split(';')[0] || 'video/mp4' });
  } catch {
    return null;
  }
}

export async function verifyPlayableVideoBlob(
  blob: Blob | null,
  minDurationSec = 1.5
): Promise<{ valid: boolean; durationSec: number; width: number; height: number }> {
  if (!blob || blob.size < MIN_VALID_VIDEO_BYTES) {
    return { valid: false, durationSec: 0, width: 0, height: 0 };
  }
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return { valid: true, durationSec: minDurationSec, width: 1080, height: 1920 };
  }
  return await new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    let settled = false;
    const finish = (result: { valid: boolean; durationSec: number; width: number; height: number }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        // ignore
      }
      URL.revokeObjectURL(objectUrl);
      resolve(result);
    };

    const timer = window.setTimeout(() => {
      finish({ valid: false, durationSec: 0, width: 0, height: 0 });
    }, 8000);

    video.onloadedmetadata = () => {
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      const w = video.videoWidth || 0;
      const h = video.videoHeight || 0;
      finish({
        valid: dur >= minDurationSec && w >= 64 && h >= 64,
        durationSec: dur,
        width: w,
        height: h,
      });
    };

    video.onerror = () => {
      finish({ valid: false, durationSec: 0, width: 0, height: 0 });
    };

    video.src = objectUrl;
  });
}

export async function cacheStreamUrlInVault(
  keys: Array<string | null | undefined>,
  streamUrl: string
): Promise<Blob | null> {
  if (!streamUrl || !streamUrl.startsWith('/api/videos/stream/')) {
    return null;
  }
  const typedBlob = await fetchVideoBlobInChunks(streamUrl);
  if (!typedBlob) return null;

  await saveVideoBlobToVault(keys, typedBlob);
  return typedBlob;
}

export async function fetchDriveVideoBlobToVault(params: {
  fileId: string;
  cacheKeys?: Array<string | null | undefined>;
  firebaseUser: User;
  driveAccessToken?: string | null;
}): Promise<Blob | null> {
  if (!params.fileId) return null;
  try {
    const idToken = await params.firebaseUser.getIdToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${idToken}`,
    };
    if (params.driveAccessToken) {
      headers['X-Google-Drive-Token'] = params.driveAccessToken;
    }
    const typedBlob = await fetchVideoBlobInChunks(
      `/api/drive/stream/${encodeURIComponent(params.fileId)}`,
      headers
    );
    if (!typedBlob) return null;

    await saveVideoBlobToVault([`drive:${params.fileId}`, ...(params.cacheKeys || [])], typedBlob);
    return typedBlob;
  } catch {
    return null;
  }
}

/**
 * Ensures a video file exists on the server's ephemeral disk before FFmpeg render or Drive upload.
 * If the server container restarted (HEAD returns 404), transparently re-uploads the cached MP4
 * from the browser's IndexedDB vault back to the server.
 */
export async function ensureServerVideoFromVault(params: {
  fileKey: string;
  firebaseUser: User;
  fallbackKeys?: Array<string | null | undefined>;
}): Promise<boolean> {
  if (!params.fileKey) return false;
  try {
    const headRes = await fetch(`/api/videos/stream/${encodeURIComponent(params.fileKey)}`, {
      method: 'HEAD',
      cache: 'no-store',
    });
    if (headRes.ok) return true;
  } catch {
    // Proceed to rehydrate check
  }

  const blob = await getVideoBlobFromVault([params.fileKey, ...(params.fallbackKeys || [])]);
  if (!blob) return false;

  try {
    const idToken = await params.firebaseUser.getIdToken();
    const uploadRes = await fetch(`/api/videos/rehydrate/${encodeURIComponent(params.fileKey)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': blob.type || 'video/mp4',
      },
      body: blob,
    });
    return uploadRes.ok;
  } catch {
    return false;
  }
}

export async function triggerPersistentVideoDownload(params: {
  videoUrl: string;
  cacheKeys: Array<string | null | undefined>;
  fileName: string;
}): Promise<boolean> {
  let blob = await getVideoBlobFromVault(params.cacheKeys);
  if (!blob && params.videoUrl.startsWith('/api/videos/stream/')) {
    blob = await cacheStreamUrlInVault(params.cacheKeys, params.videoUrl);
  }
  if (!blob) return false;

  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = params.fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  return true;
}

/**
 * 4K HoloBox Export: upscales any Studio or Google Drive video via FFmpeg Lanczos
 * to crisp 4K (2160x3840 for 9:16 or 3840x2160 for 16:9) with optional pure #FFFFFF
 * HoloBox transparent-LCD calibration and downloads the resulting MP4.
 */
export async function exportVideoTo4kDownload(params: {
  firebaseUser: User;
  videoUrl: string;
  cacheKeys?: Array<string | null | undefined>;
  driveFileId?: string | null;
  driveAccessToken?: string | null;
  aspectRatio?: '16:9' | '9:16';
  plainWhiteBg?: boolean;
  fileNameBase: string;
}): Promise<void> {
  const streamMatch = params.videoUrl.match(/^\/api\/videos\/stream\/([a-zA-Z0-9_-]+)$/);
  const sourceFileKey = streamMatch ? streamMatch[1] : '';

  if (sourceFileKey) {
    await ensureServerVideoFromVault({
      fileKey: sourceFileKey,
      firebaseUser: params.firebaseUser,
      fallbackKeys: params.cacheKeys || [],
    });
  }

  const idToken = await params.firebaseUser.getIdToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
  };
  if (params.driveAccessToken) {
    headers['X-Google-Drive-Token'] = params.driveAccessToken;
  }

  const res = await fetch('/api/videos/export-4k', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sourceFileKey: sourceFileKey || undefined,
      sourceDriveFileId: params.driveFileId || undefined,
      aspectRatio: params.aspectRatio,
      plainWhiteBg: Boolean(params.plainWhiteBg),
      filename: params.fileNameBase,
    }),
  });

  if (!res.ok) {
    let errText = '4K export failed.';
    try {
      const json = (await res.json()) as { error?: string };
      if (json.error) errText = json.error;
    } catch {
      // ignore non-json
    }
    throw new Error(errText);
  }

  const blob = await res.blob();
  if (!blob || blob.size < 1024) {
    throw new Error('4K export returned an empty video.');
  }

  const safeBase = params.fileNameBase
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = `${safeBase || 'holobox_video'}_4K.mp4`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 15000);
}

