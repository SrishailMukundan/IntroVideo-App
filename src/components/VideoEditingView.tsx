import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CopyPlus,
  Crop,
  Download,
  Film,
  FlipHorizontal2,
  FlipVertical2,
  History,
  Loader2,
  Pause,
  Play,
  Redo2,
  RefreshCw,
  Repeat,
  RotateCcw,
  RotateCw,
  Save,
  Scissors,
  SkipBack,
  SkipForward,
  Sliders,
  Sparkles,
  Trash2,
  Type,
  Undo2,
  Volume2,
  VolumeX,
  Wand2,
  X,
} from 'lucide-react';
import {
  CanonicalCharacter,
  defaultVideoModelForResolution,
  getVideoCreditCost,
  getVideoModelOption,
  HeritageVideo,
  MAX_PROJECT_CLIPS,
  ProjectClip,
  ProjectWithClips,
  resolveCharacterPoseBindings,
  ShortClipDuration,
  StudioWorkspace,
  VIDEO_MODEL_OPTIONS,
  VideoModelTier,
  VideoProject,
} from '../types';
import {
  completeProjectClipGeneration,
  createSceneFromRevision,
  formatStudioErrorMessage,
  updateHeritageVideoUrl,
} from '../services/studioService';
import {
  cacheStreamUrlInVault,
  ensureServerVideoFromVault,
  getVideoBlobFromVault,
  triggerPersistentVideoDownload,
} from '../services/videoVaultService';
import {
  buildIntroProjectDriveFolderPath,
  buildIntroSceneDriveFolderPath,
  buildListeningDriveFolderPath,
  DRIVE_STUDIO_FOLDER_NAME,
  extractGoogleDriveFileId,
  sanitizeDriveFileName,
  uploadServerVideoToGoogleDrive,
} from '../services/driveService';
import { getCachedDriveAccessToken } from '../firebase';
import { isAvatarLoopVideo } from './AvatarLoopStudio';
import {
  ClipRevisionEntry,
  loadClipRevisionMeta,
  parseRevisionFromFileKey,
  recordClipRevisionMeta,
} from './intro-studio/types';

export interface EditingInitialSelection {
  sourceMode?: 'project' | 'archive';
  projectId?: string;
  clipId?: string;
  revisionNum?: number | null;
  archiveVideoId?: string;
}

interface VideoEditingViewProps {
  user: User;
  actorName: string;
  isAdmin: boolean;
  assignedProjectId?: string;
  studio: StudioWorkspace;
  characters: CanonicalCharacter[];
  projects: ProjectWithClips[];
  videos: HeritageVideo[];
  initialSelection?: EditingInitialSelection | null;
  onRefresh: () => Promise<void>;
}

interface TimelineSegment {
  id: string;
  startSec: number;
  endSec: number;
  deleted: boolean;
}

interface CropRect {
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
}

interface EditState {
  segments: TimelineSegment[];
  flipH: boolean;
  flipV: boolean;
  rotateDeg: 0 | 90 | 180 | 270;
  crop: CropRect;
  cropAspect: 'full' | 'free' | '16:9' | '9:16' | '1:1' | '4:5' | '4:3';
  zoomPct: number;
  offsetX: number;
  offsetY: number;
  playbackRate: number;
  reverse: boolean;
  volume: number;
  muted: boolean;
  fadeInSec: number;
  fadeOutSec: number;
  brightness: number;
  contrast: number;
  saturation: number;
  gamma: number;
  hueDeg: number;
  sharpen: number;
  vignette: number;
  cleanWhiteBg: boolean;
  makeSeamlessLoop: boolean;
  textOverlay: string;
  textPosition: 'top' | 'center' | 'bottom';
}

type InspectorTab = 'transform' | 'timeline' | 'color' | 'ai';

interface ColorPreset {
  id: string;
  label: string;
  values: Partial<
    Pick<EditState, 'brightness' | 'contrast' | 'saturation' | 'gamma' | 'hueDeg' | 'vignette'>
  >;
}

const COLOR_PRESETS: ColorPreset[] = [
  {
    id: 'natural',
    label: 'Natural',
    values: { brightness: 0, contrast: 1, saturation: 1, gamma: 1, hueDeg: 0, vignette: 0 },
  },
  {
    id: 'golden_temple',
    label: 'Golden Temple',
    values: { brightness: 0.04, contrast: 1.08, saturation: 1.22, gamma: 1.04, hueDeg: -6, vignette: 0.18 },
  },
  {
    id: 'warm_cinema',
    label: 'Warm Cinema',
    values: { brightness: -0.02, contrast: 1.18, saturation: 1.12, gamma: 0.96, hueDeg: -10, vignette: 0.35 },
  },
  {
    id: 'crisp_daylight',
    label: 'Crisp Daylight',
    values: { brightness: 0.05, contrast: 1.12, saturation: 1.08, gamma: 1.05, hueDeg: 4, vignette: 0 },
  },
  {
    id: 'vintage_scroll',
    label: 'Heritage Scroll',
    values: { brightness: 0.02, contrast: 1.05, saturation: 0.72, gamma: 1.08, hueDeg: -14, vignette: 0.4 },
  },
  {
    id: 'noir_bw',
    label: 'Classic B&W',
    values: { brightness: 0, contrast: 1.25, saturation: 0, gamma: 1, hueDeg: 0, vignette: 0.25 },
  },
];

const AI_EDIT_PRESETS = [
  'Warm golden morning sunlight with soft temple lamp glow',
  'Keep character eyes naturally open and attentive',
  'Fix hand anatomy and keep held objects steady and crisp',
  'Smooth out camera movement with gentle cinematic stability',
  'Remove visual flicker and clean up background artifacts',
  'Clean pure #FFFFFF white backdrop while keeping grounded shadow',
];

const SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];

const FULL_CROP: CropRect = { xPct: 0, yPct: 0, wPct: 100, hPct: 100 };

function createDefaultEditState(durationSec: number, isPureWhite = false): EditState {
  const safeDur = Math.max(0.5, Number(durationSec) || 8);
  return {
    segments: [{ id: 'seg_0', startSec: 0, endSec: Number(safeDur.toFixed(2)), deleted: false }],
    flipH: false,
    flipV: false,
    rotateDeg: 0,
    crop: { ...FULL_CROP },
    cropAspect: 'full',
    zoomPct: 100,
    offsetX: 0,
    offsetY: 0,
    playbackRate: 1,
    reverse: false,
    volume: 100,
    muted: false,
    fadeInSec: 0,
    fadeOutSec: 0,
    brightness: 0,
    contrast: 1,
    saturation: 1,
    gamma: 1,
    hueDeg: 0,
    sharpen: 0,
    vignette: 0,
    cleanWhiteBg: isPureWhite,
    makeSeamlessLoop: false,
    textOverlay: '',
    textPosition: 'bottom',
  };
}

function formatTimecode(sec: number): string {
  const clamped = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  const wholeSecs = Math.floor(rem);
  const hundredths = Math.floor((rem - wholeSecs) * 100);
  return `${String(mins).padStart(2, '0')}:${String(wholeSecs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

function extractFileKeyFromStreamUrl(url?: string | null): string {
  const match = String(url || '').match(/\/api\/videos\/stream\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : '';
}

function nearestShortDuration(sec: number): ShortClipDuration {
  const clamped = Math.max(3, Math.min(30, Math.round(Number.isFinite(sec) ? sec : 8)));
  return `${clamped}s` as ShortClipDuration;
}

function isCropModified(crop: CropRect): boolean {
  return crop.xPct > 0.3 || crop.yPct > 0.3 || crop.wPct < 99.4 || crop.hPct < 99.4;
}

function hasAnyTransformChanges(state: EditState, sourceDuration: number): boolean {
  const activeSegs = state.segments.filter((s) => !s.deleted);
  const isTrimmedOrSplit =
    state.segments.length > 1 ||
    activeSegs.length !== 1 ||
    activeSegs[0].startSec > 0.05 ||
    Math.abs(activeSegs[0].endSec - sourceDuration) > 0.12;

  return (
    isTrimmedOrSplit ||
    state.flipH ||
    state.flipV ||
    state.rotateDeg !== 0 ||
    isCropModified(state.crop) ||
    state.zoomPct !== 100 ||
    state.offsetX !== 0 ||
    state.offsetY !== 0 ||
    state.playbackRate !== 1 ||
    state.reverse ||
    state.volume !== 100 ||
    state.muted ||
    state.fadeInSec > 0 ||
    state.fadeOutSec > 0 ||
    state.brightness !== 0 ||
    state.contrast !== 1 ||
    state.saturation !== 1 ||
    state.gamma !== 1 ||
    state.hueDeg !== 0 ||
    state.sharpen > 0 ||
    state.vignette > 0 ||
    state.cleanWhiteBg ||
    state.makeSeamlessLoop ||
    state.textOverlay.trim().length > 0
  );
}

function computeCropRectForAspect(
  aspect: EditState['cropAspect'],
  videoNaturalW: number,
  videoNaturalH: number
): CropRect {
  if (aspect === 'full' || aspect === 'free') {
    return { xPct: 0, yPct: 0, wPct: 100, hPct: 100 };
  }
  const targetRatioMap: Record<string, number> = {
    '16:9': 16 / 9,
    '9:16': 9 / 16,
    '1:1': 1,
    '4:5': 4 / 5,
    '4:3': 4 / 3,
  };
  const targetRatio = targetRatioMap[aspect] || 16 / 9;
  const sourceRatio = videoNaturalW > 0 && videoNaturalH > 0 ? videoNaturalW / videoNaturalH : 16 / 9;

  if (sourceRatio > targetRatio) {
    // Wider than target -> crop width
    const wPct = Math.max(15, Math.min(100, (targetRatio / sourceRatio) * 100));
    const xPct = (100 - wPct) / 2;
    return {
      xPct: Number(xPct.toFixed(1)),
      yPct: 0,
      wPct: Number(wPct.toFixed(1)),
      hPct: 100,
    };
  }
  // Taller than target -> crop height
  const hPct = Math.max(15, Math.min(100, (sourceRatio / targetRatio) * 100));
  const yPct = (100 - hPct) / 2;
  return {
    xPct: 0,
    yPct: Number(yPct.toFixed(1)),
    wPct: 100,
    hPct: Number(hPct.toFixed(1)),
  };
}

export const VideoEditingView: React.FC<VideoEditingViewProps> = ({
  user,
  actorName,
  isAdmin,
  assignedProjectId = '',
  studio,
  characters,
  projects,
  videos,
  initialSelection = null,
  onRefresh,
}) => {
  // Ordered projects (newest first); contributors can ONLY edit their assigned project
  const orderedProjects = useMemo(() => {
    const scoped = isAdmin
      ? projects
      : assignedProjectId
        ? projects.filter((p) => p.project.projectId === assignedProjectId)
        : [];
    return [...scoped].sort((a, b) => {
      const aT = (a.project.updatedAt?.toMillis?.() ?? 0) || a.project.seqNumber;
      const bT = (b.project.updatedAt?.toMillis?.() ?? 0) || b.project.seqNumber;
      return bT - aT;
    });
  }, [projects, isAdmin, assignedProjectId]);

  const playableArchiveVideos = useMemo(
    () => (isAdmin ? videos.filter((v) => v.status === 'completed' && Boolean(v.videoUrl)) : []),
    [videos, isAdmin]
  );

  // Source selection state
  const [sourceMode, setSourceMode] = useState<'project' | 'archive'>(
    isAdmin ? initialSelection?.sourceMode || 'project' : 'project'
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => {
    if (!isAdmin) return assignedProjectId || '';
    if (initialSelection?.projectId) return initialSelection.projectId;
    const withVideo = orderedProjects.find((p) =>
      p.clips.some((c) => c.status === 'completed' && Boolean(c.videoUrl))
    );
    return withVideo?.project.projectId || orderedProjects[0]?.project.projectId || '';
  });
  const [selectedClipId, setSelectedClipId] = useState<string>(initialSelection?.clipId || '');
  const [selectedRevisionNum, setSelectedRevisionNum] = useState<number | null>(
    initialSelection?.revisionNum ?? null
  );
  const [selectedArchiveVideoId, setSelectedArchiveVideoId] = useState<string>(
    initialSelection?.archiveVideoId || playableArchiveVideos[0]?.videoId || ''
  );

  // Apply external deep-link selection when navigated from Prompt Studio
  useEffect(() => {
    if (!initialSelection) return;
    if (isAdmin && initialSelection.sourceMode) setSourceMode(initialSelection.sourceMode);
    if (initialSelection.projectId && (isAdmin || initialSelection.projectId === assignedProjectId)) {
      setSelectedProjectId(initialSelection.projectId);
    }
    if (initialSelection.clipId) setSelectedClipId(initialSelection.clipId);
    if (initialSelection.revisionNum !== undefined) {
      setSelectedRevisionNum(initialSelection.revisionNum);
    }
    if (isAdmin && initialSelection.archiveVideoId) {
      setSelectedArchiveVideoId(initialSelection.archiveVideoId);
    }
  }, [initialSelection, isAdmin, assignedProjectId]);

  useEffect(() => {
    if (!isAdmin) {
      if (sourceMode !== 'project') setSourceMode('project');
      if (selectedProjectId !== assignedProjectId) {
        setSelectedProjectId(assignedProjectId || '');
      }
    }
  }, [isAdmin, assignedProjectId, sourceMode, selectedProjectId]);

  const activeProjectEntry = useMemo(
    () => orderedProjects.find((p) => p.project.projectId === selectedProjectId) || orderedProjects[0] || null,
    [orderedProjects, selectedProjectId]
  );
  const activeProject: VideoProject | null = activeProjectEntry?.project || null;

  const orderedClips = useMemo(() => {
    if (!activeProjectEntry) return [];
    const byId = new Map(activeProjectEntry.clips.map((c) => [c.clipId, c]));
    const list: ProjectClip[] = [];
    for (const id of activeProjectEntry.project.clipIds) {
      const c = byId.get(id);
      if (c) list.push(c);
    }
    for (const c of activeProjectEntry.clips) {
      if (!list.some((x) => x.clipId === c.clipId)) list.push(c);
    }
    return list;
  }, [activeProjectEntry]);

  // Keep selectedClipId valid when project changes
  useEffect(() => {
    if (sourceMode !== 'project') return;
    if (orderedClips.length === 0) {
      setSelectedClipId('');
      return;
    }
    if (!orderedClips.some((c) => c.clipId === selectedClipId)) {
      const firstReady = orderedClips.find((c) => c.status === 'completed' && Boolean(c.videoUrl));
      setSelectedClipId(firstReady?.clipId || orderedClips[0].clipId);
      setSelectedRevisionNum(null);
    }
  }, [sourceMode, orderedClips, selectedClipId]);

  const activeClip = useMemo(
    () => orderedClips.find((c) => c.clipId === selectedClipId) || null,
    [orderedClips, selectedClipId]
  );

  const activeArchiveVideo = useMemo(
    () =>
      playableArchiveVideos.find((v) => v.videoId === selectedArchiveVideoId) ||
      playableArchiveVideos[0] ||
      null,
    [playableArchiveVideos, selectedArchiveVideoId]
  );

  // Revisions discovery for selected project clip
  const [clipRevisions, setClipRevisions] = useState<ClipRevisionEntry[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [revisionTick, setRevisionTick] = useState(0);
  const blobUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    return () => {
      blobUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
      blobUrlsRef.current = [];
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (sourceMode !== 'project' || !activeProject || !activeClip) {
      setClipRevisions([]);
      return;
    }

    const projectId = activeProject.projectId;
    const clipId = activeClip.clipId;
    const activeUrl = activeClip.videoUrl || '';
    const activeFileKey = extractFileKeyFromStreamUrl(activeUrl);
    const activeRev =
      parseRevisionFromFileKey(activeFileKey) ?? Math.max(1, activeClip.revisionCount || 1);

    const discover = async () => {
      setLoadingRevisions(true);
      const byRev = new Map<number, ClipRevisionEntry>();
      const localMetaList = loadClipRevisionMeta(projectId, clipId);
      const metaByRev = new Map(localMetaList.map((m) => [m.revision, m]));

      if (activeUrl) {
        const meta = metaByRev.get(activeRev);
        byRev.set(activeRev, {
          revision: activeRev,
          fileKey: activeFileKey || `${projectId}_${clipId}_v${activeRev}`,
          videoUrl: activeUrl,
          resolvedUrl: activeUrl,
          kind: meta?.kind || 'generated',
          note: meta?.note,
          interactionId: meta?.interactionId || activeClip.interactionId || undefined,
          durationSec: meta?.durationSec || activeClip.durationSec || 8,
          createdAtMs: meta?.createdAtMs,
          isActive: true,
        });
      }

      try {
        const idToken = await user.getIdToken();
        const res = await fetch(
          `/api/projects/${encodeURIComponent(projectId)}/clips/${encodeURIComponent(clipId)}/revisions`,
          { headers: { Authorization: `Bearer ${idToken}` } }
        );
        if (res.ok && !cancelled) {
          const data = (await res.json()) as {
            revisions?: Array<{
              revision: number;
              fileKey: string;
              videoUrl: string;
              createdAtMs?: number;
            }>;
          };
          for (const item of data.revisions || []) {
            const meta = metaByRev.get(item.revision);
            const isAct =
              item.revision === activeRev ||
              (Boolean(activeFileKey) && item.fileKey === activeFileKey);
            const prev = byRev.get(item.revision);
            byRev.set(item.revision, {
              revision: item.revision,
              fileKey: item.fileKey,
              videoUrl: item.videoUrl,
              resolvedUrl: prev?.resolvedUrl || item.videoUrl,
              kind: meta?.kind || prev?.kind,
              note: meta?.note || prev?.note,
              interactionId: meta?.interactionId || prev?.interactionId,
              durationSec: meta?.durationSec || prev?.durationSec,
              createdAtMs: item.createdAtMs || meta?.createdAtMs || prev?.createdAtMs,
              isActive: isAct,
            });
          }
        }
      } catch {
        // Non-fatal
      }

      const maxCandidate = Math.max(
        activeRev,
        activeClip.revisionCount || 1,
        ...localMetaList.map((m) => m.revision),
        ...Array.from(byRev.keys())
      );
      for (let rev = maxCandidate; rev >= 1; rev -= 1) {
        if (cancelled) return;
        const fk = `${projectId}_${clipId}_v${rev}`;
        const existing = byRev.get(rev);
        try {
          const blob = await getVideoBlobFromVault(fk);
          if (blob && !cancelled) {
            const objUrl = URL.createObjectURL(blob);
            blobUrlsRef.current.push(objUrl);
            const meta = metaByRev.get(rev);
            const isAct = rev === activeRev || (Boolean(activeFileKey) && fk === activeFileKey);
            byRev.set(rev, {
              revision: rev,
              fileKey: fk,
              videoUrl: existing?.videoUrl || `/api/videos/stream/${fk}`,
              resolvedUrl: objUrl,
              kind: meta?.kind || existing?.kind,
              note: meta?.note || existing?.note,
              interactionId: meta?.interactionId || existing?.interactionId,
              durationSec: meta?.durationSec || existing?.durationSec,
              createdAtMs: existing?.createdAtMs || meta?.createdAtMs,
              isActive: isAct,
            });
          }
        } catch {
          // Ignore vault miss
        }
      }

      if (!cancelled) {
        const sorted = Array.from(byRev.values()).sort((a, b) => b.revision - a.revision);
        setClipRevisions(sorted);
        setLoadingRevisions(false);
      }
    };

    void discover();
    return () => {
      cancelled = true;
    };
  }, [
    sourceMode,
    activeProject?.projectId,
    activeClip?.clipId,
    activeClip?.videoUrl,
    activeClip?.revisionCount,
    activeClip?.interactionId,
    activeClip?.durationSec,
    user,
    revisionTick,
  ]);

  const activeRevisionEntry = useMemo(() => {
    if (sourceMode !== 'project' || clipRevisions.length === 0) return null;
    if (selectedRevisionNum !== null) {
      const match = clipRevisions.find((r) => r.revision === selectedRevisionNum);
      if (match) return match;
    }
    return clipRevisions.find((r) => r.isActive) || clipRevisions[0] || null;
  }, [sourceMode, clipRevisions, selectedRevisionNum]);

  const highestRevisionNum = useMemo(() => {
    const revNums = clipRevisions.map((r) => r.revision);
    return Math.max(activeClip?.revisionCount || 0, ...revNums, 0);
  }, [clipRevisions, activeClip?.revisionCount]);

  // Resolve playable source URL (including IndexedDB fallback for archive videos)
  const [archiveResolvedUrl, setArchiveResolvedUrl] = useState('');
  useEffect(() => {
    let cancelled = false;
    if (sourceMode !== 'archive' || !activeArchiveVideo) {
      setArchiveResolvedUrl('');
      return;
    }
    const rawUrl = activeArchiveVideo.videoUrl || '';
    setArchiveResolvedUrl(rawUrl);
    const fk = extractFileKeyFromStreamUrl(rawUrl) || activeArchiveVideo.videoId;
    void (async () => {
      try {
        const blob = await getVideoBlobFromVault(fk);
        if (blob && !cancelled) {
          const obj = URL.createObjectURL(blob);
          blobUrlsRef.current.push(obj);
          setArchiveResolvedUrl(obj);
        }
      } catch {
        // Use direct stream URL
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sourceMode, activeArchiveVideo?.videoId, activeArchiveVideo?.videoUrl]);

  const sourceVideoUrl = useMemo(() => {
    if (sourceMode === 'project') {
      return activeRevisionEntry?.resolvedUrl || activeClip?.videoUrl || '';
    }
    return archiveResolvedUrl || activeArchiveVideo?.videoUrl || '';
  }, [sourceMode, activeRevisionEntry, activeClip?.videoUrl, archiveResolvedUrl, activeArchiveVideo?.videoUrl]);

  const sourceFileKey = useMemo(() => {
    if (sourceMode === 'project') {
      return activeRevisionEntry?.fileKey || extractFileKeyFromStreamUrl(activeClip?.videoUrl);
    }
    return extractFileKeyFromStreamUrl(activeArchiveVideo?.videoUrl);
  }, [sourceMode, activeRevisionEntry, activeClip?.videoUrl, activeArchiveVideo?.videoUrl]);

  const sourceDriveFileId = useMemo(() => {
    const raw = sourceMode === 'project' ? activeClip?.videoUrl || '' : activeArchiveVideo?.videoUrl || '';
    return extractGoogleDriveFileId(raw);
  }, [sourceMode, activeClip?.videoUrl, activeArchiveVideo?.videoUrl]);

  const sourceAspectRatio: '16:9' | '9:16' = useMemo(() => {
    if (sourceMode === 'project') return activeProject?.aspectRatio === '9:16' ? '9:16' : '16:9';
    return activeArchiveVideo?.aspectRatio === '9:16' ? '9:16' : '16:9';
  }, [sourceMode, activeProject?.aspectRatio, activeArchiveVideo?.aspectRatio]);

  const sourceTitle = useMemo(() => {
    if (sourceMode === 'project') return activeClip?.title || 'Untitled Scene';
    return activeArchiveVideo?.title || 'Untitled Video';
  }, [sourceMode, activeClip?.title, activeArchiveVideo?.title]);

  const sourceKeySignature =
    sourceMode === 'project'
      ? `proj:${activeProject?.projectId || ''}:${activeClip?.clipId || ''}:${activeRevisionEntry?.revision ?? 0}`
      : `arch:${activeArchiveVideo?.videoId || ''}`;

  // Rendered/AI preview state (before saving back to original)
  const [renderedPreview, setRenderedPreview] = useState<{
    fileKey: string;
    videoUrl: string;
    durationSec: number;
    kind: 'visual_edit' | 'ai_edit';
    note: string;
    interactionId?: string;
  } | null>(null);
  const [abViewMode, setAbViewMode] = useState<'edited' | 'original'>('edited');

  // NLE Edit State + Undo/Redo History
  const [sourceDuration, setSourceDuration] = useState<number>(8);
  const [videoNaturalDims, setVideoNaturalDims] = useState<{ w: number; h: number }>({
    w: 1920,
    h: 1080,
  });
  const [editState, setEditState] = useState<EditState>(() => createDefaultEditState(8, false));
  const [undoStack, setUndoStack] = useState<EditState[]>([]);
  const [redoStack, setRedoStack] = useState<EditState[]>([]);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string>('seg_0');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('transform');
  const [showCropOverlay, setShowCropOverlay] = useState(false);

  // Playback / transport state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const videoStageFrameRef = useRef<HTMLDivElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [loopPlayback, setLoopPlayback] = useState(true);

  // AI Edit Controls
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiModelTier, setAiModelTier] = useState<VideoModelTier>('standard_hd');
  const [aiTargetDuration, setAiTargetDuration] = useState<'auto' | ShortClipDuration>('auto');
  const [applyLocalEditsBeforeAi, setApplyLocalEditsBeforeAi] = useState(false);

  // Operation & status state
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingLabel, setProcessingLabel] = useState('');
  const [processingElapsedSec, setProcessingElapsedSec] = useState(0);
  const [statusBanner, setStatusBanner] = useState('');
  const [errorBanner, setErrorBanner] = useState('');

  // Sync default AI model tier to project resolution
  useEffect(() => {
    if (sourceMode === 'project' && activeProject) {
      setAiModelTier(defaultVideoModelForResolution(activeProject.resolution));
    }
  }, [sourceMode, activeProject?.projectId, activeProject?.resolution]);

  // Elapsed timer during long renders / AI edits
  useEffect(() => {
    if (!isProcessing) {
      setProcessingElapsedSec(0);
      return;
    }
    const start = Date.now();
    const timer = window.setInterval(() => {
      setProcessingElapsedSec(Math.floor((Date.now() - start) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isProcessing]);

  // Reset editor workspace cleanly when switching source project/scene/revision
  useEffect(() => {
    const archiveDur = activeArchiveVideo
      ? Number.parseInt(String(activeArchiveVideo.duration || '8'), 10) || 8
      : 8;
    const initialDur =
      sourceMode === 'project'
        ? activeRevisionEntry?.durationSec || activeClip?.durationSec || 8
        : archiveDur;
    const isHoloBox =
      sourceMode === 'project'
        ? activeProject?.visualPreset === 'holobox_pure_white'
        : activeArchiveVideo?.visualPreset === 'holobox_pure_white';
    const fresh = createDefaultEditState(initialDur, isHoloBox);
    setSourceDuration(Math.max(0.5, initialDur));
    setEditState(fresh);
    setUndoStack([]);
    setRedoStack([]);
    setSelectedSegmentId('seg_0');
    setRenderedPreview(null);
    setAbViewMode('edited');
    setCurrentTime(0);
    setIsPlaying(false);
    setShowCropOverlay(false);
    setErrorBanner('');
    setStatusBanner('');
  }, [sourceKeySignature]);

  // Commit state change with undo history
  const updateEdit = useCallback((updater: (prev: EditState) => EditState) => {
    setEditState((prev) => {
      const next = updater(prev);
      setUndoStack((hist) => [...hist.slice(-29), prev]);
      setRedoStack([]);
      return next;
    });
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack((hist) => {
      if (hist.length === 0) return hist;
      const previous = hist[hist.length - 1];
      setEditState((curr) => {
        setRedoStack((r) => [...r.slice(-29), curr]);
        return previous;
      });
      return hist.slice(0, -1);
    });
  }, []);

  const handleRedo = useCallback(() => {
    setRedoStack((hist) => {
      if (hist.length === 0) return hist;
      const restored = hist[hist.length - 1];
      setEditState((curr) => {
        setUndoStack((u) => [...u.slice(-29), curr]);
        return restored;
      });
      return hist.slice(0, -1);
    });
  }, []);

  const handleResetAllEdits = useCallback(() => {
    const isHoloBox =
      sourceMode === 'project'
        ? activeProject?.visualPreset === 'holobox_pure_white'
        : activeArchiveVideo?.visualPreset === 'holobox_pure_white';
    updateEdit(() => createDefaultEditState(sourceDuration, isHoloBox));
    setSelectedSegmentId('seg_0');
    setShowCropOverlay(false);
    setRenderedPreview(null);
    setStatusBanner('Reset all edits to original clip.');
  }, [sourceMode, activeProject?.visualPreset, activeArchiveVideo?.visualPreset, sourceDuration, updateEdit]);

  // Kept segments & effective output duration
  const keptSegments = useMemo(
    () => editState.segments.filter((s) => !s.deleted),
    [editState.segments]
  );

  const totalKeptSpanSec = useMemo(
    () => keptSegments.reduce((sum, s) => sum + Math.max(0.15, s.endSec - s.startSec), 0),
    [keptSegments]
  );

  const effectiveOutputDurationSec = useMemo(
    () => Math.max(0.2, totalKeptSpanSec / Math.max(0.25, editState.playbackRate)),
    [totalKeptSpanSec, editState.playbackRate]
  );

  const isEdited = useMemo(
    () => hasAnyTransformChanges(editState, sourceDuration),
    [editState, sourceDuration]
  );

  // Determine what video URL the monitor is currently displaying
  const isShowingRenderedResult = Boolean(renderedPreview && abViewMode === 'edited');
  const activeMonitorVideoUrl = isShowingRenderedResult
    ? renderedPreview!.videoUrl
    : sourceVideoUrl;

  // Apply live playback rate & volume to <video> when previewing live CSS edits
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (isShowingRenderedResult) {
      v.playbackRate = 1;
      v.muted = false;
      v.volume = 1;
      return;
    }
    v.playbackRate = Math.max(0.25, Math.min(2, editState.playbackRate));
    v.muted = editState.muted || editState.volume === 0 || editState.makeSeamlessLoop;
    v.volume = Math.max(0, Math.min(1, editState.volume / 100));
  }, [
    isShowingRenderedResult,
    editState.playbackRate,
    editState.muted,
    editState.volume,
    editState.makeSeamlessLoop,
  ]);

  // Synchronize video loadedmetadata -> real duration & natural dimensions
  const handleLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    if (!isShowingRenderedResult) {
      const realDur = Number(v.duration);
      if (Number.isFinite(realDur) && realDur > 0.3) {
        const roundedDur = Number(realDur.toFixed(2));
        setSourceDuration(roundedDur);
        setEditState((prev) => {
          if (
            prev.segments.length === 1 &&
            prev.segments[0].startSec === 0 &&
            Math.abs(prev.segments[0].endSec - roundedDur) > 0.05 &&
            undoStack.length === 0
          ) {
            return {
              ...prev,
              segments: [{ ...prev.segments[0], endSec: roundedDur }],
            };
          }
          // Clamp any segment end > realDur
          return {
            ...prev,
            segments: prev.segments.map((s) => ({
              ...s,
              startSec: Math.min(s.startSec, Math.max(0, roundedDur - 0.15)),
              endSec: Math.min(s.endSec, roundedDur),
            })),
          };
        });
      }
      if (v.videoWidth > 0 && v.videoHeight > 0) {
        setVideoNaturalDims({ w: v.videoWidth, h: v.videoHeight });
      }
    }
  };

  // Playback loop that automatically skips deleted segments in real time!
  const handleTimeUpdate = () => {
    const v = videoRef.current;
    if (!v) return;
    const t = v.currentTime;
    setCurrentTime(t);

    if (isShowingRenderedResult || keptSegments.length === 0) return;

    // Check if current time is inside a kept segment
    const inKept = keptSegments.find((s) => t >= s.startSec - 0.04 && t <= s.endSec - 0.03);
    if (!inKept) {
      // Find next kept segment after t
      const nextSeg = keptSegments.find((s) => s.startSec > t + 0.02);
      if (nextSeg) {
        v.currentTime = nextSeg.startSec;
        setCurrentTime(nextSeg.startSec);
      } else if (t >= keptSegments[keptSegments.length - 1].endSec - 0.03) {
        if (loopPlayback && !v.paused) {
          v.currentTime = keptSegments[0].startSec;
          setCurrentTime(keptSegments[0].startSec);
        } else {
          v.pause();
          setIsPlaying(false);
        }
      }
    }
  };

  const seekToTime = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(sourceDuration, sec));
      setCurrentTime(clamped);
      if (videoRef.current) {
        videoRef.current.currentTime = clamped;
      }
    },
    [sourceDuration]
  );

  const togglePlayPause = useCallback(() => {
    const v = videoRef.current;
    if (!v || !activeMonitorVideoUrl) return;
    if (v.paused) {
      if (!isShowingRenderedResult && keptSegments.length > 0) {
        const lastEnd = keptSegments[keptSegments.length - 1].endSec;
        if (v.currentTime < keptSegments[0].startSec || v.currentTime >= lastEnd - 0.05) {
          v.currentTime = keptSegments[0].startSec;
        }
      }
      void v.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false));
    } else {
      v.pause();
      setIsPlaying(false);
    }
  }, [activeMonitorVideoUrl, isShowingRenderedResult, keptSegments]);

  const stepFrame = useCallback(
    (deltaSec: number) => {
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
        setIsPlaying(false);
      }
      seekToTime(currentTime + deltaSec);
    },
    [currentTime, seekToTime]
  );

  // Split segment at playhead (Razor tool)
  const handleSplitAtPlayhead = useCallback(() => {
    const t = Number(currentTime.toFixed(2));
    const targetIdx = editState.segments.findIndex(
      (s) => !s.deleted && t > s.startSec + 0.2 && t < s.endSec - 0.2
    );
    if (targetIdx < 0) {
      setErrorBanner('Move the playhead at least 0.2s inside an active clip segment to split.');
      return;
    }
    setErrorBanner('');
    const seg = editState.segments[targetIdx];
    const rightId = `seg_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
    const leftSeg: TimelineSegment = { ...seg, endSec: t };
    const rightSeg: TimelineSegment = {
      id: rightId,
      startSec: t,
      endSec: seg.endSec,
      deleted: false,
    };
    updateEdit((prev) => {
      const next = [...prev.segments];
      next.splice(targetIdx, 1, leftSeg, rightSeg);
      return { ...prev, segments: next };
    });
    setSelectedSegmentId(rightId);
    setStatusBanner(`Split clip at ${formatTimecode(t)} into two segments.`);
  }, [currentTime, editState.segments, updateEdit]);

  // Set Trim In / Out to playhead
  const handleSetInToPlayhead = useCallback(() => {
    const t = Number(currentTime.toFixed(2));
    updateEdit((prev) => {
      const next = [...prev.segments];
      const idx = next.findIndex((s) => s.id === selectedSegmentId);
      const targetIdx = idx >= 0 ? idx : 0;
      const target = next[targetIdx];
      if (!target) return prev;
      const safeIn = Math.max(0, Math.min(t, target.endSec - 0.25));
      next[targetIdx] = { ...target, startSec: Number(safeIn.toFixed(2)) };
      return { ...prev, segments: next };
    });
  }, [currentTime, selectedSegmentId, updateEdit]);

  const handleSetOutToPlayhead = useCallback(() => {
    const t = Number(currentTime.toFixed(2));
    updateEdit((prev) => {
      const next = [...prev.segments];
      const idx = next.findIndex((s) => s.id === selectedSegmentId);
      const targetIdx = idx >= 0 ? idx : next.length - 1;
      const target = next[targetIdx];
      if (!target) return prev;
      const safeOut = Math.min(sourceDuration, Math.max(t, target.startSec + 0.25));
      next[targetIdx] = { ...target, endSec: Number(safeOut.toFixed(2)) };
      return { ...prev, segments: next };
    });
  }, [currentTime, selectedSegmentId, sourceDuration, updateEdit]);

  // Keyboard shortcuts (ignore when typing in inputs/textareas)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
      } else if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handleSplitAtPlayhead();
      } else if (e.key.toLowerCase() === 'i') {
        e.preventDefault();
        handleSetInToPlayhead();
      } else if (e.key.toLowerCase() === 'o') {
        e.preventDefault();
        handleSetOutToPlayhead();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        stepFrame(-0.1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        stepFrame(0.1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleUndo,
    handleRedo,
    togglePlayPause,
    handleSplitAtPlayhead,
    handleSetInToPlayhead,
    handleSetOutToPlayhead,
    stepFrame,
  ]);

  // Timeline scrub pointer handler
  const handleTimelineScrub = (e: React.PointerEvent<HTMLDivElement>) => {
    const bar = timelineRef.current;
    if (!bar || sourceDuration <= 0) return;
    const rect = bar.getBoundingClientRect();
    const updateFromClientX = (clientX: number) => {
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      seekToTime(ratio * sourceDuration);
    };
    updateFromClientX(e.clientX);
    const onMove = (ev: PointerEvent) => updateFromClientX(ev.clientX);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Drag left/right trim handle on a segment
  const startSegmentEdgeDrag = (
    segId: string,
    edge: 'start' | 'end',
    e: React.PointerEvent<HTMLDivElement>
  ) => {
    e.stopPropagation();
    const bar = timelineRef.current;
    if (!bar || sourceDuration <= 0) return;
    const rect = bar.getBoundingClientRect();
    const snapshot = editState;
    let latestState = snapshot;

    const onMove = (ev: PointerEvent) => {
      const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
      const sec = Number((ratio * sourceDuration).toFixed(2));
      setEditState((prev) => {
        const nextSegs = prev.segments.map((s) => {
          if (s.id !== segId) return s;
          if (edge === 'start') {
            return { ...s, startSec: Math.max(0, Math.min(sec, s.endSec - 0.2)) };
          }
          return { ...s, endSec: Math.min(sourceDuration, Math.max(sec, s.startSec + 0.2)) };
        });
        latestState = { ...prev, segments: nextSegs };
        return latestState;
      });
      seekToTime(sec);
    };
    const onUp = () => {
      setUndoStack((hist) => [...hist.slice(-29), snapshot]);
      setRedoStack([]);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Interactive Crop Box drag / resize directly over the Program Monitor
  const startCropDrag = (
    mode: 'move' | 'nw' | 'ne' | 'sw' | 'se',
    e: React.PointerEvent<HTMLDivElement>
  ) => {
    e.stopPropagation();
    const container = videoStageFrameRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const startCrop = { ...editState.crop };
    const snapshot = editState;

    const onMove = (ev: PointerEvent) => {
      const dxPct = ((ev.clientX - startX) / Math.max(1, rect.width)) * 100;
      const dyPct = ((ev.clientY - startY) / Math.max(1, rect.height)) * 100;
      let { xPct, yPct, wPct, hPct } = startCrop;

      if (mode === 'move') {
        xPct = Math.max(0, Math.min(100 - wPct, startCrop.xPct + dxPct));
        yPct = Math.max(0, Math.min(100 - hPct, startCrop.yPct + dyPct));
      } else {
        if (mode.includes('w')) {
          const maxLeft = startCrop.xPct + startCrop.wPct - 12;
          const nextX = Math.max(0, Math.min(maxLeft, startCrop.xPct + dxPct));
          wPct = startCrop.wPct + (startCrop.xPct - nextX);
          xPct = nextX;
        }
        if (mode.includes('e')) {
          wPct = Math.max(12, Math.min(100 - startCrop.xPct, startCrop.wPct + dxPct));
        }
        if (mode.includes('n')) {
          const maxTop = startCrop.yPct + startCrop.hPct - 12;
          const nextY = Math.max(0, Math.min(maxTop, startCrop.yPct + dyPct));
          hPct = startCrop.hPct + (startCrop.yPct - nextY);
          yPct = nextY;
        }
        if (mode.includes('s')) {
          hPct = Math.max(12, Math.min(100 - startCrop.yPct, startCrop.hPct + dyPct));
        }
      }

      setEditState((prev) => ({
        ...prev,
        cropAspect: 'free',
        crop: {
          xPct: Number(xPct.toFixed(1)),
          yPct: Number(yPct.toFixed(1)),
          wPct: Number(wPct.toFixed(1)),
          hPct: Number(hPct.toFixed(1)),
        },
      }));
    };

    const onUp = () => {
      setUndoStack((hist) => [...hist.slice(-29), snapshot]);
      setRedoStack([]);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Segment operations
  const handleToggleSegmentDeleted = (segId: string) => {
    const seg = editState.segments.find((s) => s.id === segId);
    if (!seg) return;
    if (!seg.deleted && keptSegments.length <= 1) {
      setErrorBanner('At least one active segment must remain in the video.');
      return;
    }
    setErrorBanner('');
    updateEdit((prev) => ({
      ...prev,
      segments: prev.segments.map((s) => (s.id === segId ? { ...s, deleted: !s.deleted } : s)),
    }));
  };

  const handleMoveSegment = (segId: string, dir: -1 | 1) => {
    updateEdit((prev) => {
      const idx = prev.segments.findIndex((s) => s.id === segId);
      const nextIdx = idx + dir;
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.segments.length) return prev;
      const copy = [...prev.segments];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved);
      return { ...prev, segments: copy };
    });
  };

  const handleMergeAllSplits = () => {
    updateEdit((prev) => ({
      ...prev,
      segments: [{ id: 'seg_0', startSec: 0, endSec: sourceDuration, deleted: false }],
    }));
    setSelectedSegmentId('seg_0');
  };

  // Helper: ensure source video is present on the server disk before running FFmpeg or AI
  const ensureSourceOnServer = async (): Promise<void> => {
    if (!sourceFileKey) return;
    const fallbackKeys: string[] = [];
    if (sourceMode === 'project' && activeClip && (!activeRevisionEntry || activeRevisionEntry.isActive)) {
      fallbackKeys.push(activeClip.clipId);
    }
    if (sourceMode === 'archive' && activeArchiveVideo) {
      fallbackKeys.push(activeArchiveVideo.videoId);
    }
    await ensureServerVideoFromVault({
      fileKey: sourceFileKey,
      firebaseUser: user,
      fallbackKeys,
    });
  };

  // Helper: call /api/editing/transform with current editState (or custom segments override)
  const executeFfmpegTransform = async (opts: {
    targetFileKey: string;
    overrideSourceFileKey?: string;
    overrideSegments?: Array<{ startSec: number; endSec: number }>;
  }): Promise<{ videoUrl: string; fileKey: string; durationSec: number }> => {
    const segsToUse =
      opts.overrideSegments && opts.overrideSegments.length > 0
        ? opts.overrideSegments
        : keptSegments.map((s) => ({ startSec: s.startSec, endSec: s.endSec }));

    if (segsToUse.length === 0) {
      throw new Error('No active timeline segments to render.');
    }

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
        sourceFileKey: opts.overrideSourceFileKey || sourceFileKey || undefined,
        sourceDriveFileId: opts.overrideSourceFileKey ? undefined : sourceDriveFileId || undefined,
        targetFileKey: opts.targetFileKey,
        segments: segsToUse,
        trimStartSec: segsToUse[0].startSec,
        trimEndSec: segsToUse[0].endSec,
        playbackRate: editState.playbackRate,
        volume: editState.muted || editState.makeSeamlessLoop ? 0 : editState.volume,
        brightness: editState.brightness,
        contrast: editState.contrast,
        saturation: editState.saturation,
        gamma: editState.gamma,
        hueDeg: editState.hueDeg,
        sharpen: editState.sharpen,
        vignette: editState.vignette,
        flipH: editState.flipH,
        flipV: editState.flipV,
        rotateDeg: editState.rotateDeg,
        crop: isCropModified(editState.crop) ? editState.crop : null,
        zoomPct: editState.zoomPct,
        offsetX: editState.offsetX,
        offsetY: editState.offsetY,
        reverse: editState.reverse,
        fadeInSec: editState.fadeInSec,
        fadeOutSec: editState.fadeOutSec,
        textOverlay: editState.textOverlay.trim()
          ? { text: editState.textOverlay.trim(), position: editState.textPosition }
          : null,
        cleanWhiteBg: editState.cleanWhiteBg,
        makeSeamlessLoop: editState.makeSeamlessLoop,
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      videoUrl?: string;
      fileKey?: string;
      durationSec?: number;
    };
    if (!res.ok || !data.videoUrl) {
      throw new Error(data.error || `Video transform failed (HTTP ${res.status}).`);
    }
    return {
      videoUrl: `${data.videoUrl}?t=${Date.now()}`,
      fileKey: data.fileKey || opts.targetFileKey,
      durationSec: Number(data.durationSec) || effectiveOutputDurationSec,
    };
  };

  // Render an exact FFmpeg preview into edit_tmp_* without touching the original scene yet
  const handleRenderPreview = async () => {
    if (!sourceVideoUrl || isProcessing) return;
    setErrorBanner('');
    setStatusBanner('');
    setIsProcessing(true);
    setProcessingLabel('Rendering exact FFmpeg preview...');
    try {
      await ensureSourceOnServer();
      const tmpKey = `edit_tmp_${Date.now()}`;
      const result = await executeFfmpegTransform({ targetFileKey: tmpKey });
      setRenderedPreview({
        fileKey: result.fileKey,
        videoUrl: result.videoUrl,
        durationSec: result.durationSec,
        kind: 'visual_edit',
        note: 'Rendered preview',
      });
      setAbViewMode('edited');
      setStatusBanner('Rendered preview ready. Toggle Original / Edited or click Save Back to Original.');
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Preview render failed.'));
    } finally {
      setIsProcessing(false);
      setProcessingLabel('');
    }
  };

  // Run AI Video-to-Video Edit on the selected scene / revision (or trimmed temp clip)
  const handleRunAiEdit = async () => {
    if (!sourceVideoUrl || isProcessing) return;
    const instruction = aiPrompt.trim();
    if (instruction.length < 5) {
      setErrorBanner('Describe the AI edit you want (at least 5 characters).');
      return;
    }

    setErrorBanner('');
    setStatusBanner('');
    setIsProcessing(true);
    setProcessingLabel('Checking Temple Guidelines & preparing source video...');

    try {
      await ensureSourceOnServer();

      let aiInputFileKey = sourceFileKey;
      let aiInputDriveId = sourceDriveFileId;

      if (applyLocalEditsBeforeAi && isEdited) {
        setProcessingLabel('Applying timeline trim/crop/flip before AI edit...');
        const preKey = `edit_tmp_${Date.now()}`;
        const preRes = await executeFfmpegTransform({ targetFileKey: preKey });
        aiInputFileKey = preRes.fileKey;
        aiInputDriveId = '';
      }

      const targetTmpKey = `edit_tmp_${Date.now() + 1}`;
      const activeChars = characters.filter((c) => !c.archived);
      const selectedPosesPayload =
        sourceMode === 'project' && activeClip
          ? resolveCharacterPoseBindings(activeClip.characterPoseRefs || [], activeChars).map(
              (b) => ({
                charId: b.charId,
                name: b.name,
                honorificRole: b.honorificRole,
                visualDescription: b.visualDescription,
                attireRules: b.attireRules,
                demeanorRules: b.demeanorRules,
                poseLabel: b.poseLabel,
                imageUrl: b.imageUrl,
              })
            )
          : [];

      const modelOption = getVideoModelOption(aiModelTier);
      const idToken = await user.getIdToken();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      };
      const driveToken = getCachedDriveAccessToken();
      if (driveToken) headers['X-Google-Drive-Token'] = driveToken;

      setProcessingLabel(`Starting AI edit (${modelOption.shortLabel})...`);
      const res = await fetch('/api/editing/cosmetic-ai', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceFileKey: aiInputFileKey || undefined,
          sourceDriveFileId: aiInputDriveId || undefined,
          targetFileKey: targetTmpKey,
          title: sourceTitle,
          category:
            sourceMode === 'project'
              ? activeProject?.category || 'puranic_storytelling'
              : activeArchiveVideo?.category || 'puranic_storytelling',
          visualPreset:
            sourceMode === 'project'
              ? activeProject?.visualPreset || 'sandstone_deepam_cinema'
              : activeArchiveVideo?.visualPreset || 'sandstone_deepam_cinema',
          originalScenePrompt:
            sourceMode === 'project'
              ? activeClip?.scenePrompt || ''
              : activeArchiveVideo?.scenePrompt || '',
          editInstruction: instruction,
          selectedPoses: selectedPosesPayload,
          aspectRatio: sourceAspectRatio,
          targetDuration: aiTargetDuration,
          resolution: modelOption.resolution,
          modelTier: aiModelTier,
          isLoop:
            sourceMode === 'archive' &&
            Boolean(activeArchiveVideo?.visualPreset === 'holobox_pure_white'),
          mandatoryStyleDirective: studio.mandatoryStyleDirective,
          restrictedTerms: studio.restrictedTerms,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        status?: string;
        videoUrl?: string;
        interactionId?: string;
        durationSec?: number;
      };
      if (!res.ok) {
        throw new Error(data.error || `AI edit failed (HTTP ${res.status}).`);
      }

      let finalUrl = data.videoUrl || '';
      let finalDur = Number(data.durationSec) || sourceDuration;
      let finalInteractionId = data.interactionId || '';

      if (data.status === 'in_progress' && finalInteractionId) {
        setProcessingLabel(`Generating AI edit (${modelOption.shortLabel})...`);
        for (let attempt = 0; attempt < 90; attempt += 1) {
          await new Promise((r) => setTimeout(r, 4000));
          const freshToken = await user.getIdToken();
          const pollRes = await fetch('/api/projects/clips/poll', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${freshToken}`,
            },
            body: JSON.stringify({
              interactionId: finalInteractionId,
              fileKey: targetTmpKey,
              plainWhiteBg:
                sourceMode === 'project'
                  ? activeProject?.visualPreset === 'holobox_pure_white'
                  : activeArchiveVideo?.visualPreset === 'holobox_pure_white',
            }),
          });
          const pollData = (await pollRes.json().catch(() => ({}))) as {
            status?: string;
            videoUrl?: string;
            durationSec?: number;
            error?: string;
          };
          if (!pollRes.ok || pollData.status === 'failed') {
            throw new Error(pollData.error || 'AI edit job failed.');
          }
          if (pollData.status === 'completed' && pollData.videoUrl) {
            finalUrl = `${pollData.videoUrl}?t=${Date.now()}`;
            finalDur = Number(pollData.durationSec) || finalDur;
            break;
          }
        }
      }

      if (!finalUrl) {
        throw new Error('AI edit timed out before producing a video.');
      }

      setRenderedPreview({
        fileKey: targetTmpKey,
        videoUrl: finalUrl,
        durationSec: finalDur,
        kind: 'ai_edit',
        note: `AI edit: ${instruction.slice(0, 60)}`,
        interactionId: finalInteractionId || undefined,
      });
      setAbViewMode('edited');
      setStatusBanner(
        'AI edit complete! Review Original vs Edited in the monitor, then click Save Back to Original.'
      );
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'AI video edit failed.'));
    } finally {
      setIsProcessing(false);
      setProcessingLabel('');
    }
  };

  // Save edited result BACK TO THE ORIGINAL SCENE (or Archive Video)
  const handleSaveBackToOriginal = async () => {
    if (!sourceVideoUrl || isProcessing) return;
    if (!renderedPreview && !isEdited) {
      setErrorBanner('Make at least one edit (trim, split, crop, flip, color, or AI edit) before saving.');
      return;
    }

    setErrorBanner('');
    setStatusBanner('');
    setIsProcessing(true);

    try {
      const idToken = await user.getIdToken();

      if (sourceMode === 'project' && activeProject && activeClip) {
        const nextRev = highestRevisionNum + 1;
        const targetFileKey = `${activeProject.projectId}_${activeClip.clipId}_v${nextRev}`;
        let savedUrl = `/api/videos/stream/${targetFileKey}`;
        let savedDur = effectiveOutputDurationSec;
        let savedKind: 'visual_edit' | 'ai_edit' = 'visual_edit';
        let savedNote = 'Edited in Video Editor';
        let savedInteractionId =
          activeRevisionEntry?.interactionId || activeClip.interactionId || '';

        if (renderedPreview) {
          setProcessingLabel(`Saving edited result as Rev ${nextRev} of "${activeClip.title}"...`);
          const cloneRes = await fetch('/api/projects/clips/clone-file', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              sourceFileKey: renderedPreview.fileKey,
              targetFileKey,
            }),
          });
          const cloneData = (await cloneRes.json().catch(() => ({}))) as {
            videoUrl?: string;
            error?: string;
          };
          if (!cloneRes.ok || !cloneData.videoUrl) {
            throw new Error(cloneData.error || 'Could not save edited video to scene.');
          }
          savedUrl = cloneData.videoUrl;
          savedDur = renderedPreview.durationSec;
          savedKind = renderedPreview.kind;
          savedNote = renderedPreview.note;
          if (renderedPreview.interactionId) {
            savedInteractionId = renderedPreview.interactionId;
          }
        } else {
          setProcessingLabel(`Rendering edits & saving back to "${activeClip.title}"...`);
          await ensureSourceOnServer();
          const result = await executeFfmpegTransform({ targetFileKey });
          savedUrl = `/api/videos/stream/${targetFileKey}`;
          savedDur = result.durationSec;
        }

        await cacheStreamUrlInVault([targetFileKey, activeClip.clipId], savedUrl);
        await completeProjectClipGeneration({
          projectId: activeProject.projectId,
          clipId: activeClip.clipId,
          videoUrl: savedUrl,
          interactionId: savedInteractionId,
          durationSec: savedDur,
          revisionCount: nextRev,
          complianceNote: activeClip.complianceNote || 'Approved by Temple Guidelines.',
        });

        recordClipRevisionMeta(activeProject.projectId, activeClip.clipId, {
          revision: nextRev,
          fileKey: targetFileKey,
          videoUrl: savedUrl,
          kind: savedKind,
          note: savedNote,
          interactionId: savedInteractionId || undefined,
          durationSec: savedDur,
          createdAtMs: Date.now(),
        });

        // Best-effort Google Drive backup into Introduction Videos / <Project> / <Scene>
        try {
          const driveToken = getCachedDriveAccessToken();
          const sceneIdx = orderedClips.findIndex((c) => c.clipId === activeClip.clipId);
          const sceneNumber = sceneIdx >= 0 ? sceneIdx + 1 : Math.max(1, activeClip.seqNumber || 1);
          await uploadServerVideoToGoogleDrive({
            firebaseUser: user,
            driveAccessToken: driveToken || undefined,
            fileKey: targetFileKey,
            fileName: sanitizeDriveFileName(
              `${activeProject.title}_${activeClip.title}`,
              `rev${nextRev}`
            ),
            description: `${activeProject.title} — ${activeClip.title} (${savedNote}, Rev ${nextRev})`,
            folderPath: buildIntroSceneDriveFolderPath(
              activeProject.title,
              sceneNumber,
              activeClip.title
            ),
          });
        } catch {
          // Non-fatal backup
        }

        setRenderedPreview(null);
        setSelectedRevisionNum(nextRev);
        setRevisionTick((t) => t + 1);
        await onRefresh();
        setStatusBanner(
          `Saved back to "${activeClip.title}" as Active Rev ${nextRev} (earlier revisions remain preserved).`
        );
      } else if (sourceMode === 'archive' && activeArchiveVideo) {
        const targetKey = sourceFileKey || activeArchiveVideo.videoId;
        if (!/^vid_[0-9]+$/.test(targetKey)) {
          throw new Error('This external archive link cannot be overwritten directly on server.');
        }

        if (renderedPreview) {
          setProcessingLabel(`Saving edited video back to "${activeArchiveVideo.title}"...`);
          const cloneRes = await fetch('/api/projects/clips/clone-file', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              sourceFileKey: renderedPreview.fileKey,
              targetFileKey: targetKey,
            }),
          });
          const cloneData = (await cloneRes.json().catch(() => ({}))) as { error?: string };
          if (!cloneRes.ok) {
            throw new Error(cloneData.error || 'Could not save edited archive video.');
          }
        } else {
          setProcessingLabel(`Rendering edits & saving back to "${activeArchiveVideo.title}"...`);
          await ensureSourceOnServer();
          await executeFfmpegTransform({ targetFileKey: targetKey });
        }

        const freshUrl = `/api/videos/stream/${targetKey}`;
        await cacheStreamUrlInVault([targetKey, activeArchiveVideo.videoId], `${freshUrl}?t=${Date.now()}`);
        await updateHeritageVideoUrl(activeArchiveVideo.videoId, freshUrl);

        try {
          const driveToken = getCachedDriveAccessToken();
          const archiveFolderPath = isAvatarLoopVideo(activeArchiveVideo)
            ? buildListeningDriveFolderPath(activeArchiveVideo.characterNames?.[0])
            : (() => {
                const matchedProj = projects.find(
                  (p) =>
                    p.project.publishedVideoId === activeArchiveVideo.videoId ||
                    p.project.title.trim().toLowerCase() ===
                      activeArchiveVideo.title.trim().toLowerCase()
                );
                return buildIntroProjectDriveFolderPath(
                  matchedProj?.project.title || activeArchiveVideo.title
                );
              })();
          await uploadServerVideoToGoogleDrive({
            firebaseUser: user,
            driveAccessToken: driveToken || undefined,
            fileKey: targetKey,
            fileName: sanitizeDriveFileName(activeArchiveVideo.title, 'edited'),
            description: `${activeArchiveVideo.title} (Edited in Video Editor)`,
            folderPath: archiveFolderPath,
          });
        } catch {
          // Non-fatal
        }

        setRenderedPreview(null);
        setArchiveResolvedUrl(`${freshUrl}?t=${Date.now()}`);
        await onRefresh();
        setStatusBanner(
          `Saved edits directly back to "${activeArchiveVideo.title}".${
            getCachedDriveAccessToken() ? ` Backed up to ${DRIVE_STUDIO_FOLDER_NAME}.` : ''
          }`
        );
      }
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Failed to save edits back to original video.'));
    } finally {
      setIsProcessing(false);
      setProcessingLabel('');
    }
  };

  // Save current edit (or a single split segment) as a brand-new Scene in the same Project
  const handleSaveAsNewScene = async (singleSegment?: TimelineSegment) => {
    if (sourceMode !== 'project' || !activeProject || !activeClip || isProcessing) return;
    if (orderedClips.length >= MAX_PROJECT_CLIPS) {
      setErrorBanner(`Maximum of ${MAX_PROJECT_CLIPS} scenes per project reached.`);
      return;
    }

    setErrorBanner('');
    setStatusBanner('');
    setIsProcessing(true);

    try {
      const segsOverride = singleSegment
        ? [{ startSec: singleSegment.startSec, endSec: singleSegment.endSec }]
        : undefined;
      const estimatedDur = singleSegment
        ? Math.max(0.5, (singleSegment.endSec - singleSegment.startSec) / editState.playbackRate)
        : renderedPreview?.durationSec || effectiveOutputDurationSec;
      const segIndex = singleSegment
        ? editState.segments.findIndex((s) => s.id === singleSegment.id) + 1
        : 0;
      const newTitle = singleSegment
        ? `${activeClip.title} (Split ${segIndex})`.slice(0, 120)
        : `${activeClip.title} (Edited)`.slice(0, 120);

      setProcessingLabel(`Creating new scene "${newTitle}"...`);
      const created = await createSceneFromRevision({
        user,
        actorName,
        project: activeProject,
        sourceClip: activeClip,
        title: newTitle,
        scenePrompt: activeClip.scenePrompt || '',
        characterPoseRefs: activeClip.characterPoseRefs || [],
        characterNames: activeClip.characterNames || [],
        duration: nearestShortDuration(estimatedDur),
        durationSec: Math.round(estimatedDur * 10) / 10,
        interactionId: renderedPreview?.interactionId || activeRevisionEntry?.interactionId || '',
      });

      const idToken = await user.getIdToken();
      if (!singleSegment && renderedPreview) {
        const cloneRes = await fetch('/api/projects/clips/clone-file', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            sourceFileKey: renderedPreview.fileKey,
            targetFileKey: created.targetFileKey,
          }),
        });
        if (!cloneRes.ok) {
          throw new Error('Could not copy edited video into the new scene.');
        }
      } else {
        await ensureSourceOnServer();
        await executeFfmpegTransform({
          targetFileKey: created.targetFileKey,
          overrideSegments: segsOverride,
        });
      }

      await cacheStreamUrlInVault(
        [created.targetFileKey, created.clipId],
        created.targetVideoUrl
      );
      recordClipRevisionMeta(activeProject.projectId, created.clipId, {
        revision: 1,
        fileKey: created.targetFileKey,
        videoUrl: created.targetVideoUrl,
        kind: renderedPreview?.kind || 'visual_edit',
        note: singleSegment ? `Split segment ${segIndex}` : 'Saved from Video Editor',
        durationSec: estimatedDur,
        createdAtMs: Date.now(),
      });

      // Best-effort Google Drive backup into Introduction Videos / <Project> / <New Scene>
      try {
        const driveToken = getCachedDriveAccessToken();
        const sourceIdx = orderedClips.findIndex((c) => c.clipId === activeClip.clipId);
        const newSceneNumber = sourceIdx >= 0 ? sourceIdx + 2 : orderedClips.length + 1;
        await uploadServerVideoToGoogleDrive({
          firebaseUser: user,
          driveAccessToken: driveToken || undefined,
          fileKey: created.targetFileKey,
          fileName: sanitizeDriveFileName(`${activeProject.title}_${newTitle}`, 'rev1'),
          description: `${activeProject.title} — ${newTitle} (Saved from Video Editor)`,
          folderPath: buildIntroSceneDriveFolderPath(
            activeProject.title,
            newSceneNumber,
            newTitle
          ),
        });
      } catch {
        // Non-fatal backup
      }

      await onRefresh();
      setStatusBanner(`Saved "${newTitle}" as a new scene in ${activeProject.title}.`);
    } catch (err: unknown) {
      setErrorBanner(formatStudioErrorMessage(err, 'Unable to save as a new scene.'));
    } finally {
      setIsProcessing(false);
      setProcessingLabel('');
    }
  };

  // Download MP4 (either rendered preview, freshly rendered edits, or original)
  const handleDownloadMp4 = async () => {
    if (!sourceVideoUrl || isProcessing) return;
    setErrorBanner('');
    try {
      let dlUrl = sourceVideoUrl;
      let dlKey = sourceFileKey || 'edited_video';
      if (renderedPreview) {
        dlUrl = renderedPreview.videoUrl;
        dlKey = renderedPreview.fileKey;
      } else if (isEdited) {
        setIsProcessing(true);
        setProcessingLabel('Rendering edited MP4 for download...');
        await ensureSourceOnServer();
        const tmpKey = `edit_tmp_${Date.now()}`;
        const res = await executeFfmpegTransform({ targetFileKey: tmpKey });
        dlUrl = res.videoUrl;
        dlKey = res.fileKey;
        setIsProcessing(false);
        setProcessingLabel('');
      }
      await triggerPersistentVideoDownload({
        videoUrl: dlUrl,
        cacheKeys: [dlKey],
        fileName: `${sanitizeDriveFileName(sourceTitle, 'edited')}.mp4`,
      });
    } catch (err: unknown) {
      setIsProcessing(false);
      setProcessingLabel('');
      setErrorBanner(formatStudioErrorMessage(err, 'Download failed.'));
    }
  };

  // Live CSS preview styles for Program Monitor (when viewing live edits before rendering)
  const liveVideoTransform = useMemo(() => {
    if (isShowingRenderedResult) return undefined;
    const parts: string[] = [];
    if (editState.flipH) parts.push('scaleX(-1)');
    if (editState.flipV) parts.push('scaleY(-1)');
    if (editState.rotateDeg !== 0) parts.push(`rotate(${editState.rotateDeg}deg)`);
    if (editState.zoomPct !== 100) {
      parts.push(`scale(${(editState.zoomPct / 100).toFixed(2)})`);
    }
    if (editState.offsetX !== 0 || editState.offsetY !== 0) {
      parts.push(`translate(${editState.offsetX * 0.5}%, ${editState.offsetY * 0.5}%)`);
    }
    return parts.length > 0 ? parts.join(' ') : undefined;
  }, [
    isShowingRenderedResult,
    editState.flipH,
    editState.flipV,
    editState.rotateDeg,
    editState.zoomPct,
    editState.offsetX,
    editState.offsetY,
  ]);

  const liveVideoFilter = useMemo(() => {
    if (isShowingRenderedResult) return undefined;
    const filters: string[] = [];
    const bright = Math.max(0.2, 1 + editState.brightness + (editState.gamma - 1) * 0.35);
    if (Math.abs(bright - 1) > 0.01) filters.push(`brightness(${bright.toFixed(2)})`);
    if (Math.abs(editState.contrast - 1) > 0.01) {
      filters.push(`contrast(${editState.contrast.toFixed(2)})`);
    }
    if (Math.abs(editState.saturation - 1) > 0.01) {
      filters.push(`saturate(${editState.saturation.toFixed(2)})`);
    }
    if (Math.abs(editState.hueDeg) > 0.5) {
      filters.push(`hue-rotate(${editState.hueDeg.toFixed(0)}deg)`);
    }
    return filters.length > 0 ? filters.join(' ') : undefined;
  }, [
    isShowingRenderedResult,
    editState.brightness,
    editState.gamma,
    editState.contrast,
    editState.saturation,
    editState.hueDeg,
  ]);

  // Apply crop visual clip-path when Crop overlay is NOT open (so user sees exact cropped framing!)
  const liveVideoClipPath = useMemo(() => {
    if (isShowingRenderedResult || showCropOverlay || !isCropModified(editState.crop)) {
      return undefined;
    }
    const top = editState.crop.yPct;
    const left = editState.crop.xPct;
    const right = Math.max(0, 100 - (editState.crop.xPct + editState.crop.wPct));
    const bottom = Math.max(0, 100 - (editState.crop.yPct + editState.crop.hPct));
    return `inset(${top}% ${right}% ${bottom}% ${left}%)`;
  }, [isShowingRenderedResult, showCropOverlay, editState.crop]);

  const selectedSegment = useMemo(
    () => editState.segments.find((s) => s.id === selectedSegmentId) || editState.segments[0] || null,
    [editState.segments, selectedSegmentId]
  );

  // Ruler tick marks
  const rulerTicks = useMemo(() => {
    const step = sourceDuration <= 6 ? 1 : sourceDuration <= 15 ? 2 : 5;
    const ticks: number[] = [];
    for (let t = 0; t <= sourceDuration + 0.01; t += step) {
      ticks.push(Math.min(sourceDuration, Number(t.toFixed(1))));
    }
    if (ticks[ticks.length - 1] < sourceDuration - 0.3) {
      ticks.push(Number(sourceDuration.toFixed(1)));
    }
    return ticks;
  }, [sourceDuration]);

  const aiEstimatedCredits = useMemo(() => {
    const dur: ShortClipDuration =
      aiTargetDuration === 'auto' ? nearestShortDuration(sourceDuration) : aiTargetDuration;
    return getVideoCreditCost(dur, aiModelTier);
  }, [aiTargetDuration, sourceDuration, aiModelTier]);

  const playheadPct =
    sourceDuration > 0 ? Math.max(0, Math.min(100, (currentTime / sourceDuration) * 100)) : 0;

  if (!isAdmin && orderedProjects.length === 0) {
    return (
      <section className="liquid-glass p-12 text-center space-y-3">
        <Film className="w-8 h-8 text-stone-500 mx-auto" />
        <h2 className="text-xl font-semibold text-stone-100">
          No Introduction Video Project Assigned Yet
        </h2>
        <p className="text-sm text-stone-400 max-w-md mx-auto">
          Ask a Core Admin to assign you an Introduction Video project before editing scenes.
        </p>
      </section>
    );
  }

  return (
    <section className="space-y-4">
      {/* TOP WORKSPACE HEADER & SOURCE BROWSER BAR */}
      <div className="liquid-glass p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 min-w-0">
            <div className="flex items-center gap-2 shrink-0">
              <Scissors className="w-4 h-4 text-amber-300" />
              <h1 className="text-base sm:text-lg font-semibold text-stone-100 whitespace-nowrap">
                Video Editing Studio
              </h1>
            </div>

            {/* Source Mode Switch (Admins can edit Projects & Archive/Loops; Contributors edit assigned project only) */}
            {isAdmin && (
              <div className="inline-flex items-center rounded-lg border border-white/10 bg-black/35 p-0.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setSourceMode('project')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    sourceMode === 'project'
                      ? 'bg-amber-500/20 text-amber-200 border border-amber-400/35'
                      : 'text-stone-400 hover:text-stone-100 border border-transparent'
                  }`}
                >
                  Project Scenes
                </button>
                <button
                  type="button"
                  onClick={() => setSourceMode('archive')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    sourceMode === 'archive'
                      ? 'bg-amber-500/20 text-amber-200 border border-amber-400/35'
                      : 'text-stone-400 hover:text-stone-100 border border-transparent'
                  }`}
                >
                  Archive &amp; Loops ({playableArchiveVideos.length})
                </button>
              </div>
            )}
          </div>

          {/* Primary Save / Export / Undo Toolbar */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="inline-flex items-center rounded-lg border border-white/10 bg-black/30 p-0.5">
              <button
                type="button"
                disabled={undoStack.length === 0 || isProcessing}
                onClick={handleUndo}
                title="Undo (Ctrl+Z)"
                className="p-1.5 text-stone-300 hover:text-stone-100 disabled:opacity-35 transition-colors cursor-pointer"
              >
                <Undo2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={redoStack.length === 0 || isProcessing}
                onClick={handleRedo}
                title="Redo (Ctrl+Shift+Z)"
                className="p-1.5 text-stone-300 hover:text-stone-100 disabled:opacity-35 transition-colors cursor-pointer"
              >
                <Redo2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={(!isEdited && !renderedPreview) || isProcessing}
                onClick={handleResetAllEdits}
                title="Reset all edits"
                className="px-2 py-1 text-xs text-stone-400 hover:text-stone-100 disabled:opacity-35 transition-colors cursor-pointer whitespace-nowrap"
              >
                Reset
              </button>
            </div>

            <button
              type="button"
              disabled={!sourceVideoUrl || isProcessing}
              onClick={() => void handleDownloadMp4()}
              className="px-3 py-1.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 disabled:opacity-40 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download MP4</span>
            </button>

            {sourceMode === 'project' && activeClip && (
              <button
                type="button"
                disabled={
                  !sourceVideoUrl ||
                  isProcessing ||
                  orderedClips.length >= MAX_PROJECT_CLIPS
                }
                onClick={() => void handleSaveAsNewScene()}
                className="px-3 py-1.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 disabled:opacity-40 whitespace-nowrap cursor-pointer"
              >
                <CopyPlus className="w-3.5 h-3.5 text-amber-300" />
                <span>Save as New Scene</span>
              </button>
            )}

            <button
              type="button"
              disabled={!sourceVideoUrl || isProcessing || (!isEdited && !renderedPreview)}
              onClick={() => void handleSaveBackToOriginal()}
              className="px-4 py-1.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 disabled:opacity-40 whitespace-nowrap cursor-pointer"
            >
              {isProcessing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Save className="w-3.5 h-3.5" />
              )}
              <span>Save Back to Original</span>
            </button>
          </div>
        </div>

        {/* Project -> Scene -> Revision Selector Row */}
        <div className="pt-2.5 border-t border-white/8 grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {sourceMode === 'project' ? (
            <>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-stone-400">Project</label>
                <select
                  value={activeProject?.projectId || ''}
                  onChange={(e) => {
                    setSelectedProjectId(e.target.value);
                    setSelectedClipId('');
                    setSelectedRevisionNum(null);
                  }}
                  className="w-full px-3 py-2 text-xs font-medium liquid-input"
                >
                  {orderedProjects.length === 0 ? (
                    <option value="" className="bg-[#140709]">
                      No projects yet
                    </option>
                  ) : (
                    orderedProjects.map((entry) => (
                      <option
                        key={entry.project.projectId}
                        value={entry.project.projectId}
                        className="bg-[#140709] text-stone-100"
                      >
                        {entry.project.title} ({entry.clips.length}{' '}
                        {entry.clips.length === 1 ? 'scene' : 'scenes'})
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-stone-400">Scene</label>
                <select
                  value={activeClip?.clipId || ''}
                  onChange={(e) => {
                    setSelectedClipId(e.target.value);
                    setSelectedRevisionNum(null);
                  }}
                  disabled={orderedClips.length === 0}
                  className="w-full px-3 py-2 text-xs font-medium liquid-input disabled:opacity-50"
                >
                  {orderedClips.length === 0 ? (
                    <option value="" className="bg-[#140709]">
                      No scenes in this project
                    </option>
                  ) : (
                    orderedClips.map((c, idx) => (
                      <option
                        key={c.clipId}
                        value={c.clipId}
                        className="bg-[#140709] text-stone-100"
                      >
                        Scene {idx + 1}: {c.title}
                        {c.status === 'completed' && c.videoUrl
                          ? ` (${(c.durationSec || 8).toFixed(1)}s)`
                          : ' (No video yet)'}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="space-y-1">
                <label className="flex items-center justify-between text-[11px] font-medium text-stone-400">
                  <span className="inline-flex items-center gap-1">
                    <History className="w-3 h-3" />
                    <span>Revision</span>
                  </span>
                  {loadingRevisions && <span className="text-amber-300">Scanning…</span>}
                </label>
                <select
                  value={activeRevisionEntry?.revision ?? ''}
                  onChange={(e) => setSelectedRevisionNum(Number(e.target.value))}
                  disabled={clipRevisions.length === 0}
                  className="w-full px-3 py-2 text-xs font-medium liquid-input disabled:opacity-50"
                >
                  {clipRevisions.length === 0 ? (
                    <option value="" className="bg-[#140709]">
                      No rendered revisions yet
                    </option>
                  ) : (
                    clipRevisions.map((rev) => {
                      const kindText =
                        rev.kind === 'ai_edit'
                          ? 'AI edit'
                          : rev.kind === 'visual_edit'
                            ? 'Edited'
                            : 'Initial';
                      const noteShort = rev.note ? ` — ${rev.note.slice(0, 32)}` : '';
                      return (
                        <option
                          key={rev.revision}
                          value={rev.revision}
                          className="bg-[#140709] text-stone-100"
                        >
                          Rev {rev.revision}
                          {rev.isActive ? ' · Active' : ''} · {kindText}
                          {noteShort}
                        </option>
                      );
                    })
                  )}
                </select>
              </div>
            </>
          ) : (
            <div className="md:col-span-3 space-y-1">
              <label className="block text-[11px] font-medium text-stone-400">
                Archive Video or HoloBox Avatar Loop
              </label>
              <select
                value={activeArchiveVideo?.videoId || ''}
                onChange={(e) => setSelectedArchiveVideoId(e.target.value)}
                disabled={playableArchiveVideos.length === 0}
                className="w-full px-3 py-2 text-xs font-medium liquid-input disabled:opacity-50"
              >
                {playableArchiveVideos.length === 0 ? (
                  <option value="" className="bg-[#140709]">
                    No completed archive or loop videos available
                  </option>
                ) : (
                  playableArchiveVideos.map((v) => (
                    <option
                      key={v.videoId}
                      value={v.videoId}
                      className="bg-[#140709] text-stone-100"
                    >
                      {v.title} · {v.aspectRatio} · {v.duration || '8s'}
                    </option>
                  ))
                )}
              </select>
            </div>
          )}
        </div>
      </div>

      {/* Status & Error Banners */}
      {errorBanner && (
        <div className="px-4 py-2.5 liquid-banner-err flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span className="break-words">{errorBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorBanner('')}
            className="p-1 hover:opacity-80 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {statusBanner && (
        <div className="px-4 py-2.5 liquid-banner-ok flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span className="break-words">{statusBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusBanner('')}
            className="p-1 hover:opacity-80 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* MAIN NLE WORKSPACE: LEFT (PROGRAM MONITOR + TIMELINE) | RIGHT (TOOL INSPECTOR) */}
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_390px] gap-4 items-start">
        {/* LEFT COLUMN: PROGRAM MONITOR + INTERACTIVE TIMELINE */}
        <div className="space-y-4 min-w-0">
          {/* PROGRAM MONITOR */}
          <div className="liquid-glass overflow-hidden flex flex-col">
            {/* Monitor Top Strip */}
            <div className="px-4 py-2.5 border-b border-white/8 bg-black/35 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 text-stone-300 min-w-0">
                <Film className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                <span className="font-medium text-stone-100 truncate">{sourceTitle}</span>
                <span className="text-stone-500">·</span>
                <span className="text-stone-400 tabular-nums shrink-0">{sourceAspectRatio}</span>
                {videoNaturalDims.w > 0 && (
                  <>
                    <span className="text-stone-500">·</span>
                    <span className="text-stone-400 tabular-nums shrink-0">
                      {videoNaturalDims.w}×{videoNaturalDims.h}
                    </span>
                  </>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {renderedPreview && (
                  <div className="inline-flex items-center rounded-lg border border-amber-400/35 bg-amber-500/10 p-0.5">
                    <button
                      type="button"
                      onClick={() => setAbViewMode('original')}
                      className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                        abViewMode === 'original'
                          ? 'bg-black/60 text-stone-100'
                          : 'text-stone-400 hover:text-stone-100'
                      }`}
                    >
                      Original
                    </button>
                    <button
                      type="button"
                      onClick={() => setAbViewMode('edited')}
                      className={`px-2.5 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer ${
                        abViewMode === 'edited'
                          ? 'bg-amber-500/25 text-amber-200'
                          : 'text-stone-400 hover:text-stone-100'
                      }`}
                    >
                      {renderedPreview.kind === 'ai_edit' ? 'AI Edited' : 'Rendered'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRenderedPreview(null);
                        setAbViewMode('edited');
                      }}
                      title="Discard preview"
                      className="px-1.5 py-1 text-stone-400 hover:text-red-300 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                )}

                {sourceVideoUrl && !isShowingRenderedResult && (
                  <button
                    type="button"
                    onClick={() => setShowCropOverlay((v) => !v)}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded-md border inline-flex items-center gap-1 transition-colors cursor-pointer ${
                      showCropOverlay
                        ? 'border-amber-400/60 bg-amber-500/20 text-amber-200'
                        : 'border-white/10 bg-white/[0.04] text-stone-300 hover:text-stone-100'
                    }`}
                  >
                    <Crop className="w-3 h-3" />
                    <span>{showCropOverlay ? 'Done Cropping' : 'Crop Frame'}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Cinema Viewport */}
            <div className="relative bg-[#070203] min-h-[340px] lg:min-h-[430px] flex items-center justify-center p-4 overflow-hidden select-none">
              {isProcessing ? (
                <div className="text-center space-y-3 max-w-md px-4">
                  <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-500/12 border border-amber-400/30 flex items-center justify-center">
                    <Loader2 className="w-7 h-7 text-amber-300 animate-spin" />
                  </div>
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-stone-100">
                      {processingLabel || 'Processing video edit...'}
                    </p>
                    <p className="text-xs text-stone-400 tabular-nums">
                      {processingElapsedSec > 0 ? `Elapsed ${processingElapsedSec}s · ` : ''}
                      Original clip remains safe until you save.
                    </p>
                  </div>
                </div>
              ) : !activeMonitorVideoUrl ? (
                <div className="text-center space-y-2 max-w-sm px-4 py-12">
                  <Film className="w-8 h-8 text-stone-500 mx-auto" />
                  <p className="text-sm font-medium text-stone-200">
                    Select a scene or video with rendered media
                  </p>
                  <p className="text-xs text-stone-400 leading-relaxed">
                    Pick any project, scene, or past revision above to trim, split, crop, flip,
                    color grade, or run AI video edits.
                  </p>
                </div>
              ) : (
                <div
                  ref={videoStageFrameRef}
                  className="relative inline-flex items-center justify-center max-w-full max-h-[410px] overflow-hidden rounded-lg shadow-2xl"
                >
                  <video
                    ref={videoRef}
                    key={activeMonitorVideoUrl}
                    src={activeMonitorVideoUrl}
                    playsInline
                    onLoadedMetadata={handleLoadedMetadata}
                    onTimeUpdate={handleTimeUpdate}
                    onPlay={() => setIsPlaying(true)}
                    onPause={() => setIsPlaying(false)}
                    onEnded={() => {
                      if (loopPlayback && videoRef.current) {
                        videoRef.current.currentTime =
                          !isShowingRenderedResult && keptSegments[0]
                            ? keptSegments[0].startSec
                            : 0;
                        void videoRef.current.play().catch(() => setIsPlaying(false));
                      } else {
                        setIsPlaying(false);
                      }
                    }}
                    style={{
                      transform: liveVideoTransform,
                      filter: liveVideoFilter,
                      clipPath: liveVideoClipPath,
                    }}
                    className={`block max-h-[410px] max-w-full object-contain transition-[filter] duration-100 ${
                      sourceAspectRatio === '9:16' ? 'h-[400px] w-auto' : 'w-full h-auto'
                    }`}
                  />

                  {/* Live Vignette Overlay Preview */}
                  {!isShowingRenderedResult && editState.vignette > 0.01 && (
                    <div
                      className="pointer-events-none absolute inset-0"
                      style={{
                        background: `radial-gradient(ellipse at center, transparent ${Math.round(
                          68 - editState.vignette * 34
                        )}%, rgba(0,0,0,${(editState.vignette * 0.85).toFixed(2)}) 100%)`,
                      }}
                    />
                  )}

                  {/* Live Text / Lower-Third Overlay Preview */}
                  {!isShowingRenderedResult && editState.textOverlay.trim() && (
                    <div
                      className={`pointer-events-none absolute inset-x-4 flex justify-center ${
                        editState.textPosition === 'top'
                          ? 'top-5'
                          : editState.textPosition === 'center'
                            ? 'top-1/2 -translate-y-1/2'
                            : 'bottom-5'
                      }`}
                    >
                      <span className="px-3.5 py-1.5 rounded bg-black/65 text-white text-sm font-semibold tracking-wide text-center shadow-lg max-w-[90%]">
                        {editState.textOverlay.trim()}
                      </span>
                    </div>
                  )}

                  {/* Interactive Draggable Crop Box Overlay */}
                  {!isShowingRenderedResult && showCropOverlay && (
                    <div className="absolute inset-0 z-20">
                      {/* Dimmed outside mask */}
                      <div
                        className="absolute inset-0 bg-black/55 pointer-events-none"
                        style={{
                          clipPath: `polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%, ${editState.crop.xPct}% ${editState.crop.yPct}%, ${editState.crop.xPct}% ${editState.crop.yPct + editState.crop.hPct}%, ${editState.crop.xPct + editState.crop.wPct}% ${editState.crop.yPct + editState.crop.hPct}%, ${editState.crop.xPct + editState.crop.wPct}% ${editState.crop.yPct}%, ${editState.crop.xPct}% ${editState.crop.yPct}%)`,
                        }}
                      />
                      {/* Draggable Active Crop Box */}
                      <div
                        onPointerDown={(e) => startCropDrag('move', e)}
                        style={{
                          left: `${editState.crop.xPct}%`,
                          top: `${editState.crop.yPct}%`,
                          width: `${editState.crop.wPct}%`,
                          height: `${editState.crop.hPct}%`,
                        }}
                        className="absolute border-2 border-amber-300 cursor-move"
                      >
                        {/* Rule of thirds gridlines */}
                        <div className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3">
                          {Array.from({ length: 9 }).map((_, idx) => (
                            <div key={idx} className="border border-white/20" />
                          ))}
                        </div>
                        {/* Corner Resize Handles */}
                        <div
                          onPointerDown={(e) => startCropDrag('nw', e)}
                          className="absolute -left-2 -top-2 w-4 h-4 rounded-sm bg-amber-300 border border-black cursor-nwse-resize"
                        />
                        <div
                          onPointerDown={(e) => startCropDrag('ne', e)}
                          className="absolute -right-2 -top-2 w-4 h-4 rounded-sm bg-amber-300 border border-black cursor-nesw-resize"
                        />
                        <div
                          onPointerDown={(e) => startCropDrag('sw', e)}
                          className="absolute -left-2 -bottom-2 w-4 h-4 rounded-sm bg-amber-300 border border-black cursor-nesw-resize"
                        />
                        <div
                          onPointerDown={(e) => startCropDrag('se', e)}
                          className="absolute -right-2 -bottom-2 w-4 h-4 rounded-sm bg-amber-300 border border-black cursor-nwse-resize"
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Transport Control Bar */}
            <div className="px-4 py-2.5 border-t border-white/8 bg-black/45 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!activeMonitorVideoUrl}
                  onClick={() => stepFrame(-0.04)}
                  title="Step Back 1 Frame"
                  className="p-2 rounded-lg text-stone-300 hover:text-stone-100 hover:bg-white/8 disabled:opacity-35 cursor-pointer"
                >
                  <SkipBack className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={!activeMonitorVideoUrl}
                  onClick={togglePlayPause}
                  title="Play / Pause (Space)"
                  className="w-9 h-9 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 flex items-center justify-center disabled:opacity-35 cursor-pointer"
                >
                  {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
                </button>
                <button
                  type="button"
                  disabled={!activeMonitorVideoUrl}
                  onClick={() => stepFrame(0.04)}
                  title="Step Forward 1 Frame"
                  className="p-2 rounded-lg text-stone-300 hover:text-stone-100 hover:bg-white/8 disabled:opacity-35 cursor-pointer"
                >
                  <SkipForward className="w-3.5 h-3.5" />
                </button>

                <div className="h-5 w-px bg-white/10 mx-1" />

                <button
                  type="button"
                  disabled={!sourceVideoUrl || isShowingRenderedResult}
                  onClick={handleSplitAtPlayhead}
                  title="Split clip at playhead (S)"
                  className="px-2.5 py-1.5 rounded-lg border border-amber-400/35 bg-amber-500/12 hover:bg-amber-500/22 text-amber-200 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-35 cursor-pointer whitespace-nowrap"
                >
                  <Scissors className="w-3.5 h-3.5" />
                  <span>Split</span>
                </button>
                <button
                  type="button"
                  disabled={!sourceVideoUrl || isShowingRenderedResult}
                  onClick={handleSetInToPlayhead}
                  title="Set In Point to Playhead (I)"
                  className="px-2 py-1.5 rounded-lg border border-white/10 bg-white/[0.03] hover:bg-white/10 text-stone-300 text-xs font-medium disabled:opacity-35 cursor-pointer whitespace-nowrap"
                >
                  Set In
                </button>
                <button
                  type="button"
                  disabled={!sourceVideoUrl || isShowingRenderedResult}
                  onClick={handleSetOutToPlayhead}
                  title="Set Out Point to Playhead (O)"
                  className="px-2 py-1.5 rounded-lg border border-white/10 bg-white/[0.03] hover:bg-white/10 text-stone-300 text-xs font-medium disabled:opacity-35 cursor-pointer whitespace-nowrap"
                >
                  Set Out
                </button>
              </div>

              {/* Monospace Timecode + Loop/Mute */}
              <div className="flex items-center gap-3">
                <div className="font-mono tabular-nums text-xs text-stone-200">
                  <span className="text-amber-300">{formatTimecode(currentTime)}</span>
                  <span className="text-stone-500 mx-1">/</span>
                  <span>{formatTimecode(sourceDuration)}</span>
                  <span className="text-stone-500 ml-2 text-[11px]">
                    Out {formatTimecode(effectiveOutputDurationSec)}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setLoopPlayback((l) => !l)}
                  title="Toggle Loop Playback"
                  className={`p-1.5 rounded-md border transition-colors cursor-pointer ${
                    loopPlayback
                      ? 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                      : 'border-white/10 text-stone-400 hover:text-stone-100'
                  }`}
                >
                  <Repeat className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    updateEdit((prev) => ({ ...prev, muted: !prev.muted }))
                  }
                  title="Toggle Mute"
                  className={`p-1.5 rounded-md border transition-colors cursor-pointer ${
                    editState.muted
                      ? 'border-red-400/40 bg-red-500/15 text-red-200'
                      : 'border-white/10 text-stone-400 hover:text-stone-100'
                  }`}
                >
                  {editState.muted ? (
                    <VolumeX className="w-3.5 h-3.5" />
                  ) : (
                    <Volume2 className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* INTERACTIVE NLE TIMELINE DECK */}
          <div className="liquid-glass p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold text-stone-100">Timeline</span>
                <span className="text-stone-500">·</span>
                <span className="text-stone-400 tabular-nums">
                  {keptSegments.length} active{' '}
                  {keptSegments.length === 1 ? 'segment' : 'segments'}
                  {editState.segments.length > keptSegments.length
                    ? ` (${editState.segments.length - keptSegments.length} cut)`
                    : ''}
                </span>
                {editState.playbackRate !== 1 && (
                  <>
                    <span className="text-stone-500">·</span>
                    <span className="text-amber-300 tabular-nums">{editState.playbackRate}x</span>
                  </>
                )}
                {editState.reverse && (
                  <>
                    <span className="text-stone-500">·</span>
                    <span className="text-amber-300">Reversed</span>
                  </>
                )}
              </div>

              {/* Active Segment Quick Actions */}
              {selectedSegment && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-[11px] text-stone-400 font-mono tabular-nums mr-1">
                    {formatTimecode(selectedSegment.startSec)}–{formatTimecode(selectedSegment.endSec)}
                  </span>
                  {editState.segments.length > 1 && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleMoveSegment(selectedSegment.id, -1)}
                        disabled={editState.segments[0]?.id === selectedSegment.id}
                        title="Move segment earlier"
                        className="p-1.5 rounded-md border border-white/10 bg-white/[0.04] hover:bg-white/10 text-stone-300 disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowLeft className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleMoveSegment(selectedSegment.id, 1)}
                        disabled={
                          editState.segments[editState.segments.length - 1]?.id ===
                          selectedSegment.id
                        }
                        title="Move segment later"
                        className="p-1.5 rounded-md border border-white/10 bg-white/[0.04] hover:bg-white/10 text-stone-300 disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowRight className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleSegmentDeleted(selectedSegment.id)}
                        className={`px-2.5 py-1 rounded-md border text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                          selectedSegment.deleted
                            ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                            : 'border-red-400/35 bg-red-500/12 text-red-200 hover:bg-red-500/20'
                        }`}
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>{selectedSegment.deleted ? 'Restore Cut' : 'Cut Segment'}</span>
                      </button>
                      {sourceMode === 'project' && activeClip && !selectedSegment.deleted && (
                        <button
                          type="button"
                          disabled={isProcessing || orderedClips.length >= MAX_PROJECT_CLIPS}
                          onClick={() => void handleSaveAsNewScene(selectedSegment)}
                          className="px-2.5 py-1 rounded-md border border-white/10 bg-white/[0.04] hover:bg-white/10 text-stone-200 text-[11px] font-medium inline-flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                        >
                          <CopyPlus className="w-3 h-3 text-amber-300" />
                          <span>Split to Scene</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={handleMergeAllSplits}
                        className="px-2 py-1 text-[11px] text-stone-400 hover:text-stone-100 cursor-pointer"
                      >
                        Merge All
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Time Ruler + Segment Track + Playhead */}
            <div
              ref={timelineRef}
              onPointerDown={handleTimelineScrub}
              className="relative select-none cursor-pointer pt-5 pb-2"
            >
              {/* Ruler Ticks */}
              <div className="absolute top-0 inset-x-0 h-4 border-b border-white/10 pointer-events-none">
                {rulerTicks.map((tick) => {
                  const pct = sourceDuration > 0 ? (tick / sourceDuration) * 100 : 0;
                  return (
                    <div
                      key={tick}
                      style={{ left: `${pct}%` }}
                      className="absolute top-0 -translate-x-1/2 flex flex-col items-center"
                    >
                      <span className="text-[10px] font-mono tabular-nums text-stone-500">
                        {tick}s
                      </span>
                    </div>
                  );
                })}
              </div>

              {/* Segment Track Container */}
              <div className="relative h-14 rounded-lg bg-[#0d0507] border border-white/10 overflow-hidden mt-1">
                {editState.segments.map((seg, idx) => {
                  const leftPct =
                    sourceDuration > 0 ? (seg.startSec / sourceDuration) * 100 : 0;
                  const widthPct =
                    sourceDuration > 0
                      ? Math.max(2, ((seg.endSec - seg.startSec) / sourceDuration) * 100)
                      : 100;
                  const isSel = seg.id === selectedSegmentId;
                  return (
                    <div
                      key={seg.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedSegmentId(seg.id);
                      }}
                      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                      className={`absolute top-1.5 bottom-1.5 rounded-md border transition-colors flex items-center justify-center overflow-hidden ${
                        seg.deleted
                          ? 'bg-red-950/35 border-red-400/30 border-dashed opacity-55'
                          : isSel
                            ? 'bg-amber-500/22 border-amber-300/80'
                            : 'bg-amber-500/10 border-amber-400/35 hover:bg-amber-500/16'
                      }`}
                    >
                      {/* Left Trim Handle */}
                      <div
                        onPointerDown={(e) => startSegmentEdgeDrag(seg.id, 'start', e)}
                        title="Drag to trim start"
                        className="absolute left-0 inset-y-0 w-2.5 bg-amber-300/70 hover:bg-amber-200 cursor-ew-resize flex items-center justify-center"
                      >
                        <div className="w-0.5 h-4 bg-black/70 rounded-full" />
                      </div>

                      <div className="px-3 text-center pointer-events-none truncate">
                        <span
                          className={`text-[11px] font-semibold tabular-nums ${
                            seg.deleted ? 'line-through text-red-200' : 'text-stone-100'
                          }`}
                        >
                          S{idx + 1} · {(seg.endSec - seg.startSec).toFixed(1)}s
                        </span>
                      </div>

                      {/* Right Trim Handle */}
                      <div
                        onPointerDown={(e) => startSegmentEdgeDrag(seg.id, 'end', e)}
                        title="Drag to trim end"
                        className="absolute right-0 inset-y-0 w-2.5 bg-amber-300/70 hover:bg-amber-200 cursor-ew-resize flex items-center justify-center"
                      >
                        <div className="w-0.5 h-4 bg-black/70 rounded-full" />
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Draggable Playhead Needle */}
              <div
                style={{ left: `${playheadPct}%` }}
                className="pointer-events-none absolute top-4 bottom-0 z-10 -translate-x-1/2 flex flex-col items-center"
              >
                <div className="w-3 h-3 rounded-sm rotate-45 bg-amber-300 border border-black shadow" />
                <div className="w-0.5 flex-1 bg-amber-300 shadow-[0_0_8px_rgba(251,191,36,0.8)]" />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-400">
              <span>
                Shortcuts: Space Play/Pause · S Split at Playhead · I Set In · O Set Out · Ctrl+Z
                Undo
              </span>
              {isEdited && !isShowingRenderedResult && (
                <button
                  type="button"
                  disabled={isProcessing || !sourceVideoUrl}
                  onClick={() => void handleRenderPreview()}
                  className="text-amber-300 hover:text-amber-200 font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Render Exact FFmpeg Preview</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: TOOL INSPECTOR */}
        <aside className="liquid-glass overflow-hidden flex flex-col">
          {/* Inspector Segmented Tabs */}
          <div className="grid grid-cols-4 border-b border-white/10 bg-black/35 p-1 gap-1">
            {(
              [
                { id: 'transform', label: 'Transform', icon: Crop },
                { id: 'timeline', label: 'Trim & Cut', icon: Scissors },
                { id: 'color', label: 'Color & FX', icon: Sliders },
                { id: 'ai', label: 'AI Edit', icon: Sparkles },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              const active = inspectorTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setInspectorTab(tab.id)}
                  className={`py-2 px-1.5 rounded-md text-[11px] font-medium flex flex-col items-center gap-1 transition-colors cursor-pointer ${
                    active
                      ? 'bg-amber-500/20 text-amber-200 border border-amber-400/35'
                      : 'text-stone-400 hover:text-stone-100 border border-transparent'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span className="whitespace-nowrap">{tab.label}</span>
                </button>
              );
            })}
          </div>

          <div className="p-4 space-y-5 max-h-[680px] overflow-y-auto">
            {/* TAB 1: TRANSFORM (FLIP H/V, ROTATE, CROP, ZOOM/PAN) */}
            {inspectorTab === 'transform' && (
              <>
                <div className="space-y-2.5">
                  <h2 className="text-xs font-semibold text-stone-100">Flip &amp; Rotate</h2>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => updateEdit((p) => ({ ...p, flipH: !p.flipH }))}
                      className={`px-3 py-2 rounded-lg border text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                        editState.flipH
                          ? 'border-amber-400/55 bg-amber-500/20 text-amber-200'
                          : 'border-white/10 bg-white/[0.03] text-stone-200 hover:bg-white/[0.08]'
                      }`}
                    >
                      <FlipHorizontal2 className="w-3.5 h-3.5" />
                      <span>Flip Horizontal</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => updateEdit((p) => ({ ...p, flipV: !p.flipV }))}
                      className={`px-3 py-2 rounded-lg border text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                        editState.flipV
                          ? 'border-amber-400/55 bg-amber-500/20 text-amber-200'
                          : 'border-white/10 bg-white/[0.03] text-stone-200 hover:bg-white/[0.08]'
                      }`}
                    >
                      <FlipVertical2 className="w-3.5 h-3.5" />
                      <span>Flip Vertical</span>
                    </button>
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        updateEdit((p) => ({
                          ...p,
                          rotateDeg: (((p.rotateDeg + 270) % 360) as 0 | 90 | 180 | 270),
                        }))
                      }
                      className="px-2.5 py-2 rounded-lg border border-white/10 bg-white/[0.03] hover:bg-white/[0.08] text-xs text-stone-200 inline-flex items-center justify-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>-90°</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        updateEdit((p) => ({
                          ...p,
                          rotateDeg: (((p.rotateDeg + 90) % 360) as 0 | 90 | 180 | 270),
                        }))
                      }
                      className="px-2.5 py-2 rounded-lg border border-white/10 bg-white/[0.03] hover:bg-white/[0.08] text-xs text-stone-200 inline-flex items-center justify-center gap-1 cursor-pointer"
                    >
                      <RotateCw className="w-3.5 h-3.5" />
                      <span>+90°</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        updateEdit((p) => ({
                          ...p,
                          rotateDeg: p.rotateDeg === 180 ? 0 : 180,
                        }))
                      }
                      className={`px-2.5 py-2 rounded-lg border text-xs font-medium cursor-pointer ${
                        editState.rotateDeg === 180
                          ? 'border-amber-400/55 bg-amber-500/20 text-amber-200'
                          : 'border-white/10 bg-white/[0.03] text-stone-200 hover:bg-white/[0.08]'
                      }`}
                    >
                      180° ({editState.rotateDeg}°)
                    </button>
                  </div>
                </div>

                {/* Crop Frame */}
                <div className="space-y-2.5 pt-4 border-t border-white/8">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold text-stone-100">Crop</h2>
                    <button
                      type="button"
                      onClick={() => setShowCropOverlay((v) => !v)}
                      className="text-[11px] font-medium text-amber-300 hover:text-amber-200 cursor-pointer"
                    >
                      {showCropOverlay ? 'Hide Box' : 'Drag on Video'}
                    </button>
                  </div>

                  <div className="grid grid-cols-4 gap-1.5">
                    {(['full', 'free', '16:9', '9:16', '1:1', '4:5', '4:3'] as const).map((ar) => (
                      <button
                        key={ar}
                        type="button"
                        onClick={() => {
                          const nextRect = computeCropRectForAspect(
                            ar,
                            videoNaturalDims.w,
                            videoNaturalDims.h
                          );
                          updateEdit((p) => ({
                            ...p,
                            cropAspect: ar,
                            crop: nextRect,
                          }));
                          setShowCropOverlay(ar !== 'full');
                        }}
                        className={`px-2 py-1.5 rounded-md border text-[11px] font-medium transition-colors cursor-pointer ${
                          editState.cropAspect === ar
                            ? 'border-amber-400/55 bg-amber-500/20 text-amber-200'
                            : 'border-white/10 bg-white/[0.03] text-stone-300 hover:text-stone-100'
                        }`}
                      >
                        {ar === 'full' ? 'Full' : ar === 'free' ? 'Free' : ar}
                      </button>
                    ))}
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 text-xs">
                    <div>
                      <label className="flex justify-between text-[11px] text-stone-400 mb-1">
                        <span>Width</span>
                        <span className="font-mono tabular-nums">{editState.crop.wPct.toFixed(0)}%</span>
                      </label>
                      <input
                        type="range"
                        min={15}
                        max={100}
                        step={1}
                        value={editState.crop.wPct}
                        onChange={(e) => {
                          const wPct = Number(e.target.value);
                          updateEdit((p) => ({
                            ...p,
                            cropAspect: 'free',
                            crop: {
                              ...p.crop,
                              wPct,
                              xPct: Math.min(p.crop.xPct, 100 - wPct),
                            },
                          }));
                        }}
                        className="w-full accent-amber-400"
                      />
                    </div>
                    <div>
                      <label className="flex justify-between text-[11px] text-stone-400 mb-1">
                        <span>Height</span>
                        <span className="font-mono tabular-nums">{editState.crop.hPct.toFixed(0)}%</span>
                      </label>
                      <input
                        type="range"
                        min={15}
                        max={100}
                        step={1}
                        value={editState.crop.hPct}
                        onChange={(e) => {
                          const hPct = Number(e.target.value);
                          updateEdit((p) => ({
                            ...p,
                            cropAspect: 'free',
                            crop: {
                              ...p.crop,
                              hPct,
                              yPct: Math.min(p.crop.yPct, 100 - hPct),
                            },
                          }));
                        }}
                        className="w-full accent-amber-400"
                      />
                    </div>
                  </div>
                </div>

                {/* Zoom & Pan Reframe */}
                <div className="space-y-3 pt-4 border-t border-white/8">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold text-stone-100">Zoom &amp; Position</h2>
                    {(editState.zoomPct !== 100 ||
                      editState.offsetX !== 0 ||
                      editState.offsetY !== 0) && (
                      <button
                        type="button"
                        onClick={() =>
                          updateEdit((p) => ({ ...p, zoomPct: 100, offsetX: 0, offsetY: 0 }))
                        }
                        className="text-[11px] text-stone-400 hover:text-stone-100 cursor-pointer"
                      >
                        Reset
                      </button>
                    )}
                  </div>

                  <div>
                    <label className="flex justify-between text-[11px] text-stone-400 mb-1">
                      <span>Zoom</span>
                      <span className="font-mono tabular-nums">{editState.zoomPct}%</span>
                    </label>
                    <input
                      type="range"
                      min={100}
                      max={200}
                      step={1}
                      value={editState.zoomPct}
                      onChange={(e) =>
                        updateEdit((p) => ({ ...p, zoomPct: Number(e.target.value) }))
                      }
                      className="w-full accent-amber-400"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="flex justify-between text-[11px] text-stone-400 mb-1">
                        <span>Pan X</span>
                        <span className="font-mono tabular-nums">{editState.offsetX}%</span>
                      </label>
                      <input
                        type="range"
                        min={-50}
                        max={50}
                        step={1}
                        value={editState.offsetX}
                        onChange={(e) =>
                          updateEdit((p) => ({ ...p, offsetX: Number(e.target.value) }))
                        }
                        className="w-full accent-amber-400"
                      />
                    </div>
                    <div>
                      <label className="flex justify-between text-[11px] text-stone-400 mb-1">
                        <span>Pan Y</span>
                        <span className="font-mono tabular-nums">{editState.offsetY}%</span>
                      </label>
                      <input
                        type="range"
                        min={-50}
                        max={50}
                        step={1}
                        value={editState.offsetY}
                        onChange={(e) =>
                          updateEdit((p) => ({ ...p, offsetY: Number(e.target.value) }))
                        }
                        className="w-full accent-amber-400"
                      />
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* TAB 2: TRIM, SPLIT, SPEED, REVERSE & AUDIO */}
            {inspectorTab === 'timeline' && (
              <>
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold text-stone-100">
                      Trim &amp; Split Segments
                    </h2>
                    <button
                      type="button"
                      disabled={!sourceVideoUrl}
                      onClick={handleSplitAtPlayhead}
                      className="px-2.5 py-1 rounded-md border border-amber-400/35 bg-amber-500/12 hover:bg-amber-500/20 text-amber-200 text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      <Scissors className="w-3 h-3" />
                      <span>Split Here</span>
                    </button>
                  </div>

                  {selectedSegment && (
                    <div className="grid grid-cols-2 gap-2.5 text-xs">
                      <div>
                        <label className="block text-[11px] text-stone-400 mb-1">
                          Segment Start (s)
                        </label>
                        <input
                          type="number"
                          min={0}
                          max={Math.max(0, selectedSegment.endSec - 0.2)}
                          step={0.1}
                          value={selectedSegment.startSec}
                          onChange={(e) => {
                            const val = Math.max(
                              0,
                              Math.min(
                                Number(e.target.value) || 0,
                                selectedSegment.endSec - 0.2
                              )
                            );
                            updateEdit((p) => ({
                              ...p,
                              segments: p.segments.map((s) =>
                                s.id === selectedSegment.id
                                  ? { ...s, startSec: Number(val.toFixed(2)) }
                                  : s
                              ),
                            }));
                          }}
                          className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums liquid-input"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-stone-400 mb-1">
                          Segment End (s)
                        </label>
                        <input
                          type="number"
                          min={selectedSegment.startSec + 0.2}
                          max={sourceDuration}
                          step={0.1}
                          value={selectedSegment.endSec}
                          onChange={(e) => {
                            const val = Math.min(
                              sourceDuration,
                              Math.max(
                                Number(e.target.value) || sourceDuration,
                                selectedSegment.startSec + 0.2
                              )
                            );
                            updateEdit((p) => ({
                              ...p,
                              segments: p.segments.map((s) =>
                                s.id === selectedSegment.id
                                  ? { ...s, endSec: Number(val.toFixed(2)) }
                                  : s
                              ),
                            }));
                          }}
                          className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums liquid-input"
                        />
                      </div>
                    </div>
                  )}

                  {/* Segment List */}
                  <div className="space-y-1.5">
                    {editState.segments.map((seg, idx) => (
                      <div
                        key={seg.id}
                        onClick={() => {
                          setSelectedSegmentId(seg.id);
                          seekToTime(seg.startSec);
                        }}
                        className={`px-2.5 py-2 rounded-lg border flex items-center justify-between gap-2 text-xs cursor-pointer transition-colors ${
                          seg.id === selectedSegmentId
                            ? 'border-amber-400/50 bg-amber-500/12'
                            : 'border-white/8 bg-white/[0.02] hover:bg-white/[0.05]'
                        }`}
                      >
                        <div className="min-w-0">
                          <span
                            className={`font-medium ${
                              seg.deleted ? 'line-through text-red-300/75' : 'text-stone-100'
                            }`}
                          >
                            Segment {idx + 1}
                          </span>
                          <span className="text-stone-400 font-mono tabular-nums ml-2 text-[11px]">
                            {seg.startSec.toFixed(1)}s → {seg.endSec.toFixed(1)}s
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {editState.segments.length > 1 && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleToggleSegmentDeleted(seg.id);
                              }}
                              className="px-2 py-0.5 rounded text-[11px] text-stone-300 hover:text-stone-100 hover:bg-white/10 cursor-pointer"
                            >
                              {seg.deleted ? 'Restore' : 'Cut'}
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Speed & Direction */}
                <div className="space-y-3 pt-4 border-t border-white/8">
                  <h2 className="text-xs font-semibold text-stone-100">Speed &amp; Direction</h2>
                  <div className="grid grid-cols-4 gap-1.5">
                    {SPEED_OPTIONS.map((rate) => (
                      <button
                        key={rate}
                        type="button"
                        onClick={() => updateEdit((p) => ({ ...p, playbackRate: rate }))}
                        className={`py-1.5 rounded-md border text-[11px] font-mono tabular-nums transition-colors cursor-pointer ${
                          editState.playbackRate === rate
                            ? 'border-amber-400/55 bg-amber-500/20 text-amber-200 font-semibold'
                            : 'border-white/10 bg-white/[0.03] text-stone-300 hover:text-stone-100'
                        }`}
                      >
                        {rate}x
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-4 text-xs text-stone-300">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editState.reverse}
                        onChange={(e) =>
                          updateEdit((p) => ({ ...p, reverse: e.target.checked }))
                        }
                        className="accent-amber-400"
                      />
                      <span>Reverse Clip</span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editState.makeSeamlessLoop}
                        onChange={(e) =>
                          updateEdit((p) => ({ ...p, makeSeamlessLoop: e.target.checked }))
                        }
                        className="accent-amber-400"
                      />
                      <span>Seamless Loop</span>
                    </label>
                  </div>
                </div>

                {/* Fades & Audio */}
                <div className="space-y-3 pt-4 border-t border-white/8">
                  <h2 className="text-xs font-semibold text-stone-100">Fades &amp; Audio</h2>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="flex justify-between text-[11px] text-stone-400 mb-1">
                        <span>Fade In</span>
                        <span className="font-mono tabular-nums">{editState.fadeInSec.toFixed(1)}s</span>
                      </label>
                      <input
                        type="range"
                        min={0}
                        max={3}
                        step={0.1}
                        value={editState.fadeInSec}
                        onChange={(e) =>
                          updateEdit((p) => ({ ...p, fadeInSec: Number(e.target.value) }))
                        }
                        className="w-full accent-amber-400"
                      />
                    </div>
                    <div>
                      <label className="flex justify-between text-[11px] text-stone-400 mb-1">
                        <span>Fade Out</span>
                        <span className="font-mono tabular-nums">{editState.fadeOutSec.toFixed(1)}s</span>
                      </label>
                      <input
                        type="range"
                        min={0}
                        max={3}
                        step={0.1}
                        value={editState.fadeOutSec}
                        onChange={(e) =>
                          updateEdit((p) => ({ ...p, fadeOutSec: Number(e.target.value) }))
                        }
                        className="w-full accent-amber-400"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="flex justify-between text-[11px] text-stone-400 mb-1">
                      <span>Audio Volume</span>
                      <span className="font-mono tabular-nums">
                        {editState.muted ? 'Muted' : `${editState.volume}%`}
                      </span>
                    </label>
                    <input
                      type="range"
                      min={0}
                      max={200}
                      step={5}
                      value={editState.muted ? 0 : editState.volume}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        updateEdit((p) => ({ ...p, volume: v, muted: v === 0 }));
                      }}
                      className="w-full accent-amber-400"
                    />
                  </div>
                </div>
              </>
            )}

            {/* TAB 3: COLOR GRADING, FX & TEXT OVERLAY */}
            {inspectorTab === 'color' && (
              <>
                <div className="space-y-2.5">
                  <h2 className="text-xs font-semibold text-stone-100">Color Look Presets</h2>
                  <div className="grid grid-cols-2 gap-1.5">
                    {COLOR_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => updateEdit((p) => ({ ...p, ...preset.values }))}
                        className="px-2.5 py-1.5 rounded-lg border border-white/10 bg-white/[0.03] hover:bg-amber-500/12 hover:border-amber-400/35 text-xs text-stone-200 text-left transition-colors cursor-pointer"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-3 pt-4 border-t border-white/8">
                  <h2 className="text-xs font-semibold text-stone-100">Color &amp; Tone</h2>

                  {(
                    [
                      { key: 'brightness', label: 'Brightness', min: -0.5, max: 0.5, step: 0.02, fmt: (v: number) => (v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2)) },
                      { key: 'contrast', label: 'Contrast', min: 0.5, max: 2, step: 0.05, fmt: (v: number) => `${v.toFixed(2)}x` },
                      { key: 'saturation', label: 'Saturation', min: 0, max: 2.5, step: 0.05, fmt: (v: number) => `${v.toFixed(2)}x` },
                      { key: 'gamma', label: 'Exposure / Gamma', min: 0.5, max: 2, step: 0.05, fmt: (v: number) => `${v.toFixed(2)}` },
                      { key: 'hueDeg', label: 'Hue Shift', min: -180, max: 180, step: 2, fmt: (v: number) => `${v.toFixed(0)}°` },
                      { key: 'sharpen', label: 'Sharpen', min: 0, max: 2, step: 0.1, fmt: (v: number) => `${Math.round(v * 50)}%` },
                      { key: 'vignette', label: 'Vignette', min: 0, max: 1, step: 0.05, fmt: (v: number) => `${Math.round(v * 100)}%` },
                    ] as const
                  ).map((slider) => (
                    <div key={slider.key}>
                      <label className="flex justify-between text-[11px] text-stone-400 mb-1">
                        <span>{slider.label}</span>
                        <span className="font-mono tabular-nums">
                          {slider.fmt(editState[slider.key])}
                        </span>
                      </label>
                      <input
                        type="range"
                        min={slider.min}
                        max={slider.max}
                        step={slider.step}
                        value={editState[slider.key]}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          updateEdit((p) => ({ ...p, [slider.key]: val }));
                        }}
                        className="w-full accent-amber-400"
                      />
                    </div>
                  ))}

                  <label className="inline-flex items-center gap-2 text-xs text-stone-300 pt-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editState.cleanWhiteBg}
                      onChange={(e) =>
                        updateEdit((p) => ({ ...p, cleanWhiteBg: e.target.checked }))
                      }
                      className="accent-amber-400"
                    />
                    <span>Pure White #FFFFFF Backdrop Calibration</span>
                  </label>
                </div>

                {/* Burned-In Text Overlay */}
                <div className="space-y-2.5 pt-4 border-t border-white/8">
                  <div className="flex items-center gap-1.5">
                    <Type className="w-3.5 h-3.5 text-amber-300" />
                    <h2 className="text-xs font-semibold text-stone-100">Text / Caption Overlay</h2>
                  </div>
                  <input
                    type="text"
                    maxLength={140}
                    value={editState.textOverlay}
                    onChange={(e) =>
                      updateEdit((p) => ({ ...p, textOverlay: e.target.value }))
                    }
                    placeholder="Optional text burned onto video..."
                    className="w-full px-3 py-2 text-xs liquid-input"
                  />
                  <div className="grid grid-cols-3 gap-1.5">
                    {(['top', 'center', 'bottom'] as const).map((pos) => (
                      <button
                        key={pos}
                        type="button"
                        onClick={() => updateEdit((p) => ({ ...p, textPosition: pos }))}
                        className={`py-1.5 rounded-md border text-[11px] font-medium capitalize cursor-pointer ${
                          editState.textPosition === pos
                            ? 'border-amber-400/55 bg-amber-500/20 text-amber-200'
                            : 'border-white/10 bg-white/[0.03] text-stone-300 hover:text-stone-100'
                        }`}
                      >
                        {pos}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}

            {/* TAB 4: AI VIDEO-TO-VIDEO EDITS */}
            {inspectorTab === 'ai' && (
              <div className="space-y-4">
                <div className="space-y-1">
                  <h2 className="text-xs font-semibold text-stone-100">
                    AI Video-to-Video Edit
                  </h2>
                  <p className="text-[11px] text-stone-400 leading-relaxed">
                    Describe visual changes to apply directly to this scene or revision while
                    preserving character identity. Review Before/After before saving back to the
                    original video.
                  </p>
                </div>

                {/* 3-Tier Video Model Selector */}
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-stone-400">
                    AI Model Tier
                  </label>
                  <div className="grid grid-cols-3 gap-1.5">
                    {VIDEO_MODEL_OPTIONS.map((opt) => {
                      const active = aiModelTier === opt.id;
                      const estDur: ShortClipDuration =
                        aiTargetDuration === 'auto'
                          ? nearestShortDuration(sourceDuration)
                          : aiTargetDuration;
                      const cr = getVideoCreditCost(estDur, opt.id);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setAiModelTier(opt.id)}
                          className={`p-2 rounded-lg border text-left transition-colors cursor-pointer ${
                            active
                              ? 'border-amber-400/60 bg-amber-500/18 text-amber-100'
                              : 'border-white/10 bg-white/[0.03] text-stone-300 hover:bg-white/[0.06]'
                          }`}
                        >
                          <div className="text-[11px] font-semibold leading-tight">
                            {opt.shortLabel}
                          </div>
                          <div className="text-[10px] text-stone-400 tabular-nums mt-0.5">
                            {cr} cr
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Output Duration */}
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-stone-400">
                    Output Length
                  </label>
                  <select
                    value={aiTargetDuration}
                    onChange={(e) =>
                      setAiTargetDuration(e.target.value as 'auto' | ShortClipDuration)
                    }
                    className="w-full px-3 py-2 text-xs liquid-input"
                  >
                    <option value="auto" className="bg-[#140709]">
                      Match Source ({sourceDuration.toFixed(1)}s)
                    </option>
                    <option value="5s" className="bg-[#140709]">
                      5s
                    </option>
                    <option value="8s" className="bg-[#140709]">
                      8s
                    </option>
                    <option value="10s" className="bg-[#140709]">
                      10s
                    </option>
                    <option value="15s" className="bg-[#140709]">
                      15s
                    </option>
                  </select>
                </div>

                {/* Quick AI Edit Presets */}
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-stone-400">
                    Quick Ideas
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {AI_EDIT_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setAiPrompt(preset)}
                        className="px-2.5 py-1 rounded-md border border-white/10 bg-white/[0.03] hover:bg-amber-500/12 hover:border-amber-400/35 text-[11px] text-stone-300 hover:text-stone-100 text-left transition-colors cursor-pointer"
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                </div>

                {/* AI Edit Prompt Box */}
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-stone-400">
                    Describe AI Edit
                  </label>
                  <textarea
                    rows={5}
                    maxLength={600}
                    value={aiPrompt}
                    onChange={(e) => setAiPrompt(e.target.value)}
                    placeholder="e.g., Warm up the courtyard sunlight, remove the flicker on the right stone pillar, and make the devotees' movements smoother..."
                    className="w-full px-3.5 py-2.5 text-xs sm:text-sm liquid-input rounded-xl resize-y leading-relaxed"
                  />
                </div>

                {isEdited && (
                  <label className="inline-flex items-center gap-2 text-xs text-stone-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={applyLocalEditsBeforeAi}
                      onChange={(e) => setApplyLocalEditsBeforeAi(e.target.checked)}
                      className="accent-amber-400"
                    />
                    <span>Apply my trim/crop/flip before running AI edit</span>
                  </label>
                )}

                <button
                  type="button"
                  disabled={!sourceVideoUrl || isProcessing || aiPrompt.trim().length < 5}
                  onClick={() => void handleRunAiEdit()}
                  className="w-full py-2.5 px-4 text-xs font-semibold liquid-btn-primary inline-flex items-center justify-center gap-2 disabled:opacity-40 cursor-pointer"
                >
                  {isProcessing ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Wand2 className="w-4 h-4" />
                  )}
                  <span>
                    {isProcessing
                      ? 'Generating AI Edit...'
                      : `Run AI Edit (${aiEstimatedCredits} cr)`}
                  </span>
                </button>
              </div>
            )}
          </div>
        </aside>
      </div>
    </section>
  );
};
