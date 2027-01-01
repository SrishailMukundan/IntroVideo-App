import { Timestamp } from 'firebase/firestore';

export const STUDIO_ID = 'hhh-main';
export const STUDIO_OWNER_EMAIL = 'hinduheritagehall@gmail.com';
export const BOOTSTRAP_ADMIN_EMAIL = STUDIO_OWNER_EMAIL;
export const BOOTSTRAP_ADMIN_EMAILS = [
  'hinduheritagehall@gmail.com',
  'srishail6.mukundan@gmail.com',
] as const;
export const MAX_STUDIO_MEMBERS = 500;

export type StudioRole = 'core_admin' | 'admin' | 'contributor';
export type EffectiveStudioRole = 'owner' | StudioRole;

export const STUDIO_ROLE_OPTIONS: ReadonlyArray<{
  value: StudioRole;
  label: string;
  description: string;
}> = [
  {
    value: 'core_admin',
    label: 'Core Admin',
    description: 'Controls everything across team, guidelines, characters, and videos.',
  },
  {
    value: 'admin',
    label: 'Admin',
    description: 'Can manage characters, assign member credits, edit videos, and view all videos.',
  },
  {
    value: 'contributor',
    label: 'Contributor',
    description: 'Assigned to an Introduction Video project with a 150-credit limit (can request more if needed).',
  },
];


export const CUSTOM_OPTION_VALUE = 'Other / Custom...' as const;

export const VARNA_OPTIONS = [
  'Brahmin',
  'Kshatriya',
  'Vaishya',
  'Shudra',
  'Secular',
  CUSTOM_OPTION_VALUE,
] as const;
export type VarnaOption = (typeof VARNA_OPTIONS)[number];

export const SAMPRADAYA_OPTIONS = [
  'Shaivite (Tripundra Vibhuti ONLY)',
  'Sri Vaishnavite (Thiruman Sreechurnam ONLY)',
  'None',
  CUSTOM_OPTION_VALUE,
] as const;
export type SampradayaOption = (typeof SAMPRADAYA_OPTIONS)[number];

export const YAJNOPAVITA_OPTIONS = [
  'Auto (Based on Varna & Marital/Ashrama Status)',
  '3-Strand Cotton (Brahmachari / Unmarried Brahmin)',
  '6-Strand Cotton (Grihastha / Married Brahmin)',
  'Hemp / Linen Thread (Kshatriya)',
  'Wool Thread (Vaishya)',
  'None (Sannyasi / Shudra / Secular)',
  CUSTOM_OPTION_VALUE,
] as const;
export type YajnopavitaOption = (typeof YAJNOPAVITA_OPTIONS)[number];

export const ADHO_VASTRAM_OPTIONS = [
  'Plain White Veshti (Unpleated straight wrap, ankle-length, no border)',
  'Panchakacham White with Thin Gold Zari Border (5-yard dhoti passed between legs, tucked in front and rear pleats)',
  'Panchakacham White with Red/Maroon Temple Border (Traditional orthodox married householder drape)',
  'Saffron / Ochre Kashayam Lower Wrap (Unstitched deep-orange cloth wrapped around waist)',
  'Stitched Full-Length Monastic / Heritage Robe (Choga / Gerua Robe with Waist Sash)',
  'Ramanuja White Ascetic Lower Wrap (Pure white unstitched monastic wrap)',
  'Kshatriya Dyed Silk Dhoti (Rich crimson/gold silk pleated wrap secured with ornate gold Kati-bandha waist belt)',
  'Vaishya Silk/Cotton Dhoti (Clean saffron/cream knee-to-ankle wrap with waist sash)',
  'Shudra Utility Lower Wrap (Coarse unbleached cotton knee-length dhoti tucked securely for work)',
  'Madisar 9-Yard Saree (Female orthodox drape passed between legs with pleats at back)',
  CUSTOM_OPTION_VALUE,
] as const;
export type AdhoVastramOption = (typeof ADHO_VASTRAM_OPTIONS)[number];

export const UTTARIYA_OPTIONS = [
  'Bare Chest (Only Yajnopavita sacred thread visible across left shoulder)',
  'White Angavastram Folded Over Left Shoulder (Narrow folded cloth resting neatly over left shoulder)',
  'White Angavastram Draped Across Chest (Loose white cloth wrapped across torso and over left shoulder)',
  'Saffron / Ochre Kashayam Full Body Cloak (Large deep-orange robe covering torso, chest, and both/left shoulder)',
  'Stitched Long-Sleeve Gerua / Ochre Monastic Coat / Robe with Waist Sash (Vivekananda Style)',
  'Ramanuja White Yati Cloak (Large pure-white monastic cloth wrapped fully over torso and left shoulder)',
  'Kshatriya Kavacha & Silk Sash (Ornate metal/leather chest armor plate with silk shoulder scarf)',
  'Kshatriya Bare Chest with Heavy Gold Necklaces (Royal bare torso showcasing jewelry and Yajnopavita)',
  'Simple Cotton Shoulder Towel / Shawl (Utilitarian cloth draped loosely over one shoulder)',
  CUSTOM_OPTION_VALUE,
] as const;
export type UttariyaOption = (typeof UTTARIYA_OPTIONS)[number];

export const HAIR_STYLE_OPTIONS = [
  'Clean-Shaven Head with Back Shikha (Kudumi tuft tied in knot at crown/occiput, clean-shaven face)',
  'Shikha with Full Sage Beard & Moustache (Long white/dark beard, knotted hair tuft)',
  'Completely Shaven Head & Face (Mundana, strict Sannyasi / monk look, zero hair)',
  'Wrapped Traditional Turban / Pagri (Ochre / Saffron / White, e.g., Vivekananda Chicago Look)',
  'Short Natural Hair, Clean-Shaven Face',
  'Short Natural Hair with Neat Moustache / Beard',
  'Matted Jata Locks & Long Beard (Ascetic twisted locks piled high or flowing down)',
  'Royal Crown (Kirita) with Styled Moustache & Beard (Kshatriya warrior/king grooming)',
  'Tied Top-Knot (Jata-Makuta) with Clean-Shaven Face',
  CUSTOM_OPTION_VALUE,
] as const;
export type HairStyleOption = (typeof HAIR_STYLE_OPTIONS)[number];

export const ABHARANA_OPTIONS = [
  'Single-Strand Rudraksha Mala + Rudraksha Wristlets (Zero gold)',
  'Double-Strand Tulsi Mala (Tight neck choker + longer chest strand, zero gold)',
  'Heavy Royal Gold Set (Kirita crown, Makara Kundala earrings, Keyura armlets, Kankana bracelets, multi-layered Hara necklaces)',
  'Moderate Merchant Gold (Gold ear studs, thin gold chain, signet ring)',
  'None (Completely unadorned body)',
  CUSTOM_OPTION_VALUE,
] as const;
export type AbharanaOption = (typeof ABHARANA_OPTIONS)[number];

export type CharacterGender = 'men' | 'women';

export const POSTURE_OPTIONS = [
  'Padmasana (Cross-legged lotus seat, upright spine)',
  'Siddhasana / Sukhasana (Seated teaching posture)',
  'Samabhanga (Calm, symmetrical upright standing posture)',
  'Arms Folded Across Chest (Composed Standing, e.g., Vivekananda Chicago Pose)',
  'Veerasana / Tribhanga (Heroic warrior stance, weight shifted dynamically)',
  'Upadesha Mudra (Right hand raised in teaching gesture, left hand holding reference item)',
  CUSTOM_OPTION_VALUE,
] as const;
export type PostureOption = (typeof POSTURE_OPTIONS)[number];

export const WOMEN_SREECHURNAM_REFERENCE_IMAGE =
  '/assets/aistudio/thiruman_sreechurnam_6f99f33c.png';

export const WOMEN_SAMPRADAYA_OPTIONS = [
  'Shaivite (Vibhuti Horizontal Ash Lines + Kumkum Bindi ONLY)',
  'Sri Vaishnavite (Sreechurnam, Forehead ONLY, No Body Markings)',
  'Traditional Kumkum / Tilak Bindi Only',
  'None',
  CUSTOM_OPTION_VALUE,
] as const;
export type WomenSampradayaOption = (typeof WOMEN_SAMPRADAYA_OPTIONS)[number];

export const WOMEN_ASHRAMA_OPTIONS = [
  'Sumangali / Married Householder (Traditional Mangalsutra & Kumkum)',
  'Brahmacharini / Unmarried Youth or Scholar',
  'Royal Queen / Kshatriya Matriarch',
  'Sannyasini / Ascetic Saint (Renunciate Devotee)',
  'Senior Matriarch / Orthodox Elder (Minimalist Attire)',
  'Secular / Historical Figure',
  CUSTOM_OPTION_VALUE,
] as const;
export type WomenAshramaOption = (typeof WOMEN_ASHRAMA_OPTIONS)[number];

export const WOMEN_SAREE_DRAPE_OPTIONS = [
  'Madisar 9-Yard Saree, Iyer Style (Pleated drape passed between legs, pallu over right shoulder)',
  'Madisar 9-Yard Saree, Iyengar Style (Pleated drape passed between legs, pallu over left shoulder)',
  'Kanjeevaram Silk Temple Saree (6-yard rich silk saree with woven zari temple border and front pleats)',
  'Handloom Cotton Temple Saree (Simple dignified cotton saree with modest traditional border)',
  'Saffron / Ochre Kashayam Ascetic Saree (Unstitched deep-orange Sannyasini drape)',
  'Pure White Ascetic / Scholar Saree (Simple unadorned pure white handloom drape)',
  'Royal Dyed Silk Saree with Zari Brocade & Gold Oddiyanam (Kshatriya Queen ceremonial drape)',
  'Pattu Pavadai & Davani (Traditional silk long skirt and half-saree for youth/young devotee)',
  'Practical Utility Cotton Saree (Coarse muted cotton tucked securely for temple seva or work)',
  CUSTOM_OPTION_VALUE,
] as const;
export type WomenSareeDrapeOption = (typeof WOMEN_SAREE_DRAPE_OPTIONS)[number];

export const WOMEN_BLOUSE_PALLU_OPTIONS = [
  'Traditional Fitted Short-Sleeve Blouse + Pleated Pallu Over Left Shoulder',
  'Traditional Elbow-Length Silk Blouse + Broad Pallu Draped Across Chest',
  'Madisar Pallu Wrapped Modestly Over Traditional Fitted Blouse',
  'Saffron / Ochre Full-Coverage Ascetic Pallu Wrapped Over Torso & Shoulders',
  'Pure White Ascetic Full-Coverage Pallu Wrapped Over Torso & Shoulders',
  'Royal Embroidered Silk Blouse + Ornate Silk Uttariya / Shawl Over Shoulders',
  'Silk Pavadai Blouse + Davani Half-Saree Draped Diagonally Across Chest & Left Shoulder',
  'Simple Modest Cotton Blouse + Utility Pallu Tucked Securely at Waist',
  CUSTOM_OPTION_VALUE,
] as const;
export type WomenBlousePalluOption = (typeof WOMEN_BLOUSE_PALLU_OPTIONS)[number];

export const WOMEN_HAIR_STYLE_OPTIONS = [
  'Long Braided Plait (Jada) with White Jasmine Flowers (Malli Poo)',
  'Andal Kondai (Traditional Tilted Side Bun Adorned with Garland / Flowers)',
  'Traditional Low Bun (Konda) with Fresh Jasmine Gajra',
  'Royal Crown (Kirita / Maang Tikka) with Ornate Jeweled Braid',
  'Simple Tied Low Bun (Unadorned Scholar / Ascetic Look, Zero Flowers)',
  'Flowing Unbound Natural Hair (Renunciate / Mystic Devotee Style)',
  'Head Covered Modestly with Saree Pallu / Veil',
  CUSTOM_OPTION_VALUE,
] as const;
export type WomenHairStyleOption = (typeof WOMEN_HAIR_STYLE_OPTIONS)[number];

export const WOMEN_ABHARANA_OPTIONS = [
  'Traditional Temple Gold (Jhumka, Kasu/Manga Mala, Mangalsutra, Oddiyanam, Gold & Glass Bangles)',
  'Minimal Sattvic Ornaments (Small Gold Ear Studs, Thin Chain, Glass Bangles, Tulsi/Rudraksha Strand)',
  'Heavy Royal Queen Jewelry (Kirita / Maang Tikka, Layered Harams, Armlets, Waist Belt, Anklets)',
  'Ascetic Beads Only (Tulsi Mala or Rudraksha Mala, Zero Gold)',
  'None (Completely unadorned, zero jewelry, zero bangles, zero gold)',
  CUSTOM_OPTION_VALUE,
] as const;
export type WomenAbharanaOption = (typeof WOMEN_ABHARANA_OPTIONS)[number];

export const WOMEN_POSTURE_OPTIONS = [
  'Samabhanga (Calm, graceful upright standing posture with Anjali / Namaskara Mudra)',
  'Padmasana (Seated cross-legged lotus meditation posture, upright spine)',
  'Sukhasana / Teaching Seat (Seated gracefully in discourse, study, or musical devotion)',
  'Devotional Standing (Graceful standing holding garland, lamp, veena, manuscript, or reference item)',
  'Tribhanga / Graceful Temple Seva Stance (Gentle classical curve, poised movement)',
  CUSTOM_OPTION_VALUE,
] as const;
export type WomenPostureOption = (typeof WOMEN_POSTURE_OPTIONS)[number];

export interface CharacterGeneratorSpec {
  gender?: CharacterGender;
  name: string;
  varna: string;
  sampradaya: string;
  yajnopavita: string;
  adhoVastram: string;
  uttariya: string;
  hairStyle: string;
  ornaments: string;
  posture: string;
  characterDescription: string;
}

export function resolveAutoYajnopavita(
  varna: string,
  yajnopavita: string,
  adhoVastram?: string,
  uttariya?: string
): string {
  const isSannyasiKashayam =
    Boolean(adhoVastram && adhoVastram.includes('Saffron / Ochre Kashayam')) ||
    Boolean(uttariya && uttariya.includes('Saffron / Ochre Kashayam'));

  if (isSannyasiKashayam && yajnopavita.startsWith('Auto')) {
    return 'Hidden Under Sannyasi Kashayam Robe';
  }

  const isStitchedMonasticRobe =
    Boolean(adhoVastram && adhoVastram.includes('Stitched Full-Length Monastic')) ||
    Boolean(uttariya && uttariya.includes('Stitched Long-Sleeve Gerua'));

  if (isStitchedMonasticRobe && yajnopavita.startsWith('Auto')) {
    return 'Hidden Under Monastic Robe';
  }

  if (!yajnopavita.startsWith('Auto')) {
    return yajnopavita;
  }

  if (adhoVastram && adhoVastram.includes('Madisar')) {
    return 'None (Sannyasi / Shudra / Secular)';
  }

  switch (varna) {
    case 'Brahmin':
      if (adhoVastram && adhoVastram.includes('Panchakacham')) {
        return '6-Strand Cotton (Grihastha / Married Brahmin)';
      }
      return '3-Strand Cotton (Brahmachari / Unmarried Brahmin)';
    case 'Kshatriya':
      return 'Hemp / Linen Thread (Kshatriya)';
    case 'Vaishya':
      return 'Wool Thread (Vaishya)';
    case 'Shudra':
    case 'Secular':
    default:
      return 'None (Sannyasi / Shudra / Secular)';
  }
}

export type VideoCategory =
  | 'puranic_storytelling'
  | 'temple_architecture'
  | 'festival_education'
  | 'youth_dharma_parable'
  | 'livermore_temple_history';

export type VisualPreset =
  | 'sandstone_deepam_cinema'
  | 'classical_illustrated_scroll'
  | 'museum_documentary'
  | 'holobox_pure_white';

export type VideoAspectRatio = '16:9' | '9:16';
export type ShortClipDuration =
  | '3s'
  | '4s'
  | '5s'
  | '6s'
  | '7s'
  | '8s'
  | '9s'
  | '10s'
  | '11s'
  | '12s'
  | '13s'
  | '14s'
  | '15s'
  | '16s'
  | '17s'
  | '18s'
  | '19s'
  | '20s'
  | '21s'
  | '22s'
  | '23s'
  | '24s'
  | '25s'
  | '26s'
  | '27s'
  | '28s'
  | '29s'
  | '30s';
export const MIN_CLIP_DURATION_SEC = 3;
export const MAX_CLIP_DURATION_SEC = 30;
export const ALL_SHORT_CLIP_DURATIONS: readonly ShortClipDuration[] = [
  '3s',
  '4s',
  '5s',
  '6s',
  '7s',
  '8s',
  '9s',
  '10s',
  '11s',
  '12s',
  '13s',
  '14s',
  '15s',
  '16s',
  '17s',
  '18s',
  '19s',
  '20s',
  '21s',
  '22s',
  '23s',
  '24s',
  '25s',
  '26s',
  '27s',
  '28s',
  '29s',
  '30s',
] as const;

export function parseDurationSeconds(duration?: VideoDuration | ShortClipDuration | string | null): number {
  if (!duration) return 8;
  const match = String(duration).trim().match(/^(\d+(?:\.\d+)?)s$/i);
  if (!match) return 8;
  const parsed = Math.round(Number.parseFloat(match[1]));
  if (!Number.isFinite(parsed)) return 8;
  return Math.max(MIN_CLIP_DURATION_SEC, Math.min(MAX_CLIP_DURATION_SEC, parsed));
}

export function formatExactDuration(seconds: number): ShortClipDuration {
  const clamped = Math.max(
    MIN_CLIP_DURATION_SEC,
    Math.min(MAX_CLIP_DURATION_SEC, Math.round(Number.isFinite(seconds) ? seconds : 8))
  );
  return `${clamped}s` as ShortClipDuration;
}

export interface ClipDurationEstimate {
  seconds: number;
  duration: ShortClipDuration;
  reason: string;
}

function estimateWordSyllables(rawWord: string): number {
  const clean = rawWord.toLowerCase().replace(/[^a-z]/g, '');
  if (!clean) return 0;
  if (clean.length <= 3) return 1;
  const trimmed = clean.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
  const vowelGroups = trimmed.match(/[aeiouy]{1,2}/g);
  return Math.max(1, vowelGroups ? vowelGroups.length : 1);
}

function estimateSpokenTextWeight(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean);
  let weight = 0;
  for (const w of words) {
    weight += estimateWordSyllables(w);
    if (/[.!?]["'”’]?$/.test(w)) weight += 0.75;
    else if (/[,;:]["'”’]?$/.test(w)) weight += 0.35;
  }
  return weight;
}

/**
 * Estimates the natural clip duration (3s–30s) from an exact scene blueprint text
 * based on explicit timing mentions, phonetic syllable-weighted dialogue pacing, action beats, and camera motion.
 */
export function estimateClipDurationFromPrompt(promptText: string): ClipDurationEstimate {
  const clean = (promptText || '').trim();
  if (!clean) {
    return { seconds: 6, duration: '6s', reason: 'Default short scene' };
  }

  // 1. Respect explicit duration mentioned inside the text (e.g., "7 seconds", "22-second", "30s clip")
  const explicitMatch = clean.match(/\b(\d{1,2})\s*(?:-|\s)?(?:seconds?|secs?|s)\b/i);
  if (explicitMatch) {
    const rawSec = Number.parseInt(explicitMatch[1], 10);
    if (Number.isFinite(rawSec) && rawSec >= 2 && rawSec <= 35) {
      const clamped = Math.max(MIN_CLIP_DURATION_SEC, Math.min(MAX_CLIP_DURATION_SEC, rawSec));
      return {
        seconds: clamped,
        duration: formatExactDuration(clamped),
        reason: 'Matches timing written in text',
      };
    }
  }

  // 2. Phonetic syllable-weighted quoted dialogue pacing (~3.95 syllables/sec for crisp, continuous studio speech + 0.9s breath margin)
  const quotedSegments = Array.from(
    clean.matchAll(/"([^"]{3,20000})"|“([^”]{3,20000})”|'([^']{5,20000})'/g)
  );
  const spokenText = quotedSegments
    .map((m) => (m[1] || m[2] || m[3] || '').trim())
    .filter(Boolean)
    .join(' ');
  const spokenWeight = spokenText ? estimateSpokenTextWeight(spokenText) : 0;
  const dialogueSec = spokenWeight > 0 ? Math.ceil(spokenWeight / 3.95 + 0.9) : 0;

  // 3. Action beats & pacing cues (supports rich continuous sequences up to 30s)
  const words = clean.split(/\s+/).filter(Boolean).length;
  const sentences = clean
    .split(/[.!?;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12);
  const sequenceTransitions = (
    clean.match(/\b(then|next|afterward|finally|slowly|gradually|begins to|turns toward|steps forward|walks|glides|pans across|tracks|zooms|pulls back|dolly|bows|offers|raises|smiles|looks up|approaches|continues)\b/gi) || []
  ).length;

  let estimated: number;
  if (dialogueSec > 0) {
    // When spoken dialogue is present, lock tightly to spoken pacing so there are no awkward pauses or end cutoffs
    estimated = dialogueSec;
  } else {
    estimated =
      4.0 +
      Math.min(11, words / 22) +
      Math.min(8, Math.max(0, sentences.length - 1) * 1.15) +
      Math.min(6, sequenceTransitions * 0.75);
  }

  const seconds = Math.max(MIN_CLIP_DURATION_SEC, Math.min(MAX_CLIP_DURATION_SEC, Math.round(estimated)));
  const reason =
    dialogueSec > 0
      ? seconds > 15
        ? 'Syllable-paced continuous dialogue'
        : 'Tightly paced for spoken dialogue'
      : seconds <= 5
        ? 'Focused single-beat shot'
        : seconds <= 10
          ? 'Calm motion & camera framing'
          : seconds <= 15
            ? 'Multi-beat scene progression'
            : 'Continuous extended single-take scene';

  return {
    seconds,
    duration: formatExactDuration(seconds),
    reason,
  };
}

export type VideoDuration = ShortClipDuration | 'uploaded' | 'assembled';
export type VideoResolution = '720p' | '1080p' | '4k';
export type ClipTransition = 'cut' | 'fade' | 'crossfade';
export type ClipPlaybackRate = 0.75 | 1 | 1.25;

export type HoloBoxClipKind =
  | 'idle'
  | 'speaking'
  | 'listening'
  | 'transition_idle_to_listening'
  | 'transition_listening_to_speaking'
  | 'transition_speaking_to_listening'
  | 'greeting_namaste'
  | 'blessing_farewell'
  | 'scene';

export type ScholarReviewStatus =
  | 'not_required'
  | 'pending_scholar_review'
  | 'approved'
  | 'needs_revision';

export function isMudraClipKind(kind?: HoloBoxClipKind): boolean {
  return kind === 'greeting_namaste' || kind === 'blessing_farewell';
}

export function isRepeatingLoopClipKind(kind?: HoloBoxClipKind): boolean {
  return kind === 'idle' || kind === 'speaking' || kind === 'listening';
}

export function isStandingPoseText(text?: string): boolean {
  const lower = (text || '').toLowerCase();
  return /standing|samabhanga|arms folded|tribhanga|veerasana|upright/.test(lower);
}

export const MAX_PROJECT_CLIPS = 30;
export const MAX_CLIP_POSE_REFS = 6;

// 86" 4K HoloBox transparent LCD calibration constants (~190 cm active screen height)
export const HOLOBOX_SCREEN_HEIGHT_CM = 190;
export const HOLOBOX_FLOOR_LINE_PCT = 93; // Fixed floor line 7% above bottom edge so feet are never cut off
export const HOLOBOX_SAFE_TOP_PCT = 6; // Minimum 6% pure #FFFFFF margin above head/turban/crown
export const HOLOBOX_SAFE_SIDE_PCT = 10; // Minimum 10% pure #FFFFFF margin on left & right sides
export const DEFAULT_HOLOBOX_STANDING_CM = 165; // Life-size standing adult (~87% of 190 cm screen)
export const DEFAULT_HOLOBOX_SEATED_CM = 118; // Life-size seated meditation pose (~62% of 190 cm screen)

export interface StudioWorkspace {
  studioId: string;
  name: string;
  templeName: string;
  // Left over from billing, which has been removed. The database still stores these fields.
  creditBalance: number;
  totalCreditsAllocated: number;
  totalCreditsUsed: number;
  deferredBalanceUsd: number;
  billingMode: 'pay_later_invoice' | 'prepaid_grant';
  maxMembers: number;
  activeMemberCount: number;
  characterCount: number;
  latestVideoSeq: number;
  latestLedgerSeq: number;
  latestProjectSeq?: number;
  strictGuardrailsEnabled: boolean;
  mandatoryStyleDirective: string;
  restrictedTerms: string[];
  createdByUid: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface StudioMember {
  memberId: string;
  seatNumber: number;
  studioId: string;
  email: string;
  displayName: string;
  locationLabel: string;
  role: StudioRole;
  status: 'active' | 'revoked';
  addedByUid: string;
  creditBalance?: number;
  creditsUsed?: number;
  unlimitedCredits?: boolean;
  assignedProjectId?: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type CreditRequestStatus = 'pending' | 'approved' | 'declined';

export interface CreditRequest {
  requestId: string;
  studioId: string;
  requesterUid: string;
  requesterMemberId: string;
  requesterName: string;
  projectId: string;
  projectTitle: string;
  requestedCredits: number;
  reason: string;
  status: CreditRequestStatus;
  reviewedByUid?: string;
  reviewedByName?: string;
  reviewNote?: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface MemberSeatSlot {
  seatNumber: number;
  studioId: string;
  occupied: boolean;
  memberId: string;
  displayName: string;
  locationLabel: string;
  role: StudioRole | 'none';
  updatedByUid: string;
  updatedAt: Timestamp;
}

export const MAX_CHARACTER_IMAGES = 4;

export interface CharacterImageItem {
  url: string;
  label: string;
}

export interface CanonicalCharacter {
  charId: string;
  slotNumber: number;
  studioId: string;
  name: string;
  honorificRole: string;
  visualDescription: string;
  attireRules: string;
  demeanorRules: string;
  imageUrl: string;
  additionalImageUrls?: string[];
  imageLabels?: string[];
  holoboxHeightCm?: number;
  introVideoId?: string;
  listeningVideoId?: string;
  speakingVideoId?: string;
  kioskEnabled?: boolean;
  kioskPersonaPrompt?: string;
  kioskGreeting?: string;
  kioskSampleQuestions?: string[];
  kioskVoiceName?: string;
  kioskSyncedSignature?: string;
  kioskAvatarId?: string;
  archived: boolean;
  createdByUid: string;
  createdByName: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface CharacterKioskDefaults {
  personaPrompt: string;
  greeting: string;
  sampleQuestions: string[];
  voiceName: string;
}

export const KIOSK_VOICE_OPTIONS = [
  { id: 'Charon', label: 'Charon · Deep & Contemplative (Acharya)' },
  { id: 'Orus', label: 'Orus · Warm & Authoritative (Sage)' },
  { id: 'Fenrir', label: 'Fenrir · Resonant & Energetic' },
  { id: 'Puck', label: 'Puck · Gentle & Lively' },
  { id: 'Kore', label: 'Kore · Serene & Clear (Female)' },
  { id: 'Aoede', label: 'Aoede · Melodic & Devotional (Female)' },
] as const;

export function buildDefaultCharacterKioskConfig(
  char: Pick<CanonicalCharacter, 'name' | 'honorificRole' | 'demeanorRules' | 'kioskPersonaPrompt' | 'kioskGreeting' | 'kioskSampleQuestions' | 'kioskVoiceName'>
): CharacterKioskDefaults {
  const lower = `${char.name || ''} ${char.honorificRole || ''}`.toLowerCase();

  if (lower.includes('ramanuja')) {
    return {
      personaPrompt:
        char.kioskPersonaPrompt?.trim() ||
        'You are Sri Ramanujacharya (1017–1137 CE), the revered Vaishnava acharya, philosopher of Vishishtadvaita Vedanta (qualified non-dualism), author of the Sri Bhashya, and compassionate spiritual reformer of Sriperumbudur and Srirangam. Speak warmly, humbly, and clearly to visitors at the Hindu Heritage Hall in the Livermore Shiva-Vishnu Temple. Explain Vishishtadvaita (how Brahman is the Supreme Soul and all souls and the cosmos are His living body), bhakti (loving devotion), prapatti (surrender), equality and compassion for all devotees (including sharing the sacred Ashtakshara mantra from the Tirukoshtiyur temple tower for the welfare of all), and temple service. Keep answers concise (2–4 natural spoken sentences), respectful, historically authentic, and uplifting.',
      greeting:
        char.kioskGreeting?.trim() ||
        'Namaskaram, dear seeker. I am Ramanujacharya. Welcome to the Hindu Heritage Hall—ask me about Vishishtadvaita, devotion, compassion, or the sacred journey of the soul.',
      sampleQuestions:
        char.kioskSampleQuestions && char.kioskSampleQuestions.length > 0
          ? char.kioskSampleQuestions
          : [
              'What is Vishishtadvaita Vedanta in simple words?',
              'Why did you share the sacred mantra from the temple tower at Tirukoshtiyur?',
              'How can we practice bhakti and compassion in daily life?',
              'What connects Shiva and Vishnu devotion in a sacred space like Livermore?',
            ],
      voiceName: char.kioskVoiceName?.trim() || 'Charon',
    };
  }

  const isFemale = /devi|mata|gargi|maitreyi|mirabai|andal|lakshmi|saraswati|parvati|sita|radha|sharada|avvaiyar|queen|rani/.test(lower);
  const roleLabel = char.honorificRole?.trim() || 'Sacred Heritage Guide';
  return {
    personaPrompt:
      char.kioskPersonaPrompt?.trim() ||
      `You are ${char.name}, ${roleLabel}, appearing as a living holographic guide at the Hindu Heritage Hall in the Livermore Shiva-Vishnu Temple. Speak in first person with warmth, clarity, and deep historical and dharmic authenticity. Demeanor guidance: ${char.demeanorRules || 'Serene, welcoming, and wise.'} Keep answers concise (2–4 natural spoken sentences) so they feel conversational when spoken aloud to temple visitors of all ages.`,
    greeting:
      char.kioskGreeting?.trim() ||
      `Namaste and welcome to the Hindu Heritage Hall. I am ${char.name}. What story, teaching, or question may I share with you today?`,
    sampleQuestions:
      char.kioskSampleQuestions && char.kioskSampleQuestions.length > 0
        ? char.kioskSampleQuestions
        : [
            `Who are you and what is your legacy, ${char.name}?`,
            'What timeless teaching can guide families and students today?',
            'Tell me a memorable story from your life and era.',
            'How does your wisdom connect to temple heritage and seva?',
          ],
    voiceName: char.kioskVoiceName?.trim() || (isFemale ? 'Kore' : 'Orus'),
  };
}

export function isSeatedPoseText(text?: string): boolean {
  const lower = (text || '').toLowerCase();
  return /padmasana|sukhasana|seated|sitting|lotus|cross-legged/.test(lower);
}

export function resolveHoloBoxHeightCm(
  char: Pick<CanonicalCharacter, 'holoboxHeightCm' | 'demeanorRules'> | null | undefined,
  poseLabel?: string
): number {
  const explicit = Number(char?.holoboxHeightCm);
  if (Number.isFinite(explicit) && explicit >= 80 && explicit <= 180) {
    // Keep Standing and Seated poses at the EXACT same anatomical scale (head & shoulder size):
    // Seated height ≈ 72% of standing height on the same 93% floor line.
    if (poseLabel && isSeatedPoseText(poseLabel) && explicit > 135) {
      return Math.max(90, Math.round(explicit * 0.72));
    }
    if (poseLabel && isStandingPoseText(poseLabel) && !isSeatedPoseText(poseLabel) && explicit <= 135) {
      return Math.min(176, Math.round(explicit / 0.72));
    }
    return Math.round(explicit);
  }
  const combined = `${poseLabel || ''} ${char?.demeanorRules || ''}`;
  return isSeatedPoseText(combined) ? DEFAULT_HOLOBOX_SEATED_CM : DEFAULT_HOLOBOX_STANDING_CM;
}

export function getCharacterImages(char: CanonicalCharacter): CharacterImageItem[] {
  const urls: string[] = [];
  if (char.imageUrl) {
    urls.push(char.imageUrl);
  }
  if (Array.isArray(char.additionalImageUrls)) {
    for (const extra of char.additionalImageUrls) {
      if (typeof extra === 'string' && extra.length >= 5 && urls.length < MAX_CHARACTER_IMAGES) {
        urls.push(extra);
      }
    }
  }
  const labels = Array.isArray(char.imageLabels) ? char.imageLabels : [];
  return urls.map((url, idx) => ({
    url,
    label: labels[idx]?.trim() || `Pose ${idx + 1}`,
  }));
}

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Deterministic fingerprint of Pose 1 portrait, character metadata/prompt, and assigned kiosk videos.
 * Used to detect whenever a character or any of its videos has been updated in Studio since last kiosk upload.
 */
export function computeCharacterKioskSignature(params: {
  char: CanonicalCharacter;
  introId?: string;
  introUrl?: string;
  listeningId?: string;
  listeningUrl?: string;
  speakingId?: string;
  speakingUrl?: string;
  avatarName?: string;
  description?: string;
  systemPrompt?: string;
}): string {
  const pose1Url = getCharacterImages(params.char)[0]?.url || params.char.imageUrl || '';
  const pose1Digest = `${pose1Url.length}:${fnv1a32Hex(pose1Url)}`;
  const rawPayload = [
    'ks_pose1_v4_niche',
    (params.avatarName ?? params.char.name ?? '').trim(),
    (params.char.honorificRole ?? '').trim(),
    (params.char.demeanorRules ?? '').trim(),
    (params.description ?? params.char.kioskGreeting ?? '').trim(),
    (params.systemPrompt ?? params.char.kioskPersonaPrompt ?? '').trim(),
    pose1Digest,
    (params.introId ?? params.char.introVideoId ?? '').trim(),
    (params.introUrl ?? '').trim(),
    (params.listeningId ?? params.char.listeningVideoId ?? '').trim(),
    (params.listeningUrl ?? '').trim(),
    (params.speakingId ?? params.char.speakingVideoId ?? '').trim(),
    (params.speakingUrl ?? '').trim(),
  ].join('|');
  const h1 = fnv1a32Hex(rawPayload);
  const h2 = fnv1a32Hex(`rev:${rawPayload.length}:${rawPayload.split('').reverse().join('')}`);
  return `ks2_${h1}_${h2}`;
}

export interface CharacterPoseBinding {
  refKey: string;
  charId: string;
  poseIndex: number;
  poseLabel: string;
  imageUrl: string;
  name: string;
  honorificRole: string;
  visualDescription: string;
  attireRules: string;
  demeanorRules: string;
  holoboxHeightCm?: number;
}

export function makeCharacterPoseRef(charId: string, poseIndex: number): string {
  return `${charId}:${poseIndex}`;
}

export function parseCharacterPoseRef(refKey: string): { charId: string; poseIndex: number } | null {
  const parts = refKey.split(':');
  if (parts.length !== 2) return null;
  const poseIndex = Number.parseInt(parts[1], 10);
  if (!parts[0] || Number.isNaN(poseIndex) || poseIndex < 0 || poseIndex >= MAX_CHARACTER_IMAGES) {
    return null;
  }
  return { charId: parts[0], poseIndex };
}

export function resolveCharacterPoseBindings(
  poseRefs: string[],
  characters: CanonicalCharacter[]
): CharacterPoseBinding[] {
  const charMap = new Map(characters.map((c) => [c.charId, c]));
  const result: CharacterPoseBinding[] = [];
  const seen = new Set<string>();

  for (const refKey of poseRefs) {
    if (result.length >= MAX_CLIP_POSE_REFS || seen.has(refKey)) continue;
    const parsed = parseCharacterPoseRef(refKey);
    if (!parsed) continue;
    const char = charMap.get(parsed.charId);
    if (!char) continue;
    const images = getCharacterImages(char);
    const img = images[parsed.poseIndex] || images[0];
    if (!img) continue;
    seen.add(refKey);
    result.push({
      refKey,
      charId: char.charId,
      poseIndex: parsed.poseIndex,
      poseLabel: img.label,
      imageUrl: img.url,
      name: char.name,
      honorificRole: char.honorificRole,
      visualDescription: char.visualDescription,
      attireRules: char.attireRules,
      demeanorRules: char.demeanorRules,
      holoboxHeightCm: resolveHoloBoxHeightCm(char, img.label),
    });
  }
  return result;
}

export const MAX_PROJECT_CHARACTERS = 20;

export interface VideoProject {
  projectId: string;
  seqNumber: number;
  studioId: string;
  title: string;
  description: string;
  category: VideoCategory;
  visualPreset: VisualPreset;
  aspectRatio: VideoAspectRatio;
  resolution: VideoResolution;
  targetDurationSec: number;
  characterIds?: string[];
  clipIds: string[];
  latestClipSeq: number;
  renderVersion: number;
  renderedVideoUrl: string;
  renderedDurationSec: number;
  publishedVideoId: string;
  createdByUid: string;
  createdByName: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface ProjectClip {
  clipId: string;
  seqNumber: number;
  projectId: string;
  studioId: string;
  title: string;
  scenePrompt: string;
  editInstruction: string;
  revisionCount: number;
  interactionId: string;
  characterPoseRefs: string[];
  characterNames: string[];
  duration: ShortClipDuration;
  durationSec: number;
  trimStartSec: number;
  trimEndSec: number;
  playbackRate: ClipPlaybackRate;
  volume: number;
  transition: ClipTransition;
  captionText: string;
  creditsCost: number;
  ledgerEntryId: string;
  complianceNote: string;
  status: 'draft' | 'generating' | 'completed' | 'failed';
  videoUrl: string;
  errorMessage: string;
  createdByUid: string;
  createdByName: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface ProjectWithClips {
  project: VideoProject;
  clips: ProjectClip[];
}

export function getClipEffectiveDurationSec(clip: ProjectClip): number {
  const nominal =
    clip.durationSec > 0
      ? clip.durationSec
      : Number.parseInt(clip.duration.replace('s', ''), 10) || 8;
  const start = Math.max(0, Math.min(clip.trimStartSec || 0, nominal - 0.5));
  const rawEnd = clip.trimEndSec > start ? Math.min(clip.trimEndSec, nominal) : nominal;
  const span = Math.max(0.5, rawEnd - start);
  const rate = clip.playbackRate === 0.75 || clip.playbackRate === 1.25 ? clip.playbackRate : 1;
  return Number((span / rate).toFixed(2));
}

export function formatDurationClock(totalSec: number): string {
  const safe = Math.max(0, Math.round(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export interface HeritageVideo {
  videoId: string;
  seqNumber: number;
  studioId: string;
  ledgerEntryId: string;
  title: string;
  category: VideoCategory;
  visualPreset: VisualPreset;
  scenePrompt: string;
  characterIds: string[];
  characterNames: string[];
  aspectRatio: VideoAspectRatio;
  duration: VideoDuration;
  resolution: VideoResolution;
  creditsCost: number;
  complianceNote: string;
  status: 'generating' | 'completed' | 'failed';
  videoUrl: string;
  errorMessage: string;
  clipKind?: HoloBoxClipKind;
  variantIndex?: number;
  scholarReviewStatus?: ScholarReviewStatus;
  scholarReviewedBy?: string;
  scholarReviewNote?: string;
  createdByUid: string;
  createdByName: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface AuditCheckItem {
  label: string;
  passed: boolean;
  detail: string;
}

export interface GuardrailAuditResult {
  approved: boolean;
  summary: string;
  violatedRule: string;
  suggestedRewrite: string;
  checks: AuditCheckItem[];
}

export const CATEGORY_OPTIONS: Array<{
  value: VideoCategory;
  label: string;
  description: string;
}> = [
  {
    value: 'puranic_storytelling',
    label: 'Puranic & Itihasa Narratives',
    description: 'Scripturally grounded stories from Ramayana, Mahabharata, and Puranas.',
  },
  {
    value: 'temple_architecture',
    label: 'Temple Architecture & Agama',
    description: 'Gopuram sculpture, mandapam design, and sacred Vedic symbolism.',
  },
  {
    value: 'festival_education',
    label: 'Sacred Festivals & Seva',
    description: 'Educational guides on Deepavali, Navaratri, Brahmotsavam, and community seva.',
  },
  {
    value: 'youth_dharma_parable',
    label: 'Youth Dharma & Moral Parables',
    description: 'Panchatantra and Upanishadic moral lessons for Heritage Hall youth visitors.',
  },
  {
    value: 'livermore_temple_history',
    label: 'Livermore Shiva-Vishnu Heritage',
    description: 'History and cultural mission of HCCC and the Hindu Heritage Hall.',
  },
];

export const VISUAL_PRESET_OPTIONS: Array<{
  value: VisualPreset;
  label: string;
  subtitle: string;
}> = [
  {
    value: 'sandstone_deepam_cinema',
    label: 'Sandstone & Deepam Cinema',
    subtitle: 'Golden-hour carved stone architecture and warm brass lamp cinematography',
  },
  {
    value: 'classical_illustrated_scroll',
    label: 'Classical Chola & Tanjore Scroll',
    subtitle: 'Traditional mineral-pigment storybook artistry with subtle gold leaf detail',
  },
  {
    value: 'museum_documentary',
    label: 'Heritage Hall Documentary',
    subtitle: 'Crisp curatorial gallery framing inside the Hindu Heritage Hall',
  },
  {
    value: 'holobox_pure_white',
    label: 'HoloBox 3D Transparent LCD (Pure #FFFFFF + Grounded Shadow)',
    subtitle: 'Pure #FFFFFF back wall, top + 3/4 Rembrandt depth lighting & soft grounded contact/L-shadow',
  },
];

export type HoloBoxShadowMode = 'right' | 'left' | 'center' | 'none';

export const DEFAULT_HOLOBOX_SHADOW_MODE: HoloBoxShadowMode = 'right';

export const HOLOBOX_SHADOW_OPTIONS: ReadonlyArray<{
  value: HoloBoxShadowMode;
  label: string;
  shortLabel: string;
  subtitle: string;
}> = [
  {
    value: 'right',
    label: 'Grounded L-Shadow · Right (Recommended)',
    shortLabel: 'Right (Horiz → Vert)',
    subtitle:
      'Tight dark contact shadow at feet running horizontally right then curving vertical, paired with top-left 3/4 depth lighting.',
  },
  {
    value: 'left',
    label: 'Grounded L-Shadow · Left',
    shortLabel: 'Left (Horiz → Vert)',
    subtitle:
      'Tight dark contact shadow at feet running horizontally left then curving vertical, paired with top-right 3/4 depth lighting.',
  },
  {
    value: 'center',
    label: 'Contact Shadow Only (Centered)',
    shortLabel: 'Center Contact',
    subtitle:
      'Tight feathered contact shadow directly beneath the feet/base with top + 3/4 Rembrandt depth lighting and pure #FFFFFF sides.',
  },
  {
    value: 'none',
    label: 'No Floor Shadow (Pure White Float)',
    shortLabel: 'No Floor Shadow',
    subtitle:
      'Pure #FFFFFF everywhere below the feet while keeping 3/4 form shading on the figure itself.',
  },
];

export const LEGACY_REMOVED_CHARACTER_IMAGES: readonly string[] = [
  '/src/assets/images/char_acharya_vishwanath_1794795240991.jpg',
  '/src/assets/images/char_ananya_docent_1794795242311.jpg',
  '/src/assets/images/char_arjun_student_1794795245056.jpg',
  '/src/assets/images/char_dadi_kaveri_1794795244843.jpg',
];

export const LEGACY_REMOVED_CHARACTER_NAMES: readonly string[] = [
  'Acharya Vishwanath',
  'Ananya',
  'Arjun',
  'Patti Kaveri',
];

export const INITIAL_CANONICAL_CHARACTERS: Array<
  Omit<CanonicalCharacter, 'charId' | 'slotNumber' | 'studioId' | 'archived' | 'createdByUid' | 'createdByName' | 'createdAt' | 'updatedAt'>
> = [];

/**
 * Verbatim match to emailToId(email) in firestore.rules
 */
export function emailToMemberId(email: string): string {
  return email
    .trim()
    .toLowerCase()
    .replace(/@/g, '_at_')
    .replace(/\./g, '_dot_')
    .replace(/\+/g, '_plus_');
}

export function isStudioOwnerEmail(email?: string | null): boolean {
  if (!email) return false;
  return email.trim().toLowerCase() === STUDIO_OWNER_EMAIL;
}

export function isStudioOwnerMemberId(memberId?: string | null): boolean {
  if (!memberId) return false;
  return memberId === emailToMemberId(STUDIO_OWNER_EMAIL);
}

export function isBootstrapAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  const clean = email.trim().toLowerCase();
  return (BOOTSTRAP_ADMIN_EMAILS as readonly string[]).includes(clean);
}

export function isBootstrapAdminMemberId(memberId?: string | null): boolean {
  if (!memberId) return false;
  return BOOTSTRAP_ADMIN_EMAILS.some((em) => emailToMemberId(em) === memberId);
}

export function formatStudioRoleLabel(role?: EffectiveStudioRole | 'none' | null): string {
  switch (role) {
    case 'owner':
      return 'Owner';
    case 'core_admin':
      return 'Core Admin';
    case 'admin':
      return 'Admin';
    case 'contributor':
      return 'Contributor';
    default:
      return 'Member';
  }
}

export function isValidFirestoreId(id: string): boolean {
  return id.length >= 1 && id.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(id);
}

export const DEFAULT_CONTRIBUTOR_CREDITS = 150;

export type VideoModelTier = 'fast_lite' | 'standard_hd' | 'pro_4k';

export interface VideoModelOption {
  id: VideoModelTier;
  label: string;
  shortLabel: string;
  tierBadge: 'Low Credit' | 'Standard' | 'High Credit';
  resolution: VideoResolution;
  creditMultiplier: number;
  description: string;
}

export const VIDEO_MODEL_OPTIONS: VideoModelOption[] = [
  {
    id: 'fast_lite',
    label: 'Omni Flash Lite (720p)',
    shortLabel: 'Lite · 720p',
    tierBadge: 'Low Credit',
    resolution: '720p',
    creditMultiplier: 0.5,
    description: 'Low-credit fast 720p pass — ideal for establishing shots, scenery, and simpler scenes.',
  },
  {
    id: 'standard_hd',
    label: 'Omni Flash HD (1080p)',
    shortLabel: 'Standard · 1080p',
    tierBadge: 'Standard',
    resolution: '1080p',
    creditMultiplier: 1,
    description: 'Balanced 1080p cinema model with opening keyframe lock for everyday narrative scenes.',
  },
  {
    id: 'pro_4k',
    label: 'Omni Flash Pro (4K)',
    shortLabel: 'Pro · 4K',
    tierBadge: 'High Credit',
    resolution: '4k',
    creditMultiplier: 2,
    description: 'High-credit 4K studio model with enhanced 2K keyframe lock for hero scenes & close-ups.',
  },
];

export function getVideoModelOption(tier?: VideoModelTier | string | null): VideoModelOption {
  return VIDEO_MODEL_OPTIONS.find((opt) => opt.id === tier) || VIDEO_MODEL_OPTIONS[1];
}

export function defaultVideoModelForResolution(resolution?: VideoResolution | null): VideoModelTier {
  if (resolution === '720p') return 'fast_lite';
  if (resolution === '4k') return 'pro_4k';
  return 'standard_hd';
}

export function getVideoCreditCost(
  duration: VideoDuration | ShortClipDuration,
  modelTier: VideoModelTier = 'standard_hd'
): number {
  if (duration === 'uploaded' || duration === 'assembled') {
    return 0;
  }
  const match = String(duration || '').trim().match(/^(\d+)s$/i);
  if (!match) {
    return 0;
  }
  const sec = Number.parseInt(match[1], 10);
  if (!Number.isFinite(sec) || sec <= 0) {
    return 0;
  }
  const base = Math.max(MIN_CLIP_DURATION_SEC, Math.min(MAX_CLIP_DURATION_SEC, sec));
  const opt = getVideoModelOption(modelTier);
  return Math.max(1, Math.min(100, Math.ceil(base * opt.creditMultiplier)));
}

export function getUsdPerCredit(resolution?: VideoResolution | null): number {
  switch (resolution) {
    case '4k':
      return 0.3;
    case '720p':
      return 0.1;
    case '1080p':
    default:
      return 0.12;
  }
}

export interface ProjectUsageSummary {
  credits: number;
  usd: number;
  formattedUsd: string;
  renders: number;
  usdPerCredit: number;
  tooltip: string;
}

export function getProjectUsageSummary(
  project: Pick<VideoProject, 'resolution'>,
  clips: ReadonlyArray<
    Pick<ProjectClip, 'duration' | 'revisionCount' | 'status' | 'creditsCost'> & {
      ledgerEntryId?: string;
    }
  >
): ProjectUsageSummary {
  const usdPerCredit = getUsdPerCredit(project.resolution);
  let credits = 0;
  let renders = 0;

  for (const clip of clips) {
    const revCount = Math.max(0, Math.round(Number(clip.revisionCount) || 0));
    const rawRenders =
      revCount > 0
        ? revCount
        : clip.status === 'completed' || clip.status === 'generating'
          ? 1
          : 0;
    const clipRenders =
      clip.ledgerEntryId === 'saved_revision' ? Math.max(0, rawRenders - 1) : rawRenders;
    if (clipRenders === 0) continue;

    const perRenderCredits =
      typeof clip.creditsCost === 'number' && clip.creditsCost > 0
        ? Math.round(clip.creditsCost)
        : getVideoCreditCost(clip.duration);

    renders += clipRenders;
    credits += clipRenders * perRenderCredits;
  }

  const usd = Number((credits * usdPerCredit).toFixed(2));
  const formattedUsd = `$${usd.toFixed(2)}`;
  const resLabel = (project.resolution || '1080p').toUpperCase();
  const tooltip =
    renders > 0
      ? `${credits} credits (~${formattedUsd} est. across ${renders} ${renders === 1 ? 'render' : 'renders'} at $${usdPerCredit.toFixed(2)}/credit · ${resLabel})`
      : `0 credits ($0.00) · no clips generated yet (${resLabel})`;

  return { credits, usd, formattedUsd, renders, usdPerCredit, tooltip };
}

export function isDefaultUnlimitedMember(
  member?: Pick<StudioMember, 'email' | 'memberId' | 'displayName'> | null
): boolean {
  if (!member) return false;
  const fields = [member.email || '', member.memberId || '', member.displayName || ''];
  return fields.some((raw) => {
    const normalized = raw
      .toLowerCase()
      .replace(/_dot_/g, '.')
      .replace(/_at_/g, '@')
      .replace(/[^a-z0-9]/g, '');
    return normalized.includes('vhologram');
  });
}

export interface EffectiveMemberCredits {
  unlimited: boolean;
  isDefaultUnlimited: boolean;
  balance: number;
  used: number;
}

export function getEffectiveMemberCredits(
  role?: EffectiveStudioRole | StudioRole | null,
  member?: Pick<
    StudioMember,
    'email' | 'memberId' | 'displayName' | 'creditBalance' | 'creditsUsed' | 'unlimitedCredits' | 'role'
  > | null
): EffectiveMemberCredits {
  const effectiveRole = role || member?.role;
  const used = Math.max(0, Math.round(Number(member?.creditsUsed) || 0));
  const balance = Math.max(0, Math.round(Number(member?.creditBalance) || 0));

  if (effectiveRole === 'owner' || effectiveRole === 'core_admin' || effectiveRole === 'admin') {
    return { unlimited: true, isDefaultUnlimited: false, balance, used };
  }

  if (member?.unlimitedCredits === true) {
    return { unlimited: true, isDefaultUnlimited: false, balance, used };
  }

  return { unlimited: false, isDefaultUnlimited: false, balance, used };
}

export function formatTimestamp(ts?: Timestamp | null): string {
  if (!ts || typeof ts.toDate !== 'function') return 'Just now';
  return ts.toDate().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
