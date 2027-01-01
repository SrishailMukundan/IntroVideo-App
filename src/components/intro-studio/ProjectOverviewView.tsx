import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  CloudUpload,
  Download,
  ExternalLink,
  Film,
  GripVertical,
  Layers,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Sparkles,
  Upload,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  CanonicalCharacter,
  formatDurationClock,
  getClipEffectiveDurationSec,
  getProjectUsageSummary,
  MAX_PROJECT_CHARACTERS,
  ProjectClip,
  VideoProject,
  VISUAL_PRESET_OPTIONS,
} from '../../types';
import { ResilientImage } from '../ResilientImage';
import { ClipRevisionEntry, parseRevisionFromFileKey } from './types';

interface ProjectOverviewViewProps {
  project: VideoProject;
  clips: ProjectClip[];
  characters: CanonicalCharacter[];
  isAdmin: boolean;
  isSavingProjectCharacters: boolean;
  excludedClipIds: string[];
  lastRenderedClipIds: string[] | null;
  resolvedVideoUrls: Record<string, string>;
  resolvedRenderedFilmUrl: string;
  revisionsByClipId: Record<string, ClipRevisionEntry[]>;
  selectedRevisionByClipId: Record<string, number>;
  renderedFilmDriveLink: string | null;
  isRenderingFilm: boolean;
  isDownloadingFilm: boolean;
  isSavingFilmToDrive: boolean;
  isPublishingFilm: boolean;
  isReordering: boolean;
  driveConnected: boolean;
  canConnectDrive: boolean;
  onUpdateProjectCharacters: (characterIds: string[]) => Promise<void>;
  onToggleIncludeClip: (clipId: string) => void;
  onSelectClipRevision: (clipId: string, revisionNum: number) => void;
  onSelectAllReadyClips: () => void;
  onClearSelectedClips: () => void;
  onReorderClips: (nextClipIds: string[]) => Promise<void>;
  onOpenEditScenes: () => void;
  onOpenScenePrompt: (clipId: string) => void;
  onRenderFullFilm: () => Promise<void>;
  onDownloadRenderedFilmMp4: () => Promise<void>;
  onSaveRenderedFilmToDrive: () => Promise<void>;
  onPublishToArchive: () => Promise<void>;
}

function extractFileKey(url: string): string {
  const match = (url || '').match(/\/api\/videos\/stream\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : '';
}

export const ProjectOverviewView: React.FC<ProjectOverviewViewProps> = ({
  project,
  clips,
  characters,
  isAdmin,
  isSavingProjectCharacters,
  excludedClipIds,
  lastRenderedClipIds,
  resolvedVideoUrls,
  resolvedRenderedFilmUrl,
  revisionsByClipId,
  selectedRevisionByClipId,
  renderedFilmDriveLink,
  isRenderingFilm,
  isDownloadingFilm,
  isSavingFilmToDrive,
  isPublishingFilm,
  isReordering,
  driveConnected,
  canConnectDrive,
  onUpdateProjectCharacters,
  onToggleIncludeClip,
  onSelectClipRevision,
  onSelectAllReadyClips,
  onClearSelectedClips,
  onReorderClips,
  onOpenEditScenes,
  onOpenScenePrompt,
  onRenderFullFilm,
  onDownloadRenderedFilmMp4,
  onSaveRenderedFilmToDrive,
  onPublishToArchive,
}) => {
  const [sidePanelOpen, setSidePanelOpen] = useState(true);
  const [showCharactersModal, setShowCharactersModal] = useState(false);
  const [draftCharacterIds, setDraftCharacterIds] = useState<string[]>([]);
  const [playerMode, setPlayerMode] = useState<'exported' | 'sequence'>(() =>
    project.renderedVideoUrl ? 'exported' : 'sequence'
  );
  const [previewIdx, setPreviewIdx] = useState(0);
  const [isPlayingSeq, setIsPlayingSeq] = useState(false);
  const [isMutedSeq, setIsMutedSeq] = useState(false);
  const [draggedClipId, setDraggedClipId] = useState<string | null>(null);
  const [dragOverClipId, setDragOverClipId] = useState<string | null>(null);
  const seqVideoRef = useRef<HTMLVideoElement | null>(null);

  const characterById = useMemo(
    () => new Map(characters.map((c) => [c.charId, c])),
    [characters]
  );

  const projectCharacters = useMemo(() => {
    const ids = Array.isArray(project.characterIds) ? project.characterIds : [];
    return ids
      .map((id) => characterById.get(id))
      .filter((c): c is CanonicalCharacter => Boolean(c));
  }, [project.characterIds, characterById]);

  const openCharactersModal = () => {
    const validIds = Array.isArray(project.characterIds)
      ? project.characterIds.filter((id) => characterById.has(id))
      : [];
    setDraftCharacterIds(validIds);
    setShowCharactersModal(true);
  };

  const toggleDraftCharacter = (charId: string) => {
    setDraftCharacterIds((prev) => {
      if (prev.includes(charId)) return prev.filter((id) => id !== charId);
      if (prev.length >= MAX_PROJECT_CHARACTERS) return prev;
      return [...prev, charId];
    });
  };

  const handleSaveProjectCharacters = async () => {
    await onUpdateProjectCharacters(draftCharacterIds);
    setShowCharactersModal(false);
  };

  const excludedSet = useMemo(() => new Set(excludedClipIds), [excludedClipIds]);
  const readyClips = useMemo(
    () => clips.filter((c) => c.status === 'completed' && Boolean(c.videoUrl)),
    [clips]
  );
  const selectedFinalClips = useMemo(
    () => readyClips.filter((c) => !excludedSet.has(c.clipId)),
    [readyClips, excludedSet]
  );

  // Resolve chosen revision entry for any ready clip
  const getChosenRevisionForClip = (clip: ProjectClip): ClipRevisionEntry | null => {
    const revs = revisionsByClipId[clip.clipId] || [];
    if (revs.length === 0) return null;
    const pickedNum = selectedRevisionByClipId[clip.clipId];
    if (typeof pickedNum === 'number') {
      const exact = revs.find((r) => r.revision === pickedNum);
      if (exact) return exact;
    }
    return revs.find((r) => r.isActive) || revs[0] || null;
  };

  const getChosenRevNumForClip = (clip: ProjectClip): number => {
    const rev = getChosenRevisionForClip(clip);
    if (rev) return rev.revision;
    const parsed = parseRevisionFromFileKey(extractFileKey(clip.videoUrl));
    return parsed || clip.revisionCount || 1;
  };

  const getChosenClipDurationSec = (clip: ProjectClip): number => {
    const rev = getChosenRevisionForClip(clip);
    if (rev && !rev.isActive && typeof rev.durationSec === 'number' && rev.durationSec > 0) {
      return rev.durationSec;
    }
    return getClipEffectiveDurationSec(clip);
  };

  const selectedDurationSec = useMemo(
    () => selectedFinalClips.reduce((sum, c) => sum + getChosenClipDurationSec(c), 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedFinalClips, revisionsByClipId, selectedRevisionByClipId]
  );

  const usage = useMemo(() => getProjectUsageSummary(project, clips), [project, clips]);
  const presetLabel =
    VISUAL_PRESET_OPTIONS.find((opt) => opt.value === project.visualPreset)?.label ||
    'Temple Cinema';

  const hasExportedVideo = Boolean(project.renderedVideoUrl && resolvedRenderedFilmUrl);
  const effectivePlayerMode: 'exported' | 'sequence' =
    playerMode === 'exported' && hasExportedVideo ? 'exported' : 'sequence';

  // Switch back to Exported Video automatically whenever a new render completes or switching projects
  useEffect(() => {
    if (project.renderedVideoUrl) {
      setPlayerMode('exported');
    } else {
      setPlayerMode('sequence');
    }
    setPreviewIdx(0);
    setIsPlayingSeq(false);
  }, [project.projectId, project.renderVersion, project.renderedVideoUrl]);

  // Detect whether current selected scenes, order, OR chosen revision differs from the last exported film
  const selectionChangedSinceExport = useMemo(() => {
    if (!project.renderedVideoUrl || !lastRenderedClipIds) return false;
    const currentSignatures = selectedFinalClips.map(
      (c) => `${c.clipId}:${getChosenRevNumForClip(c)}`
    );
    const hasLegacyIdsOnly = lastRenderedClipIds.some((entry) => !entry.includes(':'));
    const compareList = hasLegacyIdsOnly
      ? selectedFinalClips.map((c) => c.clipId)
      : currentSignatures;
    if (compareList.length !== lastRenderedClipIds.length) return true;
    return compareList.some((sig, idx) => sig !== lastRenderedClipIds[idx]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    project.renderedVideoUrl,
    lastRenderedClipIds,
    selectedFinalClips,
    revisionsByClipId,
    selectedRevisionByClipId,
  ]);

  // Clamp sequence preview index when selection changes
  useEffect(() => {
    if (previewIdx >= selectedFinalClips.length) {
      setPreviewIdx(0);
      setIsPlayingSeq(false);
    }
  }, [previewIdx, selectedFinalClips.length]);

  const currentSeqClip = selectedFinalClips[previewIdx] || selectedFinalClips[0] || null;
  const currentSeqRev = currentSeqClip ? getChosenRevisionForClip(currentSeqClip) : null;
  const currentSeqRevNum = currentSeqClip ? getChosenRevNumForClip(currentSeqClip) : 1;
  const currentSeqSrc = currentSeqClip
    ? currentSeqRev?.resolvedUrl ||
      currentSeqRev?.videoUrl ||
      resolvedVideoUrls[currentSeqClip.clipId] ||
      currentSeqClip.videoUrl
    : '';

  useEffect(() => {
    const el = seqVideoRef.current;
    if (!el || effectivePlayerMode !== 'sequence' || !currentSeqClip) return;
    el.playbackRate = currentSeqClip.playbackRate || 1;
    el.muted = isMutedSeq;
    if (isPlayingSeq) {
      void el.play().catch(() => setIsPlayingSeq(false));
    } else {
      el.pause();
    }
  }, [effectivePlayerMode, currentSeqClip, currentSeqRevNum, isPlayingSeq, isMutedSeq]);

  const isVertical = project.aspectRatio === '9:16';

  const handleMoveInList = async (clipId: string, direction: 'up' | 'down') => {
    const ids = clips.map((c) => c.clipId);
    const idx = ids.indexOf(clipId);
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return;
    const next = [...ids];
    [next[idx], next[targetIdx]] = [next[targetIdx], next[idx]];
    await onReorderClips(next);
  };

  const handleDropOnClip = async (targetClipId: string) => {
    if (!draggedClipId || draggedClipId === targetClipId) {
      setDraggedClipId(null);
      setDragOverClipId(null);
      return;
    }
    const ids = clips.map((c) => c.clipId);
    const fromIdx = ids.indexOf(draggedClipId);
    const toIdx = ids.indexOf(targetClipId);
    setDraggedClipId(null);
    setDragOverClipId(null);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    const next = [...ids];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    await onReorderClips(next);
  };

  // Precompute 1-based final sequence position for each included ready clip
  const finalPositionByClipId = useMemo(() => {
    const map = new Map<string, number>();
    selectedFinalClips.forEach((clip, idx) => {
      map.set(clip.clipId, idx + 1);
    });
    return map;
  }, [selectedFinalClips]);

  return (
    <div className="flex flex-col xl:flex-row gap-5 items-stretch">
      {/* PRIMARY FOCAL ANCHOR: Full Exported Video Screen */}
      <section className="flex-1 min-w-0 liquid-glass p-5 sm:p-6 flex flex-col justify-between gap-5">
        {/* Header Row */}
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h2 className="text-xl sm:text-2xl font-semibold text-stone-100 tracking-tight truncate">
              {project.title}
            </h2>
            <p className="text-xs text-stone-400 tabular-nums">
              {selectedFinalClips.length} of {readyClips.length} ready{' '}
              {readyClips.length === 1 ? 'scene' : 'scenes'} selected ·{' '}
              {formatDurationClock(selectedDurationSec)} · {project.aspectRatio} ·{' '}
              {project.resolution.toUpperCase()} · {presetLabel}
            </p>
            {(projectCharacters.length > 0 || isAdmin) && (
              <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                {projectCharacters.length > 0 ? (
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="flex -space-x-1.5 shrink-0">
                      {projectCharacters.slice(0, 5).map((char) => (
                        <div
                          key={char.charId}
                          className="w-5 h-5 rounded-full holobox-pure-canvas border border-amber-300/45 overflow-hidden"
                        >
                          <ResilientImage
                            src={char.imageUrl}
                            alt={char.name}
                            className="w-full h-full object-cover object-top"
                          />
                        </div>
                      ))}
                    </div>
                    <span className="text-stone-300 truncate">
                      {projectCharacters.map((c) => c.name).join(', ')}
                    </span>
                  </div>
                ) : (
                  <span className="text-amber-300/85">
                    No project characters selected yet
                  </span>
                )}
                {isAdmin && (
                  <button
                    type="button"
                    onClick={openCharactersModal}
                    className="text-amber-300 hover:text-amber-200 underline underline-offset-2 font-medium cursor-pointer shrink-0"
                  >
                    {projectCharacters.length > 0 ? 'Edit Characters' : 'Select Characters'}
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {hasExportedVideo && selectedFinalClips.length > 0 && (
              <div className="flex items-center gap-1 p-1 rounded-lg bg-black/35 border border-white/10">
                <button
                  type="button"
                  onClick={() => {
                    setIsPlayingSeq(false);
                    setPlayerMode('exported');
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    effectivePlayerMode === 'exported'
                      ? 'bg-amber-500/20 text-amber-200 font-semibold'
                      : 'text-stone-400 hover:text-stone-100'
                  }`}
                >
                  Exported Video
                </button>
                <button
                  type="button"
                  onClick={() => setPlayerMode('sequence')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    effectivePlayerMode === 'sequence'
                      ? 'bg-amber-500/20 text-amber-200 font-semibold'
                      : 'text-stone-400 hover:text-stone-100'
                  }`}
                >
                  Preview Order
                </button>
              </div>
            )}

            <div
              title={usage.tooltip}
              className="hidden sm:block text-right tabular-nums leading-tight"
            >
              <div className="text-xs font-medium text-amber-200/90">{usage.formattedUsd}</div>
              <div className="text-[11px] text-stone-400">
                {usage.credits} {usage.credits === 1 ? 'credit' : 'credits'}
              </div>
            </div>
          </div>
        </div>

        {/* Video Stage */}
        <div
          className={`relative rounded-xl overflow-hidden bg-black border border-white/10 flex items-center justify-center ${
            isVertical ? 'min-h-[420px] max-h-[600px]' : 'aspect-video'
          }`}
        >
          {effectivePlayerMode === 'exported' && hasExportedVideo ? (
            <video
              key={`${project.renderedVideoUrl}_${project.renderVersion}`}
              src={resolvedRenderedFilmUrl}
              controls
              playsInline
              className={`w-full h-full ${isVertical ? 'max-h-[600px]' : ''} object-contain bg-black`}
            />
          ) : selectedFinalClips.length > 0 && currentSeqClip && currentSeqSrc ? (
            <video
              ref={seqVideoRef}
              key={`${currentSeqClip.clipId}_rev${currentSeqRevNum}`}
              src={currentSeqSrc}
              playsInline
              muted={isMutedSeq}
              onEnded={() => {
                if (previewIdx < selectedFinalClips.length - 1) {
                  setPreviewIdx((i) => i + 1);
                } else {
                  setIsPlayingSeq(false);
                  setPreviewIdx(0);
                }
              }}
              className={`w-full h-full ${isVertical ? 'max-h-[600px]' : ''} object-contain bg-black`}
            />
          ) : (
            <div className="w-full h-full min-h-[300px] flex flex-col items-center justify-center gap-4 p-8 text-center">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/12 border border-amber-400/25 flex items-center justify-center text-amber-300">
                <Film className="w-6 h-6" />
              </div>
              <div className="max-w-md space-y-1.5">
                <h3 className="text-lg font-semibold text-stone-100">
                  {readyClips.length === 0
                    ? 'No exported video yet'
                    : 'No scenes selected for final video'}
                </h3>
                <p className="text-xs sm:text-sm text-stone-400 leading-relaxed">
                  {readyClips.length === 0
                    ? 'Generate your scenes in Edit Scenes first, then choose their order and revisions to export the full introduction video here.'
                    : 'Check one or more ready scenes in the side panel to preview and export your full video.'}
                </p>
              </div>
              {readyClips.length === 0 ? (
                <button
                  type="button"
                  onClick={onOpenEditScenes}
                  className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Edit Scenes</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onSelectAllReadyClips}
                  className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>Select All Ready Scenes</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Sequence Preview Playback Bar */}
        {effectivePlayerMode === 'sequence' && currentSeqClip && currentSeqSrc && (
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={previewIdx === 0}
                onClick={() => setPreviewIdx((i) => Math.max(0, i - 1))}
                className="p-2 liquid-btn-dark disabled:opacity-35 cursor-pointer"
                aria-label="Previous scene"
              >
                <SkipBack className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setIsPlayingSeq((p) => !p)}
                className="px-4 py-2 text-xs font-semibold liquid-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isPlayingSeq ? (
                  <Pause className="w-3.5 h-3.5 text-amber-300" />
                ) : (
                  <Play className="w-3.5 h-3.5 text-amber-300" />
                )}
                <span>{isPlayingSeq ? 'Pause Preview' : 'Play Selected Sequence'}</span>
              </button>
              <button
                type="button"
                disabled={previewIdx >= selectedFinalClips.length - 1}
                onClick={() =>
                  setPreviewIdx((i) => Math.min(selectedFinalClips.length - 1, i + 1))
                }
                className="p-2 liquid-btn-dark disabled:opacity-35 cursor-pointer"
                aria-label="Next scene"
              >
                <SkipForward className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setIsMutedSeq((m) => !m)}
                className="p-2 liquid-btn-dark cursor-pointer"
                aria-label={isMutedSeq ? 'Unmute preview' : 'Mute preview'}
              >
                {isMutedSeq ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            </div>

            <p className="text-xs text-stone-300 truncate tabular-nums">
              Scene {previewIdx + 1} of {selectedFinalClips.length}: {currentSeqClip.title} · Rev{' '}
              {currentSeqRevNum}
            </p>
          </div>
        )}

        {/* Notice when scene selection, order, or revision changed since the last export */}
        {selectionChangedSinceExport && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200 bg-amber-500/10 border border-amber-400/25 rounded-xl px-4 py-2.5">
            <span>
              Scene selection, order, or revision changed since v{project.renderVersion}. Re-export
              to update the full video.
            </span>
            <button
              type="button"
              disabled={isRenderingFilm || selectedFinalClips.length === 0}
              onClick={() => void onRenderFullFilm()}
              className="text-xs font-semibold text-amber-300 hover:text-amber-100 underline cursor-pointer disabled:opacity-50"
            >
              Re-export now
            </button>
          </div>
        )}

        {/* Export & Share Actions Bar */}
        <div className="pt-4 border-t border-white/10 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={isRenderingFilm || selectedFinalClips.length === 0}
                onClick={() => void onRenderFullFilm()}
                className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-2 whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
              >
                {isRenderingFilm ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Film className="w-3.5 h-3.5" />
                )}
                <span>
                  {isRenderingFilm
                    ? 'Exporting Full Video...'
                    : project.renderedVideoUrl
                      ? `Re-export Full Video (v${project.renderVersion + 1})`
                      : `Export Full Video (${selectedFinalClips.length} ${
                          selectedFinalClips.length === 1 ? 'scene' : 'scenes'
                        })`}
                </span>
              </button>

              {project.renderedVideoUrl && (
                <>
                  <button
                    type="button"
                    disabled={isDownloadingFilm}
                    onClick={() => void onDownloadRenderedFilmMp4()}
                    className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
                  >
                    {isDownloadingFilm ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    <span>Download MP4</span>
                  </button>

                  {(driveConnected || canConnectDrive) && (
                    <button
                      type="button"
                      disabled={isSavingFilmToDrive}
                      onClick={() => void onSaveRenderedFilmToDrive()}
                      className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
                    >
                      {isSavingFilmToDrive ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <CloudUpload className="w-3.5 h-3.5" />
                      )}
                      <span>Save to Drive</span>
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={isPublishingFilm}
                    onClick={() => void onPublishToArchive()}
                    className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary text-amber-200 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50 cursor-pointer"
                  >
                    {isPublishingFilm ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Upload className="w-3.5 h-3.5" />
                    )}
                    <span>Publish to Saved Videos</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {project.renderedVideoUrl && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-200/90">
              <span className="inline-flex items-center gap-1.5 tabular-nums">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>
                  Exported v{project.renderVersion} ·{' '}
                  {formatDurationClock(project.renderedDurationSec || selectedDurationSec)}
                </span>
              </span>
              {renderedFilmDriveLink && (
                <a
                  href={renderedFilmDriveLink}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-amber-200 hover:underline"
                >
                  <span>Open in Drive</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>
          )}
        </div>
      </section>

      {/* SIDE TAB: Select, Reorder & Pick Revision per Scene for Final Video */}
      {sidePanelOpen ? (
        <aside
          aria-label="Final video scene selection, order, and revisions"
          className="w-full xl:w-[340px] shrink-0 liquid-glass p-4 sm:p-5 flex flex-col justify-between gap-4"
        >
          <div className="space-y-3.5 min-h-0 flex-1 flex flex-col">
            {/* Side Panel Header */}
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-white/10">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-stone-100">Final Video Scenes</h3>
                <p className="text-xs text-stone-400 mt-0.5 tabular-nums">
                  {selectedFinalClips.length}/{readyClips.length} selected ·{' '}
                  {formatDurationClock(selectedDurationSec)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSidePanelOpen(false)}
                title="Collapse side panel"
                className="p-1.5 rounded-lg text-stone-400 hover:text-stone-100 hover:bg-white/6 transition-colors cursor-pointer shrink-0"
              >
                <PanelRightClose className="w-4 h-4" />
              </button>
            </div>

            {/* Quick Bulk Controls */}
            {readyClips.length > 0 && (
              <div className="flex items-center justify-between gap-2 text-xs text-stone-400">
                <span>Drag or use arrows to reorder</span>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={onSelectAllReadyClips}
                    className="text-amber-300 hover:text-amber-200 font-medium cursor-pointer"
                  >
                    All
                  </button>
                  <span aria-hidden="true" className="text-stone-600">
                    /
                  </span>
                  <button
                    type="button"
                    onClick={onClearSelectedClips}
                    className="text-stone-400 hover:text-stone-200 cursor-pointer"
                  >
                    None
                  </button>
                </div>
              </div>
            )}

            {/* Ordered Scene Rows with Per-Scene Revision Picker */}
            {clips.length === 0 ? (
              <div className="py-8 text-center space-y-2 text-xs text-stone-400">
                <p>No scenes in this project yet.</p>
                <button
                  type="button"
                  onClick={onOpenEditScenes}
                  className="text-amber-300 hover:text-amber-200 font-semibold cursor-pointer"
                >
                  Open Edit Scenes to create Scene 1
                </button>
              </div>
            ) : (
              <div className="space-y-1.5 overflow-y-auto max-h-[480px] pr-0.5">
                {clips.map((clip, idx) => {
                  const isReady = clip.status === 'completed' && Boolean(clip.videoUrl);
                  const isIncluded = isReady && !excludedSet.has(clip.clipId);
                  const finalPos = finalPositionByClipId.get(clip.clipId);
                  const durSec = getChosenClipDurationSec(clip);
                  const revs = revisionsByClipId[clip.clipId] || [];
                  const chosenRevNum = getChosenRevNumForClip(clip);
                  const isDragOver = dragOverClipId === clip.clipId && draggedClipId !== clip.clipId;

                  return (
                    <div
                      key={clip.clipId}
                      draggable
                      onDragStart={() => setDraggedClipId(clip.clipId)}
                      onDragOver={(e) => {
                        e.preventDefault();
                        if (dragOverClipId !== clip.clipId) {
                          setDragOverClipId(clip.clipId);
                        }
                      }}
                      onDragLeave={() => {
                        if (dragOverClipId === clip.clipId) {
                          setDragOverClipId(null);
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        void handleDropOnClip(clip.clipId);
                      }}
                      onDragEnd={() => {
                        setDraggedClipId(null);
                        setDragOverClipId(null);
                      }}
                      className={`group flex items-center gap-2 px-2.5 py-2.5 rounded-xl border transition-colors ${
                        isDragOver
                          ? 'border-amber-400/70 bg-amber-500/12'
                          : isIncluded
                            ? 'border-white/12 bg-white/[0.04] hover:border-amber-300/35'
                            : 'border-white/6 bg-black/20 opacity-70 hover:opacity-100'
                      }`}
                    >
                      {/* Drag Handle */}
                      <span
                        title="Drag to reorder"
                        className="text-stone-500 hover:text-stone-300 cursor-grab active:cursor-grabbing shrink-0"
                      >
                        <GripVertical className="w-3.5 h-3.5" />
                      </span>

                      {/* Include Checkbox */}
                      <button
                        type="button"
                        disabled={!isReady}
                        onClick={() => onToggleIncludeClip(clip.clipId)}
                        aria-label={
                          isReady
                            ? `${isIncluded ? 'Exclude' : 'Include'} ${clip.title} in final video`
                            : `${clip.title} is not generated yet`
                        }
                        aria-pressed={isIncluded}
                        className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                          !isReady
                            ? 'border-white/10 bg-white/5 cursor-not-allowed opacity-40'
                            : isIncluded
                              ? 'border-amber-400 bg-amber-500/25 text-amber-200 cursor-pointer'
                              : 'border-white/25 bg-black/30 hover:border-amber-300/60 cursor-pointer'
                        }`}
                      >
                        {isIncluded && <Check className="w-3 h-3" />}
                      </button>

                      {/* Scene Title, Duration & Revision Selector */}
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[11px] font-mono tabular-nums text-amber-300/90 shrink-0">
                            {finalPos ? `#${finalPos}` : `—`}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              if (isIncluded && finalPos) {
                                setPlayerMode('sequence');
                                setPreviewIdx(finalPos - 1);
                              } else {
                                onOpenScenePrompt(clip.clipId);
                              }
                            }}
                            title={
                              isIncluded
                                ? `Preview "${clip.title}" (Rev ${chosenRevNum})`
                                : `Open "${clip.title}" in Prompt Studio`
                            }
                            className="text-xs font-medium text-stone-100 hover:text-amber-200 truncate text-left cursor-pointer"
                          >
                            {clip.title}
                          </button>
                        </div>

                        <div className="flex items-center gap-2 text-[11px] text-stone-400 tabular-nums min-w-0">
                          {isReady ? (
                            <>
                              <span className="shrink-0">{formatDurationClock(durSec)}</span>
                              {revs.length > 1 ? (
                                <select
                                  aria-label={`Select revision for ${clip.title}`}
                                  value={chosenRevNum}
                                  draggable={false}
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => {
                                    const nextRev = Number(e.target.value);
                                    if (!Number.isFinite(nextRev)) return;
                                    onSelectClipRevision(clip.clipId, nextRev);
                                    if (isIncluded && finalPos) {
                                      setPlayerMode('sequence');
                                      setPreviewIdx(finalPos - 1);
                                    }
                                  }}
                                  className="min-w-0 max-w-[140px] truncate bg-black/45 hover:bg-black/65 border border-white/15 hover:border-amber-400/45 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-amber-200 cursor-pointer focus:outline-none focus:border-amber-400"
                                >
                                  {revs.map((rev) => (
                                    <option
                                      key={rev.revision}
                                      value={rev.revision}
                                      className="bg-[#140709] text-stone-100"
                                    >
                                      Rev {rev.revision}
                                      {rev.isActive ? ' (Active)' : ''}
                                      {rev.kind === 'visual_edit'
                                        ? ' · Edit'
                                        : rev.kind === 'ai_edit'
                                          ? ' · AI Edit'
                                          : ''}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <span className="text-stone-500 shrink-0">Rev {chosenRevNum}</span>
                              )}
                            </>
                          ) : clip.status === 'generating' ? (
                            <span className="text-amber-300 truncate">Rendering...</span>
                          ) : clip.status === 'failed' ? (
                            <span className="text-red-300 truncate">Failed · Edit to retry</span>
                          ) : (
                            <span className="truncate">Draft · Generate in Edit Scenes</span>
                          )}
                        </div>
                      </div>

                      {/* Order Up / Down Controls */}
                      <div className="flex flex-col gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={idx === 0 || isReordering}
                          onClick={() => void handleMoveInList(clip.clipId, 'up')}
                          title="Move earlier"
                          className="p-0.5 rounded text-stone-400 hover:text-stone-100 hover:bg-white/10 disabled:opacity-25 cursor-pointer"
                          aria-label={`Move ${clip.title} up`}
                        >
                          <ArrowUp className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === clips.length - 1 || isReordering}
                          onClick={() => void handleMoveInList(clip.clipId, 'down')}
                          title="Move later"
                          className="p-0.5 rounded text-stone-400 hover:text-stone-100 hover:bg-white/10 disabled:opacity-25 cursor-pointer"
                          aria-label={`Move ${clip.title} down`}
                        >
                          <ArrowDown className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Side Panel Footer */}
          <div className="pt-3 border-t border-white/10 flex flex-col gap-2">
            <button
              type="button"
              disabled={isRenderingFilm || selectedFinalClips.length === 0}
              onClick={() => void onRenderFullFilm()}
              className="w-full px-4 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50 cursor-pointer"
            >
              {isRenderingFilm ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Film className="w-3.5 h-3.5" />
              )}
              <span>
                {isRenderingFilm
                  ? 'Exporting...'
                  : `Export ${selectedFinalClips.length} Selected ${
                      selectedFinalClips.length === 1 ? 'Scene' : 'Scenes'
                    }`}
              </span>
            </button>
            <button
              type="button"
              onClick={onOpenEditScenes}
              className="w-full px-4 py-2 text-xs font-medium liquid-btn-secondary inline-flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Layers className="w-3.5 h-3.5 text-amber-300" />
              <span>Edit Scenes</span>
            </button>
          </div>
        </aside>
      ) : (
        /* Collapsed Slim Side Tab */
        <button
          type="button"
          onClick={() => setSidePanelOpen(true)}
          title="Open scene selection and order panel"
          className="liquid-glass px-3 py-4 xl:w-12 shrink-0 flex xl:flex-col items-center justify-center gap-2.5 text-xs font-semibold text-amber-200 hover:border-amber-400/45 transition-colors cursor-pointer"
        >
          <PanelRightOpen className="w-4 h-4 text-amber-300 shrink-0" />
          <span className="xl:[writing-mode:vertical-rl] xl:rotate-180 whitespace-nowrap tabular-nums">
            Scenes ({selectedFinalClips.length}/{readyClips.length})
          </span>
        </button>
      )}

      {/* Edit Project Characters Modal (Admins / Core Admins) */}
      {showCharactersModal && isAdmin && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4">
          <div className="liquid-glass w-full max-w-2xl max-h-[88vh] flex flex-col overflow-hidden">
            <div className="p-5 border-b border-white/10 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-lg font-semibold text-stone-100">
                  Characters Needed for {project.title}
                </h3>
                <p className="text-xs text-stone-400 mt-0.5">
                  Select every character this project needs. Assigned contributors can generate
                  speaking &amp; listening loops only for these characters.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCharactersModal(false)}
                className="p-1.5 rounded-lg text-stone-400 hover:text-stone-100 hover:bg-white/6 cursor-pointer"
                aria-label="Close characters dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto flex-1">
              {characters.length === 0 ? (
                <div className="py-10 text-center space-y-2 text-xs text-stone-400">
                  <Users className="w-6 h-6 mx-auto text-stone-500" />
                  <p>No active characters in your catalog yet.</p>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  {characters.map((char) => {
                    const isSelected = draftCharacterIds.includes(char.charId);
                    const atLimit =
                      !isSelected && draftCharacterIds.length >= MAX_PROJECT_CHARACTERS;
                    return (
                      <button
                        key={char.charId}
                        type="button"
                        disabled={atLimit || isSavingProjectCharacters}
                        onClick={() => toggleDraftCharacter(char.charId)}
                        className={`flex items-center gap-2.5 p-2.5 rounded-xl border text-left transition-all cursor-pointer disabled:opacity-45 ${
                          isSelected
                            ? 'border-amber-400/80 bg-amber-500/15 ring-1 ring-amber-400/35'
                            : 'border-white/10 bg-white/[0.03] hover:border-amber-300/40'
                        }`}
                      >
                        <div className="w-10 h-10 rounded-lg holobox-pure-canvas overflow-hidden shrink-0 border border-amber-200/20">
                          <ResilientImage
                            src={char.imageUrl}
                            alt={char.name}
                            className="w-full h-full object-cover object-top"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-semibold text-stone-100 truncate">
                            {char.name}
                          </p>
                          <p className="text-[10px] text-stone-400 truncate">
                            {char.honorificRole}
                          </p>
                        </div>
                        <div
                          className={`w-4 h-4 rounded-md border flex items-center justify-center shrink-0 ${
                            isSelected
                              ? 'border-amber-400 bg-amber-400 text-[#1b0b0c]'
                              : 'border-white/25 bg-black/30'
                          }`}
                        >
                          {isSelected && <Check className="w-3 h-3 stroke-[2.5]" />}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-white/10 flex items-center justify-between gap-3">
              <span className="text-xs font-mono tabular-nums text-amber-300">
                {draftCharacterIds.length} selected
              </span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={isSavingProjectCharacters}
                  onClick={() => setShowCharactersModal(false)}
                  className="px-4 py-2 text-xs font-medium liquid-btn-secondary cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isSavingProjectCharacters}
                  onClick={() => void handleSaveProjectCharacters()}
                  className="px-5 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {isSavingProjectCharacters && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Save Characters</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
