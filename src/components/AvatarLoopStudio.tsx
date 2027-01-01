import React, { useEffect, useMemo, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CloudUpload,
  Download,
  Ear,
  ExternalLink,
  Film,
  Hand,
  HeartHandshake,
  Loader2,
  MessageSquare,
  Play,
  Repeat,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  Wind,
  X,
} from 'lucide-react';
import {
  connectGoogleDriveAccount,
  DRIVE_TARGET_ACCOUNT_EMAIL,
  getCachedDriveAccessToken,
  isDriveBackupAvailable,
} from '../firebase';
import {
  CanonicalCharacter,
  DEFAULT_HOLOBOX_SHADOW_MODE,
  formatTimestamp,
  getCharacterImages,
  getVideoCreditCost,
  GuardrailAuditResult,
  HeritageVideo,
  HOLOBOX_SHADOW_OPTIONS,
  HoloBoxClipKind,
  HoloBoxShadowMode,
  isMudraClipKind,
  isRepeatingLoopClipKind,
  resolveHoloBoxHeightCm,
  ScholarReviewStatus,
  ShortClipDuration,
  StudioWorkspace,
  VideoResolution,
} from '../types';
import {
  completeVideoGeneration,
  createGeneratingVideo,
  deleteHeritageVideo,
  failVideoGeneration,
  formatStudioErrorMessage,
  updateHeritageVideoUrl,
  updateVideoScholarReview,
} from '../services/studioService';
import {
  buildListeningDriveFolderPath,
  DRIVE_STUDIO_FOLDER_NAME,
  extractGoogleDriveFileId,
  extractStreamFileKey,
  fetchServerDriveStatus,
  isGoogleDriveUrl,
  sanitizeDriveFileName,
  uploadServerVideoToGoogleDrive,
} from '../services/driveService';
import {
  cacheStreamUrlInVault,
  deleteVideoBlobFromVault,
  ensureServerVideoFromVault,
  getVideoBlobFromVault,
  saveVideoBlobToVault,
  triggerPersistentVideoDownload,
  verifyPlayableVideoBlob,
} from '../services/videoVaultService';
import { PersistentVideoPlayer } from './PersistentVideoPlayer';
import { ResilientImage } from './ResilientImage';

export type ChatbotLoopMode = HoloBoxClipKind;

type WizardStep = 'character' | 'clip' | 'preview' | 'saved';

type ClipCategoryId =
  | 'speaking'
  | 'listening'
  | 'idle'
  | 'transition'
  | 'greeting_namaste'
  | 'blessing_farewell';

type TransitionSubKind =
  | 'transition_idle_to_listening'
  | 'transition_listening_to_speaking'
  | 'transition_speaking_to_listening';

type FarewellStyle = 'blessing_mudra' | 'farewell_namaste';

interface PreviewFallbackClip {
  videoId: string;
  title: string;
  videoUrl: string;
  duration: ShortClipDuration;
  clipKind: HoloBoxClipKind;
  variantIndex?: number;
  resolution: VideoResolution;
  characterName: string;
  scholarReviewStatus: ScholarReviewStatus;
}

interface AvatarLoopStudioProps {
  user: User;
  actorName: string;
  isAdmin: boolean;
  studio: StudioWorkspace;
  characters: CanonicalCharacter[];
  videos: HeritageVideo[];
  contributorMode?: boolean;
  allowedCharacterIds?: string[];
  assignedProjectTitle?: string;
  memberCredits?: {
    unlimited: boolean;
    balance: number;
    used: number;
  };
  onRequestMoreCredits?: () => void;
  onRefresh: () => Promise<void>;
  onNavigateTab: (tab: 'characters') => void;
}

const FIXED_LOOP_ASPECT_RATIO = '9:16' as const;
const FIXED_LOOP_VISUAL_PRESET = 'holobox_pure_white' as const;

const SPEAKING_VARIANTS: Array<{
  index: 1 | 2 | 3;
  name: string;
  detail: string;
}> = [
  {
    index: 1,
    name: 'Variant 1 · Calm Conversational',
    detail: 'Warm cadence, gentle forward inclination, natural phrasing.',
  },
  {
    index: 2,
    name: 'Variant 2 · Emphasized Explanation',
    detail: 'Brighter expression, subtle storytelling tilt, gentle emphasis.',
  },
  {
    index: 3,
    name: 'Variant 3 · Reflective Storytelling',
    detail: 'Thoughtful poised pace with a calm affirmative nod.',
  },
];

const LISTENING_VARIANTS: Array<{
  index: 1 | 2 | 3;
  name: string;
  detail: string;
}> = [
  {
    index: 1,
    name: 'Variant 1 · Warm Steady Gaze',
    detail: 'Calm attentive breathing, welcoming expression, one soft nod.',
  },
  {
    index: 2,
    name: 'Variant 2 · Engaged Interest',
    detail: 'Gentle curious head tilt, appreciative smile, light receptive nods.',
  },
  {
    index: 3,
    name: 'Variant 3 · Contemplative Attention',
    detail: 'Serene poised stillness with a calm encouraging smile.',
  },
];

const TRANSITION_OPTIONS: Array<{
  kind: TransitionSubKind;
  shortLabel: string;
  detail: string;
}> = [
  {
    kind: 'transition_idle_to_listening',
    shortLabel: 'Idle → Listening',
    detail: 'Notices a visitor approaching and shifts into warm attentive focus (3s).',
  },
  {
    kind: 'transition_listening_to_speaking',
    shortLabel: 'Listening → Speaking',
    detail: 'Takes a calm breath and gently begins speaking (3s).',
  },
  {
    kind: 'transition_speaking_to_listening',
    shortLabel: 'Speaking → Listening',
    detail: 'Finishes speaking smoothly and settles into an attentive smile (3s).',
  },
];

export function inferHoloBoxClipKind(vid: HeritageVideo): HoloBoxClipKind | 'scene' {
  if (vid.clipKind && vid.clipKind !== 'scene') {
    return vid.clipKind;
  }
  const title = (vid.title || '').toLowerCase();
  if (/idle\s*(?:→|->|to)\s*listening/.test(title)) return 'transition_idle_to_listening';
  if (/listening\s*(?:→|->|to)\s*speaking/.test(title)) return 'transition_listening_to_speaking';
  if (/speaking\s*(?:→|->|to)\s*listening/.test(title)) return 'transition_speaking_to_listening';
  if (/\bidle\b/.test(title)) return 'idle';
  if (/greeting|namaste/.test(title) && !/farewell|blessing/.test(title)) return 'greeting_namaste';
  if (/blessing|farewell|ashirvada/.test(title)) return 'blessing_farewell';
  if (/speaking/.test(title)) return 'speaking';
  if (/listening/.test(title)) return 'listening';
  if (vid.duration === '3s') return 'transition_idle_to_listening';
  if (vid.duration === '5s') return 'speaking';
  return 'scene';
}

export function isAvatarLoopVideo(vid: HeritageVideo): boolean {
  if (vid.clipKind && vid.clipKind !== 'scene') return true;
  if (vid.duration === '3s' || vid.duration === '5s') return true;
  return /idle loop|speaking loop|listening loop|transition|greeting|namaste|blessing|farewell/i.test(
    vid.title
  );
}

export function formatClipKindLabel(kind: HoloBoxClipKind | 'scene', variantIndex?: number): string {
  switch (kind) {
    case 'idle':
      return 'Idle Loop';
    case 'speaking':
      return variantIndex ? `Speaking · Var ${variantIndex}` : 'Speaking Loop';
    case 'listening':
      return variantIndex ? `Listening · Var ${variantIndex}` : 'Listening Loop';
    case 'transition_idle_to_listening':
      return 'Idle → Listening';
    case 'transition_listening_to_speaking':
      return 'Listening → Speaking';
    case 'transition_speaking_to_listening':
      return 'Speaking → Listening';
    case 'greeting_namaste':
      return 'Greeting (Namaste)';
    case 'blessing_farewell':
      return 'Blessing / Farewell';
    default:
      return 'Scene Clip';
  }
}

function getClipDurationForKind(kind: HoloBoxClipKind): ShortClipDuration {
  return kind.startsWith('transition_') ? '3s' : '5s';
}

export const AvatarLoopStudio: React.FC<AvatarLoopStudioProps> = ({
  user,
  actorName,
  isAdmin,
  studio,
  characters,
  videos,
  contributorMode = false,
  allowedCharacterIds,
  assignedProjectTitle,
  memberCredits,
  onRequestMoreCredits,
  onRefresh,
  onNavigateTab,
}) => {
  const allowedCharIdSet = useMemo(
    () => new Set(allowedCharacterIds || []),
    [allowedCharacterIds]
  );

  const activeCharacters = useMemo(() => {
    const nonArchived = characters.filter((c) => !c.archived);
    if (!contributorMode) return nonArchived;
    return nonArchived.filter((c) => allowedCharIdSet.has(c.charId));
  }, [characters, contributorMode, allowedCharIdSet]);

  const isDriveOwner =
    (user.email || '').trim().toLowerCase() === DRIVE_TARGET_ACCOUNT_EMAIL.toLowerCase();

  const allHoloBoxClips = useMemo(() => {
    const loopClips = videos.filter((v) => isAvatarLoopVideo(v));
    if (!contributorMode) return loopClips;
    return loopClips.filter((v) => {
      const kind = inferHoloBoxClipKind(v);
      if (kind !== 'speaking' && kind !== 'listening') return false;
      return (
        v.createdByUid === user.uid ||
        (v.characterIds || []).some((id) => allowedCharIdSet.has(id))
      );
    });
  }, [videos, contributorMode, user.uid, allowedCharIdSet]);

  // 3-step wizard state (+ Saved Clips view)
  const [wizardStep, setWizardStep] = useState<WizardStep>('character');
  const [selectedCharId, setSelectedCharId] = useState<string>(
    () => activeCharacters[0]?.charId || ''
  );
  const [selectedPoseIndex, setSelectedPoseIndex] = useState<number>(0);

  // Step 2: Clip Type & Optional Advanced Settings
  const [clipCategory, setClipCategory] = useState<ClipCategoryId>('speaking');
  const [selectedVariant, setSelectedVariant] = useState<1 | 2 | 3>(1);
  const [transitionSubKind, setTransitionSubKind] = useState<TransitionSubKind>(
    'transition_idle_to_listening'
  );
  const [farewellStyle, setFarewellStyle] = useState<FarewellStyle>('blessing_mudra');
  const [loopResolution, setLoopResolution] = useState<VideoResolution>('1080p');
  const [holoboxShadowMode, setHoloboxShadowMode] = useState<HoloBoxShadowMode>(
    DEFAULT_HOLOBOX_SHADOW_MODE
  );
  const [customNote, setCustomNote] = useState<string>('');
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);

  // Step 3: Preview state
  const [previewVideoId, setPreviewVideoId] = useState<string | null>(null);
  const [previewFallback, setPreviewFallback] = useState<PreviewFallbackClip | null>(null);

  // Saved library state
  const [libraryScope, setLibraryScope] = useState<'selected' | 'all'>('all');

  // Generation & Action States
  const [isGenerating, setIsGenerating] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [syncingVideoId, setSyncingVideoId] = useState<string | null>(null);
  const [downloadingVideoId, setDownloadingVideoId] = useState<string | null>(null);
  const [cancellingVideoId, setCancellingVideoId] = useState<string | null>(null);
  const [confirmDeleteVideoId, setConfirmDeleteVideoId] = useState<string | null>(null);
  const [deletingVideoId, setDeletingVideoId] = useState<string | null>(null);
  const [clearingFailed, setClearingFailed] = useState(false);

  // Scholar Mudra Review Inline State
  const [reviewingVideoId, setReviewingVideoId] = useState<string | null>(null);
  const [flaggingVideoId, setFlaggingVideoId] = useState<string | null>(null);
  const [scholarNoteInput, setScholarNoteInput] = useState('');

  const activeJobRef = useRef<{
    cancelled: boolean;
    interactionId: string;
    videoId: string;
  } | null>(null);

  const goToStep = (next: WizardStep) => {
    setWizardStep(next);
    setErrorMsg('');
    window.scrollTo({ top: 0, behavior: 'instant' });
  };

  useEffect(() => {
    if (activeCharacters.length === 0) {
      if (selectedCharId) setSelectedCharId('');
      return;
    }
    if (!selectedCharId || !activeCharacters.some((c) => c.charId === selectedCharId)) {
      setSelectedCharId(activeCharacters[0].charId);
      setSelectedPoseIndex(0);
    }
  }, [activeCharacters, selectedCharId]);

  useEffect(() => {
    if (contributorMode && clipCategory !== 'speaking' && clipCategory !== 'listening') {
      setClipCategory('speaking');
    }
  }, [contributorMode, clipCategory]);

  useEffect(() => {
    if (!isGenerating) {
      setElapsedSec(0);
      return;
    }
    const timer = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isGenerating]);

  const selectedCharacter = useMemo(
    () => activeCharacters.find((c) => c.charId === selectedCharId) || null,
    [activeCharacters, selectedCharId]
  );

  const selectedCharImages = useMemo(
    () => (selectedCharacter ? getCharacterImages(selectedCharacter) : []),
    [selectedCharacter]
  );

  const selectedPose = selectedCharImages[selectedPoseIndex] || selectedCharImages[0] || null;
  const resolvedHeightCm = selectedCharacter
    ? resolveHoloBoxHeightCm(selectedCharacter, selectedPose?.label)
    : 165;

  const activeClipKind: HoloBoxClipKind = contributorMode
    ? clipCategory === 'listening'
      ? 'listening'
      : 'speaking'
    : clipCategory === 'transition'
      ? transitionSubKind
      : clipCategory;

  const activeDuration: ShortClipDuration = getClipDurationForKind(activeClipKind);
  const activeCreditCost = getVideoCreditCost(activeDuration);
  const insufficientContributorCredits =
    contributorMode &&
    Boolean(memberCredits) &&
    !memberCredits!.unlimited &&
    memberCredits!.balance < activeCreditCost;
  const requiresScholarReview = isMudraClipKind(activeClipKind);

  const selectedCharClips = useMemo(() => {
    if (!selectedCharacter) return [];
    return allHoloBoxClips.filter((v) => {
      if (v.characterIds?.includes(selectedCharacter.charId)) return true;
      return v.title.toLowerCase().includes(selectedCharacter.name.toLowerCase());
    });
  }, [allHoloBoxClips, selectedCharacter]);

  const selectedCharCompletedClips = useMemo(
    () => selectedCharClips.filter((v) => v.status === 'completed' && Boolean(v.videoUrl)),
    [selectedCharClips]
  );

  const kitCoverage = useMemo(() => {
    const byKind = (kind: HoloBoxClipKind) =>
      selectedCharCompletedClips.filter((v) => inferHoloBoxClipKind(v) === kind);

    const idle = byKind('idle');
    const speaking = byKind('speaking');
    const listening = byKind('listening');
    const tIdleListen = byKind('transition_idle_to_listening');
    const tListenSpeak = byKind('transition_listening_to_speaking');
    const tSpeakListen = byKind('transition_speaking_to_listening');
    const greeting = byKind('greeting_namaste');
    const blessing = byKind('blessing_farewell');

    const speakingVariantsPresent = new Set<number>(
      speaking.map((v, i) => v.variantIndex || Math.min(3, i + 1))
    );
    const listeningVariantsPresent = new Set<number>(
      listening.map((v, i) => v.variantIndex || Math.min(3, i + 1))
    );

    const transitionsDoneCount =
      (tIdleListen.length > 0 ? 1 : 0) +
      (tListenSpeak.length > 0 ? 1 : 0) +
      (tSpeakListen.length > 0 ? 1 : 0);

    return {
      idle,
      speaking,
      listening,
      tIdleListen,
      tListenSpeak,
      tSpeakListen,
      transitionsDoneCount,
      greeting,
      blessing,
      speakingVariantsPresent,
      listeningVariantsPresent,
    };
  }, [selectedCharCompletedClips]);

  const stalledHoloBoxClips = useMemo(
    () =>
      allHoloBoxClips.filter(
        (v) =>
          v.status === 'generating' &&
          (isAdmin || v.createdByUid === user.uid) &&
          !(isGenerating && activeJobRef.current?.videoId === v.videoId)
      ),
    [allHoloBoxClips, isAdmin, user.uid, isGenerating]
  );

  const displayedClips =
    libraryScope === 'selected' && selectedCharacter ? selectedCharClips : allHoloBoxClips;

  const failedDeletableClips = useMemo(
    () =>
      displayedClips.filter(
        (v) => v.status === 'failed' && (isAdmin || v.createdByUid === user.uid)
      ),
    [displayedClips, isAdmin, user.uid]
  );

  const previewVideoRecord = useMemo(
    () =>
      previewVideoId
        ? allHoloBoxClips.find((v) => v.videoId === previewVideoId) || null
        : null,
    [allHoloBoxClips, previewVideoId]
  );

  const activePreviewClip = useMemo(() => {
    if (previewVideoRecord) {
      const kind = inferHoloBoxClipKind(previewVideoRecord);
      const resolvedKind: HoloBoxClipKind = kind === 'scene' ? 'speaking' : kind;
      return {
        videoId: previewVideoRecord.videoId,
        title: previewVideoRecord.title,
        videoUrl: previewVideoRecord.videoUrl,
        duration: (previewVideoRecord.duration === '3s' ? '3s' : '5s') as ShortClipDuration,
        clipKind: resolvedKind,
        variantIndex: previewVideoRecord.variantIndex,
        resolution: (previewVideoRecord.resolution || '1080p') as VideoResolution,
        characterName:
          previewVideoRecord.characterNames?.[0] || selectedCharacter?.name || 'Character',
        scholarReviewStatus:
          previewVideoRecord.scholarReviewStatus ||
          (isMudraClipKind(resolvedKind) ? 'pending_scholar_review' : 'not_required'),
        record: previewVideoRecord,
      };
    }
    if (previewFallback && (!previewVideoId || previewFallback.videoId === previewVideoId)) {
      return {
        ...previewFallback,
        record: null as HeritageVideo | null,
      };
    }
    return null;
  }, [previewVideoRecord, previewFallback, previewVideoId, selectedCharacter?.name]);

  const handleSelectCategory = (category: ClipCategoryId) => {
    setClipCategory(category);
    if (category === 'speaking' || category === 'listening') {
      const present =
        category === 'speaking'
          ? kitCoverage.speakingVariantsPresent
          : kitCoverage.listeningVariantsPresent;
      const nextMissing = ([1, 2, 3] as Array<1 | 2 | 3>).find((v) => !present.has(v));
      if (nextMissing) setSelectedVariant(nextMissing);
    } else if (category === 'transition') {
      if (kitCoverage.tIdleListen.length === 0) {
        setTransitionSubKind('transition_idle_to_listening');
      } else if (kitCoverage.tListenSpeak.length === 0) {
        setTransitionSubKind('transition_listening_to_speaking');
      } else {
        setTransitionSubKind('transition_speaking_to_listening');
      }
    }
  };

  const buildClipTitle = (
    char: CanonicalCharacter,
    kind: HoloBoxClipKind,
    variantIdx?: 1 | 2 | 3,
    farewellKind?: FarewellStyle
  ): string => {
    switch (kind) {
      case 'idle':
        return `Idle Loop: ${char.name}`;
      case 'speaking':
        return `Speaking Loop (Var ${variantIdx || 1}): ${char.name}`;
      case 'listening':
        return `Listening Loop (Var ${variantIdx || 1}): ${char.name}`;
      case 'transition_idle_to_listening':
        return `Transition: Idle → Listening: ${char.name}`;
      case 'transition_listening_to_speaking':
        return `Transition: Listening → Speaking: ${char.name}`;
      case 'transition_speaking_to_listening':
        return `Transition: Speaking → Listening: ${char.name}`;
      case 'greeting_namaste':
        return `Greeting (Namaste): ${char.name}`;
      case 'blessing_farewell':
        return farewellKind === 'farewell_namaste'
          ? `Farewell (Namaste): ${char.name}`
          : `Blessing (Ashirvada): ${char.name}`;
      default:
        return `${formatClipKindLabel(kind, variantIdx)}: ${char.name}`;
    }
  };

  const buildClipPrompt = (
    char: CanonicalCharacter,
    kind: HoloBoxClipKind,
    variantIdx?: 1 | 2 | 3,
    farewellKind?: FarewellStyle
  ): string => {
    const note = customNote.trim();
    const shadowClause =
      holoboxShadowMode === 'right'
        ? 'with overhead 3/4 Rembrandt lighting matching HoloBox top LEDs, rich dark self-shadowing in recessed folds and under the chin, a dark tightly anchored feathered contact shadow directly under the feet that runs horizontally right along the floor plane then curves smoothly vertical upward on the right, and strictly pure #FFFFFF transparent-LCD open back wall behind the torso and head with ZERO back-wall shadow or grey floor slab'
        : holoboxShadowMode === 'left'
          ? 'with overhead 3/4 Rembrandt lighting matching HoloBox top LEDs, rich dark self-shadowing in recessed folds and under the chin, a dark tightly anchored feathered contact shadow directly under the feet that runs horizontally left along the floor plane then curves smoothly vertical upward on the left, and strictly pure #FFFFFF transparent-LCD open back wall behind the torso and head with ZERO back-wall shadow or grey floor slab'
          : holoboxShadowMode === 'center'
            ? 'with overhead 3/4 Rembrandt lighting matching HoloBox top LEDs, rich dark self-shadowing in recessed folds, a tight softly feathered dark contact shadow strictly beneath the feet/base, and strictly pure #FFFFFF transparent-LCD open back wall with ZERO back-wall shadow or grey floor slab'
            : 'with overhead 3/4 Rembrandt depth lighting and rich dark self-shadowing on the subject, and strictly pure flat #FFFFFF transparent-LCD void everywhere behind and beneath the figure, ZERO grey studio floor, ZERO contact shadows, ZERO back-wall shadows, and ZERO background textures';
    const exactMatchClause =
      'Keep the person 100% IDENTICAL to the reference image, exact same face, age, skin tone, hair, markings, garments, jewelry, visual style, and EVERY exact handheld object in the exact same hand(s) with ZERO changes, removals, swaps, or additions.';
    const marginClause =
      'Keep 100% of the complete full body from top of head/turban to BOTH COMPLETE FEET cleanly inside safe margins (>=10% pure #FFFFFF on left/right, >=7% below feet, >=6% above head) pinned to the exact same floor line and life-size height.';

    let actionDesc = '';
    if (kind === 'idle') {
      actionDesc = `Seamless 5-second repeating 9:16 vertical full-body HoloBox IDLE loop of ${char.name} (${char.honorificRole}) when no visitor is at the display. Smooth continuous living motion with visible slow rhythmic breathing across the chest and shoulders, two natural relaxed blinks, gentle subtle posture balance, and a serene closed-mouth neutral expression (NOT nodding or speaking), returning smoothly to the opening neutral pose by 5.0s.`;
    } else if (kind === 'speaking') {
      const vDesc =
        variantIdx === 2
          ? 'Variant 2 (Emphasized Explanation): expressive warm eyebrows, gentle storytelling head tilt left and right, clear natural lip cadence.'
          : variantIdx === 3
            ? 'Variant 3 (Reflective Storytelling): serene measured speaking cadence with one gentle affirmative nod mid-phrase and calm natural pauses.'
            : 'Variant 1 (Calm Conversational): warm welcoming forward gaze, smooth conversational speech and subtle natural shoulder breath.';
      actionDesc = `Seamless 5-second repeating 9:16 vertical full-body HoloBox SPEAKING loop (${vDesc}) of ${char.name} (${char.honorificRole}). Eyes stay wide-awake and clearly OPEN looking at the visitor for 95%+ of the clip, natural lip movement, returning seamlessly to the exact starting frame.`;
    } else if (kind === 'listening') {
      const vDesc =
        variantIdx === 2
          ? 'Variant 2 (Engaged Interest): visible natural breathing, bright open eyes with two natural blinks, gentle attentive head tilt (~4 degrees), appreciative warm smile, and light receptive nod.'
          : variantIdx === 3
            ? 'Variant 3 (Contemplative Attention): visible calm rhythmic breathing across chest and shoulders, alert warm eyes with two natural blinks, subtle encouraging eyebrow lift and gentle receptive forward inclination.'
            : 'Variant 1 (Warm Steady Gaze): attentive open eyes looking directly at the visitor with two natural blinks, visible calm rhythmic breathing, warm welcoming smile, and one clear gracious slow nod of understanding.';
      actionDesc = `Seamless 5-second repeating 9:16 vertical full-body HoloBox LISTENING loop (${vDesc}) of ${char.name} (${char.honorificRole}). Continuous living 5-second animation with mouth softly closed, eyes clearly OPEN and attentive for 95%+ of the clip, returning smoothly to the opening neutral pose by 5.0s.`;
    } else if (kind === 'transition_idle_to_listening') {
      actionDesc = `Short 3-second 9:16 vertical full-body HoloBox TRANSITION clip of ${char.name} (${char.honorificRole}) transitioning from calm Idle to attentive Listening as a visitor walks up. Gently lifts gaze to meet the visitor with brightening eyes, slight welcoming smile, and upright attentive posture.`;
    } else if (kind === 'transition_listening_to_speaking') {
      actionDesc = `Short 3-second 9:16 vertical full-body HoloBox TRANSITION clip of ${char.name} (${char.honorificRole}) transitioning from attentive Listening to Speaking. Takes a calm breath, subtly inclines forward with a warm smile, and gently parts lips to begin answering.`;
    } else if (kind === 'transition_speaking_to_listening') {
      actionDesc = `Short 3-second 9:16 vertical full-body HoloBox TRANSITION clip of ${char.name} (${char.honorificRole}) transitioning from Speaking back to Listening. Smoothly finishes final word, gently closes mouth into a serene attentive smile, and settles into poised listening posture.`;
    } else if (kind === 'greeting_namaste') {
      actionDesc = `5-second 9:16 vertical full-body HoloBox GREETING clip of ${char.name} (${char.honorificRole}) welcoming visitors with a traditional respectful Namaste (Anjali Mudra, palms cleanly joined at heart center with a gentle reverent bow of the head and warm smile), then smoothly returning to the exact neutral starting pose.`;
    } else {
      actionDesc =
        farewellKind === 'farewell_namaste'
          ? `5-second 9:16 vertical full-body HoloBox FAREWELL clip of ${char.name} (${char.honorificRole}) bidding visitors a warm farewell with palms joined in traditional Namaste (Anjali Mudra) and a gracious bow of the head, then smoothly returning to the exact neutral starting pose.`
          : `5-second 9:16 vertical full-body HoloBox BLESSING clip of ${char.name} (${char.honorificRole}) offering a traditional serene Ashirvada Mudra (right hand gracefully raised to shoulder height, open palm facing forward in gentle blessing with fingers together and warm benevolent gaze), then smoothly returning to the exact neutral starting pose.`;
    }

    return `${actionDesc} Pure solid #FFFFFF plain white background ${shadowClause}. ${exactMatchClause} ${marginClause}${
      note ? ` Additional direction: ${note}.` : ''
    } Camera stays 100% locked and stationary on the canonical 9:16 starting frame for zero-jump HoloBox kiosk switching.`;
  };

  const handleCancelGeneration = async () => {
    const job = activeJobRef.current;
    if (!job) return;
    job.cancelled = true;
    setStatusMessage('Cancelling...');
    try {
      const idToken = await user.getIdToken();
      if (job.interactionId) {
        await fetch('/api/projects/clips/cancel', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ interactionId: job.interactionId }),
        }).catch(() => {});
      }
      if (job.videoId) {
        await failVideoGeneration({
          user,
          actorName,
          videoId: job.videoId,
          errorMessage: 'Cancelled by user.',
        });
      }
      await onRefresh();
      setErrorMsg('Generation cancelled.');
    } catch (err: unknown) {
      setErrorMsg(formatStudioErrorMessage(err, 'Unable to cancel generation.'));
    } finally {
      activeJobRef.current = null;
      setIsGenerating(false);
      setStatusMessage('');
    }
  };

  const executeSingleClipGeneration = async (params: {
    char: CanonicalCharacter;
    kind: HoloBoxClipKind;
    variantIdx?: 1 | 2 | 3;
    farewellKind?: FarewellStyle;
  }): Promise<PreviewFallbackClip | null> => {
    const { char, kind, variantIdx, farewellKind } = params;
    const duration = getClipDurationForKind(kind);
    const repeating = isRepeatingLoopClipKind(kind);
    const mudraRequired = isMudraClipKind(kind);
    const videoTitle = buildClipTitle(char, kind, variantIdx, farewellKind);
    const scenePrompt = buildClipPrompt(char, kind, variantIdx, farewellKind);

    let reservedVideoId = '';
    try {
      const idToken = await user.getIdToken();

      // 1. Check the scene against temple guidelines
      setStatusMessage(`Checking temple guidelines for ${formatClipKindLabel(kind, variantIdx)}...`);
      const auditRes = await fetch('/api/guardrails/audit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          title: videoTitle,
          category: 'livermore_temple_history',
          visualPreset: FIXED_LOOP_VISUAL_PRESET,
          scenePrompt,
          characters: [char],
          mandatoryStyleDirective: studio.mandatoryStyleDirective,
          restrictedTerms: studio.restrictedTerms,
        }),
      });
      const auditJson = (await auditRes.json()) as GuardrailAuditResult & { error?: string };
      if (!auditRes.ok) {
        throw new Error(auditJson.error || 'Guideline check failed.');
      }
      if (!auditJson.approved) {
        throw new Error(
          `${auditJson.violatedRule || 'Blocked'}: ${auditJson.summary || 'Adjust your note and try again.'}`
        );
      }

      // 2. Create the HeritageVideo record
      setStatusMessage('Preparing your clip...');
      const { videoId } = await createGeneratingVideo({
        user,
        actorName,
        studio,
        title: videoTitle,
        category: 'livermore_temple_history',
        visualPreset: FIXED_LOOP_VISUAL_PRESET,
        scenePrompt,
        characters: [char],
        aspectRatio: FIXED_LOOP_ASPECT_RATIO,
        duration,
        resolution: loopResolution,
        complianceNote:
          auditJson.summary ||
          `Approved ${duration} ${loopResolution} HoloBox ${formatClipKindLabel(kind, variantIdx)}.`,
        clipKind: kind,
        variantIndex: kind === 'speaking' || kind === 'listening' ? variantIdx || 1 : undefined,
        scholarReviewStatus: mudraRequired ? 'pending_scholar_review' : 'not_required',
      });
      reservedVideoId = videoId;
      activeJobRef.current = {
        cancelled: false,
        interactionId: '',
        videoId,
      };

      // 3. Submit HoloBox clip generation job
      setStatusMessage(
        `Generating ${duration} ${formatClipKindLabel(kind, variantIdx)} for ${char.name}...`
      );
      const genRes = await fetch('/api/projects/clips/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          fileKey: videoId,
          title: videoTitle,
          category: 'livermore_temple_history',
          visualPreset: FIXED_LOOP_VISUAL_PRESET,
          scenePrompt,
          selectedPoses: [
            {
              charId: char.charId,
              poseIndex: selectedPoseIndex,
              poseLabel: selectedPose?.label || 'Primary Pose',
              imageUrl: selectedPose?.url || char.imageUrl,
              name: char.name,
              honorificRole: char.honorificRole,
              visualDescription: char.visualDescription,
              attireRules: char.attireRules,
              demeanorRules: char.demeanorRules,
              holoboxHeightCm: resolvedHeightCm,
            },
          ],
          aspectRatio: FIXED_LOOP_ASPECT_RATIO,
          duration,
          resolution: loopResolution,
          loopMode: kind,
          variantIndex: kind === 'speaking' || kind === 'listening' ? variantIdx || 1 : undefined,
          farewellStyle: kind === 'blessing_farewell' ? farewellKind || 'blessing_mudra' : undefined,
          plainWhiteBg: true,
          holoboxHeightCm: resolvedHeightCm,
          holoboxShadowMode,
          includeShadows: holoboxShadowMode !== 'none',
          mandatoryStyleDirective: studio.mandatoryStyleDirective,
          restrictedTerms: studio.restrictedTerms,
        }),
      });
      const genJson = (await genRes.json()) as {
        status?: 'completed' | 'in_progress';
        videoUrl?: string;
        interactionId?: string;
        complianceNote?: string;
        error?: string;
      };
      if (!genRes.ok) {
        throw new Error(genJson.error || 'Failed to start HoloBox clip generation.');
      }

      let finalVideoUrl = genJson.videoUrl || '';
      const complianceNote = genJson.complianceNote || auditJson.summary || 'Approved';

      if (genJson.status !== 'completed') {
        const interactionId = genJson.interactionId || '';
        if (!interactionId) {
          throw new Error('Video generator did not return a job ID.');
        }
        if (activeJobRef.current) {
          activeJobRef.current.interactionId = interactionId;
        }

        const startedAt = Date.now();
        const maxWaitMs = 5 * 60 * 1000;
        let consecutiveErrors = 0;
        let terminalPollError: string | null = null;
        while (Date.now() - startedAt < maxWaitMs) {
          if (activeJobRef.current?.cancelled) return null;
          await new Promise((resolve) => window.setTimeout(resolve, 3000));
          if (activeJobRef.current?.cancelled) return null;

          try {
            const freshToken = await user.getIdToken();
            const pollRes = await fetch('/api/projects/clips/poll', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${freshToken}`,
              },
              body: JSON.stringify({
                interactionId,
                fileKey: videoId,
                isLoop: repeating,
                isOneShotBridge: !repeating,
              }),
            });
            const pollJson = (await pollRes.json().catch(() => ({}))) as {
              status?: 'completed' | 'in_progress' | 'failed';
              interactionStatus?: string;
              phaseText?: string;
              videoUrl?: string;
              error?: string;
            };
            if (!pollRes.ok) {
              throw new Error(pollJson.error || `Failed to check render status (HTTP ${pollRes.status}).`);
            }
            consecutiveErrors = 0;

            if (pollJson.status === 'failed') {
              terminalPollError = pollJson.error || 'Clip generation failed.';
              break;
            }
            if (pollJson.status === 'completed' && pollJson.videoUrl) {
              finalVideoUrl = pollJson.videoUrl;
              break;
            }
            if (pollJson.phaseText && pollJson.phaseText.trim()) {
              setStatusMessage(pollJson.phaseText.trim());
            } else if (pollJson.interactionStatus === 'finalizing') {
              setStatusMessage(`Finalizing ${duration} clip for ${char.name}...`);
            } else if (pollJson.interactionStatus === 'downloading') {
              setStatusMessage(`Downloading completed video for ${char.name}...`);
            }
          } catch (pollErr: unknown) {
            const msg = pollErr instanceof Error ? pollErr.message : 'Status check error.';
            if (
              msg.includes('Clip generation failed') ||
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
              throw new Error(`Lost connection while checking render status: ${msg}`);
            }
          }
        }

        if (terminalPollError) {
          throw new Error(terminalPollError);
        }

        if (!finalVideoUrl) {
          throw new Error('Render timed out. Please try again.');
        }
      }

      if (activeJobRef.current?.cancelled) return null;

      // 4. Cache the MP4 locally in IndexedDB and verify real playable duration before saving
      setStatusMessage('Verifying and saving clip...');
      const cachedBlob = await cacheStreamUrlInVault([videoId], finalVideoUrl);
      const minExpectedSec = duration === '3s' ? 2.0 : 3.5;
      const playability = await verifyPlayableVideoBlob(cachedBlob, minExpectedSec);
      if (!cachedBlob || !playability.valid) {
        await deleteVideoBlobFromVault([videoId]).catch(() => {});
        throw new Error(
          `Clip generation returned an empty or unreadable video (${playability.durationSec.toFixed(1)}s). Please try generating again.`
        );
      }

      // 5. Mark video complete in Firestore
      await completeVideoGeneration({
        videoId,
        videoUrl: finalVideoUrl,
        complianceNote,
      });

      // 6. Auto-upload permanently to Google Drive if active
      let savedUrl = finalVideoUrl;
      if (!isDriveBackupAvailable()) {
        await fetchServerDriveStatus(user).catch(() => null);
      }
      if (isDriveBackupAvailable()) {
        setStatusMessage(`Backing up clip to ${DRIVE_TARGET_ACCOUNT_EMAIL}...`);
        try {
          await ensureServerVideoFromVault({
            fileKey: videoId,
            firebaseUser: user,
            fallbackKeys: [videoId],
          });
          const uploaded = await uploadServerVideoToGoogleDrive({
            firebaseUser: user,
            driveAccessToken: getCachedDriveAccessToken() || undefined,
            fileKey: videoId,
            fileName: sanitizeDriveFileName(videoTitle, videoId),
            folderPath: buildListeningDriveFolderPath(char.name),
            description: `${videoTitle} (${duration} 9:16 pure #FFFFFF HoloBox clip), Hindu Heritage Hall Studio`,
          });
          if (cachedBlob && uploaded.fileId) {
            await saveVideoBlobToVault([videoId, `drive:${uploaded.fileId}`], cachedBlob);
          }
          await updateHeritageVideoUrl(videoId, uploaded.webViewLink);
          savedUrl = uploaded.webViewLink;
        } catch {
          // Non-fatal: clip is already saved locally and in Firestore
        }
      }

      return {
        videoId,
        title: videoTitle,
        videoUrl: savedUrl,
        duration,
        clipKind: kind,
        variantIndex: kind === 'speaking' || kind === 'listening' ? variantIdx || 1 : undefined,
        resolution: loopResolution,
        characterName: char.name,
        scholarReviewStatus: mudraRequired ? 'pending_scholar_review' : 'not_required',
      };
    } catch (err: unknown) {
      if (activeJobRef.current?.cancelled) return null;
      const msg = formatStudioErrorMessage(err, 'Unable to generate HoloBox clip.');
      if (reservedVideoId) {
        await failVideoGeneration({
          user,
          actorName,
          videoId: reservedVideoId,
          errorMessage: msg,
        }).catch(() => {});
        await onRefresh().catch(() => {});
      }
      throw new Error(msg);
    }
  };

  const handleGenerateSingleClip = async () => {
    setErrorMsg('');
    setSuccessMsg('');

    if (!selectedCharacter || !selectedPose) {
      setErrorMsg('Select a character first.');
      return;
    }
    if (contributorMode && !allowedCharIdSet.has(selectedCharacter.charId)) {
      setErrorMsg(
        'You can only generate speaking and listening loops for characters needed by your assigned Introduction Video project.'
      );
      return;
    }
    if (insufficientContributorCredits) {
      setErrorMsg(
        `This ${activeDuration} loop requires ${activeCreditCost} credits, and you have ${memberCredits?.balance ?? 0} credits remaining. Request more credits from a Core Admin.`
      );
      return;
    }
    setIsGenerating(true);
    try {
      const created = await executeSingleClipGeneration({
        char: selectedCharacter,
        kind: activeClipKind,
        variantIdx:
          activeClipKind === 'speaking' || activeClipKind === 'listening'
            ? selectedVariant
            : undefined,
        farewellKind: activeClipKind === 'blessing_farewell' ? farewellStyle : undefined,
      });
      if (created) {
        setCustomNote('');
        setPreviewVideoId(created.videoId);
        setPreviewFallback(created);
        setSuccessMsg(
          requiresScholarReview
            ? 'Clip generated. Review the mudra below before adding to the kiosk.'
            : 'Clip generated and saved to Studio.'
        );
        await onRefresh();
        goToStep('preview');
      }
    } catch (err: unknown) {
      if (!activeJobRef.current?.cancelled) {
        setErrorMsg(formatStudioErrorMessage(err, 'Unable to generate clip.'));
      }
    } finally {
      activeJobRef.current = null;
      setIsGenerating(false);
      setStatusMessage('');
    }
  };

  const handleScholarReview = async (
    videoId: string,
    title: string,
    status: ScholarReviewStatus,
    note?: string
  ) => {
    setErrorMsg('');
    setSuccessMsg('');
    setReviewingVideoId(videoId);
    try {
      await updateVideoScholarReview({
        videoId,
        status,
        reviewerName: actorName,
        note: note?.trim() || '',
      });
      setFlaggingVideoId(null);
      setScholarNoteInput('');
      setSuccessMsg(
        status === 'approved'
          ? `Approved "${title}" for HoloBox kiosk use.`
          : `Flagged "${title}" for revision.`
      );
      await onRefresh();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save scholar review.');
    } finally {
      setReviewingVideoId(null);
    }
  };

  const handleDownloadClip = async (clip: {
    videoId: string;
    videoUrl: string;
    title: string;
  }) => {
    setDownloadingVideoId(clip.videoId);
    setErrorMsg('');
    try {
      const driveId = extractGoogleDriveFileId(clip.videoUrl);
      await triggerPersistentVideoDownload({
        videoUrl: clip.videoUrl,
        cacheKeys: [clip.videoId, driveId ? `drive:${driveId}` : ''].filter(Boolean),
        fileName: `${clip.title.replace(/[^a-zA-Z0-9_-]+/g, '_')}.mp4`,
      });
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to download clip.');
    } finally {
      setDownloadingVideoId(null);
    }
  };

  const handleSaveLoopToDrive = async (clip: {
    videoId: string;
    videoUrl: string;
    title: string;
    duration: string;
    characterName?: string;
  }) => {
    setErrorMsg('');
    setSuccessMsg('');
    const fileKey = extractStreamFileKey(clip.videoUrl);
    if (!fileKey) return;

    if (!isDriveBackupAvailable()) {
      await fetchServerDriveStatus(user).catch(() => null);
    }
    let driveToken: string | null = getCachedDriveAccessToken();
    if (!isDriveBackupAvailable()) {
      if (!isDriveOwner) {
        setErrorMsg(
          `Automatic Google Drive backup to ${DRIVE_TARGET_ACCOUNT_EMAIL} is not active yet. Your clip is safely saved in Studio.`
        );
        return;
      }
      try {
        const res = await connectGoogleDriveAccount(DRIVE_TARGET_ACCOUNT_EMAIL);
        driveToken = res.accessToken;
      } catch (err: unknown) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to activate Google Drive backup.');
        return;
      }
    }

    setSyncingVideoId(clip.videoId);
    try {
      await ensureServerVideoFromVault({
        fileKey,
        firebaseUser: user,
        fallbackKeys: [clip.videoId],
      });
      const uploaded = await uploadServerVideoToGoogleDrive({
        firebaseUser: user,
        driveAccessToken: driveToken || undefined,
        fileKey,
        fileName: sanitizeDriveFileName(clip.title, clip.videoId),
        folderPath: buildListeningDriveFolderPath(clip.characterName),
        description: `${clip.title} (${clip.duration} 9:16 pure #FFFFFF HoloBox clip), Hindu Heritage Hall Studio`,
      });
      const cachedBlob = await getVideoBlobFromVault([clip.videoId, fileKey]);
      if (cachedBlob && uploaded.fileId) {
        await saveVideoBlobToVault([clip.videoId, `drive:${uploaded.fileId}`], cachedBlob);
      }
      await updateHeritageVideoUrl(clip.videoId, uploaded.webViewLink);
      setSuccessMsg(`Saved "${clip.title}" to ${DRIVE_STUDIO_FOLDER_NAME} on Google Drive.`);
      await onRefresh();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to upload clip to Google Drive.');
    } finally {
      setSyncingVideoId(null);
    }
  };

  const handleConnectDriveForLoop = async (): Promise<string | null> => {
    try {
      const res = await connectGoogleDriveAccount(DRIVE_TARGET_ACCOUNT_EMAIL);
      return res.accessToken;
    } catch {
      return null;
    }
  };

  const handleCancelStuckLoopVideo = async (vid: HeritageVideo) => {
    setErrorMsg('');
    setSuccessMsg('');
    setCancellingVideoId(vid.videoId);
    try {
      await failVideoGeneration({
        user,
        actorName,
        videoId: vid.videoId,
        errorMessage: 'Stalled render cancelled by user.',
      });
      await onRefresh();
      setSuccessMsg(`Cancelled stalled render "${vid.title}".`);
    } catch (err: unknown) {
      setErrorMsg(formatStudioErrorMessage(err, 'Unable to cancel stalled render.'));
    } finally {
      setCancellingVideoId(null);
    }
  };

  const handleDeleteLoopVideo = async (vid: HeritageVideo) => {
    setErrorMsg('');
    setSuccessMsg('');
    setDeletingVideoId(vid.videoId);
    try {
      await deleteHeritageVideo(vid.videoId);
      setConfirmDeleteVideoId(null);
      if (previewVideoId === vid.videoId) {
        setPreviewVideoId(null);
        setPreviewFallback(null);
      }
      await onRefresh();
      setSuccessMsg(`Removed "${vid.title}".`);
    } catch (err: unknown) {
      setErrorMsg(formatStudioErrorMessage(err, 'Unable to remove clip.'));
    } finally {
      setDeletingVideoId(null);
    }
  };

  const handleClearFailedClips = async () => {
    if (failedDeletableClips.length === 0) return;
    setErrorMsg('');
    setSuccessMsg('');
    setClearingFailed(true);
    try {
      for (const vid of failedDeletableClips) {
        await deleteHeritageVideo(vid.videoId).catch(() => {});
      }
      await onRefresh();
      setSuccessMsg('Cleared failed clips.');
    } finally {
      setClearingFailed(false);
    }
  };

  if (activeCharacters.length === 0) {
    return (
      <section className="liquid-glass p-12 text-center space-y-5">
        <Users className="w-10 h-10 text-stone-500 mx-auto" />
        <div className="space-y-2">
          <h2 className="text-2xl font-semibold text-stone-100">
            {contributorMode
              ? 'No Characters Selected for Your Assigned Project'
              : 'Add a Character First'}
          </h2>
          <p className="text-sm text-stone-400 max-w-lg mx-auto leading-relaxed">
            {contributorMode
              ? `You can only generate speaking and listening loops for characters needed in "${
                  assignedProjectTitle || 'your assigned Introduction Video project'
                }". Ask an Admin or Core Admin to select the needed characters in Project Settings.`
              : 'Create at least one character portrait before generating speaking or listening clips.'}
          </p>
        </div>
        {!contributorMode && (
          <button
            type="button"
            onClick={() => onNavigateTab('characters')}
            className="px-6 py-3 text-sm font-semibold liquid-btn-primary cursor-pointer"
          >
            Open Character Catalog
          </button>
        )}
      </section>
    );
  }

  const allClipTypeCards: Array<{
    id: ClipCategoryId;
    title: string;
    durationLabel: string;
    desc: string;
    saved: number;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    {
      id: 'speaking',
      title: 'Speaking',
      durationLabel: '5s loop',
      desc: 'Natural talking motion for answering visitor questions.',
      saved: kitCoverage.speaking.length,
      icon: MessageSquare,
    },
    {
      id: 'listening',
      title: 'Listening',
      durationLabel: '5s loop',
      desc: 'Attentive nods and warm gaze while a visitor speaks.',
      saved: kitCoverage.listening.length,
      icon: Ear,
    },
    {
      id: 'idle',
      title: 'Idle',
      durationLabel: '5s loop',
      desc: 'Calm breathing and blinking while waiting for a visitor.',
      saved: kitCoverage.idle.length,
      icon: Wind,
    },
    {
      id: 'transition',
      title: 'Transitions',
      durationLabel: '3s bridge',
      desc: 'Smooth handoffs between idle, listening, and speaking.',
      saved: kitCoverage.transitionsDoneCount,
      icon: ArrowRightLeft,
    },
    {
      id: 'greeting_namaste',
      title: 'Greeting (Namaste)',
      durationLabel: '5s clip',
      desc: 'Warm Anjali Mudra welcome when a session begins.',
      saved: kitCoverage.greeting.length,
      icon: HeartHandshake,
    },
    {
      id: 'blessing_farewell',
      title: 'Blessing / Farewell',
      durationLabel: '5s clip',
      desc: 'Ashirvada blessing or Namaste farewell to close.',
      saved: kitCoverage.blessing.length,
      icon: Hand,
    },
  ];

  const clipTypeCards = contributorMode
    ? allClipTypeCards.filter((card) => card.id === 'speaking' || card.id === 'listening')
    : allClipTypeCards;

  const wizardSteps: Array<{ id: 'character' | 'clip' | 'preview'; num: number; label: string }> = [
    { id: 'character', num: 1, label: 'Character & Pose' },
    { id: 'clip', num: 2, label: 'Clip Type' },
    { id: 'preview', num: 3, label: 'Preview' },
  ];

  return (
    <div className="space-y-6">
      {/* Clean Top Step Bar + Saved Clips Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {wizardSteps.map((s, idx) => {
            const isActive = wizardStep === s.id;
            const isReachable =
              !isGenerating &&
              (s.id === 'character' ||
                (s.id === 'clip' && Boolean(selectedCharacter)) ||
                (s.id === 'preview' && Boolean(activePreviewClip)));
            return (
              <React.Fragment key={s.id}>
                <button
                  type="button"
                  disabled={!isReachable}
                  onClick={() => goToStep(s.id)}
                  className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full transition-colors ${
                    isActive
                      ? 'bg-amber-500/20 text-amber-200 font-semibold border border-amber-400/40'
                      : isReachable
                        ? 'text-stone-300 hover:text-amber-200 cursor-pointer'
                        : 'text-stone-600 cursor-default'
                  }`}
                >
                  <span
                    className={`w-5 h-5 rounded-full text-[11px] font-mono tabular-nums inline-flex items-center justify-center ${
                      isActive
                        ? 'bg-amber-500 text-stone-950 font-bold'
                        : 'bg-white/10 text-stone-300'
                    }`}
                  >
                    {s.num}
                  </span>
                  <span>{s.label}</span>
                </button>
                {idx < wizardSteps.length - 1 && (
                  <span className="text-stone-600" aria-hidden="true">
                    /
                  </span>
                )}
              </React.Fragment>
            );
          })}
        </div>

        <button
          type="button"
          disabled={isGenerating}
          onClick={() => goToStep(wizardStep === 'saved' ? 'character' : 'saved')}
          className="px-3.5 py-2 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <Film className="w-3.5 h-3.5 text-amber-400" />
          <span>
            {wizardStep === 'saved'
              ? 'New Clip'
              : `Saved Clips (${allHoloBoxClips.length})`}
          </span>
        </button>
      </div>

      {/* Stalled Render Recovery Banner */}
      {stalledHoloBoxClips.length > 0 && (
        <section className="p-4 rounded-2xl liquid-banner-warn flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2.5">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
            <span className="text-amber-100">
              {stalledHoloBoxClips.length} stalled{' '}
              {stalledHoloBoxClips.length === 1 ? 'render' : 'renders'} found.
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            {stalledHoloBoxClips.map((stuckVid) => (
              <button
                key={stuckVid.videoId}
                type="button"
                disabled={cancellingVideoId === stuckVid.videoId}
                onClick={() => void handleCancelStuckLoopVideo(stuckVid)}
                className="px-3 py-1.5 liquid-btn-secondary text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {cancellingVideoId === stuckVid.videoId && (
                  <Loader2 className="w-3 h-3 animate-spin" />
                )}
                <span>Cancel &ldquo;{stuckVid.title}&rdquo;</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* PAGE 1: CHOOSE CHARACTER & POSE */}
      {wizardStep === 'character' && (
        <section className="liquid-glass p-6 sm:p-8 space-y-7">
          <div className="space-y-1">
            <h2 className="text-2xl font-semibold text-stone-100">
              Choose Character &amp; Pose
            </h2>
            <p className="text-sm text-stone-400">
              {contributorMode
                ? `Showing only the characters needed for "${
                    assignedProjectTitle || 'your assigned project'
                  }". Select a character and pose for your speaking or listening loop.`
                : 'Pick a character from your catalog and select the pose to animate.'}
            </p>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
            {activeCharacters.map((char) => {
              const isSelected = char.charId === selectedCharId;
              return (
                <button
                  key={char.charId}
                  type="button"
                  onClick={() => {
                    setSelectedCharId(char.charId);
                    setSelectedPoseIndex(0);
                  }}
                  className={`text-left rounded-2xl border transition-all overflow-hidden cursor-pointer ${
                    isSelected
                      ? 'border-amber-500/80 bg-amber-950/35 ring-1 ring-amber-500/40'
                      : 'border-amber-200/12 bg-[#1d090b]/85 hover:border-amber-300/35'
                  }`}
                >
                  <div className="aspect-[4/3] holobox-pure-canvas overflow-hidden">
                    <ResilientImage
                      src={char.imageUrl}
                      alt={char.name}
                      className="w-full h-full object-cover object-top"
                    />
                  </div>
                  <div className="p-3.5 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-stone-100 truncate">{char.name}</p>
                      <p className="text-xs text-stone-400 truncate mt-0.5">{char.honorificRole}</p>
                    </div>
                    {isSelected && (
                      <CheckCircle2 className="w-4 h-4 text-amber-400 shrink-0" />
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {selectedCharacter && selectedCharImages.length > 1 && (
            <div className="pt-5 border-t border-amber-200/12 space-y-3">
              <p className="text-sm font-medium text-stone-200">
                Choose Pose for {selectedCharacter.name}
              </p>
              <div className="flex flex-wrap gap-3">
                {selectedCharImages.map((img, idx) => (
                  <button
                    key={`${selectedCharId}_pose_${idx}`}
                    type="button"
                    onClick={() => setSelectedPoseIndex(idx)}
                    className={`flex items-center gap-3 p-2 pr-4 rounded-xl border transition-all cursor-pointer ${
                      selectedPoseIndex === idx
                        ? 'border-amber-500/80 bg-amber-950/35 ring-1 ring-amber-500/35'
                        : 'border-amber-200/12 bg-[#1d090b]/85 hover:border-amber-300/35'
                    }`}
                  >
                    <div className="w-14 h-14 rounded-lg holobox-pure-canvas overflow-hidden shrink-0">
                      <ResilientImage
                        src={img.url}
                        alt={img.label}
                        className="w-full h-full object-cover object-top"
                      />
                    </div>
                    <span className="text-xs font-medium text-stone-100 whitespace-nowrap">
                      {img.label}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="pt-5 border-t border-amber-200/12 flex flex-wrap items-center justify-between gap-4">
            <div className="text-xs text-stone-400">
              {selectedCharacter ? (
                <span>
                  Selected:{' '}
                  <strong className="text-stone-100">{selectedCharacter.name}</strong>
                  {selectedPose?.label ? ` · ${selectedPose.label}` : ''}
                </span>
              ) : (
                'Select a character to continue.'
              )}
            </div>
            <button
              type="button"
              disabled={!selectedCharacter}
              onClick={() => goToStep('clip')}
              className="px-6 py-3 text-sm font-semibold liquid-btn-primary inline-flex items-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <span>Next: Choose Clip Type</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </section>
      )}

      {/* PAGE 2: CHOOSE CLIP TYPE & GENERATE */}
      {wizardStep === 'clip' && selectedCharacter && (
        <section className="liquid-glass p-6 sm:p-8 space-y-7">
          {/* Selected Character Summary Bar */}
          <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-amber-200/12">
            <div className="flex items-center gap-3.5 min-w-0">
              <div className="w-12 h-12 rounded-xl holobox-pure-canvas overflow-hidden border border-amber-300/25 shrink-0">
                <ResilientImage
                  src={selectedPose?.url || selectedCharacter.imageUrl}
                  alt={selectedCharacter.name}
                  className="w-full h-full object-cover object-top"
                />
              </div>
              <div className="min-w-0">
                <h2 className="text-xl font-semibold text-stone-100 truncate">
                  Choose Clip Type
                </h2>
                <p className="text-xs text-stone-400 truncate">
                  {selectedCharacter.name}
                  {selectedPose?.label ? ` · ${selectedPose.label}` : ''}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={isGenerating}
              onClick={() => goToStep('character')}
              className="px-3.5 py-2 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Change Character</span>
            </button>
          </div>

          {/* Clean Clip Type Grid */}
          <div
            className={`grid grid-cols-1 ${
              clipTypeCards.length <= 2 ? 'sm:grid-cols-2' : 'sm:grid-cols-2 lg:grid-cols-3'
            } gap-4`}
          >
            {clipTypeCards.map((card) => {
              const Icon = card.icon;
              const isSelected = clipCategory === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  disabled={isGenerating}
                  onClick={() => handleSelectCategory(card.id)}
                  className={`p-5 text-left rounded-2xl border transition-all flex items-start gap-3.5 cursor-pointer disabled:opacity-50 ${
                    isSelected
                      ? 'border-amber-500/80 bg-amber-950/35 ring-1 ring-amber-500/40'
                      : 'border-amber-200/12 bg-[#1d090b]/85 hover:border-amber-300/35'
                  }`}
                >
                  <div
                    className={`p-2.5 rounded-xl shrink-0 ${
                      isSelected
                        ? 'bg-amber-600 text-white'
                        : 'bg-amber-500/12 text-amber-400'
                    }`}
                  >
                    <Icon className="w-5 h-5" />
                  </div>
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-semibold text-stone-100">{card.title}</p>
                      <span className="text-[11px] font-mono tabular-nums text-amber-400">
                        {card.durationLabel}
                      </span>
                    </div>
                    <p className="text-xs text-stone-400 leading-snug">{card.desc}</p>
                    {card.saved > 0 && (
                      <p className="text-[11px] text-emerald-400 pt-0.5 tabular-nums">
                        {card.saved} saved
                      </p>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Focused Sub-Pickers ONLY when needed */}
          {clipCategory === 'transition' && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {TRANSITION_OPTIONS.map((t) => {
                const isSel = transitionSubKind === t.kind;
                return (
                  <button
                    key={t.kind}
                    type="button"
                    disabled={isGenerating}
                    onClick={() => setTransitionSubKind(t.kind)}
                    className={`p-3.5 text-left rounded-xl border transition-all cursor-pointer disabled:opacity-50 ${
                      isSel
                        ? 'border-amber-500/80 bg-[#2b1012] ring-1 ring-amber-500/40'
                        : 'border-amber-200/12 bg-[#140607]/85 hover:border-amber-300/35'
                    }`}
                  >
                    <p className="text-xs font-semibold text-stone-100">{t.shortLabel}</p>
                    <p className="text-[11px] text-stone-400 mt-1 leading-snug">{t.detail}</p>
                  </button>
                );
              })}
            </div>
          )}

          {clipCategory === 'blessing_farewell' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                disabled={isGenerating}
                onClick={() => setFarewellStyle('blessing_mudra')}
                className={`p-3.5 text-left rounded-xl border transition-all cursor-pointer disabled:opacity-50 ${
                  farewellStyle === 'blessing_mudra'
                    ? 'border-amber-500/80 bg-[#2b1012] ring-1 ring-amber-500/40'
                    : 'border-amber-200/12 bg-[#140607]/85 hover:border-amber-300/35'
                }`}
              >
                <p className="text-xs font-semibold text-stone-100">Ashirvada Blessing Mudra</p>
                <p className="text-[11px] text-stone-400 mt-0.5">
                  Right hand raised in open-palm blessing, then returns to neutral.
                </p>
              </button>
              <button
                type="button"
                disabled={isGenerating}
                onClick={() => setFarewellStyle('farewell_namaste')}
                className={`p-3.5 text-left rounded-xl border transition-all cursor-pointer disabled:opacity-50 ${
                  farewellStyle === 'farewell_namaste'
                    ? 'border-amber-500/80 bg-[#2b1012] ring-1 ring-amber-500/40'
                    : 'border-amber-200/12 bg-[#140607]/85 hover:border-amber-300/35'
                }`}
              >
                <p className="text-xs font-semibold text-stone-100">Farewell Namaste</p>
                <p className="text-[11px] text-stone-400 mt-0.5">
                  Palms joined in Anjali Mudra with a gracious farewell bow.
                </p>
              </button>
            </div>
          )}

          {/* Optional Advanced Settings Drawer (Collapsed by default for simplicity) */}
          <div className="pt-2">
            <button
              type="button"
              disabled={isGenerating}
              onClick={() => setShowAdvanced((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-stone-400 hover:text-amber-300 cursor-pointer disabled:opacity-50"
            >
              {showAdvanced ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
              <span>More Options (Variant, Resolution, Lighting &amp; Note)</span>
            </button>

            {showAdvanced && (
              <div className="mt-4 p-5 rounded-2xl bg-black/25 border border-amber-200/12 space-y-5">
                {(clipCategory === 'speaking' || clipCategory === 'listening') && (
                  <div className="space-y-2">
                    <p className="text-xs font-medium text-stone-300">
                      {clipCategory === 'speaking' ? 'Speaking' : 'Listening'} Style Variant
                    </p>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                      {(clipCategory === 'speaking'
                        ? SPEAKING_VARIANTS
                        : LISTENING_VARIANTS
                      ).map((v) => {
                        const isSel = selectedVariant === v.index;
                        return (
                          <button
                            key={v.index}
                            type="button"
                            disabled={isGenerating}
                            onClick={() => setSelectedVariant(v.index)}
                            className={`p-3 text-left rounded-xl border transition-all cursor-pointer ${
                              isSel
                                ? 'border-amber-500/80 bg-amber-950/35'
                                : 'border-amber-200/12 bg-[#140607]/85 hover:border-amber-300/35'
                            }`}
                          >
                            <p className="text-xs font-semibold text-stone-100">{v.name}</p>
                            <p className="text-[11px] text-stone-400 mt-0.5">{v.detail}</p>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-stone-300">
                      Resolution
                    </label>
                    <select
                      value={loopResolution}
                      disabled={isGenerating}
                      onChange={(e) => setLoopResolution(e.target.value as VideoResolution)}
                      className="w-full px-3.5 py-2.5 text-xs liquid-input"
                    >
                      <option value="1080p">1080p HD (Default · 1080×1920)</option>
                      <option value="4k">4K Ultra HD (2160×3840)</option>
                      <option value="720p">720p Quick Draft (720×1280)</option>
                    </select>
                  </div>

                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-stone-300">
                      HoloBox Lighting &amp; Shadow
                    </label>
                    <select
                      value={holoboxShadowMode}
                      disabled={isGenerating}
                      onChange={(e) => setHoloboxShadowMode(e.target.value as HoloBoxShadowMode)}
                      className="w-full px-3.5 py-2.5 text-xs liquid-input"
                    >
                      {HOLOBOX_SHADOW_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.shortLabel}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="block text-xs font-medium text-stone-300">
                    Optional Expression Note
                  </label>
                  <input
                    type="text"
                    maxLength={200}
                    disabled={isGenerating}
                    value={customNote}
                    onChange={(e) => setCustomNote(e.target.value)}
                    placeholder="e.g., Warm gentle smile for visiting families"
                    className="w-full px-3.5 py-2.5 text-xs liquid-input"
                  />
                </div>
              </div>
            )}
          </div>

          {errorMsg && (
            <div className="p-4 rounded-xl liquid-banner-err text-xs flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                <span>{errorMsg}</span>
              </div>
              <button
                type="button"
                onClick={() => setErrorMsg('')}
                className="text-red-300 hover:text-red-100 cursor-pointer"
                aria-label="Dismiss error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Generate Action Bar */}
          <div className="pt-5 border-t border-amber-200/12 flex flex-wrap items-center justify-between gap-4">
            <div className="text-xs text-stone-400 font-mono tabular-nums">
              {selectedCharacter.name} ·{' '}
              {formatClipKindLabel(
                activeClipKind,
                activeClipKind === 'speaking' || activeClipKind === 'listening'
                  ? selectedVariant
                  : undefined
              )}{' '}
              · {activeDuration} · {loopResolution.toUpperCase()}
              {contributorMode && memberCredits && !memberCredits.unlimited && (
                <>
                  {' '}·{' '}
                  <span
                    className={
                      insufficientContributorCredits ? 'text-red-300 font-semibold' : 'text-amber-300'
                    }
                  >
                    {activeCreditCost} credits ({memberCredits.balance} left)
                  </span>
                </>
              )}
            </div>

            <div className="flex items-center gap-3 shrink-0">
              {insufficientContributorCredits && onRequestMoreCredits && (
                <button
                  type="button"
                  onClick={onRequestMoreCredits}
                  className="px-4 py-3 text-xs font-semibold liquid-btn-secondary text-amber-300 cursor-pointer"
                >
                  Request More Credits
                </button>
              )}
              {isGenerating && (
                <button
                  type="button"
                  onClick={() => void handleCancelGeneration()}
                  className="px-4 py-3 text-xs font-medium liquid-btn-secondary cursor-pointer"
                >
                  Cancel
                </button>
              )}
              <button
                type="button"
                disabled={isGenerating || insufficientContributorCredits}
                onClick={() => void handleGenerateSingleClip()}
                className="px-7 py-3.5 text-sm font-semibold liquid-btn-primary inline-flex items-center gap-2.5 cursor-pointer disabled:opacity-50"
              >
                {isGenerating ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span className="tabular-nums">
                      {statusMessage || 'Generating...'} ({elapsedSec}s)
                    </span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4" />
                    <span>Generate Video</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* PAGE 3: PREVIEW PAGE */}
      {wizardStep === 'preview' && activePreviewClip && (
        <section className="liquid-glass p-6 sm:p-8 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-amber-200/12">
            <div>
              <h2 className="text-2xl font-semibold text-stone-100">
                {activePreviewClip.title}
              </h2>
              <p className="text-xs font-mono tabular-nums text-stone-400 mt-1">
                {activePreviewClip.characterName} ·{' '}
                {formatClipKindLabel(activePreviewClip.clipKind, activePreviewClip.variantIndex)} ·{' '}
                {activePreviewClip.duration} · {activePreviewClip.resolution.toUpperCase()}
              </p>
            </div>
            <button
              type="button"
              onClick={() => goToStep('clip')}
              className="px-4 py-2 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Generate Another Clip</span>
            </button>
          </div>

          {successMsg && (
            <div className="p-3.5 rounded-xl liquid-banner-ok text-xs flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>{successMsg}</span>
              </div>
              <button
                type="button"
                onClick={() => setSuccessMsg('')}
                className="text-emerald-300 hover:text-emerald-100 cursor-pointer"
                aria-label="Dismiss notice"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {errorMsg && (
            <div className="p-3.5 rounded-xl liquid-banner-err text-xs flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                <span>{errorMsg}</span>
              </div>
              <button
                type="button"
                onClick={() => setErrorMsg('')}
                className="text-red-300 hover:text-red-100 cursor-pointer"
                aria-label="Dismiss error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-12 gap-8 items-start">
            <div className="md:col-span-5 max-w-[300px] w-full mx-auto">
              <div className="aspect-[9/16] rounded-2xl holobox-pure-canvas border border-amber-300/20 overflow-hidden shadow-lg">
                <PersistentVideoPlayer
                  key={activePreviewClip.videoId}
                  videoUrl={activePreviewClip.videoUrl}
                  cacheKeys={[activePreviewClip.videoId]}
                  title={activePreviewClip.title}
                  loop={isRepeatingLoopClipKind(activePreviewClip.clipKind)}
                  autoPlay
                  muted
                  controls
                  lightBackground
                  firebaseUser={user}
                  onConnectDrive={isDriveOwner ? handleConnectDriveForLoop : undefined}
                />
              </div>
            </div>

            <div className="md:col-span-7 space-y-5">
              <div className="space-y-2">
                <p className="text-sm font-semibold text-stone-100">Ready for HoloBox</p>
                <p className="text-xs text-stone-400 leading-relaxed">
                  This clip is saved in your Studio library and ready to assign on the Characters
                  page or download directly.
                </p>
              </div>

              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  disabled={downloadingVideoId === activePreviewClip.videoId}
                  onClick={() => void handleDownloadClip(activePreviewClip)}
                  className="px-4 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {downloadingVideoId === activePreviewClip.videoId ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  <span>Download MP4</span>
                </button>

                {isGoogleDriveUrl(activePreviewClip.videoUrl) ? (
                  <a
                    href={activePreviewClip.videoUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open in Drive</span>
                  </a>
                ) : activePreviewClip.videoUrl.startsWith('/api/videos/stream/') ? (
                  <button
                    type="button"
                    disabled={syncingVideoId === activePreviewClip.videoId}
                    onClick={() => void handleSaveLoopToDrive(activePreviewClip)}
                    className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {syncingVideoId === activePreviewClip.videoId ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <CloudUpload className="w-3.5 h-3.5" />
                    )}
                    <span>Save to Drive</span>
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => goToStep('character')}
                  className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary cursor-pointer"
                >
                  Choose Another Character
                </button>

                <button
                  type="button"
                  onClick={() => goToStep('saved')}
                  className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary cursor-pointer"
                >
                  View All Saved Clips
                </button>
              </div>

              {/* Scholar Mudra Review Controls (only for mudra clips) */}
              {isMudraClipKind(activePreviewClip.clipKind) && (
                <div
                  className={`p-4 rounded-2xl text-xs space-y-3 ${
                    activePreviewClip.scholarReviewStatus === 'approved'
                      ? 'liquid-banner-ok'
                      : activePreviewClip.scholarReviewStatus === 'needs_revision'
                        ? 'liquid-banner-err'
                        : 'liquid-banner-warn'
                  }`}
                >
                  <div className="flex items-center gap-2 font-semibold">
                    {activePreviewClip.scholarReviewStatus === 'approved' ? (
                      <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0" />
                    )}
                    <span>
                      {activePreviewClip.scholarReviewStatus === 'approved'
                        ? 'Scholar Approved'
                        : activePreviewClip.scholarReviewStatus === 'needs_revision'
                          ? 'Flagged for Mudra Revision'
                          : 'Pending Scholar Mudra Review'}
                    </span>
                  </div>

                  {isAdmin && (
                    <div className="flex flex-wrap items-center gap-2">
                      {activePreviewClip.scholarReviewStatus !== 'approved' && (
                        <button
                          type="button"
                          disabled={reviewingVideoId === activePreviewClip.videoId}
                          onClick={() =>
                            void handleScholarReview(
                              activePreviewClip.videoId,
                              activePreviewClip.title,
                              'approved'
                            )
                          }
                          className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-700/80 text-white hover:bg-emerald-600 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>Approve Mudra</span>
                        </button>
                      )}
                      {flaggingVideoId === activePreviewClip.videoId ? (
                        <div className="flex items-center gap-2 w-full">
                          <input
                            type="text"
                            value={scholarNoteInput}
                            onChange={(e) => setScholarNoteInput(e.target.value)}
                            placeholder="Note for revision..."
                            className="flex-1 px-3 py-1.5 text-xs liquid-input"
                          />
                          <button
                            type="button"
                            disabled={reviewingVideoId === activePreviewClip.videoId}
                            onClick={() =>
                              void handleScholarReview(
                                activePreviewClip.videoId,
                                activePreviewClip.title,
                                'needs_revision',
                                scholarNoteInput
                              )
                            }
                            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-800/80 text-white cursor-pointer"
                          >
                            Save
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setFlaggingVideoId(activePreviewClip.videoId)}
                          className="px-3 py-1.5 rounded-lg text-xs font-medium liquid-btn-secondary cursor-pointer"
                        >
                          Flag for Revision
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {/* SAVED CLIPS LIBRARY */}
      {wizardStep === 'saved' && (
        <section className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h2 className="text-2xl font-semibold text-stone-100">
              Saved Clips ({displayedClips.length})
            </h2>

            <div className="flex flex-wrap items-center gap-3">
              {failedDeletableClips.length > 0 && (
                <button
                  type="button"
                  disabled={clearingFailed}
                  onClick={() => void handleClearFailedClips()}
                  className="px-3.5 py-2 text-xs font-medium text-red-200 bg-red-950/60 border border-red-500/35 hover:bg-red-950/90 rounded-full inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {clearingFailed ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                  <span>Clear Failed ({failedDeletableClips.length})</span>
                </button>
              )}

              {selectedCharacter && (
                <div className="inline-flex items-center gap-1 liquid-segmented text-xs">
                  <button
                    type="button"
                    onClick={() => setLibraryScope('all')}
                    className={`px-3.5 py-1.5 rounded-full font-medium cursor-pointer transition-all ${
                      libraryScope === 'all'
                        ? 'liquid-segment-active font-semibold'
                        : 'text-stone-300 hover:text-amber-300'
                    }`}
                  >
                    All ({allHoloBoxClips.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setLibraryScope('selected')}
                    className={`px-3.5 py-1.5 rounded-full font-medium cursor-pointer transition-all ${
                      libraryScope === 'selected'
                        ? 'liquid-segment-active font-semibold'
                        : 'text-stone-300 hover:text-amber-300'
                    }`}
                  >
                    {selectedCharacter.name} ({selectedCharClips.length})
                  </button>
                </div>
              )}
            </div>
          </div>

          {displayedClips.length === 0 ? (
            <div className="liquid-glass p-10 text-center space-y-3">
              <Repeat className="w-7 h-7 text-stone-400 mx-auto" />
              <p className="text-sm font-medium text-stone-100">No clips saved yet</p>
              <button
                type="button"
                onClick={() => goToStep('character')}
                className="px-5 py-2.5 text-xs font-semibold liquid-btn-primary cursor-pointer"
              >
                Create Your First Clip
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
              {displayedClips.map((vid) => {
                const canManage = isAdmin || vid.createdByUid === user.uid;
                const kind = inferHoloBoxClipKind(vid);
                const isLoopCard =
                  kind === 'scene' ? vid.duration === '5s' : isRepeatingLoopClipKind(kind);

                return (
                  <article
                    key={vid.videoId}
                    className="liquid-glass flex flex-col justify-between overflow-hidden"
                  >
                    <div>
                      <div className="aspect-[9/16] holobox-pure-canvas border-b border-amber-200/15 relative flex items-center justify-center overflow-hidden">
                        {vid.status === 'completed' && vid.videoUrl ? (
                          <PersistentVideoPlayer
                            videoUrl={vid.videoUrl}
                            cacheKeys={[vid.videoId]}
                            title={vid.title}
                            loop={isLoopCard}
                            autoPlay={false}
                            muted
                            controls
                            lightBackground
                            firebaseUser={user}
                            onConnectDrive={isDriveOwner ? handleConnectDriveForLoop : undefined}
                          />
                        ) : vid.status === 'generating' ? (
                          <div className="text-center text-stone-700 px-4 space-y-2">
                            <Loader2 className="w-6 h-6 animate-spin mx-auto text-amber-700" />
                            <p className="text-xs">Rendering...</p>
                          </div>
                        ) : (
                          <div className="text-center text-stone-600 px-4 space-y-1.5">
                            <AlertCircle className="w-5 h-5 mx-auto text-red-600" />
                            <p className="text-xs font-medium text-red-700">Did not finish</p>
                          </div>
                        )}
                      </div>

                      <div className="p-4 space-y-1.5">
                        <p className="text-xs font-mono tabular-nums text-amber-400">
                          {formatClipKindLabel(kind, vid.variantIndex)} · {vid.duration} ·{' '}
                          {(vid.resolution || '1080p').toUpperCase()}
                        </p>
                        <h3 className="text-sm font-semibold text-stone-100 truncate">
                          {vid.title}
                        </h3>
                        <p className="text-[11px] text-stone-400">
                          {formatTimestamp(vid.createdAt)}
                        </p>
                      </div>
                    </div>

                    <div className="px-4 py-3 border-t border-amber-200/10 flex items-center justify-between gap-2 text-xs">
                      {vid.status === 'completed' && vid.videoUrl ? (
                        <button
                          type="button"
                          onClick={() => {
                            setPreviewVideoId(vid.videoId);
                            setPreviewFallback(null);
                            goToStep('preview');
                          }}
                          className="inline-flex items-center gap-1.5 text-amber-300 font-medium hover:text-amber-200 cursor-pointer"
                        >
                          <Play className="w-3.5 h-3.5" />
                          <span>Preview</span>
                        </button>
                      ) : (
                        <span />
                      )}

                      {canManage &&
                        (confirmDeleteVideoId === vid.videoId ? (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={deletingVideoId === vid.videoId}
                              onClick={() => void handleDeleteLoopVideo(vid)}
                              className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-red-950/75 border border-red-400/50 text-red-200 cursor-pointer"
                            >
                              {deletingVideoId === vid.videoId ? 'Removing...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteVideoId(null)}
                              className="text-stone-400 hover:text-stone-100 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteVideoId(vid.videoId)}
                            className="inline-flex items-center gap-1 text-red-400 hover:text-red-300 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Remove</span>
                          </button>
                        ))}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
};
