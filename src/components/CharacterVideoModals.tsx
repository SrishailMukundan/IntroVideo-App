import React, { useEffect, useMemo, useState } from 'react';
import { User } from 'firebase/auth';
import {
  AlertCircle,
  Check,
  Ear,
  Eye,
  Film,
  Loader2,
  Mic,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  CanonicalCharacter,
  formatDurationClock,
  HeritageVideo,
  ProjectWithClips,
} from '../types';
import { getCachedDriveAccessToken } from '../firebase';
import { extractStreamFileKey } from '../services/driveService';
import { updateCharacterVideoAssignments } from '../services/studioService';
import { PersistentVideoPlayer } from './PersistentVideoPlayer';
import { ResilientImage } from './ResilientImage';

export type CharacterVideoSlot = 'intro' | 'listening' | 'speaking';

export interface CharacterVideoOption {
  id: string;
  source: 'video' | 'project';
  title: string;
  videoUrl: string;
  cacheKeys: string[];
  clipKind: string;
  durationLabel: string;
  characterIds: string[];
  characterNames: string[];
  aspectRatio: '16:9' | '9:16';
  isLightBg: boolean;
  projectTitle?: string;
  renderVersion?: number;
  sortTimeMs: number;
}

function toTimeMs(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'object' && ts !== null && 'toMillis' in ts) {
    const fn = (ts as { toMillis?: () => number }).toMillis;
    if (typeof fn === 'function') {
      const val = fn.call(ts);
      return Number.isFinite(val) ? val : 0;
    }
  }
  return 0;
}

function formatClipKindBadge(opt: CharacterVideoOption): string {
  if (opt.source === 'project') return 'Intro Project';
  switch (opt.clipKind) {
    case 'listening':
      return 'Listening';
    case 'speaking':
      return 'Speaking';
    case 'idle':
      return 'Idle';
    case 'greeting_namaste':
      return 'Greeting';
    case 'blessing_farewell':
      return 'Farewell';
    case 'scene':
      return 'Introduction';
    default:
      return opt.durationLabel === 'assembled' ? 'Introduction' : 'Video';
  }
}

export function buildAllCharacterVideoOptions(
  videos: HeritageVideo[],
  projects: ProjectWithClips[]
): CharacterVideoOption[] {
  const options: CharacterVideoOption[] = [];

  for (const v of videos) {
    if (v.status !== 'completed' || !v.videoUrl) continue;
    const streamKey = extractStreamFileKey(v.videoUrl);
    options.push({
      id: v.videoId,
      source: 'video',
      title: v.title || v.videoId,
      videoUrl: v.videoUrl,
      cacheKeys: Array.from(new Set([v.videoId, streamKey].filter(Boolean))),
      clipKind: v.clipKind || (v.duration === 'assembled' ? 'scene' : ''),
      durationLabel:
        v.duration === 'assembled'
          ? 'Full Intro'
          : v.duration === 'uploaded'
            ? 'Uploaded'
            : v.duration || '',
      characterIds: Array.isArray(v.characterIds) ? v.characterIds : [],
      characterNames: Array.isArray(v.characterNames) ? v.characterNames : [],
      aspectRatio: v.aspectRatio === '9:16' ? '9:16' : '16:9',
      isLightBg: v.visualPreset === 'holobox_pure_white',
      sortTimeMs: toTimeMs(v.updatedAt) || toTimeMs(v.createdAt) || v.seqNumber,
    });
  }

  for (const { project, clips } of projects) {
    if (!project.renderedVideoUrl) continue;
    const streamKey = extractStreamFileKey(project.renderedVideoUrl);
    const charIdSet = new Set<string>();
    const charNameSet = new Set<string>();
    for (const clip of clips) {
      for (const ref of clip.characterPoseRefs || []) {
        const baseId = ref.split(':')[0]?.trim();
        if (baseId) charIdSet.add(baseId);
      }
      for (const cname of clip.characterNames || []) {
        if (cname) charNameSet.add(cname);
      }
    }
    options.push({
      id: project.projectId,
      source: 'project',
      title: project.title || project.projectId,
      videoUrl: project.renderedVideoUrl,
      cacheKeys: Array.from(
        new Set([streamKey, project.projectId].filter(Boolean))
      ),
      clipKind: 'intro_project',
      durationLabel:
        project.renderedDurationSec > 0
          ? formatDurationClock(project.renderedDurationSec)
          : `v${project.renderVersion || 1}`,
      characterIds: Array.from(charIdSet),
      characterNames: Array.from(charNameSet),
      aspectRatio: project.aspectRatio === '9:16' ? '9:16' : '16:9',
      isLightBg: project.visualPreset === 'holobox_pure_white',
      projectTitle: project.title,
      renderVersion: project.renderVersion || 1,
      sortTimeMs: toTimeMs(project.updatedAt) || toTimeMs(project.createdAt) || project.seqNumber,
    });
  }

  return options.sort((a, b) => b.sortTimeMs - a.sortTimeMs);
}

function optionMatchesCharacter(opt: CharacterVideoOption, char: CanonicalCharacter): boolean {
  if (opt.characterIds.includes(char.charId)) return true;
  const charNameLower = (char.name || '').trim().toLowerCase();
  if (!charNameLower) return false;
  if (opt.characterNames.some((n) => n.trim().toLowerCase() === charNameLower)) return true;
  if (opt.title.toLowerCase().includes(charNameLower)) return true;
  return false;
}

function optionMatchesSlotType(opt: CharacterVideoOption, slot: CharacterVideoSlot): boolean {
  const lowerTitle = opt.title.toLowerCase();
  if (slot === 'intro') {
    if (opt.source === 'project') return true;
    if (opt.clipKind === 'listening' || opt.clipKind === 'speaking' || opt.clipKind === 'idle') {
      return false;
    }
    return (
      opt.clipKind === 'scene' ||
      opt.durationLabel === 'Full Intro' ||
      lowerTitle.includes('intro')
    );
  }
  if (slot === 'listening') {
    return (
      opt.clipKind === 'listening' ||
      opt.clipKind === 'idle' ||
      lowerTitle.includes('listening') ||
      lowerTitle.includes('idle')
    );
  }
  return opt.clipKind === 'speaking' || lowerTitle.includes('speaking');
}

export function resolveCharacterVideoForSlot(
  char: CanonicalCharacter,
  slot: CharacterVideoSlot,
  allOptions: CharacterVideoOption[]
): { option: CharacterVideoOption | null; isAutoMatched: boolean } {
  const explicitId =
    slot === 'intro'
      ? char.introVideoId
      : slot === 'listening'
        ? char.listeningVideoId
        : char.speakingVideoId;

  // Explicitly cleared by an admin -> stay unassigned
  if (explicitId === '') {
    return { option: null, isAutoMatched: false };
  }

  // Explicitly assigned by an admin
  if (typeof explicitId === 'string' && explicitId.length >= 3) {
    const exact = allOptions.find((opt) => opt.id === explicitId) || null;
    return { option: exact, isAutoMatched: false };
  }

  // Never configured yet -> auto-match newest matching video for this character & slot
  const matched =
    allOptions.find(
      (opt) => optionMatchesCharacter(opt, char) && optionMatchesSlotType(opt, slot)
    ) || null;
  return { option: matched, isAutoMatched: Boolean(matched) };
}

function getGroupedCandidates(
  char: CanonicalCharacter,
  slot: CharacterVideoSlot,
  allOptions: CharacterVideoOption[]
): {
  recommended: CharacterVideoOption[];
  other: CharacterVideoOption[];
} {
  const recommended: CharacterVideoOption[] = [];
  const other: CharacterVideoOption[] = [];

  for (const opt of allOptions) {
    if (optionMatchesCharacter(opt, char) && optionMatchesSlotType(opt, slot)) {
      recommended.push(opt);
    } else {
      other.push(opt);
    }
  }

  // Sort "other" so same-character or same-slot videos appear near the top
  other.sort((a, b) => {
    const score = (o: CharacterVideoOption) =>
      (optionMatchesCharacter(o, char) ? 2 : 0) + (optionMatchesSlotType(o, slot) ? 1 : 0);
    const diff = score(b) - score(a);
    return diff !== 0 ? diff : b.sortTimeMs - a.sortTimeMs;
  });

  return { recommended, other };
}

export function getSlotDisplayName(slot: CharacterVideoSlot): string {
  if (slot === 'intro') return 'Introduction Video';
  if (slot === 'listening') return 'Listening Video';
  return 'Speaking Video';
}

interface CharacterVideoPlayerModalProps {
  char: CanonicalCharacter;
  slot: CharacterVideoSlot;
  option: CharacterVideoOption;
  user: User;
  isAdmin: boolean;
  onClose: () => void;
  onOpenAssign: () => void;
}

export const CharacterVideoPlayerModal: React.FC<CharacterVideoPlayerModalProps> = ({
  char,
  slot,
  option,
  user,
  isAdmin,
  onClose,
  onOpenAssign,
}) => {
  const [playableUrl, setPlayableUrl] = useState<string>(option.videoUrl);
  const [isRestoring, setIsRestoring] = useState(false);

  // If the assigned video is an exported project stream URL that was evicted on server restart, restore it from Drive automatically
  useEffect(() => {
    let cancelled = false;
    setPlayableUrl(option.videoUrl);

    const ensureStreamReady = async () => {
      if (!option.videoUrl.startsWith('/api/videos/stream/')) return;
      try {
        const headRes = await fetch(option.videoUrl, { method: 'HEAD', cache: 'no-store' });
        if (headRes.ok || cancelled) return;
      } catch {
        // Attempt server-side Drive restore
      }

      const fileKey = extractStreamFileKey(option.videoUrl);
      if (!fileKey || !option.projectTitle) return;

      setIsRestoring(true);
      try {
        const idToken = await user.getIdToken();
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        };
        const driveToken = getCachedDriveAccessToken();
        if (driveToken) headers['X-Google-Drive-Token'] = driveToken;

        const res = await fetch('/api/projects/restore-video', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            fileKey,
            projectTitle: option.projectTitle,
            isRenderedFilm: true,
            renderVersion: option.renderVersion || 1,
          }),
        });
        if (res.ok && !cancelled) {
          const data = (await res.json().catch(() => ({}))) as { videoUrl?: string };
          if (data.videoUrl) {
            setPlayableUrl(`${data.videoUrl}?r=${Date.now()}`);
          }
        }
      } catch {
        // PersistentVideoPlayer handles fallback cleanly
      } finally {
        if (!cancelled) setIsRestoring(false);
      }
    };

    void ensureStreamReady();
    return () => {
      cancelled = true;
    };
  }, [option, user]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const isVertical = option.aspectRatio === '9:16';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-md"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${char.name} — ${getSlotDisplayName(slot)}`}
        onClick={(e) => e.stopPropagation()}
        className={`liquid-glass w-full ${
          isVertical ? 'max-w-md' : 'max-w-3xl'
        } overflow-hidden flex flex-col max-h-[90vh]`}
      >
        <div className="px-5 py-4 border-b border-amber-200/12 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-base font-serif font-semibold text-stone-100 truncate">
              {char.name} · {getSlotDisplayName(slot)}
            </h3>
            <p className="text-xs text-stone-400 truncate mt-0.5">{option.title}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {isAdmin && (
              <button
                type="button"
                onClick={onOpenAssign}
                className="px-3 py-1.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <SlidersHorizontal className="w-3.5 h-3.5 text-amber-400" />
                <span>Change Video</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close video"
              className="p-1.5 rounded-lg text-stone-400 hover:text-stone-100 hover:bg-white/8 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div
          className={`relative w-full ${
            isVertical ? 'aspect-[9/16] max-h-[70vh] mx-auto' : 'aspect-video'
          } ${option.isLightBg ? 'bg-white' : 'bg-black'} flex items-center justify-center`}
        >
          {isRestoring ? (
            <div className="flex flex-col items-center gap-2 text-stone-300">
              <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
              <span className="text-xs">Loading video...</span>
            </div>
          ) : (
            <PersistentVideoPlayer
              key={playableUrl}
              videoUrl={playableUrl}
              cacheKeys={option.cacheKeys}
              title={`${char.name} — ${option.title}`}
              loop={slot !== 'intro'}
              autoPlay
              muted={false}
              controls
              lightBackground={option.isLightBg}
              firebaseUser={user}
              restoreMeta={{
                projectTitle: option.projectTitle,
                videoTitle: option.title,
                isRenderedFilm: option.source === 'project',
                renderVersion: option.renderVersion,
              }}
              className="w-full h-full"
            />
          )}
        </div>
      </div>
    </div>
  );
};

interface AdminAssignCharacterVideosModalProps {
  char: CanonicalCharacter;
  allOptions: CharacterVideoOption[];
  user: User;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export const AdminAssignCharacterVideosModal: React.FC<AdminAssignCharacterVideosModalProps> = ({
  char,
  allOptions,
  user,
  onClose,
  onSaved,
}) => {
  const initialIntro = useMemo(
    () => resolveCharacterVideoForSlot(char, 'intro', allOptions).option?.id || '',
    [char, allOptions]
  );
  const initialListening = useMemo(
    () => resolveCharacterVideoForSlot(char, 'listening', allOptions).option?.id || '',
    [char, allOptions]
  );
  const initialSpeaking = useMemo(
    () => resolveCharacterVideoForSlot(char, 'speaking', allOptions).option?.id || '',
    [char, allOptions]
  );

  const [introId, setIntroId] = useState(initialIntro);
  const [listeningId, setListeningId] = useState(initialListening);
  const [speakingId, setSpeakingId] = useState(initialSpeaking);
  const [previewSlot, setPreviewSlot] = useState<CharacterVideoSlot | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSaving) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose, isSaving]);

  const introGroups = useMemo(
    () => getGroupedCandidates(char, 'intro', allOptions),
    [char, allOptions]
  );
  const listeningGroups = useMemo(
    () => getGroupedCandidates(char, 'listening', allOptions),
    [char, allOptions]
  );
  const speakingGroups = useMemo(
    () => getGroupedCandidates(char, 'speaking', allOptions),
    [char, allOptions]
  );

  const optionById = useMemo(() => {
    const map = new Map<string, CharacterVideoOption>();
    for (const opt of allOptions) map.set(opt.id, opt);
    return map;
  }, [allOptions]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setIsSaving(true);
    try {
      await updateCharacterVideoAssignments({
        charId: char.charId,
        introVideoId: introId,
        listeningVideoId: listeningId,
        speakingVideoId: speakingId,
      });
      await onSaved();
      onClose();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save video assignments.');
    } finally {
      setIsSaving(false);
    }
  };

  const renderSlotRow = (params: {
    slot: CharacterVideoSlot;
    label: string;
    icon: React.ReactNode;
    value: string;
    onChange: (val: string) => void;
    groups: { recommended: CharacterVideoOption[]; other: CharacterVideoOption[] };
  }) => {
    const selectedOpt = params.value ? optionById.get(params.value) || null : null;
    const isPreviewing = previewSlot === params.slot && Boolean(selectedOpt);

    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={`assign-${params.slot}`}
            className="text-xs font-medium text-stone-200 inline-flex items-center gap-1.5"
          >
            {params.icon}
            <span>{params.label}</span>
          </label>
          {selectedOpt && (
            <button
              type="button"
              onClick={() => setPreviewSlot((prev) => (prev === params.slot ? null : params.slot))}
              className="text-[11px] font-medium text-amber-300 hover:text-amber-200 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
            >
              <Eye className="w-3 h-3" />
              <span>{isPreviewing ? 'Hide Preview' : 'Preview'}</span>
            </button>
          )}
        </div>

        <select
          id={`assign-${params.slot}`}
          value={params.value}
          onChange={(e) => params.onChange(e.target.value)}
          className="w-full px-3.5 py-2.5 rounded-xl text-xs liquid-input text-stone-100 bg-[#1a080a] focus:outline-none cursor-pointer"
        >
          <option value="">None (Unassigned)</option>
          {params.groups.recommended.length > 0 && (
            <optgroup label={`Matching for ${char.name}`}>
              {params.groups.recommended.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.title} · {formatClipKindBadge(opt)}
                  {opt.durationLabel ? ` · ${opt.durationLabel}` : ''}
                </option>
              ))}
            </optgroup>
          )}
          {params.groups.other.length > 0 && (
            <optgroup label="All Other Studio Videos">
              {params.groups.other.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.title} · {formatClipKindBadge(opt)}
                  {opt.durationLabel ? ` · ${opt.durationLabel}` : ''}
                </option>
              ))}
            </optgroup>
          )}
        </select>

        {isPreviewing && selectedOpt && (
          <div
            className={`rounded-xl overflow-hidden border border-amber-200/15 ${
              selectedOpt.aspectRatio === '9:16'
                ? 'w-44 aspect-[9/16] mx-auto'
                : 'w-full aspect-video max-h-48'
            } ${selectedOpt.isLightBg ? 'bg-white' : 'bg-black'}`}
          >
            <PersistentVideoPlayer
              key={selectedOpt.id}
              videoUrl={selectedOpt.videoUrl}
              cacheKeys={selectedOpt.cacheKeys}
              title={selectedOpt.title}
              loop={params.slot !== 'intro'}
              autoPlay
              muted
              controls
              lightBackground={selectedOpt.isLightBg}
              firebaseUser={user}
              restoreMeta={{
                projectTitle: selectedOpt.projectTitle,
                videoTitle: selectedOpt.title,
                isRenderedFilm: selectedOpt.source === 'project',
                renderVersion: selectedOpt.renderVersion,
              }}
              className="w-full h-full"
            />
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-md"
      onClick={() => {
        if (!isSaving) onClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={`Assign Videos for ${char.name}`}
        onSubmit={handleSave}
        onClick={(e) => e.stopPropagation()}
        className="liquid-glass w-full max-w-lg overflow-hidden flex flex-col max-h-[90vh]"
      >
        <div className="px-5 py-4 border-b border-amber-200/12 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl overflow-hidden bg-white border border-amber-200/20 shrink-0">
              <ResilientImage
                src={char.imageUrl}
                alt={char.name}
                fallbackLabel={char.name}
                className="w-full h-full object-contain bg-white"
              />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-serif font-semibold text-stone-100 truncate">
                {char.name}
              </h3>
              <p className="text-xs text-stone-400">Assign Character Videos</p>
            </div>
          </div>
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            aria-label="Close"
            className="p-1.5 rounded-lg text-stone-400 hover:text-stone-100 hover:bg-white/8 transition-colors cursor-pointer disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 overflow-y-auto">
          {allOptions.length === 0 ? (
            <p className="text-xs text-stone-400 text-center py-6">
              No completed videos or exported introduction videos are available yet.
            </p>
          ) : (
            <>
              {renderSlotRow({
                slot: 'intro',
                label: 'Introduction Video',
                icon: <Film className="w-3.5 h-3.5 text-amber-400" />,
                value: introId,
                onChange: setIntroId,
                groups: introGroups,
              })}

              {renderSlotRow({
                slot: 'listening',
                label: 'Listening Video',
                icon: <Ear className="w-3.5 h-3.5 text-amber-400" />,
                value: listeningId,
                onChange: setListeningId,
                groups: listeningGroups,
              })}

              {renderSlotRow({
                slot: 'speaking',
                label: 'Speaking Video',
                icon: <Mic className="w-3.5 h-3.5 text-amber-400" />,
                value: speakingId,
                onChange: setSpeakingId,
                groups: speakingGroups,
              })}
            </>
          )}

          {errorMsg && (
            <div className="p-3 rounded-xl liquid-banner-err text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-amber-200/12 bg-black/20 flex items-center justify-end gap-2.5">
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium liquid-btn-secondary whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSaving}
            className="px-5 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            {isSaving ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Check className="w-3.5 h-3.5" />
            )}
            <span>{isSaving ? 'Saving...' : 'Save Assignments'}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
