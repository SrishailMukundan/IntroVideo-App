import React, { useEffect, useMemo, useRef, useState } from 'react';
import { User } from 'firebase/auth';
import {
  AlertCircle,
  ArrowRightLeft,
  Check,
  CheckCircle2,
  CloudUpload,
  Download,
  Ear,
  ExternalLink,
  Hand,
  HeartHandshake,
  Loader2,
  MessageSquare,
  Play,
  Repeat,
  ShieldAlert,
  ShieldCheck,
  Shuffle,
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
  deleteHeritageVideo,
  failVideoGeneration,
  formatStudioErrorMessage,
  createGeneratingVideo,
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
  ensureServerVideoFromVault,
  getVideoBlobFromVault,
  saveVideoBlobToVault,
  triggerPersistentVideoDownload,
} from '../services/videoVaultService';
import { PersistentVideoPlayer } from './PersistentVideoPlayer';
import { ResilientImage } from './ResilientImage';

export type ChatbotLoopMode = HoloBoxClipKind;

type ClipCategoryId =
  | 'idle'
  | 'speaking'
  | 'listening'
  | 'transition'
  | 'greeting_namaste'
  | 'blessing_farewell';

type TransitionSubKind =
  | 'transition_idle_to_listening'
  | 'transition_listening_to_speaking'
  | 'transition_speaking_to_listening';

type FarewellStyle = 'blessing_mudra' | 'farewell_namaste';

interface AvatarLoopStudioProps {
  user: User;
  actorName: string;
  isAdmin: boolean;
  studio: StudioWorkspace;
  characters: CanonicalCharacter[];
  videos: HeritageVideo[];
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
    detail: 'Measured warm cadence, gentle forward head inclination, steady natural phrasing.',
  },
  {
    index: 2,
    name: 'Variant 2 · Emphasized Explanation',
    detail: 'Slightly brighter eyebrows, subtle left-right storytelling tilt, gentle emphasis.',
  },
  {
    index: 3,
    name: 'Variant 3 · Reflective Storytelling',
    detail: 'Thoughtful poised pace, serene affirmative nod mid-phrase, warm steady presence.',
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
    detail: 'Calm attentive breathing, open welcoming expression, one soft slow nod.',
  },
  {
    index: 2,
    name: 'Variant 2 · Engaged Interest',
    detail: 'Gentle curious head tilt, appreciative smile, two light receptive nods.',
  },
  {
    index: 3,
    name: 'Variant 3 · Contemplative Attention',
    detail: 'Serene poised stillness, subtle shoulder relaxation, calm encouraging smile.',
  },
];

const TRANSITION_OPTIONS: Array<{
  kind: TransitionSubKind;
  label: string;
  shortLabel: string;
  detail: string;
}> = [
  {
    kind: 'transition_idle_to_listening',
    label: 'Idle → Listening (Visitor Walks Up)',
    shortLabel: 'Idle → Listening',
    detail: 'Gentle alert shift, notices visitor arriving, brightens eyes into warm attentive focus (3s).',
  },
  {
    kind: 'transition_listening_to_speaking',
    label: 'Listening → Speaking (Begin Answer)',
    shortLabel: 'Listening → Speaking',
    detail: 'Calm breath in, slight welcoming lean and subtle lip-parting to begin speaking (3s).',
  },
  {
    kind: 'transition_speaking_to_listening',
    label: 'Speaking → Listening (Finish Answer)',
    shortLabel: 'Speaking → Listening',
    detail: 'Completes final syllable smoothly, closes mouth into a gentle attentive smile (3s).',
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
  onRefresh,
  onNavigateTab,
}) => {
  const activeCharacters = useMemo(
    () => characters.filter((c) => !c.archived),
    [characters]
  );

  const isDriveOwner =
    (user.email || '').trim().toLowerCase() === DRIVE_TARGET_ACCOUNT_EMAIL.toLowerCase();

  const allHoloBoxClips = useMemo(
    () => videos.filter((v) => isAvatarLoopVideo(v)),
    [videos]
  );

  const [selectedCharId, setSelectedCharId] = useState<string>(
    () => activeCharacters[0]?.charId || ''
  );
  const [selectedPoseIndex, setSelectedPoseIndex] = useState<number>(0);

  // Clip Type, Variant, Transition & Farewell State
  const [clipCategory, setClipCategory] = useState<ClipCategoryId>('idle');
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
  const [libraryScope, setLibraryScope] = useState<'selected' | 'all'>('selected');

  // Generation & Action States
  const [isGenerating, setIsGenerating] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number } | null>(
    null
  );
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [libraryNotice, setLibraryNotice] = useState('');
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
  const [syncingVideoId, setSyncingVideoId] = useState<string | null>(null);
  const [cancellingVideoId, setCancellingVideoId] = useState<string | null>(null);
  const [confirmDeleteVideoId, setConfirmDeleteVideoId] = useState<string | null>(null);
  const [deletingVideoId, setDeletingVideoId] = useState<string | null>(null);
  const [clearingFailed, setClearingFailed] = useState(false);

  // Scholar Mudra Review Inline State
  const [reviewingVideoId, setReviewingVideoId] = useState<string | null>(null);
  const [flaggingVideoId, setFlaggingVideoId] = useState<string | null>(null);
  const [scholarNoteInput, setScholarNoteInput] = useState('');

  // Live HoloBox Kiosk Simulator State
  const [simState, setSimState] = useState<HoloBoxClipKind | null>(null);
  const [simActiveVideoId, setSimActiveVideoId] = useState<string | null>(null);
  const [simPlayCount, setSimPlayCount] = useState<number>(0);

  const activeJobRef = useRef<{
    cancelled: boolean;
    interactionId: string;
    videoId: string;
  } | null>(null);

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

  useEffect(() => {
    if (!selectedCharId && activeCharacters.length > 0) {
      setSelectedCharId(activeCharacters[0].charId);
    }
  }, [activeCharacters, selectedCharId]);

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

  // Resolve exact active HoloBoxClipKind from selected category + transition picker
  const activeClipKind: HoloBoxClipKind =
    clipCategory === 'transition' ? transitionSubKind : clipCategory;

  const activeDuration: ShortClipDuration = getClipDurationForKind(activeClipKind);
  const isRepeatingLoop = isRepeatingLoopClipKind(activeClipKind);
  const requiresScholarReview = isMudraClipKind(activeClipKind);

  // Filter saved clips for the currently selected character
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

  // Character Clip Kit Coverage computation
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

    const greetingApproved = greeting.some((v) => v.scholarReviewStatus === 'approved');
    const blessingApproved = blessing.some((v) => v.scholarReviewStatus === 'approved');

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
      greetingApproved,
      blessingApproved,
      speakingVariantsPresent,
      listeningVariantsPresent,
    };
  }, [selectedCharCompletedClips]);

  // Reset simulator when character changes
  useEffect(() => {
    setSimState(null);
    setSimActiveVideoId(null);
    setSimPlayCount(0);
  }, [selectedCharId]);

  const displayedClips = libraryScope === 'selected' && selectedCharacter
    ? selectedCharClips
    : allHoloBoxClips;

  // Missing variants for Speaking or Listening batch creation
  const missingVariantsForActiveCategory = useMemo((): Array<1 | 2 | 3> => {
    if (clipCategory !== 'speaking' && clipCategory !== 'listening') return [];
    const present =
      clipCategory === 'speaking'
        ? kitCoverage.speakingVariantsPresent
        : kitCoverage.listeningVariantsPresent;
    return ([1, 2, 3] as Array<1 | 2 | 3>).filter((idx) => !present.has(idx));
  }, [clipCategory, kitCoverage]);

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
      actionDesc = `Seamless 5-second repeating 9:16 vertical full-body HoloBox IDLE loop of ${char.name} (${char.honorificRole}) when no visitor is at the display. Calm gentle breathing, peaceful natural blinks, relaxed neutral posture with closed mouth, NOT nodding or waiting for speech. Returns smoothly to the exact neutral starting pose.`;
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
          ? 'Variant 2 (Engaged Interest): gentle attentive head tilt, appreciative warm smile, two light receptive nods.'
          : variantIdx === 3
            ? 'Variant 3 (Contemplative Attention): composed quiet stillness, subtle breath and soft encouraging smile.'
            : 'Variant 1 (Warm Steady Gaze): attentive open eyes looking directly at the visitor, calm breathing, one gentle slow nod.';
      actionDesc = `Seamless 5-second repeating 9:16 vertical full-body HoloBox LISTENING loop (${vDesc}) of ${char.name} (${char.honorificRole}). Mouth stays gently closed, eyes stay clearly OPEN and attentive for 95%+ of the clip, returning seamlessly to the exact starting frame.`;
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
      setErrorMsg(
        formatStudioErrorMessage(err, 'Unable to cancel generation.')
      );
    } finally {
      activeJobRef.current = null;
      setIsGenerating(false);
      setBatchProgress(null);
      setStatusMessage('');
    }
  };

  const executeSingleClipGeneration = async (params: {
    char: CanonicalCharacter;
    kind: HoloBoxClipKind;
    variantIdx?: 1 | 2 | 3;
    farewellKind?: FarewellStyle;
  }): Promise<string> => {
    const { char, kind, variantIdx, farewellKind } = params;
    const duration = getClipDurationForKind(kind);
    const repeating = isRepeatingLoopClipKind(kind);
    const mudraRequired = isMudraClipKind(kind);
    const videoTitle = buildClipTitle(char, kind, variantIdx, farewellKind);
    const scenePrompt = buildClipPrompt(char, kind, variantIdx, farewellKind);

    let reservedVideoId = '';
    try {
      const idToken = await user.getIdToken();

      // 1. Check the scene against temple guidelines first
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
        `Rendering ${duration} ${loopResolution} ${formatClipKindLabel(kind, variantIdx)} for ${char.name}...`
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
        const maxWaitMs = 9 * 60 * 1000;
        let consecutiveErrors = 0;
        while (Date.now() - startedAt < maxWaitMs) {
          if (activeJobRef.current?.cancelled) return '';
          await new Promise((resolve) => window.setTimeout(resolve, 4500));
          if (activeJobRef.current?.cancelled) return '';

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
              videoUrl?: string;
              error?: string;
            };
            if (!pollRes.ok) {
              throw new Error(pollJson.error || `Failed to check render status (HTTP ${pollRes.status}).`);
            }
            consecutiveErrors = 0;

            if (pollJson.status === 'failed') {
              throw new Error(pollJson.error || 'Clip generation failed.');
            }
            if (pollJson.status === 'completed' && pollJson.videoUrl) {
              finalVideoUrl = pollJson.videoUrl;
              break;
            }
            if (pollJson.interactionStatus === 'finalizing') {
              setStatusMessage(
                `Finalizing & calibrating ${duration} ${loopResolution} HoloBox clip for ${char.name}...`
              );
            } else if (pollJson.interactionStatus === 'downloading') {
              setStatusMessage(
                `Downloading completed ${loopResolution} video for ${char.name}...`
              );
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

        if (!finalVideoUrl) {
          throw new Error('Render timed out. Please try again.');
        }
      }

      if (activeJobRef.current?.cancelled) return '';

      // 4. Cache the seamless MP4 permanently in IndexedDB
      setStatusMessage('Saving clip to persistent browser vault...');
      const cachedBlob = await cacheStreamUrlInVault([videoId], finalVideoUrl);

      // 5. Mark video complete in Firestore
      await completeVideoGeneration({
        videoId,
        videoUrl: finalVideoUrl,
        complianceNote,
      });

      // 6. Auto-upload permanently to Google Drive if active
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
        } catch {
          // Non-fatal: clip is already saved locally and in Firestore
        }
      }

      return videoTitle;
    } catch (err: unknown) {
      if (activeJobRef.current?.cancelled) return '';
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
    setIsGenerating(true);
    setBatchProgress(null);
    try {
      const title = await executeSingleClipGeneration({
        char: selectedCharacter,
        kind: activeClipKind,
        variantIdx:
          activeClipKind === 'speaking' || activeClipKind === 'listening'
            ? selectedVariant
            : undefined,
        farewellKind: activeClipKind === 'blessing_farewell' ? farewellStyle : undefined,
      });
      if (title) {
        setCustomNote('');
        setSuccessMsg(
          requiresScholarReview
            ? `Created "${title}". It needs a scholar review of the mudra before it goes on the kiosk.`
            : `Created "${title}" and saved it in the Studio.`
        );
        await onRefresh();
      }
    } catch (err: unknown) {
      if (!activeJobRef.current?.cancelled) {
        setErrorMsg(formatStudioErrorMessage(err, 'Unable to generate clip.'));
      }
    } finally {
      activeJobRef.current = null;
      setIsGenerating(false);
      setBatchProgress(null);
      setStatusMessage('');
    }
  };

  const handleGenerateMissingVariants = async () => {
    setErrorMsg('');
    setSuccessMsg('');

    if (!selectedCharacter || !selectedPose) return;
    if (clipCategory !== 'speaking' && clipCategory !== 'listening') return;
    const toGenerate = missingVariantsForActiveCategory;
    if (toGenerate.length === 0) return;

    setIsGenerating(true);
    const createdTitles: string[] = [];
    try {
      for (let i = 0; i < toGenerate.length; i++) {
        if (activeJobRef.current?.cancelled) break;
        const vIdx = toGenerate[i];
        setBatchProgress({ current: i + 1, total: toGenerate.length });
        const title = await executeSingleClipGeneration({
          char: selectedCharacter,
          kind: clipCategory,
          variantIdx: vIdx,
        });
        if (title) {
          createdTitles.push(title);
          await onRefresh();
        }
      }
      if (createdTitles.length > 0) {
        setCustomNote('');
        setSuccessMsg(
          `Created ${createdTitles.length} distinct ${clipCategory} variants for ${selectedCharacter.name}. Ready for random-order HoloBox playback.`
        );
      }
    } catch (err: unknown) {
      if (!activeJobRef.current?.cancelled) {
        setErrorMsg(err instanceof Error ? err.message : 'Batch variant generation stopped early.');
      }
    } finally {
      activeJobRef.current = null;
      setIsGenerating(false);
      setBatchProgress(null);
      setStatusMessage('');
    }
  };

  const handleScholarReview = async (
    vid: HeritageVideo,
    status: ScholarReviewStatus,
    note?: string
  ) => {
    setErrorMsg('');
    setSuccessMsg('');
    setReviewingVideoId(vid.videoId);
    try {
      await updateVideoScholarReview({
        videoId: vid.videoId,
        status,
        reviewerName: actorName,
        note: note?.trim() || '',
      });
      setFlaggingVideoId(null);
      setScholarNoteInput('');
      setSuccessMsg(
        status === 'approved'
          ? `Scholar approved "${vid.title}" for HoloBox kiosk deployment.`
          : `Flagged "${vid.title}" for mudra revision.`
      );
      await onRefresh();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save scholar review.');
    } finally {
      setReviewingVideoId(null);
    }
  };

  const handleSaveLoopToDrive = async (vid: HeritageVideo) => {
    setErrorMsg('');
    setSuccessMsg('');
    const fileKey = extractStreamFileKey(vid.videoUrl);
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

    setSyncingVideoId(vid.videoId);
    try {
      await ensureServerVideoFromVault({
        fileKey,
        firebaseUser: user,
        fallbackKeys: [vid.videoId],
      });
      const uploaded = await uploadServerVideoToGoogleDrive({
        firebaseUser: user,
        driveAccessToken: driveToken || undefined,
        fileKey,
        fileName: sanitizeDriveFileName(vid.title, vid.videoId),
        folderPath: buildListeningDriveFolderPath(vid.characterNames?.[0]),
        description: `${vid.title} (${vid.duration} 9:16 pure #FFFFFF HoloBox clip), Hindu Heritage Hall Studio`,
      });
      const cachedBlob = await getVideoBlobFromVault([vid.videoId, fileKey]);
      if (cachedBlob && uploaded.fileId) {
        await saveVideoBlobToVault([vid.videoId, `drive:${uploaded.fileId}`], cachedBlob);
      }
      await updateHeritageVideoUrl(vid.videoId, uploaded.webViewLink);
      setSuccessMsg(`Saved "${vid.title}" to ${DRIVE_STUDIO_FOLDER_NAME} on Google Drive.`);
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
    setLibraryNotice('');
    setCardErrors((prev) => {
      if (!prev[vid.videoId]) return prev;
      const next = { ...prev };
      delete next[vid.videoId];
      return next;
    });
    setCancellingVideoId(vid.videoId);
    try {
      const cancelled = await failVideoGeneration({
        user,
        actorName,
        videoId: vid.videoId,
        errorMessage: 'Stalled render cancelled by user.',
      });
      await onRefresh();
      const notice = cancelled
        ? `Cancelled stalled render "${vid.title}" .`
        : `"${vid.title}" had already finished or been cancelled. Your clip list is up to date.`;
      setSuccessMsg(notice);
      setLibraryNotice(notice);
    } catch (err: unknown) {
      const msg = formatStudioErrorMessage(
        err,
        'Unable to cancel stalled render.'
      );
      setErrorMsg(msg);
      setCardErrors((prev) => ({ ...prev, [vid.videoId]: msg }));
    } finally {
      setCancellingVideoId(null);
    }
  };

  const handleDeleteLoopVideo = async (vid: HeritageVideo) => {
    setErrorMsg('');
    setSuccessMsg('');
    setLibraryNotice('');
    setCardErrors((prev) => {
      if (!prev[vid.videoId]) return prev;
      const next = { ...prev };
      delete next[vid.videoId];
      return next;
    });
    setDeletingVideoId(vid.videoId);
    try {
      await deleteHeritageVideo(vid.videoId);
      setConfirmDeleteVideoId(null);
      await onRefresh();
      setLibraryNotice(`Removed "${vid.title}" from HoloBox Clips.`);
    } catch (err: unknown) {
      const msg = formatStudioErrorMessage(err, 'Unable to remove clip.');
      setErrorMsg(msg);
      setCardErrors((prev) => ({ ...prev, [vid.videoId]: msg }));
    } finally {
      setDeletingVideoId(null);
    }
  };

  const failedDeletableClips = useMemo(
    () =>
      displayedClips.filter(
        (v) => v.status === 'failed' && (isAdmin || v.createdByUid === user.uid)
      ),
    [displayedClips, isAdmin, user.uid]
  );

  const handleClearFailedClips = async () => {
    if (failedDeletableClips.length === 0) return;
    setErrorMsg('');
    setSuccessMsg('');
    setLibraryNotice('');
    setClearingFailed(true);
    let removedCount = 0;
    let firstError = '';
    try {
      for (const vid of failedDeletableClips) {
        try {
          await deleteHeritageVideo(vid.videoId);
          removedCount += 1;
        } catch (err: unknown) {
          if (!firstError) {
            firstError = err instanceof Error ? err.message : 'Unable to delete a failed clip.';
          }
        }
      }
      await onRefresh();
      if (removedCount > 0) {
        setLibraryNotice(
          `Cleared ${removedCount} failed ${removedCount === 1 ? 'clip' : 'clips'} from HoloBox Clips.`
        );
      }
      if (firstError) {
        setErrorMsg(firstError);
      }
    } finally {
      setClearingFailed(false);
    }
  };

  // --- Live HoloBox State & Random-Shuffle Previewer Helpers ---
  const pickRandomClipForState = (
    kind: HoloBoxClipKind,
    excludeId?: string | null
  ): HeritageVideo | null => {
    const pool = selectedCharCompletedClips.filter((v) => inferHoloBoxClipKind(v) === kind);
    if (pool.length === 0) return null;
    if (pool.length === 1) return pool[0];
    const others = pool.filter((v) => v.videoId !== excludeId);
    const candidates = others.length > 0 ? others : pool;
    return candidates[Math.floor(Math.random() * candidates.length)];
  };

  const triggerSimulatorState = (kind: HoloBoxClipKind) => {
    const chosen = pickRandomClipForState(kind, simActiveVideoId);
    if (!chosen) return;
    setSimState(kind);
    setSimActiveVideoId(chosen.videoId);
    setSimPlayCount((prev) => prev + 1);
  };

  const handleSimulatorClipEnded = () => {
    if (!simState) return;
    // Seamless state machine handoffs & random variant shuffling
    if (simState === 'transition_idle_to_listening') {
      const next = pickRandomClipForState('listening') || pickRandomClipForState('idle');
      if (next) {
        setSimState(inferHoloBoxClipKind(next) as HoloBoxClipKind);
        setSimActiveVideoId(next.videoId);
        setSimPlayCount((p) => p + 1);
      }
      return;
    }
    if (simState === 'transition_listening_to_speaking') {
      const next = pickRandomClipForState('speaking');
      if (next) {
        setSimState('speaking');
        setSimActiveVideoId(next.videoId);
        setSimPlayCount((p) => p + 1);
      }
      return;
    }
    if (simState === 'transition_speaking_to_listening') {
      const next = pickRandomClipForState('listening');
      if (next) {
        setSimState('listening');
        setSimActiveVideoId(next.videoId);
        setSimPlayCount((p) => p + 1);
      }
      return;
    }
    if (simState === 'greeting_namaste') {
      const next = pickRandomClipForState('listening') || pickRandomClipForState('idle');
      if (next) {
        setSimState(inferHoloBoxClipKind(next) as HoloBoxClipKind);
        setSimActiveVideoId(next.videoId);
        setSimPlayCount((p) => p + 1);
      }
      return;
    }
    if (simState === 'blessing_farewell') {
      const next = pickRandomClipForState('idle') || pickRandomClipForState('listening');
      if (next) {
        setSimState(inferHoloBoxClipKind(next) as HoloBoxClipKind);
        setSimActiveVideoId(next.videoId);
        setSimPlayCount((p) => p + 1);
      }
      return;
    }
    // Speaking / Listening random-order variant shuffle on every loop boundary
    if (simState === 'speaking' || simState === 'listening') {
      const next = pickRandomClipForState(simState, simActiveVideoId);
      if (next) {
        setSimActiveVideoId(next.videoId);
        setSimPlayCount((p) => p + 1);
      }
    }
  };

  const simActiveVideo = useMemo(
    () => selectedCharCompletedClips.find((v) => v.videoId === simActiveVideoId) || null,
    [selectedCharCompletedClips, simActiveVideoId]
  );

  /** Picks a clip type and moves on to the first one this character is still missing. */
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

  const simHasMultiVariants =
    (simState === 'speaking' && kitCoverage.speaking.length > 1) ||
    (simState === 'listening' && kitCoverage.listening.length > 1);

  if (activeCharacters.length === 0) {
    return (
      <section className="liquid-glass p-12 text-center space-y-5">
        <Users className="w-10 h-10 text-stone-500 mx-auto" />
        <div className="space-y-2">
          <h2 className="text-2xl font-semibold text-stone-100">
            Add a Character First
          </h2>
          <p className="text-sm text-stone-400 max-w-md mx-auto">
            Create at least one character portrait before generating HoloBox avatar clips.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigateTab('characters')}
          className="px-6 py-3 text-sm font-semibold liquid-btn-primary cursor-pointer"
        >
          Open Character Catalog
        </button>
      </section>
    );
  }

  return (
    <div className="space-y-10">
      {/* Main Creator Card */}
      <section className="liquid-glass p-6 sm:p-8 lg:p-10 space-y-8">
        {/* Step 1: Character, Pose & HoloBox Kit Coverage */}
        <div className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-xl font-semibold text-stone-100">
              1. Choose Character
            </h2>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
            {activeCharacters.map((char) => {
              const isSelected = char.charId === selectedCharId;
              return (
                <button
                  key={char.charId}
                  type="button"
                  disabled={isGenerating}
                  onClick={() => {
                    setSelectedCharId(char.charId);
                    setSelectedPoseIndex(0);
                  }}
                  className={`text-left rounded-2xl border transition-all overflow-hidden cursor-pointer disabled:opacity-50 ${
                    isSelected
                      ? 'border-amber-500/75 bg-amber-950/35 ring-1 ring-amber-500/40'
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
                  <div className="p-3.5">
                    <p className="text-sm font-semibold text-stone-100 truncate">
                      {char.name}
                    </p>
                    <p className="text-xs text-stone-400 truncate mt-0.5">
                      {char.honorificRole}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Pose selector if character has multiple poses (e.g., Standing + Seated at Same Scale) */}
          {selectedCharImages.length > 1 && (
            <div className="pt-2 space-y-2.5">
              <p className="text-xs font-medium text-stone-300">Select Pose</p>
              <div className="flex flex-wrap gap-3">
                {selectedCharImages.map((img, idx) => (
                  <button
                    key={`${selectedCharId}_pose_${idx}`}
                    type="button"
                    disabled={isGenerating}
                    onClick={() => setSelectedPoseIndex(idx)}
                    className={`flex items-center gap-3 p-2 pr-4 rounded-xl border transition-all cursor-pointer ${
                      selectedPoseIndex === idx
                        ? 'border-amber-500/75 bg-amber-950/35'
                        : 'border-amber-200/12 bg-[#1d090b]/85 hover:border-amber-300/35'
                    }`}
                  >
                    <div className="w-12 h-12 rounded-lg holobox-pure-canvas overflow-hidden shrink-0">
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

        </div>

        {/* Step 2: Clip Type & Variant Selector */}
        <div className="space-y-5 pt-6 border-t border-amber-200/12">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-xl font-semibold text-stone-100">
              2. Choose Clip Type
            </h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {[
              {
                id: 'idle' as ClipCategoryId,
                title: 'Idle',
                meta: '5s',
                saved: kitCoverage.idle.length,
                total: 1,
                desc: 'Calm breathing & blinking when nobody is at the HoloBox.',
                icon: Wind,
              },
              {
                id: 'speaking' as ClipCategoryId,
                title: 'Speaking',
                meta: '5s',
                saved: kitCoverage.speaking.length,
                total: 3,
                desc: 'Generate 2–3 distinct talking loops so long answers never feel repetitive.',
                icon: MessageSquare,
              },
              {
                id: 'listening' as ClipCategoryId,
                title: 'Listening',
                meta: '5s',
                saved: kitCoverage.listening.length,
                total: 3,
                desc: 'Attentive nods & subtle reactions distinct from quiet Idle.',
                icon: Ear,
              },
              {
                id: 'transition' as ClipCategoryId,
                title: 'Transitions',
                meta: '3s',
                saved: kitCoverage.transitionsDoneCount,
                total: 3,
                desc: 'Look up when a visitor walks up, or smoothly enter/exit speech.',
                icon: ArrowRightLeft,
              },
              {
                id: 'greeting_namaste' as ClipCategoryId,
                title: 'Greeting (Namaste)',
                meta: '5s',
                saved: kitCoverage.greeting.length,
                total: 1,
                approved: kitCoverage.greetingApproved,
                desc: 'Warm Anjali Mudra welcome to start school group & visitor sessions.',
                icon: HeartHandshake,
              },
              {
                id: 'blessing_farewell' as ClipCategoryId,
                title: 'Blessing / Farewell',
                meta: '5s',
                saved: kitCoverage.blessing.length,
                total: 1,
                approved: kitCoverage.blessingApproved,
                desc: 'Serene Ashirvada Mudra blessing or Namaste farewell to close.',
                icon: Hand,
              },
            ].map((card) => {
              const Icon = card.icon;
              const isSelected = clipCategory === card.id;
              const needsReview = card.approved === false && card.saved > 0;
              const isDone = card.saved >= card.total && !needsReview;
              return (
                <button
                  key={card.id}
                  type="button"
                  disabled={isGenerating}
                  onClick={() => handleSelectCategory(card.id)}
                  className={`p-5 text-left rounded-2xl border transition-all flex items-start gap-3.5 cursor-pointer disabled:opacity-50 ${
                    isSelected
                      ? 'border-amber-500/75 bg-amber-950/35 ring-1 ring-amber-500/40'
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
                    <p className="text-sm font-semibold text-stone-100">{card.title}</p>
                    <p className="text-[11px] tabular-nums text-amber-400">
                      {card.meta} ·{' '}
                      <span className={isDone ? 'text-emerald-400' : undefined}>
                        {needsReview
                          ? 'Needs review'
                          : `${Math.min(card.saved, card.total)} of ${card.total} saved`}
                      </span>
                    </p>
                    <p className="text-xs text-stone-400 leading-snug">{card.desc}</p>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Sub-Options: Speaking / Listening 3-Variant Picker */}
          {(clipCategory === 'speaking' || clipCategory === 'listening') && (
            <div className="p-5 liquid-glass-warm space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold text-stone-100">
                    Select {clipCategory === 'speaking' ? 'Speaking' : 'Listening'} Variant (1–3)
                  </p>
                  <p className="text-[11px] text-stone-400">
                    Each variant has distinct natural head &amp; expression cadence so random playback
                    feels live.
                  </p>
                </div>
                {missingVariantsForActiveCategory.length > 1 && (
                  <button
                    type="button"
                    disabled={isGenerating}
                    onClick={() => void handleGenerateMissingVariants()}
                    className="px-3.5 py-2 rounded-xl text-xs font-semibold text-amber-200 bg-amber-500/15 border border-amber-400/40 hover:bg-amber-500/25 disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Shuffle className="w-3.5 h-3.5" />
                    <span>
                      Generate All {missingVariantsForActiveCategory.length} Missing Variants
                    </span>
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {(clipCategory === 'speaking' ? SPEAKING_VARIANTS : LISTENING_VARIANTS).map((v) => {
                  const isPresent =
                    clipCategory === 'speaking'
                      ? kitCoverage.speakingVariantsPresent.has(v.index)
                      : kitCoverage.listeningVariantsPresent.has(v.index);
                  const isSel = selectedVariant === v.index;
                  return (
                    <button
                      key={v.index}
                      type="button"
                      disabled={isGenerating}
                      onClick={() => setSelectedVariant(v.index)}
                      className={`p-3.5 text-left rounded-xl border transition-all cursor-pointer disabled:opacity-50 ${
                        isSel
                          ? 'border-amber-500/75 bg-[#2b1012] ring-1 ring-amber-500/40'
                          : 'border-amber-200/12 bg-[#140607]/85 hover:border-amber-300/35'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-stone-100">{v.name}</span>
                        {isPresent && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-400">
                            <Check className="w-3 h-3" /> Saved
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-stone-400 mt-1 leading-snug">{v.detail}</p>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Sub-Options: 3s State Transition Picker */}
          {clipCategory === 'transition' && (
            <div className="p-5 liquid-glass-warm space-y-3">
              <div>
                <p className="text-xs font-semibold text-stone-100">
                  Select 3-Second State Transition Bridge
                </p>
                <p className="text-[11px] text-stone-400">
                  Eliminates hard cuts when a visitor approaches or when the avatar starts/finishes
                  speaking.
                </p>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {TRANSITION_OPTIONS.map((t) => {
                  const isPresent =
                    (t.kind === 'transition_idle_to_listening' &&
                      kitCoverage.tIdleListen.length > 0) ||
                    (t.kind === 'transition_listening_to_speaking' &&
                      kitCoverage.tListenSpeak.length > 0) ||
                    (t.kind === 'transition_speaking_to_listening' &&
                      kitCoverage.tSpeakListen.length > 0);
                  const isSel = transitionSubKind === t.kind;
                  return (
                    <button
                      key={t.kind}
                      type="button"
                      disabled={isGenerating}
                      onClick={() => setTransitionSubKind(t.kind)}
                      className={`p-3.5 text-left rounded-xl border transition-all cursor-pointer disabled:opacity-50 ${
                        isSel
                          ? 'border-amber-500/75 bg-[#2b1012] ring-1 ring-amber-500/40'
                          : 'border-amber-200/12 bg-[#140607]/85 hover:border-amber-300/35'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-stone-100">{t.shortLabel}</span>
                        {isPresent && (
                          <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-400">
                            <Check className="w-3 h-3" /> Saved
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-stone-400 mt-1 leading-snug">{t.detail}</p>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Sub-Options: Blessing vs Farewell Style */}
          {clipCategory === 'blessing_farewell' && (
            <div className="p-5 liquid-glass-warm space-y-3">
              <p className="text-xs font-semibold text-stone-100">Select Closing Gesture</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={() => setFarewellStyle('blessing_mudra')}
                  className={`p-3.5 text-left rounded-xl border transition-all cursor-pointer disabled:opacity-50 ${
                    farewellStyle === 'blessing_mudra'
                      ? 'border-amber-500/75 bg-[#2b1012] ring-1 ring-amber-500/40'
                      : 'border-amber-200/12 bg-[#140607]/85 hover:border-amber-300/35'
                  }`}
                >
                  <p className="text-xs font-semibold text-stone-100">
                    Ashirvada Blessing Mudra
                  </p>
                  <p className="text-[11px] text-stone-400 mt-0.5">
                    Right hand raised gracefully in open-palm blessing, then returns to neutral.
                  </p>
                </button>
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={() => setFarewellStyle('farewell_namaste')}
                  className={`p-3.5 text-left rounded-xl border transition-all cursor-pointer disabled:opacity-50 ${
                    farewellStyle === 'farewell_namaste'
                      ? 'border-amber-500/75 bg-[#2b1012] ring-1 ring-amber-500/40'
                      : 'border-amber-200/12 bg-[#140607]/85 hover:border-amber-300/35'
                  }`}
                >
                  <p className="text-xs font-semibold text-stone-100">Farewell Namaste</p>
                  <p className="text-[11px] text-stone-400 mt-0.5">
                    Palms joined in Anjali Mudra with a gracious farewell bow of the head.
                  </p>
                </button>
              </div>
            </div>
          )}

          {/* Scholar Mudra Review Notice */}
          {requiresScholarReview && (
            <div className="p-4 liquid-banner-warn flex items-start gap-3">
              <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div className="text-xs space-y-0.5">
                <p className="font-semibold text-amber-100">Scholar Mudra Review Required Before Kiosk Use</p>
                <p className="text-amber-200/90">
                  Greeting and Blessing/Farewell clips are automatically marked{' '}
                  <strong>Pending Scholar Review</strong> so temple scholars can verify hand
                  posture and mudra authenticity below before deploying to the HoloBox.
                </p>
              </div>
            </div>
          )}

          {/* 3D HoloBox Lighting & Grounded Shadow Selector */}
          <div className="space-y-2.5 pt-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="block text-xs font-medium text-stone-300">
                3D HoloBox Grounded Shadow &amp; Cabinet LED Lighting
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {HOLOBOX_SHADOW_OPTIONS.map((opt) => {
                const isSelected = holoboxShadowMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    disabled={isGenerating}
                    onClick={() => setHoloboxShadowMode(opt.value)}
                    className={`p-3.5 text-left rounded-xl border transition-colors cursor-pointer disabled:opacity-50 ${
                      isSelected
                        ? 'border-amber-500/75 bg-amber-950/35 ring-1 ring-amber-500/40'
                        : 'border-amber-200/12 bg-[#1d090b]/85 hover:border-amber-300/35'
                    }`}
                  >
                    <p className="text-xs font-semibold text-stone-100">{opt.shortLabel}</p>
                    <p className="text-[11px] text-stone-400 mt-0.5 leading-snug">{opt.subtitle}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Resolution Selector */}
          <div className="space-y-2.5 pt-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="block text-xs font-medium text-stone-300">
                Output Resolution (86&quot; 4K HoloBox Display · {activeDuration} clip)
              </span>
              <span className="text-[11px] text-stone-400">
                1080p HD is default
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {(
                [
                  {
                    value: '1080p' as VideoResolution,
                    label: '1080p HD (Default)',
                    sub: `1080×1920`,
                  },
                  {
                    value: '4k' as VideoResolution,
                    label: 'Native 4K Ultra HD',
                    sub: `2160×3840`,
                  },
                  {
                    value: '720p' as VideoResolution,
                    label: '720p Quick Draft',
                    sub: `720×1280`,
                  },
                ]
              ).map((opt) => {
                const isSelected = loopResolution === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    disabled={isGenerating}
                    onClick={() => setLoopResolution(opt.value)}
                    className={`p-3.5 text-left rounded-xl border transition-colors cursor-pointer disabled:opacity-50 ${
                      isSelected
                        ? 'border-amber-500/75 bg-amber-950/35 ring-1 ring-amber-500/40'
                        : 'border-amber-200/12 bg-[#1d090b]/85 hover:border-amber-300/35'
                    }`}
                  >
                    <p className="text-xs font-semibold text-stone-100">{opt.label}</p>
                    <p className="text-[11px] font-mono tabular-nums text-stone-400 mt-0.5">
                      {opt.sub}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-stone-300 mb-2">
              Optional Expression or Timing Note
            </label>
            <input
              type="text"
              maxLength={200}
              disabled={isGenerating}
              value={customNote}
              onChange={(e) => setCustomNote(e.target.value)}
              placeholder="Optional, for example: Extra warm gentle smile for visiting school students"
              className="w-full px-4 py-3 text-sm liquid-input"
            />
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

          {successMsg && (
            <div className="p-4 rounded-xl liquid-banner-ok text-xs flex items-center justify-between gap-3">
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

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-2">
            <div className="text-xs text-stone-400 font-mono tabular-nums">
              {selectedCharacter?.name} ·{' '}
              {formatClipKindLabel(
                activeClipKind,
                activeClipKind === 'speaking' || activeClipKind === 'listening'
                  ? selectedVariant
                  : undefined
              )}{' '}
              · {activeDuration} · 9:16 · {loopResolution.toUpperCase()} · {resolvedHeightCm} cm
            </div>

            <div className="flex items-center gap-3 shrink-0">
              {isGenerating && (
                <button
                  type="button"
                  onClick={() => void handleCancelGeneration()}
                  className="px-4 py-3 text-xs font-medium liquid-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Cancel
                </button>
              )}

              <button
                type="button"
                disabled={isGenerating || !selectedCharacter}
                onClick={() => void handleGenerateSingleClip()}
                className="px-7 py-3.5 text-sm font-semibold liquid-btn-primary inline-flex items-center gap-2.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {isGenerating ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span className="tabular-nums">
                      {batchProgress
                        ? `(${batchProgress.current}/${batchProgress.total}) `
                        : ''}
                      {statusMessage || 'Rendering...'} ({elapsedSec}s)
                    </span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4" />
                    <span>
                      Generate {activeDuration}{' '}
                      {formatClipKindLabel(
                        activeClipKind,
                        activeClipKind === 'speaking' || activeClipKind === 'listening'
                          ? selectedVariant
                          : undefined
                      )}
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Stalled HoloBox Clip Recovery Banner (always visible if any clip is stuck rendering) */}
      {stalledHoloBoxClips.length > 0 && (
        <section className="p-4 rounded-2xl liquid-banner-warn space-y-2.5 text-xs">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
            <div className="space-y-1">
              <p className="font-semibold text-amber-100">
                Stalled Render Detected ({stalledHoloBoxClips.length}{' '}
                {stalledHoloBoxClips.length === 1 ? 'clip' : 'clips'})
              </p>
              <p className="text-amber-200/90 leading-relaxed">
                A previous HoloBox render did not finish. Cancel it below to clear the stuck entry.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 pl-6">
            {stalledHoloBoxClips.map((stuckVid) => {
              const isCancelling = cancellingVideoId === stuckVid.videoId;
              return (
                <button
                  key={stuckVid.videoId}
                  type="button"
                  disabled={isCancelling}
                  onClick={() => void handleCancelStuckLoopVideo(stuckVid)}
                  className="px-3.5 py-2 liquid-btn-primary text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {isCancelling ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : null}
                  <span>
                    {isCancelling
                      ? 'Cancelling...'
                      : `Cancel "${stuckVid.title}"`}
                  </span>
                </button>
              );
            })}
          </div>
          {errorMsg && (
            <div className="pl-6 pt-1 text-red-300 font-medium flex items-start gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span className="break-words">{errorMsg}</span>
            </div>
          )}
        </section>
      )}

      {/* Live HoloBox Kiosk State & Random-Shuffle Previewer */}
      {selectedCharacter && selectedCharCompletedClips.length > 0 && (
        <section className="liquid-glass p-6 sm:p-8 space-y-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-xl font-semibold text-stone-100 tracking-tight">
                Live HoloBox Kiosk Simulator: {selectedCharacter.name}
              </h2>
              <p className="text-xs text-stone-400 mt-0.5">
                Test zero-jump switching between Idle, 3s Transitions, Greeting, Farewell, and
                random-order Speaking/Listening variant shuffles.
              </p>
            </div>
            {simActiveVideo && (
              <span className="text-xs font-mono tabular-nums text-amber-300">
                Now Playing: {simActiveVideo.title}
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-6 items-start">
            <div className="md:col-span-4 max-w-[260px] w-full mx-auto">
              <div className="aspect-[9/16] rounded-2xl holobox-pure-canvas border border-amber-300/20 shadow-sm relative overflow-hidden flex items-center justify-center">
                {simActiveVideo ? (
                  <PersistentVideoPlayer
                    key={`${simActiveVideo.videoId}_${simPlayCount}`}
                    videoUrl={simActiveVideo.videoUrl}
                    cacheKeys={[simActiveVideo.videoId]}
                    title={simActiveVideo.title}
                    loop={
                      Boolean(simState && isRepeatingLoopClipKind(simState)) && !simHasMultiVariants
                    }
                    autoPlay
                    muted
                    controls={false}
                    lightBackground
                    firebaseUser={user}
                    onConnectDrive={isDriveOwner ? handleConnectDriveForLoop : undefined}
                    onEnded={handleSimulatorClipEnded}
                  />
                ) : (
                  <div className="p-6 text-center space-y-2">
                    <Play className="w-7 h-7 text-stone-400 mx-auto" />
                    <p className="text-xs text-stone-500">
                      Click any kiosk state button on the right to preview smooth transitions and
                      variant shuffling.
                    </p>
                  </div>
                )}
              </div>
            </div>

            <div className="md:col-span-8 space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                {[
                  {
                    kind: 'idle' as HoloBoxClipKind,
                    label: 'Idle (Standby)',
                    count: kitCoverage.idle.length,
                  },
                  {
                    kind: 'transition_idle_to_listening' as HoloBoxClipKind,
                    label: 'Visitor Walks Up (3s)',
                    count: kitCoverage.tIdleListen.length,
                  },
                  {
                    kind: 'greeting_namaste' as HoloBoxClipKind,
                    label: 'Greeting (Namaste)',
                    count: kitCoverage.greeting.length,
                  },
                  {
                    kind: 'listening' as HoloBoxClipKind,
                    label:
                      kitCoverage.listening.length > 1
                        ? `Listening (${kitCoverage.listening.length} Shuffle)`
                        : 'Listening',
                    count: kitCoverage.listening.length,
                  },
                  {
                    kind: 'transition_listening_to_speaking' as HoloBoxClipKind,
                    label: 'Start Answer (3s)',
                    count: kitCoverage.tListenSpeak.length,
                  },
                  {
                    kind: 'speaking' as HoloBoxClipKind,
                    label:
                      kitCoverage.speaking.length > 1
                        ? `Speaking (${kitCoverage.speaking.length} Shuffle)`
                        : 'Speaking',
                    count: kitCoverage.speaking.length,
                  },
                  {
                    kind: 'transition_speaking_to_listening' as HoloBoxClipKind,
                    label: 'Finish Answer (3s)',
                    count: kitCoverage.tSpeakListen.length,
                  },
                  {
                    kind: 'blessing_farewell' as HoloBoxClipKind,
                    label: 'Blessing / Farewell',
                    count: kitCoverage.blessing.length,
                  },
                ].map((btn) => {
                  const isActive = simState === btn.kind;
                  const available = btn.count > 0;
                  return (
                    <button
                      key={btn.kind}
                      type="button"
                      disabled={!available}
                      onClick={() => triggerSimulatorState(btn.kind)}
                      className={`p-3 text-left rounded-xl border transition-colors text-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                        isActive
                          ? 'border-amber-500/75 bg-amber-950/40 text-amber-200 font-semibold'
                          : 'border-amber-200/12 bg-[#1d090b]/85 hover:border-amber-300/35 text-stone-200'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate">{btn.label}</span>
                        <span className="text-[10px] font-mono tabular-nums text-stone-400">
                          {available ? `${btn.count}` : '0'}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>

              <p className="text-[11px] text-stone-400 leading-relaxed">
                When 2–3 Speaking or Listening variants exist, the simulator automatically shuffles
                to a different variant at the end of every 5-second loop. Clicking a 3-second
                transition automatically hands off into the next conversation state.
              </p>
            </div>
          </div>
        </section>
      )}

      {/* Saved HoloBox Clips Grid */}
      <section className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-2xl font-semibold text-stone-100 tracking-tight">
              Saved HoloBox Clips ({displayedClips.length})
            </h2>
          </div>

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
                <span>
                  {clearingFailed
                    ? 'Clearing...'
                    : `Clear Failed (${failedDeletableClips.length})`}
                </span>
              </button>
            )}

            {selectedCharacter && (
              <div className="inline-flex items-center gap-1 liquid-segmented text-xs">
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
                <button
                  type="button"
                  onClick={() => setLibraryScope('all')}
                  className={`px-3.5 py-1.5 rounded-full font-medium cursor-pointer transition-all ${
                    libraryScope === 'all'
                      ? 'liquid-segment-active font-semibold'
                      : 'text-stone-300 hover:text-amber-300'
                  }`}
                >
                  All Characters ({allHoloBoxClips.length})
                </button>
              </div>
            )}
          </div>
        </div>

        {libraryNotice && (
          <div className="p-3.5 rounded-xl liquid-banner-ok text-xs flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>{libraryNotice}</span>
            </div>
            <button
              type="button"
              onClick={() => setLibraryNotice('')}
              className="text-emerald-300 hover:text-emerald-100 cursor-pointer"
              aria-label="Dismiss notice"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {displayedClips.length === 0 ? (
          <div className="liquid-glass p-10 text-center space-y-2">
            <Repeat className="w-7 h-7 text-stone-400 mx-auto" />
            <p className="text-sm font-medium text-stone-100">No HoloBox avatar clips yet</p>
            <p className="text-xs text-stone-400">
              Generate an Idle loop, Speaking/Listening variants, 3s transitions, or Greeting &amp;
              Blessing clips above.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {displayedClips.map((vid) => {
              const isDrive = isGoogleDriveUrl(vid.videoUrl);
              const isLocal = vid.videoUrl.startsWith('/api/videos/stream/');
              const canManage = isAdmin || vid.createdByUid === user.uid;
              const kind = inferHoloBoxClipKind(vid);
              const isLoopCard = kind === 'scene' ? vid.duration === '5s' : isRepeatingLoopClipKind(kind);
              const isMudra = kind !== 'scene' && isMudraClipKind(kind);
              const reviewStatus: ScholarReviewStatus =
                vid.scholarReviewStatus || (isMudra ? 'pending_scholar_review' : 'not_required');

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
                          autoPlay={isLoopCard}
                          muted
                          controls
                          lightBackground
                          firebaseUser={user}
                          onConnectDrive={isDriveOwner ? handleConnectDriveForLoop : undefined}
                        />
                      ) : vid.status === 'generating' ? (
                        <div className="text-center text-stone-700 px-4 space-y-2.5">
                          <Loader2 className="w-6 h-6 animate-spin mx-auto text-amber-700" />
                          <p className="text-xs">Rendering {vid.duration} clip...</p>
                          {canManage && (
                            <button
                              type="button"
                              disabled={cancellingVideoId === vid.videoId}
                              onClick={() => {
                                if (isGenerating && activeJobRef.current?.videoId === vid.videoId) {
                                  void handleCancelGeneration();
                                } else {
                                  void handleCancelStuckLoopVideo(vid);
                                }
                              }}
                              className="px-3 py-1.5 rounded-xl liquid-btn-secondary text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                            >
                              {cancellingVideoId === vid.videoId ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : null}
                              <span>
                                {cancellingVideoId === vid.videoId
                                  ? 'Cancelling...'
                                  : 'Cancel'}
                              </span>
                            </button>
                          )}
                          {cardErrors[vid.videoId] && (
                            <p className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg p-2 text-left break-words">
                              {cardErrors[vid.videoId]}
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="text-center text-stone-600 px-4 space-y-1.5">
                          <AlertCircle className="w-5 h-5 mx-auto text-red-600" />
                          <p className="text-xs font-medium text-red-700">Did not finish</p>
                          {vid.errorMessage && (
                            <p className="text-[11px] text-stone-600 line-clamp-3">
                              {vid.errorMessage}
                            </p>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="p-5 space-y-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums text-stone-400">
                        <span className="text-amber-400 font-semibold">
                          {formatClipKindLabel(kind, vid.variantIndex)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{vid.duration}</span>
                        <span aria-hidden="true">·</span>
                        <span>{(vid.resolution || '720p').toUpperCase()}</span>
                        <span aria-hidden="true">·</span>
                        <span>{isDrive ? 'Drive' : 'HoloBox White'}</span>
                        {vid.status === 'failed' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-red-400 font-semibold">Did not finish</span>
                          </>
                        )}
                        {vid.status === 'generating' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-amber-300 font-semibold">Rendering</span>
                          </>
                        )}
                      </div>
                      <h3 className="text-base font-semibold text-stone-100">
                        {vid.title}
                      </h3>
                      <p className="text-xs text-stone-400">{formatTimestamp(vid.createdAt)}</p>
                      {cardErrors[vid.videoId] && vid.status !== 'generating' && (
                        <p className="text-[11px] liquid-banner-err rounded-lg p-2 break-words">
                          {cardErrors[vid.videoId]}
                        </p>
                      )}

                      {/* Scholar Mudra Review Panel for Greeting & Blessing/Farewell clips */}
                      {isMudra && vid.status === 'completed' && (
                        <div
                          className={`mt-2 p-3 rounded-xl text-xs space-y-2 ${
                            reviewStatus === 'approved'
                              ? 'liquid-banner-ok'
                              : reviewStatus === 'needs_revision'
                                ? 'liquid-banner-err'
                                : 'liquid-banner-warn'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 font-semibold">
                              {reviewStatus === 'approved' ? (
                                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
                              )}
                              <span>
                                {reviewStatus === 'approved'
                                  ? 'Scholar Approved'
                                  : reviewStatus === 'needs_revision'
                                    ? 'Mudra Needs Revision'
                                    : 'Pending Scholar Review'}
                              </span>
                            </span>
                            {vid.scholarReviewedBy && (
                              <span className="text-[10px] opacity-80 truncate">
                                by {vid.scholarReviewedBy}
                              </span>
                            )}
                          </div>

                          {vid.scholarReviewNote && (
                            <p className="text-[11px] leading-snug opacity-90">
                              Note: {vid.scholarReviewNote}
                            </p>
                          )}

                          {flaggingVideoId === vid.videoId ? (
                            <div className="space-y-2 pt-1">
                              <input
                                type="text"
                                maxLength={240}
                                value={scholarNoteInput}
                                onChange={(e) => setScholarNoteInput(e.target.value)}
                                placeholder="e.g., Raise right palm slightly higher for Ashirvada"
                                className="w-full px-2.5 py-1.5 text-[11px] liquid-input"
                              />
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={reviewingVideoId === vid.videoId}
                                  onClick={() =>
                                    void handleScholarReview(vid, 'needs_revision', scholarNoteInput)
                                  }
                                  className="px-2.5 py-1 rounded-lg bg-red-950/70 border border-red-400/55 text-red-200 text-[11px] font-medium hover:bg-red-900/75 cursor-pointer disabled:opacity-50"
                                >
                                  Save Revision Note
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setFlaggingVideoId(null);
                                    setScholarNoteInput('');
                                  }}
                                  className="px-2 py-1 text-[11px] text-stone-300 hover:underline cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex items-center gap-2 pt-0.5">
                              {reviewStatus !== 'approved' && (
                                <button
                                  type="button"
                                  disabled={reviewingVideoId === vid.videoId}
                                  onClick={() => void handleScholarReview(vid, 'approved')}
                                  className="px-2.5 py-1 rounded-lg bg-emerald-950/70 border border-emerald-400/55 text-emerald-200 text-[11px] font-medium hover:bg-emerald-900/75 cursor-pointer disabled:opacity-50"
                                >
                                  {reviewingVideoId === vid.videoId ? 'Saving...' : 'Approve Mudra'}
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={reviewingVideoId === vid.videoId}
                                onClick={() => {
                                  setFlaggingVideoId(vid.videoId);
                                  setScholarNoteInput(vid.scholarReviewNote || '');
                                }}
                                className="px-2.5 py-1 rounded-lg liquid-btn-secondary text-[11px] font-medium cursor-pointer disabled:opacity-50"
                              >
                                {reviewStatus === 'needs_revision' ? 'Edit Note' : 'Flag Revision'}
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="px-5 py-3.5 border-t border-amber-200/10 bg-black/25 flex flex-wrap items-center justify-between gap-2.5 text-xs">
                    {vid.status === 'completed' &&
                    isLocal &&
                    canManage &&
                    (isDriveBackupAvailable() || isDriveOwner) ? (
                      <button
                        type="button"
                        disabled={syncingVideoId === vid.videoId}
                        onClick={() => void handleSaveLoopToDrive(vid)}
                        className="inline-flex items-center gap-1.5 text-emerald-400 font-medium hover:underline cursor-pointer disabled:opacity-50"
                      >
                        {syncingVideoId === vid.videoId ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <CloudUpload className="w-3.5 h-3.5" />
                        )}
                        <span>{syncingVideoId === vid.videoId ? 'Saving...' : 'Save to Drive'}</span>
                      </button>
                    ) : (
                      <span className="text-stone-400 truncate">{vid.createdByName}</span>
                    )}

                    <div className="flex items-center gap-3 shrink-0">
                      {vid.status === 'generating' && canManage && (
                        <button
                          type="button"
                          disabled={cancellingVideoId === vid.videoId}
                          onClick={() => {
                            if (isGenerating && activeJobRef.current?.videoId === vid.videoId) {
                              void handleCancelGeneration();
                            } else {
                              void handleCancelStuckLoopVideo(vid);
                            }
                          }}
                          className="inline-flex items-center gap-1 text-amber-400 font-semibold hover:underline whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                        >
                          {cancellingVideoId === vid.videoId ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : null}
                          <span>
                            {cancellingVideoId === vid.videoId
                              ? 'Cancelling...'
                              : 'Cancel'}
                          </span>
                        </button>
                      )}

                      {vid.status === 'completed' && vid.videoUrl && (
                        <>
                          {isDrive ? (
                            <a
                              href={vid.videoUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-amber-400 font-medium hover:underline whitespace-nowrap shrink-0"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                              <span>Drive</span>
                            </a>
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                void triggerPersistentVideoDownload({
                                  videoUrl: vid.videoUrl,
                                  cacheKeys: [vid.videoId, extractStreamFileKey(vid.videoUrl)],
                                  fileName: `${vid.videoId}_${kind}.mp4`,
                                })
                              }
                              className="inline-flex items-center gap-1 text-amber-400 font-medium hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Download className="w-3.5 h-3.5" />
                              <span>Download</span>
                            </button>
                          )}
                        </>
                      )}

                      {vid.status !== 'generating' && canManage && (
                        confirmDeleteVideoId === vid.videoId ? (
                          <span className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                            <button
                              type="button"
                              disabled={deletingVideoId === vid.videoId}
                              onClick={() => void handleDeleteLoopVideo(vid)}
                              className="text-red-400 font-semibold hover:underline cursor-pointer disabled:opacity-50"
                            >
                              {deletingVideoId === vid.videoId ? 'Deleting...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              disabled={deletingVideoId === vid.videoId}
                              onClick={() => setConfirmDeleteVideoId(null)}
                              className="text-stone-400 hover:underline cursor-pointer"
                            >
                              Cancel
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteVideoId(vid.videoId)}
                            className="inline-flex items-center gap-1 text-stone-400 hover:text-red-400 font-medium whitespace-nowrap shrink-0 cursor-pointer"
                            title="Delete clip from HoloBox library"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Delete</span>
                          </button>
                        )
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
