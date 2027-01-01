import { User } from 'firebase/auth';
import {
  clearDriveAccessToken,
  DRIVE_TARGET_ACCOUNT_EMAIL,
  DriveBackupMode,
  getCachedDriveAccessToken,
  isDriveBackupAvailable,
  setCachedDriveFolderInfo,
  setServerDriveConnectionStatus,
} from '../firebase';
import { HeritageVideo, ProjectWithClips } from '../types';
import { updateHeritageVideoUrl } from './studioService';
import {
  ensureServerVideoFromVault,
  getVideoBlobFromVault,
  saveVideoBlobToVault,
} from './videoVaultService';

export const DRIVE_STUDIO_FOLDER_NAME = 'Hindu Heritage Hall Studio Videos';
export const DRIVE_LISTENING_ROOT_FOLDER = 'Listening Videos';
export const DRIVE_INTRODUCTION_ROOT_FOLDER = 'Introduction Videos';
export { DRIVE_TARGET_ACCOUNT_EMAIL };

const SAFE_DRIVE_FILE_ID_REGEX = /^[a-zA-Z0-9_-]{10,120}$/;

function sanitizeDriveFolderSegment(raw: string, fallback = ''): string {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90)
    .trim();
  return cleaned || fallback;
}

/**
 * Formats a clean Scene folder name like "Scene 1 - Narada Muni Introduction",
 * avoiding duplicate prefixes if the scene title already starts with "Scene 1".
 */
export function formatDriveSceneFolderName(sceneNumber: number, sceneTitle?: string): string {
  const num = Number.isFinite(sceneNumber) && sceneNumber >= 1 ? Math.round(sceneNumber) : 1;
  const raw = sanitizeDriveFolderSegment(sceneTitle || '', '');
  if (!raw) return `Scene ${num}`;
  const stripped = raw.replace(/^scene\s*\d+\s*[-:–—.]?\s*/i, '').trim();
  if (!stripped) return `Scene ${num}`;
  return sanitizeDriveFolderSegment(`Scene ${num} - ${stripped}`, `Scene ${num}`);
}

/**
 * Listening / HoloBox Avatar videos:
 * Listening Videos / <Character Name>  (or Listening Videos if no character is tagged)
 */
export function buildListeningDriveFolderPath(characterName?: string | null): string[] {
  const safeChar = sanitizeDriveFolderSegment(characterName || '', '');
  return safeChar
    ? [DRIVE_LISTENING_ROOT_FOLDER, safeChar]
    : [DRIVE_LISTENING_ROOT_FOLDER];
}

/**
 * Final rendered or published Introduction Video (directly under each Project folder):
 * Introduction Videos / <Project Title>
 */
export function buildIntroProjectDriveFolderPath(projectTitle?: string | null): string[] {
  const safeProject = sanitizeDriveFolderSegment(projectTitle || '', 'Untitled Project');
  return [DRIVE_INTRODUCTION_ROOT_FOLDER, safeProject];
}

/**
 * Individual Scene & all of its revisions inside an Introduction Project:
 * Introduction Videos / <Project Title> / Scene <N> - <Scene Title>
 */
export function buildIntroSceneDriveFolderPath(
  projectTitle: string | null | undefined,
  sceneNumber: number,
  sceneTitle?: string | null
): string[] {
  const safeProject = sanitizeDriveFolderSegment(projectTitle || '', 'Untitled Project');
  const sceneFolder = formatDriveSceneFolderName(sceneNumber, sceneTitle || '');
  return [DRIVE_INTRODUCTION_ROOT_FOLDER, safeProject, sceneFolder];
}

export function extractGoogleDriveFileId(rawUrl: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'drive.google.com' && host !== 'docs.google.com') return null;

    const fileMatch = parsed.pathname.match(/^\/file\/d\/([a-zA-Z0-9_-]{10,120})(?:\/|$)/);
    if (fileMatch) return fileMatch[1];

    const queryId = parsed.searchParams.get('id');
    if (queryId && SAFE_DRIVE_FILE_ID_REGEX.test(queryId)) {
      return queryId;
    }
    return null;
  } catch {
    return null;
  }
}

export function isGoogleDriveUrl(rawUrl: string): boolean {
  return Boolean(extractGoogleDriveFileId(rawUrl));
}

export function getGoogleDrivePreviewUrl(fileId: string): string | null {
  if (!SAFE_DRIVE_FILE_ID_REGEX.test(fileId)) return null;
  return `https://drive.google.com/file/d/${fileId}/preview`;
}

export function getGoogleDriveViewUrl(fileId: string): string | null {
  if (!SAFE_DRIVE_FILE_ID_REGEX.test(fileId)) return null;
  return `https://drive.google.com/file/d/${fileId}/view`;
}

export function extractStreamFileKey(rawUrl: string): string {
  const match = (rawUrl || '').match(/^\/api\/videos\/stream\/([a-zA-Z0-9_-]+)(?:\?.*)?$/);
  return match ? match[1] : '';
}

export function sanitizeDriveFileName(rawTitle: string, suffix?: string): string {
  const cleaned = rawTitle
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 90)
    .trim();
  const base = cleaned || 'Hindu_Heritage_Hall_Video';
  const tail = suffix ? `_${suffix}` : '';
  return `${base}${tail}.mp4`;
}

export interface ServerDriveStatusResult {
  connected: boolean;
  mode: DriveBackupMode;
  accountEmail: string;
  folderId: string;
  folderUrl: string;
  folderName?: string;
  isPermanentServerBackup: boolean;
  isOwner: boolean;
  lastError?: string;
  error?: string;
}

export interface DriveFolderResult {
  folderId: string;
  folderUrl: string;
  rootFolderId: string;
  rootFolderUrl: string;
  folderName?: string;
  mode?: DriveBackupMode;
}

export interface DriveUploadResult {
  fileId: string;
  fileName: string;
  webViewLink: string;
  previewUrl: string;
  folderId: string;
  folderUrl: string;
  rootFolderId: string;
  rootFolderUrl: string;
}

export interface DriveOrganizeAssignment {
  fileId: string;
  folderPath: string[];
}

export interface DriveOrganizeProjectSpec {
  projectId: string;
  title: string;
  scenes: Array<{
    clipId: string;
    sceneNumber: number;
    title: string;
    folderName: string;
  }>;
}

export interface DriveOrganizeResult {
  movedCount: number;
  alreadySortedCount: number;
  skippedCount: number;
  rootFolderId: string;
  rootFolderUrl: string;
  listeningFolderUrl: string;
  introductionFolderUrl: string;
}

async function handleDriveProxyError(res: Response, fallback: string): Promise<never> {
  const rawText = await res.text().catch(() => '');
  let data: { error?: string; code?: string } = {};
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === 'object') {
        data = parsed as { error?: string; code?: string };
      }
    } catch {
      // Non-JSON response (e.g., proxy or gateway error page)
    }
  }
  if (res.status === 401 && data.code === 'DRIVE_TOKEN_EXPIRED') {
    clearDriveAccessToken();
    throw new Error(
      `Google Drive backup session expired. ${DRIVE_TARGET_ACCOUNT_EMAIL} can reconnect or configure permanent server backup in Secrets.`
    );
  }
  if (res.status === 403 && data.code === 'WRONG_DRIVE_ACCOUNT') {
    clearDriveAccessToken();
    throw new Error(
      data.error ||
        `Google Drive backups must use ${DRIVE_TARGET_ACCOUNT_EMAIL}.`
    );
  }
  const plainSnippet = rawText
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
  throw new Error(
    data.error ||
      (plainSnippet ? `${fallback} (HTTP ${res.status}: ${plainSnippet})` : `${fallback} (HTTP ${res.status})`)
  );
}

export async function fetchServerDriveStatus(
  firebaseUser: User
): Promise<ServerDriveStatusResult> {
  const idToken = await firebaseUser.getIdToken();
  const res = await fetch('/api/drive/status', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${idToken}`,
    },
  });
  if (!res.ok) {
    return {
      connected: false,
      mode: 'disconnected',
      accountEmail: DRIVE_TARGET_ACCOUNT_EMAIL,
      folderId: '',
      folderUrl: '',
      folderName: '',
      isPermanentServerBackup: false,
      isOwner: (firebaseUser.email || '').trim().toLowerCase() === DRIVE_TARGET_ACCOUNT_EMAIL,
    };
  }
  const data = (await res.json()) as ServerDriveStatusResult;
  setServerDriveConnectionStatus({
    connected: data.connected,
    mode: data.mode,
    folderId: data.folderId,
    folderUrl: data.folderUrl,
    folderName: data.folderName || '',
    isPermanentServerBackup: data.isPermanentServerBackup,
  });
  return data;
}

export async function ensureStudioDriveFolderOnServer(params: {
  firebaseUser: User;
  driveAccessToken?: string | null;
  subfolderName?: string;
  folderPath?: string[];
}): Promise<DriveFolderResult> {
  const idToken = await params.firebaseUser.getIdToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
  };
  if (params.driveAccessToken) {
    headers['X-Google-Drive-Token'] = params.driveAccessToken;
  }

  const res = await fetch('/api/drive/ensure-folder', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      subfolderName: params.subfolderName || '',
      folderPath: params.folderPath && params.folderPath.length > 0 ? params.folderPath : undefined,
    }),
  });

  if (!res.ok) {
    await handleDriveProxyError(res, 'Unable to initialize Google Drive folder');
  }
  const data = (await res.json()) as DriveFolderResult;
  if (data.rootFolderId && data.rootFolderUrl) {
    setCachedDriveFolderInfo(data.rootFolderId, data.rootFolderUrl, data.mode, data.folderName);
  }
  return data;
}

export async function uploadServerVideoToGoogleDrive(params: {
  firebaseUser: User;
  driveAccessToken?: string | null;
  fileKey: string;
  fileName: string;
  description?: string;
  subfolderName?: string;
  folderPath?: string[];
}): Promise<DriveUploadResult> {
  const idToken = await params.firebaseUser.getIdToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
  };
  if (params.driveAccessToken) {
    headers['X-Google-Drive-Token'] = params.driveAccessToken;
  }

  const res = await fetch('/api/drive/upload-video', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      fileKey: params.fileKey,
      fileName: params.fileName,
      description: params.description || '',
      subfolderName: params.subfolderName || '',
      folderPath: params.folderPath && params.folderPath.length > 0 ? params.folderPath : undefined,
    }),
  });

  if (!res.ok) {
    await handleDriveProxyError(res, 'Unable to upload video to Google Drive');
  }
  const data = (await res.json()) as DriveUploadResult;
  if (data.rootFolderId && data.rootFolderUrl) {
    setCachedDriveFolderInfo(data.rootFolderId, data.rootFolderUrl);
  }
  return data;
}

export async function organizeExistingDriveVideos(params: {
  firebaseUser: User;
  driveAccessToken?: string | null;
  assignments: DriveOrganizeAssignment[];
  projects: DriveOrganizeProjectSpec[];
  characterNames: string[];
}): Promise<DriveOrganizeResult> {
  const idToken = await params.firebaseUser.getIdToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${idToken}`,
  };
  if (params.driveAccessToken) {
    headers['X-Google-Drive-Token'] = params.driveAccessToken;
  }

  const res = await fetch('/api/drive/organize-existing', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      assignments: params.assignments,
      projects: params.projects,
      characterNames: params.characterNames,
    }),
  });

  if (!res.ok) {
    await handleDriveProxyError(res, 'Unable to organize existing Google Drive videos');
  }
  return (await res.json()) as DriveOrganizeResult;
}

// Note: Google Drive backups in hinduheritagehall@gmail.com are permanent and append-only.
// Deleting a video in Studio intentionally never deletes or trashes the Google Drive backup.

const PROJECT_DRIVE_RECEIPTS_STORAGE_KEY = 'hhh_project_drive_backup_links_v1';

function isListeningLoopHeritageVideo(vid: HeritageVideo): boolean {
  if (vid.clipKind && vid.clipKind !== 'scene') return true;
  if (vid.duration === '3s' || vid.duration === '5s') return true;
  return /idle loop|speaking loop|listening loop|transition|greeting|namaste|blessing|farewell/i.test(
    vid.title
  );
}

export function resolveDriveFolderPathForHeritageVideo(
  vid: HeritageVideo,
  projects: ProjectWithClips[]
): string[] {
  if (isListeningLoopHeritageVideo(vid)) {
    return buildListeningDriveFolderPath(vid.characterNames?.[0]);
  }
  const matchedProject = projects.find(
    (p) =>
      p.project.publishedVideoId === vid.videoId ||
      p.project.title.trim().toLowerCase() === vid.title.trim().toLowerCase()
  );
  if (matchedProject) {
    return buildIntroProjectDriveFolderPath(matchedProject.project.title);
  }
  if (vid.duration === 'uploaded') {
    return [DRIVE_INTRODUCTION_ROOT_FOLDER, 'Uploaded Videos'];
  }
  return buildIntroProjectDriveFolderPath(vid.title);
}

function loadLocalProjectDriveReceipts(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(PROJECT_DRIVE_RECEIPTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

function saveLocalProjectDriveReceipt(fileKey: string, webViewLink: string): void {
  if (typeof window === 'undefined' || !fileKey || !webViewLink) return;
  try {
    const current = loadLocalProjectDriveReceipts();
    current[fileKey] = webViewLink;
    window.localStorage.setItem(PROJECT_DRIVE_RECEIPTS_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // ignore storage quota errors
  }
}

let entryAutoSyncInFlight = false;

/**
 * Automatically verifies Google Drive backup status, hydrates the root Drive folder URL,
 * and uploads any unsynced local studio videos & project scenes into their sorted Drive folders
 * whenever an authorized user enters the app.
 */
export async function syncAllStudioVideosToDriveOnEntry(params: {
  user: User;
  isAdmin: boolean;
  videos: HeritageVideo[];
  projects: ProjectWithClips[];
  onArchiveVideosUpdated?: () => Promise<void>;
}): Promise<void> {
  if (entryAutoSyncInFlight) return;
  entryAutoSyncInFlight = true;

  try {
    const status = await fetchServerDriveStatus(params.user).catch(() => null);
    const activeToken = getCachedDriveAccessToken() || undefined;
    const backupReady = Boolean(status?.connected || isDriveBackupAvailable());
    if (!backupReady) return;

    if (!status?.folderUrl) {
      await ensureStudioDriveFolderOnServer({
        firebaseUser: params.user,
        driveAccessToken: activeToken,
      }).catch(() => null);
    }

    // 1. Sync any completed local Saved Videos / Listening Loops into sorted Drive folders
    const unsyncedVideos = params.videos.filter(
      (v) =>
        v.status === 'completed' &&
        v.videoUrl.startsWith('/api/videos/stream/') &&
        (params.isAdmin || v.createdByUid === params.user.uid)
    );

    let syncedArchiveCount = 0;
    for (const vid of unsyncedVideos) {
      if (!isDriveBackupAvailable() && !activeToken) break;
      const fileKey = extractStreamFileKey(vid.videoUrl);
      if (!fileKey) continue;
      try {
        await ensureServerVideoFromVault({
          fileKey,
          firebaseUser: params.user,
          fallbackKeys: [vid.videoId],
        });
        const uploaded = await uploadServerVideoToGoogleDrive({
          firebaseUser: params.user,
          driveAccessToken: getCachedDriveAccessToken() || activeToken,
          fileKey,
          fileName: sanitizeDriveFileName(vid.title, vid.videoId),
          folderPath: resolveDriveFolderPathForHeritageVideo(vid, params.projects),
          description: `${vid.title}: Hindu Heritage Hall Studio\n\n${vid.scenePrompt}`,
        });
        const cachedBlob = await getVideoBlobFromVault([vid.videoId, fileKey]);
        if (cachedBlob && uploaded.fileId) {
          await saveVideoBlobToVault([vid.videoId, `drive:${uploaded.fileId}`], cachedBlob);
        }
        await updateHeritageVideoUrl(vid.videoId, uploaded.webViewLink);
        syncedArchiveCount += 1;
      } catch {
        // Non-fatal: continue syncing remaining videos
      }
    }

    // 2. Sync any local rendered Introduction project films and completed scenes not yet recorded in Drive receipts
    const receipts = loadLocalProjectDriveReceipts();
    for (const entry of params.projects) {
      if (!isDriveBackupAvailable() && !activeToken) break;
      const { project, clips } = entry;

      const renderedFileKey = extractStreamFileKey(project.renderedVideoUrl || '');
      if (renderedFileKey && !receipts[renderedFileKey]) {
        try {
          await ensureServerVideoFromVault({
            fileKey: renderedFileKey,
            firebaseUser: params.user,
            fallbackKeys: [project.projectId],
          });
          const uploaded = await uploadServerVideoToGoogleDrive({
            firebaseUser: params.user,
            driveAccessToken: getCachedDriveAccessToken() || activeToken,
            fileKey: renderedFileKey,
            fileName: sanitizeDriveFileName(project.title, `v${project.renderVersion || 1}`),
            folderPath: buildIntroProjectDriveFolderPath(project.title),
            description: `${project.title}: Final Introduction Video`,
          });
          receipts[renderedFileKey] = uploaded.webViewLink;
          saveLocalProjectDriveReceipt(renderedFileKey, uploaded.webViewLink);
        } catch {
          // Non-fatal
        }
      }

      const byId = new Map(clips.map((c) => [c.clipId, c]));
      const orderedClips = [
        ...(project.clipIds || [])
          .map((id) => {
            const found = byId.get(id);
            if (found) byId.delete(id);
            return found;
          })
          .filter((c): c is (typeof clips)[number] => Boolean(c)),
        ...Array.from(byId.values()),
      ];

      for (let i = 0; i < orderedClips.length; i += 1) {
        const clip = orderedClips[i];
        if (clip.status !== 'completed') continue;
        const clipFileKey = extractStreamFileKey(clip.videoUrl || '');
        if (!clipFileKey || receipts[clipFileKey]) continue;
        try {
          await ensureServerVideoFromVault({
            fileKey: clipFileKey,
            firebaseUser: params.user,
            fallbackKeys: [`${project.projectId}_${clip.clipId}`],
          });
          const uploaded = await uploadServerVideoToGoogleDrive({
            firebaseUser: params.user,
            driveAccessToken: getCachedDriveAccessToken() || activeToken,
            fileKey: clipFileKey,
            fileName: sanitizeDriveFileName(
              `${project.title}_${clip.title}`,
              `rev${clip.revisionCount || 1}`
            ),
            folderPath: buildIntroSceneDriveFolderPath(project.title, i + 1, clip.title),
            description: `${project.title} — ${clip.title}\n\n${clip.scenePrompt}`,
          });
          receipts[clipFileKey] = uploaded.webViewLink;
          saveLocalProjectDriveReceipt(clipFileKey, uploaded.webViewLink);
        } catch {
          // Non-fatal
        }
      }
    }

    if (syncedArchiveCount > 0 && params.onArchiveVideosUpdated) {
      await params.onArchiveVideosUpdated();
    }
  } finally {
    entryAutoSyncInFlight = false;
  }
}
