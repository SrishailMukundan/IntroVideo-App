import React, { useEffect, useMemo, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import { Cloud, Film, Loader2, Repeat } from 'lucide-react';
import {
  getCachedDriveAccessToken,
  isDriveBackupAvailable,
  subscribeDriveConnection,
} from '../firebase';
import {
  extractGoogleDriveFileId,
  extractStreamFileKey,
  getGoogleDrivePreviewUrl,
} from '../services/driveService';
import {
  cacheStreamUrlInVault,
  fetchDriveVideoBlobToVault,
  getVideoBlobFromVault,
} from '../services/videoVaultService';

export interface PersistentVideoRestoreMeta {
  projectTitle?: string;
  videoTitle?: string;
  isRenderedFilm?: boolean;
  renderVersion?: number;
}

interface PersistentVideoPlayerProps {
  videoUrl: string;
  cacheKeys?: Array<string | null | undefined>;
  title: string;
  loop?: boolean;
  autoPlay?: boolean;
  muted?: boolean;
  controls?: boolean;
  lightBackground?: boolean;
  className?: string;
  videoClassName?: string;
  firebaseUser?: User | null;
  restoreMeta?: PersistentVideoRestoreMeta;
  onConnectDrive?: () => Promise<string | null>;
  onEnded?: () => void;
}

function getSafeExternalEmbedUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = parsed.pathname.replace(/^\/+/, '').split('/')[0];
      return /^[a-zA-Z0-9_-]{6,20}$/.test(id)
        ? `https://www.youtube.com/embed/${id}`
        : null;
    }
    if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
      const v = parsed.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{6,20}$/.test(v)) {
        return `https://www.youtube.com/embed/${v}`;
      }
      const match = parsed.pathname.match(/^\/(embed|shorts)\/([a-zA-Z0-9_-]{6,20})/);
      if (match) {
        return `https://www.youtube.com/embed/${match[2]}`;
      }
    }
    if (host === 'vimeo.com' || host === 'www.vimeo.com' || host === 'player.vimeo.com') {
      const match = parsed.pathname.match(/\/(?:video\/)?([0-9]{5,15})/);
      if (match) {
        return `https://player.vimeo.com/video/${match[1]}`;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function isSafeDirectHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const PersistentVideoPlayer: React.FC<PersistentVideoPlayerProps> = ({
  videoUrl,
  cacheKeys = [],
  title,
  loop = false,
  autoPlay = false,
  muted = false,
  controls = true,
  lightBackground = false,
  className = 'w-full h-full',
  videoClassName,
  firebaseUser = null,
  restoreMeta,
  onConnectDrive,
  onEnded,
}) => {
  const [driveConnectedTick, setDriveConnectedTick] = useState<number>(() =>
    isDriveBackupAvailable() ? 1 : 0
  );
  const [resolvedBlobUrl, setResolvedBlobUrl] = useState<string | null>(null);
  const [directStreamUrl, setDirectStreamUrl] = useState<string | null>(null);
  const [fallbackState, setFallbackState] = useState<
    'loading' | 'ready_blob' | 'direct_stream' | 'iframe' | 'direct_https' | 'unavailable'
  >('loading');
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [isConnectingLoopDrive, setIsConnectingLoopDrive] = useState(false);

  const activeObjectUrlRef = useRef<string | null>(null);

  const driveFileId = useMemo(() => extractGoogleDriveFileId(videoUrl), [videoUrl]);
  const streamFileKey = useMemo(() => extractStreamFileKey(videoUrl), [videoUrl]);
  const externalEmbedUrl = useMemo(() => getSafeExternalEmbedUrl(videoUrl), [videoUrl]);

  const normalizedKeysString = useMemo(() => {
    const all = [
      ...cacheKeys,
      streamFileKey || undefined,
      driveFileId ? `drive:${driveFileId}` : undefined,
    ]
      .filter((k): k is string => Boolean(k && k.trim()))
      .map((k) => k.trim());
    return Array.from(new Set(all)).join('|');
  }, [cacheKeys, streamFileKey, driveFileId]);

  const restoreProjectTitle = restoreMeta?.projectTitle || '';
  const restoreVideoTitle = restoreMeta?.videoTitle || '';
  const restoreIsRenderedFilm = restoreMeta?.isRenderedFilm;
  const restoreRenderVersion = restoreMeta?.renderVersion;

  useEffect(() => {
    return subscribeDriveConnection((status) => {
      if (status.connected) {
        setDriveConnectedTick((prev) => prev + 1);
      }
    });
  }, []);

  useEffect(() => {
    let cancelled = false;

    const setObjectUrl = (blob: Blob) => {
      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
      }
      const nextUrl = URL.createObjectURL(blob);
      activeObjectUrlRef.current = nextUrl;
      setResolvedBlobUrl(nextUrl);
      setFallbackState('ready_blob');
    };

    const resolveSource = async () => {
      const keys = normalizedKeysString ? normalizedKeysString.split('|') : [];

      if (externalEmbedUrl) {
        if (!cancelled) {
          setIframeSrc(externalEmbedUrl);
          setFallbackState('iframe');
        }
        return;
      }

      // 1. Check browser IndexedDB vault first (survives reloads, closes, and server restarts)
      if (keys.length > 0) {
        const cachedBlob = await getVideoBlobFromVault(keys);
        if (cachedBlob && !cancelled) {
          setObjectUrl(cachedBlob);
          return;
        }
      }

      // 2. Local server stream URL:
      //    - Probe via HEAD first. If present on server disk, play immediately via native HTTP 206 byte-range
      //      streaming AND cache into IndexedDB in background chunks (supports 35MB–200MB+ videos).
      //    - If evicted on server restart (404), automatically restore from Google Drive to server cache!
      if (videoUrl.startsWith('/api/videos/stream/')) {
        let streamReadyOnServer = false;
        try {
          const headRes = await fetch(videoUrl, { method: 'HEAD', cache: 'no-store' });
          if (headRes.ok) {
            streamReadyOnServer = true;
          }
        } catch {
          // Will attempt Drive restoration below
        }

        if (cancelled) return;

        if (streamReadyOnServer) {
          setDirectStreamUrl(videoUrl);
          setFallbackState('direct_stream');
          // Populate IndexedDB cache in the background using chunked Range requests
          void cacheStreamUrlInVault(keys, videoUrl);
          return;
        }

        // Automatically restore missing file from Google Drive onto server cache
        if (streamFileKey && firebaseUser) {
          try {
            const idToken = await firebaseUser.getIdToken();
            const headers: Record<string, string> = {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            };
            const driveToken = getCachedDriveAccessToken();
            if (driveToken) {
              headers['X-Google-Drive-Token'] = driveToken;
            }
            const inferredFinalMatch = streamFileKey.match(/^proj_[0-9]+_final(?:_v([0-9]+))?$/);
            const isRendered =
              typeof restoreIsRenderedFilm === 'boolean'
                ? restoreIsRenderedFilm
                : Boolean(inferredFinalMatch);
            const renderVer =
              typeof restoreRenderVersion === 'number' && restoreRenderVersion > 0
                ? restoreRenderVersion
                : inferredFinalMatch?.[1]
                  ? Number.parseInt(inferredFinalMatch[1], 10)
                  : undefined;

            const restoreRes = await fetch('/api/projects/restore-video', {
              method: 'POST',
              headers,
              body: JSON.stringify({
                fileKey: streamFileKey,
                projectTitle: restoreProjectTitle || (isRendered ? title : undefined),
                videoTitle: restoreVideoTitle || title,
                isRenderedFilm: isRendered,
                renderVersion: renderVer,
              }),
            });
            if (restoreRes.ok && !cancelled) {
              const restoredData = (await restoreRes.json().catch(() => ({}))) as {
                videoUrl?: string;
                driveFileId?: string;
              };
              const restoredUrl = restoredData.videoUrl || `/api/videos/stream/${streamFileKey}`;
              const nextKeys = restoredData.driveFileId
                ? [...keys, `drive:${restoredData.driveFileId}`]
                : keys;
              setDirectStreamUrl(`${restoredUrl}?r=${Date.now()}`);
              setFallbackState('direct_stream');
              void cacheStreamUrlInVault(nextKeys, restoredUrl);
              return;
            }
          } catch {
            // Fall through to unavailable
          }
        }

        if (!cancelled) {
          setFallbackState('unavailable');
        }
        return;
      }

      // 3. Google Drive URL: fetch real MP4 blob in chunks when Drive backup (server or client) is active,
      //    enabling native looping + offline vault for ALL Studio team members; otherwise Drive preview iframe
      if (driveFileId) {
        if (isDriveBackupAvailable() && firebaseUser) {
          const driveToken = getCachedDriveAccessToken();
          const driveBlob = await fetchDriveVideoBlobToVault({
            fileId: driveFileId,
            cacheKeys: keys,
            firebaseUser,
            driveAccessToken: driveToken || undefined,
          });
          if (cancelled) return;
          if (driveBlob) {
            setObjectUrl(driveBlob);
            return;
          }
        }
        const preview = getGoogleDrivePreviewUrl(driveFileId);
        if (!cancelled) {
          if (preview) {
            setIframeSrc(preview);
            setFallbackState('iframe');
          } else {
            setFallbackState('unavailable');
          }
        }
        return;
      }

      // 4. Direct HTTPS video URL
      if (isSafeDirectHttpsUrl(videoUrl)) {
        if (!cancelled) {
          setFallbackState('direct_https');
        }
        return;
      }

      if (!cancelled) {
        setFallbackState('unavailable');
      }
    };

    setFallbackState('loading');
    setDirectStreamUrl(null);
    void resolveSource();

    return () => {
      cancelled = true;
      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
        activeObjectUrlRef.current = null;
      }
    };
  }, [
    videoUrl,
    normalizedKeysString,
    driveFileId,
    streamFileKey,
    externalEmbedUrl,
    firebaseUser,
    driveConnectedTick,
    title,
    restoreProjectTitle,
    restoreVideoTitle,
    restoreIsRenderedFilm,
    restoreRenderVersion,
  ]);

  const handleEnableDriveLoop = async () => {
    if (!onConnectDrive) return;
    setIsConnectingLoopDrive(true);
    try {
      await onConnectDrive();
      setDriveConnectedTick((prev) => prev + 1);
    } finally {
      setIsConnectingLoopDrive(false);
    }
  };

  if (fallbackState === 'loading') {
    return (
      <div
        className={`${className} flex items-center justify-center ${
          lightBackground ? 'bg-white text-stone-500' : 'bg-[#100405] text-stone-300'
        }`}
      >
        <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
      </div>
    );
  }

  if (fallbackState === 'ready_blob' && resolvedBlobUrl) {
    return (
      <video
        src={resolvedBlobUrl}
        title={title}
        loop={loop}
        autoPlay={autoPlay}
        muted={muted || autoPlay}
        playsInline
        controls={controls}
        preload="auto"
        onEnded={onEnded}
        onError={() => setFallbackState('unavailable')}
        className={
          videoClassName ||
          `w-full h-full object-contain ${lightBackground ? 'bg-white' : 'bg-black'}`
        }
      />
    );
  }

  if (fallbackState === 'direct_stream' && directStreamUrl) {
    return (
      <video
        src={directStreamUrl}
        title={title}
        loop={loop}
        autoPlay={autoPlay}
        muted={muted || autoPlay}
        playsInline
        controls={controls}
        preload="metadata"
        onEnded={onEnded}
        onError={() => setFallbackState('unavailable')}
        className={
          videoClassName ||
          `w-full h-full object-contain ${lightBackground ? 'bg-white' : 'bg-black'}`
        }
      />
    );
  }

  if (fallbackState === 'direct_https') {
    return (
      <video
        src={videoUrl}
        title={title}
        loop={loop}
        autoPlay={autoPlay}
        muted={muted || autoPlay}
        playsInline
        controls={controls}
        preload="metadata"
        onEnded={onEnded}
        onError={() => setFallbackState('unavailable')}
        className={
          videoClassName ||
          `w-full h-full object-contain ${lightBackground ? 'bg-white' : 'bg-black'}`
        }
      />
    );
  }

  if (fallbackState === 'iframe' && iframeSrc) {
    return (
      <div className={`${className} relative`}>
        <iframe
          src={iframeSrc}
          title={title}
          className="w-full h-full border-0"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowFullScreen
        />
        {driveFileId && loop && onConnectDrive && (
          <button
            type="button"
            disabled={isConnectingLoopDrive}
            onClick={() => void handleEnableDriveLoop()}
            className="absolute bottom-3 right-3 px-3 py-1.5 liquid-btn-secondary text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {isConnectingLoopDrive ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Repeat className="w-3 h-3 text-amber-400" />
            )}
            <span>Play Seamless Loop</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div
      className={`${className} flex flex-col items-center justify-center text-center px-6 py-6 space-y-2.5 ${
        lightBackground ? 'bg-[#1a080a] text-stone-300' : 'bg-[#100405] text-stone-300'
      }`}
    >
      {driveFileId ? (
        <Cloud className="w-6 h-6 text-amber-400" />
      ) : (
        <Film className="w-6 h-6 text-stone-400" />
      )}
      <p className="text-xs font-medium text-stone-100">
        Video file not cached on this browser
      </p>
      <p className="text-[11px] max-w-[260px] text-stone-400">
        This older video was created before browser &amp; Drive persistence was enabled. Re-upload or
        regenerate it to keep it permanently playable.
      </p>
    </div>
  );
};
