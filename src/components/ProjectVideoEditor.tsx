import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Film,
  Layers,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import {
  CanonicalCharacter,
  ClipPlaybackRate,
  ClipTransition,
  DEFAULT_HOLOBOX_SHADOW_MODE,
  defaultVideoModelForResolution,
  formatDurationClock,
  formatExactDuration,
  getClipEffectiveDurationSec,
  getVideoModelOption,
  GuardrailAuditResult,
  HoloBoxShadowMode,
  ProjectClip,
  ProjectWithClips,
  resolveCharacterPoseBindings,
  ShortClipDuration,
  StudioWorkspace,
  VideoAspectRatio,
  VideoCategory,
  VideoModelTier,
  VideoProject,
  VideoResolution,
  VisualPreset,
} from '../types';
import {
  addClipToProject,
  attachInteractionIdToProjectClip,
  completeProjectClipGeneration,
  createSceneFromRevision,
  createVideoProject,
  deleteProjectClip,
  deleteVideoProject,
  duplicateProjectClip,
  failProjectClip,
  formatStudioErrorMessage,
  getNextLiveVideoSeq,
  publishRenderedProjectToArchive,
  reorderProjectClips,
  saveProjectRenderResult,
  startProjectClip,
  updateProjectClipEdits,
  updateVideoProjectCharacters,
  updateVideoProjectSettings,
} from '../services/studioService';
import {
  connectGoogleDriveAccount,
  DRIVE_TARGET_ACCOUNT_EMAIL,
  getCachedDriveAccessToken,
  isDriveBackupAvailable,
  subscribeDriveConnection,
} from '../firebase';
import {
  buildIntroProjectDriveFolderPath,
  buildIntroSceneDriveFolderPath,
  DRIVE_STUDIO_FOLDER_NAME,
  extractGoogleDriveFileId,
  fetchServerDriveStatus,
  sanitizeDriveFileName,
  uploadServerVideoToGoogleDrive,
} from '../services/driveService';
import {
  cacheStreamUrlInVault,
  ensureServerVideoFromVault,
  fetchDriveVideoBlobToVault,
  getVideoBlobFromVault,
  saveVideoBlobToVault,
  triggerPersistentVideoDownload,
} from '../services/videoVaultService';
import { ProjectsStep } from './intro-studio/ProjectsStep';
import { ProjectOverviewView } from './intro-studio/ProjectOverviewView';
import { ScenesStep } from './intro-studio/ScenesStep';
import { SceneCharactersStep } from './intro-studio/SceneCharactersStep';
import { FlowPromptWorkspace, QuickVisualEditParams } from './intro-studio/FlowPromptWorkspace';
import {
  AiClipDurationEstimate,
  ClipRevisionEntry,
  FlowAgentMessage,
  FlowAgentSceneIdea,
  FlowReferenceImage,
  IntroStep,
  loadClipRevisionMeta,
  parseRevisionFromFileKey,
  recordClipRevisionMeta,
} from './intro-studio/types';
import { EditingInitialSelection } from './VideoEditingView';

interface ProjectVideoEditorProps {
  user: User;
  actorName: string;
  isAdmin: boolean;
  studio: StudioWorkspace;
  characters: CanonicalCharacter[];
  projects: ProjectWithClips[];
  onRefresh: () => Promise<void>;
  onNavigateTab: (tab: 'characters') => void;
  onOpenInEditing?: (selection: EditingInitialSelection) => void;
  onPublishedToArchive: (videoId: string) => void;
}

const DRIVE_RECEIPTS_STORAGE_KEY = 'hhh_project_drive_backup_links_v1';
const EXCLUDED_CLIPS_STORAGE_KEY = 'hhh_project_excluded_clips_v1';
const RENDERED_ORDER_STORAGE_KEY = 'hhh_project_rendered_order_v1';
const SELECTED_REVS_STORAGE_KEY = 'hhh_project_selected_revs_v1';

function extractFileKeyFromStreamUrl(url: string): string {
  const match = (url || '').match(/\/api\/videos\/stream\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : '';
}

function loadDriveBackupReceipts(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(DRIVE_RECEIPTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function loadStringArrayMap(storageKey: string): Record<string, string[]> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (Array.isArray(v)) {
        out[k] = v.filter((item): item is string => typeof item === 'string');
      }
    }
    return out;
  } catch {
    return {};
  }
}

function loadNumberMap(storageKey: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 1) {
        out[k] = Math.round(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export const ProjectVideoEditor: React.FC<ProjectVideoEditorProps> = ({
  user,
  actorName,
  isAdmin,
  studio,
  characters,
  projects,
  onRefresh,
  onNavigateTab,
  onOpenInEditing,
  onPublishedToArchive,
}) => {
  // Navigation state: start on the Character-Catalog-style Introduction Videos gallery
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [step, setStep] = useState<IntroStep>('projects');
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [excludedClipIdsByProject, setExcludedClipIdsByProject] = useState<
    Record<string, string[]>
  >(() => loadStringArrayMap(EXCLUDED_CLIPS_STORAGE_KEY));
  const [lastRenderedOrderByProject, setLastRenderedOrderByProject] = useState<
    Record<string, string[]>
  >(() => loadStringArrayMap(RENDERED_ORDER_STORAGE_KEY));
  const [selectedRevisionByProjectClip, setSelectedRevisionByProjectClip] = useState<
    Record<string, number>
  >(() => loadNumberMap(SELECTED_REVS_STORAGE_KEY));
  const [optimisticOrderByProject, setOptimisticOrderByProject] = useState<
    Record<string, string[]>
  >({});
  const [isReorderingClips, setIsReorderingClips] = useState(false);

  // Active scene draft state
  const [sceneTitle, setSceneTitle] = useState('');
  const [scenePrompt, setScenePrompt] = useState('');
  const [editInstruction, setEditInstruction] = useState('');
  const [selectedPoseRefs, setSelectedPoseRefs] = useState<string[]>([]);
  const [duration, setDuration] = useState<ShortClipDuration>('8s');
  const [modelTier, setModelTier] = useState<VideoModelTier>('standard_hd');
  const [holoboxShadowMode, setHoloBoxShadowMode] = useState<HoloBoxShadowMode>(
    DEFAULT_HOLOBOX_SHADOW_MODE
  );
  const [trimStartSec, setTrimStartSec] = useState(0);
  const [trimEndSec, setTrimEndSec] = useState(8);
  const [playbackRate, setPlaybackRate] = useState<ClipPlaybackRate>(1);
  const [volume, setVolume] = useState(100);
  const [transition, setTransition] = useState<ClipTransition>('cut');
  const [captionText, setCaptionText] = useState('');
  const [clipDirty, setClipDirty] = useState(false);
  const clipDirtyRef = useRef(false);
  const pendingSaveCountRef = useRef(0);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());

  const markClipDirty = useCallback((dirty: boolean) => {
    clipDirtyRef.current = dirty;
    setClipDirty(dirty);
  }, []);

  // Per-scene Flow reference images & AI Director chat histories (kept in memory per clipId)
  const [referenceImagesByClip, setReferenceImagesByClip] = useState<
    Record<string, FlowReferenceImage[]>
  >({});
  const [agentMessagesByClip, setAgentMessagesByClip] = useState<
    Record<string, FlowAgentMessage[]>
  >({});
  const [aiDurationEstimateByClip, setAiDurationEstimateByClip] = useState<
    Record<string, AiClipDurationEstimate>
  >({});

  // Operation & feedback states
  const [errorBanner, setErrorBanner] = useState('');
  const [statusBanner, setStatusBanner] = useState('');
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [isAddingScene, setIsAddingScene] = useState(false);
  const [isSavingEdits, setIsSavingEdits] = useState(false);
  const [isAuditing, setIsAuditing] = useState(false);
  const [auditResult, setAuditResult] = useState<GuardrailAuditResult | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isReprompting, setIsReprompting] = useState(false);
  const [isApplyingQuickEdit, setIsApplyingQuickEdit] = useState(false);
  const [generationPhaseText, setGenerationPhaseText] = useState('');
  const [generationElapsedSec, setGenerationElapsedSec] = useState(0);
  const [cancellingClipId, setCancellingClipId] = useState<string | null>(null);
  const [isAgentThinking, setIsAgentThinking] = useState(false);

  // Export, Render & Drive states
  const [isRenderingFilm, setIsRenderingFilm] = useState(false);
  const [isDownloadingFilm, setIsDownloadingFilm] = useState(false);
  const [isSavingFilmToDrive, setIsSavingFilmToDrive] = useState(false);
  const [isSavingClipToDrive, setIsSavingClipToDrive] = useState(false);
  const [isPublishingFilm, setIsPublishingFilm] = useState(false);
  const [driveConnected, setDriveConnected] = useState(isDriveBackupAvailable());
  const [driveBackupLinks, setDriveBackupLinks] = useState<Record<string, string>>(
    loadDriveBackupReceipts
  );

  // Resolved blob URLs for reliable playback across restarts
  const [resolvedVideoUrls, setResolvedVideoUrls] = useState<Record<string, string>>({});
  const [resolvedProjectFilmUrls, setResolvedProjectFilmUrls] = useState<Record<string, string>>({});
  const [projectRevisionsByClipId, setProjectRevisionsByClipId] = useState<
    Record<string, ClipRevisionEntry[]>
  >({});
  const [clipRevisions, setClipRevisions] = useState<ClipRevisionEntry[]>([]);
  const [selectedRevisionNum, setSelectedRevisionNum] = useState<number | null>(null);
  const [isRestoringRevision, setIsRestoringRevision] = useState(false);
  const [isSavingRevisionAsScene, setIsSavingRevisionAsScene] = useState(false);
  const [revisionReloadTick, setRevisionReloadTick] = useState(0);
  const blobUrlsRef = useRef<string[]>([]);
  const activeJobRef = useRef<{ projectId: string; clipId: string; cancelled: boolean } | null>(
    null
  );
  const resumedClipKeysRef = useRef<Set<string>>(new Set());

  const activeCharacters = useMemo(
    () => characters.filter((c) => !c.archived),
    [characters]
  );

  const isDriveOwner =
    (user.email || '').trim().toLowerCase() === DRIVE_TARGET_ACCOUNT_EMAIL.toLowerCase();

  const activeProjectEntry = useMemo(
    () => projects.find((p) => p.project.projectId === selectedProjectId) || null,
    [projects, selectedProjectId]
  );
  const activeProject = activeProjectEntry?.project || null;

  const orderedClips = useMemo(() => {
    if (!activeProjectEntry) return [];
    const byId = new Map(activeProjectEntry.clips.map((c) => [c.clipId, c]));
    const orderSource =
      optimisticOrderByProject[activeProjectEntry.project.projectId] ||
      activeProjectEntry.project.clipIds;
    const ordered: ProjectClip[] = [];
    for (const id of orderSource) {
      const clip = byId.get(id);
      if (clip) ordered.push(clip);
    }
    for (const clip of activeProjectEntry.clips) {
      if (!ordered.some((c) => c.clipId === clip.clipId)) {
        ordered.push(clip);
      }
    }
    return ordered;
  }, [activeProjectEntry, optimisticOrderByProject]);

  const activeClip = useMemo(
    () => orderedClips.find((c) => c.clipId === selectedClipId) || null,
    [orderedClips, selectedClipId]
  );

  const activeSceneNumber = useMemo(() => {
    if (!activeClip) return 1;
    const idx = orderedClips.findIndex((c) => c.clipId === activeClip.clipId);
    return idx >= 0 ? idx + 1 : Math.max(1, activeClip.seqNumber || 1);
  }, [activeClip, orderedClips]);

  const playableClips = useMemo(
    () => orderedClips.filter((c) => c.status === 'completed' && Boolean(c.videoUrl)),
    [orderedClips]
  );

  const activeExcludedClipIds = useMemo(
    () => (activeProject ? excludedClipIdsByProject[activeProject.projectId] || [] : []),
    [activeProject, excludedClipIdsByProject]
  );

  const selectedFinalCutClips = useMemo(() => {
    const excludedSet = new Set(activeExcludedClipIds);
    return playableClips.filter((c) => !excludedSet.has(c.clipId));
  }, [playableClips, activeExcludedClipIds]);

  const readyDurationSec = useMemo(
    () => playableClips.reduce((sum, c) => sum + getClipEffectiveDurationSec(c), 0),
    [playableClips]
  );

  const selectedFinalCutDurationSec = useMemo(
    () => selectedFinalCutClips.reduce((sum, c) => sum + getClipEffectiveDurationSec(c), 0),
    [selectedFinalCutClips]
  );

  // Sync default video model tier when switching projects
  useEffect(() => {
    if (activeProject) {
      setModelTier(defaultVideoModelForResolution(activeProject.resolution));
    }
  }, [activeProject?.projectId, activeProject?.resolution]);

  // Sync Google Drive connection state
  useEffect(() => {
    const unsub = subscribeDriveConnection((st) => {
      setDriveConnected(Boolean(st.connected));
    });
    void fetchServerDriveStatus(user)
      .then((status) => {
        if (status?.connected) setDriveConnected(true);
      })
      .catch(() => {});
    return () => unsub();
  }, [user]);

  // Clean up object URLs on unmount
  useEffect(() => {
    return () => {
      blobUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
      blobUrlsRef.current = [];
    };
  }, []);

  // If the selected project or clip gets deleted externally, safely fall back
  useEffect(() => {
    if (step !== 'projects' && !activeProject) {
      setStep('projects');
      setSelectedProjectId(null);
      setSelectedClipId(null);
    } else if ((step === 'characters' || step === 'prompt') && activeProject && !activeClip) {
      setStep('scenes');
      setSelectedClipId(null);
    }
  }, [step, activeProject, activeClip]);

  // Hydrate local draft fields whenever switching active clip (or receiving fresh server data when not editing/saving)
  const hydratedClipKeyRef = useRef<string>('');
  useEffect(() => {
    if (!activeClip) {
      hydratedClipKeyRef.current = '';
      return;
    }
    const key = `${activeClip.projectId}_${activeClip.clipId}`;
    if (
      hydratedClipKeyRef.current === key &&
      (clipDirtyRef.current || pendingSaveCountRef.current > 0)
    ) {
      return;
    }
    hydratedClipKeyRef.current = key;
    setSceneTitle(activeClip.title || '');
    setScenePrompt(activeClip.scenePrompt || '');
    setEditInstruction(activeClip.editInstruction || '');
    setSelectedPoseRefs(activeClip.characterPoseRefs || []);
    setDuration(activeClip.duration || '8s');
    setTrimStartSec(activeClip.trimStartSec || 0);
    setTrimEndSec(activeClip.trimEndSec || activeClip.durationSec || 8);
    setPlaybackRate(activeClip.playbackRate || 1);
    setVolume(typeof activeClip.volume === 'number' ? activeClip.volume : 100);
    setTransition(activeClip.transition || 'cut');
    setCaptionText(activeClip.captionText || '');
    setAuditResult(null);
    markClipDirty(false);
  }, [activeClip, markClipDirty]);

  // Resolve completed clip videos through Server Disk -> IndexedDB Vault -> Google Drive Restore
  useEffect(() => {
    let cancelled = false;
    const resolveVideos = async () => {
      let cachedIdToken: string | null = null;
      const getIdTokenSafe = async (): Promise<string> => {
        if (cachedIdToken !== null) return cachedIdToken;
        try {
          cachedIdToken = await user.getIdToken();
        } catch {
          cachedIdToken = '';
        }
        return cachedIdToken;
      };

      for (let idx = 0; idx < playableClips.length; idx++) {
        const clip = playableClips[idx];
        if (cancelled) return;
        const rawFileKey = extractFileKeyFromStreamUrl(clip.videoUrl);
        const revNum =
          parseRevisionFromFileKey(rawFileKey) || clip.revisionCount || 1;
        const fileKey =
          rawFileKey ||
          (activeProject
            ? `${activeProject.projectId}_${clip.clipId}_v${revNum}`
            : '');

        if (rawFileKey) {
          try {
            const headRes = await fetch(clip.videoUrl, { method: 'HEAD', cache: 'no-store' });
            if (headRes.ok) {
              if (!cancelled) {
                setResolvedVideoUrls((prev) =>
                  prev[clip.clipId] === clip.videoUrl ? prev : { ...prev, [clip.clipId]: clip.videoUrl }
                );
              }
              continue;
            }
          } catch {
            // Fall through to IndexedDB vault / Google Drive restore
          }
        }

        const driveLink = (fileKey ? driveBackupLinks[fileKey] : '') || clip.videoUrl;
        const driveFileId = extractGoogleDriveFileId(driveLink) || undefined;
        const vaultKeys = [
          fileKey,
          driveFileId ? `drive:${driveFileId}` : '',
          clip.clipId,
        ].filter(Boolean);

        const cachedBlob = await getVideoBlobFromVault(vaultKeys).catch(() => null);
        if (cachedBlob && !cancelled) {
          const objUrl = URL.createObjectURL(cachedBlob);
          blobUrlsRef.current.push(objUrl);
          setResolvedVideoUrls((prev) => ({ ...prev, [clip.clipId]: objUrl }));
          continue;
        }

        // Auto-restore from Google Drive to server cache so both preview and FFmpeg rendering work
        if (fileKey) {
          try {
            const idToken = await getIdTokenSafe();
            if (idToken) {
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
                  fileKey,
                  driveFileId,
                  projectTitle: activeProject?.title || '',
                  sceneNumber:
                    (orderedClips.findIndex((c) => c.clipId === clip.clipId) + 1) ||
                    clip.seqNumber ||
                    idx + 1,
                  sceneTitle: clip.title,
                  revision: revNum,
                }),
              });
              if (restoreRes.ok && !cancelled) {
                const restoredData = (await restoreRes.json().catch(() => ({}))) as {
                  videoUrl?: string;
                };
                if (restoredData.videoUrl) {
                  setResolvedVideoUrls((prev) => ({
                    ...prev,
                    [clip.clipId]: restoredData.videoUrl as string,
                  }));
                  continue;
                }
              }
            }
          } catch {
            // Fall through to direct Drive stream fallback
          }
        }

        if (driveFileId && !cancelled) {
          try {
            const driveBlob = await fetchDriveVideoBlobToVault({
              fileId: driveFileId,
              cacheKeys: vaultKeys,
              firebaseUser: user,
              driveAccessToken: getCachedDriveAccessToken() || undefined,
            });
            if (driveBlob && !cancelled) {
              const objUrl = URL.createObjectURL(driveBlob);
              blobUrlsRef.current.push(objUrl);
              setResolvedVideoUrls((prev) => ({ ...prev, [clip.clipId]: objUrl }));
            }
          } catch {
            // Ignore stream fallback failure
          }
        }
      }
    };
    void resolveVideos();
    return () => {
      cancelled = true;
    };
  }, [playableClips, activeProject?.projectId, activeProject?.title, driveBackupLinks, user]);

  // Resolve full exported project videos for ALL projects (for both Gallery cards and Full Video view)
  useEffect(() => {
    let cancelled = false;
    const resolveAllProjectFilms = async () => {
      let cachedIdToken: string | null = null;
      const getIdTokenSafe = async (): Promise<string> => {
        if (cachedIdToken !== null) return cachedIdToken;
        try {
          cachedIdToken = await user.getIdToken();
        } catch {
          cachedIdToken = '';
        }
        return cachedIdToken;
      };

      for (const { project } of projects) {
        if (cancelled) return;
        const pid = project.projectId;
        const rawUrl = project.renderedVideoUrl || '';
        const renderVer = project.renderVersion || 1;
        if (!rawUrl) {
          setResolvedProjectFilmUrls((prev) => {
            if (!prev[pid]) return prev;
            const copy = { ...prev };
            delete copy[pid];
            return copy;
          });
          continue;
        }

        const rawFileKey = extractFileKeyFromStreamUrl(rawUrl);
        const fileKey = rawFileKey || `${pid}_final_v${renderVer}`;
        let resolved = '';

        if (rawFileKey) {
          try {
            const headRes = await fetch(rawUrl, { method: 'HEAD', cache: 'no-store' });
            if (headRes.ok) {
              resolved = `${rawUrl}?v=${renderVer}`;
              // Warm browser IndexedDB cache in the background using chunked Range requests
              void getVideoBlobFromVault([fileKey]).then((existing) => {
                if (!existing) {
                  void cacheStreamUrlInVault([fileKey, pid], rawUrl);
                }
              });
            }
          } catch {
            // Fall through to IndexedDB vault / Drive
          }
        }

        if (!resolved && fileKey) {
          const cachedBlob = await getVideoBlobFromVault([fileKey, pid]).catch(() => null);
          if (cachedBlob && !cancelled) {
            const objUrl = URL.createObjectURL(cachedBlob);
            blobUrlsRef.current.push(objUrl);
            resolved = objUrl;
          }
        }

        const driveLink = (fileKey ? driveBackupLinks[fileKey] : '') || rawUrl;
        const driveFileId = extractGoogleDriveFileId(driveLink) || undefined;

        if (!resolved && fileKey) {
          try {
            const idToken = await getIdTokenSafe();
            if (idToken) {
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
                  fileKey,
                  driveFileId,
                  projectTitle: project.title,
                  videoTitle: project.title,
                  isRenderedFilm: true,
                  renderVersion: renderVer,
                }),
              });
              if (restoreRes.ok && !cancelled) {
                const restoredData = (await restoreRes.json().catch(() => ({}))) as {
                  videoUrl?: string;
                  driveFileId?: string;
                };
                if (restoredData.videoUrl) {
                  resolved = `${restoredData.videoUrl}?v=${renderVer}`;
                  const cacheKeys = restoredData.driveFileId
                    ? [fileKey, pid, `drive:${restoredData.driveFileId}`]
                    : [fileKey, pid];
                  void cacheStreamUrlInVault(cacheKeys, restoredData.videoUrl);
                }
              }
            }
          } catch {
            // Fall through to direct Drive stream fallback
          }
        }

        if (!resolved && driveFileId) {
          try {
            const driveBlob = await fetchDriveVideoBlobToVault({
              fileId: driveFileId,
              cacheKeys: [fileKey, pid].filter(Boolean),
              firebaseUser: user,
              driveAccessToken: getCachedDriveAccessToken() || undefined,
            });
            if (driveBlob && !cancelled) {
              const objUrl = URL.createObjectURL(driveBlob);
              blobUrlsRef.current.push(objUrl);
              resolved = objUrl;
            }
          } catch {
            // Fall back to rawUrl
          }
        }

        if (!cancelled) {
          const finalUrl = resolved || rawUrl;
          setResolvedProjectFilmUrls((prev) =>
            prev[pid] === finalUrl ? prev : { ...prev, [pid]: finalUrl }
          );
        }
      }
    };

    void resolveAllProjectFilms();
    return () => {
      cancelled = true;
    };
  }, [projects, driveBackupLinks, user]);

  // Discover all available revisions for every completed clip in the active project when in Full Video overview
  useEffect(() => {
    if (!activeProject || step !== 'overview') return;

    let cancelled = false;
    const projectId = activeProject.projectId;
    const clipsToScan = playableClips;

    const discoverProjectRevisions = async () => {
      const nextMap: Record<string, ClipRevisionEntry[]> = {};
      let idToken = '';
      try {
        idToken = await user.getIdToken();
      } catch {
        // Proceed with vault/local fallback
      }

      await Promise.all(
        clipsToScan.map(async (clip) => {
          if (cancelled) return;
          const clipId = clip.clipId;
          const activeFileKey = extractFileKeyFromStreamUrl(clip.videoUrl);
          const activeRevNum =
            parseRevisionFromFileKey(activeFileKey) || clip.revisionCount || 1;
          const localMetaList = loadClipRevisionMeta(projectId, clipId);
          const metaByRev = new Map(localMetaList.map((m) => [m.revision, m]));
          const byRev = new Map<number, ClipRevisionEntry>();

          if (idToken) {
            try {
              const res = await fetch(
                `/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}/revisions`,
                {
                  headers: { Authorization: `Bearer ${idToken}` },
                  cache: 'no-store',
                }
              );
              if (res.ok) {
                const data = (await res.json().catch(() => ({}))) as {
                  revisions?: Array<{
                    revision: number;
                    fileKey: string;
                    videoUrl: string;
                    updatedAtMs?: number;
                  }>;
                };
                for (const item of data.revisions || []) {
                  const meta = metaByRev.get(item.revision);
                  byRev.set(item.revision, {
                    revision: item.revision,
                    fileKey: item.fileKey,
                    videoUrl: item.videoUrl,
                    resolvedUrl: item.videoUrl,
                    kind: meta?.kind,
                    note: meta?.note,
                    interactionId: meta?.interactionId,
                    durationSec: meta?.durationSec,
                    createdAtMs: meta?.createdAtMs || item.updatedAtMs,
                    isActive: item.revision === activeRevNum,
                  });
                }
              }
            } catch {
              // Fall through to IndexedDB vault
            }
          }

          const maxRev = Math.max(
            clip.revisionCount || 0,
            activeRevNum,
            ...Array.from(byRev.keys()),
            ...localMetaList.map((m) => m.revision)
          );

          for (let r = maxRev; r >= 1; r -= 1) {
            if (cancelled) return;
            if (byRev.has(r)) continue;
            const fileKey = `${projectId}_${clipId}_v${r}`;
            const cachedBlob = await getVideoBlobFromVault([fileKey]).catch(() => null);
            if (cachedBlob && !cancelled) {
              const objUrl = URL.createObjectURL(cachedBlob);
              blobUrlsRef.current.push(objUrl);
              const meta = metaByRev.get(r);
              byRev.set(r, {
                revision: r,
                fileKey,
                videoUrl: `/api/videos/stream/${fileKey}`,
                resolvedUrl: objUrl,
                kind: meta?.kind,
                note: meta?.note,
                interactionId: meta?.interactionId,
                durationSec: meta?.durationSec,
                createdAtMs: meta?.createdAtMs,
                isActive: r === activeRevNum,
              });
            }
          }

          // Guarantee active clip revision is always present
          const activeMeta = metaByRev.get(activeRevNum);
          const existingActive = byRev.get(activeRevNum);
          if (existingActive) {
            byRev.set(activeRevNum, {
              ...existingActive,
              durationSec: existingActive.durationSec || clip.durationSec || undefined,
              isActive: true,
            });
          } else {
            byRev.set(activeRevNum, {
              revision: activeRevNum,
              fileKey: activeFileKey || `${projectId}_${clipId}_v${activeRevNum}`,
              videoUrl: clip.videoUrl,
              resolvedUrl: resolvedVideoUrls[clipId] || clip.videoUrl,
              kind: activeMeta?.kind,
              note: activeMeta?.note,
              interactionId: clip.interactionId || activeMeta?.interactionId,
              durationSec: clip.durationSec || activeMeta?.durationSec,
              createdAtMs: activeMeta?.createdAtMs,
              isActive: true,
            });
          }

          nextMap[clipId] = Array.from(byRev.values()).sort((a, b) => b.revision - a.revision);
        })
      );

      if (!cancelled) {
        setProjectRevisionsByClipId(nextMap);
      }
    };

    void discoverProjectRevisions();
    return () => {
      cancelled = true;
    };
  }, [activeProject?.projectId, step, playableClips, resolvedVideoUrls, user, revisionReloadTick]);

  // Reset selected past revision whenever switching scenes
  useEffect(() => {
    setSelectedRevisionNum(null);
  }, [activeClip?.clipId]);

  const activeClipResolvedUrl = activeClip ? resolvedVideoUrls[activeClip.clipId] || '' : '';

  // Discover all available past revisions for the active clip (server disk + IndexedDB vault + local metadata)
  useEffect(() => {
    if (!activeProject || !activeClip) {
      setClipRevisions([]);
      return;
    }

    let cancelled = false;
    const projectId = activeProject.projectId;
    const clipId = activeClip.clipId;
    const activeFileKey = extractFileKeyFromStreamUrl(activeClip.videoUrl);
    const activeRevNum =
      parseRevisionFromFileKey(activeFileKey) ||
      (activeClip.status === 'completed' && activeClip.videoUrl
        ? activeClip.revisionCount || 1
        : null);

    const discoverRevisions = async () => {
      const localMetaList = loadClipRevisionMeta(projectId, clipId);
      const metaByRev = new Map(localMetaList.map((m) => [m.revision, m]));
      const byRev = new Map<number, ClipRevisionEntry>();

      // 1. Server-side revision scan
      try {
        const idToken = await user.getIdToken();
        const res = await fetch(
          `/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}/revisions`,
          {
            headers: { Authorization: `Bearer ${idToken}` },
            cache: 'no-store',
          }
        );
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            revisions?: Array<{
              revision: number;
              fileKey: string;
              videoUrl: string;
              updatedAtMs?: number;
            }>;
          };
          for (const item of data.revisions || []) {
            const meta = metaByRev.get(item.revision);
            byRev.set(item.revision, {
              revision: item.revision,
              fileKey: item.fileKey,
              videoUrl: item.videoUrl,
              resolvedUrl: item.videoUrl,
              kind: meta?.kind,
              note: meta?.note,
              interactionId: meta?.interactionId,
              durationSec: meta?.durationSec,
              createdAtMs: meta?.createdAtMs || item.updatedAtMs,
              isActive: activeRevNum !== null && item.revision === activeRevNum,
            });
          }
        }
      } catch {
        // Fall through to IndexedDB vault + active clip fallback
      }

      // 2. Check IndexedDB vault for any older revisions not present on server disk
      const maxRev = Math.max(
        activeClip.revisionCount || 0,
        activeRevNum || 0,
        ...Array.from(byRev.keys()),
        ...localMetaList.map((m) => m.revision)
      );

      for (let r = maxRev; r >= 1; r -= 1) {
        if (cancelled) return;
        if (byRev.has(r)) continue;
        const fileKey = `${projectId}_${clipId}_v${r}`;
        const cachedBlob = await getVideoBlobFromVault([fileKey]);
        if (cachedBlob && !cancelled) {
          const objUrl = URL.createObjectURL(cachedBlob);
          blobUrlsRef.current.push(objUrl);
          const meta = metaByRev.get(r);
          byRev.set(r, {
            revision: r,
            fileKey,
            videoUrl: `/api/videos/stream/${fileKey}`,
            resolvedUrl: objUrl,
            kind: meta?.kind,
            note: meta?.note,
            interactionId: meta?.interactionId,
            durationSec: meta?.durationSec,
            createdAtMs: meta?.createdAtMs,
            isActive: activeRevNum !== null && r === activeRevNum,
          });
        }
      }

      // 3. Ensure active completed clip is always represented
      if (activeClip.status === 'completed' && activeClip.videoUrl && activeRevNum !== null) {
        const meta = metaByRev.get(activeRevNum);
        const existing = byRev.get(activeRevNum);
        if (existing) {
          byRev.set(activeRevNum, {
            ...existing,
            interactionId: existing.interactionId || activeClip.interactionId || undefined,
            durationSec: existing.durationSec || activeClip.durationSec || undefined,
            isActive: true,
          });
        } else {
          byRev.set(activeRevNum, {
            revision: activeRevNum,
            fileKey: activeFileKey || `${projectId}_${clipId}_v${activeRevNum}`,
            videoUrl: activeClip.videoUrl,
            resolvedUrl: activeClipResolvedUrl || activeClip.videoUrl,
            kind: meta?.kind,
            note: meta?.note,
            interactionId: activeClip.interactionId || meta?.interactionId,
            durationSec: activeClip.durationSec || meta?.durationSec,
            createdAtMs: meta?.createdAtMs,
            isActive: true,
          });
        }
      }

      if (!cancelled) {
        const sorted = Array.from(byRev.values()).sort((a, b) => b.revision - a.revision);
        setClipRevisions(sorted);
      }
    };

    void discoverRevisions();
    return () => {
      cancelled = true;
    };
  }, [
    activeProject?.projectId,
    activeClip?.clipId,
    activeClip?.videoUrl,
    activeClip?.revisionCount,
    activeClip?.status,
    activeClip?.interactionId,
    activeClip?.durationSec,
    activeClipResolvedUrl,
    user,
    revisionReloadTick,
  ]);

  const viewedRevision = useMemo(() => {
    if (clipRevisions.length === 0) return null;
    if (selectedRevisionNum !== null) {
      const match = clipRevisions.find((r) => r.revision === selectedRevisionNum);
      if (match) return match;
    }
    return clipRevisions.find((r) => r.isActive) || clipRevisions[0] || null;
  }, [clipRevisions, selectedRevisionNum]);

  const highestRevisionNum = useMemo(() => {
    const fromList = clipRevisions.reduce((max, r) => Math.max(max, r.revision), 0);
    return Math.max(activeClip?.revisionCount || 0, fromList);
  }, [activeClip?.revisionCount, clipRevisions]);

  const stageResolvedVideoUrl =
    viewedRevision?.resolvedUrl ||
    (activeClip ? resolvedVideoUrls[activeClip.clipId] || activeClip.videoUrl : '');
  const stageSourceVideoUrl = viewedRevision?.videoUrl || activeClip?.videoUrl || '';
  const stageFileKey =
    viewedRevision?.fileKey ||
    (activeClip ? extractFileKeyFromStreamUrl(activeClip.videoUrl) : '');
  const stageRevNum =
    viewedRevision?.revision ||
    (activeClip
      ? parseRevisionFromFileKey(extractFileKeyFromStreamUrl(activeClip.videoUrl)) ||
        activeClip.revisionCount ||
        1
      : 1);

  const recordDriveBackupReceipt = useCallback((fileKey: string, webViewLink: string) => {
    if (!fileKey || !webViewLink) return;
    setDriveBackupLinks((prev) => {
      const next = { ...prev, [fileKey]: webViewLink };
      try {
        window.localStorage.setItem(DRIVE_RECEIPTS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota
      }
      return next;
    });
  }, []);

  const tryAutoBackupToGoogleDrive = useCallback(
    async (params: {
      fileKey: string;
      fileName: string;
      description: string;
      subfolderName?: string;
      folderPath?: string[];
    }): Promise<string | null> => {
      if (!params.fileKey) return null;
      if (!isDriveBackupAvailable()) {
        await fetchServerDriveStatus(user).catch(() => null);
      }
      if (!isDriveBackupAvailable()) return null;
      try {
        const uploaded = await uploadServerVideoToGoogleDrive({
          firebaseUser: user,
          driveAccessToken: getCachedDriveAccessToken() || undefined,
          fileKey: params.fileKey,
          fileName: params.fileName,
          description: params.description,
          subfolderName: params.subfolderName,
          folderPath: params.folderPath,
        });
        recordDriveBackupReceipt(params.fileKey, uploaded.webViewLink);
        return uploaded.webViewLink;
      } catch {
        return null;
      }
    },
    [user, recordDriveBackupReceipt]
  );

  // =========================================================================
  // Background Job Cancellation & Polling
  // =========================================================================
  const cancelRemoteInteractionBestEffort = useCallback(
    async (interactionId?: string) => {
      if (!interactionId || interactionId.trim().length < 5) return;
      try {
        const idToken = await user.getIdToken();
        await fetch('/api/projects/clips/cancel', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ interactionId: interactionId.trim() }),
        });
      } catch {
        // Best-effort cancellation
      }
    },
    [user]
  );

  const pollBackgroundClipJob = useCallback(
    async (params: {
      projectId: string;
      clipId: string;
      interactionId: string;
      fileKey: string;
      label: string;
      plainWhiteBg?: boolean;
      maxWaitSec?: number;
    }): Promise<{ videoUrl: string; interactionId: string; durationSec: number }> => {
      const maxWaitSec = params.maxWaitSec ?? 540;
      const startedAtMs = Date.now();
      let consecutiveErrors = 0;
      let latestStage = 'rendering';
      let serverPhaseText = '';

      setGenerationElapsedSec(0);
      const timer = window.setInterval(() => {
        setGenerationElapsedSec(Math.floor((Date.now() - startedAtMs) / 1000));
      }, 1000);

      try {
        while (true) {
          if (activeJobRef.current?.cancelled) {
            await cancelRemoteInteractionBestEffort(params.interactionId);
            throw new Error('Render cancelled by user.');
          }

          const elapsedSec = Math.floor((Date.now() - startedAtMs) / 1000);
          if (elapsedSec >= maxWaitSec) {
            await cancelRemoteInteractionBestEffort(params.interactionId);
            throw new Error(
              `Video generation timed out after ${Math.round(maxWaitSec / 60)} minutes.`
            );
          }

          setGenerationPhaseText(
            serverPhaseText
              ? serverPhaseText
              : latestStage === 'finalizing'
                ? 'Finalizing and calibrating video...'
                : latestStage === 'downloading'
                  ? 'Downloading completed clip...'
                  : params.label
          );

          try {
            const idToken = await user.getIdToken();
            const pollRes = await fetch('/api/projects/clips/poll', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${idToken}`,
              },
              body: JSON.stringify({
                interactionId: params.interactionId,
                fileKey: params.fileKey,
                plainWhiteBg: Boolean(params.plainWhiteBg),
              }),
            });

            const pollData = await pollRes.json().catch(() => ({}));
            if (!pollRes.ok) {
              throw new Error(
                (pollData as { error?: string }).error ||
                  `Status check failed (HTTP ${pollRes.status}).`
              );
            }

            consecutiveErrors = 0;
            if (typeof pollData.phaseText === 'string' && pollData.phaseText.trim()) {
              serverPhaseText = pollData.phaseText.trim();
            }
            if (pollData.status === 'completed' && pollData.videoUrl) {
              return {
                videoUrl: String(pollData.videoUrl),
                interactionId: String(pollData.interactionId || params.interactionId),
                durationSec: Number(pollData.durationSec) || 8,
              };
            }
            if (pollData.status === 'failed') {
              throw new Error(
                String(pollData.error || 'Video generation failed on the AI rendering server.')
              );
            }
            if (pollData.interactionStatus === 'finalizing') {
              latestStage = 'finalizing';
            } else if (pollData.interactionStatus === 'downloading') {
              latestStage = 'downloading';
            } else if (pollData.interactionStatus === 'extending') {
              latestStage = 'extending';
            }
          } catch (pollErr) {
            const msg = pollErr instanceof Error ? pollErr.message : 'Status check error.';
            if (
              msg.includes('Video generation') ||
              msg.includes('401') ||
              msg.includes('402') ||
              msg.includes('403') ||
              msg.includes('429') ||
              msg.includes('safety') ||
              msg.includes('Guardrail')
            ) {
              throw pollErr;
            }
            consecutiveErrors += 1;
            if (consecutiveErrors >= 6) {
              throw new Error(`Lost connection while checking video render: ${msg}`);
            }
          }

          for (let i = 0; i < 8; i += 1) {
            if (activeJobRef.current?.cancelled) {
              await cancelRemoteInteractionBestEffort(params.interactionId);
              throw new Error('Render cancelled by user.');
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
      } finally {
        window.clearInterval(timer);
        setGenerationElapsedSec(0);
      }
    },
    [user, cancelRemoteInteractionBestEffort]
  );

  // Auto-resume background polling if a clip was already generating before reload
  useEffect(() => {
    if (!activeProject || isGenerating || isReprompting) return;
    const resumable = orderedClips.find(
      (c) => c.status === 'generating' && c.interactionId && c.interactionId.trim().length >= 5
    );
    if (!resumable) return;
    const resumeKey = `${activeProject.projectId}_${resumable.clipId}_${resumable.interactionId}`;
    if (resumedClipKeysRef.current.has(resumeKey)) return;
    resumedClipKeysRef.current.add(resumeKey);

    const nextRev = (resumable.revisionCount || 0) + 1;
    const fileKey = `${activeProject.projectId}_${resumable.clipId}_v${nextRev}`;
    activeJobRef.current = {
      projectId: activeProject.projectId,
      clipId: resumable.clipId,
      cancelled: false,
    };

    void (async () => {
      setIsGenerating(true);
      try {
        const result = await pollBackgroundClipJob({
          projectId: activeProject.projectId,
          clipId: resumable.clipId,
          interactionId: resumable.interactionId,
          fileKey,
          label: `Resuming render for "${resumable.title}"...`,
          plainWhiteBg: activeProject.visualPreset === 'holobox_pure_white',
        });

        await cacheStreamUrlInVault([fileKey, resumable.clipId], result.videoUrl);
        await completeProjectClipGeneration({
          projectId: activeProject.projectId,
          clipId: resumable.clipId,
          videoUrl: result.videoUrl,
          interactionId: result.interactionId,
          durationSec: result.durationSec,
          revisionCount: nextRev,
          complianceNote: resumable.complianceNote || 'Approved by Temple Guidelines.',
        });

        recordClipRevisionMeta(activeProject.projectId, resumable.clipId, {
          revision: nextRev,
          fileKey,
          videoUrl: result.videoUrl,
          kind: 'generated',
          note: (resumable.scenePrompt || resumable.title || '').slice(0, 80),
          interactionId: result.interactionId,
          durationSec: result.durationSec,
          createdAtMs: Date.now(),
        });
        setRevisionReloadTick((t) => t + 1);
        setStatusBanner(`"${resumable.title}" finished rendering.`);
        await onRefresh();
      } catch (err) {
        await failProjectClip({
          user,
          actorName,
          projectId: activeProject.projectId,
          clipId: resumable.clipId,
          errorMessage: err instanceof Error ? err.message : 'Render did not finish.',
          previousVideoUrl: resumable.videoUrl,
        }).catch(() => {});
        await onRefresh();
      } finally {
        activeJobRef.current = null;
        setIsGenerating(false);
        setGenerationPhaseText('');
      }
    })();
  }, [
    activeProject,
    orderedClips,
    isGenerating,
    isReprompting,
    pollBackgroundClipJob,
    user,
    actorName,
    onRefresh,
  ]);

  // =========================================================================
  // Step 1: Project CRUD
  // =========================================================================
  const handleCreateProject = async (values: {
    title: string;
    description: string;
    category: VideoCategory;
    visualPreset: VisualPreset;
    aspectRatio: VideoAspectRatio;
    resolution: VideoResolution;
    targetDurationSec: number;
    characterIds: string[];
  }) => {
    setErrorBanner('');
    setStatusBanner('');
    setIsCreatingProject(true);
    try {
      const created = await createVideoProject({
        user,
        actorName,
        ...values,
        initialPoseRefs: [],
        initialCharNames: [],
      });
      await onRefresh();
      setSelectedProjectId(created.projectId);
      setSelectedClipId(created.firstClipId);
      setStep('scenes');
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not create project.'));
    } finally {
      setIsCreatingProject(false);
    }
  };

  const handleUpdateProjectSettings = async (
    projectId: string,
    values: {
      title: string;
      description: string;
      category: VideoCategory;
      visualPreset: VisualPreset;
      aspectRatio: VideoAspectRatio;
      resolution: VideoResolution;
      targetDurationSec: number;
      characterIds: string[];
    }
  ) => {
    setErrorBanner('');
    setStatusBanner('');
    setIsSavingSettings(true);
    try {
      await updateVideoProjectSettings({ projectId, ...values });
      await onRefresh();
      setStatusBanner('Project settings updated.');
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not save project settings.'));
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleUpdateProjectCharacters = async (characterIds: string[]) => {
    if (!activeProject) return;
    setErrorBanner('');
    setStatusBanner('');
    setIsSavingSettings(true);
    try {
      await updateVideoProjectCharacters({
        projectId: activeProject.projectId,
        characterIds,
      });
      await onRefresh();
      setStatusBanner('Project characters updated.');
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not update project characters.'));
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleDeleteProject = async (project: VideoProject) => {
    setErrorBanner('');
    setStatusBanner('');
    try {
      await deleteVideoProject(project);
      if (selectedProjectId === project.projectId) {
        setSelectedProjectId(null);
        setSelectedClipId(null);
        setStep('projects');
      }
      await onRefresh();
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not delete project.'));
    }
  };

  // =========================================================================
  // Step 2 & 3: Scene CRUD & Persisting Scene Draft / Cast
  // =========================================================================
  const persistCurrentClipDraft = useCallback(
    (overrides?: {
      title?: string;
      prompt?: string;
      poseRefs?: string[];
      dur?: ShortClipDuration;
    }) => {
      if (!activeProject || !activeClip) return Promise.resolve();
      const projectId = activeProject.projectId;
      const clipId = activeClip.clipId;
      const nextPoseRefs = overrides?.poseRefs ?? selectedPoseRefs;
      const bindings = resolveCharacterPoseBindings(nextPoseRefs, activeCharacters);
      const nextCharNames = Array.from(new Set(bindings.map((b) => b.name)));
      const nextTitle = (overrides?.title ?? sceneTitle).trim() || activeClip.title || 'Untitled Scene';
      const nextPrompt = overrides?.prompt ?? scenePrompt;
      const nextDur = overrides?.dur ?? duration;

      pendingSaveCountRef.current += 1;
      const task = saveQueueRef.current
        .catch(() => {})
        .then(async () => {
          try {
            await updateProjectClipEdits({
              projectId,
              clipId,
              title: nextTitle,
              scenePrompt: nextPrompt,
              characterPoseRefs: nextPoseRefs,
              characterNames: nextCharNames,
              duration: nextDur,
              trimStartSec,
              trimEndSec,
              playbackRate,
              volume,
              transition,
              captionText,
            });
            await onRefresh();
          } catch (err: unknown) {
            setErrorBanner(formatStudioErrorMessage(err, 'Could not save scene changes.'));
          } finally {
            pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
            if (pendingSaveCountRef.current === 0) {
              markClipDirty(false);
            }
          }
        });
      saveQueueRef.current = task;
      return task;
    },
    [
      activeProject,
      activeClip,
      selectedPoseRefs,
      activeCharacters,
      sceneTitle,
      scenePrompt,
      duration,
      trimStartSec,
      trimEndSec,
      playbackRate,
      volume,
      transition,
      captionText,
      onRefresh,
      markClipDirty,
    ]
  );

  const handleAddScene = async () => {
    if (!activeProject) return;
    setErrorBanner('');
    setStatusBanner('');
    setIsAddingScene(true);
    try {
      const nextIndex = orderedClips.length + 1;
      const newClipId = await addClipToProject({
        user,
        actorName,
        project: activeProject,
        title: `Scene ${nextIndex}`,
        duration: '8s',
        characterPoseRefs: [],
        characterNames: [],
      });
      await onRefresh();
      setSelectedClipId(newClipId);
      setStep('characters');
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not create new scene.'));
    } finally {
      setIsAddingScene(false);
    }
  };

  const handleAddSceneFromIdea = async (idea: FlowAgentSceneIdea) => {
    if (!activeProject) return;
    setErrorBanner('');
    try {
      const newClipId = await addClipToProject({
        user,
        actorName,
        project: activeProject,
        title: idea.title,
        duration: idea.duration,
        characterPoseRefs: [],
        characterNames: [],
      });
      await updateProjectClipEdits({
        projectId: activeProject.projectId,
        clipId: newClipId,
        title: idea.title,
        scenePrompt: idea.prompt,
        characterPoseRefs: [],
        characterNames: [],
        duration: idea.duration,
        trimStartSec: 0,
        trimEndSec: Number.parseInt(idea.duration, 10) || 8,
        playbackRate: 1,
        volume: 100,
        transition: 'fade',
        captionText: '',
      });
      await onRefresh();
      setStatusBanner(`Added "${idea.title}" to project scenes.`);
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not add scene from AI idea.'));
    }
  };

  const handleToggleIncludeClip = useCallback(
    (clipId: string) => {
      if (!activeProject) return;
      const pid = activeProject.projectId;
      setExcludedClipIdsByProject((prev) => {
        const current = new Set(prev[pid] || []);
        if (current.has(clipId)) {
          current.delete(clipId);
        } else {
          current.add(clipId);
        }
        const next = { ...prev, [pid]: Array.from(current) };
        try {
          window.localStorage.setItem(EXCLUDED_CLIPS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore quota
        }
        return next;
      });
    },
    [activeProject]
  );

  const handleSelectAllReadyClips = useCallback(() => {
    if (!activeProject) return;
    const pid = activeProject.projectId;
    setExcludedClipIdsByProject((prev) => {
      const next = { ...prev, [pid]: [] };
      try {
        window.localStorage.setItem(EXCLUDED_CLIPS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore quota
      }
      return next;
    });
  }, [activeProject]);

  const handleClearSelectedClips = useCallback(() => {
    if (!activeProject) return;
    const pid = activeProject.projectId;
    const allIds = orderedClips.map((c) => c.clipId);
    setExcludedClipIdsByProject((prev) => {
      const next = { ...prev, [pid]: allIds };
      try {
        window.localStorage.setItem(EXCLUDED_CLIPS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore quota
      }
      return next;
    });
  }, [activeProject, orderedClips]);

  const handleSelectClipRevision = useCallback(
    (clipId: string, revisionNum: number) => {
      if (!activeProject) return;
      const mapKey = `${activeProject.projectId}::${clipId}`;
      setSelectedRevisionByProjectClip((prev) => {
        const next = { ...prev, [mapKey]: revisionNum };
        try {
          window.localStorage.setItem(SELECTED_REVS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore quota
        }
        return next;
      });
    },
    [activeProject]
  );

  const activeSelectedRevisionByClipId = useMemo(() => {
    if (!activeProject) return {};
    const prefix = `${activeProject.projectId}::`;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(selectedRevisionByProjectClip)) {
      if (k.startsWith(prefix)) {
        out[k.slice(prefix.length)] = v;
      }
    }
    return out;
  }, [activeProject, selectedRevisionByProjectClip]);

  const handleReorderClips = async (nextClipIds: string[]) => {
    if (!activeProject) return;
    const pid = activeProject.projectId;
    setOptimisticOrderByProject((prev) => ({ ...prev, [pid]: nextClipIds }));
    setIsReorderingClips(true);
    try {
      await reorderProjectClips(pid, nextClipIds);
      await onRefresh();
      setOptimisticOrderByProject((prev) => {
        const copy = { ...prev };
        delete copy[pid];
        return copy;
      });
    } catch (err: unknown) {
      setOptimisticOrderByProject((prev) => {
        const copy = { ...prev };
        delete copy[pid];
        return copy;
      });
      setErrorBanner(formatStudioErrorMessage(err, 'Could not reorder scenes.'));
    } finally {
      setIsReorderingClips(false);
    }
  };

  const handleMoveScene = async (clipId: string, direction: 'left' | 'right') => {
    if (!activeProject) return;
    const ids = orderedClips.map((c) => c.clipId);
    const idx = ids.indexOf(clipId);
    const swapIdx = direction === 'left' ? idx - 1 : idx + 1;
    if (idx < 0 || swapIdx < 0 || swapIdx >= ids.length) return;
    const next = [...ids];
    [next[idx], next[swapIdx]] = [next[swapIdx], next[idx]];
    await handleReorderClips(next);
  };

  const handleDuplicateScene = async (clip: ProjectClip) => {
    if (!activeProject) return;
    try {
      await duplicateProjectClip({
        user,
        actorName,
        project: activeProject,
        sourceClip: clip,
      });
      await onRefresh();
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not duplicate scene.'));
    }
  };

  const handleDeleteScene = async (clip: ProjectClip) => {
    if (!activeProject) return;
    try {
      await deleteProjectClip(activeProject, clip.clipId);
      if (selectedClipId === clip.clipId) {
        setSelectedClipId(null);
        setStep('scenes');
      }
      await onRefresh();
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not delete scene.'));
    }
  };

  const handleCancelStuckClip = async (clip: ProjectClip) => {
    if (!activeProject) return;
    setErrorBanner('');
    setCancellingClipId(clip.clipId);
    try {
      if (
        activeJobRef.current &&
        activeJobRef.current.projectId === activeProject.projectId &&
        activeJobRef.current.clipId === clip.clipId
      ) {
        activeJobRef.current.cancelled = true;
      }
      if (clip.interactionId) {
        await cancelRemoteInteractionBestEffort(clip.interactionId);
      }
      await failProjectClip({
        user,
        actorName,
        projectId: activeProject.projectId,
        clipId: clip.clipId,
        errorMessage: 'Cancelled by studio member.',
        previousVideoUrl: clip.videoUrl,
      });
      setStatusBanner(`Cancelled render for "${clip.title}".`);
      await onRefresh();
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not cancel clip render.'));
    } finally {
      setCancellingClipId(null);
    }
  };

  // =========================================================================
  // Step 4: Guardrail Audit, Video Generation, Reprompt, & Flow AI Director
  // =========================================================================
  const buildSelectedPosesPayload = useCallback(
    (poseRefs: string[]) => {
      const bindings = resolveCharacterPoseBindings(poseRefs, activeCharacters);
      return bindings.map((b) => ({
        charId: b.charId,
        poseIndex: b.poseIndex,
        poseLabel: b.poseLabel,
        imageUrl: b.imageUrl,
        name: b.name,
        honorificRole: b.honorificRole,
        visualDescription: b.visualDescription,
        attireRules: b.attireRules,
        demeanorRules: b.demeanorRules,
        holoboxHeightCm: b.holoboxHeightCm,
      }));
    },
    [activeCharacters]
  );

  const handleAuditPrompt = async () => {
    if (!activeProject || !activeClip) return;
    setErrorBanner('');
    setAuditResult(null);
    setIsAuditing(true);
    try {
      const bindings = resolveCharacterPoseBindings(selectedPoseRefs, activeCharacters);
      const idToken = await user.getIdToken();
      const res = await fetch('/api/guardrails/audit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          title: sceneTitle.trim() || activeClip.title,
          category: activeProject.category,
          visualPreset: activeProject.visualPreset,
          scenePrompt: scenePrompt.trim(),
          characters: bindings.map((b) => ({
            charId: b.charId,
            name: b.name,
            honorificRole: b.honorificRole,
            visualDescription: b.visualDescription,
            attireRules: b.attireRules,
            demeanorRules: b.demeanorRules,
            imageUrl: b.imageUrl,
          })),
          mandatoryStyleDirective: studio.mandatoryStyleDirective,
          restrictedTerms: studio.restrictedTerms,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Guideline check failed.');
      setAuditResult(data as GuardrailAuditResult);
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Guideline check failed.');
    } finally {
      setIsAuditing(false);
    }
  };

  const handleGenerateVideo = async (override?: {
    title?: string;
    prompt?: string;
    duration?: ShortClipDuration;
  }) => {
    if (!activeProject || !activeClip || isGenerating || isReprompting) return;

    const finalTitle = (override?.title ?? sceneTitle).trim() || activeClip.title || 'Untitled Scene';
    const finalPrompt = (override?.prompt ?? scenePrompt).trim();
    const finalDuration = override?.duration ?? duration;

    if (finalPrompt.length < 8) {
      setErrorBanner('Write a brief scene description (at least 8 characters) before generating.');
      return;
    }

    setErrorBanner('');
    setStatusBanner('');
    setAuditResult(null);
    setIsGenerating(true);
    setGenerationPhaseText('Preparing exact text & visual references...');

    const selectedPosesPayload = buildSelectedPosesPayload(selectedPoseRefs);
    const charNames = Array.from(new Set(selectedPosesPayload.map((p) => p.name)));
    const nextRev = highestRevisionNum + 1;
    const fileKey = `${activeProject.projectId}_${activeClip.clipId}_v${nextRev}`;
    const sceneRefImages = referenceImagesByClip[activeClip.clipId] || [];

    activeJobRef.current = {
      projectId: activeProject.projectId,
      clipId: activeClip.clipId,
      cancelled: false,
    };

    let markedGenerating = false;
    try {
      await startProjectClip({
        user,
        projectId: activeProject.projectId,
        clipId: activeClip.clipId,
        title: finalTitle,
        scenePrompt: finalPrompt,
        editInstruction: '',
        characterPoseRefs: selectedPoseRefs,
        characterNames: charNames,
        duration: finalDuration,
        modelTier,
        complianceNote: 'Verified in Level 1 Exact Text drafting.',
      });
      markedGenerating = true;
      markClipDirty(false);

      const resolvedModelOption = getVideoModelOption(modelTier);
      const idToken = await user.getIdToken();
      const genRes = await fetch('/api/projects/clips/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          fileKey,
          title: finalTitle,
          category: activeProject.category,
          visualPreset: activeProject.visualPreset,
          scenePrompt: finalPrompt,
          exactBlueprintVerified: true,
          selectedPoses: selectedPosesPayload,
          extraReferenceImages: sceneRefImages.map((img) => ({
            dataUrl: img.dataUrl,
            label: img.label,
          })),
          aspectRatio: activeProject.aspectRatio,
          duration: finalDuration,
          resolution: resolvedModelOption.resolution,
          modelTier,
          plainWhiteBg: activeProject.visualPreset === 'holobox_pure_white',
          holoboxShadowMode,
          mandatoryStyleDirective: studio.mandatoryStyleDirective,
          restrictedTerms: studio.restrictedTerms,
        }),
      });

      const genData = await genRes.json().catch(() => ({}));
      if (!genRes.ok) {
        if (genData.audit) setAuditResult(genData.audit as GuardrailAuditResult);
        throw new Error(genData.error || 'Video generation failed.');
      }

      let videoUrl = String(genData.videoUrl || '');
      let interactionId = String(genData.interactionId || '');
      let durationSec = Number(genData.durationSec) || Number.parseInt(finalDuration, 10) || 8;
      const complianceNote = String(genData.complianceNote || 'Approved by Temple Guidelines.');

      if (genData.status === 'in_progress' && interactionId) {
        await attachInteractionIdToProjectClip({
          projectId: activeProject.projectId,
          clipId: activeClip.clipId,
          interactionId,
        });

        const targetSec = Number.parseInt(finalDuration, 10) || 8;
        const polled = await pollBackgroundClipJob({
          projectId: activeProject.projectId,
          clipId: activeClip.clipId,
          interactionId,
          fileKey,
          label:
            typeof genData.phaseText === 'string' && genData.phaseText.trim()
              ? genData.phaseText.trim()
              : `Generating "${finalTitle}" (${finalDuration})...`,
          plainWhiteBg: activeProject.visualPreset === 'holobox_pure_white',
          maxWaitSec: targetSec > 15 ? 960 : 540,
        });
        videoUrl = polled.videoUrl;
        interactionId = polled.interactionId;
        durationSec = polled.durationSec;
      }

      if (!videoUrl) {
        throw new Error('Video generation finished without a playable file.');
      }

      await cacheStreamUrlInVault([fileKey, activeClip.clipId], videoUrl);
      await completeProjectClipGeneration({
        projectId: activeProject.projectId,
        clipId: activeClip.clipId,
        videoUrl,
        interactionId,
        durationSec,
        revisionCount: nextRev,
        complianceNote,
      });

      recordClipRevisionMeta(activeProject.projectId, activeClip.clipId, {
        revision: nextRev,
        fileKey,
        videoUrl,
        kind: 'generated',
        note: finalPrompt.slice(0, 80),
        interactionId,
        durationSec,
        createdAtMs: Date.now(),
      });
      setSelectedRevisionNum(null);
      setRevisionReloadTick((t) => t + 1);

      const driveLink = await tryAutoBackupToGoogleDrive({
        fileKey,
        fileName: sanitizeDriveFileName(`${activeProject.title}_${finalTitle}`, `rev${nextRev}`),
        description: `${activeProject.title} — ${finalTitle}\n\n${finalPrompt}`,
        folderPath: buildIntroSceneDriveFolderPath(
          activeProject.title,
          activeSceneNumber,
          finalTitle
        ),
      });

      setStatusBanner(
        `Generated "${finalTitle}" (Rev ${nextRev}).${
          driveLink ? ` Backed up to Google Drive (${DRIVE_STUDIO_FOLDER_NAME}).` : ''
        }`
      );
      await onRefresh();
    } catch (err: unknown) {
      const errMsg = formatStudioErrorMessage(err, 'Scene video generation failed.');
      setErrorBanner(errMsg);
      if (markedGenerating) {
        await failProjectClip({
          user,
          actorName,
          projectId: activeProject.projectId,
          clipId: activeClip.clipId,
          errorMessage: errMsg,
          previousVideoUrl: activeClip.videoUrl,
        }).catch(() => {});
        await onRefresh();
      }
    } finally {
      activeJobRef.current = null;
      setIsGenerating(false);
      setGenerationPhaseText('');
    }
  };

  const handleRepromptVideo = async (overrideInstruction?: string) => {
    if (
      !activeProject ||
      !activeClip ||
      !stageSourceVideoUrl ||
      isGenerating ||
      isReprompting
    ) {
      return;
    }

    const instruction = (overrideInstruction ?? editInstruction).trim();
    if (instruction.length < 8) {
      setErrorBanner('Describe the specific edit you want (at least 8 characters).');
      return;
    }

    setErrorBanner('');
    setStatusBanner('');
    setIsReprompting(true);
    const isEditingPastRev = Boolean(viewedRevision && !viewedRevision.isActive);
    const baseRevNum = stageRevNum;
    setGenerationPhaseText(
      isEditingPastRev
        ? `Preparing video-to-video edit from Rev ${baseRevNum}...`
        : 'Preparing video-to-video edit...'
    );

    const selectedPosesPayload = buildSelectedPosesPayload(selectedPoseRefs);
    const charNames = Array.from(new Set(selectedPosesPayload.map((p) => p.name)));
    const nextRev = highestRevisionNum + 1;
    const sourceFileKey = stageFileKey;
    const targetFileKey = `${activeProject.projectId}_${activeClip.clipId}_v${nextRev}`;
    const sceneRefImages = referenceImagesByClip[activeClip.clipId] || [];
    const baseInteractionId = isEditingPastRev
      ? viewedRevision?.interactionId || undefined
      : viewedRevision?.interactionId || activeClip.interactionId || undefined;

    activeJobRef.current = {
      projectId: activeProject.projectId,
      clipId: activeClip.clipId,
      cancelled: false,
    };

    let markedGenerating = false;
    try {
      if (sourceFileKey) {
        await ensureServerVideoFromVault({
          fileKey: sourceFileKey,
          firebaseUser: user,
          fallbackKeys: isEditingPastRev ? [] : [activeClip.clipId],
        });
      }

      await startProjectClip({
        user,
        projectId: activeProject.projectId,
        clipId: activeClip.clipId,
        title: sceneTitle.trim() || activeClip.title,
        scenePrompt: scenePrompt.trim() || activeClip.scenePrompt,
        editInstruction: instruction,
        characterPoseRefs: selectedPoseRefs,
        characterNames: charNames,
        duration,
        modelTier,
        complianceNote: 'Pending edit review...',
      });
      markedGenerating = true;

      const resolvedModelOption = getVideoModelOption(modelTier);
      const idToken = await user.getIdToken();
      const res = await fetch('/api/projects/clips/reprompt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          sourceFileKey,
          targetFileKey,
          previousInteractionId: baseInteractionId,
          title: sceneTitle.trim() || activeClip.title,
          category: activeProject.category,
          visualPreset: activeProject.visualPreset,
          originalScenePrompt: scenePrompt.trim() || activeClip.scenePrompt,
          editInstruction: instruction,
          selectedPoses: selectedPosesPayload,
          extraReferenceImages: sceneRefImages.map((img) => ({
            dataUrl: img.dataUrl,
            label: img.label,
          })),
          aspectRatio: activeProject.aspectRatio,
          duration,
          resolution: resolvedModelOption.resolution,
          modelTier,
          plainWhiteBg: activeProject.visualPreset === 'holobox_pure_white',
          mandatoryStyleDirective: studio.mandatoryStyleDirective,
          restrictedTerms: studio.restrictedTerms,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Video edit failed.');
      }

      let videoUrl = String(data.videoUrl || '');
      let interactionId = String(data.interactionId || '');
      let durationSec = Number(data.durationSec) || activeClip.durationSec || 8;
      const complianceNote = String(data.complianceNote || 'Approved by Temple Guidelines.');

      if (data.status === 'in_progress' && interactionId) {
        await attachInteractionIdToProjectClip({
          projectId: activeProject.projectId,
          clipId: activeClip.clipId,
          interactionId,
        });
        const polled = await pollBackgroundClipJob({
          projectId: activeProject.projectId,
          clipId: activeClip.clipId,
          interactionId,
          fileKey: targetFileKey,
          label: `Applying AI edit to "${sceneTitle || activeClip.title}"...`,
          plainWhiteBg: activeProject.visualPreset === 'holobox_pure_white',
        });
        videoUrl = polled.videoUrl;
        interactionId = polled.interactionId;
        durationSec = polled.durationSec;
      }

      if (!videoUrl) {
        throw new Error('Video edit completed without a playable clip.');
      }

      await cacheStreamUrlInVault([targetFileKey, activeClip.clipId], videoUrl);
      await completeProjectClipGeneration({
        projectId: activeProject.projectId,
        clipId: activeClip.clipId,
        videoUrl,
        interactionId,
        durationSec,
        revisionCount: nextRev,
        complianceNote,
      });

      recordClipRevisionMeta(activeProject.projectId, activeClip.clipId, {
        revision: nextRev,
        fileKey: targetFileKey,
        videoUrl,
        kind: 'ai_edit',
        note: instruction.slice(0, 80),
        interactionId,
        durationSec,
        createdAtMs: Date.now(),
      });
      setSelectedRevisionNum(null);
      setRevisionReloadTick((t) => t + 1);

      await tryAutoBackupToGoogleDrive({
        fileKey: targetFileKey,
        fileName: sanitizeDriveFileName(
          `${activeProject.title}_${sceneTitle || activeClip.title}`,
          `rev${nextRev}`
        ),
        description: `${activeProject.title} — ${sceneTitle || activeClip.title} (Edit: ${instruction})`,
        folderPath: buildIntroSceneDriveFolderPath(
          activeProject.title,
          activeSceneNumber,
          sceneTitle || activeClip.title
        ),
      });

      setEditInstruction('');
      setStatusBanner(
        isEditingPastRev
          ? `Applied AI edit to Rev ${baseRevNum} → saved as Rev ${nextRev}.`
          : `Applied AI edit (Rev ${nextRev}).`
      );
      await onRefresh();
    } catch (err: unknown) {
      const errMsg = formatStudioErrorMessage(err, 'Video edit failed.');
      setErrorBanner(errMsg);
      if (markedGenerating) {
        await failProjectClip({
          user,
          actorName,
          projectId: activeProject.projectId,
          clipId: activeClip.clipId,
          errorMessage: errMsg,
          previousVideoUrl: activeClip.videoUrl,
        }).catch(() => {});
        await onRefresh();
      }
    } finally {
      activeJobRef.current = null;
      setIsReprompting(false);
      setGenerationPhaseText('');
    }
  };

  // Instant FFmpeg Quick Visual Edit (Trim / Speed / Reframe / Color / Pure White BG / Seamless Loop)
  const handleApplyQuickVisualEdit = async (params: QuickVisualEditParams) => {
    if (
      !activeProject ||
      !activeClip ||
      !stageSourceVideoUrl ||
      isGenerating ||
      isReprompting ||
      isApplyingQuickEdit
    ) {
      return;
    }

    setErrorBanner('');
    setStatusBanner('');
    setIsApplyingQuickEdit(true);
    const isEditingPastRev = Boolean(viewedRevision && !viewedRevision.isActive);
    const baseRevNum = stageRevNum;
    setGenerationPhaseText(
      isEditingPastRev
        ? `Applying visual edits to Rev ${baseRevNum}...`
        : 'Applying visual edits to clip...'
    );

    try {
      const sourceFileKey = stageFileKey;
      const savedDriveUrl = sourceFileKey ? driveBackupLinks[sourceFileKey] : '';
      const sourceDriveFileId = extractGoogleDriveFileId(savedDriveUrl || stageSourceVideoUrl);

      if (sourceFileKey) {
        await ensureServerVideoFromVault({
          fileKey: sourceFileKey,
          firebaseUser: user,
          fallbackKeys: isEditingPastRev ? [] : [activeClip.clipId],
        });
      }

      const nextRev = highestRevisionNum + 1;
      const targetFileKey = `${activeProject.projectId}_${activeClip.clipId}_v${nextRev}`;

      const idToken = await user.getIdToken();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      };
      const driveToken = getCachedDriveAccessToken();
      if (driveToken) {
        headers['X-Google-Drive-Token'] = driveToken;
      }

      const res = await fetch('/api/editing/transform', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceFileKey: sourceFileKey || undefined,
          sourceDriveFileId: sourceDriveFileId || undefined,
          targetFileKey,
          trimStartSec: params.trimStartSec,
          trimEndSec: params.trimEndSec,
          playbackRate: params.playbackRate,
          volume: params.makeSeamlessLoop ? 0 : params.volume,
          brightness: params.brightness,
          contrast: params.contrast,
          saturation: params.saturation,
          zoomPct: params.zoomPct,
          offsetY: params.offsetY,
          cleanWhiteBg: params.cleanWhiteBg,
          makeSeamlessLoop: params.makeSeamlessLoop,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        videoUrl?: string;
        durationSec?: number;
      };
      if (!res.ok || !data.videoUrl) {
        throw new Error(data.error || `Visual edit failed (HTTP ${res.status}).`);
      }

      const nextDurationSec =
        Number(data.durationSec) || viewedRevision?.durationSec || activeClip.durationSec || 8;
      const preservedInteractionId = isEditingPastRev
        ? viewedRevision?.interactionId || ''
        : activeClip.interactionId || '';

      await cacheStreamUrlInVault([targetFileKey, activeClip.clipId], data.videoUrl);
      await completeProjectClipGeneration({
        projectId: activeProject.projectId,
        clipId: activeClip.clipId,
        videoUrl: data.videoUrl,
        interactionId: preservedInteractionId,
        durationSec: nextDurationSec,
        revisionCount: nextRev,
        complianceNote: activeClip.complianceNote || 'Approved by Temple Guidelines.',
      });

      recordClipRevisionMeta(activeProject.projectId, activeClip.clipId, {
        revision: nextRev,
        fileKey: targetFileKey,
        videoUrl: data.videoUrl,
        kind: 'visual_edit',
        note: isEditingPastRev ? `Visual edit of Rev ${baseRevNum}` : 'Visual edit',
        interactionId: preservedInteractionId || undefined,
        durationSec: nextDurationSec,
        createdAtMs: Date.now(),
      });
      setSelectedRevisionNum(null);
      setRevisionReloadTick((t) => t + 1);

      await tryAutoBackupToGoogleDrive({
        fileKey: targetFileKey,
        fileName: sanitizeDriveFileName(
          `${activeProject.title}_${sceneTitle || activeClip.title}`,
          `rev${nextRev}`
        ),
        description: `${activeProject.title} — ${sceneTitle || activeClip.title} (Edited Rev ${nextRev})`,
        folderPath: buildIntroSceneDriveFolderPath(
          activeProject.title,
          activeSceneNumber,
          sceneTitle || activeClip.title
        ),
      });

      setStatusBanner(
        isEditingPastRev
          ? `Applied visual edit to Rev ${baseRevNum} → saved as Rev ${nextRev}.`
          : `Applied visual edit (Rev ${nextRev}).`
      );
      await onRefresh();
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Visual edit failed.'));
    } finally {
      setIsApplyingQuickEdit(false);
      setGenerationPhaseText('');
    }
  };

  // Restore a past revision as the active version of the clip (for the full film timeline)
  const handleSetActiveRevision = async (rev: ClipRevisionEntry) => {
    if (
      !activeProject ||
      !activeClip ||
      isRestoringRevision ||
      isGenerating ||
      isReprompting ||
      isApplyingQuickEdit
    ) {
      return;
    }

    setErrorBanner('');
    setStatusBanner('');
    setIsRestoringRevision(true);
    try {
      if (rev.fileKey) {
        await ensureServerVideoFromVault({
          fileKey: rev.fileKey,
          firebaseUser: user,
          fallbackKeys: [],
        }).catch(() => {});
        await cacheStreamUrlInVault([rev.fileKey, activeClip.clipId], rev.videoUrl).catch(
          () => {}
        );
      }

      await completeProjectClipGeneration({
        projectId: activeProject.projectId,
        clipId: activeClip.clipId,
        videoUrl: rev.videoUrl,
        interactionId: rev.interactionId || '',
        durationSec: rev.durationSec || activeClip.durationSec || 8,
        revisionCount: Math.max(activeClip.revisionCount || 1, highestRevisionNum),
        complianceNote: activeClip.complianceNote || 'Approved by Temple Guidelines.',
      });

      setSelectedRevisionNum(null);
      setRevisionReloadTick((t) => t + 1);
      setStatusBanner(
        `Set Rev ${rev.revision} as the active version for "${sceneTitle || activeClip.title}".`
      );
      await onRefresh();
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Could not restore that revision.'));
    } finally {
      setIsRestoringRevision(false);
    }
  };

  // Save the currently viewed revision as a standalone new scene right after the current scene
  const handleSaveRevisionAsNewScene = async (rev?: ClipRevisionEntry | null) => {
    const targetRev = rev || viewedRevision;
    const sourceVideoUrl = targetRev?.videoUrl || activeClip?.videoUrl || '';
    if (
      !activeProject ||
      !activeClip ||
      !sourceVideoUrl ||
      isSavingRevisionAsScene ||
      isRestoringRevision ||
      isGenerating ||
      isReprompting ||
      isApplyingQuickEdit
    ) {
      return;
    }

    setErrorBanner('');
    setStatusBanner('');
    setIsSavingRevisionAsScene(true);
    try {
      const isPastRev = Boolean(targetRev && !targetRev.isActive);
      const sourceFileKey =
        targetRev?.fileKey || extractFileKeyFromStreamUrl(sourceVideoUrl);
      const revNum =
        targetRev?.revision ||
        parseRevisionFromFileKey(sourceFileKey) ||
        activeClip.revisionCount ||
        1;
      const revDurationSec = targetRev?.durationSec || activeClip.durationSec || 8;
      const revInteractionId = isPastRev
        ? targetRev?.interactionId || ''
        : targetRev?.interactionId || activeClip.interactionId || '';

      const baseTitle = (sceneTitle || activeClip.title || 'Scene').trim();
      const cleanBase = baseTitle.replace(/\s*\(Rev\s*\d+\)$/i, '').trim() || 'Scene';
      const newSceneTitle = `${cleanBase} (Rev ${revNum})`.slice(0, 120);

      const bindings = resolveCharacterPoseBindings(selectedPoseRefs, activeCharacters);
      const charNames = Array.from(new Set(bindings.map((b) => b.name)));

      if (sourceFileKey) {
        await ensureServerVideoFromVault({
          fileKey: sourceFileKey,
          firebaseUser: user,
          fallbackKeys: isPastRev ? [] : [activeClip.clipId],
        }).catch(() => {});
      }
      const cachedBlob = sourceFileKey
        ? await getVideoBlobFromVault(
            isPastRev ? [sourceFileKey] : [sourceFileKey, activeClip.clipId]
          ).catch(() => null)
        : null;

      const created = await createSceneFromRevision({
        user,
        actorName,
        project: activeProject,
        sourceClip: activeClip,
        title: newSceneTitle,
        scenePrompt: scenePrompt.trim() || activeClip.scenePrompt || '',
        characterPoseRefs: selectedPoseRefs,
        characterNames: charNames,
        duration,
        durationSec: revDurationSec,
        interactionId: revInteractionId,
      });

      let clonedOk = false;
      if (sourceFileKey) {
        try {
          const idToken = await user.getIdToken();
          const cloneRes = await fetch('/api/projects/clips/clone-file', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              sourceFileKey,
              targetFileKey: created.targetFileKey,
            }),
          });
          if (cloneRes.ok) {
            clonedOk = true;
            await cacheStreamUrlInVault(
              [created.targetFileKey, created.clipId],
              created.targetVideoUrl
            ).catch(() => {});
          }
        } catch {
          // Fall through to cachedBlob / fallback URL below
        }
      }

      if (!clonedOk && cachedBlob) {
        await saveVideoBlobToVault(
          [created.targetFileKey, created.clipId],
          cachedBlob
        ).catch(() => {});
        await ensureServerVideoFromVault({
          fileKey: created.targetFileKey,
          firebaseUser: user,
          fallbackKeys: [created.clipId],
        }).catch(() => {});
        clonedOk = true;
      }

      if (!clonedOk && sourceVideoUrl !== created.targetVideoUrl) {
        await completeProjectClipGeneration({
          projectId: activeProject.projectId,
          clipId: created.clipId,
          videoUrl: sourceVideoUrl,
          interactionId: revInteractionId,
          durationSec: revDurationSec,
          revisionCount: 1,
          complianceNote: activeClip.complianceNote || 'Approved by Temple Guidelines.',
        }).catch(() => {});
      }

      recordClipRevisionMeta(activeProject.projectId, created.clipId, {
        revision: 1,
        fileKey: clonedOk ? created.targetFileKey : sourceFileKey,
        videoUrl: clonedOk ? created.targetVideoUrl : sourceVideoUrl,
        kind: 'generated',
        note: `Saved from ${cleanBase} Rev ${revNum}`.slice(0, 80),
        interactionId: revInteractionId || undefined,
        durationSec: revDurationSec,
        createdAtMs: Date.now(),
      });

      if (clonedOk && created.targetFileKey) {
        await tryAutoBackupToGoogleDrive({
          fileKey: created.targetFileKey,
          fileName: sanitizeDriveFileName(`${activeProject.title}_${newSceneTitle}`, 'rev1'),
          description: `${activeProject.title} — ${newSceneTitle} (Saved from ${cleanBase} Rev ${revNum})`,
          folderPath: buildIntroSceneDriveFolderPath(
            activeProject.title,
            activeSceneNumber + 1,
            newSceneTitle
          ),
        });
      }

      await onRefresh();
      setSelectedClipId(created.clipId);
      setSelectedRevisionNum(null);
      setRevisionReloadTick((t) => t + 1);
      setStatusBanner(`Saved Rev ${revNum} as new scene "${newSceneTitle}".`);
    } catch (err: unknown) {
      setErrorBanner(
        formatStudioErrorMessage(err, 'Could not save revision as a new scene.')
      );
    } finally {
      setIsSavingRevisionAsScene(false);
    }
  };

  // Unified Flow AI Agent handler
  const handleSendAgentMessage = async (text: string) => {
    if (!activeProject || !activeClip || isAgentThinking) return;
    setErrorBanner('');

    const clipId = activeClip.clipId;
    const userMsg: FlowAgentMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: text,
    };

    const prior = agentMessagesByClip[clipId] || [];
    const nextHistory = [...prior, userMsg];
    setAgentMessagesByClip((prev) => ({ ...prev, [clipId]: nextHistory }));
    setIsAgentThinking(true);

    try {
      const bindings = resolveCharacterPoseBindings(selectedPoseRefs, activeCharacters);
      const sceneRefs = referenceImagesByClip[clipId] || [];
      const idToken = await user.getIdToken();
      const clipHasVideo = Boolean(
        (activeClip.status === 'completed' && activeClip.videoUrl) || viewedRevision
      );
      const isEditingPastRev = Boolean(viewedRevision && !viewedRevision.isActive);

      const res = await fetch('/api/projects/flow-agent', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
          project: {
            title: activeProject.title,
            description: activeProject.description,
            category: activeProject.category,
            visualPreset: activeProject.visualPreset,
            aspectRatio: activeProject.aspectRatio,
            targetDurationSec: activeProject.targetDurationSec,
          },
          scene: {
            title: sceneTitle || activeClip.title,
            currentPrompt: scenePrompt,
            duration,
            durationSec: viewedRevision?.durationSec || activeClip.durationSec || 8,
            hasVideo: clipHasVideo,
            existingSceneTitles: orderedClips.map((c) => c.title),
          },
          characters: bindings.map((b) => ({
            name: b.name,
            honorificRole: b.honorificRole,
            poseLabel: b.poseLabel,
            visualDescription: b.visualDescription,
            attireRules: b.attireRules,
            demeanorRules: b.demeanorRules,
          })),
          referenceImages: sceneRefs.map((img) => ({
            dataUrl: img.dataUrl,
            label: img.label,
          })),
          mandatoryStyleDirective: studio.mandatoryStyleDirective,
          restrictedTerms: studio.restrictedTerms,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not draft or update the exact generation text.');
      }
      if (data.audit) {
        setAuditResult(data.audit as GuardrailAuditResult);
      }

      const nextExactPrompt =
        typeof data.exactPrompt === 'string' && data.exactPrompt.trim()
          ? data.exactPrompt.trim()
          : typeof data.suggestedPrompt === 'string' && data.suggestedPrompt.trim()
            ? data.suggestedPrompt.trim()
            : undefined;
      const nextSuggestedTitle =
        typeof data.suggestedTitle === 'string' && data.suggestedTitle.trim()
          ? data.suggestedTitle.trim()
          : undefined;
      const rawEstimatedSec =
        typeof data.estimatedDurationSec === 'number' && Number.isFinite(data.estimatedDurationSec)
          ? Math.max(3, Math.min(30, Math.round(data.estimatedDurationSec)))
          : undefined;
      const nextDurationReason =
        typeof data.durationReason === 'string' && data.durationReason.trim()
          ? data.durationReason.trim()
          : undefined;
      const nextSuggestedDuration = (rawEstimatedSec
        ? formatExactDuration(rawEstimatedSec)
        : data.suggestedDuration) as ShortClipDuration | undefined;
      const changesMade = Array.isArray(data.changesMade)
        ? data.changesMade.filter((c: unknown): c is string => typeof c === 'string' && c.trim().length > 0)
        : [];
      const hadExistingPrompt = scenePrompt.trim().length > 0;

      const assistantMsg: FlowAgentMessage = {
        id: `a_${Date.now()}`,
        role: 'assistant',
        content: String(
          data.reply ||
            (nextExactPrompt
              ? hadExistingPrompt
                ? 'Updated the exact generation text on the right. Ask for more edits or click Generate Video when ready.'
                : 'Drafted the exact generation text on the right. Ask for any changes, or click Generate Video when ready.'
              : 'Here are the details.')
        ),
        suggestedTitle: nextSuggestedTitle,
        suggestedPrompt: nextExactPrompt,
        suggestedDuration: nextSuggestedDuration,
        estimatedDurationSec: rawEstimatedSec,
        durationReason: nextDurationReason,
        changesMade,
        action: nextExactPrompt ? 'apply_prompt' : 'none',
        actionNote: nextExactPrompt
          ? `${hadExistingPrompt ? 'Exact generation text updated' : 'Exact generation text drafted'}${
              rawEstimatedSec ? ` · Estimated ${rawEstimatedSec}s` : ''
            }`
          : undefined,
        sceneIdeas: Array.isArray(data.sceneIdeas) ? data.sceneIdeas : [],
      };

      setAgentMessagesByClip((prev) => ({
        ...prev,
        [clipId]: [...(prev[clipId] || nextHistory), assistantMsg],
      }));

      // Level 1 strictly updates and persists the Exact Generation Text blueprint — NEVER auto-generates video.
      if (nextExactPrompt) {
        const shouldAdoptTitle =
          Boolean(nextSuggestedTitle) &&
          (!sceneTitle.trim() || /^Scene\s+\d+$/i.test(sceneTitle.trim()) || /^Untitled/i.test(sceneTitle.trim()));
        const resolvedTitle = shouldAdoptTitle && nextSuggestedTitle ? nextSuggestedTitle : sceneTitle;
        const resolvedDur = nextSuggestedDuration || duration;

        if (shouldAdoptTitle && nextSuggestedTitle) setSceneTitle(nextSuggestedTitle);
        setScenePrompt(nextExactPrompt);
        if (nextSuggestedDuration) setDuration(nextSuggestedDuration);
        if (rawEstimatedSec) {
          setAiDurationEstimateByClip((prev) => ({
            ...prev,
            [clipId]: {
              seconds: rawEstimatedSec,
              reason: nextDurationReason,
              forPrompt: nextExactPrompt,
            },
          }));
        }
        markClipDirty(true);
        void persistCurrentClipDraft({
          title: resolvedTitle,
          prompt: nextExactPrompt,
          dur: resolvedDur,
        });
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : 'Request failed.';
      setErrorBanner(errMsg);
      setAgentMessagesByClip((prev) => ({
        ...prev,
        [clipId]: [
          ...(prev[clipId] || nextHistory),
          {
            id: `e_${Date.now()}`,
            role: 'assistant',
            content: errMsg,
            isError: true,
          },
        ],
      }));
    } finally {
      setIsAgentThinking(false);
    }
  };

  // =========================================================================
  // Downloads, Google Drive & Full Film Stitch / Publish
  // =========================================================================
  const handleDownloadActiveClipMp4 = async () => {
    if (!activeProject || !activeClip || !stageSourceVideoUrl) return;
    const isPastRev = Boolean(viewedRevision && !viewedRevision.isActive);
    const fileKey = stageFileKey;
    const safeName = sanitizeDriveFileName(
      `${activeProject.title}_${sceneTitle || activeClip.title}`,
      `rev${stageRevNum}`
    );
    const ok = await triggerPersistentVideoDownload({
      videoUrl: stageSourceVideoUrl,
      cacheKeys: isPastRev ? [fileKey].filter(Boolean) : [fileKey, activeClip.clipId].filter(Boolean),
      fileName: safeName,
    });
    if (!ok) {
      setErrorBanner('Clip file is not available locally. Please regenerate the clip.');
    }
  };

  const handleSaveActiveClipToDrive = async () => {
    if (!activeProject || !activeClip || !stageSourceVideoUrl) return;
    setErrorBanner('');
    const isPastRev = Boolean(viewedRevision && !viewedRevision.isActive);
    const fileKey = stageFileKey;
    if (!fileKey) return;
    setIsSavingClipToDrive(true);
    try {
      if (!isDriveBackupAvailable()) {
        await fetchServerDriveStatus(user).catch(() => null);
      }
      let driveToken: string | null = getCachedDriveAccessToken();
      if (!isDriveBackupAvailable()) {
        if (!isDriveOwner) {
          setErrorBanner(
            `Google Drive backup to ${DRIVE_TARGET_ACCOUNT_EMAIL} is not connected yet.`
          );
          return;
        }
        const connected = await connectGoogleDriveAccount(DRIVE_TARGET_ACCOUNT_EMAIL);
        driveToken = connected.accessToken;
      }

      await ensureServerVideoFromVault({
        fileKey,
        firebaseUser: user,
        fallbackKeys: isPastRev ? [] : [activeClip.clipId],
      });

      const uploaded = await uploadServerVideoToGoogleDrive({
        firebaseUser: user,
        driveAccessToken: driveToken || undefined,
        fileKey,
        fileName: sanitizeDriveFileName(
          `${activeProject.title}_${sceneTitle || activeClip.title}`,
          `rev${stageRevNum}`
        ),
        description: `${activeProject.title} — ${sceneTitle || activeClip.title} (Rev ${stageRevNum})`,
        folderPath: buildIntroSceneDriveFolderPath(
          activeProject.title,
          activeSceneNumber,
          sceneTitle || activeClip.title
        ),
      });

      const cached = await getVideoBlobFromVault(
        isPastRev ? [fileKey] : [fileKey, activeClip.clipId]
      );
      if (cached && uploaded.fileId) {
        await saveVideoBlobToVault(
          isPastRev
            ? [fileKey, `drive:${uploaded.fileId}`]
            : [fileKey, activeClip.clipId, `drive:${uploaded.fileId}`],
          cached
        );
      }
      recordDriveBackupReceipt(fileKey, uploaded.webViewLink);
      setStatusBanner(`Saved "${sceneTitle || activeClip.title}" (Rev ${stageRevNum}) to Google Drive.`);
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Google Drive upload failed.');
    } finally {
      setIsSavingClipToDrive(false);
    }
  };

  const handleRenderFullFilm = async () => {
    if (!activeProject) return;
    if (selectedFinalCutClips.length === 0) {
      setErrorBanner('Select at least one ready scene in the side panel to export the final video.');
      return;
    }
    setErrorBanner('');
    setStatusBanner('');
    setIsRenderingFilm(true);
    try {
      const nextRenderVer = (activeProject.renderVersion || 0) + 1;
      const clipsToRender = selectedFinalCutClips;
      const resolvedEntries = clipsToRender.map((clip, idx) => {
        const revs = projectRevisionsByClipId[clip.clipId] || [];
        const pickedRevNum = activeSelectedRevisionByClipId[clip.clipId];
        const chosenRev =
          (typeof pickedRevNum === 'number'
            ? revs.find((r) => r.revision === pickedRevNum)
            : null) ||
          revs.find((r) => r.isActive) ||
          revs[0] ||
          null;
        const rawKey = chosenRev?.fileKey || extractFileKeyFromStreamUrl(clip.videoUrl);
        const revNum =
          chosenRev?.revision ||
          parseRevisionFromFileKey(rawKey) ||
          clip.revisionCount ||
          1;
        const fileKey = rawKey || `${activeProject.projectId}_${clip.clipId}_v${revNum}`;
        const driveLink = (fileKey ? driveBackupLinks[fileKey] : '') || clip.videoUrl;
        const driveFileId = extractGoogleDriveFileId(driveLink) || undefined;
        const isPastRev = Boolean(chosenRev && !chosenRev.isActive);
        const clipDurationSec =
          isPastRev && typeof chosenRev?.durationSec === 'number' && chosenRev.durationSec > 0
            ? chosenRev.durationSec
            : clip.durationSec || 8;
        const sceneNumber =
          (orderedClips.findIndex((c) => c.clipId === clip.clipId) + 1) ||
          clip.seqNumber ||
          idx + 1;
        return { clip, fileKey, driveFileId, revNum, sceneNumber, isPastRev, clipDurationSec };
      });

      const clipsPayload = resolvedEntries.map(
        ({ clip, fileKey, driveFileId, revNum, sceneNumber, isPastRev, clipDurationSec }) => ({
          fileKey,
          driveFileId,
          sceneNumber,
          sceneTitle: clip.title,
          revision: revNum,
          trimStartSec: isPastRev ? 0 : clip.trimStartSec || 0,
          trimEndSec: isPastRev ? clipDurationSec : clip.trimEndSec || clipDurationSec,
          playbackRate: clip.playbackRate || 1,
          volume: typeof clip.volume === 'number' ? clip.volume : 100,
          transition: clip.transition || 'cut',
          captionText: clip.captionText || '',
        })
      );

      for (const entry of resolvedEntries) {
        if (entry.fileKey) {
          const fallbackKeys = [
            entry.driveFileId ? `drive:${entry.driveFileId}` : '',
            !entry.isPastRev ? entry.clip.clipId : '',
          ].filter(Boolean);
          await ensureServerVideoFromVault({
            fileKey: entry.fileKey,
            firebaseUser: user,
            fallbackKeys,
          }).catch(() => false);
        }
      }

      const idToken = await user.getIdToken();
      const renderHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      };
      const driveToken = getCachedDriveAccessToken();
      if (driveToken) {
        renderHeaders['X-Google-Drive-Token'] = driveToken;
      }

      const renderRes = await fetch('/api/projects/render', {
        method: 'POST',
        headers: renderHeaders,
        body: JSON.stringify({
          projectId: activeProject.projectId,
          projectTitle: activeProject.title,
          renderVersion: nextRenderVer,
          aspectRatio: activeProject.aspectRatio,
          resolution: activeProject.resolution,
          visualPreset: activeProject.visualPreset,
          plainWhiteBg: activeProject.visualPreset === 'holobox_pure_white',
          clips: clipsPayload,
        }),
      });

      const rawRenderText = await renderRes.text();
      let renderData: { videoUrl?: string; durationSec?: number; error?: string } = {};
      try {
        renderData = rawRenderText ? JSON.parse(rawRenderText) : {};
      } catch {
        // Non-JSON proxy/timeout response
      }
      if (!renderRes.ok || !renderData.videoUrl) {
        const cleanFallback = rawRenderText
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 180);
        throw new Error(
          renderData.error ||
            (cleanFallback
              ? `Full film rendering failed (${renderRes.status}): ${cleanFallback}`
              : `Full film rendering failed (HTTP ${renderRes.status}).`)
        );
      }

      const renderedFileKey = extractFileKeyFromStreamUrl(String(renderData.videoUrl));
      await cacheStreamUrlInVault([renderedFileKey], String(renderData.videoUrl));

      await saveProjectRenderResult({
        projectId: activeProject.projectId,
        renderVersion: nextRenderVer,
        renderedVideoUrl: renderData.videoUrl,
        renderedDurationSec: Number(renderData.durationSec) || selectedFinalCutDurationSec,
      });

      const renderedSignatures = resolvedEntries.map((e) => `${e.clip.clipId}:${e.revNum}`);
      setLastRenderedOrderByProject((prev) => {
        const next = { ...prev, [activeProject.projectId]: renderedSignatures };
        try {
          window.localStorage.setItem(RENDERED_ORDER_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore storage quota
        }
        return next;
      });
      setResolvedProjectFilmUrls((prev) => ({
        ...prev,
        [activeProject.projectId]: `${String(renderData.videoUrl)}?v=${nextRenderVer}`,
      }));

      const filmDriveLink = await tryAutoBackupToGoogleDrive({
        fileKey: renderedFileKey,
        fileName: sanitizeDriveFileName(activeProject.title, `full_v${nextRenderVer}`),
        description: `${activeProject.title}: Assembled Film (${clipsToRender.length} scenes)`,
        folderPath: buildIntroProjectDriveFolderPath(activeProject.title),
      });

      setStatusBanner(
        `Exported full video (${clipsToRender.length} ${
          clipsToRender.length === 1 ? 'scene' : 'scenes'
        } · ${formatDurationClock(
          Number(renderData.durationSec) || selectedFinalCutDurationSec
        )}).${filmDriveLink ? ` Saved to Google Drive.` : ''}`
      );
      await onRefresh();
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to render full film.');
    } finally {
      setIsRenderingFilm(false);
    }
  };

  const handleDownloadRenderedFilmMp4 = async () => {
    if (!activeProject || !activeProject.renderedVideoUrl || isDownloadingFilm) return;
    setErrorBanner('');
    setIsDownloadingFilm(true);
    try {
      const renderedKey = extractFileKeyFromStreamUrl(activeProject.renderedVideoUrl);
      const ok = await triggerPersistentVideoDownload({
        videoUrl:
          resolvedProjectFilmUrls[activeProject.projectId] || activeProject.renderedVideoUrl,
        cacheKeys: [renderedKey, activeProject.projectId].filter(Boolean),
        fileName: sanitizeDriveFileName(
          activeProject.title || activeProject.projectId,
          `v${activeProject.renderVersion || 1}`
        ),
      });
      if (!ok) {
        setErrorBanner('Exported video file is not available locally. Please re-export the video.');
      }
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to download MP4.');
    } finally {
      setIsDownloadingFilm(false);
    }
  };

  const handleSaveRenderedFilmToDrive = async () => {
    if (!activeProject || !activeProject.renderedVideoUrl) return;
    setErrorBanner('');
    const rawSourceKey = extractFileKeyFromStreamUrl(activeProject.renderedVideoUrl);
    const sourceFileKey =
      rawSourceKey || `${activeProject.projectId}_final_v${activeProject.renderVersion || 1}`;
    setIsSavingFilmToDrive(true);
    try {
      if (!isDriveBackupAvailable()) {
        await fetchServerDriveStatus(user).catch(() => null);
      }
      let driveToken: string | null = getCachedDriveAccessToken();
      if (!isDriveBackupAvailable()) {
        if (!isDriveOwner) {
          setErrorBanner(
            `Google Drive backup to ${DRIVE_TARGET_ACCOUNT_EMAIL} is not connected yet.`
          );
          return;
        }
        const connected = await connectGoogleDriveAccount(DRIVE_TARGET_ACCOUNT_EMAIL);
        driveToken = connected.accessToken;
      }

      await ensureServerVideoFromVault({ fileKey: sourceFileKey, firebaseUser: user });

      const uploaded = await uploadServerVideoToGoogleDrive({
        firebaseUser: user,
        driveAccessToken: driveToken || undefined,
        fileKey: sourceFileKey,
        fileName: sanitizeDriveFileName(
          activeProject.title,
          `full_v${activeProject.renderVersion || 1}`
        ),
        description: `${activeProject.title}: Assembled Film (${playableClips.length} scenes)`,
        folderPath: buildIntroProjectDriveFolderPath(activeProject.title),
      });

      const cachedFilmBlob = await getVideoBlobFromVault([sourceFileKey]);
      if (cachedFilmBlob && uploaded.fileId) {
        await saveVideoBlobToVault([sourceFileKey, `drive:${uploaded.fileId}`], cachedFilmBlob);
      }
      recordDriveBackupReceipt(sourceFileKey, uploaded.webViewLink);
      setStatusBanner(`Saved "${activeProject.title}" to Google Drive.`);
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : 'Google Drive upload failed.');
    } finally {
      setIsSavingFilmToDrive(false);
    }
  };

  const handlePublishToArchive = async () => {
    if (!activeProject || !activeProject.renderedVideoUrl) return;
    setErrorBanner('');
    setIsPublishingFilm(true);
    try {
      const renderVer = activeProject.renderVersion || 1;
      const rawSourceKey = extractFileKeyFromStreamUrl(activeProject.renderedVideoUrl);
      const sourceFileKey = rawSourceKey || `${activeProject.projectId}_final_v${renderVer}`;
      const existingDriveLink =
        (rawSourceKey ? driveBackupLinks[rawSourceKey] : '') || activeProject.renderedVideoUrl;
      const existingDriveFileId = extractGoogleDriveFileId(existingDriveLink) || undefined;
      const nextVideoSeq = await getNextLiveVideoSeq(studio.latestVideoSeq);
      const targetVideoId = `vid_${nextVideoSeq}`;

      await ensureServerVideoFromVault({
        fileKey: sourceFileKey,
        firebaseUser: user,
        fallbackKeys: existingDriveFileId ? [`drive:${existingDriveFileId}`] : [],
      }).catch(() => false);

      const idToken = await user.getIdToken();
      const publishHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      };
      const driveToken = getCachedDriveAccessToken();
      if (driveToken) {
        publishHeaders['X-Google-Drive-Token'] = driveToken;
      }

      const copyRes = await fetch('/api/projects/publish-file', {
        method: 'POST',
        headers: publishHeaders,
        body: JSON.stringify({
          sourceFileKey,
          targetVideoId,
          driveFileId: existingDriveFileId,
          projectTitle: activeProject.title,
          renderVersion: renderVer,
        }),
      });
      const rawCopyText = await copyRes.text();
      let copyData: { videoUrl?: string; error?: string } = {};
      try {
        copyData = rawCopyText ? JSON.parse(rawCopyText) : {};
      } catch {
        // Non-JSON response
      }

      let archiveVideoUrl = '';
      if (copyRes.ok && copyData.videoUrl) {
        archiveVideoUrl = String(copyData.videoUrl);
        const cachedPublishedBlob = await cacheStreamUrlInVault(
          [targetVideoId, sourceFileKey],
          archiveVideoUrl
        );

        if (!isDriveBackupAvailable()) {
          await fetchServerDriveStatus(user).catch(() => null);
        }
        if (isDriveBackupAvailable()) {
          try {
            const uploadedDrive = await uploadServerVideoToGoogleDrive({
              firebaseUser: user,
              driveAccessToken: getCachedDriveAccessToken() || undefined,
              fileKey: targetVideoId,
              fileName: sanitizeDriveFileName(activeProject.title, targetVideoId),
              description: `${activeProject.title}: Published Heritage Hall Film (${playableClips.length} scenes)`,
              folderPath: buildIntroProjectDriveFolderPath(activeProject.title),
            });
            if (cachedPublishedBlob && uploadedDrive.fileId) {
              await saveVideoBlobToVault(
                [targetVideoId, `drive:${uploadedDrive.fileId}`],
                cachedPublishedBlob
              );
            }
            archiveVideoUrl = uploadedDrive.webViewLink;
          } catch {
            // Proceed with local stream URL if Drive backup fails
          }
        }
      } else if (existingDriveFileId) {
        // Rendered film is already permanently hosted on Google Drive — publish its permanent Drive link directly
        archiveVideoUrl = `https://drive.google.com/file/d/${existingDriveFileId}/view`;
      } else {
        throw new Error(copyData.error || 'Unable to prepare archive video file.');
      }

      const publishedClips =
        selectedFinalCutClips.length > 0 ? selectedFinalCutClips : playableClips;
      const published = await publishRenderedProjectToArchive({
        user,
        actorName,
        project: activeProject,
        clips: publishedClips,
        videoSeq: nextVideoSeq,
        videoUrl: archiveVideoUrl,
        durationLabel: formatDurationClock(
          activeProject.renderedDurationSec || selectedFinalCutDurationSec || readyDurationSec
        ),
      });

      await onRefresh();
      onPublishedToArchive(published.videoId);
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Unable to publish film to Saved Videos.'));
    } finally {
      setIsPublishingFilm(false);
    }
  };

  // =========================================================================
  // Navigation Helpers (auto-save dirty edits cleanly on transitions)
  // =========================================================================
  const navigateToStep = async (nextStep: IntroStep) => {
    if (pendingSaveCountRef.current > 0) {
      await saveQueueRef.current;
    } else if (clipDirtyRef.current && activeClip) {
      await persistCurrentClipDraft();
    }
    setErrorBanner('');
    setStep(nextStep);
  };

  const renderedFilmFileKey = activeProject?.renderedVideoUrl
    ? extractFileKeyFromStreamUrl(activeProject.renderedVideoUrl)
    : '';

  return (
    <div className="space-y-4">
      {/* Compact Single-Row Top Navigation & Tab Bar */}
      {step !== 'projects' && (
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-white/10">
          <nav
            aria-label="Introduction video navigation"
            className="flex items-center flex-wrap gap-1.5 text-xs sm:text-sm min-w-0"
          >
            <button
              type="button"
              onClick={() => void navigateToStep('projects')}
              className="text-stone-400 hover:text-amber-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Introduction Videos
            </button>

            {activeProject && (
              <>
                <ChevronRight className="w-3.5 h-3.5 text-stone-600 shrink-0" />
                {projects.length > 1 && (step === 'overview' || step === 'scenes') ? (
                  <select
                    aria-label="Select introduction video project"
                    value={activeProject.projectId}
                    onChange={(e) => {
                      setErrorBanner('');
                      setStatusBanner('');
                      setSelectedProjectId(e.target.value);
                      setSelectedClipId(null);
                    }}
                    className="max-w-[240px] truncate bg-white/[0.04] hover:bg-white/[0.08] border border-white/12 rounded-lg px-2.5 py-1 text-xs sm:text-sm font-semibold text-stone-100 cursor-pointer focus:outline-none focus:border-amber-400/50"
                  >
                    {projects.map((p) => (
                      <option
                        key={p.project.projectId}
                        value={p.project.projectId}
                        className="bg-[#140709] text-stone-100"
                      >
                        {p.project.title}
                      </option>
                    ))}
                  </select>
                ) : (
                  <button
                    type="button"
                    onClick={() => void navigateToStep('overview')}
                    className={`max-w-[220px] truncate transition-colors cursor-pointer ${
                      step === 'overview'
                        ? 'text-stone-100 font-semibold'
                        : 'text-stone-400 hover:text-amber-200'
                    }`}
                  >
                    {activeProject.title}
                  </button>
                )}
              </>
            )}

            {activeClip && (step === 'characters' || step === 'prompt') && (
              <>
                <ChevronRight className="w-3.5 h-3.5 text-stone-600 shrink-0" />
                <button
                  type="button"
                  onClick={() => void navigateToStep('scenes')}
                  className="text-stone-400 hover:text-amber-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Edit Scenes
                </button>
                <ChevronRight className="w-3.5 h-3.5 text-stone-600 shrink-0" />
                <span className="text-stone-100 font-semibold max-w-[200px] truncate">
                  {sceneTitle || activeClip.title}
                </span>
              </>
            )}
          </nav>

          {/* Primary Tab Switch: Full Video <-> Edit Scenes */}
          {activeProject && (step === 'overview' || step === 'scenes') && (
            <div className="flex items-center gap-1 liquid-segmented shrink-0">
              <button
                type="button"
                onClick={() => void navigateToStep('overview')}
                className={`px-3.5 py-1.5 text-xs font-medium rounded-full inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                  step === 'overview'
                    ? 'liquid-segment-active font-semibold'
                    : 'text-stone-300 hover:text-amber-200'
                }`}
              >
                <Film className="w-3.5 h-3.5" />
                <span>Full Video</span>
              </button>
              <button
                type="button"
                onClick={() => void navigateToStep('scenes')}
                className={`px-3.5 py-1.5 text-xs font-medium rounded-full inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                  step === 'scenes'
                    ? 'liquid-segment-active font-semibold'
                    : 'text-stone-300 hover:text-amber-200'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                <span>Edit Scenes ({orderedClips.length})</span>
              </button>
            </div>
          )}

          {/* Scene Step Toggle: Characters <-> Studio */}
          {activeClip && (step === 'characters' || step === 'prompt') && (
            <div className="flex items-center gap-1 liquid-segmented shrink-0">
              <button
                type="button"
                onClick={() => void navigateToStep('characters')}
                className={`px-3.5 py-1.5 text-xs font-medium rounded-full inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                  step === 'characters'
                    ? 'liquid-segment-active font-semibold'
                    : 'text-stone-300 hover:text-amber-200'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span>Characters ({selectedPoseRefs.length})</span>
              </button>
              <button
                type="button"
                onClick={() => void navigateToStep('prompt')}
                className={`px-3.5 py-1.5 text-xs font-medium rounded-full inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                  step === 'prompt'
                    ? 'liquid-segment-active font-semibold'
                    : 'text-stone-300 hover:text-amber-200'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Studio</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Dismissible Status / Error Banners */}
      {errorBanner && (
        <div className="px-4 py-3 liquid-banner-err text-xs flex items-start justify-between gap-3">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <span>{errorBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorBanner('')}
            className="text-stone-300 hover:text-white shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {statusBanner && (
        <div className="px-4 py-3 liquid-banner-ok text-xs flex items-start justify-between gap-3">
          <div className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span>{statusBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusBanner('')}
            className="text-stone-300 hover:text-white shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* STEP 1: INTRODUCTION VIDEOS GALLERY */}
      {step === 'projects' && (
        <ProjectsStep
          projects={projects}
          characters={activeCharacters}
          resolvedProjectFilmUrls={resolvedProjectFilmUrls}
          isAdmin={isAdmin}
          currentUserUid={user.uid}
          isCreating={isCreatingProject}
          isSavingSettings={isSavingSettings}
          onOpenProject={(projectId) => {
            setErrorBanner('');
            setStatusBanner('');
            setSelectedProjectId(projectId);
            setSelectedClipId(null);
            setStep('overview');
          }}
          onCreateProject={handleCreateProject}
          onUpdateProjectSettings={handleUpdateProjectSettings}
          onDeleteProject={handleDeleteProject}
        />
      )}

      {/* STEP 2A: FULL EXPORTED VIDEO + SIDE SCENE ORDER & REVISION PANEL */}
      {step === 'overview' && activeProject && (
        <ProjectOverviewView
          project={activeProject}
          clips={orderedClips}
          characters={activeCharacters}
          isAdmin={isAdmin}
          isSavingProjectCharacters={isSavingSettings}
          excludedClipIds={activeExcludedClipIds}
          lastRenderedClipIds={lastRenderedOrderByProject[activeProject.projectId] || null}
          resolvedVideoUrls={resolvedVideoUrls}
          resolvedRenderedFilmUrl={
            resolvedProjectFilmUrls[activeProject.projectId] || activeProject.renderedVideoUrl || ''
          }
          revisionsByClipId={projectRevisionsByClipId}
          selectedRevisionByClipId={activeSelectedRevisionByClipId}
          renderedFilmDriveLink={
            renderedFilmFileKey ? driveBackupLinks[renderedFilmFileKey] || null : null
          }
          isRenderingFilm={isRenderingFilm}
          isDownloadingFilm={isDownloadingFilm}
          isSavingFilmToDrive={isSavingFilmToDrive}
          isPublishingFilm={isPublishingFilm}
          isReordering={isReorderingClips}
          driveConnected={driveConnected}
          canConnectDrive={isDriveOwner}
          onUpdateProjectCharacters={handleUpdateProjectCharacters}
          onToggleIncludeClip={handleToggleIncludeClip}
          onSelectClipRevision={handleSelectClipRevision}
          onSelectAllReadyClips={handleSelectAllReadyClips}
          onClearSelectedClips={handleClearSelectedClips}
          onReorderClips={handleReorderClips}
          onOpenEditScenes={() => void navigateToStep('scenes')}
          onOpenScenePrompt={(clipId) => {
            setErrorBanner('');
            setSelectedClipId(clipId);
            setStep('prompt');
          }}
          onRenderFullFilm={handleRenderFullFilm}
          onDownloadRenderedFilmMp4={handleDownloadRenderedFilmMp4}
          onSaveRenderedFilmToDrive={handleSaveRenderedFilmToDrive}
          onPublishToArchive={handlePublishToArchive}
        />
      )}

      {/* STEP 2B: EDIT SCENES INSIDE PROJECT */}
      {step === 'scenes' && activeProject && (
        <ScenesStep
          project={activeProject}
          clips={orderedClips}
          characters={activeCharacters}
          isAdmin={isAdmin}
          currentUserUid={user.uid}
          resolvedVideoUrls={resolvedVideoUrls}
          cancellingClipId={cancellingClipId}
          isAddingScene={isAddingScene}
          isRenderingFilm={isRenderingFilm}
          isDownloadingFilm={isDownloadingFilm}
          isSavingFilmToDrive={isSavingFilmToDrive}
          isPublishingFilm={isPublishingFilm}
          renderedFilmDriveLink={
            renderedFilmFileKey ? driveBackupLinks[renderedFilmFileKey] || null : null
          }
          driveConnected={driveConnected}
          canConnectDrive={isDriveOwner}
          onAddScene={handleAddScene}
          onOpenSceneCharacters={(clipId) => {
            setErrorBanner('');
            setSelectedClipId(clipId);
            setStep('characters');
          }}
          onOpenScenePrompt={(clipId) => {
            setErrorBanner('');
            setSelectedClipId(clipId);
            setStep('prompt');
          }}
          onMoveScene={handleMoveScene}
          onDuplicateScene={handleDuplicateScene}
          onDeleteScene={handleDeleteScene}
          onCancelStuckClip={handleCancelStuckClip}
          onRenderFullFilm={handleRenderFullFilm}
          onDownloadRenderedFilmMp4={handleDownloadRenderedFilmMp4}
          onSaveRenderedFilmToDrive={handleSaveRenderedFilmToDrive}
          onPublishToArchive={handlePublishToArchive}
          onOpenFullVideo={() => void navigateToStep('overview')}
        />
      )}

      {/* STEP 3: SCENE CHARACTERS (ONLY SELECTED CHARACTERS + CATALOG PICKER) */}
      {step === 'characters' && activeProject && activeClip && (
        <SceneCharactersStep
          sceneTitle={sceneTitle}
          selectedPoseRefs={selectedPoseRefs}
          activeCharacters={activeCharacters}
          projectCharacterIds={activeProject.characterIds}
          onChangeSceneTitle={(val) => {
            setSceneTitle(val);
            markClipDirty(true);
          }}
          onChangeSelectedPoseRefs={(nextRefs) => {
            setSelectedPoseRefs(nextRefs);
            markClipDirty(true);
            void persistCurrentClipDraft({ poseRefs: nextRefs });
          }}
          onContinueToPrompt={() => void navigateToStep('prompt')}
          onOpenCharacterCatalog={() => onNavigateTab('characters')}
        />
      )}

      {/* STEP 4: UNIFIED GOOGLE FLOW AGENTIC PROMPT & EDITING STUDIO */}
      {step === 'prompt' && activeProject && activeClip && (
        <FlowPromptWorkspace
          project={activeProject}
          clips={orderedClips}
          activeClip={activeClip}
          activeCharacters={activeCharacters}
          sceneTitle={sceneTitle}
          scenePrompt={scenePrompt}
          selectedPoseRefs={selectedPoseRefs}
          duration={duration}
          modelTier={modelTier}
          holoboxShadowMode={holoboxShadowMode}
          trimStartSec={trimStartSec}
          trimEndSec={trimEndSec}
          playbackRate={playbackRate}
          volume={volume}
          transition={transition}
          captionText={captionText}
          referenceImages={referenceImagesByClip[activeClip.clipId] || []}
          resolvedVideoUrl={stageResolvedVideoUrl}
          clipDriveLink={stageFileKey ? driveBackupLinks[stageFileKey] || null : null}
          revisions={clipRevisions}
          selectedRevision={viewedRevision}
          isRestoringRevision={isRestoringRevision}
          isSavingRevisionAsScene={isSavingRevisionAsScene}
          driveConnected={driveConnected}
          canConnectDrive={isDriveOwner}
          canCancelClip={isAdmin || activeClip.createdByUid === user.uid}
          isGenerating={isGenerating}
          isReprompting={isReprompting}
          isApplyingQuickEdit={isApplyingQuickEdit}
          generationPhaseText={generationPhaseText}
          generationElapsedSec={generationElapsedSec}
          isSavingEdits={isSavingEdits}
          isSavingClipToDrive={isSavingClipToDrive}
          isCancellingClip={cancellingClipId === activeClip.clipId}
          agentMessages={agentMessagesByClip[activeClip.clipId] || []}
          aiDurationEstimate={aiDurationEstimateByClip[activeClip.clipId] || null}
          isAgentThinking={isAgentThinking}
          onChangeSceneTitle={(val) => {
            setSceneTitle(val);
            markClipDirty(true);
          }}
          onChangeScenePrompt={(val) => {
            setScenePrompt(val);
            markClipDirty(true);
          }}
          onChangeDuration={(val) => {
            setDuration(val);
            markClipDirty(true);
          }}
          onChangeModelTier={setModelTier}
          onChangeHoloBoxShadowMode={setHoloBoxShadowMode}
          onChangeTrimStart={(val) => {
            setTrimStartSec(val);
            markClipDirty(true);
          }}
          onChangeTrimEnd={(val) => {
            setTrimEndSec(val);
            markClipDirty(true);
          }}
          onChangePlaybackRate={(val) => {
            setPlaybackRate(val);
            markClipDirty(true);
          }}
          onChangeVolume={(val) => {
            setVolume(val);
            markClipDirty(true);
          }}
          onChangeTransition={(val) => {
            setTransition(val);
            markClipDirty(true);
          }}
          onChangeCaptionText={(val) => {
            setCaptionText(val);
            markClipDirty(true);
          }}
          onAddReferenceImages={(imgs) => {
            setReferenceImagesByClip((prev) => ({
              ...prev,
              [activeClip.clipId]: [...(prev[activeClip.clipId] || []), ...imgs].slice(0, 4),
            }));
          }}
          onRemoveReferenceImage={(imgId) => {
            setReferenceImagesByClip((prev) => ({
              ...prev,
              [activeClip.clipId]: (prev[activeClip.clipId] || []).filter((i) => i.id !== imgId),
            }));
          }}
          onRemovePoseRef={(refKey) => {
            const nextRefs = selectedPoseRefs.filter((r) => r !== refKey);
            setSelectedPoseRefs(nextRefs);
            markClipDirty(true);
            void persistCurrentClipDraft({ poseRefs: nextRefs });
          }}
          onSelectClip={(nextClipId) => {
            void (async () => {
              if (pendingSaveCountRef.current > 0) {
                await saveQueueRef.current;
              } else if (clipDirtyRef.current) {
                await persistCurrentClipDraft();
              }
              setSelectedClipId(nextClipId);
            })();
          }}
          onSelectRevision={(revNum) => setSelectedRevisionNum(revNum)}
          onSetActiveRevision={handleSetActiveRevision}
          onSaveRevisionAsNewScene={handleSaveRevisionAsNewScene}
          onManageCharacters={() => void navigateToStep('characters')}
          onGenerateVideo={handleGenerateVideo}
          onApplyQuickVisualEdit={handleApplyQuickVisualEdit}
          onCancelClip={() => handleCancelStuckClip(activeClip)}
          onSaveClipEdits={async () => {
            setIsSavingEdits(true);
            try {
              await persistCurrentClipDraft();
              await onRefresh();
              setStatusBanner('Saved timeline settings.');
            } finally {
              setIsSavingEdits(false);
            }
          }}
          onDownloadClipMp4={handleDownloadActiveClipMp4}
          onSaveClipToDrive={handleSaveActiveClipToDrive}
          onSendToAgent={handleSendAgentMessage}
          onClearAgentHistory={() => {
            setAgentMessagesByClip((prev) => ({ ...prev, [activeClip.clipId]: [] }));
          }}
          onAddSceneFromIdea={handleAddSceneFromIdea}
          onOpenInEditing={
            onOpenInEditing
              ? () =>
                  onOpenInEditing({
                    sourceMode: 'project',
                    projectId: activeProject.projectId,
                    clipId: activeClip.clipId,
                    revisionNum: viewedRevision?.revision ?? null,
                  })
              : undefined
          }
        />
      )}
    </div>
  );
};
