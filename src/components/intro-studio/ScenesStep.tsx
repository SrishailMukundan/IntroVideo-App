import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CloudUpload,
  Copy,
  Download,
  ExternalLink,
  Film,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  SkipBack,
  SkipForward,
  Sparkles,
  Trash2,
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
  MAX_PROJECT_CLIPS,
  ProjectClip,
  resolveCharacterPoseBindings,
  VideoProject,
  VISUAL_PRESET_OPTIONS,
} from '../../types';
import { ResilientImage } from '../ResilientImage';

interface ScenesStepProps {
  project: VideoProject;
  clips: ProjectClip[];
  characters: CanonicalCharacter[];
  isAdmin: boolean;
  currentUserUid: string;
  resolvedVideoUrls: Record<string, string>;
  cancellingClipId: string | null;
  isAddingScene: boolean;
  isRenderingFilm: boolean;
  isDownloadingFilm: boolean;
  isSavingFilmToDrive: boolean;
  isPublishingFilm: boolean;
  renderedFilmDriveLink: string | null;
  driveConnected: boolean;
  canConnectDrive: boolean;
  onAddScene: () => Promise<void>;
  onOpenSceneCharacters: (clipId: string) => void;
  onOpenScenePrompt: (clipId: string) => void;
  onMoveScene: (clipId: string, direction: 'left' | 'right') => Promise<void>;
  onDuplicateScene: (clip: ProjectClip) => Promise<void>;
  onDeleteScene: (clip: ProjectClip) => Promise<void>;
  onCancelStuckClip: (clip: ProjectClip) => Promise<void>;
  onRenderFullFilm: () => Promise<void>;
  onDownloadRenderedFilmMp4: () => Promise<void>;
  onSaveRenderedFilmToDrive: () => Promise<void>;
  onPublishToArchive: () => Promise<void>;
  onOpenFullVideo?: () => void;
}

export const ScenesStep: React.FC<ScenesStepProps> = ({
  project,
  clips,
  characters,
  isAdmin,
  currentUserUid,
  resolvedVideoUrls,
  cancellingClipId,
  isAddingScene,
  isRenderingFilm,
  isDownloadingFilm,
  isSavingFilmToDrive,
  isPublishingFilm,
  renderedFilmDriveLink,
  driveConnected,
  canConnectDrive,
  onAddScene,
  onOpenSceneCharacters,
  onOpenScenePrompt,
  onMoveScene,
  onDuplicateScene,
  onDeleteScene,
  onCancelStuckClip,
  onRenderFullFilm,
  onDownloadRenderedFilmMp4,
  onSaveRenderedFilmToDrive,
  onPublishToArchive,
  onOpenFullVideo,
}) => {
  const [showAssembleModal, setShowAssembleModal] = useState(false);
  const [previewIdx, setPreviewIdx] = useState(0);
  const [isPlayingSeq, setIsPlayingSeq] = useState(false);
  const [isMutedSeq, setIsMutedSeq] = useState(false);
  const seqVideoRef = useRef<HTMLVideoElement | null>(null);
  const [deletingClipId, setDeletingClipId] = useState<string | null>(null);

  const readyClips = clips.filter((c) => c.status === 'completed' && Boolean(c.videoUrl));
  const readySec = readyClips.reduce((sum, c) => sum + getClipEffectiveDurationSec(c), 0);
  const targetSec = Math.max(30, project.targetDurationSec || 120);
  const pct = Math.min(100, Math.round((readySec / targetSec) * 100));
  const presetLabel =
    VISUAL_PRESET_OPTIONS.find((opt) => opt.value === project.visualPreset)?.label || 'Temple Cinema';
  const usage = getProjectUsageSummary(project, clips);

  const currentSeqClip = readyClips[previewIdx] || readyClips[0] || null;
  const currentSeqSrc = currentSeqClip
    ? resolvedVideoUrls[currentSeqClip.clipId] || currentSeqClip.videoUrl
    : '';

  useEffect(() => {
    if (previewIdx >= readyClips.length) {
      setPreviewIdx(0);
    }
  }, [previewIdx, readyClips.length]);

  useEffect(() => {
    const el = seqVideoRef.current;
    if (!el || !showAssembleModal || !currentSeqClip) return;
    el.playbackRate = currentSeqClip.playbackRate || 1;
    el.muted = isMutedSeq;
    if (isPlayingSeq) {
      void el.play().catch(() => setIsPlayingSeq(false));
    } else {
      el.pause();
    }
  }, [showAssembleModal, currentSeqClip, isPlayingSeq, isMutedSeq]);

  const handleSceneCardClick = (clip: ProjectClip) => {
    if (
      clip.characterPoseRefs.length === 0 &&
      clip.status === 'draft' &&
      !clip.scenePrompt.trim()
    ) {
      onOpenSceneCharacters(clip.clipId);
    } else {
      onOpenScenePrompt(clip.clipId);
    }
  };

  return (
    <div className="space-y-6">
      {/* Compact Project Header */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <h2 className="text-2xl sm:text-3xl font-semibold text-stone-100 tracking-tight truncate">
            {project.title}
          </h2>
          <p className="text-xs sm:text-sm text-stone-400">
            {clips.length} {clips.length === 1 ? 'scene' : 'scenes'} · {readyClips.length} ready ·{' '}
            {formatDurationClock(readySec)} / {formatDurationClock(targetSec)} · {presetLabel} ·{' '}
            {project.aspectRatio}
          </p>
          <div className="h-1.5 w-64 max-w-full rounded-full bg-white/8 overflow-hidden pt-0">
            <div
              className="h-full rounded-full bg-gradient-to-r from-amber-500 to-amber-300 transition-all"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <div
            title={usage.tooltip}
            className="text-right tabular-nums leading-tight pr-1"
          >
            <div className="text-xs font-medium text-amber-200/90">{usage.formattedUsd}</div>
            <div className="text-[11px] text-stone-400">
              {usage.credits} {usage.credits === 1 ? 'credit' : 'credits'}
            </div>
          </div>

          {readyClips.length > 0 && (
            <button
              type="button"
              onClick={() => {
                if (onOpenFullVideo) {
                  onOpenFullVideo();
                } else {
                  setPreviewIdx(0);
                  setIsPlayingSeq(false);
                  setShowAssembleModal(true);
                }
              }}
              className="px-4 py-2.5 text-xs font-semibold liquid-btn-secondary inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Film className="w-3.5 h-3.5 text-amber-300" />
              <span>Full Video &amp; Export ({readyClips.length})</span>
            </button>
          )}

          <button
            type="button"
            disabled={isAddingScene || clips.length >= MAX_PROJECT_CLIPS}
            onClick={() => void onAddScene()}
            className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-2 disabled:opacity-50 cursor-pointer"
          >
            {isAddingScene ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Plus className="w-3.5 h-3.5" />
            )}
            <span>New Scene</span>
          </button>
        </div>
      </div>

      {/* Scenes Grid */}
      {clips.length === 0 ? (
        <div className="liquid-glass p-12 text-center flex flex-col items-center gap-4">
          <div className="w-12 h-12 rounded-2xl bg-amber-500/12 border border-amber-400/25 flex items-center justify-center text-amber-300">
            <Sparkles className="w-6 h-6" />
          </div>
          <div className="max-w-md space-y-1">
            <h3 className="text-xl font-semibold text-stone-100">Start your first scene</h3>
            <p className="text-sm text-stone-400">
              Each scene lets you pick its characters and direct the shot in the Flow prompt studio.
            </p>
          </div>
          <button
            type="button"
            disabled={isAddingScene}
            onClick={() => void onAddScene()}
            className="px-5 py-2.5 text-sm font-semibold liquid-btn-primary inline-flex items-center gap-2 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Create Scene 1</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {clips.map((clip, index) => {
            const bindings = resolveCharacterPoseBindings(clip.characterPoseRefs, characters);
            const resolvedSrc = resolvedVideoUrls[clip.clipId] || clip.videoUrl;
            const canCancel = isAdmin || clip.createdByUid === currentUserUid;
            const statusText =
              clip.status === 'completed'
                ? 'Ready'
                : clip.status === 'generating'
                  ? 'Rendering...'
                  : clip.status === 'failed'
                    ? 'Failed'
                    : 'Draft';

            return (
              <div
                key={clip.clipId}
                className="liquid-glass overflow-hidden flex flex-col justify-between transition-all hover:border-amber-400/35"
              >
                {/* Visual Preview Area */}
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => handleSceneCardClick(clip)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleSceneCardClick(clip);
                    }
                  }}
                  className="relative aspect-video bg-[#0b0405] border-b border-white/8 overflow-hidden cursor-pointer group"
                >
                  {clip.status === 'completed' && resolvedSrc ? (
                    <>
                      <video
                        src={resolvedSrc}
                        muted
                        playsInline
                        preload="metadata"
                        className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-300"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-black/25 flex items-center justify-center opacity-85 group-hover:opacity-100 transition-opacity">
                        <div className="w-11 h-11 rounded-full bg-black/55 border border-amber-300/40 flex items-center justify-center text-amber-200 backdrop-blur-sm">
                          <Play className="w-4 h-4 ml-0.5" />
                        </div>
                      </div>
                    </>
                  ) : clip.status === 'generating' ? (
                    <div className="w-full h-full flex flex-col items-center justify-center gap-2.5 p-4 text-center">
                      <Loader2 className="w-7 h-7 text-amber-300 animate-spin" />
                      <p className="text-xs font-medium text-amber-100">Generating video clip...</p>
                      {canCancel && (
                        <button
                          type="button"
                          disabled={cancellingClipId === clip.clipId}
                          onClick={(e) => {
                            e.stopPropagation();
                            void onCancelStuckClip(clip);
                          }}
                          className="mt-1 px-3 py-1.5 text-xs font-medium liquid-btn-dark text-amber-200 inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>
                            {cancellingClipId === clip.clipId ? 'Cancelling...' : 'Cancel Render'}
                          </span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-4">
                      {bindings.length > 0 ? (
                        <div className="flex items-center -space-x-2">
                          {bindings.slice(0, 4).map((b) => (
                            <div
                              key={b.refKey}
                              className="w-12 h-12 rounded-full overflow-hidden border-2 border-[#180a0c] bg-stone-900"
                            >
                              <ResilientImage
                                src={b.imageUrl}
                                alt={b.name}
                                className="w-full h-full object-cover"
                              />
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="w-10 h-10 rounded-xl bg-white/5 border border-white/10 flex items-center justify-center text-stone-400">
                          <Users className="w-5 h-5" />
                        </div>
                      )}
                      <span className="text-xs text-stone-400">
                        {bindings.length === 0 && !clip.scenePrompt.trim()
                          ? 'Click to set cast or open Prompt Studio'
                          : 'Click to open Prompt Studio'}
                      </span>
                    </div>
                  )}

                  {/* Scene Index Corner Label */}
                  <div className="absolute top-2.5 left-3 text-[11px] font-semibold text-stone-100 bg-black/60 backdrop-blur-sm px-2.5 py-0.5 rounded-md">
                    Scene {index + 1}
                  </div>
                </div>

                {/* Scene Details & Actions */}
                <div className="p-4 flex-1 flex flex-col justify-between gap-4">
                  <div className="space-y-1.5">
                    <h3 className="text-base font-semibold text-stone-100 truncate">{clip.title}</h3>
                    <p className="text-xs text-stone-400">
                      {statusText} · {clip.duration}
                      {clip.revisionCount > 0 ? ` · Rev ${clip.revisionCount}` : ''}
                    </p>
                    <p className="text-xs text-stone-300/80 truncate">
                      {bindings.length > 0
                        ? bindings.map((b) => b.name).join(', ')
                        : 'No catalog characters (scene only)'}
                    </p>
                    {clip.status === 'failed' && clip.errorMessage && (
                      <p className="text-xs text-red-300/90 line-clamp-2 flex items-start gap-1 pt-0.5">
                        <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{clip.errorMessage}</span>
                      </p>
                    )}
                  </div>

                  {/* Direct Step Buttons + Compact Order Controls */}
                  <div className="space-y-2.5 pt-2 border-t border-white/8">
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenSceneCharacters(clip.clipId)}
                        className="px-3 py-2 text-xs font-medium liquid-btn-secondary inline-flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Users className="w-3.5 h-3.5 text-amber-300" />
                        <span>Characters ({bindings.length})</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenScenePrompt(clip.clipId)}
                        className="px-3 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        <span>Prompt Studio</span>
                      </button>
                    </div>

                    <div className="flex items-center justify-between text-stone-400">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={index === 0}
                          onClick={() => void onMoveScene(clip.clipId, 'left')}
                          title="Move earlier"
                          className="p-1.5 rounded-md hover:text-stone-100 hover:bg-white/6 disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowLeft className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={index === clips.length - 1}
                          onClick={() => void onMoveScene(clip.clipId, 'right')}
                          title="Move later"
                          className="p-1.5 rounded-md hover:text-stone-100 hover:bg-white/6 disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={clips.length >= MAX_PROJECT_CLIPS}
                          onClick={() => void onDuplicateScene(clip)}
                          title="Duplicate scene"
                          className="p-1.5 rounded-md hover:text-stone-100 hover:bg-white/6 disabled:opacity-30 cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={deletingClipId === clip.clipId || clips.length <= 1}
                          onClick={async () => {
                            setDeletingClipId(clip.clipId);
                            try {
                              await onDeleteScene(clip);
                            } finally {
                              setDeletingClipId(null);
                            }
                          }}
                          title={clips.length <= 1 ? 'At least one scene is required' : 'Delete scene'}
                          className="p-1.5 rounded-md hover:text-red-300 hover:bg-red-500/10 disabled:opacity-30 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}

          {/* Add Scene Card */}
          {clips.length < MAX_PROJECT_CLIPS && (
            <button
              type="button"
              disabled={isAddingScene}
              onClick={() => void onAddScene()}
              className="min-h-[260px] rounded-2xl border border-dashed border-amber-300/25 hover:border-amber-300/55 bg-white/[0.02] hover:bg-amber-500/[0.05] transition-all flex flex-col items-center justify-center gap-2.5 text-stone-300 hover:text-amber-200 cursor-pointer"
            >
              {isAddingScene ? (
                <Loader2 className="w-6 h-6 animate-spin text-amber-300" />
              ) : (
                <Plus className="w-6 h-6 text-amber-300" />
              )}
              <span className="text-sm font-semibold">Start New Scene</span>
              <span className="text-xs text-stone-400">
                Scene {clips.length + 1} of {MAX_PROJECT_CLIPS}
              </span>
            </button>
          )}
        </div>
      )}

      {/* Assemble & Export Full Film Modal */}
      {showAssembleModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
          <div className="liquid-glass w-full max-w-3xl max-h-[90vh] overflow-y-auto p-6 space-y-5">
            <div className="flex items-center justify-between pb-3 border-b border-white/10">
              <div>
                <h3 className="text-xl font-semibold text-stone-100">Assemble &amp; Export Film</h3>
                <p className="text-xs text-stone-400 mt-0.5">
                  {readyClips.length} ready {readyClips.length === 1 ? 'scene' : 'scenes'} ·{' '}
                  {formatDurationClock(readySec)} total
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsPlayingSeq(false);
                  setShowAssembleModal(false);
                }}
                className="p-1.5 rounded-lg text-stone-400 hover:text-stone-100 hover:bg-white/6 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Sequential Preview Player */}
            {currentSeqClip && currentSeqSrc && (
              <div className="space-y-3">
                <div className="relative rounded-xl overflow-hidden bg-black aspect-video border border-white/10">
                  <video
                    ref={seqVideoRef}
                    key={currentSeqClip.clipId}
                    src={currentSeqSrc}
                    playsInline
                    muted={isMutedSeq}
                    onEnded={() => {
                      if (previewIdx < readyClips.length - 1) {
                        setPreviewIdx((i) => i + 1);
                      } else {
                        setIsPlayingSeq(false);
                        setPreviewIdx(0);
                      }
                    }}
                    className="w-full h-full object-contain"
                  />
                </div>

                <div className="flex items-center justify-between gap-3">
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
                      className="px-4 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      {isPlayingSeq ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                      <span>{isPlayingSeq ? 'Pause' : 'Play Sequence'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={previewIdx >= readyClips.length - 1}
                      onClick={() => setPreviewIdx((i) => Math.min(readyClips.length - 1, i + 1))}
                      className="p-2 liquid-btn-dark disabled:opacity-35 cursor-pointer"
                      aria-label="Next scene"
                    >
                      <SkipForward className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsMutedSeq((m) => !m)}
                      className="p-2 liquid-btn-dark cursor-pointer"
                      aria-label={isMutedSeq ? 'Unmute' : 'Mute'}
                    >
                      {isMutedSeq ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                    </button>
                  </div>

                  <p className="text-xs text-stone-300 truncate">
                    Playing {previewIdx + 1}/{readyClips.length}: {currentSeqClip.title}
                  </p>
                </div>
              </div>
            )}

            {/* Stitch & Export Actions */}
            <div className="pt-4 border-t border-white/10 space-y-4">
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={isRenderingFilm || readyClips.length === 0}
                  onClick={() => void onRenderFullFilm()}
                  className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-2 disabled:opacity-50 cursor-pointer"
                >
                  {isRenderingFilm ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Film className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {isRenderingFilm
                      ? 'Rendering Full Film...'
                      : project.renderedVideoUrl
                        ? `Re-render Full Film (v${project.renderVersion + 1})`
                        : 'Render Full Film'}
                  </span>
                </button>

                {project.renderedVideoUrl && (
                  <>
                    <button
                      type="button"
                      disabled={isDownloadingFilm}
                      onClick={() => void onDownloadRenderedFilmMp4()}
                      className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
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
                        className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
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
                      className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary text-amber-200 inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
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

              {project.renderedVideoUrl && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-200/90 bg-emerald-500/10 border border-emerald-400/25 rounded-xl px-4 py-2.5">
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    Full film v{project.renderVersion} ready (
                    {formatDurationClock(project.renderedDurationSec || readySec)})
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
          </div>
        </div>
      )}
    </div>
  );
};
