import React, { useEffect, useMemo, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import {
  AlertCircle,
  Archive,
  ArrowLeft,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Ear,
  Edit3,
  ExternalLink,
  Film,
  Loader2,
  Mic,
  MonitorPlay,
  Play,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Upload,
  Users,
  Wand2,
  X,
} from 'lucide-react';
import {
  ABHARANA_OPTIONS,
  AbharanaOption,
  ADHO_VASTRAM_OPTIONS,
  AdhoVastramOption,
  CanonicalCharacter,
  CharacterGender,
  CUSTOM_OPTION_VALUE,
  DEFAULT_HOLOBOX_SEATED_CM,
  DEFAULT_HOLOBOX_SHADOW_MODE,
  DEFAULT_HOLOBOX_STANDING_CM,
  getCharacterImages,
  HAIR_STYLE_OPTIONS,
  HairStyleOption,
  HeritageVideo,
  HOLOBOX_SCREEN_HEIGHT_CM,
  HOLOBOX_SHADOW_OPTIONS,
  HoloBoxShadowMode,
  isSeatedPoseText,
  MAX_CHARACTER_IMAGES,
  POSTURE_OPTIONS,
  PostureOption,
  ProjectWithClips,
  resolveAutoYajnopavita,
  resolveHoloBoxHeightCm,
  SAMPRADAYA_OPTIONS,
  SampradayaOption,
  StudioWorkspace,
  UTTARIYA_OPTIONS,
  UttariyaOption,
  VARNA_OPTIONS,
  VarnaOption,
  WOMEN_ABHARANA_OPTIONS,
  WomenAbharanaOption,
  WOMEN_ASHRAMA_OPTIONS,
  WomenAshramaOption,
  WOMEN_BLOUSE_PALLU_OPTIONS,
  WomenBlousePalluOption,
  WOMEN_HAIR_STYLE_OPTIONS,
  WomenHairStyleOption,
  WOMEN_POSTURE_OPTIONS,
  WomenPostureOption,
  WOMEN_SAMPRADAYA_OPTIONS,
  WomenSampradayaOption,
  WOMEN_SAREE_DRAPE_OPTIONS,
  WomenSareeDrapeOption,
  WOMEN_SREECHURNAM_REFERENCE_IMAGE,
  YAJNOPAVITA_OPTIONS,
  YajnopavitaOption,
} from '../types';
import {
  compressPortraitImage,
  createCanonicalCharacter,
  deleteCanonicalCharacter,
  MAX_CHARACTER_IMAGE_CHARS,
  updateCanonicalCharacter,
} from '../services/studioService';
import {
  AdminAssignCharacterVideosModal,
  buildAllCharacterVideoOptions,
  CharacterVideoOption,
  CharacterVideoPlayerModal,
  CharacterVideoSlot,
  resolveCharacterVideoForSlot,
} from './CharacterVideoModals';
import { KioskDeployModal } from './KioskDeployModal';
import { ResilientImage } from './ResilientImage';

interface CharacterVaultViewProps {
  user: User;
  actorName: string;
  isAdmin: boolean;
  studio: StudioWorkspace;
  characters: CanonicalCharacter[];
  videos?: HeritageVideo[];
  projects?: ProjectWithClips[];
  onRefresh: () => Promise<void>;
}

interface EditableImageSlot {
  url: string;
  rawReferenceUrl: string;
  label: string;
}

interface PoseSlotConfig {
  hairStyle: string;
  customHairStyle: string;
  posture: string;
  customPosture: string;
}

const emptyPoseConfig = (): PoseSlotConfig => ({
  hairStyle: '',
  customHairStyle: '',
  posture: '',
  customPosture: '',
});

interface PhysicalSelectMenuProps<T extends string> {
  label: string;
  badge?: string;
  placeholder: string;
  options: readonly T[];
  value: T | '';
  onChange: (val: T) => void;
  customValue?: string;
  onCustomChange?: (val: string) => void;
  customPlaceholder?: string;
  missing?: boolean;
}

function PhysicalSelectMenu<T extends string>({
  label,
  badge,
  placeholder,
  options,
  value,
  onChange,
  customValue = '',
  onCustomChange,
  customPlaceholder = 'Enter custom specification...',
  missing = false,
}: PhysicalSelectMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const isCustomSelected = value === CUSTOM_OPTION_VALUE;
  const isCustomMissing = missing && isCustomSelected && customValue.trim().length === 0;

  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="block text-xs font-medium text-stone-300">
          {label} <span className="text-amber-400">*</span>
        </span>
        {badge && (
          <span className="text-[11px] font-medium text-amber-300/90 shrink-0">
            {badge}
          </span>
        )}
      </div>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className={`w-full px-3.5 py-2.5 rounded-xl text-sm text-left liquid-input flex items-center justify-between gap-2 transition-all cursor-pointer ${
          open
            ? 'border-amber-400/60 ring-2 ring-amber-500/20'
            : missing && !value
            ? '!border-red-400/70 !bg-red-950/40'
            : ''
        }`}
      >
        <span className={`truncate ${value ? 'text-stone-100 font-medium' : 'text-stone-500'}`}>
          {isCustomSelected && customValue.trim()
            ? `Custom: ${customValue.trim()}`
            : value || placeholder}
        </span>
        <ChevronDown
          className={`w-4 h-4 text-stone-400 shrink-0 transition-transform ${
            open ? 'rotate-180 text-amber-400' : ''
          }`}
        />
      </button>

      {open && (
        <ul
          role="listbox"
          className="absolute z-30 left-0 right-0 mt-1.5 liquid-glass-bar rounded-2xl shadow-xl py-1.5 max-h-60 overflow-y-auto"
        >
          {options.map((opt) => {
            const isSelected = value === opt;
            return (
              <li key={opt} role="option" aria-selected={isSelected} className="px-1.5">
                <button
                  type="button"
                  onClick={() => {
                    onChange(opt);
                    setOpen(false);
                  }}
                  className={`w-full px-3 py-2 rounded-xl text-left text-xs leading-snug flex items-start justify-between gap-2 transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-amber-600/25 text-amber-100 font-semibold'
                      : opt === CUSTOM_OPTION_VALUE
                      ? 'text-amber-300 font-medium mt-1 pt-2 border-t border-amber-200/12 hover:bg-white/8'
                      : 'text-stone-300 hover:bg-white/8 hover:text-stone-100'
                  }`}
                >
                  <span className="whitespace-normal">{opt}</span>
                  {isSelected && <Check className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {isCustomSelected && (
        <input
          type="text"
          maxLength={180}
          value={customValue}
          onChange={(e) => onCustomChange?.(e.target.value)}
          placeholder={customPlaceholder}
          className={`w-full px-3.5 py-2 rounded-xl text-xs liquid-input focus:outline-none ${
            isCustomMissing ? '!border-red-400/70 !bg-red-950/40' : ''
          }`}
        />
      )}
    </div>
  );
}

function matchOptionOrEmpty<T extends readonly string[]>(
  source: string,
  options: T
): T[number] | '' {
  const lower = source.toLowerCase();
  const found = options.find(
    (opt) => opt !== CUSTOM_OPTION_VALUE && lower.includes(opt.toLowerCase())
  );
  return found ?? '';
}

function extractLabeledSegment(source: string, labelPrefix: string, nextLabels: string[]): string {
  const escapedLabel = labelPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedNext = nextLabels
    .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const pattern = escapedNext
    ? new RegExp(`${escapedLabel}\\s*([\\s\\S]*?)(?=\\.\\s*(?:${escapedNext})|\\.\\s*$|$)`, 'i')
    : new RegExp(`${escapedLabel}\\s*([\\s\\S]*?)(?=\\.\\s*$|$)`, 'i');
  const m = source.match(pattern);
  return m?.[1]?.trim().replace(/\.$/, '').trim() || '';
}

function hydrateOptionOrCustom(
  extracted: string,
  fallbackFullText: string,
  options: readonly string[]
): { selected: string; custom: string } {
  const presetFromExtracted = extracted ? matchOptionOrEmpty(extracted, options) : '';
  if (presetFromExtracted) {
    return { selected: presetFromExtracted, custom: '' };
  }
  const presetFromFull = matchOptionOrEmpty(fallbackFullText, options);
  if (presetFromFull) {
    return { selected: presetFromFull, custom: '' };
  }
  if (extracted) {
    return { selected: CUSTOM_OPTION_VALUE, custom: extracted };
  }
  return { selected: '', custom: '' };
}

function resolveFieldValue(selected: string, custom: string): string {
  return selected === CUSTOM_OPTION_VALUE ? custom.trim() : selected;
}

function isFieldSelected(selected: string, custom: string): boolean {
  if (!selected) return false;
  if (selected === CUSTOM_OPTION_VALUE) return custom.trim().length > 0;
  return true;
}

function shortHairCue(hair: string): string {
  const lower = (hair || '').toLowerCase();
  if (!lower) return '';
  if (lower.includes('turban') || lower.includes('pagri')) return 'Turban';
  if (lower.includes('completely shaven') || lower.includes('mundana')) return 'Shaven Head';
  if (lower.includes('short natural hair')) return 'Short Hair';
  if (lower.includes('jata') || lower.includes('matted')) return 'Jata';
  if (lower.includes('shikha')) return 'Shikha';
  if (lower.includes('crown') || lower.includes('kirita')) return 'Crown';
  if (lower.includes('andal kondai')) return 'Andal Kondai';
  if (lower.includes('pallu') || lower.includes('veil')) return 'Head Covered';
  const head = hair.split('(')[0]?.trim() || '';
  return head.slice(0, 22);
}

function shortPoseLabel(posture: string, hairStyle: string, fallbackIdx: number): string {
  const postureHead = posture ? posture.split('(')[0]?.trim() || '' : '';
  const hairCue = shortHairCue(hairStyle);
  if (postureHead && hairCue) {
    return `${postureHead} · ${hairCue}`.slice(0, 48);
  }
  if (postureHead) return postureHead.slice(0, 48);
  if (hairCue) return hairCue.slice(0, 48);
  return `Pose ${fallbackIdx + 1}`;
}

/**
 * Strips previously auto-appended metadata suffixes from visualDescription so re-editing a character
 * never duplicates "Hair: ... Markings: ... Pure #FFFFFF white studio backdrop."
 */
function stripAutoAppendedAppearanceMeta(text: string): string {
  let cleaned = (text || '').trim();
  // Remove repeated trailing "Hair: ... Pure #FFFFFF white studio backdrop." blocks
  cleaned = cleaned.replace(
    /(\s*Hair:\s[\s\S]*?Pure #FFFFFF white studio backdrop\.?)+/gi,
    ''
  );
  // Remove leading auto-derived "Varna · Sampradaya:" prefix if present with nothing else
  cleaned = cleaned.replace(/^(Brahmin|Kshatriya|Vaishya|Shudra|Secular)\s*·\s*[^:\u2014]+[:\u2014]\s*/i, '');
  return cleaned.trim();
}

function deriveCharacterName(
  description: string,
  varna: string,
  sampradaya: string,
  existingName?: string
): string {
  const trimmed = description.trim();
  if (trimmed.length >= 2) {
    const firstChunk = trimmed.split(/[,.:\n\u2014-]/)[0]?.trim() || '';
    if (firstChunk.length >= 2 && firstChunk.length <= 48) {
      return firstChunk;
    }
    if (existingName && existingName.trim().length >= 2) {
      return existingName.trim().slice(0, 80);
    }
    return trimmed.slice(0, 48).trim();
  }
  if (existingName && existingName.trim().length >= 2) {
    return existingName.trim().slice(0, 80);
  }
  return sampradaya === 'None' ? `${varna} Character` : `${varna} · ${sampradaya}`;
}

export const CharacterVaultView: React.FC<CharacterVaultViewProps> = ({
  user,
  actorName,
  isAdmin,
  studio,
  characters,
  videos = [],
  projects = [],
  onRefresh,
}) => {
  const [showEditor, setShowEditor] = useState(false);
  const [editingChar, setEditingChar] = useState<CanonicalCharacter | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  // Active gallery image index per character card + video playback / admin assignment modals
  const [cardActivePose, setCardActivePose] = useState<Record<string, number>>({});
  const [playingVideoModal, setPlayingVideoModal] = useState<{
    char: CanonicalCharacter;
    slot: CharacterVideoSlot;
    option: CharacterVideoOption;
  } | null>(null);
  const [assigningChar, setAssigningChar] = useState<CanonicalCharacter | null>(null);
  const [deployingKioskModal, setDeployingKioskModal] = useState<{
    char: CanonicalCharacter;
    introOption: CharacterVideoOption;
    listeningOption: CharacterVideoOption;
    speakingOption: CharacterVideoOption;
  } | null>(null);

  const allVideoOptions = useMemo(
    () => buildAllCharacterVideoOptions(videos, projects),
    [videos, projects]
  );

  // Character Name + Men/Women Selection + Exact Physical Selectable Menus (all support Other / Custom)
  const [gender, setGender] = useState<CharacterGender>('men');
  const [name, setName] = useState('');
  const [varna, setVarna] = useState<VarnaOption | ''>('');
  const [customVarna, setCustomVarna] = useState('');
  const [sampradaya, setSampradaya] = useState<SampradayaOption | WomenSampradayaOption | ''>('');
  const [customSampradaya, setCustomSampradaya] = useState('');
  const [yajnopavita, setYajnopavita] = useState<YajnopavitaOption | WomenAshramaOption | ''>('');
  const [customYajnopavita, setCustomYajnopavita] = useState('');
  const [adhoVastram, setAdhoVastram] = useState<AdhoVastramOption | WomenSareeDrapeOption | ''>('');
  const [customAdhoVastram, setCustomAdhoVastram] = useState('');
  const [uttariya, setUttariya] = useState<UttariyaOption | WomenBlousePalluOption | ''>('');
  const [customUttariya, setCustomUttariya] = useState('');
  const [ornaments, setOrnaments] = useState<AbharanaOption | WomenAbharanaOption | ''>('');
  const [customOrnaments, setCustomOrnaments] = useState('');

  // Per-Pose Hair/Headwear & Posture configurations (so Pose 1 can wear a turban while Pose 2 has a shaven head!)
  const [slotConfigs, setSlotConfigs] = useState<PoseSlotConfig[]>([
    emptyPoseConfig(),
    emptyPoseConfig(),
    emptyPoseConfig(),
    emptyPoseConfig(),
  ]);

  // Single Bottom Free-Text Character Description Box
  const [characterDescription, setCharacterDescription] = useState('');
  const [attemptedSubmit, setAttemptedSubmit] = useState(false);
  const [editorTab, setEditorTab] = useState<'identity' | 'attire' | 'holobox'>('identity');

  // Multi-Image Slots (up to 4 poses/configurations per character)
  const [imageSlots, setImageSlots] = useState<Array<EditableImageSlot | null>>([
    null,
    null,
    null,
    null,
  ]);
  const [activeSlotIndex, setActiveSlotIndex] = useState<number>(0);
  const [archived, setArchived] = useState(false);
  const [holoboxHeightCm, setHoloboxHeightCm] = useState<number>(DEFAULT_HOLOBOX_STANDING_CM);
  const [holoboxHeightTouched, setHoloboxHeightTouched] = useState(false);
  const [holoboxShadowMode, setHoloboxShadowMode] = useState<HoloBoxShadowMode>(
    DEFAULT_HOLOBOX_SHADOW_MODE
  );

  // Two-Level Portrait Compiler State
  const [refinedPrompt, setRefinedPrompt] = useState('');
  const [enforcedConstraints, setEnforcedConstraints] = useState<string[]>([]);
  const [framingSummary, setFramingSummary] = useState('');
  const [showCompiledPrompt, setShowCompiledPrompt] = useState(false);
  const [isRefiningPrompt, setIsRefiningPrompt] = useState(false);
  const [isGeneratingPortrait, setIsGeneratingPortrait] = useState(false);
  const [isGeneratingCompanionPose, setIsGeneratingCompanionPose] = useState(false);
  const [companionPoseNotice, setCompanionPoseNotice] = useState('');

  // AI Character Name Research & Auto-Fill State
  const [isResearching, setIsResearching] = useState(false);
  const [researchNote, setResearchNote] = useState('');
  const [researchSources, setResearchSources] = useState<Array<{ title: string; uri: string }>>([]);

  const [isSaving, setIsSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

  const activePoseConfig = slotConfigs[activeSlotIndex] || emptyPoseConfig();
  const hairStyle = activePoseConfig.hairStyle;
  const customHairStyle = activePoseConfig.customHairStyle;
  const posture = activePoseConfig.posture;
  const customPosture = activePoseConfig.customPosture;

  const updateActivePoseConfig = (patch: Partial<PoseSlotConfig>) => {
    setSlotConfigs((prev) => {
      const next = [...prev];
      next[activeSlotIndex] = { ...(next[activeSlotIndex] || emptyPoseConfig()), ...patch };
      return next;
    });
  };

  const handleSelectPoseSlot = (nextIdx: number) => {
    setSlotConfigs((prev) => {
      const target = prev[nextIdx] || emptyPoseConfig();
      const primary = prev[0] || emptyPoseConfig();
      // If clicking into a pose slot that has not been configured yet, inherit Pose 1's hair & posture as a starting point
      if (!target.hairStyle && !target.posture && (primary.hairStyle || primary.posture)) {
        const next = [...prev];
        next[nextIdx] = { ...primary };
        return next;
      }
      return prev;
    });
    setActiveSlotIndex(nextIdx);
    clearCompiledPreview();
  };

  const clearCompiledPreview = () => {
    setRefinedPrompt('');
    setEnforcedConstraints([]);
    setFramingSummary('');
    setShowCompiledPrompt(false);
  };

  const handleSelectGender = (nextGender: CharacterGender) => {
    if (nextGender === gender) return;
    setGender(nextGender);
    // Clear gender-specific dropdown selections when switching between Men and Women
    setSampradaya((prev) => (prev === 'None' ? 'None' : ''));
    setCustomSampradaya('');
    setYajnopavita('');
    setCustomYajnopavita('');
    setAdhoVastram('');
    setCustomAdhoVastram('');
    setUttariya('');
    setCustomUttariya('');
    setOrnaments('');
    setCustomOrnaments('');
    setSlotConfigs([emptyPoseConfig(), emptyPoseConfig(), emptyPoseConfig(), emptyPoseConfig()]);
    setAttemptedSubmit(false);
    clearCompiledPreview();
  };

  const openCreateForm = () => {
    setEditingChar(null);
    setGender('men');
    setName('');
    setVarna('');
    setCustomVarna('');
    setSampradaya('');
    setCustomSampradaya('');
    setYajnopavita('');
    setCustomYajnopavita('');
    setAdhoVastram('');
    setCustomAdhoVastram('');
    setUttariya('');
    setCustomUttariya('');
    setOrnaments('');
    setCustomOrnaments('');
    setSlotConfigs([emptyPoseConfig(), emptyPoseConfig(), emptyPoseConfig(), emptyPoseConfig()]);
    setCharacterDescription('');
    setAttemptedSubmit(false);
    setImageSlots([null, null, null, null]);
    setActiveSlotIndex(0);
    setArchived(false);
    setHoloboxHeightCm(DEFAULT_HOLOBOX_STANDING_CM);
    setHoloboxHeightTouched(false);
    setResearchNote('');
    setResearchSources([]);
    setCompanionPoseNotice('');
    clearCompiledPreview();
    setErrorMsg('');
    setEditorTab('identity');
    setShowEditor(true);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };

  const openEditForm = (char: CanonicalCharacter) => {
    const combined = `${char.honorificRole} ${char.visualDescription} ${char.attireRules} ${char.demeanorRules}`;
    const existingImages = getCharacterImages(char);
    const hydratedSlots: Array<EditableImageSlot | null> = [null, null, null, null];
    existingImages.slice(0, MAX_CHARACTER_IMAGES).forEach((item, idx) => {
      hydratedSlots[idx] = {
        url: item.url,
        rawReferenceUrl: item.url,
        label: item.label,
      };
    });

    const isWomenCharacter =
      combined.includes('Saree / Vastram:') ||
      combined.includes('Blouse & Pallu:') ||
      combined.includes('Traditional Status:') ||
      combined.includes("Women's Heritage Character") ||
      Boolean(matchOptionOrEmpty(combined, WOMEN_ASHRAMA_OPTIONS)) ||
      Boolean(matchOptionOrEmpty(combined, WOMEN_SAREE_DRAPE_OPTIONS)) ||
      Boolean(matchOptionOrEmpty(combined, WOMEN_BLOUSE_PALLU_OPTIONS)) ||
      Boolean(matchOptionOrEmpty(combined, WOMEN_HAIR_STYLE_OPTIONS)) ||
      Boolean(matchOptionOrEmpty(combined, WOMEN_ABHARANA_OPTIONS)) ||
      Boolean(matchOptionOrEmpty(combined, WOMEN_POSTURE_OPTIONS));

    const detectedGender: CharacterGender = isWomenCharacter ? 'women' : 'men';

    const roleVarnaPart = (char.honorificRole || '').split('·')[0]?.trim() || '';
    const hydratedVarna = hydrateOptionOrCustom(roleVarnaPart, combined, VARNA_OPTIONS);

    const extractedMarkings = extractLabeledSegment(char.visualDescription || '', 'Markings:', [
      'Pure #FFFFFF',
    ]);
    const extractedHair = extractLabeledSegment(char.visualDescription || '', 'Hair:', [
      'Markings:',
      'Pure #FFFFFF',
    ]);
    const extractedPosture = extractLabeledSegment(
      char.demeanorRules || '',
      'Posture & Mudra:',
      []
    );

    const hairOpts = detectedGender === 'women' ? WOMEN_HAIR_STYLE_OPTIONS : HAIR_STYLE_OPTIONS;
    const postureOpts = detectedGender === 'women' ? WOMEN_POSTURE_OPTIONS : POSTURE_OPTIONS;

    const hydratedSlotConfigs: PoseSlotConfig[] = [
      emptyPoseConfig(),
      emptyPoseConfig(),
      emptyPoseConfig(),
      emptyPoseConfig(),
    ];

    // Hydrate per-pose hair if saved as "Pose 1: ...; Pose 2: ..."
    const poseHairSegments = extractedHair.includes('Pose 1:')
      ? extractedHair.split(';').map((s) => s.trim())
      : [];
    const posePostureSegments = extractedPosture.includes('Pose 1:')
      ? extractedPosture.split(';').map((s) => s.trim())
      : [];

    const defaultHair = hydrateOptionOrCustom(
      poseHairSegments[0] ? poseHairSegments[0].replace(/^Pose\s*\d+:\s*/i, '') : extractedHair,
      combined,
      hairOpts
    );
    const defaultPosture = hydrateOptionOrCustom(
      posePostureSegments[0]
        ? posePostureSegments[0].replace(/^Pose\s*\d+:\s*/i, '')
        : extractedPosture,
      combined,
      postureOpts
    );

    for (let i = 0; i < MAX_CHARACTER_IMAGES; i++) {
      const slotHairSeg = poseHairSegments.find((s) =>
        new RegExp(`^Pose\\s*${i + 1}:`, 'i').test(s)
      );
      const slotPostureSeg = posePostureSegments.find((s) =>
        new RegExp(`^Pose\\s*${i + 1}:`, 'i').test(s)
      );
      const h = slotHairSeg
        ? hydrateOptionOrCustom(slotHairSeg.replace(/^Pose\s*\d+:\s*/i, ''), '', hairOpts)
        : i === 0 || hydratedSlots[i]
        ? defaultHair
        : { selected: '', custom: '' };
      const p = slotPostureSeg
        ? hydrateOptionOrCustom(slotPostureSeg.replace(/^Pose\s*\d+:\s*/i, ''), '', postureOpts)
        : i === 0 || hydratedSlots[i]
        ? defaultPosture
        : { selected: '', custom: '' };
      hydratedSlotConfigs[i] = {
        hairStyle: h.selected,
        customHairStyle: h.custom,
        posture: p.selected,
        customPosture: p.custom,
      };
    }

    setEditingChar(char);
    setGender(detectedGender);
    setName(char.name || '');
    setVarna(hydratedVarna.selected as VarnaOption | '');
    setCustomVarna(hydratedVarna.custom);

    if (detectedGender === 'women') {
      const extractedSaree = extractLabeledSegment(char.attireRules || '', 'Saree / Vastram:', [
        'Blouse & Pallu:',
        'Traditional Status:',
        'Abharana:',
      ]);
      const extractedBlouse = extractLabeledSegment(char.attireRules || '', 'Blouse & Pallu:', [
        'Traditional Status:',
        'Abharana:',
      ]);
      const extractedStatus = extractLabeledSegment(
        char.attireRules || '',
        'Traditional Status:',
        ['Abharana:']
      );
      const extractedAbharana = extractLabeledSegment(char.attireRules || '', 'Abharana:', []);

      const sam = hydrateOptionOrCustom(
        extractedMarkings,
        combined.toLowerCase().includes('sri vaishnavite')
          ? 'Sri Vaishnavite (Sreechurnam, Forehead ONLY, No Body Markings)'
          : combined,
        WOMEN_SAMPRADAYA_OPTIONS
      );
      const status = hydrateOptionOrCustom(extractedStatus, combined, WOMEN_ASHRAMA_OPTIONS);
      const saree = hydrateOptionOrCustom(extractedSaree, combined, WOMEN_SAREE_DRAPE_OPTIONS);
      const blouse = hydrateOptionOrCustom(extractedBlouse, combined, WOMEN_BLOUSE_PALLU_OPTIONS);
      const orn = hydrateOptionOrCustom(extractedAbharana, combined, WOMEN_ABHARANA_OPTIONS);

      setSampradaya(sam.selected as WomenSampradayaOption | '');
      setCustomSampradaya(sam.custom);
      setYajnopavita(status.selected as WomenAshramaOption | '');
      setCustomYajnopavita(status.custom);
      setAdhoVastram(saree.selected as WomenSareeDrapeOption | '');
      setCustomAdhoVastram(saree.custom);
      setUttariya(blouse.selected as WomenBlousePalluOption | '');
      setCustomUttariya(blouse.custom);
      setOrnaments(orn.selected as WomenAbharanaOption | '');
      setCustomOrnaments(orn.custom);
    } else {
      const extractedAdho = extractLabeledSegment(char.attireRules || '', 'Adho-Vastram:', [
        'Uttariya:',
        'Yajnopavita:',
        'Abharana:',
      ]);
      const extractedUttariya = extractLabeledSegment(char.attireRules || '', 'Uttariya:', [
        'Yajnopavita:',
        'Abharana:',
      ]);
      const extractedYajno = extractLabeledSegment(char.attireRules || '', 'Yajnopavita:', [
        'Abharana:',
      ]);
      const extractedAbharana = extractLabeledSegment(char.attireRules || '', 'Abharana:', []);

      const sam = hydrateOptionOrCustom(extractedMarkings, combined, SAMPRADAYA_OPTIONS);
      const yajno =
        extractedYajno.startsWith('Hidden Under')
          ? { selected: 'Auto (Based on Varna & Marital/Ashrama Status)', custom: '' }
          : hydrateOptionOrCustom(extractedYajno, combined, YAJNOPAVITA_OPTIONS);
      const adho = hydrateOptionOrCustom(extractedAdho, combined, ADHO_VASTRAM_OPTIONS);
      const utt = hydrateOptionOrCustom(extractedUttariya, combined, UTTARIYA_OPTIONS);
      const orn = hydrateOptionOrCustom(extractedAbharana, combined, ABHARANA_OPTIONS);

      setSampradaya(sam.selected as SampradayaOption | '');
      setCustomSampradaya(sam.custom);
      setYajnopavita(yajno.selected as YajnopavitaOption | '');
      setCustomYajnopavita(yajno.custom);
      setAdhoVastram(adho.selected as AdhoVastramOption | '');
      setCustomAdhoVastram(adho.custom);
      setUttariya(utt.selected as UttariyaOption | '');
      setCustomUttariya(utt.custom);
      setOrnaments(orn.selected as AbharanaOption | '');
      setCustomOrnaments(orn.custom);
    }

    setSlotConfigs(hydratedSlotConfigs);
    setCharacterDescription(stripAutoAppendedAppearanceMeta(char.visualDescription || ''));
    setAttemptedSubmit(false);
    setImageSlots(hydratedSlots);
    setActiveSlotIndex(0);
    setArchived(char.archived);
    setHoloboxHeightCm(resolveHoloBoxHeightCm(char));
    setHoloboxHeightTouched(typeof char.holoboxHeightCm === 'number');
    setResearchNote('');
    setResearchSources([]);
    setCompanionPoseNotice('');
    clearCompiledPreview();
    setErrorMsg('');
    setEditorTab('identity');
    setShowEditor(true);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };

  const closeEditor = () => {
    setShowEditor(false);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };

  const activeSlot = imageSlots[activeSlotIndex];
  const filledSlots = imageSlots.filter((s): s is EditableImageSlot => Boolean(s && s.url));

  const resolvedVarna = resolveFieldValue(varna, customVarna);
  const resolvedSampradaya = resolveFieldValue(sampradaya, customSampradaya);
  const resolvedYajnopavita = resolveFieldValue(yajnopavita, customYajnopavita);
  const resolvedAdhoVastram = resolveFieldValue(adhoVastram, customAdhoVastram);
  const resolvedUttariya = resolveFieldValue(uttariya, customUttariya);
  const resolvedHairStyle = resolveFieldValue(hairStyle, customHairStyle);
  const resolvedOrnaments = resolveFieldValue(ornaments, customOrnaments);
  const resolvedPosture = resolveFieldValue(posture, customPosture);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Allow re-uploading the same file later if desired
    e.target.value = '';
    if (!file) return;
    setErrorMsg('');
    try {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          if (typeof reader.result === 'string') {
            const fullResDataUrl = reader.result;
            const compressed = await compressPortraitImage(fullResDataUrl);
            setImageSlots((prev) => {
              const next = [...prev];
              const existingLabel = next[activeSlotIndex]?.label;
              next[activeSlotIndex] = {
                url: compressed,
                rawReferenceUrl: fullResDataUrl,
                label:
                  existingLabel ||
                  shortPoseLabel(resolvedPosture, resolvedHairStyle, activeSlotIndex),
              };
              return next;
            });
            clearCompiledPreview();
          }
        } catch (innerErr: unknown) {
          setErrorMsg(
            innerErr instanceof Error ? innerErr.message : 'Failed to compress uploaded pose image.'
          );
        }
      };
      reader.onerror = () => {
        setErrorMsg('Failed to read the selected image file.');
      };
      reader.readAsDataURL(file);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to process image.');
    }
  };

  const handleClearSlot = (slotIdx: number) => {
    setImageSlots((prev) => {
      const next = [...prev];
      next[slotIdx] = null;
      return next;
    });
    clearCompiledPreview();
  };

  const handleSetPrimarySlot = (slotIdx: number) => {
    if (slotIdx === 0) return;
    setImageSlots((prev) => {
      const target = prev[slotIdx];
      if (!target) return prev;
      const next = [...prev];
      next[slotIdx] = next[0];
      next[0] = target;
      return next;
    });
    setSlotConfigs((prev) => {
      const next = [...prev];
      const temp = next[slotIdx];
      next[slotIdx] = next[0];
      next[0] = temp;
      return next;
    });
    setActiveSlotIndex(0);
  };

  /**
   * Resolves the reference image to condition Level 1 & Level 2 on:
   * prefers the active slot's reference image, and falls back to the first filled pose
   * so generating Pose 2 (e.g., Shaven Head / Sitting) automatically keeps Pose 1's face locked!
   */
  const getActiveReferenceImage = (): string => {
    const slotSrc = activeSlot?.rawReferenceUrl || activeSlot?.url || '';
    if (slotSrc.startsWith('data:image/')) return slotSrc;
    const primaryFallback = filledSlots[0]?.rawReferenceUrl || filledSlots[0]?.url || '';
    return primaryFallback.startsWith('data:image/') ? primaryFallback : '';
  };

  const validateAllMenusSelected = (): boolean => {
    setAttemptedSubmit(true);
    if (!name.trim() || name.trim().length < 2) {
      setErrorMsg('Enter a character name (at least 2 characters).');
      return false;
    }
    const missingIdentity =
      !isFieldSelected(varna, customVarna) ||
      !isFieldSelected(sampradaya, customSampradaya) ||
      !isFieldSelected(yajnopavita, customYajnopavita);
    const missingAttire =
      !isFieldSelected(adhoVastram, customAdhoVastram) ||
      !isFieldSelected(uttariya, customUttariya) ||
      !isFieldSelected(hairStyle, customHairStyle) ||
      !isFieldSelected(ornaments, customOrnaments) ||
      !isFieldSelected(posture, customPosture);
    if (missingIdentity || missingAttire) {
      setEditorTab(missingIdentity ? 'identity' : 'attire');
      setErrorMsg('Select all required options to continue.');
      return false;
    }
    return true;
  };

  const buildGeneratorPayload = () => {
    const safeVarna = resolvedVarna || 'Brahmin';
    const safeSampradaya = resolvedSampradaya || 'None';
    const resolvedName =
      name.trim() ||
      deriveCharacterName(characterDescription, safeVarna, safeSampradaya, editingChar?.name);
    return {
      gender,
      name: resolvedName,
      varna: resolvedVarna,
      sampradaya: resolvedSampradaya,
      yajnopavita: resolvedYajnopavita,
      adhoVastram: resolvedAdhoVastram,
      uttariya: resolvedUttariya,
      hairStyle: resolvedHairStyle,
      ornaments: resolvedOrnaments,
      posture: resolvedPosture,
      characterDescription: characterDescription.trim(),
      referenceImageDataUrl: getActiveReferenceImage(),
      isPoseVariation: activeSlotIndex > 0 && Boolean(filledSlots[0]),
      holoboxShadowMode,
    };
  };

  // AI Research by Character Name: researches historical/scriptural identity & auto-fills all menus + description
  const handleResearchCharacterByName = async () => {
    setErrorMsg('');
    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setAttemptedSubmit(true);
      setErrorMsg('Enter a character name first (e.g., Ramanujacharya, Andal, Adi Shankaracharya, Gargi) before clicking Research.');
      return;
    }

    setIsResearching(true);
    setResearchNote('');
    setResearchSources([]);
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/characters/research-profile', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ name: trimmedName, preferredGender: gender }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Unable to research character.');
      }

      const researchedGender: CharacterGender = data.gender === 'women' ? 'women' : 'men';
      setGender(researchedGender);

      if (VARNA_OPTIONS.includes(data.varna)) {
        setVarna(data.varna as VarnaOption);
        setCustomVarna('');
      }

      if (researchedGender === 'women') {
        setSampradaya(
          WOMEN_SAMPRADAYA_OPTIONS.includes(data.sampradaya)
            ? (data.sampradaya as WomenSampradayaOption)
            : ''
        );
        setCustomSampradaya('');
        setYajnopavita(
          WOMEN_ASHRAMA_OPTIONS.includes(data.yajnopavita)
            ? (data.yajnopavita as WomenAshramaOption)
            : ''
        );
        setCustomYajnopavita('');
        setAdhoVastram(
          WOMEN_SAREE_DRAPE_OPTIONS.includes(data.adhoVastram)
            ? (data.adhoVastram as WomenSareeDrapeOption)
            : ''
        );
        setCustomAdhoVastram('');
        setUttariya(
          WOMEN_BLOUSE_PALLU_OPTIONS.includes(data.uttariya)
            ? (data.uttariya as WomenBlousePalluOption)
            : ''
        );
        setCustomUttariya('');
        setOrnaments(
          WOMEN_ABHARANA_OPTIONS.includes(data.ornaments)
            ? (data.ornaments as WomenAbharanaOption)
            : ''
        );
        setCustomOrnaments('');
        updateActivePoseConfig({
          hairStyle: WOMEN_HAIR_STYLE_OPTIONS.includes(data.hairStyle) ? data.hairStyle : '',
          customHairStyle: '',
          posture: WOMEN_POSTURE_OPTIONS.includes(data.posture) ? data.posture : '',
          customPosture: '',
        });
      } else {
        setSampradaya(
          SAMPRADAYA_OPTIONS.includes(data.sampradaya)
            ? (data.sampradaya as SampradayaOption)
            : ''
        );
        setCustomSampradaya('');
        setYajnopavita(
          YAJNOPAVITA_OPTIONS.includes(data.yajnopavita)
            ? (data.yajnopavita as YajnopavitaOption)
            : ''
        );
        setCustomYajnopavita('');
        setAdhoVastram(
          ADHO_VASTRAM_OPTIONS.includes(data.adhoVastram)
            ? (data.adhoVastram as AdhoVastramOption)
            : ''
        );
        setCustomAdhoVastram('');
        setUttariya(
          UTTARIYA_OPTIONS.includes(data.uttariya)
            ? (data.uttariya as UttariyaOption)
            : ''
        );
        setCustomUttariya('');
        setOrnaments(
          ABHARANA_OPTIONS.includes(data.ornaments)
            ? (data.ornaments as AbharanaOption)
            : ''
        );
        setCustomOrnaments('');
        updateActivePoseConfig({
          hairStyle: HAIR_STYLE_OPTIONS.includes(data.hairStyle) ? data.hairStyle : '',
          customHairStyle: '',
          posture: POSTURE_OPTIONS.includes(data.posture) ? data.posture : '',
          customPosture: '',
        });
      }

      if (typeof data.characterDescription === 'string' && data.characterDescription.trim()) {
        setCharacterDescription(data.characterDescription.trim());
      }
      if (typeof data.researchNote === 'string' && data.researchNote.trim()) {
        setResearchNote(data.researchNote.trim());
      }
      if (Array.isArray(data.sources)) {
        setResearchSources(
          data.sources.filter(
            (s: { title?: string; uri?: string }) =>
              typeof s?.uri === 'string' && s.uri.startsWith('https://')
          )
        );
      }
      setAttemptedSubmit(false);
      clearCompiledPreview();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to research character.');
    } finally {
      setIsResearching(false);
    }
  };

  // Level 1: Compile exact prompt via AI Prompt Architect + Hardcoded Rules
  const handleRefinePromptLevel1 = async () => {
    setErrorMsg('');
    if (!validateAllMenusSelected()) return;
    const refImg = getActiveReferenceImage();
    if (!refImg) {
      setErrorMsg(
        'Please upload at least one reference image first so the generator can lock and preserve handheld objects.'
      );
      return;
    }

    setIsRefiningPrompt(true);
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/characters/refine-portrait-prompt', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(buildGeneratorPayload()),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Level 1 prompt compilation failed.');
      }
      setRefinedPrompt(data.refinedPrompt || '');
      setEnforcedConstraints(Array.isArray(data.enforcedConstraints) ? data.enforcedConstraints : []);
      setFramingSummary(data.framingSummary || '');
      setShowCompiledPrompt(true);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to refine portrait prompt.');
    } finally {
      setIsRefiningPrompt(false);
    }
  };

  // Level 2: Render image into the currently selected Pose Slot (1-4)
  const handleGeneratePortraitLevel2 = async () => {
    setErrorMsg('');
    if (!validateAllMenusSelected()) return;
    const refImg = getActiveReferenceImage();
    if (!refImg) {
      setErrorMsg(
        'Please upload at least one reference image first. Reference image conditioning is required to lock handheld objects.'
      );
      return;
    }

    const targetSlotIdx = activeSlotIndex;
    setIsGeneratingPortrait(true);
    try {
      const idToken = await user.getIdToken();
      const res = await fetch('/api/characters/generate-portrait', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          ...buildGeneratorPayload(),
          refinedPrompt: refinedPrompt.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Portrait generation failed.');
      }
      if (data.refinedPrompt) {
        setRefinedPrompt(data.refinedPrompt);
      }
      if (Array.isArray(data.enforcedConstraints) && data.enforcedConstraints.length > 0) {
        setEnforcedConstraints(data.enforcedConstraints);
      }
      if (data.framingSummary) {
        setFramingSummary(data.framingSummary);
      }
      const compressed = await compressPortraitImage(data.imageDataUrl);
      const poseCaption = shortPoseLabel(resolvedPosture, resolvedHairStyle, targetSlotIdx);

      setImageSlots((prev) => {
        const next = [...prev];
        next[targetSlotIdx] = {
          url: compressed,
          rawReferenceUrl: prev[targetSlotIdx]?.rawReferenceUrl || refImg,
          label: poseCaption,
        };
        return next;
      });
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to generate portrait.');
    } finally {
      setIsGeneratingPortrait(false);
    }
  };

  // Detect whether Pose 1 is currently seated so the one-click Companion Pose button generates the opposite posture at identical scale
  const primaryPoseText = `${slotConfigs[0]?.posture || ''} ${slotConfigs[0]?.customPosture || ''} ${imageSlots[0]?.label || ''}`;
  const isPrimarySeated = isSeatedPoseText(primaryPoseText);
  const companionTargetKind: 'seated' | 'standing' = isPrimarySeated ? 'standing' : 'seated';
  const hasBothStandingAndSeated = (() => {
    let hasSeated = false;
    let hasStanding = false;
    imageSlots.forEach((slot, idx) => {
      if (!slot?.url) return;
      const text = `${slot.label || ''} ${slotConfigs[idx]?.posture || ''} ${slotConfigs[idx]?.customPosture || ''}`;
      if (isSeatedPoseText(text)) hasSeated = true;
      else hasStanding = true;
    });
    return hasSeated && hasStanding;
  })();

  const handleGenerateCompanionPose = async () => {
    setErrorMsg('');
    setCompanionPoseNotice('');
    const primarySlot = imageSlots[0];
    if (!primarySlot?.url) {
      setErrorMsg('Upload or generate Pose 1 first before creating a matching seated/standing second pose.');
      return;
    }

    const primaryRef = primarySlot.rawReferenceUrl || primarySlot.url;
    if (!primaryRef.startsWith('data:image/')) {
      setErrorMsg('Pose 1 must be a saved image to lock face, attire, and anatomical scale.');
      return;
    }

    // Pick first empty slot (Pose 2-4), otherwise update Pose 2
    const emptyIdx = imageSlots.findIndex((s, idx) => idx > 0 && !s?.url);
    const targetSlotIdx = emptyIdx !== -1 ? emptyIdx : 1;

    const targetPosture =
      companionTargetKind === 'seated'
        ? gender === 'women'
          ? WOMEN_POSTURE_OPTIONS[1]
          : POSTURE_OPTIONS[0]
        : gender === 'women'
          ? WOMEN_POSTURE_OPTIONS[0]
          : POSTURE_OPTIONS[2];

    const inheritedHair = slotConfigs[0]?.hairStyle || hairStyle;
    const inheritedCustomHair = slotConfigs[0]?.customHairStyle || customHairStyle;

    setSlotConfigs((prev) => {
      const next = [...prev];
      next[targetSlotIdx] = {
        hairStyle: inheritedHair,
        customHairStyle: inheritedCustomHair,
        posture: targetPosture,
        customPosture: '',
      };
      return next;
    });
    setActiveSlotIndex(targetSlotIdx);
    clearCompiledPreview();

    setIsGeneratingCompanionPose(true);
    try {
      const idToken = await user.getIdToken();
      const basePayload = buildGeneratorPayload();
      const resolvedInheritedHair =
        inheritedHair === CUSTOM_OPTION_VALUE
          ? inheritedCustomHair.trim()
          : inheritedHair || basePayload.hairStyle;

      const res = await fetch('/api/characters/generate-portrait', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          ...basePayload,
          hairStyle: resolvedInheritedHair || basePayload.hairStyle,
          posture: targetPosture,
          referenceImageDataUrl: primaryRef,
          isPoseVariation: true,
          companionPoseTarget: companionTargetKind,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Companion pose generation failed.');
      }

      const compressed = await compressPortraitImage(data.imageDataUrl);
      const label =
        companionTargetKind === 'seated' ? 'Seated (Same Scale)' : 'Standing (Same Scale)';

      setImageSlots((prev) => {
        const next = [...prev];
        next[targetSlotIdx] = {
          url: compressed,
          rawReferenceUrl: primaryRef,
          label,
        };
        return next;
      });

      const standingCm = isPrimarySeated
        ? Math.min(176, Math.round(holoboxHeightCm / 0.72))
        : holoboxHeightCm;
      const seatedCm = isPrimarySeated
        ? holoboxHeightCm
        : Math.max(85, Math.round(holoboxHeightCm * 0.72));

      setCompanionPoseNotice(
        `Pose ${targetSlotIdx + 1} (${label}) generated at identical head-to-shoulder scale (${standingCm} cm standing · ${seatedCm} cm seated on the ${HOLOBOX_SCREEN_HEIGHT_CM} cm HoloBox). Click Save Character to keep both poses.`
      );
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to generate matching second pose.');
    } finally {
      setIsGeneratingCompanionPose(false);
    }
  };

  const handleSaveCharacter = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    if (!validateAllMenusSelected()) return;

    const validSlotEntries = imageSlots
      .map((slot, idx) => ({ slot, idx }))
      .filter(
        (entry): entry is { slot: EditableImageSlot; idx: number } =>
          Boolean(entry.slot && entry.slot.url)
      );
    if (validSlotEntries.length === 0) {
      setErrorMsg('Upload or generate at least 1 character image before saving.');
      return;
    }

    setIsSaving(true);
    let primaryImageUrl = validSlotEntries[0].slot.url;
    let additionalImageUrls = validSlotEntries
      .slice(1, MAX_CHARACTER_IMAGES)
      .map((entry) => entry.slot.url);
    try {
      if (primaryImageUrl.length > MAX_CHARACTER_IMAGE_CHARS) {
        primaryImageUrl = await compressPortraitImage(primaryImageUrl);
      }
      additionalImageUrls = await Promise.all(
        additionalImageUrls.map((url) =>
          url.length > MAX_CHARACTER_IMAGE_CHARS ? compressPortraitImage(url) : Promise.resolve(url)
        )
      );
    } catch (err: unknown) {
      setIsSaving(false);
      setErrorMsg(err instanceof Error ? err.message : 'Unable to compress pose image for saving.');
      return;
    }
    const imageLabels = validSlotEntries
      .slice(0, MAX_CHARACTER_IMAGES)
      .map((entry, outIdx) => entry.slot.label?.trim() || `Pose ${outIdx + 1}`);

    const cleanName = name.trim().slice(0, 80);
    const cleanedCustomDesc = stripAutoAppendedAppearanceMeta(characterDescription);

    // Compile per-pose Hair/Headwear and Posture summaries if multiple poses differ
    const perPoseHairs = validSlotEntries.map((entry, outIdx) => {
      const cfg = slotConfigs[entry.idx];
      const h = resolveFieldValue(cfg?.hairStyle || '', cfg?.customHairStyle || '') || resolvedHairStyle;
      return { poseNum: outIdx + 1, value: h };
    });
    const uniqueHairs = Array.from(new Set(perPoseHairs.map((item) => item.value).filter(Boolean)));
    const compiledHairText =
      uniqueHairs.length > 1
        ? perPoseHairs.map((item) => `Pose ${item.poseNum}: ${item.value}`).join('; ')
        : uniqueHairs[0] || resolvedHairStyle;

    const perPosePostures = validSlotEntries.map((entry, outIdx) => {
      const cfg = slotConfigs[entry.idx];
      const p = resolveFieldValue(cfg?.posture || '', cfg?.customPosture || '') || resolvedPosture;
      return { poseNum: outIdx + 1, value: p };
    });
    const uniquePostures = Array.from(
      new Set(perPosePostures.map((item) => item.value).filter(Boolean))
    );
    const compiledPostureText =
      uniquePostures.length > 1
        ? perPosePostures.map((item) => `Pose ${item.poseNum}: ${item.value}`).join('; ')
        : uniquePostures[0] || resolvedPosture;

    let compiledRole: string;
    let compiledAppearance: string;
    let compiledAttire: string;
    let compiledDemeanor: string;

    if (gender === 'women') {
      compiledRole = (
        resolvedSampradaya === 'None'
          ? `${resolvedVarna} · Women's Heritage Character`
          : `${resolvedVarna} · ${resolvedSampradaya}`
      ).slice(0, 100);
      compiledAppearance = [
        cleanedCustomDesc,
        `Hair: ${compiledHairText}.`,
        `Markings: ${resolvedSampradaya}.`,
        'Pure #FFFFFF white studio backdrop.',
      ]
        .filter(Boolean)
        .join(' ')
        .slice(0, 800);
      compiledAttire = `Saree / Vastram: ${resolvedAdhoVastram}. Blouse & Pallu: ${resolvedUttariya}. Traditional Status: ${resolvedYajnopavita}. Abharana: ${resolvedOrnaments}.`.slice(
        0,
        500
      );
      compiledDemeanor = `Posture & Mudra: ${compiledPostureText}.`.slice(0, 400);
    } else {
      const effectiveThread = resolveAutoYajnopavita(
        resolvedVarna,
        resolvedYajnopavita,
        resolvedAdhoVastram,
        resolvedUttariya
      );
      compiledRole = (
        resolvedSampradaya === 'None'
          ? `${resolvedVarna} · Heritage Character`
          : `${resolvedVarna} · ${resolvedSampradaya}`
      ).slice(0, 100);
      compiledAppearance = [
        cleanedCustomDesc,
        `Hair: ${compiledHairText}.`,
        `Markings: ${resolvedSampradaya}.`,
        'Pure #FFFFFF white studio backdrop.',
      ]
        .filter(Boolean)
        .join(' ')
        .slice(0, 800);
      compiledAttire = `Adho-Vastram: ${resolvedAdhoVastram}. Uttariya: ${resolvedUttariya}. Yajnopavita: ${effectiveThread}. Abharana: ${resolvedOrnaments}.`.slice(
        0,
        500
      );
      compiledDemeanor = `Posture & Mudra: ${compiledPostureText}.`.slice(0, 400);
    }

    const safeHoloboxHeightCm = Math.max(
      80,
      Math.min(180, Math.round(Number(holoboxHeightCm) || DEFAULT_HOLOBOX_STANDING_CM))
    );

    try {
      if (editingChar) {
        await updateCanonicalCharacter({
          char: editingChar,
          name: cleanName,
          honorificRole: compiledRole,
          visualDescription: compiledAppearance,
          attireRules: compiledAttire,
          demeanorRules: compiledDemeanor,
          imageUrl: primaryImageUrl,
          additionalImageUrls,
          imageLabels,
          holoboxHeightCm: safeHoloboxHeightCm,
          archived,
        });
      } else {
        await createCanonicalCharacter({
          user,
          actorName,
          studio,
          name: cleanName,
          honorificRole: compiledRole,
          visualDescription: compiledAppearance,
          attireRules: compiledAttire,
          demeanorRules: compiledDemeanor,
          imageUrl: primaryImageUrl,
          additionalImageUrls,
          imageLabels,
          holoboxHeightCm: safeHoloboxHeightCm,
        });
      }
      closeEditor();
      await onRefresh();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save character.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteCharacter = async (char: CanonicalCharacter) => {
    setErrorMsg('');
    setDeletingId(char.charId);
    try {
      await deleteCanonicalCharacter({
        char,
        remainingCharacters: characters,
      });
      setConfirmDeleteId(null);
      await onRefresh();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to remove character.');
    } finally {
      setDeletingId(null);
    }
  };

  const displayedCharacters = characters.filter((c) => (showArchived ? true : !c.archived));
  const identityMissing =
    attemptedSubmit &&
    (!isFieldSelected(varna, customVarna) ||
      !isFieldSelected(sampradaya, customSampradaya) ||
      !isFieldSelected(yajnopavita, customYajnopavita));
  const attireMissing =
    attemptedSubmit &&
    (!isFieldSelected(adhoVastram, customAdhoVastram) ||
      !isFieldSelected(uttariya, customUttariya) ||
      !isFieldSelected(hairStyle, customHairStyle) ||
      !isFieldSelected(ornaments, customOrnaments) ||
      !isFieldSelected(posture, customPosture));
  const holoboxHeightPct = Math.round(
    (Math.min(180, Math.max(80, holoboxHeightCm)) / HOLOBOX_SCREEN_HEIGHT_CM) * 100
  );

  return (
    <div className="space-y-8">
      {showEditor ? (
        <>
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 border-b border-amber-200/12">
            <div className="space-y-2">
              <button
                type="button"
                onClick={closeEditor}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-stone-400 hover:text-amber-300 transition-colors cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to Characters</span>
              </button>
              <h2 className="text-3xl lg:text-4xl font-semibold text-stone-100">
                {editingChar ? `Edit ${editingChar.name}` : 'New Character'}
              </h2>
            </div>
          </div>

          <form
            onSubmit={handleSaveCharacter}
            className="liquid-glass p-5 sm:p-7 space-y-6"
          >
            {/* Minimal Header */}
            <div className="flex items-center justify-between gap-4 pb-4 border-b border-amber-200/12">
              <h3 className="text-lg sm:text-xl font-semibold text-stone-100 tracking-tight">
                {editingChar ? `Character Profile · ${editingChar.name}` : 'Character Profile'}
              </h3>
              <button
                type="button"
                onClick={closeEditor}
                className="p-2 rounded-full text-stone-400 hover:text-stone-100 hover:bg-white/10 transition-colors cursor-pointer"
                aria-label="Close character form"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-7 items-start">
            {/* Left Column: Portrait & 4 Poses */}
            <div className="lg:col-span-5 space-y-3.5">
              <div className="flex items-center justify-between gap-2 min-h-[20px]">
                <span className="text-xs font-semibold text-stone-200">
                  Pose {activeSlotIndex + 1}
                  {activeSlotIndex === 0 && (
                    <span className="font-normal text-stone-400"> · Primary</span>
                  )}
                </span>
                <div className="flex items-center gap-3">
                  {activeSlot && activeSlotIndex > 0 && (
                    <button
                      type="button"
                      onClick={() => handleSetPrimarySlot(activeSlotIndex)}
                      className="text-xs font-medium text-amber-400 hover:text-amber-300 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Star className="w-3 h-3" />
                      <span>Primary</span>
                    </button>
                  )}
                  {activeSlot && (
                    <button
                      type="button"
                      onClick={() => handleClearSlot(activeSlotIndex)}
                      className="text-xs text-stone-400 hover:text-red-400 transition-colors cursor-pointer"
                    >
                      Remove
                    </button>
                  )}
                </div>
              </div>

              <div className="aspect-square w-full rounded-2xl holobox-pure-canvas overflow-hidden flex items-center justify-center">
                {activeSlot?.url ? (
                  <ResilientImage
                    src={activeSlot.url}
                    alt={`${name || editingChar?.name || 'Character'}, Pose ${activeSlotIndex + 1}`}
                    className="w-full h-full object-contain bg-white"
                  />
                ) : (
                  <div className="text-center p-6 text-stone-400 space-y-2">
                    <Camera className="w-7 h-7 mx-auto opacity-70" />
                    <p className="text-xs font-medium text-stone-500">Upload or Generate</p>
                  </div>
                )}
              </div>

              {/* 4-Slot Pose Strip */}
              <div className="grid grid-cols-4 gap-2">
                {imageSlots.map((slot, idx) => {
                  const isActive = idx === activeSlotIndex;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => handleSelectPoseSlot(idx)}
                      className={`relative aspect-square rounded-xl holobox-pure-canvas overflow-hidden flex flex-col items-center justify-center transition-all cursor-pointer ${
                        isActive
                          ? '!border-amber-500 ring-2 ring-amber-500/40'
                          : 'hover:border-amber-300/50'
                      }`}
                    >
                      {slot?.url ? (
                        <>
                          <ResilientImage
                            src={slot.url}
                            alt={slot.label || `Pose ${idx + 1}`}
                            className="w-full h-full object-contain bg-white"
                          />
                          <span className="absolute inset-x-0 bottom-0 bg-stone-950/80 backdrop-blur-sm text-white text-[10px] px-1 py-0.5 truncate text-center">
                            {slot.label || (idx === 0 ? 'Primary' : `Pose ${idx + 1}`)}
                          </span>
                        </>
                      ) : (
                        <div className="flex flex-col items-center justify-center text-stone-500">
                          <Plus className="w-3.5 h-3.5" />
                          <span className="text-[10px] font-medium mt-0.5">{idx + 1}</span>
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>

              {activeSlot && (
                <input
                  type="text"
                  maxLength={60}
                  value={activeSlot.label}
                  onChange={(e) => {
                    const val = e.target.value;
                    setImageSlots((prev) => {
                      const next = [...prev];
                      if (next[activeSlotIndex]) {
                        next[activeSlotIndex] = { ...next[activeSlotIndex]!, label: val };
                      }
                      return next;
                    });
                  }}
                  placeholder={`Pose ${activeSlotIndex + 1} label`}
                  className="w-full px-3.5 py-2 rounded-xl text-xs liquid-input focus:outline-none"
                />
              )}

              <div className="flex flex-wrap gap-2">
                <label className="flex-1 min-w-[130px] py-2.5 px-3 text-xs font-medium liquid-btn-secondary flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap">
                  <Upload className="w-3.5 h-3.5 shrink-0 text-amber-400" />
                  <span>{activeSlot?.url ? 'Replace Photo' : 'Upload Photo'}</span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={handleFileUpload}
                    className="hidden"
                  />
                </label>

                {imageSlots[0]?.url && (
                  <button
                    type="button"
                    disabled={isGeneratingCompanionPose || isGeneratingPortrait || isRefiningPrompt}
                    onClick={handleGenerateCompanionPose}
                    className="flex-1 min-w-[130px] py-2.5 px-3 text-xs font-medium liquid-btn-secondary !text-amber-200 flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
                  >
                    {isGeneratingCompanionPose ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                        <span>Generating…</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        <span>
                          {hasBothStandingAndSeated ? 'Redo' : 'Add'}{' '}
                          {companionTargetKind === 'seated' ? 'Seated' : 'Standing'}
                        </span>
                      </>
                    )}
                  </button>
                )}
              </div>

              {companionPoseNotice && (
                <div className="p-2.5 rounded-xl liquid-banner-ok text-xs flex items-start gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-400" />
                  <span>{companionPoseNotice}</span>
                </div>
              )}
            </div>

            {/* Right Column: Clean Tabbed Inspector */}
            <div className="lg:col-span-7 flex flex-col space-y-5">
              {/* Name + Auto-Fill + Gender Row */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                  <input
                    type="text"
                    maxLength={80}
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      clearCompiledPreview();
                    }}
                    placeholder="Character name *"
                    className={`flex-1 min-w-[180px] px-3.5 py-2.5 rounded-xl text-sm liquid-input focus:outline-none ${
                      attemptedSubmit && name.trim().length < 2
                        ? '!border-red-400/70 !bg-red-950/40'
                        : ''
                    }`}
                  />
                  <button
                    type="button"
                    disabled={isResearching || isRefiningPrompt || isGeneratingPortrait}
                    onClick={handleResearchCharacterByName}
                    className="px-3.5 py-2.5 text-xs font-semibold liquid-btn-secondary !text-amber-200 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {isResearching ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                    ) : (
                      <Search className="w-3.5 h-3.5 text-amber-400" />
                    )}
                    <span>{isResearching ? 'Filling…' : 'Auto-Fill'}</span>
                  </button>
                  <div className="liquid-segmented p-1 inline-flex items-center shrink-0">
                    <button
                      type="button"
                      aria-pressed={gender === 'men'}
                      onClick={() => handleSelectGender('men')}
                      className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                        gender === 'men'
                          ? 'liquid-segment-active text-amber-50'
                          : 'text-stone-400 hover:text-stone-100'
                      }`}
                    >
                      Men
                    </button>
                    <button
                      type="button"
                      aria-pressed={gender === 'women'}
                      onClick={() => handleSelectGender('women')}
                      className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                        gender === 'women'
                          ? 'liquid-segment-active text-amber-50'
                          : 'text-stone-400 hover:text-stone-100'
                      }`}
                    >
                      Women
                    </button>
                  </div>
                </div>

                {researchNote && (
                  <div className="p-3 rounded-xl liquid-glass-warm text-xs text-stone-300 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <p className="leading-relaxed">{researchNote}</p>
                      <button
                        type="button"
                        onClick={() => {
                          setResearchNote('');
                          setResearchSources([]);
                        }}
                        className="text-stone-400 hover:text-stone-100 shrink-0 cursor-pointer"
                        aria-label="Dismiss note"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    {researchSources.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-stone-400">
                        {researchSources.map((src, idx) => (
                          <a
                            key={idx}
                            href={src.uri}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-0.5 text-amber-400 hover:underline truncate max-w-[180px]"
                          >
                            <span className="truncate">{src.title}</span>
                            <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                          </a>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 3-Tab Segmented Navigation */}
              <div className="liquid-segmented p-1 grid grid-cols-3 gap-1">
                <button
                  type="button"
                  onClick={() => setEditorTab('identity')}
                  className={`py-2 px-3 rounded-full text-xs font-semibold transition-all cursor-pointer flex items-center justify-center gap-1.5 whitespace-nowrap ${
                    editorTab === 'identity'
                      ? 'liquid-segment-active text-amber-50'
                      : 'text-stone-400 hover:text-stone-100'
                  }`}
                >
                  <span>Identity</span>
                  {identityMissing && <span className="w-1.5 h-1.5 rounded-full bg-red-400" />}
                </button>
                <button
                  type="button"
                  onClick={() => setEditorTab('attire')}
                  className={`py-2 px-3 rounded-full text-xs font-semibold transition-all cursor-pointer flex items-center justify-center gap-1.5 whitespace-nowrap ${
                    editorTab === 'attire'
                      ? 'liquid-segment-active text-amber-50'
                      : 'text-stone-400 hover:text-stone-100'
                  }`}
                >
                  <span>Attire &amp; Pose</span>
                  {attireMissing && <span className="w-1.5 h-1.5 rounded-full bg-red-400" />}
                </button>
                <button
                  type="button"
                  onClick={() => setEditorTab('holobox')}
                  className={`py-2 px-3 rounded-full text-xs font-semibold transition-all cursor-pointer flex items-center justify-center gap-1.5 whitespace-nowrap ${
                    editorTab === 'holobox'
                      ? 'liquid-segment-active text-amber-50'
                      : 'text-stone-400 hover:text-stone-100'
                  }`}
                >
                  <span>HoloBox</span>
                </button>
              </div>

              {/* Tab Content */}
              {editorTab === 'identity' && (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <PhysicalSelectMenu
                      label="Varna"
                      placeholder="Select..."
                      options={VARNA_OPTIONS}
                      value={varna}
                      customValue={customVarna}
                      onCustomChange={(val) => {
                        setCustomVarna(val);
                        clearCompiledPreview();
                      }}
                      customPlaceholder="Custom varna or role..."
                      missing={attemptedSubmit && !isFieldSelected(varna, customVarna)}
                      onChange={(val) => {
                        setVarna(val);
                        clearCompiledPreview();
                      }}
                    />

                    {gender === 'men' ? (
                      <PhysicalSelectMenu
                        label="Sampradaya"
                        placeholder="Select..."
                        options={SAMPRADAYA_OPTIONS}
                        value={sampradaya as SampradayaOption | ''}
                        customValue={customSampradaya}
                        onCustomChange={(val) => {
                          setCustomSampradaya(val);
                          clearCompiledPreview();
                        }}
                        customPlaceholder="Custom marking..."
                        missing={attemptedSubmit && !isFieldSelected(sampradaya, customSampradaya)}
                        onChange={(val) => {
                          setSampradaya(val);
                          clearCompiledPreview();
                        }}
                      />
                    ) : (
                      <PhysicalSelectMenu
                        label="Sampradaya"
                        placeholder="Select..."
                        options={WOMEN_SAMPRADAYA_OPTIONS}
                        value={sampradaya as WomenSampradayaOption | ''}
                        customValue={customSampradaya}
                        onCustomChange={(val) => {
                          setCustomSampradaya(val);
                          clearCompiledPreview();
                        }}
                        customPlaceholder="Custom marking..."
                        missing={attemptedSubmit && !isFieldSelected(sampradaya, customSampradaya)}
                        onChange={(val) => {
                          setSampradaya(val);
                          clearCompiledPreview();
                        }}
                      />
                    )}
                  </div>

                  {gender === 'women' && sampradaya.startsWith('Sri Vaishnavite') && (
                    <div className="flex items-center gap-3 p-2.5 rounded-xl liquid-glass-warm">
                      <img
                        src={WOMEN_SREECHURNAM_REFERENCE_IMAGE}
                        alt="Sreechurnam forehead mark"
                        className="w-9 h-10 rounded-lg object-cover border border-amber-200/20 bg-white shrink-0"
                      />
                      <span className="text-xs font-medium text-stone-200">
                        Sreechurnam forehead reference
                      </span>
                    </div>
                  )}

                  {gender === 'men' ? (
                    <PhysicalSelectMenu
                      label="Sacred Thread"
                      placeholder="Select..."
                      options={YAJNOPAVITA_OPTIONS}
                      value={yajnopavita as YajnopavitaOption | ''}
                      customValue={customYajnopavita}
                      onCustomChange={(val) => {
                        setCustomYajnopavita(val);
                        clearCompiledPreview();
                      }}
                      customPlaceholder="Custom sacred thread..."
                      missing={attemptedSubmit && !isFieldSelected(yajnopavita, customYajnopavita)}
                      onChange={(val) => {
                        setYajnopavita(val);
                        clearCompiledPreview();
                      }}
                    />
                  ) : (
                    <PhysicalSelectMenu
                      label="Traditional Status"
                      placeholder="Select..."
                      options={WOMEN_ASHRAMA_OPTIONS}
                      value={yajnopavita as WomenAshramaOption | ''}
                      customValue={customYajnopavita}
                      onCustomChange={(val) => {
                        setCustomYajnopavita(val);
                        clearCompiledPreview();
                      }}
                      customPlaceholder="Custom status..."
                      missing={attemptedSubmit && !isFieldSelected(yajnopavita, customYajnopavita)}
                      onChange={(val) => {
                        setYajnopavita(val);
                        clearCompiledPreview();
                      }}
                    />
                  )}

                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-stone-300">
                      Description
                    </label>
                    <textarea
                      rows={3}
                      maxLength={700}
                      value={characterDescription}
                      onChange={(e) => {
                        setCharacterDescription(e.target.value);
                        clearCompiledPreview();
                      }}
                      placeholder="Age, face, expression, details..."
                      className="w-full px-3.5 py-2.5 rounded-xl text-sm liquid-input focus:outline-none resize-y"
                    />
                  </div>
                </div>
              )}

              {editorTab === 'attire' && (
                <div className="space-y-4">
                  {gender === 'men' ? (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <PhysicalSelectMenu
                          label="Lower Garment"
                          placeholder="Select..."
                          options={ADHO_VASTRAM_OPTIONS}
                          value={adhoVastram as AdhoVastramOption | ''}
                          customValue={customAdhoVastram}
                          onCustomChange={(val) => {
                            setCustomAdhoVastram(val);
                            clearCompiledPreview();
                          }}
                          customPlaceholder="Custom lower garment..."
                          missing={attemptedSubmit && !isFieldSelected(adhoVastram, customAdhoVastram)}
                          onChange={(val) => {
                            setAdhoVastram(val);
                            clearCompiledPreview();
                          }}
                        />

                        <PhysicalSelectMenu
                          label="Upper Drape"
                          placeholder="Select..."
                          options={UTTARIYA_OPTIONS}
                          value={uttariya as UttariyaOption | ''}
                          customValue={customUttariya}
                          onCustomChange={(val) => {
                            setCustomUttariya(val);
                            clearCompiledPreview();
                          }}
                          customPlaceholder="Custom upper drape..."
                          missing={attemptedSubmit && !isFieldSelected(uttariya, customUttariya)}
                          onChange={(val) => {
                            setUttariya(val);
                            clearCompiledPreview();
                          }}
                        />
                      </div>

                      <PhysicalSelectMenu
                        label="Ornaments"
                        placeholder="Select..."
                        options={ABHARANA_OPTIONS}
                        value={ornaments as AbharanaOption | ''}
                        customValue={customOrnaments}
                        onCustomChange={(val) => {
                          setCustomOrnaments(val);
                          clearCompiledPreview();
                        }}
                        customPlaceholder="Custom ornaments..."
                        missing={attemptedSubmit && !isFieldSelected(ornaments, customOrnaments)}
                        onChange={(val) => {
                          setOrnaments(val);
                          clearCompiledPreview();
                        }}
                      />

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <PhysicalSelectMenu
                          label="Hair & Headwear"
                          badge={`Pose ${activeSlotIndex + 1}`}
                          placeholder="Select..."
                          options={HAIR_STYLE_OPTIONS}
                          value={hairStyle as HairStyleOption | ''}
                          customValue={customHairStyle}
                          onCustomChange={(val) => {
                            updateActivePoseConfig({ customHairStyle: val });
                            clearCompiledPreview();
                          }}
                          customPlaceholder="Custom hair or headwear..."
                          missing={attemptedSubmit && !isFieldSelected(hairStyle, customHairStyle)}
                          onChange={(val) => {
                            updateActivePoseConfig({ hairStyle: val });
                            clearCompiledPreview();
                          }}
                        />

                        <PhysicalSelectMenu
                          label="Posture & Hands"
                          badge={`Pose ${activeSlotIndex + 1}`}
                          placeholder="Select..."
                          options={POSTURE_OPTIONS}
                          value={posture as PostureOption | ''}
                          customValue={customPosture}
                          onCustomChange={(val) => {
                            updateActivePoseConfig({ customPosture: val });
                            clearCompiledPreview();
                          }}
                          customPlaceholder="Custom posture..."
                          missing={attemptedSubmit && !isFieldSelected(posture, customPosture)}
                          onChange={(val) => {
                            updateActivePoseConfig({ posture: val });
                            if (!holoboxHeightTouched && activeSlotIndex === 0) {
                              setHoloboxHeightCm(
                                isSeatedPoseText(val)
                                  ? DEFAULT_HOLOBOX_SEATED_CM
                                  : DEFAULT_HOLOBOX_STANDING_CM
                              );
                            }
                            clearCompiledPreview();
                          }}
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <PhysicalSelectMenu
                          label="Saree & Drape"
                          placeholder="Select..."
                          options={WOMEN_SAREE_DRAPE_OPTIONS}
                          value={adhoVastram as WomenSareeDrapeOption | ''}
                          customValue={customAdhoVastram}
                          onCustomChange={(val) => {
                            setCustomAdhoVastram(val);
                            clearCompiledPreview();
                          }}
                          customPlaceholder="Custom saree drape..."
                          missing={attemptedSubmit && !isFieldSelected(adhoVastram, customAdhoVastram)}
                          onChange={(val) => {
                            setAdhoVastram(val);
                            clearCompiledPreview();
                          }}
                        />

                        <PhysicalSelectMenu
                          label="Blouse & Pallu"
                          placeholder="Select..."
                          options={WOMEN_BLOUSE_PALLU_OPTIONS}
                          value={uttariya as WomenBlousePalluOption | ''}
                          customValue={customUttariya}
                          onCustomChange={(val) => {
                            setCustomUttariya(val);
                            clearCompiledPreview();
                          }}
                          customPlaceholder="Custom blouse or pallu..."
                          missing={attemptedSubmit && !isFieldSelected(uttariya, customUttariya)}
                          onChange={(val) => {
                            setUttariya(val);
                            clearCompiledPreview();
                          }}
                        />
                      </div>

                      <PhysicalSelectMenu
                        label="Ornaments"
                        placeholder="Select..."
                        options={WOMEN_ABHARANA_OPTIONS}
                        value={ornaments as WomenAbharanaOption | ''}
                        customValue={customOrnaments}
                        onCustomChange={(val) => {
                          setCustomOrnaments(val);
                          clearCompiledPreview();
                        }}
                        customPlaceholder="Custom jewelry..."
                        missing={attemptedSubmit && !isFieldSelected(ornaments, customOrnaments)}
                        onChange={(val) => {
                          setOrnaments(val);
                          clearCompiledPreview();
                        }}
                      />

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <PhysicalSelectMenu
                          label="Hair & Flowers"
                          badge={`Pose ${activeSlotIndex + 1}`}
                          placeholder="Select..."
                          options={WOMEN_HAIR_STYLE_OPTIONS}
                          value={hairStyle as WomenHairStyleOption | ''}
                          customValue={customHairStyle}
                          onCustomChange={(val) => {
                            updateActivePoseConfig({ customHairStyle: val });
                            clearCompiledPreview();
                          }}
                          customPlaceholder="Custom hairstyle..."
                          missing={attemptedSubmit && !isFieldSelected(hairStyle, customHairStyle)}
                          onChange={(val) => {
                            updateActivePoseConfig({ hairStyle: val });
                            clearCompiledPreview();
                          }}
                        />

                        <PhysicalSelectMenu
                          label="Posture & Hands"
                          badge={`Pose ${activeSlotIndex + 1}`}
                          placeholder="Select..."
                          options={WOMEN_POSTURE_OPTIONS}
                          value={posture as WomenPostureOption | ''}
                          customValue={customPosture}
                          onCustomChange={(val) => {
                            updateActivePoseConfig({ customPosture: val });
                            clearCompiledPreview();
                          }}
                          customPlaceholder="Custom posture..."
                          missing={attemptedSubmit && !isFieldSelected(posture, customPosture)}
                          onChange={(val) => {
                            updateActivePoseConfig({ posture: val });
                            if (!holoboxHeightTouched && activeSlotIndex === 0) {
                              setHoloboxHeightCm(
                                isSeatedPoseText(val)
                                  ? DEFAULT_HOLOBOX_SEATED_CM
                                  : DEFAULT_HOLOBOX_STANDING_CM
                              );
                            }
                            clearCompiledPreview();
                          }}
                        />
                      </div>
                    </>
                  )}
                </div>
              )}

              {editorTab === 'holobox' && (
                <div className="space-y-5">
                  {/* Display Height */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-stone-300">Display Height</span>
                      <span className="text-xs font-mono tabular-nums text-stone-400">
                        {holoboxHeightPct}% screen
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="liquid-segmented p-1 inline-flex items-center">
                        <button
                          type="button"
                          onClick={() => {
                            setHoloboxHeightCm(DEFAULT_HOLOBOX_STANDING_CM);
                            setHoloboxHeightTouched(true);
                          }}
                          className={`px-3 py-1.5 rounded-full text-xs font-medium transition-all cursor-pointer whitespace-nowrap ${
                            holoboxHeightCm === DEFAULT_HOLOBOX_STANDING_CM
                              ? 'liquid-segment-active text-amber-50 font-semibold'
                              : 'text-stone-400 hover:text-stone-100'
                          }`}
                        >
                          Standing ({DEFAULT_HOLOBOX_STANDING_CM} cm)
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setHoloboxHeightCm(DEFAULT_HOLOBOX_SEATED_CM);
                            setHoloboxHeightTouched(true);
                          }}
                          className={`px-3 py-1.5 rounded-full text-xs font-medium transition-all cursor-pointer whitespace-nowrap ${
                            holoboxHeightCm === DEFAULT_HOLOBOX_SEATED_CM
                              ? 'liquid-segment-active text-amber-50 font-semibold'
                              : 'text-stone-400 hover:text-stone-100'
                          }`}
                        >
                          Seated ({DEFAULT_HOLOBOX_SEATED_CM} cm)
                        </button>
                      </div>
                      <div className="inline-flex items-center gap-1.5 ml-auto">
                        <input
                          id="holobox-height-cm"
                          aria-label="Custom height in cm"
                          type="number"
                          min={80}
                          max={180}
                          step={1}
                          value={holoboxHeightCm}
                          onChange={(e) => {
                            const parsed = Number.parseInt(e.target.value, 10);
                            if (Number.isFinite(parsed)) {
                              setHoloboxHeightCm(Math.max(80, Math.min(180, parsed)));
                              setHoloboxHeightTouched(true);
                            }
                          }}
                          className="w-20 px-2.5 py-1.5 rounded-xl text-xs font-mono tabular-nums liquid-input focus:outline-none text-right"
                        />
                        <span className="text-xs text-stone-400">cm</span>
                      </div>
                    </div>
                  </div>

                  {/* Grounded Shadow */}
                  <div className="space-y-2">
                    <span className="block text-xs font-medium text-stone-300">Shadow</span>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {HOLOBOX_SHADOW_OPTIONS.map((opt) => {
                        const isSel = holoboxShadowMode === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            title={opt.subtitle}
                            disabled={
                              isGeneratingPortrait || isGeneratingCompanionPose || isRefiningPrompt
                            }
                            onClick={() => {
                              setHoloboxShadowMode(opt.value);
                              clearCompiledPreview();
                            }}
                            className={`px-3 py-2 rounded-xl text-xs font-medium text-center transition-all cursor-pointer disabled:opacity-50 ${
                              isSel
                                ? 'liquid-btn-primary !font-semibold'
                                : 'liquid-btn-secondary text-stone-300'
                            }`}
                          >
                            {opt.shortLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Prompt Compiler */}
                  <div className="space-y-2.5">
                    <span className="block text-xs font-medium text-stone-300">Prompt</span>
                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        disabled={isRefiningPrompt || isGeneratingPortrait}
                        onClick={handleRefinePromptLevel1}
                        className="px-3.5 py-2 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
                      >
                        {isRefiningPrompt ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                        )}
                        <span>{isRefiningPrompt ? 'Compiling…' : 'Compile Prompt'}</span>
                      </button>

                      {refinedPrompt && (
                        <button
                          type="button"
                          onClick={() => setShowCompiledPrompt((prev) => !prev)}
                          className="text-xs font-medium text-amber-400 hover:underline whitespace-nowrap cursor-pointer"
                        >
                          {showCompiledPrompt ? 'Hide Prompt' : 'View Prompt'}
                        </button>
                      )}
                    </div>

                    {refinedPrompt && showCompiledPrompt && (
                      <div className="p-3.5 rounded-2xl liquid-glass-warm space-y-2.5">
                        {framingSummary && (
                          <p className="text-xs text-amber-200 font-medium">{framingSummary}</p>
                        )}
                        {enforcedConstraints.length > 0 && (
                          <ul className="space-y-1 text-xs text-stone-300">
                            {enforcedConstraints.map((item, idx) => (
                              <li key={idx} className="flex items-start gap-1.5">
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                                <span>{item}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        <div className="p-3 rounded-xl bg-black/40 border border-amber-200/12 text-xs font-mono text-stone-200 whitespace-pre-wrap leading-relaxed max-h-40 overflow-y-auto">
                          {refinedPrompt}
                        </div>
                      </div>
                    )}
                  </div>

                  {editingChar && (
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-stone-300 pt-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={archived}
                        onChange={(e) => setArchived(e.target.checked)}
                        className="rounded border-stone-600 accent-amber-600"
                      />
                      <span>Archive character</span>
                    </label>
                  )}
                </div>
              )}

              {/* Footer Actions */}
              <div className="pt-4 border-t border-amber-200/12 space-y-3">
                {errorMsg && (
                  <div className="p-3 rounded-xl liquid-banner-err text-xs flex items-center gap-2">
                    <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <button
                    type="button"
                    disabled={isRefiningPrompt || isGeneratingPortrait}
                    onClick={handleGeneratePortraitLevel2}
                    className="px-4 py-2.5 text-xs font-semibold liquid-btn-secondary !text-amber-200 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {isGeneratingPortrait ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                    ) : (
                      <Wand2 className="w-3.5 h-3.5 text-amber-400" />
                    )}
                    <span>
                      {isGeneratingPortrait
                        ? `Generating Pose ${activeSlotIndex + 1}…`
                        : `Generate Pose ${activeSlotIndex + 1}`}
                    </span>
                  </button>

                  <div className="flex items-center gap-2.5 ml-auto">
                    <button
                      type="button"
                      onClick={closeEditor}
                      className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={isSaving}
                      className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      {isSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>
                        {editingChar ? 'Save' : 'Add Character'}
                        {filledSlots.length > 0 ? ` (${filledSlots.length})` : ''}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </form>
        </>
      ) : (
        <>
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 border-b border-amber-200/12">
            <div>
              <h2 className="text-3xl lg:text-4xl font-semibold text-stone-100">
                Characters
              </h2>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => setShowArchived((v) => !v)}
                className="px-3.5 py-2 text-xs font-medium liquid-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
              >
                {showArchived ? 'Hide Archived' : 'Show Archived'}
              </button>
              <button
                type="button"
                onClick={openCreateForm}
                className="px-4 py-2 text-xs font-semibold liquid-btn-primary flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Character</span>
              </button>
            </div>
          </div>

          {/* Character Cards Catalog */}
          {displayedCharacters.length === 0 ? (
        <div className="liquid-glass p-12 text-center space-y-4">
          <Users className="w-8 h-8 text-stone-500 mx-auto" />
          <h3 className="text-lg font-semibold text-stone-100">
            {characters.length === 0 ? 'No Characters Yet' : 'No Active Characters'}
          </h3>
          {characters.length === 0 && (
            <button
              type="button"
              onClick={openCreateForm}
              className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Character</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
          {displayedCharacters.map((char) => {
            const canEdit = isAdmin || char.createdByUid === user.uid;
            const isConfirmingDelete = confirmDeleteId === char.charId;
            const isDeleting = deletingId === char.charId;
            const images = getCharacterImages(char);
            const rawIdx = cardActivePose[char.charId] ?? 0;
            const activeIdx = rawIdx >= 0 && rawIdx < images.length ? rawIdx : 0;
            const currentImage = images[activeIdx] || { url: char.imageUrl, label: 'Pose 1' };

            const introResolved = resolveCharacterVideoForSlot(char, 'intro', allVideoOptions);
            const listeningResolved = resolveCharacterVideoForSlot(
              char,
              'listening',
              allVideoOptions
            );
            const speakingResolved = resolveCharacterVideoForSlot(
              char,
              'speaking',
              allVideoOptions
            );

            const videoButtons: Array<{
              slot: CharacterVideoSlot;
              label: string;
              icon: React.ReactNode;
              option: CharacterVideoOption | null;
            }> = [
              {
                slot: 'intro',
                label: 'Introduction Video',
                icon: <Film className="w-3.5 h-3.5 shrink-0" />,
                option: introResolved.option,
              },
              {
                slot: 'listening',
                label: 'Listening Video',
                icon: <Ear className="w-3.5 h-3.5 shrink-0" />,
                option: listeningResolved.option,
              },
              {
                slot: 'speaking',
                label: 'Speaking Video',
                icon: <Mic className="w-3.5 h-3.5 shrink-0" />,
                option: speakingResolved.option,
              },
            ];

            const setPoseIdx = (nextIdx: number) => {
              setCardActivePose((prev) => ({
                ...prev,
                [char.charId]: nextIdx,
              }));
            };

            return (
              <article
                key={char.charId}
                className="liquid-glass flex flex-col overflow-hidden"
              >
                {/* Large Full-Width Square Showcase Image */}
                <div className="holobox-pure-canvas border-b border-amber-200/12">
                  <div className="relative aspect-square w-full holobox-pure-canvas overflow-hidden">
                    <ResilientImage
                      src={currentImage.url}
                      alt={`${char.name}: ${currentImage.label}`}
                      fallbackLabel={char.name}
                      className="w-full h-full object-contain bg-white"
                    />

                    {images.length > 1 && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            setPoseIdx((activeIdx - 1 + images.length) % images.length)
                          }
                          aria-label="Previous pose"
                          className="absolute left-2.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full liquid-btn-secondary flex items-center justify-center cursor-pointer"
                        >
                          <ChevronLeft className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setPoseIdx((activeIdx + 1) % images.length)}
                          aria-label="Next pose"
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full liquid-btn-secondary flex items-center justify-center cursor-pointer"
                        >
                          <ChevronRight className="w-4 h-4" />
                        </button>
                        <div className="absolute bottom-2.5 left-2.5 right-2.5 flex items-center justify-between gap-2 pointer-events-none">
                          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-stone-950/80 backdrop-blur-md text-white truncate">
                            {currentImage.label}
                          </span>
                          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-mono tabular-nums bg-stone-950/80 backdrop-blur-md text-white shrink-0">
                            {activeIdx + 1} / {images.length}
                          </span>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Multi-Pose Thumbnail Selector (shown when character has 2-4 images) */}
                  {images.length > 1 && (
                    <div className="grid grid-cols-4 gap-2 p-2.5 bg-[#190709] border-t border-amber-200/12">
                      {images.map((img, idx) => {
                        const isSelectedPose = idx === activeIdx;
                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => setPoseIdx(idx)}
                            className={`relative aspect-square rounded-xl holobox-pure-canvas border overflow-hidden cursor-pointer transition-all ${
                              isSelectedPose
                                ? 'border-amber-500 ring-2 ring-amber-500/40'
                                : 'border-amber-200/20 hover:border-amber-300/50'
                            }`}
                          >
                            <ResilientImage
                              src={img.url}
                              alt={img.label}
                              className="w-full h-full object-contain bg-white"
                            />
                            <span className="absolute inset-x-0 bottom-0 bg-stone-950/80 text-white text-[9px] px-1 py-0.5 truncate text-center">
                              {img.label}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Clean Card Body: Name + Video Buttons Only */}
                <div className="p-5 flex-1 flex flex-col gap-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xl font-serif font-semibold text-stone-100 leading-snug truncate">
                      {char.name}
                    </h3>
                    {char.archived && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-amber-400 shrink-0">
                        <Archive className="w-3 h-3" /> Archived
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-2">
                    {videoButtons.map((btn) => {
                      const hasVideo = Boolean(btn.option);
                      const isClickable = hasVideo || isAdmin;
                      return (
                        <button
                          key={btn.slot}
                          type="button"
                          disabled={!isClickable}
                          title={
                            btn.option
                              ? `${btn.label}: ${btn.option.title}`
                              : isAdmin
                                ? `Assign ${btn.label}`
                                : `${btn.label} not assigned`
                          }
                          onClick={() => {
                            if (btn.option) {
                              setPlayingVideoModal({
                                char,
                                slot: btn.slot,
                                option: btn.option,
                              });
                            } else if (isAdmin) {
                              setAssigningChar(char);
                            }
                          }}
                          className={`w-full px-3.5 py-2.5 rounded-xl text-xs font-medium flex items-center justify-between gap-2 transition-all whitespace-nowrap ${
                            hasVideo
                              ? 'liquid-btn-secondary text-stone-100 hover:!border-amber-400/50 cursor-pointer'
                              : isAdmin
                                ? 'bg-black/25 border border-dashed border-amber-200/20 text-stone-400 hover:text-amber-200 hover:border-amber-400/40 cursor-pointer'
                                : 'bg-black/20 border border-white/8 text-stone-500 cursor-not-allowed'
                          }`}
                        >
                          <span className="inline-flex items-center gap-2 min-w-0">
                            <span className={hasVideo ? 'text-amber-400' : 'text-stone-500'}>
                              {btn.icon}
                            </span>
                            <span className="truncate">{btn.label}</span>
                          </span>
                          {hasVideo ? (
                            <Play className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                          ) : (
                            <span className="text-[11px] text-stone-500 shrink-0">
                              {isAdmin ? 'Assign' : 'Not set'}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {introResolved.option &&
                    listeningResolved.option &&
                    speakingResolved.option &&
                    isAdmin && (
                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() =>
                            setDeployingKioskModal({
                              char,
                              introOption: introResolved.option!,
                              listeningOption: listeningResolved.option!,
                              speakingOption: speakingResolved.option!,
                            })
                          }
                          title={
                            char.kioskEnabled
                              ? 'Character added to kiosk — click to reupload'
                              : 'Add character to Kiosk'
                          }
                          className={
                            char.kioskEnabled
                              ? 'w-full px-3.5 py-2.5 rounded-xl text-xs font-semibold bg-emerald-950/55 border border-emerald-400/45 text-emerald-200 hover:bg-emerald-900/60 hover:border-emerald-300/65 flex items-center justify-center gap-1.5 transition-all cursor-pointer'
                              : 'w-full px-3.5 py-2.5 rounded-xl text-xs font-semibold liquid-btn-primary flex items-center justify-center gap-2 transition-all cursor-pointer'
                          }
                        >
                          {char.kioskEnabled ? (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                              <span>Character added to kiosk</span>
                            </>
                          ) : (
                            <>
                              <MonitorPlay className="w-3.5 h-3.5 shrink-0" />
                              <span>Add to Kiosk</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}
                </div>

                {/* Compact Admin / Creator Action Footer */}
                {(canEdit || isAdmin) && (
                  <div className="px-5 py-3 bg-black/25 border-t border-amber-200/10 flex flex-wrap items-center justify-between gap-2 text-xs text-stone-400 mt-auto">
                    {isAdmin ? (
                      <button
                        type="button"
                        onClick={() => setAssigningChar(char)}
                        className="inline-flex items-center gap-1.5 text-amber-300 font-medium hover:text-amber-200 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <SlidersHorizontal className="w-3.5 h-3.5" />
                        <span>Assign Videos</span>
                      </button>
                    ) : (
                      <span />
                    )}
                    <div className="flex items-center gap-3 shrink-0">
                      {canEdit && !isConfirmingDelete && (
                        <button
                          type="button"
                          onClick={() => openEditForm(char)}
                          className="inline-flex items-center gap-1 text-stone-200 font-medium hover:text-amber-300 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                          <span>Edit</span>
                        </button>
                      )}
                      {isAdmin &&
                        (isConfirmingDelete ? (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={isDeleting}
                              onClick={() => handleDeleteCharacter(char)}
                              className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-red-200 bg-red-950/70 border border-red-400/55 hover:bg-red-900/75 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                            >
                              {isDeleting ? 'Removing...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              disabled={isDeleting}
                              onClick={() => setConfirmDeleteId(null)}
                              className="text-stone-400 hover:text-stone-100 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(char.charId)}
                            className="inline-flex items-center gap-1 text-red-400 font-medium hover:text-red-300 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Remove</span>
                          </button>
                        ))}
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
        </>
      )}

      {playingVideoModal && (
        <CharacterVideoPlayerModal
          char={playingVideoModal.char}
          slot={playingVideoModal.slot}
          option={playingVideoModal.option}
          user={user}
          isAdmin={isAdmin}
          onClose={() => setPlayingVideoModal(null)}
          onOpenAssign={() => {
            const targetChar = playingVideoModal.char;
            setPlayingVideoModal(null);
            setAssigningChar(targetChar);
          }}
        />
      )}

      {assigningChar && isAdmin && (
        <AdminAssignCharacterVideosModal
          char={assigningChar}
          allOptions={allVideoOptions}
          user={user}
          onClose={() => setAssigningChar(null)}
          onSaved={onRefresh}
        />
      )}

      {deployingKioskModal && isAdmin && (
        <KioskDeployModal
          char={deployingKioskModal.char}
          introOption={deployingKioskModal.introOption}
          listeningOption={deployingKioskModal.listeningOption}
          speakingOption={deployingKioskModal.speakingOption}
          firebaseUser={user}
          onClose={() => setDeployingKioskModal(null)}
          onSaved={onRefresh}
        />
      )}
    </div>
  );
};
