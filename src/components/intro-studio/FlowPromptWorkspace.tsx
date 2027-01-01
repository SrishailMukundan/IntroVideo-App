import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUp,
  Check,
  Clock,
  CloudUpload,
  CopyPlus,
  Download,
  ExternalLink,
  FileText,
  History,
  ImagePlus,
  Loader2,
  MessageSquare,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Scissors,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import {
  CanonicalCharacter,
  ClipPlaybackRate,
  ClipTransition,
  estimateClipDurationFromPrompt,
  formatExactDuration,
  getVideoCreditCost,
  getVideoModelOption,
  HOLOBOX_SHADOW_OPTIONS,
  HoloBoxShadowMode,
  MAX_CLIP_DURATION_SEC,
  MAX_PROJECT_CLIPS,
  MIN_CLIP_DURATION_SEC,
  parseDurationSeconds,
  ProjectClip,
  resolveCharacterPoseBindings,
  ShortClipDuration,
  VIDEO_MODEL_OPTIONS,
  VideoModelTier,
  VideoProject,
} from '../../types';
import { ResilientImage } from '../ResilientImage';
import {
  AiClipDurationEstimate,
  ClipRevisionEntry,
  compressReferenceImageFile,
  FlowAgentMessage,
  FlowAgentSceneIdea,
  FlowReferenceImage,
  MAX_FLOW_REFERENCE_IMAGES,
} from './types';

export interface QuickVisualEditParams {
  trimStartSec: number;
  trimEndSec: number;
  playbackRate: number;
  volume: number;
  brightness: number;
  contrast: number;
  saturation: number;
  zoomPct: number;
  offsetY: number;
  cleanWhiteBg: boolean;
  makeSeamlessLoop: boolean;
}

const INITIAL_DRAFT_STARTERS = [
  'Warm golden-hour temple courtyard welcome shot',
  'Plan the next 3 scenes for this project',
];

const REFINE_TEXT_STARTERS = [
  'Make lighting warmer golden morning',
  'Bring camera slightly closer',
  'Slow down the motion for calm pacing',
];

interface FlowPromptWorkspaceProps {
  project: VideoProject;
  clips: ProjectClip[];
  activeClip: ProjectClip;
  activeCharacters: CanonicalCharacter[];
  // Active clip state
  sceneTitle: string;
  scenePrompt: string;
  selectedPoseRefs: string[];
  duration: ShortClipDuration;
  modelTier: VideoModelTier;
  holoboxShadowMode: HoloBoxShadowMode;
  trimStartSec: number;
  trimEndSec: number;
  playbackRate: ClipPlaybackRate;
  volume: number;
  transition: ClipTransition;
  captionText: string;
  referenceImages: FlowReferenceImage[];
  // Playback, Revisions & Drive
  resolvedVideoUrl: string;
  clipDriveLink: string | null;
  revisions?: ClipRevisionEntry[];
  selectedRevision?: ClipRevisionEntry | null;
  isRestoringRevision?: boolean;
  isSavingRevisionAsScene?: boolean;
  driveConnected: boolean;
  canConnectDrive: boolean;
  canCancelClip: boolean;
  // Operation flags
  isGenerating: boolean;
  isReprompting: boolean;
  isApplyingQuickEdit: boolean;
  generationPhaseText: string;
  generationElapsedSec: number;
  isSavingEdits: boolean;
  isSavingClipToDrive: boolean;
  isCancellingClip: boolean;
  // Level 1 AI Exact-Text Architect Conversation
  agentMessages: FlowAgentMessage[];
  aiDurationEstimate?: AiClipDurationEstimate | null;
  isAgentThinking: boolean;
  // Setters & handlers
  onChangeSceneTitle: (val: string) => void;
  onChangeScenePrompt: (val: string) => void;
  onChangeDuration: (val: ShortClipDuration) => void;
  onChangeModelTier: (val: VideoModelTier) => void;
  onChangeHoloBoxShadowMode: (val: HoloBoxShadowMode) => void;
  onChangeTrimStart: (val: number) => void;
  onChangeTrimEnd: (val: number) => void;
  onChangePlaybackRate: (val: ClipPlaybackRate) => void;
  onChangeVolume: (val: number) => void;
  onChangeTransition: (val: ClipTransition) => void;
  onChangeCaptionText: (val: string) => void;
  onAddReferenceImages: (imgs: FlowReferenceImage[]) => void;
  onRemoveReferenceImage: (id: string) => void;
  onRemovePoseRef?: (refKey: string) => void;
  onSelectClip: (clipId: string) => void;
  onSelectRevision?: (revNum: number) => void;
  onSetActiveRevision?: (rev: ClipRevisionEntry) => Promise<void>;
  onSaveRevisionAsNewScene?: (rev?: ClipRevisionEntry | null) => Promise<void>;
  onManageCharacters: () => void;
  onGenerateVideo: (override?: {
    title?: string;
    prompt?: string;
    duration?: ShortClipDuration;
  }) => Promise<void>;
  onApplyQuickVisualEdit: (params: QuickVisualEditParams) => Promise<void>;
  onCancelClip: () => Promise<void>;
  onSaveClipEdits: () => Promise<void>;
  onDownloadClipMp4: () => Promise<void>;
  onSaveClipToDrive: () => Promise<void>;
  onSendToAgent: (text: string) => Promise<void>;
  onClearAgentHistory: () => void;
  onAddSceneFromIdea: (idea: FlowAgentSceneIdea) => Promise<void>;
  onOpenInEditing?: () => void;
}

export const FlowPromptWorkspace: React.FC<FlowPromptWorkspaceProps> = ({
  project,
  clips,
  activeClip,
  activeCharacters,
  sceneTitle,
  scenePrompt,
  selectedPoseRefs,
  duration,
  modelTier,
  holoboxShadowMode,
  referenceImages,
  resolvedVideoUrl,
  clipDriveLink,
  revisions = [],
  selectedRevision = null,
  isRestoringRevision = false,
  isSavingRevisionAsScene = false,
  driveConnected,
  canConnectDrive,
  canCancelClip,
  isGenerating,
  isReprompting,
  isApplyingQuickEdit,
  generationPhaseText,
  generationElapsedSec,
  isSavingClipToDrive,
  isCancellingClip,
  agentMessages,
  aiDurationEstimate = null,
  isAgentThinking,
  onChangeSceneTitle,
  onChangeScenePrompt,
  onChangeDuration,
  onChangeModelTier,
  onChangeHoloBoxShadowMode,
  onAddReferenceImages,
  onRemoveReferenceImage,
  onRemovePoseRef,
  onSelectClip,
  onSelectRevision,
  onSetActiveRevision,
  onSaveRevisionAsNewScene,
  onManageCharacters,
  onGenerateVideo,
  onCancelClip,
  onDownloadClipMp4,
  onSaveClipToDrive,
  onSendToAgent,
  onClearAgentHistory,
  onAddSceneFromIdea,
  onOpenInEditing,
}) => {
  const [promptInput, setPromptInput] = useState('');
  const [imageUploadError, setImageUploadError] = useState('');
  const [addingIdeaKey, setAddingIdeaKey] = useState<string | null>(null);
  const [blueprintJustUpdated, setBlueprintJustUpdated] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const threadScrollRef = useRef<HTMLDivElement | null>(null);
  const lastAssistantMsgIdRef = useRef<string | null>(null);

  const hasVideo = Boolean(
    (activeClip.status === 'completed' && resolvedVideoUrl) ||
      (selectedRevision && resolvedVideoUrl)
  );
  const isViewingPastRevision = Boolean(selectedRevision && !selectedRevision.isActive);
  const isBusyRendering =
    isGenerating || isReprompting || isApplyingQuickEdit || activeClip.status === 'generating';
  const isHoloBoxWhite = project.visualPreset === 'holobox_pure_white';
  const activeModelOption = useMemo(() => getVideoModelOption(modelTier), [modelTier]);
  const currentDurationSec = useMemo(() => parseDurationSeconds(duration), [duration]);
  const estimatedRenderCredits = useMemo(
    () => getVideoCreditCost(duration, modelTier),
    [duration, modelTier]
  );

  const selectedBindings = useMemo(
    () => resolveCharacterPoseBindings(selectedPoseRefs, activeCharacters),
    [selectedPoseRefs, activeCharacters]
  );

  const trimmedExactText = scenePrompt.trim();
  const hasExactText = trimmedExactText.length > 0;
  const canGenerateFromExactText = trimmedExactText.length >= 8 && !isBusyRendering && !isAgentThinking;

  const clipTimeEstimate = useMemo(() => {
    if (
      aiDurationEstimate &&
      trimmedExactText &&
      aiDurationEstimate.forPrompt.trim() === trimmedExactText
    ) {
      const clamped = Math.max(
        MIN_CLIP_DURATION_SEC,
        Math.min(MAX_CLIP_DURATION_SEC, Math.round(aiDurationEstimate.seconds))
      );
      return {
        seconds: clamped,
        duration: formatExactDuration(clamped),
        reason: aiDurationEstimate.reason || 'Estimated from scene pacing',
      };
    }
    return estimateClipDurationFromPrompt(trimmedExactText);
  }, [aiDurationEstimate, trimmedExactText]);

  const isExactEstimateMatched = currentDurationSec === clipTimeEstimate.seconds;

  // Reset Level 1 input when switching scenes
  useEffect(() => {
    setPromptInput('');
    lastAssistantMsgIdRef.current = null;
    setBlueprintJustUpdated(false);
  }, [activeClip.clipId]);

  // Keep conversation scrolled to latest reply & briefly highlight Level 2 box when updated
  useEffect(() => {
    if (threadScrollRef.current) {
      threadScrollRef.current.scrollTop = threadScrollRef.current.scrollHeight;
    }
    const lastMsg = agentMessages[agentMessages.length - 1];
    if (
      lastMsg &&
      lastMsg.role === 'assistant' &&
      lastMsg.suggestedPrompt &&
      lastMsg.id !== lastAssistantMsgIdRef.current
    ) {
      lastAssistantMsgIdRef.current = lastMsg.id;
      setBlueprintJustUpdated(true);
      const timer = window.setTimeout(() => setBlueprintJustUpdated(false), 1800);
      return () => window.clearTimeout(timer);
    }
  }, [agentMessages, isAgentThinking]);

  const handleImageFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    setImageUploadError('');
    const remainingSlots = Math.max(0, MAX_FLOW_REFERENCE_IMAGES - referenceImages.length);
    if (remainingSlots === 0) {
      setImageUploadError(`Maximum ${MAX_FLOW_REFERENCE_IMAGES} reference images per scene.`);
      return;
    }

    const added: FlowReferenceImage[] = [];
    for (const file of files.slice(0, remainingSlots)) {
      try {
        const dataUrl = await compressReferenceImageFile(file);
        const cleanLabel = file.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'Reference';
        added.push({
          id: `ref_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          dataUrl,
          label: cleanLabel,
        });
      } catch (err) {
        setImageUploadError(err instanceof Error ? err.message : 'Could not load image.');
      }
    }

    if (added.length > 0) {
      onAddReferenceImages(added);
    }
  };

  const handleSubmitLevel1 = async (customText?: string) => {
    const text = (customText ?? promptInput).trim();
    if (!text || isAgentThinking || isBusyRendering) return;
    if (!customText) setPromptInput('');
    await onSendToAgent(text);
  };

  const starterChips = hasExactText ? REFINE_TEXT_STARTERS : INITIAL_DRAFT_STARTERS;

  return (
    <div className="max-w-6xl mx-auto flex flex-col gap-3.5">
      {/* Compact Top Scene Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 px-1">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <select
            value={activeClip.clipId}
            onChange={(e) => onSelectClip(e.target.value)}
            aria-label="Switch scene"
            className="px-3 py-1.5 text-xs font-medium liquid-input max-w-[190px] shrink-0"
          >
            {clips.map((c, idx) => (
              <option key={c.clipId} value={c.clipId} className="bg-[#140709] text-stone-100">
                Scene {idx + 1}: {c.title}
              </option>
            ))}
          </select>

          <input
            type="text"
            value={sceneTitle}
            maxLength={120}
            onChange={(e) => onChangeSceneTitle(e.target.value)}
            placeholder="Scene title..."
            className="min-w-0 flex-1 px-3.5 py-1.5 text-sm sm:text-base font-semibold text-stone-100 liquid-input transition-colors"
          />
        </div>
      </div>

      {/* CINEMATIC VIDEO STAGE */}
      <div className="liquid-glass min-h-[250px] sm:min-h-[290px] flex flex-col overflow-hidden">
        <div className="flex-1 relative bg-[#080203] flex items-center justify-center p-4 overflow-hidden">
          {isBusyRendering ? (
            <div className="text-center space-y-3 max-w-md px-4">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-500/12 border border-amber-400/30 flex items-center justify-center">
                <Loader2 className="w-7 h-7 text-amber-300 animate-spin" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-semibold text-stone-100">
                  {generationPhaseText || 'Generating video from your exact text...'}
                </h3>
                <p className="text-xs text-stone-400 tabular-nums">
                  {generationElapsedSec > 0 ? `Elapsed: ${generationElapsedSec}s · ` : ''}
                  {duration} · {project.aspectRatio} · {activeModelOption.shortLabel}
                </p>
              </div>
              {canCancelClip && !isApplyingQuickEdit && (
                <button
                  type="button"
                  disabled={isCancellingClip}
                  onClick={() => void onCancelClip()}
                  className="px-4 py-1.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{isCancellingClip ? 'Cancelling...' : 'Cancel Render'}</span>
                </button>
              )}
            </div>
          ) : hasVideo ? (
            <video
              key={`${activeClip.clipId}_${selectedRevision?.revision ?? activeClip.revisionCount}_${resolvedVideoUrl}`}
              src={resolvedVideoUrl}
              controls
              playsInline
              className={`max-h-[380px] max-w-full rounded-lg shadow-2xl ${
                project.aspectRatio === '9:16' ? 'h-full w-auto' : 'w-full h-full object-contain'
              }`}
            />
          ) : (
            <div className="text-center space-y-3.5 max-w-lg px-4">
              {selectedBindings.length > 0 ? (
                <div className="flex items-center justify-center gap-3 flex-wrap">
                  {selectedBindings.map((b) => (
                    <div key={b.refKey} className="flex flex-col items-center gap-1.5">
                      <div className="w-18 h-18 sm:w-20 sm:h-20 rounded-xl overflow-hidden border border-amber-400/25 bg-[#120709]">
                        <ResilientImage
                          src={b.imageUrl}
                          alt={b.name}
                          className="w-full h-full object-contain"
                        />
                      </div>
                      <span className="text-xs text-stone-300 font-medium max-w-[100px] truncate">
                        {b.name}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="w-11 h-11 mx-auto rounded-xl bg-white/5 border border-white/10 flex items-center justify-center text-amber-300">
                  <FileText className="w-5 h-5" />
                </div>
              )}

              <div className="space-y-1">
                <p className="text-sm font-medium text-stone-200">
                  {hasExactText
                    ? 'Exact generation text is ready'
                    : selectedBindings.length > 0
                      ? 'Draft your exact text below'
                      : 'Draft your exact text below (no catalog characters)'}
                </p>
                <p className="text-xs text-stone-400 leading-relaxed">
                  {hasExactText
                    ? 'Keep refining the text back and forth, or click Generate Video whenever ready.'
                    : 'Describe what you want to draft the exact video generation text, refine it until every detail matches, then generate.'}
                </p>
              </div>

              {activeClip.status === 'failed' && activeClip.errorMessage && (
                <div className="p-3 liquid-banner-err text-xs text-left flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <span>{activeClip.errorMessage}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Slim Stage Footer Bar (shown when video is ready) */}
        {hasVideo && !isBusyRendering && (
          <div className="px-4 py-2.5 border-t border-white/8 bg-black/35 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              {revisions.length > 0 && onSelectRevision ? (
                <div className="inline-flex items-center gap-1.5">
                  <History className="w-3.5 h-3.5 text-stone-400 shrink-0" />
                  <select
                    value={selectedRevision?.revision ?? revisions[0].revision}
                    onChange={(e) => onSelectRevision(Number(e.target.value))}
                    aria-label="Select clip revision"
                    className="px-2.5 py-1 text-xs font-medium liquid-input max-w-[240px] cursor-pointer"
                  >
                    {revisions.map((rev) => {
                      const kindLabel =
                        rev.kind === 'ai_edit'
                          ? 'AI edit'
                          : rev.kind === 'visual_edit'
                            ? 'Visual edit'
                            : rev.kind === 'generated'
                              ? 'Initial'
                              : '';
                      const shortNote = rev.note
                        ? rev.note.length > 26
                          ? `${rev.note.slice(0, 26)}…`
                          : rev.note
                        : '';
                      const parts = [
                        `Rev ${rev.revision}`,
                        rev.isActive ? 'Active' : '',
                        kindLabel,
                      ].filter(Boolean);
                      const label = `${parts.join(' · ')}${shortNote ? ` — ${shortNote}` : ''}`;
                      return (
                        <option
                          key={rev.revision}
                          value={rev.revision}
                          className="bg-[#140709] text-stone-100"
                        >
                          {label}
                        </option>
                      );
                    })}
                  </select>
                </div>
              ) : (
                <span className="text-stone-400">Rev {activeClip.revisionCount || 1}</span>
              )}

              {isViewingPastRevision && selectedRevision && onSetActiveRevision && (
                <button
                  type="button"
                  disabled={isRestoringRevision || isSavingRevisionAsScene || isBusyRendering}
                  onClick={() => void onSetActiveRevision(selectedRevision)}
                  className="px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-amber-200 text-xs font-medium inline-flex items-center gap-1 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  {isRestoringRevision ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Check className="w-3 h-3" />
                  )}
                  <span>{isRestoringRevision ? 'Setting...' : 'Set Active'}</span>
                </button>
              )}

              {onSaveRevisionAsNewScene && (
                <button
                  type="button"
                  disabled={
                    isSavingRevisionAsScene ||
                    isRestoringRevision ||
                    isBusyRendering ||
                    clips.length >= MAX_PROJECT_CLIPS
                  }
                  title={
                    clips.length >= MAX_PROJECT_CLIPS
                      ? `Maximum of ${MAX_PROJECT_CLIPS} scenes per project reached`
                      : `Save Rev ${selectedRevision?.revision ?? activeClip.revisionCount ?? 1} as a new scene in this project`
                  }
                  onClick={() => void onSaveRevisionAsNewScene(selectedRevision)}
                  className="px-2.5 py-1 rounded-lg bg-white/6 hover:bg-white/12 border border-white/10 text-stone-200 text-xs font-medium inline-flex items-center gap-1 disabled:opacity-50 transition-colors cursor-pointer"
                >
                  {isSavingRevisionAsScene ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <CopyPlus className="w-3 h-3 text-amber-300" />
                  )}
                  <span>{isSavingRevisionAsScene ? 'Saving...' : 'Save as Scene'}</span>
                </button>
              )}

              {onOpenInEditing && (
                <button
                  type="button"
                  onClick={onOpenInEditing}
                  className="px-2.5 py-1 rounded-lg bg-amber-500/12 hover:bg-amber-500/20 border border-amber-400/30 text-amber-200 text-xs font-medium inline-flex items-center gap-1 transition-colors cursor-pointer"
                >
                  <Scissors className="w-3 h-3" />
                  <span>Open in Editing</span>
                </button>
              )}

              <span className="text-stone-400 tabular-nums">
                {(selectedRevision?.durationSec || activeClip.durationSec).toFixed(1)}s ·{' '}
                {project.aspectRatio}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void onDownloadClipMp4()}
                className="px-3 py-1.5 rounded-lg bg-white/6 hover:bg-white/12 text-stone-200 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>MP4</span>
              </button>

              {clipDriveLink ? (
                <a
                  href={clipDriveLink}
                  target="_blank"
                  rel="noreferrer"
                  className="px-3 py-1.5 rounded-lg bg-emerald-500/15 text-emerald-200 inline-flex items-center gap-1.5 hover:bg-emerald-500/25"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>In Drive</span>
                </a>
              ) : (
                (driveConnected || canConnectDrive) && (
                  <button
                    type="button"
                    disabled={isSavingClipToDrive}
                    onClick={() => void onSaveClipToDrive()}
                    className="px-3 py-1.5 rounded-lg bg-white/6 hover:bg-white/12 text-stone-200 inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                  >
                    {isSavingClipToDrive ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <CloudUpload className="w-3.5 h-3.5" />
                    )}
                    <span>Save to Drive</span>
                  </button>
                )
              )}
            </div>
          </div>
        )}
      </div>

      {imageUploadError && (
        <div className="px-4 py-2 liquid-banner-err text-xs flex items-center justify-between gap-2">
          <span>{imageUploadError}</span>
          <button
            type="button"
            onClick={() => setImageUploadError('')}
            className="text-stone-300 hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* TWO-LEVEL EXACT-TEXT WORKSPACE: LEVEL 1 (DESCRIBE & REFINE) -> LEVEL 2 (EXACT TEXT & GENERATE) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-stretch">
        {/* =============================================================== */}
        {/* LEVEL 1: DESCRIBE & REFINE WITH AI                              */}
        {/* =============================================================== */}
        <section className="lg:col-span-6 liquid-glass p-4 flex flex-col gap-3 border border-white/10">
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-white/8">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-6 h-6 rounded-md bg-amber-500/18 border border-amber-400/35 text-amber-200 text-xs font-bold flex items-center justify-center shrink-0 tabular-nums">
                1
              </div>
              <h3 className="text-sm font-semibold text-stone-100 flex items-center gap-1.5 min-w-0">
                <MessageSquare className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                <span>Describe &amp; Refine Text</span>
              </h3>
            </div>

            {agentMessages.length > 0 && (
              <button
                type="button"
                onClick={onClearAgentHistory}
                className="text-[11px] text-stone-400 hover:text-stone-200 inline-flex items-center gap-1 shrink-0 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Clear</span>
              </button>
            )}
          </div>

          {/* Back-and-forth Conversation History */}
          <div
            ref={threadScrollRef}
            className="flex-1 min-h-[150px] max-h-[300px] overflow-y-auto space-y-2.5 pr-1"
          >
            {agentMessages.length === 0 && !isAgentThinking ? (
              <div className="h-full flex flex-col justify-center gap-2.5 py-3 px-1">
                <p className="text-xs text-stone-400 leading-relaxed">
                  {hasExactText
                    ? 'Your scene already has exact generation text on the right. Ask for any adjustment below — only the changes you request will be updated.'
                    : 'Start by describing your shot in plain English. The AI will write the exact generation text on the right without spending video credits.'}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {starterChips.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      disabled={isAgentThinking || isBusyRendering}
                      onClick={() => void handleSubmitLevel1(chip)}
                      className="px-2.5 py-1.5 text-[11px] text-stone-300 hover:text-amber-200 rounded-md bg-white/[0.04] hover:bg-amber-500/12 border border-white/8 transition-colors disabled:opacity-40 cursor-pointer text-left"
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                {agentMessages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex flex-col gap-1.5 ${
                      msg.role === 'user' ? 'items-end' : 'items-start'
                    }`}
                  >
                    <div
                      className={`max-w-[92%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed ${
                        msg.role === 'user'
                          ? 'bg-amber-500/16 border border-amber-400/30 text-stone-100'
                          : msg.isError
                            ? 'bg-red-950/50 border border-red-400/35 text-red-200'
                            : 'bg-white/[0.05] border border-white/10 text-stone-200'
                      }`}
                    >
                      <p className="whitespace-pre-wrap">{msg.content}</p>

                      {msg.changesMade && msg.changesMade.length > 0 && (
                        <ul className="mt-2 pt-2 border-t border-white/10 space-y-1 text-[11px] text-stone-300">
                          {msg.changesMade.map((item, idx) => (
                            <li key={idx} className="flex items-start gap-1.5">
                              <Check className="w-3 h-3 text-amber-300 shrink-0 mt-0.5" />
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>
                      )}

                      {msg.actionNote && (
                        <p className="mt-1.5 text-[11px] text-amber-300/90 font-medium">
                          {msg.actionNote}
                        </p>
                      )}
                    </div>

                    {/* Actionable Scene Ideas when user explicitly asks to plan multiple scenes */}
                    {msg.role === 'assistant' && msg.sceneIdeas && msg.sceneIdeas.length > 0 && (
                      <div className="w-full grid grid-cols-1 gap-2">
                        {msg.sceneIdeas.map((idea, i) => {
                          const key = `${msg.id}_${i}`;
                          return (
                            <div
                              key={key}
                              className="rounded-xl bg-black/35 border border-white/10 p-2.5 flex items-start justify-between gap-2 text-xs"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <p className="font-semibold text-stone-100 truncate">
                                  {idea.title} · {idea.duration}
                                </p>
                                <p className="text-[11px] text-stone-400 line-clamp-2">
                                  {idea.prompt}
                                </p>
                              </div>
                              <button
                                type="button"
                                disabled={addingIdeaKey === key || clips.length >= MAX_PROJECT_CLIPS}
                                onClick={async () => {
                                  setAddingIdeaKey(key);
                                  try {
                                    await onAddSceneFromIdea(idea);
                                  } finally {
                                    setAddingIdeaKey(null);
                                  }
                                }}
                                className="px-2.5 py-1.5 text-[11px] font-medium liquid-btn-secondary inline-flex items-center gap-1 shrink-0 disabled:opacity-45 cursor-pointer"
                              >
                                {addingIdeaKey === key ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Plus className="w-3 h-3 text-amber-300" />
                                )}
                                <span>Add Scene</span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}

                {isAgentThinking && (
                  <div className="inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-white/[0.04] border border-white/8 text-xs text-stone-300">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300" />
                    <span>
                      {hasExactText
                        ? 'Updating exact generation text...'
                        : 'Drafting exact generation text...'}
                    </span>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Level 1 Message Composer */}
          <div className="space-y-2.5 pt-2 border-t border-white/8">
            <textarea
              rows={4}
              value={promptInput}
              disabled={isAgentThinking || isBusyRendering}
              onChange={(e) => setPromptInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmitLevel1();
                }
              }}
              placeholder={
                hasExactText
                  ? 'Request a specific change to the exact text (e.g., "change the second sentence to...", "make the light sunset", "zoom in closer")...'
                  : 'Describe what you want in this video (setting, exact spoken lines, action, camera, mood)...'
              }
              className="w-full min-h-[108px] max-h-[240px] px-4 py-3 text-sm text-stone-100 placeholder:text-stone-500 liquid-input rounded-xl resize-y leading-relaxed disabled:opacity-50"
            />

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-stone-500">
                Verifies Temple Guidelines &amp; updates exact text · 0 video credits
              </span>

              <button
                type="button"
                disabled={isAgentThinking || isBusyRendering || !promptInput.trim()}
                onClick={() => void handleSubmitLevel1()}
                className="px-4 py-2 text-xs font-semibold liquid-btn-secondary border border-amber-400/35 text-amber-100 hover:bg-amber-500/15 inline-flex items-center gap-1.5 disabled:opacity-45 cursor-pointer"
              >
                {isAgentThinking ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300" />
                ) : (
                  <ArrowUp className="w-3.5 h-3.5 text-amber-300" />
                )}
                <span>
                  {isAgentThinking
                    ? 'Verifying & Updating...'
                    : hasExactText
                      ? 'Update Exact Text'
                      : 'Draft Exact Text'}
                </span>
              </button>
            </div>
          </div>
        </section>

        {/* =============================================================== */}
        {/* LEVEL 2: READ-ONLY EXACT VIDEO GENERATION TEXT -> GENERATE      */}
        {/* =============================================================== */}
        <section
          className={`lg:col-span-6 liquid-glass-warm p-4 flex flex-col gap-3 border transition-colors duration-500 ${
            blueprintJustUpdated
              ? 'border-amber-300/75 ring-1 ring-amber-300/40'
              : 'border-amber-300/25'
          }`}
        >
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-white/10">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-6 h-6 rounded-md bg-amber-400/25 border border-amber-300/50 text-amber-100 text-xs font-bold flex items-center justify-center shrink-0 tabular-nums">
                2
              </div>
              <h3 className="text-sm font-semibold text-stone-100 flex items-center gap-1.5 min-w-0">
                <FileText className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                <span>Exact Video Generation Text</span>
              </h3>
            </div>

            {blueprintJustUpdated && (
              <span className="text-[11px] font-medium text-amber-300 inline-flex items-center gap-1 shrink-0">
                <Check className="w-3 h-3" />
                Verified
              </span>
            )}
          </div>

          {/* Selected Character Catalog Cast + Attached Visual References */}
          <div className="flex flex-wrap items-center gap-2 pb-2.5 border-b border-white/10">
            {selectedBindings.map((b) => (
              <div
                key={b.refKey}
                className="inline-flex items-center gap-1 pr-1.5 pl-1 py-1 rounded-lg bg-white/[0.06] border border-white/10"
              >
                <button
                  type="button"
                  onClick={onManageCharacters}
                  title={`Change characters (${b.name})`}
                  className="inline-flex items-center gap-1.5 pr-1 hover:opacity-90 transition-opacity cursor-pointer"
                >
                  <div className="w-5 h-5 rounded-md overflow-hidden bg-stone-900 shrink-0">
                    <ResilientImage
                      src={b.imageUrl}
                      alt={b.name}
                      className="w-full h-full object-cover"
                    />
                  </div>
                  <span className="text-xs text-stone-200 max-w-[110px] truncate">{b.name}</span>
                </button>
                {onRemovePoseRef && (
                  <button
                    type="button"
                    onClick={() => onRemovePoseRef(b.refKey)}
                    title={`Remove ${b.name} from this scene`}
                    aria-label={`Remove ${b.name} from this scene`}
                    className="p-0.5 rounded text-stone-400 hover:text-red-300 hover:bg-white/10 transition-colors cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            ))}

            <button
              type="button"
              onClick={onManageCharacters}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-amber-500/12 hover:bg-amber-500/22 border border-amber-400/30 text-xs font-medium text-amber-200 transition-colors cursor-pointer"
            >
              <Users className="w-3.5 h-3.5" />
              <span>
                {selectedBindings.length === 0 ? 'Add Catalog Characters' : 'Edit Cast'}
              </span>
            </button>

            <span className="h-5 w-px bg-white/10 mx-0.5 hidden sm:inline-block" />

            {referenceImages.map((img) => (
              <div
                key={img.id}
                className="relative group inline-flex items-center gap-1.5 pr-2 pl-1 py-1 rounded-lg bg-white/[0.06] border border-white/12"
              >
                <img
                  src={img.dataUrl}
                  alt={img.label}
                  className="w-6 h-6 rounded object-cover shrink-0"
                />
                <span className="text-[11px] text-stone-300 max-w-[85px] truncate">
                  {img.label}
                </span>
                <button
                  type="button"
                  onClick={() => onRemoveReferenceImage(img.id)}
                  aria-label={`Remove ${img.label}`}
                  className="p-0.5 rounded text-stone-400 hover:text-red-300 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}

            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              onChange={(e) => void handleImageFileSelect(e)}
              className="hidden"
            />
            <button
              type="button"
              disabled={referenceImages.length >= MAX_FLOW_REFERENCE_IMAGES}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.11] border border-white/12 text-xs text-stone-200 disabled:opacity-40 transition-colors cursor-pointer"
            >
              <ImagePlus className="w-3.5 h-3.5 text-amber-300" />
              <span>
                Add Image
                {referenceImages.length > 0
                  ? ` (${referenceImages.length}/${MAX_FLOW_REFERENCE_IMAGES})`
                  : ''}
              </span>
            </button>
          </div>

          {/* Read-Only Verified Exact Generation Text (edit exclusively via Level 1 prompt box) */}
          <div
            role="region"
            aria-label="Exact video generation text"
            className="flex-1 min-h-[195px] max-h-[360px] overflow-y-auto px-4 py-3.5 rounded-xl bg-black/35 border border-white/10"
          >
            {hasExactText ? (
              <p className="text-sm text-stone-100 whitespace-pre-wrap leading-relaxed select-text">
                {scenePrompt}
              </p>
            ) : (
              <p className="text-sm text-stone-500 leading-relaxed">
                Your verified exact video generation text will appear here once drafted. To request any change, use the prompt box on the left.
              </p>
            )}
          </div>

          {/* Level 2 Generation Settings + Estimated Clip Time & Exact-Second Control */}
          <div className="space-y-2.5 pt-2 border-t border-white/10">
            {/* Estimated Clip Time + Exact Second Picker (3s–30s) */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-black/30 border border-white/10">
              <div className="flex items-center gap-2 min-w-0">
                <Clock className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-medium text-stone-200 tabular-nums">
                      Estimated clip time:{' '}
                      <strong className="text-amber-200">
                        {hasExactText ? `${clipTimeEstimate.seconds}s` : '—'}
                      </strong>
                    </span>
                    {hasExactText && !isExactEstimateMatched && (
                      <button
                        type="button"
                        onClick={() => onChangeDuration(clipTimeEstimate.duration)}
                        className="px-2 py-0.5 rounded bg-amber-500/18 hover:bg-amber-500/28 border border-amber-400/35 text-[11px] font-medium text-amber-200 transition-colors cursor-pointer"
                      >
                        Use exact {clipTimeEstimate.seconds}s
                      </button>
                    )}
                    {hasExactText && isExactEstimateMatched && (
                      <span className="text-[11px] text-emerald-300/90 inline-flex items-center gap-0.5">
                        <Check className="w-3 h-3" />
                        Exact match
                      </span>
                    )}
                  </div>
                  {(hasExactText || currentDurationSec > 15) && (
                    <p className="text-[10px] text-stone-400 truncate">
                      {currentDurationSec > 15
                        ? `Continuous single-take extension (${currentDurationSec}s)${hasExactText ? ` · ${clipTimeEstimate.reason}` : ''}`
                        : clipTimeEstimate.reason}
                    </p>
                  )}
                </div>
              </div>

              {/* Exact 1-Second Stepper & Slider (3s – 30s) */}
              <div className="flex items-center gap-2 shrink-0">
                <input
                  type="range"
                  min={MIN_CLIP_DURATION_SEC}
                  max={MAX_CLIP_DURATION_SEC}
                  step={1}
                  value={currentDurationSec}
                  onChange={(e) => onChangeDuration(formatExactDuration(Number(e.target.value)))}
                  aria-label="Exact clip duration in seconds (3s to 30s)"
                  className="w-24 sm:w-28 accent-amber-400 cursor-pointer"
                />
                <div className="inline-flex items-center bg-black/45 rounded-md border border-white/12 overflow-hidden">
                  <button
                    type="button"
                    disabled={currentDurationSec <= MIN_CLIP_DURATION_SEC}
                    onClick={() => onChangeDuration(formatExactDuration(currentDurationSec - 1))}
                    aria-label="Decrease duration by 1 second"
                    className="px-1.5 py-1 text-stone-300 hover:text-amber-200 hover:bg-white/8 disabled:opacity-35 cursor-pointer"
                  >
                    <Minus className="w-3 h-3" />
                  </button>
                  <span className="px-2 py-1 text-xs font-semibold text-amber-200 tabular-nums min-w-[34px] text-center">
                    {currentDurationSec}s
                  </span>
                  <button
                    type="button"
                    disabled={currentDurationSec >= MAX_CLIP_DURATION_SEC}
                    onClick={() => onChangeDuration(formatExactDuration(currentDurationSec + 1))}
                    aria-label="Increase duration by 1 second"
                    className="px-1.5 py-1 text-stone-300 hover:text-amber-200 hover:bg-white/8 disabled:opacity-35 cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* 3-Tier Video Model Selector */}
              <div
                className="flex items-center gap-1 bg-black/30 rounded-lg p-0.5 border border-white/10"
                role="group"
                aria-label="Video generation model"
              >
                {VIDEO_MODEL_OPTIONS.map((opt) => {
                  const isSelected = modelTier === opt.id;
                  const optCredits = getVideoCreditCost(duration, opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      title={`${opt.label} (${opt.tierBadge} · ${optCredits} credits for ${duration}) — ${opt.description}`}
                      onClick={() => onChangeModelTier(opt.id)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors inline-flex items-center gap-1.5 cursor-pointer ${
                        isSelected
                          ? 'bg-amber-400/20 text-amber-200'
                          : 'text-stone-400 hover:text-stone-200'
                      }`}
                    >
                      <span>{opt.shortLabel}</span>
                      <span
                        className={`text-[10px] tabular-nums ${
                          isSelected ? 'text-amber-300/90' : 'text-stone-500'
                        }`}
                      >
                        {optCredits}cr
                      </span>
                    </button>
                  );
                })}
              </div>

              {isHoloBoxWhite && (
                <select
                  value={holoboxShadowMode}
                  onChange={(e) =>
                    onChangeHoloBoxShadowMode(e.target.value as HoloBoxShadowMode)
                  }
                  aria-label="HoloBox shadow style"
                  className="px-2.5 py-1.5 text-xs liquid-input"
                >
                  {HOLOBOX_SHADOW_OPTIONS.map((opt) => (
                    <option
                      key={opt.value}
                      value={opt.value}
                      className="bg-[#140709] text-stone-100"
                    >
                      {opt.label}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                className="text-[11px] text-stone-400 tabular-nums"
                title={activeModelOption.description}
              >
                {activeModelOption.label} · {duration} · {estimatedRenderCredits} credits
              </span>

              <button
                type="button"
                disabled={!canGenerateFromExactText}
                onClick={() =>
                  void onGenerateVideo({
                    title: sceneTitle,
                    prompt: scenePrompt,
                    duration,
                  })
                }
                className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-2 disabled:opacity-40 cursor-pointer"
              >
                {isBusyRendering ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                <span>
                  {isBusyRendering
                    ? 'Generating Video...'
                    : `Generate ${duration} Video from Exact Text · ${estimatedRenderCredits}cr`}
                </span>
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
